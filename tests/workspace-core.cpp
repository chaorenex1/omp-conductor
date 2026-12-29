// MSVC x64: cl /std:c++17 /EHsc /utf-8 /DNOMINMAX tests\workspace-core.cpp native\workspace\core.cpp /link bcrypt.lib
#include "../native/workspace/core-storage.hpp"

#include <fstream>
#include <future>
#include <iostream>
#include <thread>

using namespace workspace;
namespace fs = std::filesystem;

static void check(bool value, const char* reason) {
    if (!value) throw std::runtime_error(reason);
}

template<class F>
static void rejects(Code code, F call, std::string_view scope = {}) {
    try { call(); }
    catch (const Error& e) {
        if (e.code != code) throw;
        if (!scope.empty()) check(std::string_view(e.what()).find(scope) != std::string_view::npos,
                                  "workspace refusal did not report the affected path");
        return;
    }
    throw std::runtime_error("expected workspace operation to fail");
}

struct Fixture {
    fs::path root = fs::temp_directory_path() / ("conductor-core-" + std::to_string(GetCurrentProcessId()));
    fs::path objects = root / "objects";
    fs::path journal = root / "checkpoints";
    std::string baseline = detail::hashOf("core test baseline");
    std::vector<Entry> entries;

    Fixture() {
        check(fs::create_directories(objects), "fixture path already exists");
        detail::ContentCatalog initialize(root, true);
    }
    ~Fixture() { std::error_code error; fs::remove_all(root, error); }

    void add(std::string path, std::string_view value, uint32_t mode = fileMode, bool legacyLoose = false) {
        auto hash = detail::hashOf(value);
        if (legacyLoose) {
            std::ofstream out(objects / hash, std::ios::binary);
            out.write(value.data(), value.size());
            out.close();
            check(out.good(), "could not create baseline fixture");
            check(detail::ContentCatalog(root).insert(hash, value.size()), "could not register baseline fixture");
        } else {
            const auto id = detail::Objects(objects).persist(value.size(), [&](uint64_t offset, unsigned char* bytes, size_t length) {
                std::memcpy(bytes, value.data() + offset, length);
            });
            check(id == hash, "fixture object digest differed from input");
        }
        entries.push_back({std::move(path), std::move(hash), value.size(), mode});
    }
    Engine engine() const { return Engine(objects, journal, baseline, entries); }
};

static void editCatalog(const Fixture& fixture, const std::string& statement, int changes = 1) {
    const auto& sql = detail::sqlite();
    detail::sqlite3* raw = nullptr;
    const auto opened = sql.open_v2((fixture.root / "objects.db").u8string().c_str(), &raw, detail::SQLITE_OPEN_READWRITE, nullptr);
    std::unique_ptr<detail::sqlite3, decltype(sql.close)> db(raw, sql.close);
    check(opened == detail::SQLITE_OK, "could not open fixture catalog for edit");
    check(sql.exec(db.get(), statement.c_str(), nullptr, nullptr, nullptr) == detail::SQLITE_OK && sql.changes(db.get()) == changes,
          "fixture catalog statement failed or changed the wrong number of rows");
}

static std::string read(View& view, Handle& handle, size_t length = 64, uint64_t offset = 0) {
    std::string data(length, '\0');
    data.resize(view.read(handle, offset, data.data(), data.size()));
    return data;
}
static std::string read(View& view, std::string_view path, size_t size = 64, uint64_t offset = 0) {
    auto handle = view.open(path);
    return read(view, handle, size, offset);
}
static void put(View& view, Handle& handle, uint64_t offset, std::string_view bytes) {
    check(view.write(handle, offset, bytes.data(), bytes.size()) == bytes.size(), "short workspace write");
}
static const Entry& changed(const Checkpoint& checkpoint, std::string_view path) {
    for (const auto& entry : checkpoint.changes) if (entry.path == path) return entry;
    throw std::runtime_error("checkpoint did not contain " + std::string(path));
}

static uint64_t revisionOf(const Checkpoint& checkpoint, std::string_view path) {
    for (const auto& entry : checkpoint.revisions) if (entry.path == path) return entry.revision;
    throw std::runtime_error("checkpoint did not contain revision evidence for " + std::string(path));
}

static void selectedCheckpointAndWriterRelease(Fixture& fixture) {
    Checkpoint frozen;
    std::string current;
    {
        auto engine = fixture.engine();
        auto view = engine.openView("scoped-writers", 1);
        unsigned releases = 0;
        view->onWritersReleased([&](View) { ++releases; });
        auto background = view->open("src/x.txt", true);
        put(*view, background, 0, "A");
        {
            auto foreground = view->open("src/alpha.txt", true);
            put(*view, foreground, 0, "B");
        }
        check(releases == 0, "releasing one writer woke a still-writable branch");
        const std::vector<std::string> selected{"src/alpha.txt"}, directory{"src"}, empty;
        rejects(Code::writersPending, [&] { view->checkpoint(); }, "at src/x.txt");
        rejects(Code::writersPending, [&] { view->checkpoint(&directory); }, "at src/x.txt");
        frozen = view->checkpoint(&selected);
        check(changed(frozen, "src/alpha.txt").object == detail::hashOf("Blpha"),
              "the selected checkpoint missed the settled file");
        check(view->capture(&empty).id == frozen.id, "an empty stability scope did not capture the working tree");
        view->rename(background, "src/x.txt", "moved.txt", false);
        const std::vector<std::string> moved{"moved.txt"};
        rejects(Code::writersPending, [&] { view->capture(&moved); });
        put(*view, background, 1, "Z");
        background.releaseWriter();
        background.releaseWriter();
        check(releases == 1, "the final writer did not wake its branch exactly once");
        view->flushReleasedWriters();
        current = view->capture().id;
        const auto snapshot = engine.openSnapshot("scoped-pinned", frozen.changes);
        check(read(*snapshot, "src/x.txt") == "Abcdefgh" && read(*view, "moved.txt") == "AZcdefgh",
              "late background bytes changed a frozen checkpoint or were lost");
    }
    auto engine = fixture.engine();
    const std::string reservation = "scoped-recovery";
    const auto recovered = engine.openView("scoped-writers", 2, current, false, reservation);
    const auto proof = recovered->mappingAttestation();
    check(proof && proof->checkpointId == current &&
          read(*recovered, "moved.txt") == "AZcdefgh" && read(*recovered, "src/alpha.txt") == "Blpha",
          "certified reopen did not restore the quiescent writer checkpoint");
}

static void indexedReads(Fixture& f, Engine& engine) {
    const auto a = engine.openView("a", 1), b = engine.openView("b", 1);
    auto dir = a->open("src");
    const auto one = a->list(dir, {}, 1);
    const auto two = a->list(dir, one.at(0).name, 1);
    check(one[0].name == "alpha.txt" && two.at(0).name == "x.txt", "directory entries do not page in ordinal order");
    check(b->stat("SRC/ALPHA.TXT").mode == executableMode, "ordinal lookup lost the execution mode");
    check(read(*a, "src/x.txt") == "abcdefgh", "baseline bytes changed");
    const auto cached = a->usage().cachedBytes;
    check(read(*b, "src/x.txt") == "abcdefgh" && a->usage().cachedBytes == cached, "branches did not share the immutable cache");
    for (size_t offset = 0; offset < 9 * 1024 * 1024; offset += detail::ioChunk)
        check(read(*a, "large.bin", 1, offset) == "q", "cache fill returned the wrong range");
    check(a->usage().cachedBytes <= 8 * 1024 * 1024 && read(*a, "src/x.txt") == "abcdefgh", "cache eviction changed bytes or exceeded capacity");
    check(a->usage().privateBlocks == 0 && b->usage().privateBlocks == 0, "readonly operations allocated COW blocks");
    check(a->stat("unrelated/broken.txt").size == 7, "directory lookup unexpectedly read unrelated content");
    rejects(Code::corrupt, [&] { read(*a, "unrelated/broken.txt"); });
    rejects(Code::invalidPath, [&] { a->open("src/../x.txt"); });
    rejects(Code::invalidPath, [&] { a->create("src/COM1.txt", fileMode); });
    rejects(Code::accessDenied, [&] { a->open(".omp/CONDUCTOR/db"); });
    auto colliding = f.entries;
    colliding.push_back({"SRC/X.TXT", f.entries.front().object, f.entries.front().size, fileMode});
    rejects(Code::invalidPath, [&] { Engine bad(f.objects, f.journal, f.baseline, colliding); });
}

