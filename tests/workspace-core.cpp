// MSVC x64: cl /std:c++17 /EHsc /utf-8 /DNOMINMAX tests\workspace-core.cpp native\workspace\core.cpp /link bcrypt.lib
#include "../native/workspace/core-storage.hpp"
#ifdef OMP_WORKSPACE_TEMPORARY_TEST
#include "../native/workspace/core-temporary.hpp"
#endif

#include <chrono>
#include <cstdlib>
#include <fstream>
#include <future>
#include <iostream>
#include <thread>
#include <tuple>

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

static fs::path fixtureRoot() {
#ifdef _WIN32
    wchar_t* variable = nullptr;
    if (_wdupenv_s(&variable, nullptr, L"OMP_WORKSPACE_CLONE_TEST_DIR") != 0)
        throw std::runtime_error("could not read clone fixture volume");
    const std::unique_ptr<wchar_t, decltype(&std::free)> selected(variable, std::free);
    const auto parent = selected ? fs::path(selected.get()) : fs::temp_directory_path();
    const auto pid = GetCurrentProcessId();
#else
    const auto* selected = std::getenv("OMP_WORKSPACE_CLONE_TEST_DIR");
    const auto parent = selected ? fs::path(selected) : fs::temp_directory_path();
    const auto pid = getpid();
#endif
    return parent / ("conductor-core-" + std::to_string(pid));
}

