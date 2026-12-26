#include "../native/workspace/core-storage.hpp"

#include <fstream>
#include <iostream>
#include <thread>

using namespace workspace;
namespace fs = std::filesystem;

static void check(bool value, const char* reason) {
    if (!value) throw std::runtime_error(reason);
}

template<class F>
static void rejects(Code code, F call) {
    try { call(); }
    catch (const Error& e) {
        if (e.code != code) throw;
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

    Fixture() { check(fs::create_directories(objects), "fixture path already exists"); }
    ~Fixture() { std::error_code error; fs::remove_all(root, error); }

    void add(std::string path, std::string_view value, uint32_t mode = fileMode) {
        auto hash = detail::hashOf(value);
        std::ofstream out(objects / hash, std::ios::binary);
        out.write(value.data(), value.size());
        out.close();
        check(out.good(), "could not create baseline fixture");
        entries.push_back({std::move(path), std::move(hash), value.size(), mode});
    }
    Engine engine() const { return Engine(objects, journal, baseline, entries); }
};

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

static Checkpoint sharedChanges(Engine& engine) {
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
    std::ofstream damaged(f.objects / digest, std::ios::binary | std::ios::trunc);
    damaged << "corrupt!";
    damaged.close();
    check(damaged.good(), "could not corrupt the released checkpoint object");
    rejects(Code::corrupt, [&] { restarted.openView("edits", 3, edits.id); });
    fs::remove(f.journal / (moves.id + ".checkpoint"));
    rejects(Code::corrupt, [&] { restarted.openView("moves", 3, moves.id); });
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
    rejects(Code::corrupt, [&] { read(*view, "integrity/cold"); });
    check(read(*view, "integrity/evicted") == "good", "valid object did not verify");
    const auto writer = CreateFileW(object.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                     nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    const auto error = GetLastError();
    detail::DiskFile guard(writer);
    check(writer == INVALID_HANDLE_VALUE && error == ERROR_SHARING_VIOLATION, "a cached object identity did not exclude writers");
    for (size_t i = 0; i < 72; ++i)
        check(read(*view, "integrity/fill-" + std::to_string(i)) == "page " + std::to_string(i), "cache did not preserve object bytes");
    std::ofstream damage(object, std::ios::binary | std::ios::trunc);
    damage << "evil";
    damage.close();
    check(damage.good(), "verified handles were not evicted");
    rejects(Code::corrupt, [&] { read(*view, "integrity/evicted"); });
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
        fixture.add("integrity/evicted", "good");
        for (size_t i = 0; i < 72; ++i)
            fixture.add("integrity/fill-" + std::to_string(i), "page " + std::to_string(i));
        fixture.entries.push_back({"integrity/cold", detail::hashOf("cold"), 4, fileMode});
        {
            std::ofstream bad(fixture.objects / detail::hashOf("cold"), std::ios::binary);
            bad << "warm";
        }
        fixture.entries.push_back({"unrelated/broken.txt", std::string(64, '0'), 7, fileMode});
        auto engine = std::make_unique<Engine>(fixture.objects, fixture.journal, fixture.baseline, fixture.entries);
        indexedReads(fixture, *engine);
        std::cout << "PASS indexed reads, case rules, cache bounds and missing-object errors\n";
        const auto edits = sharedChanges(*engine);
        std::cout << "PASS shared branch, stale byte-range merge, sparse COW and truncate\n";
        const auto moves = namespaceChanges(*engine);
        std::cout << "PASS replacement identity, directory moves and read-only snapshots\n";
        rebuiltAncestorsAndRevisions(fixture);
        std::cout << "PASS rebuilt ancestors retain children and durable direct path revisions\n";
        unicodeAndRenameFences(*engine);
        deleteFences(*engine);
        std::cout << "PASS Unicode conflicts, stale rename destinations and fenced cleanup\n";
        objectIntegrity(fixture, *engine);
        std::cout << "PASS first-load and post-eviction object integrity\n";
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