static void lowCacheBudget(const Fixture& f) {
    constexpr size_t budget = detail::ioChunk + 1024;
    Engine engine(f.objects, f.journal, f.baseline, f.entries, f.root, budget);
    const auto a = engine.openView("limited", 1), b = engine.openView("limited-peer", 1);
    for (size_t i = 0; i < 16; ++i) {
        rejects(Code::notFound, [&] { a->open("rebuild/d/sub/missing"); });
        rejects(Code::exists, [&] { a->create("rebuild/d/sub/x", fileMode); });
    }
    check(a->usage().privateNodes == 1, "negative queries or failed creates retained indexed paths");
    auto source = a->open("large.bin"), other = b->open("large.bin");
    check(read(*a, source, 2, detail::ioChunk - 1) == "qq", "limited cache changed a cross-page read");
    const auto warm = engine.stats();
    check(warm.cleanPeakBytes <= budget && warm.rangeBytes == detail::ioChunk && warm.cleanEvictions == 1,
          "limited cache failed to evict its oldest page");
    check(read(*b, other, 1, detail::ioChunk) == "q" && engine.stats().cleanHits == warm.cleanHits + 1,
          "the peer did not reuse a digest-page cache entry");
    check(read(*b, other, detail::ioChunk + 2, detail::ioChunk - 1) == std::string(detail::ioChunk + 2, 'q'),
          "direct runs and cached pages did not preserve the original bytes");
    auto edit = a->open("large.bin", true);
    put(*a, edit, 1, "X");
    check(engine.stats().dirtyBytes == blockSize && read(*a, edit, 3) == "qXq" &&
          read(*b, other, 3) == "qqq", "cache pressure changed dirty data or the peer");
    edit.releaseWriter();
    const auto checkpoint = a->checkpoint();
    check(engine.stats().dirtyBytes == 0 && engine.stats().dirtyPeakBytes == blockSize &&
          read(*engine.openView("limited", 2, checkpoint.id), "large.bin", 3) == "qXq",
          "low budget caused a loss of durable draft data");

    // A partial read of a tiny final range can be eligible for admission even
    // when the map's bookkeeping allocation alone exhausts the clean budget.
    constexpr size_t tailSize = detail::blobLimit + 3, tailOffset = detail::blobLimit + 1;
    const auto tail = detail::Objects(f.objects).persist(tailSize, [](uint64_t offset, unsigned char* bytes, size_t length) {
        std::memset(bytes, 'r', length);
        if (offset == detail::blobLimit) bytes[1] = 't';
    });
    for (size_t smallBudget = 0; smallBudget <= 512; smallBudget += 8) {
        detail::Objects objects(f.objects, smallBudget);
        char value = '\0';
        objects.read(tail, tailSize, tailOffset, &value, 1);
        const auto stats = objects.stats();
        check(value == 't' && stats.cleanPeakBytes <= smallBudget &&
              (smallBudget != 0 || (stats.rangeBytes == 0 && stats.directReads != 0)),
              "partial final range did not fall back to a budgeted direct read");
    }
}

static Checkpoint sharedChanges(Engine& engine) {
    {
        const auto range = engine.openView("whole-write-range", 1);
        auto whole = range->open("src/x.txt", true), last = range->open("src/x.txt", true);
        check(read(*range, whole) == "abcdefgh" && read(*range, last) == "abcdefgh",
              "writers did not observe the current preimage");
        put(*range, whole, 0, "Abcdefgh");
        put(*range, last, 7, "Z");
        check(read(*range, whole) == "AbcdefgZ", "whole replacement claimed a byte it left unchanged");
    }
    const auto a = engine.openView("edits", 1), b = engine.openView("independent", 1);
    check(a == engine.openView("edits", 1), "the same branch generation obtained two live roots");
    auto first = a->open("src/x.txt", true), second = a->open("src/x.txt", true), conflicting = a->open("src/x.txt", true);
    const auto original = a->stat(first);
    for (auto* h : {&first, &second, &conflicting}) check(read(*a, *h) == "abcdefgh", "writers did not observe common preimage");
    put(*a, first, 1, "X");
    put(*a, second, 5, "Y");
    rejects(Code::stale, [&] { put(*a, conflicting, 1, "Z"); });
    rejects(Code::stale, [&] { put(*a, second, 1, "Z"); });
    check(a->usage().privateBlocks == 1 && b->usage().privateBlocks == 0, "small writes did not remain private to one block and branch");
    check(read(*a, "src/x.txt") == "aXcdeYgh" && read(*b, "src/x.txt") == "abcdefgh", "stale writes did not preserve the other member or isolate the branch");
    rejects(Code::writersPending, [&] { a->checkpoint(); });
    first.releaseWriter();
    second.releaseWriter();
    conflicting.releaseWriter();

    auto whole = a->open("src/alpha.txt", true), adjacent = a->open("src/alpha.txt", true), overwrite = a->open("src/alpha.txt", true);
    for (auto* h : {&whole, &adjacent, &overwrite}) check(read(*a, *h) == "Alpha", "whole-file writers did not share a preimage");
    put(*a, adjacent, 0, "a");
    put(*a, whole, 0, "AlphA");
    rejects(Code::stale, [&] { put(*a, overwrite, 0, "Olpha"); });
    check(read(*a, whole) == "alphA", "whole-file merge overwrote a newer independent byte");
    put(*a, whole, 0, "Alpha");
    whole.releaseWriter();
    adjacent.releaseWriter();
    overwrite.releaseWriter();

    auto large = a->open("large.bin", true), sparse = a->create("empty.bin", fileMode);
    std::exception_ptr largeError, sparseError;
    std::thread writer([&] {
        try { put(*a, large, blockSize, std::string(blockSize, 'n')); }
        catch (...) { largeError = std::current_exception(); }
    });
    try {
        a->truncate(sparse, blockSize * 8);
        put(*a, sparse, blockSize * 7 + 1, "u");
    } catch (...) { sparseError = std::current_exception(); }
    writer.join();
    if (largeError) std::rethrow_exception(largeError);
    if (sparseError) std::rethrow_exception(sparseError);
    check(read(*a, "empty.bin", 4, blockSize * 7) == std::string("\0u\0\0", 4), "sparse extent is not zero-filled");
    a->truncate(large, blockSize + 3);
    a->truncate(large, blockSize * 2);
    check(read(*a, "large.bin", 6, blockSize) == std::string("nnn\0\0\0", 6), "truncate/re-extend revived bytes");
    const auto blocks = a->usage().privateBlocks;
    auto reverted = a->open("src/alpha.txt", true);
    put(*a, reverted, 0, "Q");
    put(*a, reverted, 0, "A");
    check(a->usage().privateBlocks == blocks, "reverting a block did not retire its private representation");
    large.releaseWriter();
    sparse.releaseWriter();
    reverted.releaseWriter();
    const auto checkpoint = a->checkpoint();
    const auto& edited = changed(checkpoint, "src/x.txt");
    check(edited.fileId == original.fileId && edited.baseFileId == original.fileId && edited.revision > original.revision,
          "checkpoint lost file identity or revision");
    check(std::none_of(checkpoint.changes.begin(), checkpoint.changes.end(), [](const Entry& entry) {
        return entry.path == "src/alpha.txt";
    }), "net-zero file became a contribution");
    check(a->checkpoint().id == checkpoint.id && a->usage().privateBlocks == 0, "no-change checkpoint created a new manifest or retained durable blocks");
    return checkpoint;
}