struct Fixture {
    fs::path root = fixtureRoot();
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

static void editCatalog(const fs::path& storage, const std::string& statement, int changes = 1) {
#ifdef _WIN32
    using detail::SQLITE_OK;
    using detail::SQLITE_OPEN_READWRITE;
#endif
    const auto& sql = detail::sqlite();
    detail::sqlite3* raw = nullptr;
    const auto opened = sql.open_v2((storage / "objects.db").u8string().c_str(), &raw, SQLITE_OPEN_READWRITE, nullptr);
    std::unique_ptr<detail::sqlite3, decltype(sql.close)> db(raw, sql.close);
    check(opened == SQLITE_OK, "could not open fixture catalog for edit");
    check(sql.exec(db.get(), statement.c_str(), nullptr, nullptr, nullptr) == SQLITE_OK && sql.changes(db.get()) == changes,
          "fixture catalog statement failed or changed the wrong number of rows");
}

static void editCatalog(const Fixture& fixture, const std::string& statement, int changes = 1) {
    editCatalog(fixture.root, statement, changes);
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

static void checkSameInfo(const Info& before, const Info& after) {
    check(before.fileId == after.fileId && before.revision == after.revision &&
          before.size == after.size && before.mode == after.mode,
          "temporary sharing changed a file identity, revision, size, or mode");
}

static void removeAt(View& view, std::string_view path) {
    auto handle = view.open(path);
    view.remove(handle, path);
}

static CacheStats waitForSharing(Engine& engine, size_t pending, const char* reason) {
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(5);
    for (;;) {
        const auto stats = engine.stats();
        // The sample that first observes quiescence may have read payload and hits before completion.
        if (stats.dedupPending == pending && stats.dedupInFlight == 0) return engine.stats();
        check(std::chrono::steady_clock::now() < deadline, reason);
        std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
}

static void temporarySharingLifecycle() {
    constexpr auto first = "deps/pkg.bin", second = "deps/nested/other.bin", tracked = "tracked.bin";
    constexpr size_t boundary = 256 * 1024;
    std::string body(boundary + 37, '\0');
    for (size_t i = 0; i < body.size(); ++i) body[i] = static_cast<char>((i * 17 + i / blockSize) % 251);

    Fixture f;
    f.add(".gitignore", "deps/\ntracked.bin\n");
    f.add(tracked, "protected source");
    auto engine = f.engine();
    auto a = engine.openView("sharing-a", 1);
    auto b = engine.openView("sharing-b", 1);
    a->create("deps", directoryMode);
    b->create("deps", directoryMode);
    b->create("deps/nested", directoryMode);
    const auto base = engine.stats();

    auto aWriter = a->create(first, fileMode);
    put(*a, aWriter, 0, body);
    const auto firstAllocation = engine.stats().privatePayloadBytes;
    auto bWriter = b->create(second, fileMode);
    const std::string_view bytes(body);
    size_t start = 0;
    for (const auto end : {blockSize - 1, blockSize + 1, boundary - 1, boundary + 1, body.size()}) {
        put(*b, bWriter, start, bytes.substr(start, end - start));
        start = end;
    }
    const auto aInfo = a->stat(aWriter), bInfo = b->stat(bWriter);
    const auto aSeq = a->sequence(), bSeq = b->sequence();
    check(aInfo.fileId != bInfo.fileId, "fixture did not allocate distinct file identities");
    a->flush();
    b->flush();
    const auto before = engine.stats();
    check(!a->checkpointStatus().dirty && !b->checkpointStatus().dirty,
          "fsync did not take both tails to the already-synchronized state");
    check(before.dedupHits == base.dedupHits && before.dedupIndexEntries == base.dedupIndexEntries &&
          before.privatePayloadBytes >= firstAllocation + body.size(),
          "fsync shared an outstanding writer or failed to start with two real allocations");
    rejects(Code::writersPending, [&] { b->checkpoint(); }, second);
    rejects(Code::writersPending, [&] { engine.switchView("sharing-b", 1, bSeq, {}); }, second);

    aWriter = Handle{};
    a->flushReleasedWriters();
    const auto one = waitForSharing(engine, 1, "idle work did not seal A while B still had a writer");
    check(one.dedupIndexEntries == base.dedupIndexEntries + 1 && one.dedupHits == base.dedupHits &&
          b->writableHandles() == 1 && one.privatePayloadBytes == before.privatePayloadBytes,
          "one idle branch did not seal independently of the other branch's outstanding writer");
    bWriter = Handle{};
    b->flushReleasedWriters();
    const auto shared = waitForSharing(engine, 0, "idle work skipped the already-synchronized tail after final release");
    check(shared.dedupIndexEntries == one.dedupIndexEntries && shared.dedupHits == one.dedupHits + 1 &&
          shared.dedupMatchedBytes == one.dedupMatchedBytes + body.size() &&
          shared.privatePayloadBytes == firstAllocation && shared.dedupCompareBytes > one.dedupCompareBytes &&
          shared.dedupPending == 0 && shared.dedupInFlight == 0,
          "idle release after fsync failed to consolidate the actual differently segmented allocations");
    check(a->sequence() == aSeq && b->sequence() == bSeq, "sharing emitted a logical edit");
    checkSameInfo(aInfo, a->stat(first));
    checkSameInfo(bInfo, b->stat(second));
    check(read(*a, first, body.size() + 1) == body && read(*b, second, body.size() + 1) == body,
          "sharing changed a cross-boundary body or EOF");

    {
        auto writer = b->open(tracked, true);
        b->truncate(writer, 0);
        put(*b, writer, 0, body);
    }
    const auto trackedSave = b->checkpoint();
    check(changed(trackedSave, tracked).object == detail::hashOf(body) &&
          std::none_of(trackedSave.changes.begin(), trackedSave.changes.end(),
                       [](const auto& entry) { return entry.path.compare(0, 4, "deps") == 0; }) &&
          engine.stats().dedupHits == shared.dedupHits && engine.stats().privatePayloadBytes == firstAllocation,
          "a protected path was treated as temporary or an ignored path was persisted");

    {
        auto file = a->open(first);
        a->chmod(file, executableMode);
    }
    a->flushReleasedWriters();
    const auto chmod = waitForSharing(engine, 0, "mode change left a pending body");
    check(a->stat(first).mode == executableMode && b->stat(second).mode == fileMode &&
          chmod.dedupHits == shared.dedupHits, "mode changes crossed a branch or resealed content");
    auto edited = body;
    for (const auto patch : {"xyz", "123", "ABC"}) {
        {
            auto writer = a->open(first, true);
            auto stale = a->open(first, true);
            put(*a, writer, boundary - 1, patch);
            rejects(Code::stale, [&] { put(*a, stale, boundary - 1, "!"); });
        }
        edited.replace(boundary - 1, 3, patch);
        a->checkpoint();
        const auto now = engine.stats();
        const auto current = a->stat(first);
        check(current.fileId == aInfo.fileId && current.mode == executableMode &&
              read(*a, first, edited.size()) == edited && read(*b, second, body.size()) == body,
              "repeated boundary-crossing COW changed the peer body or local identity");
        check(now.dedupIndexEntries == shared.dedupIndexEntries + 1 &&
              now.privatePayloadBytes > firstAllocation && now.privatePayloadBytes <= firstAllocation + 2 * blockSize,
              "repeated COW retained obsolete edits or duplicated unmodified blocks");
    }

    removeAt(*a, first);
    a->checkpoint();
    check(engine.stats().privatePayloadBytes == firstAllocation &&
          engine.stats().dedupIndexEntries == shared.dedupIndexEntries,
          "deleting the original winner retired the still-live peer or kept edited payloads");

    b = engine.switchView("sharing-b", 1, b->sequence(), trackedSave.changes).first;
    check(b->usage().privateBlocks == 0 &&
          engine.stats().dedupIndexEntries == shared.dedupIndexEntries,
          "unrelated switch did not keep the body solely in its carried pages");
    auto c = engine.openView("sharing-c", 1);
    c->create("deps", directoryMode);
    {
        auto writer = c->create(first, fileMode);
        put(*c, writer, 0, body);
    }
    c->checkpoint();
    const auto fromPage = engine.stats();
    check(fromPage.dedupHits == shared.dedupHits + 1 && fromPage.privatePayloadBytes == firstAllocation &&
          fromPage.dedupIndexEntries == shared.dedupIndexEntries,
          "a pruned surviving page stopped providing candidates after the original file disappeared");
    removeAt(*c, first);
    c->checkpoint();

    {
        auto previous = b;
        auto old = previous->open(second);
        b = engine.switchView("sharing-b", 1, previous->sequence(), trackedSave.changes).first;
        checkSameInfo(bInfo, previous->stat(old));
        removeAt(*b, second);
        rejects(Code::notFound, [&] { b->open(second); });
        {
            auto replacement = b->create(second, executableMode);
            put(*b, replacement, 0, "replacement");
        }
        b->checkpoint();
        check(b->stat(second).fileId != bInfo.fileId && b->stat(second).mode == executableMode &&
              read(*b, second) == "replacement" && read(*previous, old, body.size()) == body,
              "a same-path replacement retargeted an old reader or retained the old file identity");
        removeAt(*b, second);
        b->checkpoint();
        check(read(*previous, old, body.size()) == body &&
              engine.stats().privatePayloadBytes == firstAllocation &&
              engine.stats().dedupIndexEntries == shared.dedupIndexEntries,
              "unlink or root switch invalidated an old reader's body or weak-index entry");
    }
    const auto end = engine.stats();
    check(end.privatePayloadBytes == base.privatePayloadBytes && end.dedupIndexEntries == base.dedupIndexEntries &&
          end.dedupIndexBytes == base.dedupIndexBytes && end.dedupUniqueBytes == base.dedupUniqueBytes &&
          end.dedupPending == 0 && end.dedupInFlight == 0,
          "last release did not retire payload and weak-index entry without a new lookup");
    check(read(*b, tracked, body.size()) == body, "retiring the temporary body invalidated the tracked checkpoint");
    std::cout << "PASS temporary-sharing-lifecycle sealedPayload=" << firstAllocation - base.privatePayloadBytes
              << " duplicatePayload=" << before.privatePayloadBytes - firstAllocation << '\n';
}

static void temporarySharingSparse() {
    constexpr uint64_t tailOffset = (uint64_t{1} << 40) + 256 * 1024;
    constexpr auto path = "deps/item.bin";
    Fixture f;
    f.add(".gitignore", "deps/\n");
    auto engine = f.engine();
    const auto base = engine.stats();
    const auto a = engine.openView("sparse-a", 1), b = engine.openView("sparse-b", 1);
    a->create("deps", directoryMode);
    b->create("deps", directoryMode);
    {
        auto h = a->create(path, fileMode);
        put(*a, h, blockSize - 1, "left");
        put(*a, h, tailOffset - 1, "end");
        a->truncate(h, tailOffset + 23);
    }
    a->checkpoint();
    const auto one = engine.stats();
    {
        auto h = b->create(path, executableMode);
        put(*b, h, blockSize - 1, "l");
        put(*b, h, blockSize, "eft");
        put(*b, h, tailOffset - 1, "endgarbage");
        b->truncate(h, tailOffset + 2);
        b->truncate(h, tailOffset + 23);
        put(*b, h, tailOffset + 8, std::string(5, '\0'));
    }
    const auto before = engine.stats();
    const auto original = b->stat(path);
    b->checkpoint();
    const auto shared = engine.stats();
    check(shared.dedupHits == one.dedupHits + 1 && shared.dedupIndexEntries == one.dedupIndexEntries &&
          shared.privatePayloadBytes == one.privatePayloadBytes && shared.privatePayloadBytes < before.privatePayloadBytes &&
          shared.dedupHashBytes - one.dedupHashBytes <= 6 * detail::ioChunk &&
          shared.dedupCompareBytes - one.dedupCompareBytes <= 6 * detail::ioChunk,
          "sparse sharing depended on segmentation or scanned the logical hole");
    checkSameInfo(original, b->stat(path));
    for (auto* view : {a.get(), b.get()}) {
        check(view->stat(path).size == tailOffset + 23 &&
              read(*view, path, 6, blockSize - 2) == std::string("\0left\0", 6) &&
              read(*view, path, blockSize, tailOffset / 2) == std::string(blockSize, '\0') &&
              read(*view, path, 25, tailOffset - 1) == "end" + std::string(21, '\0') &&
              read(*view, path, 1, tailOffset + 23).empty(),
              "sharing a large sparse body changed a hole, logical extent, or truncated tail");
    }

    {
        auto h = b->open(path, true);
        put(*b, h, tailOffset, "X");
    }
    b->checkpoint();
    const auto different = engine.stats();
    check(different.dedupHits == shared.dedupHits && different.dedupIndexEntries == shared.dedupIndexEntries + 1 &&
          read(*a, path, 3, tailOffset - 1) == "end" && read(*b, path, 3, tailOffset - 1) == "eXd",
          "different bytes at the same path and size were treated as the same sparse body");
    for (auto* view : {a.get(), b.get()}) {
        removeAt(*view, path);
        view->checkpoint();
    }
    const auto end = engine.stats();
    check(end.privatePayloadBytes == base.privatePayloadBytes && end.dedupIndexEntries == base.dedupIndexEntries &&
          end.dedupIndexBytes == base.dedupIndexBytes, "sparse page removal did not retire both variants");
    std::cout << "PASS temporary-sharing-sparse logicalBytes=" << tailOffset + 23
              << " uniquePayload=" << shared.privatePayloadBytes << '\n';
}

static void temporarySharingWideCounters() {
    constexpr uint64_t maximum = UINT64_MAX, huge = INT64_MAX;
    struct Sample { const char* path; uint64_t size; const char* head; };
    const Sample samples[]{{"deps/huge-a", huge, "a"}, {"deps/huge-b", huge, "b"},
                           {"deps/one", 1, "x"}, {"deps/two", 2, "yz"}};
    Fixture f;
    f.add(".gitignore", "deps/\n");
    auto engine = f.engine();
    const auto base = engine.stats();
    const auto a = engine.openView("wide-original", 1), b = engine.openView("wide-copies", 1);
    a->create("deps", directoryMode);
    b->create("deps", directoryMode);
    const auto writeSparse = [](View& view, const Sample& file) {
        auto h = view.create(file.path, fileMode);
        put(view, h, 0, file.head);
        view.truncate(h, file.size);
    };
    for (size_t i = 0; i < 3; ++i) writeSparse(*a, samples[i]);
    a->checkpoint();
    const auto full = engine.stats();
    check(full.dedupUniqueBytes == maximum && full.dedupUniqueBytesHigh == 0 &&
          full.dedupIndexEntries == base.dedupIndexEntries + 3 &&
          read(*a, samples[0].path, 1, huge - 1) == std::string(1, '\0') &&
          read(*a, samples[0].path, 1, huge).empty(), "exact UINT64_MAX or the sparse maximum extent was miscounted");

    writeSparse(*a, samples[3]);
    a->checkpoint();
    for (const auto& file : samples) writeSparse(*b, file);
    b->checkpoint();
    const auto carried = engine.stats();
    check(carried.dedupUniqueBytes == 1 && carried.dedupUniqueBytesHigh == 1 &&
          carried.dedupUniquePeakBytes == 1 && carried.dedupUniquePeakBytesHigh == 1 &&
          carried.dedupMatchedBytes == 1 && carried.dedupMatchedBytesHigh == 1 &&
          carried.dedupHits == base.dedupHits + 4 && carried.dedupIndexEntries == base.dedupIndexEntries + 4 &&
          carried.privatePayloadBytes <= blockSize,
          "live, peak, or matched totals lost precision at the 64-bit boundary");
    for (const auto& file : samples)
        check(read(*b, file.path, std::string_view(file.head).size()) == file.head,
              "sharing picked the wrong sparsely backed body with an extreme length");
    for (const auto& file : samples) removeAt(*b, file.path);
    b->checkpoint();
    removeAt(*a, samples[3].path);
    a->checkpoint();
    const auto borrowed = engine.stats();
    check(borrowed.dedupUniqueBytes == maximum && borrowed.dedupUniqueBytesHigh == 0 &&
          borrowed.dedupUniquePeakBytes == 1 && borrowed.dedupUniquePeakBytesHigh == 1 &&
          borrowed.dedupMatchedBytes == 1 && borrowed.dedupMatchedBytesHigh == 1,
          "last-reference retirement did not borrow across the logical counter boundary");
    for (size_t i = 0; i < 3; ++i) removeAt(*a, samples[i].path);
    a->checkpoint();
    const auto end = engine.stats();
    check(end.dedupUniqueBytes == 0 && end.dedupUniqueBytesHigh == 0 &&
          end.dedupIndexEntries == base.dedupIndexEntries && end.privatePayloadBytes == base.privatePayloadBytes,
          "retiring all sparse bodies did not zero both limbs or release their payloads");
    std::cout << "PASS temporary-sharing-wide exact UINT64_MAX, carry, borrow and peak\n";
}

static void temporarySharingSources() {
    constexpr auto path = "deps/mixed.bin";
    const std::string prefix(blockSize, 'p'), zeros(blockSize, '\0'), inherited(blockSize, 'r');
    const auto body = prefix + zeros + inherited + "tail" + std::string(17, '\0');
    Fixture f;
    f.add(".gitignore", "deps/\n");
    f.add("source.txt", prefix + std::string(blockSize, 's') + inherited + std::string(21, 's'));
    f.add("foreign.txt", prefix + std::string(blockSize, 'f') + inherited + std::string(21, 'f'));
    f.add("bad.txt", std::string(body.size(), 'b'), fileMode, true);
    {
        std::fstream bad(f.objects / f.entries.back().object, std::ios::in | std::ios::out | std::ios::binary);
        bad.put('x');
        bad.close();
        check(bad.good(), "could not damage the fully overwritten source");
    }
    auto engine = f.engine();
    const auto base = engine.stats();
    const auto view = [&](std::string_view group) {
        auto result = engine.openView(group, 1);
        result->create("deps", directoryMode);
        return result;
    };
    const auto moveWithSource = [&](View& target, std::string_view source) {
        {
            auto h = target.open(source);
            target.rename(h, source, path, false);
        }
        auto writer = target.open(path, true);
        target.truncate(writer, 3 * blockSize);
        put(target, writer, blockSize, zeros); // This range must hide nonzero immutable source bytes.
        put(target, writer, 3 * blockSize, "tail");
        target.truncate(writer, body.size());
    };
    const auto a = view("source-a"), b = view("source-b"), covered = view("source-covered"), foreign = view("source-foreign");
    moveWithSource(*a, "source.txt");
    a->checkpoint();
    const auto first = engine.stats();
    moveWithSource(*b, "source.txt");
    const auto bInfo = b->stat(path);
    b->checkpoint();
    const auto same = engine.stats();
    check(same.privatePayloadBytes == first.privatePayloadBytes && same.dedupHits == first.dedupHits + 1 &&
          same.dedupIndexEntries == first.dedupIndexEntries && read(*b, path, body.size()) == body,
          "same-source equality revived bytes behind explicit zeros or retained the duplicate payload");
    checkSameInfo(bInfo, b->stat(path));

    moveWithSource(*covered, "source.txt");
    {
        auto writer = covered->open(path, true);
        put(*covered, writer, 0, prefix);
    }
    const auto beforeCovered = engine.stats();
    covered->checkpoint();
    const auto afterCovered = engine.stats();
    check(afterCovered.dedupHits == same.dedupHits && afterCovered.dedupIndexEntries == same.dedupIndexEntries + 1 &&
          afterCovered.privatePayloadBytes == beforeCovered.privatePayloadBytes && read(*covered, path, body.size()) == body,
          "an equal-source winner introduced an origin dependency over a privately covered range");

    moveWithSource(*foreign, "foreign.txt");
    foreign->checkpoint();
    const auto independent = engine.stats();
    check(independent.dedupHits == afterCovered.dedupHits &&
          independent.dedupIndexEntries == afterCovered.dedupIndexEntries + 1 &&
          read(*foreign, path, body.size()) == body,
          "sharing introduced a foreign source dependency or changed a mixed-source body");

    const auto hole = view("source-free");
    {
        auto writer = hole->create(path, fileMode);
        put(*hole, writer, 0, prefix);
        put(*hole, writer, 2 * blockSize, inherited);
        put(*hole, writer, 3 * blockSize, "tail");
        hole->truncate(writer, body.size());
    }
    hole->checkpoint();
    for (auto* old : {a.get(), b.get(), covered.get(), foreign.get()}) {
        removeAt(*old, path);
        old->checkpoint();
    }
    const auto selfContained = engine.stats();
    check(selfContained.dedupIndexEntries == base.dedupIndexEntries + 1 && read(*hole, path, body.size()) == body,
          "the source-free candidate disappeared with source-dependent candidates");
    const auto mixed = view("source-over-hole");
    moveWithSource(*mixed, "source.txt");
    mixed->checkpoint();
    const auto matchedHole = engine.stats();
    check(matchedHole.dedupHits == selfContained.dedupHits + 1 &&
          matchedHole.privatePayloadBytes == selfContained.privatePayloadBytes && read(*mixed, path, body.size()) == body,
          "a source-hiding zero range did not match an actual hole without exposing the old source");

    const auto repaired = view("source-damaged");
    rejects(Code::corrupt, [&] { read(*repaired, "bad.txt", 1); });
    {
        auto h = repaired->open("bad.txt");
        repaired->rename(h, "bad.txt", path, false);
    }
    {
        auto writer = repaired->open(path, true);
        put(*repaired, writer, 0, body);
    }
    const auto point = repaired->checkpoint();
    check(point.changes.empty() && read(*repaired, path, body.size()) == body &&
          engine.stats().dedupHits == matchedHole.dedupHits + 1 &&
          engine.stats().privatePayloadBytes == selfContained.privatePayloadBytes,
          "a complete overwrite read the corrupt old source or published ignored content");
    for (auto* old : {hole.get(), mixed.get(), repaired.get()}) {
        removeAt(*old, path);
        old->checkpoint();
    }
    const auto retired = engine.stats();
    check(retired.dedupIndexEntries == base.dedupIndexEntries && retired.privatePayloadBytes == base.privatePayloadBytes,
          "mixed-source bodies remained pinned after their last pages were released");
    std::cout << "PASS temporary-sharing-sources explicitZero, sourceCoverage, foreignSource and coveredCorruption\n";
}

static void fillPrivateResident(Engine& engine, View& view, std::string_view path) {
    const auto budget = engine.stats().privateResidentBudgetBytes;
    check(budget >= detail::ioChunk, "fixture cannot fit one complete private extent");
    auto fill = view.create(path, fileMode);
    const std::string body(detail::ioChunk, 'p');
    for (size_t offset = 0; offset < budget; offset += body.size())
        put(view, fill, offset, std::string_view(body).substr(0, std::min(body.size(), budget - offset)));
    check(engine.stats().privateResidentBytes == budget, "fixture did not fill the declared resident allowance");
}

static void disjointWritersAcrossSpill() {
    constexpr auto path = "text.txt";
    const std::string original(detail::ioChunk, 'a');
    auto expected = original;
    expected[0] = 'B';
    expected[5] = 'D';
    expected[7] = 'Z';
    for (const bool spill : {false, true}) {
        Fixture f;
        f.add(path, original);
        auto engine = f.engine();
        auto view = engine.openView("disjoint-writers", 1);
        if (spill) fillPrivateResident(engine, *view, "pressure.bin");
        const auto start = engine.stats();
        auto first = view->open(path, true), second = view->open(path, true);
        auto third = view->open(path, true), overlap = view->open(path, true);
        for (auto* writer : {&first, &second, &third, &overlap})
            check(read(*view, *writer, original.size()) == original, "writers did not observe the same full text");
        auto proposal = original;
        proposal[0] = 'B';
        put(*view, first, 0, proposal);
        const auto afterFirst = engine.stats();
        if (spill) {
            check(afterFirst.temporaryWriteBytes >= start.temporaryWriteBytes + original.size() &&
                  afterFirst.temporaryUsedBytes >= start.temporaryUsedBytes + original.size(),
                  "the first whole-file write did not actually spill");
        } else check(afterFirst.temporaryUsedBytes == 0, "the resident control unexpectedly spilled");
        proposal[0] = original[0];
        proposal[5] = 'D';
        put(*view, second, 0, proposal);
        const auto afterSecond = engine.stats();
        if (spill) check(afterSecond.temporaryReadBytes >= afterFirst.temporaryReadBytes + original.size(),
                         "whole-file reconciliation did not actually read the spilled preimage");
        else check(afterSecond.temporaryReadBytes == 0, "resident reconciliation read from temporary backing");
        put(*view, third, 7, "Z");
        rejects(Code::stale, [&] { put(*view, overlap, 5, "X"); });
        check(read(*view, path, expected.size()) == expected, "disjoint writers did not preserve all three edits");
        std::cout << "PASS disjoint-writers " << (spill ? "spilled" : "resident")
                  << " reconciliationPoolRead=" << afterSecond.temporaryReadBytes - afterFirst.temporaryReadBytes << '\n';
    }
}

static void streamIgnoreRules() {
    Fixture f;
    f.add(".gitignore", "*.skip\n");
    auto engine = f.engine();
    auto view = engine.openView("stream-rules", 1);
    constexpr size_t directories = 3;
    constexpr size_t commentBytes = 3 * 1024 * 1024;
    std::string comment(detail::ioChunk, 'c');
    const std::string spaces(detail::ioChunk, ' ');
    const auto create = [&](std::string_view path, std::string_view bytes) {
        auto writer = view->create(path, fileMode);
        put(*view, writer, 0, bytes);
    };
    create("root.skip", "root exclusion");
    for (size_t i = 0; i < directories; ++i) {
        const auto directory = "nested-" + std::to_string(i);
        view->create(directory, directoryMode);
        const auto name = "hidden-" + std::to_string(i) + ".tmp";
        {
            auto rule = view->create(directory + "/.gitignore", fileMode);
            comment[0] = '#';
            comment[1] = static_cast<char>('0' + i);
            for (size_t offset = 0; offset < commentBytes; offset += comment.size())
                put(*view, rule, offset, comment);
            const auto suffix = "\r\n!keep.skip\r\n" + name;
            put(*view, rule, commentBytes, suffix);
            auto at = commentBytes + suffix.size();
            for (size_t window = 0; window < 2; ++window, at += spaces.size())
                put(*view, rule, at, spaces);
            put(*view, rule, at, "\r\nend.tmp");
        }
        create(directory + '/' + name, "nested exclusion");
        create(directory + "/end.tmp", "rule without a terminal newline");
        create(directory + "/keep.skip", "nested negation");
        create(directory + "/hidden-" + std::to_string((i + 1) % directories) + ".tmp", "different scope");
    }
    const auto point = view->checkpoint();
    const auto stats = engine.stats();
    check(stats.bufferPeakBytes < commentBytes / 2, "checkpoint buffered an entire large ignore rule source");
    check(stats.privateBufferPeakBytes <= stats.privateBufferBudgetBytes && stats.privateBufferBytes == 0,
          "streamed ignore capture exceeded or leaked private reservations");
    const auto saved = engine.openSnapshot("streamed-rules", point.changes);
    rejects(Code::notFound, [&] { saved->open("root.skip"); });
    for (size_t i = 0; i < directories; ++i) {
        const auto directory = "nested-" + std::to_string(i);
        rejects(Code::notFound, [&] { saved->open(directory + "/hidden-" + std::to_string(i) + ".tmp"); });
        rejects(Code::notFound, [&] { saved->open(directory + "/end.tmp"); });
        check(read(*saved, directory + "/keep.skip") == "nested negation", "nested negation did not take effect");
        check(read(*saved, directory + "/hidden-" + std::to_string((i + 1) % directories) + ".tmp") == "different scope",
              "nested rule affected another scope");
    }
    std::cout << "PASS streamed-ignore-rules commentBytes=" << directories * commentBytes
              << " bufferPeak=" << stats.bufferPeakBytes << " privateBufferPeak=" << stats.privateBufferPeakBytes << '\n';
}

#ifdef OMP_WORKSPACE_TEMPORARY_TEST
struct SharingReadPause {
    std::mutex lock;
    std::condition_variable changed;
    bool entered = false, released = false, timedOut = false;
};

struct SharingReadHook {
    explicit SharingReadHook(detail::TemporaryTestHook hook) : previous(detail::temporaryTestHook.exchange(hook)) {}
    ~SharingReadHook() { detail::temporaryTestHook.store(previous); }
    const detail::TemporaryTestHook previous;
};

static detail::TemporaryTestAction shortSharingRead(detail::TemporaryTestPhase phase, uint64_t, size_t length) {
    return phase == detail::TemporaryTestPhase::beforeRead
        ? detail::TemporaryTestAction{length - 1, 0}
        : detail::TemporaryTestAction{};
}

struct SharingPeerFault {
    uint64_t start = 0;
    size_t length = 0;
    bool interrupted = false;
};

static thread_local SharingPeerFault* sharingPeer = nullptr;

static detail::TemporaryTestAction interruptSharingPeer(detail::TemporaryTestPhase phase, uint64_t offset, size_t length) {
    if (!sharingPeer) return {};
    if (phase == detail::TemporaryTestPhase::beforeWrite) {
        sharingPeer->start = offset;
        sharingPeer->length = length;
    } else if (phase == detail::TemporaryTestPhase::beforeRead && !sharingPeer->interrupted &&
               offset >= sharingPeer->start && offset - sharingPeer->start < sharingPeer->length) {
        sharingPeer->interrupted = true;
        return {length - 1, 0};
    }
    return {};
}

static thread_local SharingReadPause* sharingReadPause = nullptr;

static detail::TemporaryTestAction pauseSharingRead(detail::TemporaryTestPhase phase, uint64_t, size_t) {
    if (!sharingReadPause || phase != detail::TemporaryTestPhase::beforeRead) return {};
    auto& gate = *sharingReadPause;
    std::unique_lock lock(gate.lock);
    if (gate.entered) return {};
    gate.entered = true;
    gate.changed.notify_all();
    gate.timedOut = !gate.changed.wait_for(lock, std::chrono::seconds(5), [&] { return gate.released; });
    return {};
}

template<class Interrupt>
static void interruptSharingRead(View& view, const CheckpointControl& control, Code expected, Interrupt interrupt) {
    SharingReadPause gate;
    const SharingReadHook hook(pauseSharingRead);
    auto pending = std::async(std::launch::async, [&] {
        sharingReadPause = &gate;
        return view.checkpoint(nullptr, control);
    });

    std::exception_ptr failure;
    {
        std::unique_lock lock(gate.lock);
        if (gate.changed.wait_for(lock, std::chrono::seconds(5), [&] { return gate.entered; })) {
            lock.unlock();
            try { interrupt(); }
            catch (...) { failure = std::current_exception(); }
            lock.lock();
        }
        gate.released = true;
        gate.changed.notify_all();
    }
    if (failure) std::rethrow_exception(failure);
    rejects(expected, [&] { pending.get(); });
    check(gate.entered && !gate.timedOut, "fixture did not interrupt a real pool read or that read held up a live edit");
}

static void temporarySharingInterrupted() {
    constexpr auto path = "deps/staged.bin";
    const std::string original(2 * detail::ioChunk, 'q');
    Fixture f;
    f.add(".gitignore", "deps/\n");
    auto engine = f.engine();
    const auto a = engine.openView("interrupt-winner", 1), b = engine.openView("interrupt-duplicate", 1);
    auto pressure = engine.openView("interrupt-pressure", 1);
    fillPrivateResident(engine, *pressure, "pressure.bin");
    const auto floor = engine.stats();
    auto before = b->checkpoint();
    a->create("deps", directoryMode);
    b->create("deps", directoryMode);
    SharingPeerFault peer;
    sharingPeer = &peer;
    {
        const SharingReadHook hook(interruptSharingPeer);
        auto h = a->create(path, fileMode);
        put(*a, h, 0, original);
    }
    a->checkpoint();
    const auto initialWinner = engine.stats();
    const auto createDuplicate = [&] {
        auto h = b->create(path, executableMode);
        put(*b, h, 0, original);
    };
    createDuplicate();
    const auto beforePeer = engine.stats();
    check(peer.length == original.size() && beforePeer.temporaryUsedBytes >= floor.temporaryUsedBytes + 2 * original.size(),
          "the incumbent and its duplicate did not actually spill");
    {
        const SharingReadHook hook(interruptSharingPeer);
        rejects(Code::io, [&] { b->checkpoint(); });
    }
    sharingPeer = nullptr;
    const auto afterPeer = engine.stats();
    check(peer.interrupted && afterPeer.dedupIndexEntries == initialWinner.dedupIndexEntries &&
          afterPeer.dedupHits == initialWinner.dedupHits && afterPeer.dedupPending == beforePeer.dedupPending &&
          afterPeer.privatePayloadBytes == beforePeer.privatePayloadBytes && afterPeer.dedupInFlight == 0 &&
          b->checkpointStatus().checkpointId == before.id && read(*b, path, original.size()) == original,
          "a transient incumbent-only fault retired the healthy candidate, registered it as unique, or advanced its receipt");
    b->checkpoint();
    const auto peerRetry = engine.stats();
    check(peerRetry.dedupHits == initialWinner.dedupHits + 1 &&
          peerRetry.dedupIndexEntries == initialWinner.dedupIndexEntries &&
          peerRetry.privatePayloadBytes == initialWinner.privatePayloadBytes &&
          peerRetry.dedupPending == floor.dedupPending,
          "the unmodified candidate did not share after its incumbent became readable");
    removeAt(*b, path);
    before = b->checkpoint();

    const auto one = engine.stats();
    createDuplicate();
    const auto two = engine.stats();
    const auto originalInfo = b->stat(path);
    const auto originalSeq = b->sequence();
    check(two.temporaryUsedBytes >= floor.temporaryUsedBytes + 2 * original.size() &&
          one.dedupPending == floor.dedupPending && two.dedupPending == floor.dedupPending + 1,
          "the ignored candidates did not spill or the intended duplicate was not pending");

    {
        const SharingReadHook hook(shortSharingRead);
        rejects(Code::io, [&] { b->checkpoint(); });
    }
    const auto afterShort = engine.stats();
    check(afterShort.dedupHits == one.dedupHits && afterShort.dedupIndexEntries == one.dedupIndexEntries &&
          afterShort.dedupPending == two.dedupPending && afterShort.privateBufferBytes == 0 &&
          afterShort.dedupInFlight == 0 && afterShort.privatePayloadBytes == two.privatePayloadBytes &&
          b->sequence() == originalSeq && b->checkpointStatus().checkpointId == before.id,
          "a short read published an ignored candidate or failed to release its scratch buffers");
    checkSameInfo(originalInfo, b->stat(path));

    std::atomic_bool cancelled{false};
    interruptSharingRead(*b, CheckpointControl{&cancelled}, Code::cancelled, [&] {
        cancelled.store(true);
    });
    const auto afterCancel = engine.stats();
    check(afterCancel.privatePayloadBytes == two.privatePayloadBytes && afterCancel.dedupHits == one.dedupHits &&
          afterCancel.dedupIndexEntries == one.dedupIndexEntries && afterCancel.dedupPending == two.dedupPending &&
          afterCancel.dedupInFlight == 0 && afterCancel.privateBufferBytes == 0 &&
          b->sequence() == originalSeq && b->checkpointStatus().checkpointId == before.id &&
          read(*b, path, original.size()) == original,
          "cancellation adopted an unverified body, leaked resources or advanced the prior receipt");
    checkSameInfo(originalInfo, b->stat(path));

    constexpr auto offset = blockSize - 1;
    Info editedInfo{};
    uint64_t editedSeq = 0;
    interruptSharingRead(*b, {}, Code::stale, [&] {
        auto writer = b->open(path, true);
        put(*b, writer, offset, "Z");
        editedInfo = b->stat(writer);
        editedSeq = b->sequence();
    });
    auto winningEdit = original;
    winningEdit[offset] = 'Z';
    const auto afterStale = engine.stats();
    check(afterStale.dedupHits == one.dedupHits && afterStale.dedupIndexEntries == one.dedupIndexEntries &&
          afterStale.dedupPending == two.dedupPending && afterStale.dedupInFlight == 0 &&
          editedSeq > originalSeq && b->sequence() == editedSeq && b->checkpointStatus().checkpointId == before.id &&
          read(*b, path, original.size()) == winningEdit && read(*a, path, original.size()) == original,
          "stale sealing overwrote a later write, advanced the journal, or leaked a candidate");
    checkSameInfo(editedInfo, b->stat(path));
    b->checkpoint();
    const auto retried = engine.stats();
    check(retried.dedupIndexEntries == one.dedupIndexEntries + 1 && retried.dedupHits == one.dedupHits &&
          retried.dedupPending == floor.dedupPending, "the changed candidate did not seal independently on retry");

    {
        auto writer = b->open(path, true);
        put(*b, writer, offset, std::string_view(original).substr(offset, 1));
    }
    b->checkpoint();
    const auto settled = engine.stats();
    check(settled.dedupHits == one.dedupHits + 1 && settled.dedupIndexEntries == one.dedupIndexEntries &&
          settled.privatePayloadBytes == one.privatePayloadBytes && settled.dedupPending == floor.dedupPending &&
          settled.dedupInFlight == 0 && settled.privateBufferBytes == 0 && settled.temporaryPendingBytes == 0 &&
          read(*b, path, original.size()) == original,
          "retry failed to share spilled bytes or release stale allocations");
    for (auto* view : {a.get(), b.get()}) {
        removeAt(*view, path);
        view->checkpoint();
    }
    removeAt(*pressure, "pressure.bin");
    pressure->checkpoint();
    const auto retired = engine.stats();
    check(retired.temporaryUsedBytes == 0 && retired.privatePayloadBytes == 0 && retired.dedupPending == 0 &&
          retired.dedupIndexEntries == floor.dedupIndexEntries && retired.dedupIndexBytes == floor.dedupIndexBytes,
          "last release did not retire spilled content and its weak-index entry");
    std::cout << "PASS temporary-sharing-interrupted spilled=" << two.temporaryUsedBytes - floor.temporaryUsedBytes
              << " settledPayload=" << settled.privatePayloadBytes - floor.privatePayloadBytes << '\n';
}

static constexpr unsigned flushEdits = 6;
struct FlushProgress {
    std::mutex lock;
    std::condition_variable changed;
    unsigned requested = 0, finished = 0;
    bool done = false;
};
static thread_local FlushProgress* flushing = nullptr;

static detail::TemporaryTestAction pauseFlushRead(detail::TemporaryTestPhase phase, uint64_t, size_t) {
    if (!flushing || phase != detail::TemporaryTestPhase::beforeRead) return {};
    auto& progress = *flushing;
    std::unique_lock lock(progress.lock);
    if (progress.requested == flushEdits) return {};
    const auto attempt = ++progress.requested;
    progress.changed.notify_all();
    check(progress.changed.wait_for(lock, std::chrono::seconds(5), [&] { return progress.finished == attempt; }),
          "an independent edit could not progress while native flush was reading");
    return {};
}

static void boundedFlushProgress() {
    constexpr auto group = "flush-progress";
    constexpr auto path = "contended.txt";
    const std::string original(detail::ioChunk, 'a');
    Fixture f;
    f.add(".gitignore", "*.tmp\n");
    f.add(path, original);
    auto engine = f.engine();
    auto view = engine.openView(group, 1);
    const auto confirmed = view->checkpoint();
    fillPrivateResident(engine, *view, "pressure.tmp");
    std::string latest(original.size(), 'b');
    {
        auto writer = view->open(path, true);
        put(*view, writer, 0, latest);
    }
    check(engine.stats().temporaryUsedBytes >= latest.size(), "flush source did not spill");
    const auto tail = f.journal / (detail::hashOf(f.baseline + '\0' + group) + ".tail");
    const auto dirtyTail = detail::readManifest(tail);
    check(dirtyTail.find(confirmed.id) != std::string::npos, "dirty tail did not retain the prior receipt");

    FlushProgress progress;
    auto editor = std::async(std::launch::async, [&] {
        for (unsigned attempt = 1; attempt <= flushEdits; ++attempt) {
            {
                std::unique_lock lock(progress.lock);
                progress.changed.wait(lock, [&] { return progress.requested >= attempt || progress.done; });
                if (progress.done) return;
            }
            latest[0] = static_cast<char>('b' + attempt);
            {
                auto writer = view->open(path, true);
                put(*view, writer, 0, latest);
            }
            {
                std::lock_guard lock(progress.lock);
                progress.finished = attempt;
                progress.changed.notify_all();
            }
        }
    });
    const auto oldHook = detail::temporaryTestHook.exchange(pauseFlushRead);
    flushing = &progress;
    std::exception_ptr failed;
    try { rejects(Code::writersPending, [&] { view->flush(); }); }
    catch (...) { failed = std::current_exception(); }
    flushing = nullptr;
    detail::temporaryTestHook = oldHook;
    {
        std::lock_guard lock(progress.lock);
        progress.done = true;
        progress.changed.notify_all();
    }
    editor.get();
    if (failed) std::rethrow_exception(failed);
    check(progress.finished >= 2 && progress.finished < flushEdits,
          "contended flush did not stop retrying despite continued editing");
    check(detail::readManifest(tail) == dirtyTail, "contended flush changed the last confirmed receipt");
    check(read(*view, path, latest.size()) == latest, "contended flush lost the independently edited body");
    const auto retry = view->checkpoint();
    check(retry.id != confirmed.id && changed(retry, path).object == detail::hashOf(latest),
          "quiescent retry did not confirm the winning body");
    std::cout << "PASS bounded-flush-progress concurrentEdits=" << progress.finished << '\n';
}
#endif

#ifdef OMP_WORKSPACE_CLONE_TEST
constexpr const char* clonePath = "clone.bin";

struct CloneTrace {
    std::optional<CloneEvent> attempt;
    std::array<char, 64> digest{};
    std::atomic_bool cancelled = false;
    bool cancelOnAttempt = false;
    void (*atEvent)(void*, const CloneEvent&) noexcept = nullptr;
    void* context = nullptr;

    CheckpointControl control() {
        return {&cancelled, [](void* ctx, const CloneEvent& event) noexcept {
            auto& trace = *static_cast<CloneTrace*>(ctx);
            if (event.outcome == CloneOutcome::verified) {
                if (event.digest.size() == trace.digest.size())
                    std::copy(event.digest.begin(), event.digest.end(), trace.digest.begin());
            } else {
                trace.attempt = event;
                if (trace.cancelOnAttempt) trace.cancelled.store(true);
            }
            if (trace.atEvent) trace.atEvent(trace.context, event);
        }, this};
    }
};

static std::string cloneBody() {
    std::string body(detail::blobLimit * 2 + 17, '\0');
    for (size_t i = 0; i < body.size(); ++i) body[i] = static_cast<char>('a' + (i / 19) % 26);
    return body;
}
static Checkpoint initialCloneSource(View& view, const std::string& body) {
    auto writer = view.create(clonePath, fileMode);
    put(view, writer, 0, body);
    writer.releaseWriter();
    CloneTrace trace;
    auto point = view.checkpoint(nullptr, trace.control());
    check(!trace.attempt, "first save had no independent clone source");
    return point;
}
static void editClone(View& view, size_t offset, std::string_view patch) {
    auto writer = view.open(clonePath, true);
    put(view, writer, offset, patch);
}

// More than half the payload is distinct new data; the untouched prefix
// and the unaligned end still need the ordinary loose source.
constexpr size_t clonePatchStart = blockSize + 13;
constexpr size_t clonePatchSize = detail::blobLimit * 3 / 2;
static std::string denseClonePatch(uint32_t seed) {
    std::string patch(clonePatchSize, '\0');
    for (auto& byte : patch) {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        byte = static_cast<char>(seed & 0xff);
    }
    return patch;
}

static void applyDenseClonePatch(View& view, std::string& expected, uint32_t seed) {
    const auto patch = denseClonePatch(seed);
    editClone(view, clonePatchStart, patch);
    expected.replace(clonePatchStart, patch.size(), patch);
}
static size_t physicalObjects(const Fixture& fixture) {
    size_t count = 0;
    for (const auto& file : fs::directory_iterator(fixture.objects)) {
        check(file.is_regular_file() && detail::isHash(file.path().filename().u8string()), "a temporary clone target leaked");
        ++count;
    }
    return count;
}
static std::string readObject(const Fixture& fixture, const Entry& entry) {
    const detail::StoreDirectory directory(fixture.objects);
    return detail::readManifest(detail::openData(directory, entry.object.c_str()));
}
static void checkedSave(const Fixture& fixture, const Checkpoint& point, const std::string& body, const CloneTrace& trace) {
    const auto& entry = changed(point, clonePath);
    check(entry.size == body.size() && entry.object == detail::hashOf(body), "checkpoint installed the wrong digest or extent");
    check(std::string_view(trace.digest.data(), trace.digest.size()) == entry.object, "verified target digest was not observed");
    detail::ContentCatalog catalog(fixture.root);
    const auto full = catalog.lookupFull(entry.object, entry.size);
    check(full && !full->blob, "the dense edit did not publish a full loose object");
    catalog.finishLookup(entry.object, *full);
    check(!catalog.lookupDelta(entry.object, entry.size), "dense checkpoint also registered a delta");
    check(readObject(fixture, entry) == body, "published clone or fallback contained unexpected bytes");
}
static bool checkCloneEvidence(const Fixture& fixture, const Checkpoint& old, const Checkpoint& next,
                               const CloneTrace& trace) {
    check(trace.attempt.has_value(), "dense checkpoint did not try cloning its eligible loose source");
    const auto& event = *trace.attempt;
    const auto& source = changed(old, clonePath).object;
    const auto& target = changed(next, clonePath).object;
    const auto platform =
#ifdef _WIN32
        "FSCTL_DUPLICATE_EXTENTS_TO_FILE";
#elif defined(__APPLE__)
        "fclonefileat";
#else
        "FICLONE";
#endif
    std::cout << "CLONE method=" << platform << " outcome=" << static_cast<int>(event.outcome)
              << " bytes=" << event.bytes << " code=" << event.systemError << " native=" << event.nativeCall
              << " digest=" << target << '\n';
    if (event.outcome != CloneOutcome::cloned) {
        check(event.outcome == CloneOutcome::unsupported || event.outcome == CloneOutcome::crossVolume ||
              event.outcome == CloneOutcome::ineligible, "unexpected native clone outcome");
        check(event.bytes == 0, "a single small test operation unexpectedly completed partial native ranges");
        return false;
    }
    check(event.nativeCall && !event.systemError && event.bytes > 0, "a reported clone hit did not clone a native range");
    const detail::StoreDirectory directory(fixture.objects);
    auto a = detail::openData(directory, source.c_str()), b = detail::openData(directory, target.c_str());
    const auto sourceIdentity = detail::cloneIdentity(a.identity()), targetIdentity = detail::cloneIdentity(b.identity());
    check(sourceIdentity != targetIdentity && sourceIdentity == std::make_pair(event.sourceVolume, event.sourceFile) &&
          targetIdentity == std::make_pair(event.targetVolume, event.targetFile), "native clone did not use independent persisted identities");
    std::cout << "HIT source=" << event.sourceVolume << ':' << event.sourceFile << " target="
              << event.targetVolume << ':' << event.targetFile << '\n';
    return true;
}

static void checkpointNativeClone() {
    Fixture f;
    auto engine = f.engine();
    auto view = engine.openView("clone", 1), peer = engine.openView("clone-peer", 1);
    const auto original = cloneBody();
    const auto first = initialCloneSource(*view, original);
    initialCloneSource(*peer, original);
    const auto retained = engine.openSnapshot("original", first.changes);

    auto expected = original;
    applyDenseClonePatch(*view, expected, 0xe319582a);
    CloneTrace update;
    const auto second = view->checkpoint(nullptr, update.control());
    checkedSave(f, second, expected, update);
    const auto hit = checkCloneEvidence(f, first, second, update);
#ifdef _WIN32
    if (hit) check(update.attempt->bytes < original.size(), "Windows clone did not leave the noncluster tail for byte writes");
#endif
    check(read(*peer, clonePath, original.size()) == original && read(*retained, clonePath, original.size()) == original,
          "local patch changed the source or a peer view");
    CloneTrace noChange;
    check(view->checkpoint(nullptr, noChange.control()).id == second.id && !noChange.attempt,
          "no-change checkpoint did not reuse its object");

    constexpr size_t cut = detail::blobLimit * 7 / 4 + 39;
    {
        auto writer = view->open(clonePath, true);
        view->truncate(writer, cut);
        view->truncate(writer, expected.size() + 9);
        put(*view, writer, cut + 77, "x");
    }
    expected.resize(cut);
    expected.resize(original.size() + 9, '\0');
    expected[cut + 77] = 'x';
    applyDenseClonePatch(*view, expected, 0x648af937);
    CloneTrace regrow;
    const auto third = view->checkpoint(nullptr, regrow.control());
    checkedSave(f, third, expected, regrow);
    if (checkCloneEvidence(f, second, third, regrow) || hit)
        std::cout << "PASS real checkpoint clone hit\n";
    else
        std::cout << "SKIP real checkpoint clone hit: volume or file pair cannot clone\n";

    auto other = engine.openView("clone-race", 1);
    initialCloneSource(*other, original);
    expected = original;
    applyDenseClonePatch(*other, expected, 0xb0e695cf);
    editClone(*peer, clonePatchStart, std::string_view(expected).substr(clonePatchStart, clonePatchSize));
    const auto before = physicalObjects(f);
    struct Race {
        std::mutex lock;
        std::condition_variable ready;
        int writers = 0;
        bool timeout = false;
    } race;
    CloneTrace a, b;
    for (auto* trace : {&a, &b}) {
        trace->context = &race;
        trace->atEvent = [](void* ctx, const CloneEvent& event) noexcept {
            if (event.outcome != CloneOutcome::verified) return;
            auto& race = *static_cast<Race*>(ctx);
            std::unique_lock lock(race.lock);
            if (++race.writers == 2) race.ready.notify_all();
            else if (!race.ready.wait_for(lock, std::chrono::seconds(8), [&] { return race.writers == 2; }))
                race.timeout = true;
        };
    }
    auto secondWriter = std::async(std::launch::async, [&] { return peer->checkpoint(nullptr, b.control()); });
    const auto one = other->checkpoint(nullptr, a.control()), two = secondWriter.get();
    check(!race.timeout && race.writers == 2, "same-digest saves did not race before publication");
    checkedSave(f, one, expected, a);
    checkedSave(f, two, expected, b);
    check(physicalObjects(f) == before + 1 && readObject(f, changed(first, clonePath)) == original,
          "same-digest race damaged the source or left more than one durable object");
    std::cout << "PASS checkpoint native clone bytes, truncate/regrow and same-digest race\n";
}

static void checkpointCloneFailures() {
    Fixture f;
    auto engine = f.engine();
    auto view = engine.openView("clone-faults", 1);
    const auto original = cloneBody();
    auto confirmed = initialCloneSource(*view, original);
    const auto source = confirmed;
    auto expected = original;
#ifdef _WIN32
    constexpr unsigned unsupported = ERROR_INVALID_FUNCTION, crossDevice = ERROR_NOT_SAME_DEVICE;
    constexpr unsigned misaligned = ERROR_INVALID_PARAMETER;
    constexpr unsigned diskFull = ERROR_DISK_FULL, denied = ERROR_ACCESS_DENIED;
#else
    constexpr unsigned unsupported = ENOTSUP, crossDevice = EXDEV;
    constexpr unsigned misaligned = EINVAL;
    constexpr unsigned diskFull = ENOSPC, denied = EACCES;
#endif
    const auto tail = f.journal / (detail::hashOf(f.baseline + '\0' + "clone-faults") + ".tail");
    auto receipts = [&] {
        size_t count = 0;
        for (const auto& file : fs::directory_iterator(f.journal))
            if (file.path().extension() == ".receipt") ++count;
        return count;
    };
    auto saveFailure = [&](CloneTrace& trace, Code code, unsigned error) {
        const auto oldTail = detail::readManifest(tail);
        const auto oldObjects = physicalObjects(f), oldReceipts = receipts();
        detail::cloneErrorForTest = error;
        try {
            rejects(code, [&] { view->checkpoint(nullptr, trace.control()); });
        } catch (...) {
            detail::cloneErrorForTest = 0;
            throw;
        }
        detail::cloneErrorForTest = 0;
        check(detail::readManifest(tail) == oldTail && receipts() == oldReceipts && physicalObjects(f) == oldObjects,
              "failed save published a target or advanced the confirmed journal");
        if (error) check(trace.attempt && trace.attempt->outcome == CloneOutcome::failed &&
                         trace.attempt->systemError == error, "native error was hidden or mislabeled as fallback");
    };
    auto retry = [&] {
        CloneTrace trace;
        confirmed = view->checkpoint(nullptr, trace.control());
        checkedSave(f, confirmed, expected, trace);
    };
    auto edit = [&](char value) { applyDenseClonePatch(*view, expected, 0xc85ad400u + static_cast<unsigned char>(value)); };

    edit('1');
    retry();
    CloneTrace distinct;
    edit('2');
    confirmed = view->checkpoint(nullptr, distinct.control());
    checkedSave(f, confirmed, expected, distinct);
    check(distinct.attempt.has_value(), "dense checkpoint did not evaluate volume capability");
    const auto& attempt = *distinct.attempt;
    switch (attempt.outcome) {
        case CloneOutcome::unsupported:
        case CloneOutcome::crossVolume:
            std::cout << "PASS real volume fallback code=" << attempt.systemError << " native=" << attempt.nativeCall
                      << " reason=" << (attempt.outcome == CloneOutcome::unsupported ? "unsupported" : "cross-volume") << '\n';
            break;
        case CloneOutcome::ineligible:
            std::cout << "SKIP real unsupported-path evidence: file pair is ineligible, code=" << attempt.systemError << '\n';
            break;
        case CloneOutcome::cloned:
            std::cout << "SKIP real unsupported-path evidence: this volume supports checkpoint cloning\n";
            break;
        default:
            throw std::runtime_error("unexpected outcome for a completed dense checkpoint");
    }

    for (const auto& [error, reason, value] : {
        std::tuple<unsigned, CloneOutcome, char>{unsupported, CloneOutcome::unsupported, '3'},
        {crossDevice, CloneOutcome::crossVolume, '4'}, {misaligned, CloneOutcome::ineligible, '%'}}) {
        edit(value);
        CloneTrace trace;
        detail::cloneErrorForTest = error;
        confirmed = view->checkpoint(nullptr, trace.control());
        detail::cloneErrorForTest = 0;
        check(trace.attempt && trace.attempt->outcome == reason && trace.attempt->systemError == error &&
              !trace.attempt->nativeCall, "injected capability error was not classified as an independent-copy fallback");
        checkedSave(f, confirmed, expected, trace);
    }

    for (const auto& [error, value] : {std::make_pair(diskFull, '5'), std::make_pair(denied, '6')}) {
        edit(value);
        CloneTrace trace;
        saveFailure(trace, Code::io, error);
        retry();
    }
    edit('7');
    CloneTrace stop;
    stop.cancelOnAttempt = true;
    saveFailure(stop, Code::io, 0);
    check(stop.attempt.has_value(), "cancellation did not reach an attempted clone");
    if (stop.attempt->outcome == CloneOutcome::cloned) {
        check(stop.attempt->nativeCall && stop.attempt->bytes > 0, "partial-target cancellation lacked native evidence");
        std::cout << "PASS cancellation discarded cloned extents before publication\n";
    } else
        std::cout << "SKIP partial-target clone cancellation: native operation unavailable; cancellation still fenced publication\n";
    retry();

    edit('8');
    CloneTrace afterWriting;
    afterWriting.context = &afterWriting.cancelled;
    afterWriting.atEvent = [](void* ctx, const CloneEvent& event) noexcept {
        if (event.outcome == CloneOutcome::verified) static_cast<std::atomic_bool*>(ctx)->store(true);
    };
    saveFailure(afterWriting, Code::io, 0);
    retry();

    edit('9');
    const auto preimage = changed(confirmed, clonePath);
    struct Revoke {
        const Fixture& fixture;
        const Entry& input;
        std::exception_ptr error;
    } revoke{f, preimage, {}};
    CloneTrace lostSource;
    lostSource.context = &revoke;
    lostSource.atEvent = [](void* ctx, const CloneEvent& event) noexcept {
        if (event.outcome != CloneOutcome::verified) return;
        auto& state = *static_cast<Revoke*>(ctx);
        try {
            const auto path = state.fixture.objects / state.input.object;
#ifdef _WIN32
            check(!MoveFileExW(path.c_str(), (state.fixture.root / "revoked").c_str(), 0),
                  "an immutable source handle did not prevent Windows path replacement");
            editCatalog(state.fixture, "DELETE FROM content_objects WHERE digest = '" + state.input.object + "'");
#else
            fs::rename(path, state.fixture.root / "revoked");
            // Leave the same number of visible files but give the name a different inode.
            fs::copy_file(state.fixture.root / "revoked", path);
#endif
        } catch (...) { state.error = std::current_exception(); }
    };
    saveFailure(lostSource, Code::corrupt, 0);
    if (revoke.error) std::rethrow_exception(revoke.error);
#ifdef _WIN32
    check(detail::ContentCatalog(f.root).insert(preimage.object, preimage.size), "could not restore fixture's source registration");
#else
    fs::rename(f.root / "revoked", f.objects / preimage.object);
#endif
    check(readObject(f, changed(source, clonePath)) == original, "failure or its retry modified the original source");
    retry();
#ifndef _WIN32
    edit('0');
    auto lease = tail;
    lease.replace_extension(".lease");
    CloneTrace lostLease;
    lostLease.context = &lease;
    lostLease.atEvent = [](void* ctx, const CloneEvent& event) noexcept {
        if (event.outcome != CloneOutcome::verified) return;
        const auto& path = *static_cast<fs::path*>(ctx);
        std::error_code error;
        fs::rename(path, path.parent_path() / "previous-lease", error);
    };
    saveFailure(lostLease, Code::staleGeneration, 0);
    fs::rename(lease.parent_path() / "previous-lease", lease);
    retry();
#endif
    std::cout << "PASS clone fallback and failure preserved confirmed journal, source and retry\n";
}

static void gitFlushRetry(const fs::path& storage) {
    const std::string original(blockSize * 2 + 1, 'g');
    const auto baseline = detail::hashOf("Git flush retry baseline");
    const std::vector<Entry> entries{
        {clonePath, detail::hashOf(original), original.size(), fileMode},
        {"other.txt", detail::hashOf("unrelated"), 9, fileMode},
    };
    for (const auto deferred : {false, true}) {
        auto expected = original;
        expected[0] = 'G';
        if (deferred) expected[1] = 'I';
        const auto journal = storage / (deferred ? "checkpoints-release" : "checkpoints-flush");
        const auto open = [&] { return Engine(storage / "objects", journal, baseline, entries); };
        std::string confirmed;
        {
            auto engine = open();
            auto view = engine.openView("git-flush", 1);
            editClone(*view, 0, "G");
            unsigned attempts = 0;
            detail::unlockedGitCheckpointForTest = [&] {
                // Another write wins the tree lock before every preflight result.
                check(++attempts <= 2, "unrelated edits starved Git-backed flush");
                auto other = view->open("other.txt", true);
                put(*view, other, 0, attempts == 1 ? "U" : "R");
                // Also supersede a prepared file once in the deferred case.
                if (deferred && attempts == 1) editClone(*view, 1, "I");
            };
            if (deferred) view->flushReleasedWriters();
            else view->flush();
            detail::unlockedGitCheckpointForTest = {};
            check(attempts == (deferred ? 2u : 1u), "flush did not reselect only the superseded Git-backed files");
            for (const auto& file : fs::directory_iterator(journal)) {
                if (file.path().extension() != ".receipt") continue;
                check(confirmed.empty(), "flush published multiple receipts");
                confirmed = file.path().stem().u8string();
            }
            check(!confirmed.empty(), "flush never published the current revision");
        }
        auto restarted = open();
        const auto restored = restarted.openView("git-flush", 2, confirmed);
        check(read(*restored, clonePath, expected.size()) == expected &&
              read(*restored, "other.txt") == (deferred ? "Rnrelated" : "Unrelated"),
              "recovered flush lost the Git-backed or intervening edit");
    }
    std::cout << "PASS Git-backed flush retained matching file revisions under repeated edits\n";
}

constexpr size_t vectorBaseSize = 393230;
constexpr size_t vectorVisible = detail::blobLimit + 100;
constexpr size_t vectorSize = 524329;
constexpr size_t truncateSize = detail::blobLimit + 113;
constexpr char vectorBlob[] = "\0D1\0\x7f\x80\xff";

static std::string vectorPatchBytes() {
    std::string bytes(vectorSize, '\0');
    std::fill_n(bytes.begin(), vectorVisible, 'A');
    std::fill_n(bytes.begin() + 4095, 11, '\0');
    std::fill_n(bytes.begin() + detail::blobLimit - 6, 12, 'q');
    std::fill_n(bytes.begin() + detail::blobLimit + 140, 6, 'q');
    return bytes;
}

static std::string persistVector(detail::Objects& objects, std::string_view bytes) {
    return objects.persist(bytes.size(), [&](uint64_t at, unsigned char* output, size_t count) {
        std::memcpy(output, bytes.data() + at, count);
    });
}

static void assertVectorRead(detail::Objects& objects, std::string_view bytes) {
    const auto digest = detail::hashOf(bytes);
    std::string full(bytes.size(), '\0');
    objects.read(digest, bytes.size(), 0, full.data(), full.size());
    check(full == bytes, "native full read differed from the interoperable bytes");
    for (const size_t offset : {size_t{0}, size_t{4093}, detail::blobLimit - 9, vectorVisible - 2,
                               detail::blobLimit + 139, bytes.size() - 1}) {
        if (offset >= bytes.size()) continue;
        std::array<char, 37> range{};
        const auto length = std::min(range.size(), bytes.size() - offset);
        objects.read(digest, bytes.size(), offset, range.data(), length);
        check(std::string_view(range.data(), length) == bytes.substr(offset, length),
              "native range differed from the interoperable bytes");
    }
    objects.read(digest, bytes.size(), bytes.size(), nullptr, 0);
}

template<size_t N>
static void persistVectorDelta(detail::Objects& objects, const detail::Objects::FrozenInput& base,
                               std::string_view bytes, const std::array<detail::DeltaEdit, N>& ranges) {
    const auto digest = objects.persistFrozen(bytes.size(), base,
        [&, i = size_t{0}]() mutable -> std::optional<detail::DeltaEdit> {
            if (i == ranges.size()) return {};
            return ranges[i++];
        }, [&](uint64_t at, unsigned char* output, size_t count) {
            std::memcpy(output, bytes.data() + at, count);
        }, [] {}, {}, [](bool usesGit) { check(!usesGit, "loose fixture acquired Git state"); }, [] {});
    check(digest == detail::hashOf(bytes), "native frozen save did not produce the expected digest");
    assertVectorRead(objects, bytes);
}

static void writeContentVectors(const fs::path& storage) {
    detail::Objects objects(storage / "objects");
    const std::string base(vectorBaseSize, 'A');
    const auto baseDigest = persistVector(objects, base);
    const std::string_view blob(vectorBlob, sizeof(vectorBlob) - 1);
    check(persistVector(objects, blob) == detail::hashOf(blob), "native full BLOB save returned the wrong digest");
    const auto patch = vectorPatchBytes();
    constexpr auto boundary = detail::blobLimit;
    persistVectorDelta(objects, {baseDigest, base.size(), vectorVisible}, patch, std::array<detail::DeltaEdit, 3>{
        {{4095, 11, true}, {boundary - 6, 12, false}, {boundary + 140, 6, false}}});
    persistVectorDelta(objects, {baseDigest, base.size(), truncateSize}, std::string_view(base).substr(0, truncateSize),
                       std::array<detail::DeltaEdit, 0>{});

    auto overlap = patch;
    overlap.resize(boundary + 145);
    overlap.resize(patch.size() + 17, '\0');
    overlap.replace(boundary - 5, 3, 3, '\0');
    overlap.replace(boundary - 2, 4, "rrrr");
    overlap.replace(boundary + 141, 3, "sss");
    persistVectorDelta(objects, {detail::hashOf(patch), patch.size(), boundary + 145}, overlap,
                       std::array<detail::DeltaEdit, 3>{
                           {{boundary - 5, 3, true}, {boundary - 2, 4, false}, {boundary + 141, 3, false}}});

    detail::Objects reader(storage / "objects");
    const std::array<std::string_view, 2> targets{patch, overlap};
    const std::array<std::string, 2> digests{detail::hashOf(patch), detail::hashOf(overlap)};
    const auto alternate = [&] {
        for (size_t i = 0; i < targets.size(); ++i) {
            for (const size_t offset : {size_t{0}, boundary + 1}) {
                std::array<char, 5> bytes{};
                reader.read(digests[i], targets[i].size(), offset, bytes.data(), bytes.size());
                check(std::string_view(bytes.data(), bytes.size()) == targets[i].substr(offset, bytes.size()),
                      "alternating cached D1 reads returned wrong base or fragment bytes");
            }
        }
    };
    alternate();
    const auto warm = reader.stats();
    check(warm.validatedObjectBytes >= 2 * base.size(), "warmup did not independently verify both delta bases");
    for (int i = 0; i < 3; ++i) alternate();
    const auto hot = reader.stats();
    check(hot.validatedObjects == warm.validatedObjects && hot.validatedObjectBytes == warm.validatedObjectBytes,
          "alternating small D1 reads repeated whole-object validation on unchanged targets");
    std::cout << "PASS native content vectors persisted full, zero-range and overlapping delta bytes\n";
}

static void readContentVectors(const fs::path& storage) {
    detail::Objects objects(storage / "objects");
    const std::string base(vectorBaseSize, 'A');
    const auto patch = vectorPatchBytes();
    assertVectorRead(objects, base);
    assertVectorRead(objects, std::string_view(base).substr(0, truncateSize));
    assertVectorRead(objects, {vectorBlob, sizeof(vectorBlob) - 1});
    assertVectorRead(objects, patch);

    const auto digest = detail::hashOf(patch);
    const auto fragment = detail::hashOf("qqqqqq");
    editCatalog(storage, "UPDATE content_objects SET body=zeroblob(size) WHERE digest='" + fragment + "'");
    char first = '\0';
    rejects(Code::corrupt, [&] { objects.read(digest, patch.size(), 0, &first, 1); }, fragment);
    rejects(Code::corrupt, [&] { objects.verify(digest, patch.size()); }, fragment);
    rejects(Code::corrupt, [&] { persistVector(objects, patch); }, fragment);
    assertVectorRead(objects, std::string_view(base).substr(0, truncateSize));
    std::cout << "PASS native rejected a corrupted non-hit fragment after warm reads\n";
}

static void readVectorWithUnsafeFragmentId(const fs::path& storage) {
    detail::Objects objects(storage / "objects");
    const auto patch = vectorPatchBytes();
    const auto digest = detail::hashOf(patch);
    char first = '\0';
    rejects(Code::corrupt, [&] { objects.read(digest, patch.size(), 0, &first, 1); }, "unsafe object row ID");
    std::cout << "PASS native rejected a required fragment with an unsafe row ID\n";
}

static void checkpointRejectsUnsafeRowId() {
    Fixture f;
    constexpr auto sentinel = "existing unrelated BLOB";
    f.add("sentinel", sentinel);
    auto engine = f.engine();
    const auto view = engine.openView("row-id", 1);
    const auto original = cloneBody();
    const auto initial = initialCloneSource(*view, original);
    const auto tail = f.journal / (detail::hashOf(f.baseline + '\0' + "row-id") + ".tail");
    editCatalog(f, "UPDATE content_objects SET id=9007199254740991 WHERE digest='" + detail::hashOf(sentinel) + "'");

    const std::string_view patch = "new sparse fragment";
    auto expected = original;
    expected.replace(blockSize, patch.size(), patch);
    editClone(*view, blockSize, patch);
    const auto dirtyTail = detail::readManifest(tail);
    rejects(Code::corrupt, [&] { view->checkpoint(); }, "unsafe object row ID");
    const auto status = view->checkpointStatus();
    check(status.checkpointId == initial.id && status.dirty && detail::readManifest(tail) == dirtyTail,
          "unsafe delta fragment ID advanced or erased the confirmed checkpoint");
    const detail::ContentCatalog catalog(f.root);
    check(!catalog.lookupWinner(detail::hashOf(expected)) && !catalog.lookupWinner(detail::hashOf(patch)),
          "failed delta registration left a visible target or fragment");
    check(read(*view, clonePath, expected.size()) == expected &&
          readObject(f, changed(initial, clonePath)) == original,
          "failed delta registration damaged the current draft or the confirmed source");
    std::cout << "PASS unsafe generated fragment row ID rolled back without publishing a checkpoint\n";
}
#endif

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
    check(engine.stats().privateResidentBytes == blockSize && read(*a, edit, 3) == "qXq" &&
          read(*b, other, 3) == "qqq", "cache pressure changed dirty data or the peer");
    edit.releaseWriter();
    const auto checkpoint = a->checkpoint();
    check(engine.stats().privateResidentBytes == 0 && engine.stats().privateResidentPeakBytes == blockSize &&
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

static void ignoredNamespaceTombstone() {
    Fixture f;
    f.add(".gitignore", "deps/\n");
    auto engine = f.engine();
    const auto view = engine.openView("ignored-namespace-tombstone", 1);
    constexpr auto target = "deps/d/x";
    constexpr auto source = "replace";
    view->create("deps", directoryMode);
    view->create("deps/d", directoryMode);
    {
        auto original = view->create(target, fileMode);
        put(*view, original, 0, "ignored target");
        auto replacement = view->create(source, fileMode);
        put(*view, replacement, 0, "replacement bytes");
    }
    const auto expectProjected = [](const Checkpoint& point) {
        const auto ignored = [](const auto& item) {
            return item.path == "deps" || item.path.compare(0, 5, "deps/") == 0;
        };
        check(std::none_of(point.changes.begin(), point.changes.end(), ignored) &&
              std::none_of(point.revisions.begin(), point.revisions.end(), ignored),
              "checkpoint persisted ignored paths or their namespace revisions");
    };
    const auto initial = view->checkpoint();
    expectProjected(initial);
    check(changed(initial, source).object == detail::hashOf("replacement bytes"), "replacement source was not checkpointed");

    auto stale = view->open(source);
    const auto sourceId = view->stat(stale).fileId;
    {
        auto original = view->open(target);
        view->remove(original, target);
    }
    expectProjected(view->checkpoint());

    rejects(Code::stale, [&] { view->rename(stale, source, target, true); });
    check(view->stat(source).fileId == sourceId && read(*view, source) == "replacement bytes",
          "stale rename changed the replacement source");
    rejects(Code::notFound, [&] { view->stat(target); });

    auto fresh = view->open(source);
    view->rename(fresh, source, target, true);
    rejects(Code::notFound, [&] { view->stat(source); });
    check(view->stat(target).fileId == sourceId && read(*view, target) == "replacement bytes",
          "fresh rename did not move the original identity and bytes");
    std::cout << "PASS ignored namespace tombstone fences stale rename after checkpoint\n";
}

static void carriedIndexSurvivesMove() {
    constexpr auto group = "ignored-index-owner";
    constexpr auto body = "indexed payload";
    Fixture f;
    f.add(".gitignore", "deps/\nmoved/\n");
    f.add("sibling.txt", "before");
    f.add("seed.txt", body);
    auto engine = f.engine();
    auto view = engine.openView(group, 1);
    const auto& seed = f.entries.back();
    view = engine.switchView(group, 1, view->sequence(), {
        {"D", {}, 0, directoryMode},
        {"D/x", seed.object, seed.size, executableMode},
    }).first;
    const auto installed = view->stat("D/x");
    check(installed.revision > 0, "fixture did not install an indexed child with a logical revision");
    {
        auto directory = view->open("D");
        view->rename(directory, "D", "deps", false);
    }
    auto incoming = view->checkpoint().changes;
    const auto savedChild = std::find_if(incoming.begin(), incoming.end(), [](const Entry& entry) { return entry.path == "D/x"; });
    check(savedChild != incoming.end() && savedChild->object == seed.object, "checkpoint did not preserve the indexed move origin");
    const auto before = view->stat("deps/x");
    check(before.fileId == installed.fileId && before.revision > 0, "ignored directory lost its indexed child before the switch");
    const auto peer = engine.openView("incoming-sibling", 1);
    {
        auto writer = peer->open("sibling.txt", true);
        put(*peer, writer, 0, "after!");
    }
    incoming.push_back(changed(peer->checkpoint(), "sibling.txt"));

    // Do not retain any handle or shared pointer to the old view across the switch.
    view = engine.switchView(group, 1, view->sequence(), incoming).first;
    const auto carried = view->stat("deps/x");
    check(carried.fileId == before.fileId && carried.revision == before.revision &&
          carried.size == before.size && carried.mode == before.mode && read(*view, "deps/x") == body,
          "switch lost the inherited child's revision, identity, mode, or body");
    check(read(*view, "sibling.txt") == "after!", "switch did not install the unrelated sibling update");
    view->create("moved", directoryMode);
    {
        auto child = view->open("deps/x");
        view->rename(child, "deps/x", "moved/x", false);
    }
    {
        auto directory = view->open("deps");
        check(view->list(directory).empty(), "moving the inherited child left the original directory nonempty");
        view->remove(directory, "deps");
    }

    const auto checkMoved = [&] {
        rejects(Code::notFound, [&] { view->stat("deps"); });
        const auto moved = view->stat("moved/x");
        check(moved.fileId == installed.fileId && moved.mode == executableMode && moved.size == seed.size &&
              read(*view, "moved/x") == body, "moved child lost its indexed data after removing its former parent");
        return moved.revision;
    };
    const auto movedRevision = checkMoved();
    view->checkpoint();
    check(checkMoved() == movedRevision, "refreezing the moved child changed its logical revision");
    std::cout << "PASS moved ignored child retains its original index after switch and refreeze\n";
}

static void restrictedNamespaceLexicalOrder() {
    constexpr auto child = "deps/d/a";
    constexpr auto adjacent = "deps/d-/keep";
    for (const bool protectShorter : {false, true}) {
        Fixture f;
        f.add(".gitignore", "deps/\n");
        auto engine = f.engine();
        const auto view = engine.openView("restricted-namespace-lexical-order", 1);
        view->create("deps", directoryMode);
        view->create("deps/d", directoryMode);
        view->create("deps/d-", directoryMode);
        const auto create = [&](std::string_view path, std::string_view bytes) {
            auto writer = view->create(path, fileMode);
            put(*view, writer, 0, bytes);
        };
        const auto remove = [&](std::string_view path) {
            auto handle = view->open(path);
            view->remove(handle, path);
        };

        create(child, "child");
        create(adjacent, "adjacent");
        const auto protectedLive = protectShorter ? "deps/d/keep" : adjacent;
        const auto protectedBody = protectShorter ? "protected sibling" : "adjacent";
        if (protectShorter) {
            create(protectedLive, protectedBody);
            view->protectPaths({child, protectedLive});
            check(changed(view->checkpoint(), child).object == detail::hashOf("child"),
                  "protected child was not confirmed before deletion");
            remove(adjacent);
            remove("deps/d-");
        } else {
            view->protectPaths({protectedLive});
        }

        remove(child);
        const auto deleted = view->sequence();
        const auto saved = view->checkpoint();
        check(changed(saved, protectedLive).object == detail::hashOf(protectedBody),
              "lexical namespace projection lost the protected live path");
        const auto ignored = [&](const auto& item) {
            return protectShorter ? item.path == "deps/d-" || item.path == adjacent
                                  : item.path == "deps/d" || item.path == child;
        };
        check(std::none_of(saved.changes.begin(), saved.changes.end(), ignored) &&
              std::none_of(saved.revisions.begin(), saved.revisions.end(), ignored),
              "lexical namespace projection persisted an ignored path or tombstone");
        if (protectShorter) check(revisionOf(saved, child) == deleted, "ignored d- erased the protected d/a tombstone");
        std::cout << "PASS restricted namespace lexical order: protected " << (protectShorter ? "d" : "d-") << '\n';
    }
}

static void ignoredDirectoryRenameProjection() {
    constexpr auto group = "ignored-directory-rename";
    constexpr auto keep = "p/keep.txt";
    Fixture f;
    f.add(".gitignore", "*.tmp\n");
    const auto checkProjection = [&](const Checkpoint& point) {
        const auto skipped = [](const auto& item) {
            return item.path == "p/d" || item.path == "p/e" ||
                   item.path.compare(0, 4, "p/d/") == 0 || item.path.compare(0, 4, "p/e/") == 0;
        };
        check(std::none_of(point.changes.begin(), point.changes.end(), skipped) &&
              std::none_of(point.revisions.begin(), point.revisions.end(), skipped),
              "checkpoint recorded a path or namespace revision for the ignored-only directory move");
        check(changed(point, keep).object == detail::hashOf("retained sibling"),
              "checkpoint lost the ordinary sibling of the ignored-only directory");
    };
    Checkpoint saved;
    {
        auto engine = f.engine();
        const auto view = engine.openView(group, 1);
        view->create("p", directoryMode);
        view->create("p/d", directoryMode);
        {
            auto ordinary = view->create(keep, fileMode);
            put(*view, ordinary, 0, "retained sibling");
            auto hidden = view->create("p/d/x.tmp", fileMode);
            put(*view, hidden, 0, "transient child");
        }
        {
            auto directory = view->open("p/d");
            view->rename(directory, "p/d", "p/e", false);
        }
        checkProjection(view->checkpoint());
        saved = view->checkpoint();
        checkProjection(saved);
        check(read(*view, "p/e/x.tmp") == "transient child" && read(*view, keep) == "retained sibling",
              "checkpoint changed live contents instead of only projecting durable paths");
    }

    auto restarted = f.engine();
    const auto restored = restarted.openView(group, 2, saved.id);
    rejects(Code::notFound, [&] { restored->stat("p/d"); });
    rejects(Code::notFound, [&] { restored->stat("p/e"); });
    check(read(*restored, keep) == "retained sibling" && restored->stat(keep).fileId == changed(saved, keep).fileId,
          "cold reopen lost the ordinary sibling's bytes or identity");
    checkProjection(restored->capture());
    std::cout << "PASS ignored-only directory rename emits no durable namespace revision\n";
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
#ifdef _WIN32
    const auto writer = CreateFileW(object.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                     nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    const auto error = GetLastError();
    detail::DiskFile guard(writer);
    check(writer == INVALID_HANDLE_VALUE && error == ERROR_SHARING_VIOLATION, "a cached object identity did not exclude writers");
#endif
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
    fs::rename(replacement, object);
    rejects(Code::corrupt, [&] { read(*view, "integrity/evicted", 2); });
    {
        std::ofstream restored(replacement, std::ios::binary);
        restored << "good";
    }
    fs::rename(replacement, object);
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
        check(!current.object && current.retained && current.retained->snapshot() == snapshot,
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

#ifdef _WIN32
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
#else
int main(int argc, char** argv) {
#endif
    try {
        if (argc > 1) {
            const auto name = fs::path(argv[1]).u8string();
            if (name.compare(0, 10, "temporary-") == 0) {
                if (argc != 2) throw std::runtime_error("temporary core fixture does not take arguments: " + name);
                if (name == "temporary-disjoint-writers") disjointWritersAcrossSpill();
                else if (name == "temporary-stream-ignore") streamIgnoreRules();
                else if (name == "temporary-namespace-tombstone") ignoredNamespaceTombstone();
                else if (name == "temporary-carried-index-owner") carriedIndexSurvivesMove();
                else if (name == "temporary-namespace-lexical-order") restrictedNamespaceLexicalOrder();
                else if (name == "temporary-namespace-ignored-rename") ignoredDirectoryRenameProjection();
                else if (name == "temporary-sharing-lifecycle") temporarySharingLifecycle();
                else if (name == "temporary-sharing-sparse") temporarySharingSparse();
                else if (name == "temporary-sharing-wide") temporarySharingWideCounters();
                else if (name == "temporary-sharing-sources") temporarySharingSources();
                else if (name == "temporary-sharing-interrupted") {
#ifdef OMP_WORKSPACE_TEMPORARY_TEST
                    temporarySharingInterrupted();
#else
                    throw std::runtime_error("temporary-sharing-interrupted requires OMP_WORKSPACE_TEMPORARY_TEST");
#endif
                } else if (name == "temporary-flush-progress") {
#ifdef OMP_WORKSPACE_TEMPORARY_TEST
                    boundedFlushProgress();
#else
                    throw std::runtime_error("temporary-flush-progress requires OMP_WORKSPACE_TEMPORARY_TEST");
#endif
                } else throw std::runtime_error("unknown temporary core fixture: " + name);
                return 0;
            }
        }
#ifdef OMP_WORKSPACE_CLONE_TEST
        if (argc == 3) {
            const auto name = fs::path(argv[1]).u8string();
            if (name == "git-flush-retry") {
                gitFlushRetry(argv[2]);
                return 0;
            }
            if (name == "write-content-vectors") {
                writeContentVectors(argv[2]);
                return 0;
            }
            if (name == "read-content-vectors") {
                readContentVectors(argv[2]);
                return 0;
            }
            if (name == "read-vector-with-unsafe-fragment-id") {
                readVectorWithUnsafeFragmentId(argv[2]);
                return 0;
            }
        }
        if (argc == 2) {
            const auto name = fs::path(argv[1]).u8string();
            if (name == "checkpoint-native-clone") checkpointNativeClone();
            else if (name == "clone-fallback-and-failure") checkpointCloneFailures();
            else if (name == "checkpoint-rejects-unsafe-row-id") checkpointRejectsUnsafeRowId();
            else throw std::runtime_error("unknown core fixture: " + name);
            return 0;
        }
#endif
#ifdef _WIN32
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
#else
        throw std::runtime_error("select a portable clone fixture");
#endif
    } catch (const std::exception& error) {
        std::cerr << "FAIL: " << error.what() << '\n';
        return 1;
    }
}