static Checkpoint namespaceChanges(Engine& engine) {
    const auto a = engine.openView("moves", 1);
    auto old = a->open("src/x.txt"), alpha = a->open("src/alpha.txt"), src = a->open("src");
    rejects(Code::notEmpty, [&] { a->remove(src, "src"); });
    rejects(Code::invalidPath, [&] { a->rename(src, "src", "src/child", false); });
    rejects(Code::exists, [&] { a->rename(alpha, "src/alpha.txt", "src/x.txt", false); });
    a->rename(alpha, "src/alpha.txt", "src/X.txt", true);
    check(read(*a, old) == "abcdefgh" && read(*a, "src/x.txt") == "Alpha", "rename replace retargeted an existing open handle");
    rejects(Code::stale, [&] { a->parent(old); });
    rejects(Code::stale, [&] { a->canonicalPath(old); });
    auto empty = a->create("folder", directoryMode);
    empty.releaseWriter();
    auto updatedSrc = a->open("src"), root = a->open("");
    check(a->parent(root).fileId == a->stat(root).fileId && a->canonicalPath(root).empty(), "root handle did not resolve to the root");
    a->rename(updatedSrc, "src", "folder/Renamed", false);
    check(a->parent(updatedSrc).fileId == a->stat(empty).fileId, "moved directory handle retained the old parent");
    check(read(*a, "folder/renamed/x.txt") == "Alpha" && a->canonicalPath(alpha) == "folder/Renamed/X.txt",
          "directory move lost a file or its original spelling");
    a->rename(updatedSrc, "folder/Renamed", "Renamed", false);
    a->rename(updatedSrc, "Renamed", "RENAMED", false);
    check(a->parent(updatedSrc).fileId == a->stat(root).fileId && a->canonicalPath(alpha) == "RENAMED/X.txt",
          "path lookup did not follow a move back to root and a case-only rename");
    const auto checkpoint = a->checkpoint();
    const auto& removedEntry = changed(checkpoint, "src/x.txt");
    const auto& movedEntry = changed(checkpoint, "RENAMED/X.txt");
    check(removedEntry.mode == 0 && removedEntry.baseFileId == a->stat(old).fileId &&
          movedEntry.mode == executableMode && !movedEntry.baseFileId,
          "moving and replacing directories lost the delta endpoints or baseline identity");
    const auto recreated = engine.openView("recreated", 1);
    auto removed = recreated->open("src/x.txt");
    const auto oldId = recreated->stat(removed).fileId;
    recreated->remove(removed, "src/x.txt");
    auto replacement = recreated->create("src/x.txt", fileMode);
    put(*recreated, replacement, 0, "abcdefgh");
    replacement.releaseWriter();
    const auto recreatedCheckpoint = recreated->checkpoint();
    const auto& recreatedEntry = changed(recreatedCheckpoint, "src/x.txt");
    check(recreatedEntry.fileId != oldId && recreatedEntry.baseFileId == oldId && read(*recreated, removed) == "abcdefgh",
          "same-byte recreation lost baseline identity or retargeted an old handle");

    const auto snapshot = engine.openSnapshot("candidate", checkpoint.changes);
    check(snapshot->readOnly() && read(*snapshot, "RENAMED/X.txt") == "Alpha" && snapshot->stat("folder").mode == directoryMode,
          "snapshot did not reproduce the fixed candidate including empty directories");
    rejects(Code::readOnly, [&] { snapshot->create("forbidden", fileMode); });
    return checkpoint;
}

static void recovery(Fixture& f, std::unique_ptr<Engine>& engine, const Checkpoint& edits, const Checkpoint& moves) {
    {
        const auto previous = engine->openView("edits", 1);
        auto old = previous->open("src/x.txt", true);
        const auto renewed = engine->openView("edits", 2, edits.id);
        rejects(Code::staleGeneration, [&] { read(*previous, old, 1); });
        rejects(Code::staleGeneration, [&] { put(*previous, old, 0, "Z"); });
        check(renewed->sequence() == edits.seq && read(*renewed, "src/x.txt") == "aXcdeYgh" &&
              renewed->stat("src/x.txt").fileId == changed(edits, "src/x.txt").fileId,
              "generation replacement did not restore durable content and identities");
    }
    auto restarted = f.engine();
    rejects(Code::staleGeneration, [&] { restarted.openView("moves", 2, moves.id); });

    Checkpoint after;
    {
        const auto dirty = engine->openView("dirty", 1);
        const auto before = dirty->checkpoint();
        auto file = dirty->open("src/x.txt", true);
        put(*dirty, file, 0, "Z");
        rejects(Code::unconfirmed, [&] { engine->openView("dirty", 2, before.id); });
        dirty->flush();
        rejects(Code::unconfirmed, [&] { engine->openView("dirty", 2, before.id); });
        file.releaseWriter();
        after = dirty->checkpoint();
    }
    engine.reset();
    rejects(Code::staleGeneration, [&] { restarted.openView("moves", 1, moves.id); });
    const auto restored = restarted.openView("moves", 2, moves.id);
    check(read(*restored, "RENAMED/X.txt") == "Alpha" && restored->stat("folder").mode == directoryMode,
          "new engine could not recover a moved directory from disk");
    rejects(Code::notFound, [&] { restored->stat("src"); });
    check(read(*restarted.openView("dirty", 2, after.id), "src/x.txt") == "Zbcdefgh", "acknowledged durable tail was not recoverable");

    const auto digest = changed(edits, "src/x.txt").object;
    editCatalog(f, "UPDATE content_objects SET body=X'6158636465596721' WHERE digest='" + digest + "'");
    rejects(Code::corrupt, [&] { restarted.openView("edits", 3, edits.id); });
    const auto before = restarted.stats();
    const auto ready = restarted.openView("edits", 3, edits.id, false, detail::hashOf("reopen-edits"));
    const auto opened = restarted.stats();
    check(ready->sequence() == edits.seq && ready->stat("src/x.txt").size == 8 &&
          opened.validatedObjects == before.validatedObjects && opened.validatedObjectBytes == before.validatedObjectBytes,
          "attested installation validated object bodies before access");
    rejects(Code::corrupt, [&] { read(*ready, "src/x.txt", 7); });
    const auto damaged = restarted.stats();
    check(damaged.validatedObjects == opened.validatedObjects + 1 && damaged.validatedObjectBytes == opened.validatedObjectBytes + 8,
          "failed prefix read did not hash the complete catalog object");
    check(read(*ready, "src/alpha.txt") == "Alpha", "attested installation lost an unaffected path");
    fs::remove(f.journal / (moves.id + ".checkpoint"));
    rejects(Code::corrupt, [&] { restarted.openView("moves", 3, moves.id); });
}

static void sharedVersionNamespace(Fixture& f) {
    auto engine = f.engine();
    auto a = engine.openView("shared-namespace-a", 1);
    auto b = engine.openView("shared-namespace-b", 1);
    auto old = a->open("src/x.txt");
    const auto oldTree = a;
    const auto alpha = a->stat("src/alpha.txt");
    const auto x = a->stat(old);
    const auto source = f.entries[0].object;
    std::vector<Entry> changes{
        {"src/alpha.txt", {}, 0, 0},
        {"src/ALPHA.txt", source, alpha.size, alpha.mode, alpha.fileId},
        {"src/x.txt", {}, 0, 0},
        {"src/Keep.txt", source, alpha.size, fileMode, x.fileId},
    };
    {
        auto draft = a->open("unicode.txt", true);
        a->truncate(draft, 0);
    }
    a = engine.switchView("shared-namespace-a", 1, 1, changes).first;
    const auto built = a->usage().indexedNodesBuilt;
    std::reverse(changes.begin(), changes.end());
    b = engine.switchView("shared-namespace-b", 1, 0, changes).first;
    check(built == 4 && b->usage().indexedNodesBuilt == built && b->usage().privateNodes == 1,
          "equivalent switch inputs did not share their sparse immutable index");
    check(a->stat("SRC/alpha.TXT").revision == 2 && b->stat("SRC/alpha.TXT").revision == 1,
          "shared index leaked a group's file revision");
    check(read(*oldTree, old) == "abcdefgh" && read(*a, "SRC/KEEP.TXT") == "Alpha",
          "a switch retargeted a previously opened file or lost its replacement");

    auto dir = a->open("src"), movedChild = a->open("src/ALPHA.txt"), peerDir = b->open("src");
    check(a->list(dir, "alpha.txt", 1).at(0).name == "Keep.txt", "case-folded marker did not advance past the recased slot");
    a->rename(dir, "src", "Taken", false);
    auto replacement = a->create("src", directoryMode);
    replacement.releaseWriter();
    check(a->list(replacement).empty() && a->canonicalPath(movedChild) == "Taken/ALPHA.txt" &&
          b->canonicalPath(peerDir) == "src" && b->list(peerDir).size() == 2,
          "moving or recreating a directory exposed a masked child or modified another branch's parent");
    auto consumed = a->create("Taken/0.txt", fileMode);
    consumed.releaseWriter();
    const auto revision = a->stat(dir).revision;
    const auto firstPage = a->list(dir, {}, 1, revision);
    check(firstPage.at(0).name == "0.txt", "directory page did not start with the new private file");
    a->remove(consumed, "Taken/0.txt");
    const auto nextPage = a->list(dir, firstPage.at(0).name, 1, revision);
    check(nextPage.at(0).name == "ALPHA.txt", "deleting an already listed slot invalidated an unchanged suffix");
    auto deleted = a->open("Taken/KEEP.TXT");
    a->remove(deleted, "Taken/keep.txt");
    rejects(Code::stale, [&] { a->list(dir, nextPage.at(0).name, 1, revision); });
    const auto finalRevision = a->stat(dir).revision;
    auto unseen = a->create("Taken/Z.txt", fileMode);
    unseen.releaseWriter();
    rejects(Code::stale, [&] { a->list(dir, "ALPHA.txt", 1, finalRevision); });
    a->remove(unseen, "Taken/Z.txt");
    check(a->list(dir).size() == 1 && read(*a, deleted) == "Alpha" && b->list(peerDir).size() == 2,
          "private deletion walked through a tombstone or retargeted an old handle");
    rejects(Code::notFound, [&] { a->stat("Taken/Keep.txt"); });
    rejects(Code::notFound, [&] { b->stat("src/x.txt"); });

    const auto saved = a->checkpoint();
    const auto restored = engine.openView("shared-namespace-a", 2, saved.id);
    const auto restoredBuilt = restored->usage().indexedNodesBuilt;
    const auto reused = engine.openView("shared-namespace-a", 3, saved.id);
    check(restoredBuilt == reused->usage().indexedNodesBuilt &&
          reused->usage().privateNodes == 1 && reused->stat("TAKEN/alpha.txt").name == "ALPHA.txt",
          "repeated historical restore cloned private nodes or lost exact spelling");
    auto empty = reused->open("src");
    check(reused->list(empty).empty() && read(*reused, "Taken/alpha.txt") == "Alpha",
          "historical restore reattached a deleted descendant to the recreated directory");

    const auto snapshot = engine.openSnapshot("shared-namespace-snapshot", saved.changes);
    const auto snapshotBuilt = snapshot->usage().indexedNodesBuilt;
    auto shuffled = saved.changes;
    std::reverse(shuffled.begin(), shuffled.end());
    const auto another = engine.openSnapshot("shared-namespace-another", shuffled);
    auto candidate = another->open("Taken");
    check(another->readOnly() && another->usage().indexedNodesBuilt == snapshotBuilt &&
          another->list(candidate).at(0).name == "ALPHA.txt" && read(*snapshot, "Taken/ALPHA.txt") == "Alpha",
          "two immutable candidate roots did not share their validated directory index");
}

static void installedMappings(const Fixture& fixture) {
    auto engine = fixture.engine();
    const auto ids = engine.openView("mapping-ids", 1);
    const auto allocateDirectory = [&](const char* path) {
        auto directory = ids->create(path, directoryMode);
        return ids->stat(directory).fileId;
    };
    const auto directoryId = allocateDirectory("first");
    const auto otherId = allocateDirectory("second");

    const auto install = [&](const char* group, const std::vector<Entry>& changes) {
        const auto token = detail::hashOf(group);
        const auto baseline = engine.openView(group, 1, {}, false, token);
        rejects(Code::writersPending, [&] { baseline->open("src/x.txt", true); });
        auto installed = engine.switchView(group, 1, 0, changes, token);
        const auto proof = installed.first->mappingAttestation();
        check(proof && proof->checkpointId == installed.second.id && proof->seq == installed.second.seq,
              "effective mapping proof was not bound to the installed receipt");
        return std::make_pair(std::move(installed.first), *proof);
    };
    const std::vector<Entry> expected{
        {"src/x.txt", detail::hashOf("first"), 5, fileMode},
        {"src/alpha.txt", detail::hashOf("second"), 6, executableMode},
        {"new-dir", {}, 0, directoryMode, directoryId},
        {"unicode.txt", {}, 0, 0},
    };
    const auto [correct, proof] = install("mapping-correct", expected);

    auto changes = expected;
    std::reverse(changes.begin(), changes.end());
    const auto reordered = install("mapping-reordered", changes).second;
    check(reordered.checkpointId != proof.checkpointId && reordered.mapping == proof.mapping,
          "equivalent installed mappings depended on their input order or receipt");

    changes = expected;
    std::swap(changes[0].object, changes[1].object);
    std::swap(changes[0].size, changes[1].size);
    const auto [swapped, swappedProof] = install("mapping-swapped", changes);
    check(read(*swapped, "src/x.txt") == "second" && read(*swapped, "src/alpha.txt") == "first" &&
          swappedProof.mapping != proof.mapping, "valid objects at the wrong paths reused the original mapping proof");

    changes = expected;
    changes[2].fileId = otherId;
    const auto [otherDirectory, directoryProof] = install("mapping-directory", changes);
    const auto directory = otherDirectory->stat("new-dir");
    check(directory.mode == directoryMode && directory.fileId == otherId && directoryProof.mapping != proof.mapping,
          "a replaced directory identity reused the original mapping proof");

    changes = expected;
    changes[1].mode = fileMode;
    const auto [otherMode, modeProof] = install("mapping-mode", changes);
    check(otherMode->stat("src/alpha.txt").mode == fileMode && modeProof.mapping != proof.mapping,
          "a file mode change reused the original mapping proof");

    changes = expected;
    changes.pop_back();
    const auto [notRemoved, deletionProof] = install("mapping-no-tombstone", changes);
    rejects(Code::notFound, [&] { correct->stat("unicode.txt"); });
    check(notRemoved->stat("unicode.txt").mode == fileMode && deletionProof.mapping != proof.mapping,
          "an omitted tombstone reused the original mapping proof");

    auto reader = correct->open("src/x.txt");
    check(read(*correct, reader) == "first", "installation reservation blocked a legitimate read");
    const auto origins = correct->baselineFileIds(proof.checkpointId, proof.mapping, proof.seq, {"src/x.txt", "new-dir"});
    check(origins == std::vector<uint64_t>{ids->stat("src/x.txt").fileId, 0},
          "held proof did not expose the baseline origins it binds");
    const auto token = detail::hashOf("mapping-correct"), wrong = detail::hashOf("wrong");
    rejects(Code::staleGeneration, [&] { engine.switchView("mapping-correct", 1, proof.seq, expected); });
    rejects(Code::staleGeneration, [&] { engine.switchView("mapping-correct", 1, proof.seq, expected, wrong); });
    rejects(Code::staleGeneration, [&] { correct->finishRestore(wrong, 1, proof.seq, proof.checkpointId); });
    rejects(Code::stale, [&] { correct->finishRestore(token, 1, proof.seq + 1, proof.checkpointId); });
    rejects(Code::writersPending, [&] { correct->open("src/x.txt", true); });
    rejects(Code::writersPending, [&] { correct->chmod(reader, executableMode); });
    check(correct->mappingAttestation().has_value(), "a rejected writer invalidated the held proof");
    correct->finishRestore(token, 1, proof.seq, proof.checkpointId);
    auto writer = correct->open("src/x.txt", true);
    put(*correct, writer, 0, "F");
    correct->finishRestore(token, 1, proof.seq, proof.checkpointId);
    writer.releaseWriter();
    check(read(*correct, reader) == "First" && !correct->mappingAttestation(),
          "matching release did not allow writes, or the old proof survived them");
    rejects(Code::stale, [&] { correct->baselineFileIds(proof.checkpointId, proof.mapping, proof.seq, {"src/x.txt"}); });

    std::vector<Entry> fresh{
        {"allocated/zeta", detail::hashOf("second"), 6, fileMode},
        {"allocated/alpha", detail::hashOf("first"), 5, fileMode},
        {"allocated", {}, 0, directoryMode},
    };
    const auto [allocated, allocatedProof] = install("mapping-fresh-allocation", fresh);
    const auto noAllocations = detail::hashOf(std::string("OMPALLOC01") + std::string(8, '\0'));
    check(proof.allocations == noAllocations, "existing IDs were reported as native allocations");

    std::string evidence = "OMPALLOC01";
    const auto appendNumber = [&](uint64_t value) {
        for (unsigned byte = 0; byte < 8; ++byte, value >>= 8) evidence.push_back(static_cast<char>(value & 0xff));
    };
    for (auto entry = fresh.rbegin(); entry != fresh.rend(); ++entry) {
        entry->fileId = allocated->stat(entry->path).fileId;
        appendNumber(entry->path.size());
        evidence += entry->path;
        appendNumber(entry->fileId);
    }
    appendNumber(fresh.size());
    check(allocatedProof.allocations == detail::hashOf(evidence) && allocatedProof.allocations != noAllocations,
          "native allocation proof did not bind fresh installed path identities");
    const auto reused = install("mapping-reused-allocation", fresh).second;
    check(reused.mapping == allocatedProof.mapping && reused.allocations == noAllocations,
          "reusing the very same installed identities was reported as allocating them");
}

static void rebuiltAncestorsAndRevisions(Fixture& fixture) {
    Checkpoint saved;
    uint64_t originalFileId, ephemeralRemoval, revertedRevision, moveRevision, leafMove, leafRemoval;
    {
        auto engine = fixture.engine();
        const auto view = engine.openView("rebuild", 1);
        originalFileId = view->stat("rebuild/d/sub/x").fileId;
        auto subtree = view->open("rebuild/d/sub");
        view->rename(subtree, "rebuild/d/sub", "rebuild/held", false);
        auto oldDir = view->open("rebuild/d");
        view->remove(oldDir, "rebuild/d");
        auto dir = view->create("rebuild/d", directoryMode);
        dir.releaseWriter();
        auto moved = view->open("rebuild/held");
        view->rename(moved, "rebuild/held", "rebuild/d/sub", false);
        moveRevision = view->sequence();

        auto ephemeral = view->create("ephemeral", fileMode);
        put(*view, ephemeral, 0, "temporary");
        ephemeral.releaseWriter();
        view->remove(ephemeral, "ephemeral");
        ephemeralRemoval = view->sequence();

        auto draftDir = view->create("overlay", directoryMode);
        draftDir.releaseWriter();
        auto leaf = view->create("overlay/leaf", fileMode);
        put(*view, leaf, 0, "new");
        leaf.releaseWriter();
        draftDir = view->open("overlay");
        view->rename(draftDir, "overlay", "overlay-moved", false);
        leafMove = view->sequence();
        view->remove(leaf, "overlay-moved/leaf");
        leafRemoval = view->sequence();
        draftDir = view->open("overlay-moved");
        view->remove(draftDir, "overlay-moved");

        auto restoredByte = view->open("src/alpha.txt", true);
        put(*view, restoredByte, 0, "z");
        put(*view, restoredByte, 0, "A");
        restoredByte.releaseWriter();
        revertedRevision = view->stat(restoredByte).revision;
        saved = view->checkpoint();
        const auto snapshot = engine.openSnapshot("rebuilt", saved.changes);
        check(read(*snapshot, "rebuild/d/sub/x") == "retained" && snapshot->stat("rebuild/d/sub/x").fileId == originalFileId,
              "candidate lost a retained child below a recreated ancestor");
        check(std::none_of(saved.changes.begin(), saved.changes.end(), [](const Entry& entry) {
            return entry.path == "ephemeral" || entry.path == "src/alpha.txt" || entry.path == "overlay-moved/leaf";
        }), "tombstone-only or reverted-path evidence leaked into net changes");
    }
    auto restarted = fixture.engine();
    const auto backed = restarted.openView("rebuild", 2, saved.id);
    const auto checkpoint = backed->capture();
    check(read(*backed, "rebuild/d/sub/x") == "retained" && backed->stat("rebuild/d/sub/x").fileId == originalFileId,
          "restored checkpoint lost a retained child below a recreated ancestor");
    check(revisionOf(checkpoint, "rebuild/held/x") == moveRevision &&
          revisionOf(checkpoint, "rebuild/d/sub/x") == moveRevision &&
          revisionOf(checkpoint, "overlay/leaf") == leafMove && revisionOf(checkpoint, "overlay-moved/leaf") == leafRemoval &&
          revisionOf(checkpoint, "ephemeral") == ephemeralRemoval && revisionOf(checkpoint, "src/alpha.txt") == revertedRevision,
          "checkpoint lost direct move, tombstone or reversion evidence across restart");
}

static void unicodeAndRenameFences(Engine& engine) {
    const auto view = engine.openView("conflicts", 1);
    auto a = view->open("unicode.txt", true), b = view->open("unicode.txt", true), partial = view->open("unicode.txt", true);
    check(read(*view, a) == u8"\u00e9" && read(*view, b) == u8"\u00e9" && read(*view, partial) == u8"\u00e9",
          "Unicode writers did not observe the same input");
    put(*view, a, 0, u8"\u00ea");
    rejects(Code::stale, [&] { put(*view, b, 0, u8"\u03a9"); });
    rejects(Code::stale, [&] { put(*view, partial, 0, "\xce"); });
    check(read(*view, "unicode.txt") == u8"\u00ea", "stale Unicode writers synthesized a different scalar");

    auto l = view->open("unicode-pair.txt", true), r = view->open("unicode-pair.txt", true);
    check(read(*view, l) == u8"\u00e9\u00e9" && read(*view, r) == u8"\u00e9\u00e9", "Unicode pair preimage is invalid");
    put(*view, l, 0, u8"\u00ea\u00e9");
    put(*view, r, 0, u8"\u00e9\u03a9");
    check(read(*view, "unicode-pair.txt") == u8"\u00ea\u03a9", "independent Unicode scalars did not merge");

    auto replacement = view->create("replace", fileMode);
    put(*view, replacement, 0, "replacement");
    auto d = view->open("targets/d"), e = view->open("targets/e");
    view->rename(d, "targets/d", "targets/away", false);
    e = view->open("targets/e");
    view->rename(e, "targets/e", "targets/d", false);
    rejects(Code::stale, [&] { view->rename(replacement, "replace", "targets/d/x", true); });
    check(read(*view, "targets/d/x") == "second", "stale replace overwrote a child of a substituted parent");

    auto expectedDestination = view->open("replace");
    auto destination = view->open("targets/d/x");
    view->remove(destination, "targets/d/x");
    rejects(Code::stale, [&] { view->rename(expectedDestination, "replace", "targets/d/x", true); });
    check(read(*view, "replace") == "replacement", "stale rename after destination deletion moved its source");
    rejects(Code::notFound, [&] { view->stat("targets/d/x"); });
}

static void deleteFences(Engine& engine) {
    const auto view = engine.openView("delete", 1);
    auto stale = view->open("src/x.txt"), writer = view->open("src/x.txt", true);
    put(*view, writer, 0, "Z");
    rejects(Code::stale, [&] { view->prepareDelete(stale, "src/x.txt"); });

    auto owner = view->open("src/x.txt"), last = view->open("src/x.txt");
    view->prepareDelete(owner, "src/x.txt");
    owner = Handle{};
    rejects(Code::deletePending, [&] { put(*view, writer, 0, "Q"); });
    auto directory = view->open("src");
    rejects(Code::deletePending, [&] { view->rename(directory, "src", "other", false); });
    rejects(Code::writersPending, [&] { view->checkpoint(); });
    view->cancelDelete(last);
    put(*view, writer, 0, "Q");

    auto temporary = view->open("src/x.txt", true);
    view->prepareDelete(temporary, "src/x.txt", true);
    view->cancelDelete(temporary);
    view->truncate(temporary, 0);
    put(*view, temporary, 0, "temporary");
    rejects(Code::deletePending, [&] { view->truncate(writer, 0); });
    temporary = Handle{};
    writer.releaseWriter();
    view->flush();
    rejects(Code::writersPending, [&] { view->capture(); });
    view->finishDelete(last, "src/x.txt");
    rejects(Code::notFound, [&] { view->stat("src/x.txt"); });
    check(changed(view->checkpoint(), "src/x.txt").mode == 0, "cleanup on a different descriptor did not publish the deletion");
}

static void objectIntegrity(Fixture& fixture, Engine& engine) {
    const auto view = engine.openView("integrity", 1);
    const auto object = fixture.objects / detail::hashOf("good");
    auto damaged = view->open("integrity/cold", true);
    rejects(Code::corrupt, [&] { read(*view, damaged, 3); });
    const auto seq = view->sequence();
    rejects(Code::corrupt, [&] { put(*view, damaged, 1, "O"); });
    check(view->sequence() == seq && view->usage().privateBlocks == 0, "failed partial write published an edit");
    put(*view, damaged, 0, "fine");
    check(read(*view, damaged) == "fine", "full overwrite depended on the corrupt base");
    put(*view, damaged, 1, "I");
    check(read(*view, damaged) == "fIne", "edit of fully private contents depended on the corrupt base");
    damaged.releaseWriter();
    const auto beforeStream = engine.stats();
    rejects(Code::corrupt, [&] { read(*view, "integrity/stream", detail::ioChunk); });
    const auto afterStream = engine.stats();
    check(afterStream.validatedObjects == beforeStream.validatedObjects + 1 &&
          afterStream.validatedObjectBytes == beforeStream.validatedObjectBytes + detail::ioChunk + 1,
          "failed stream read did not hash the complete loose object");

    check(read(*view, "integrity/blob", 4) == "BLOB", "valid BLOB did not verify and cache");
    const auto warm = engine.stats();
    check(read(*view, "integrity/blob", 4) == "BLOB" && engine.stats().validatedObjectBytes == warm.validatedObjectBytes,
          "reading an unchanged cached BLOB repeated payload validation");
    editCatalog(fixture, "UPDATE content_objects SET body=X'424c4f422d62616421' WHERE digest='" + detail::hashOf("BLOB-good") + "'");
    rejects(Code::corrupt, [&] { read(*view, "integrity/blob", 4); });

    const auto beforeEmpty = engine.stats();
    check(read(*view, "integrity/empty").empty(), "valid sealed empty file did not return EOF");
    const auto afterEmpty = engine.stats();
    check(afterEmpty.validatedObjects == beforeEmpty.validatedObjects + 1 &&
          afterEmpty.validatedObjectBytes == beforeEmpty.validatedObjectBytes,
          "sealed empty object was not verified independently of its byte count");
    editCatalog(fixture, "DELETE FROM content_objects WHERE digest='" + detail::hashOf("") + "'");
    check(view->stat("integrity/empty").size == 0 && read(*view, "integrity/empty", 0).empty(),
          "lookup or an empty request unexpectedly read a missing object");
    rejects(Code::corrupt, [&] { read(*view, "integrity/empty"); });
    auto empty = view->create("integrity/new-empty", fileMode);
    check(read(*view, empty).empty(), "unsealed empty file incorrectly depended on the catalog");
    empty.releaseWriter();

    const auto detached = engine.openView("empty-detach", 1);
    auto replaced = detached->open("integrity/empty", true);
    put(*detached, replaced, 0, "x");
    detached->truncate(replaced, 0);
    check(read(*detached, replaced).empty(), "truncated private contents still depended on the missing sealed object");
    replaced.releaseWriter();
    const auto point = detached->checkpoint();
    const auto reopened = engine.openView("empty-detach", 2, point.id, false, detail::hashOf("reopen-empty"));
    check(read(*reopened, "integrity/empty").empty(), "sealing privately truncated contents reused the missing empty object");

    check(read(*view, "integrity/evicted", 2) == "go", "valid object did not verify and cache");
    const auto warmLoose = engine.stats();
    const std::string_view unrelated = "unrelated CAS write after pinning a legacy loose object";
    check(detail::ContentCatalog(fixture.root).insert(detail::hashOf(unrelated), unrelated.size(), unrelated.data()),
          "could not make an independent catalog commit");
    check(read(*view, "integrity/evicted", 2) == "go", "an unrelated commit changed the pinned loose bytes");
    const auto afterCommit = engine.stats();
    check(afterCommit.validatedObjects == warmLoose.validatedObjects &&
          afterCommit.validatedObjectBytes == warmLoose.validatedObjectBytes,
          "an unrelated catalog commit repeated verification of an unchanged pinned loose object");
    const auto writer = CreateFileW(object.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                     nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    const auto error = GetLastError();
    detail::DiskFile guard(writer);
    check(writer == INVALID_HANDLE_VALUE && error == ERROR_SHARING_VIOLATION, "a cached object identity did not exclude writers");
    for (size_t i = 0; i < 72; ++i)
        check(read(*view, "integrity/fill-" + std::to_string(i)) == "page " + std::to_string(i), "cache did not preserve object bytes");
    std::ofstream damage(object, std::ios::binary | std::ios::trunc);
    damage << "go";
    damage.close();
    check(damage.good(), "verified handles were not evicted");
    rejects(Code::corrupt, [&] { read(*view, "integrity/evicted", 2); });
    const auto replacement = fixture.root / "reinstalled-object";
    {
        std::ofstream wrong(replacement, std::ios::binary);
        wrong << "gone";
    }
    check(MoveFileExW(replacement.c_str(), object.c_str(), MOVEFILE_REPLACE_EXISTING), "could not replace the object");
    rejects(Code::corrupt, [&] { read(*view, "integrity/evicted", 2); });
    {
        std::ofstream restored(replacement, std::ios::binary);
        restored << "good";
    }
    check(MoveFileExW(replacement.c_str(), object.c_str(), MOVEFILE_REPLACE_EXISTING), "could not reinstall the object");
    check(read(*view, "integrity/evicted", 2) == "go", "reinstalled immutable bytes did not rebind to the digest");
}

// Independent zlib fixtures: one stored block, fixed-Huffman SHA-1 Git blob,
// and dynamic-Huffman SHA-256 Git blob. No production encoder is used.
static constexpr auto storedStream = "7801010600f9ff51007465737406450212";
static constexpr auto fixedBlob = "78014bcac94f523031b03463701c05a360148c8251300a46c1281805a360148c8251300a4681e3700700338e12cf";
static constexpr auto dynamicBlob = "789cedc1b10900200c00304ff1040711baf694ce82ff6ffe5192d47d35f78a3312000000c8ee3e430e22cf";
static constexpr auto fixedOid = "f25428736d585749c266161777294c54a03fba1e";
static constexpr auto dynamicOid = "6badcb44812ab4430d1733ea7b393d1fc5bb6467e779bf9850ed4520acb4a9d9";

static std::string unhex(std::string_view bytes) {
    std::string out(bytes.size() / 2, '\0');
    const std::string_view hex(detail::hex);
    for (size_t i = 0; i < out.size(); ++i)
        out[i] = static_cast<char>((hex.find(bytes[2 * i]) << 4) | hex.find(bytes[2 * i + 1]));
    return out;
}

static void retainedDecoderCorpus() {
    const auto decompress = [](const std::string& input, size_t size) {
        std::string payload(size, '\0');
        detail::RetainedInflate::zlib(reinterpret_cast<const unsigned char*>(input.data()), input.size(),
                                     reinterpret_cast<unsigned char*>(payload.data()), payload.size(), "test zlib fixture");
        return payload;
    };
    const auto stored = unhex(storedStream);
    check(decompress(stored, 6) == std::string("Q\0test", 6), "stored DEFLATE block changed bytes");
    const auto fixed = unhex(fixedBlob);
    const auto dynamic = unhex(dynamicBlob);
    const auto raw = [](char byte) { return std::string("blob 4096\0", 10) + std::string(4096, byte); };
    check(decompress(fixed, 4106) == raw('A'), "fixed-Huffman blob changed bytes");
    check(decompress(dynamic, 4106) == raw('B'), "dynamic-Huffman blob changed bytes");

    auto badStored = stored, badChecksum = dynamic;
    badStored[5] ^= 1;
    badChecksum.back() ^= 1;
    rejects(Code::corrupt, [&] { decompress(badStored, 6); });
    rejects(Code::corrupt, [&] { decompress(badChecksum, 4106); });
    rejects(Code::corrupt, [&] { decompress(dynamic + fixed, 4106); });
    rejects(Code::corrupt, [&] { decompress(dynamic.substr(0, dynamic.size() - 1), 4106); });
    rejects(Code::corrupt, [&] { decompress(dynamic, 4105); });
    rejects(Code::corrupt, [&] { decompress(dynamic, 4107); });
}

static void sharedRetainedObjects(Fixture& fixture) {
    constexpr size_t size = 4096, budget = 6144;
    editCatalog(fixture,
        "CREATE TABLE retained_content_sources (id TEXT PRIMARY KEY,byte_length INTEGER,kind TEXT,snapshot_id TEXT,"
        "object_format TEXT,object_id TEXT,byte_semantics TEXT,compressed_bytes BLOB) WITHOUT ROWID", 0);
    const auto registerSource = [&](char byte, std::string_view compressed, const std::string& oid, const char* format) {
        const auto id = detail::hashOf(std::string(size, byte));
        const auto snapshot = detail::hashOf(unhex(compressed));
        editCatalog(fixture, "INSERT INTO retained_content_sources VALUES('" + id + "',4096,'git-loose','" +
            snapshot + "','" + format + "','" + oid + "','git-blob-raw',X'" + std::string(compressed) + "')");
        return id;
    };
    const auto first = registerSource('A', fixedBlob, fixedOid, "sha1");
    const auto second = registerSource('B', dynamicBlob, dynamicOid, "sha256");
    // The compressed snapshot and Git OID are individually valid, but identify the wrong requested digest.
    const auto mismatch = registerSource('C', fixedBlob, fixedOid, "sha1");

    const std::vector<Entry> entries{{"first.bin", first, size, fileMode}, {"second.bin", second, size, fileMode},
        {"wrong.bin", mismatch, size, fileMode}, {"wrong-size.bin", first, size + 1, fileMode}};
    Engine engine(fixture.objects, fixture.journal, fixture.baseline, entries, fixture.root, budget);
    const auto a = engine.openView("retained-first", 1), b = engine.openView("retained-peer", 1),
        wrongSize = engine.openView("retained-wrong-size", 1);
    detail::ContentCatalog catalog(fixture.root);
    {
        const auto cold = catalog.lookupRead(first);
        check(cold.retained && !cold.object, "opening views eagerly installed retained bytes");
    }
    const auto cold = engine.stats();
    std::promise<void> go;
    const auto start = go.get_future().share();
    auto badRead = std::async(std::launch::async, [&] {
        start.wait();
        rejects(Code::corrupt, [&] { read(*wrongSize, "wrong-size.bin", 1); });
    });
    auto firstRead = std::async(std::launch::async, [&] { start.wait(); return read(*a, "first.bin", 32, 123); });
    auto peerRead = std::async(std::launch::async, [&] { start.wait(); return read(*b, "first.bin", 64, size - 64); });
    go.set_value();
    check(firstRead.get() == std::string(32, 'A') && peerRead.get() == std::string(64, 'A'),
          "a concurrent conflicting length prevented healthy readers from obtaining the retained blob");
    badRead.get();
    const auto warm = engine.stats();
    check(warm.retainedObjectLoads == cold.retainedObjectLoads + 1 && warm.validatedObjects == cold.validatedObjects + 1 &&
          warm.validatedObjectBytes == cold.validatedObjectBytes + size && warm.wholeBytes == size && warm.rangeBytes == 0 &&
          warm.sharedObjectWaits + warm.cleanHits > cold.sharedObjectWaits + cold.cleanHits,
          "parallel ranges did not share one verified whole-object load");
    {
        const auto installed = catalog.lookupRead(first);
        check(installed.object && installed.object->blob && installed.object->size == size && !installed.retained,
              "native read did not atomically retire the source for the BLOB");
    }
    check(read(*b, "first.bin", 1) == "A" && engine.stats().validatedObjects == warm.validatedObjects,
          "warm peer repeated validated object work");
    {
        const auto inFlight = catalog.lookupRead(second);
        check(inFlight.retained && !inFlight.object, "replacement fixture did not begin with a retained proof");
        const auto verified = detail::verifyRetained(second, *inFlight.retained, [](size_t) {});
        // Change only the advisory zlib compression level; the canonical Git
        // bytes and OID stay the same, but this is a different saved proof.
        const auto replacement = "7801" + std::string(dynamicBlob + 4);
        const auto snapshot = detail::hashOf(unhex(replacement));
        editCatalog(fixture, "UPDATE retained_content_sources SET snapshot_id='" + snapshot +
            "',compressed_bytes=X'" + replacement + "' WHERE id='" + second + "'");
        rejects(Code::corrupt, [&] { catalog.completeRetained(second, *inFlight.retained, verified.data()); });
        const auto current = catalog.lookupRead(second);
        check(!current.object && current.retained && current.retained->snapshotId == snapshot,
              "an obsolete in-flight proof wrote CAS or consumed the current source");
    }
    check(read(*a, "second.bin", size) == std::string(size, 'B'), "SHA-256 Git source did not materialize after replacement");
    const auto evicted = engine.stats();
    check(evicted.cleanEvictions > warm.cleanEvictions && evicted.cleanPeakBytes <= budget &&
          evicted.wholeBytes == size && evicted.rangeBytes == 0, "whole objects did not respect the shared cache budget");
    check(read(*a, "first.bin", size) == std::string(size, 'A'), "eviction lost the materialized historical bytes");
    const auto reloaded = engine.stats();
    check(reloaded.retainedObjectLoads == evicted.retainedObjectLoads &&
          reloaded.validatedObjects == evicted.validatedObjects + 1, "evicted bytes were not verified again from CAS");

    editCatalog(fixture, "UPDATE content_objects SET body=zeroblob(4096) WHERE digest='" + first + "'");
    rejects(Code::corrupt, [&] { read(*a, "first.bin", 1); });
    rejects(Code::corrupt, [&] { read(*a, "wrong.bin", 1); });
    {
        const auto rejected = catalog.lookupRead(mismatch);
        check(!rejected.object && rejected.retained, "digest mismatch installed a CAS row or consumed the proof");
    }
    editCatalog(fixture, "UPDATE retained_content_sources SET snapshot_id='" + std::string(64, '0') + "' WHERE id='" + mismatch + "'");
    rejects(Code::corrupt, [&] { read(*b, "wrong.bin", 1); });
    editCatalog(fixture, "DELETE FROM retained_content_sources WHERE id='" + mismatch + "'");
    rejects(Code::corrupt, [&] { read(*b, "wrong.bin", 1); });
}

static void explicitDiscard(Fixture& fixture) {
    Checkpoint confirmed, captured, newer, unrelated;
    {
        auto engine = fixture.engine();
        const auto view = engine.openView("discard", 1);
        confirmed = view->checkpoint();
        auto writer = view->open("src/x.txt", true);
        put(*view, writer, 0, "C");
        rejects(Code::writersPending, [&] { view->capture(); });
        writer.releaseWriter();
        captured = view->capture();
        const auto& edit = changed(captured, "src/x.txt");
        check(edit.baseFileId == edit.fileId && read(*engine.openSnapshot("preflight", captured.changes), "src/x.txt") == "Cbcdefgh",
              "capture did not freeze the candidate");
        rejects(Code::unconfirmed, [&] { engine.openView("discard", 2, captured.id); });
        auto next = view->open("src/x.txt", true);
        put(*view, next, 0, "N");
        next.releaseWriter();
        newer = view->checkpoint();
        unrelated = engine.openView("other-receipt", 1)->checkpoint();
        rejects(Code::staleGeneration, [&] { engine.openView("discard", 2, confirmed.id, true); });
        auto competing = fixture.engine();
        rejects(Code::staleGeneration, [&] { competing.openView("discard", 2, confirmed.id, true); });

        const auto withoutReceipt = engine.openView("no-receipt", 1);
        auto pending = withoutReceipt->open("src/x.txt", true);
        put(*withoutReceipt, pending, 0, "U");
    }
    auto restarted = fixture.engine();
    rejects(Code::unconfirmed, [&] { restarted.openView("discard", 2, confirmed.id); });
    rejects(Code::unconfirmed, [&] { restarted.openView("discard", 2, captured.id, true); });
    rejects(Code::corrupt, [&] { restarted.openView("discard", 2, unrelated.id, true); });
    const auto restored = restarted.openView("discard", 2, confirmed.id, true);
    check(restored->sequence() == confirmed.seq && read(*restored, "src/x.txt") == "abcdefgh",
          "explicit discard did not recover the selected confirmed version");
    check(read(*restarted.openSnapshot("discarded", newer.changes), "src/x.txt") == "Nbcdefgh",
          "explicit discard removed the newer immutable checkpoint evidence");
    bool archived = false;
    for (const auto& item : fs::directory_iterator(fixture.journal)) {
        if (item.path().extension() != ".discarded-tail") continue;
        const auto contents = detail::readManifest(item.path());
        if (contents.find(newer.id) != std::string::npos && contents.find(confirmed.id) != std::string::npos &&
            detail::hashOf(contents) == item.path().stem().u8string()) archived = true;
    }
    check(archived, "explicit discard did not archive the newer journal and chosen receipt");
    rejects(Code::unconfirmed, [&] { restarted.openView("no-receipt", 2); });
    const auto baseline = restarted.openView("no-receipt", 2, {}, true);
    check(baseline->sequence() == 0 && read(*baseline, "src/x.txt") == "abcdefgh",
          "explicit discard without a confirmed receipt did not return to baseline");
}

static Engine crashEngine(const fs::path& root) {
    const auto object = detail::hashOf("abcdefgh");
    return Engine(root / "objects", root / "checkpoints", detail::hashOf("crash baseline"),
                  {{"src/x.txt", object, 8, fileMode}});
}

static void abruptStop(const Fixture& fixture, const fs::path& executable) {
    std::string confirmed;
    {
        auto engine = crashEngine(fixture.root);
        confirmed = engine.openView("crash", 1)->checkpoint().id;
    }
    const auto path = fs::absolute(executable).wstring();
    std::wstring command = L"\"" + path + L"\" \"" + fixture.root.wstring() + L"\" ";
    command.append(confirmed.begin(), confirmed.end());
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION proc{};
    check(CreateProcessW(path.c_str(), command.data(), nullptr, nullptr, FALSE, 0, nullptr, nullptr, &startup, &proc),
          "could not start the crash fixture writer");
    detail::DiskFile process(proc.hProcess), thread(proc.hThread);
    if (WaitForSingleObject(proc.hProcess, 10000) != WAIT_OBJECT_0) {
        TerminateProcess(proc.hProcess, 1);
        throw std::runtime_error("crash fixture writer did not exit");
    }
    DWORD status = 0;
    check(GetExitCodeProcess(proc.hProcess, &status) && status == 42, "writer did not reach its abrupt-stop boundary");
    auto restarted = crashEngine(fixture.root);
    rejects(Code::unconfirmed, [&] { restarted.openView("crash", 3, confirmed); });
    const auto restored = restarted.openView("crash", 3, confirmed, true);
    check(read(*restored, "src/x.txt") == "abcdefgh", "forced-stop recovery did not restore the last confirmed bytes");
}

int wmain(int argc, wchar_t** argv) {
    try {
        if (argc == 3) {
            auto engine = crashEngine(argv[1]);
            const std::wstring id(argv[2]);
            std::string receipt;
            for (const wchar_t character : id) receipt.push_back(static_cast<char>(character));
            const auto branch = engine.openView("crash", 2, receipt);
            auto writer = branch->open("src/x.txt", true);
            put(*branch, writer, 0, "Z");
            TerminateProcess(GetCurrentProcess(), 42);
            return 1;
        }
        Fixture fixture;
        fixture.add("src/alpha.txt", "Alpha", executableMode);
        fixture.add("src/x.txt", "abcdefgh");
        fixture.add("large.bin", std::string(9 * 1024 * 1024, 'q'));
        fixture.add("unicode.txt", u8"\u00e9");
        fixture.add("unicode-pair.txt", u8"\u00e9\u00e9");
        fixture.add("rebuild/d/sub/x", "retained");
        fixture.add("targets/d/x", "first");
        fixture.add("targets/e/x", "second");
        fixture.add("integrity/evicted", "good", fileMode, true);
        fixture.add("integrity/blob", "BLOB-good");
        fixture.add("integrity/empty", "");
        fixture.add("integrity/stream", std::string(detail::ioChunk + 1, 's'), fileMode, true);
        {
            std::fstream bad(fixture.objects / fixture.entries.back().object, std::ios::in | std::ios::out | std::ios::binary);
            bad.seekp(detail::ioChunk);
            bad.put('x');
            bad.close();
            check(bad.good(), "could not damage the streamed object's unrequested suffix");
        }
        for (size_t i = 0; i < 72; ++i)
            fixture.add("integrity/fill-" + std::to_string(i), "page " + std::to_string(i), fileMode, true);
        fixture.entries.push_back({"integrity/cold", detail::hashOf("cold"), 4, fileMode});
        {
            std::ofstream bad(fixture.objects / detail::hashOf("cold"), std::ios::binary);
            bad << "colX";
        }
        check(detail::ContentCatalog(fixture.root).insert(detail::hashOf("cold"), 4), "could not register corrupt fixture");
        fixture.entries.push_back({"unrelated/broken.txt", std::string(64, '0'), 7, fileMode});
        auto engine = std::make_unique<Engine>(fixture.objects, fixture.journal, fixture.baseline, fixture.entries);
        indexedReads(fixture, *engine);
        lowCacheBudget(fixture);
        std::cout << "PASS indexed reads, case rules, cache bounds and missing-object errors\n";
        selectedCheckpointAndWriterRelease(fixture);
        std::cout << "PASS selected checkpoints and final writer release recovery\n";
        const auto edits = sharedChanges(*engine);
        std::cout << "PASS shared branch, stale byte-range merge, sparse COW and truncate\n";
        const auto moves = namespaceChanges(*engine);
        std::cout << "PASS replacement identity, directory moves and read-only snapshots\n";
        rebuiltAncestorsAndRevisions(fixture);
        std::cout << "PASS rebuilt ancestors retain children and durable direct path revisions\n";
        sharedVersionNamespace(fixture);
        installedMappings(fixture);
        std::cout << "PASS shared version index, namespace fences and installed mapping attestations\n";
        unicodeAndRenameFences(*engine);
        deleteFences(*engine);
        std::cout << "PASS Unicode conflicts, stale rename destinations and fenced cleanup\n";
        objectIntegrity(fixture, *engine);
        std::cout << "PASS on-access object integrity, empty files and independent full overwrites\n";
        retainedDecoderCorpus();
        sharedRetainedObjects(fixture);
        std::cout << "PASS retained source decoding, shared verification, materialization and eviction\n";
        recovery(fixture, engine, edits, moves);
        abruptStop(fixture, argv[0]);
        std::cout << "PASS durable restore, generation fencing, abrupt stop and uncertain/corrupt recovery\n";
        explicitDiscard(fixture);
        std::cout << "PASS non-publishing capture and explicit discard of a closed provider's uncertain tail\n";
    } catch (const std::exception& error) {
        std::cerr << "FAIL: " << error.what() << '\n';
        return 1;
    }
}
