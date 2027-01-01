// Linux: c++ -std=c++17 -D_FILE_OFFSET_BITS=64 -pthread tests/core-posix.cpp native/workspace/core.cpp $(pkg-config --cflags --libs libcrypto sqlite3)
// macOS: c++ -std=c++17 -pthread tests/core-posix.cpp native/workspace/core.cpp -framework CoreFoundation -lsqlite3
#include "../native/workspace/core-storage.hpp"

#include <chrono>
#include <cstdlib>
#include <fstream>
#include <future>
#include <iostream>
#include <sys/wait.h>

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

static void writeDisk(const fs::path& path, std::string_view bytes) {
    std::ofstream file(path, std::ios::binary | std::ios::trunc);
    file.write(bytes.data(), bytes.size());
    file.close();
    check(file.good(), "could not write fixture bytes");
}

struct Fixture {
    const fs::path root = temporaryRoot();
    const fs::path objects = root / "objects", journal = root / "checkpoints";
    const std::string baseline = detail::hashOf("POSIX core test baseline");
    std::vector<Entry> entries;

    Fixture() {
        fs::create_directory(objects);
        detail::ContentCatalog initialize(root, true);
    }
    ~Fixture() { std::error_code error; fs::remove_all(root, error); }
    static fs::path temporaryRoot() {
        auto name = (fs::temp_directory_path() / "conductor-core-XXXXXX").string();
        if (!mkdtemp(name.data())) throw std::runtime_error("could not create a fixture directory");
        return name;
    }
    void add(std::string path, std::string_view bytes, uint32_t mode = fileMode, bool legacyLoose = false) {
        const auto object = detail::hashOf(bytes);
        if (legacyLoose) {
            writeDisk(objects / object, bytes);
            check(detail::ContentCatalog(root).insert(object, bytes.size()), "could not register baseline fixture");
        } else {
            const auto id = detail::Objects(objects).persist(bytes.size(), [&](uint64_t offset, unsigned char* out, size_t length) {
                std::memcpy(out, bytes.data() + offset, length);
            });
            check(id == object, "fixture object digest differed from input");
        }
        entries.push_back({std::move(path), object, bytes.size(), mode});
    }
    Engine engine() const { return Engine(objects, journal, baseline, entries, root); }
    fs::path tail(std::string_view group) const {
        return journal / (detail::hashOf(baseline + '\0' + std::string(group)) + ".tail");
    }
};

static std::string read(View& view, Handle& handle, uint64_t offset = 0, size_t length = 128) {
    std::string bytes(length, '\0');
    bytes.resize(view.read(handle, offset, bytes.data(), bytes.size()));
    return bytes;
}

static void names() {
    Fixture f;
    f.add("Alpha", "first");
    f.add(u8"\u00e9", "accent");
    writeDisk(f.root / "CaseProbe", "case");
    writeDisk(f.root / u8"probe-\u00e9", "normalization");
#ifdef __APPLE__
    const bool caseSensitive = !fs::exists(f.root / "caseprobe");
    check(fs::exists(f.root / u8"probe-e\u0301"), "APFS test volume is not normalization insensitive");
    constexpr bool normalizes = true;
#else
    constexpr bool caseSensitive = true, normalizes = false;
#endif
    auto engine = f.engine();
    const auto view = engine.openView("names", 1);
    if (caseSensitive) {
        auto lower = view->create("alpha", fileMode);
        check(view->stat(lower).fileId != view->stat("Alpha").fileId, "distinct case spellings alias");
    } else {
        check(view->stat("alpha").name == "Alpha", "case lookup lost the original spelling");
        rejects(Code::exists, [&] { view->create("alpha", fileMode); });
    }
    const auto composed = u8"\u00e9", decomposed = u8"e\u0301";
    auto accent = view->open(composed);
    if (normalizes) {
        check(view->stat(decomposed).fileId == view->stat(accent).fileId, "canonical Unicode names did not alias");
        rejects(Code::exists, [&] { view->create(decomposed, fileMode); });
        f.add(decomposed, "duplicate");
        rejects(Code::invalidPath, [&] { f.engine(); });
    }
    view->rename(accent, composed, decomposed, false);
    const auto saved = view->checkpoint();
    check(view->canonicalPath(accent) == decomposed && saved.changes.size() >= 2,
          "rename lost the original spelling or its exact-name delta");
    const auto snapshot = engine.openSnapshot("spelling", saved.changes);
    check(snapshot->stat(decomposed).name == decomposed, "snapshot did not retain the requested spelling");
    if (!normalizes) {
        auto secondAccent = view->create(composed, executableMode);
        check(view->stat(secondAccent).fileId != view->stat(accent).fileId, "distinct normalized spellings alias on Linux");
    }
#ifndef __APPLE__
    auto linuxName = view->create("COM1:\\trailing. ", fileMode);
    check(view->canonicalPath(linuxName) == "COM1:\\trailing. ", "Linux rejected or altered a byte-valid filename");
#endif
    rejects(Code::invalidPath, [&] { view->create("../escape", fileMode); });
    rejects(Code::invalidPath, [&] { view->create(std::string_view("bad\0name", 8), fileMode); });
    rejects(Code::invalidPath, [&] { view->create("\xf0\x80\x80\x80", fileMode); });
    rejects(Code::invalidPath, [&] { view->create(std::string(256, 'x'), fileMode); });
    rejects(Code::accessDenied, [&] { view->create("nested/.git", fileMode); });
    rejects(Code::accessDenied, [&] { view->create(".omp/conductor/inside", fileMode); });
}

static void modes() {
    Fixture f;
    f.add("script", "hello");
    f.add("binary", std::string_view("\0A", 2));
    f.add("new-target", "replacement");
    Checkpoint saved;
    uint64_t identity;
    {
        auto engine = f.engine();
        const auto branch = engine.openView("modes", 1);
        const auto other = engine.openView("other", 1);
        auto previous = branch->open("script"), chmodHandle = branch->open("script");
        const auto baseline = branch->stat(previous);
        identity = baseline.fileId;
        branch->chmod(chmodHandle, executableMode);
        check(branch->stat(previous).mode == executableMode && branch->stat(previous).fileId == identity &&
              branch->stat(previous).revision > baseline.revision, "chmod did not update an existing live file identity");
        check(other->stat("script").mode == fileMode, "chmod leaked across views");
        check(read(*branch, previous) == "hello", "chmod changed baseline bytes");
        const auto sequence = branch->sequence();
        branch->chmod(chmodHandle, executableMode);
        check(branch->sequence() == sequence, "unchanged mode published another revision");

        auto oldWriter = branch->open("binary", true), modeWriter = branch->open("binary");
        branch->chmod(modeWriter, executableMode);
        check(branch->write(oldWriter, 2, "!", 1) == 1, "metadata change blocked an older binary writer");
        oldWriter.releaseWriter();
        saved = branch->checkpoint();
        check(saved.changes.size() == 2, "mode-only file was missing from the checkpoint");
        const auto& change = saved.changes.back();
        check(change.path == "script" && change.mode == executableMode && change.fileId == identity &&
              change.baseFileId == identity && change.object == detail::hashOf("hello"), "mode-only delta lost bytes or identity");

        const auto preview = engine.openSnapshot("preview", saved.changes);
        auto frozen = preview->open("script");
        rejects(Code::readOnly, [&] { preview->chmod(frozen, fileMode); });
        auto target = other->open("new-target");
        auto unlinked = other->open("script");
        other->rename(target, "new-target", "script", true);
        rejects(Code::stale, [&] { other->chmod(unlinked, executableMode); });
        check(other->stat("script").mode == fileMode && read(*other, unlinked) == "hello",
              "old handle was redirected to the replacement");
    }
    auto restarted = f.engine();
    const auto restored = restarted.openView("modes", 2, saved.id);
    auto script = restored->open("script"), binary = restored->open("binary");
    check(restored->stat(script).mode == executableMode && restored->stat(script).fileId == identity &&
          read(*restored, script) == "hello", "restore lost mode-only edit, identity, or content");
    check(restored->stat(binary).mode == executableMode && read(*restored, binary) == std::string_view("\0A!", 3),
          "restore lost a content edit beside a mode edit");
    restored->chmod(script, fileMode);
    const auto reverted = restored->checkpoint();
    check(reverted.changes.size() == 1 && reverted.changes.front().path == "binary",
          "reverting a mode did not remove the net mode-only change");
}

static void concurrentObjects() {
    Fixture f;
    std::string data(3 * detail::ioChunk, '\0');
    for (size_t i = 0; i < data.size(); ++i) data[i] = static_cast<char>((i * 13 + i / 47) % 251);
    f.add("input", data);
    auto engine = f.engine();
    std::vector<std::future<Checkpoint>> tasks;
    for (size_t i = 0; i < 4; ++i) {
        const auto view = engine.openView("io-" + std::to_string(i), 1);
        tasks.push_back(std::async(std::launch::async, [view, i, &data] {
            auto input = view->open("input");
            for (size_t j = 0; j < 24; ++j) {
                const auto offset = (i * 6517 + j * 7651) % (2 * detail::ioChunk);
                const auto length = j % 2 ? detail::ioChunk + 1 : 19;
                check(read(*view, input, offset, length) == std::string_view(data).substr(offset, length),
                      "parallel positional IO read another range");
            }
            auto output = view->create("output", fileMode);
            check(view->write(output, 0, "same output", 11) == 11, "short object write");
            output.releaseWriter();
            return view->checkpoint();
        }));
    }
    for (auto& task : tasks) {
        const auto saved = task.get();
        const auto frozen = engine.openSnapshot(saved.id, saved.changes);
        auto output = frozen->open("output");
        check(read(*frozen, output) == "same output", "racing immutable publishers did not preserve the content");
    }
}

static void catalogRanges() {
    Fixture f;
    detail::Objects objects(f.objects);
    const auto empty = objects.persist(0, [](uint64_t, unsigned char*, size_t) {
        throw std::runtime_error("empty object requested source bytes");
    });
    check(empty == detail::hashOf(""), "empty BLOB digest does not match SHA-256");
    objects.verify(empty, 0);
    rejects(Code::corrupt, [&] { objects.read(empty, 0, 1, nullptr, 0); });
    rejects(Code::corrupt, [&] { objects.read(empty, 0, UINT64_MAX, nullptr, 1); });

    for (const auto size : {detail::blobLimit - 1, detail::blobLimit, detail::blobLimit + 1}) {
        std::string bytes(size, 'x');
        bytes.replace(detail::ioChunk - 2, 4, "abcd");
        bytes.back() = 'z';
        const auto digest = objects.persist(size, [&](uint64_t offset, unsigned char* out, size_t length) {
            std::memcpy(out, bytes.data() + offset, length);
        });
        check(digest == detail::hashOf(bytes), "stored range sample digest differs");
        check(fs::exists(f.objects / digest) == (size > detail::blobLimit), "object used the wrong storage tier");
        std::array<char, 4> value{};
        objects.read(digest, size, detail::ioChunk - 2, value.data(), value.size());
        check(std::string_view(value.data(), value.size()) == "abcd", "cross-page object read returned the wrong bytes");
        objects.read(digest, size, size - 1, value.data(), 1);
        check(value.front() == 'z', "last object byte differs");
        rejects(Code::corrupt, [&] { objects.read(digest, size, size - 1, value.data(), 2); });
        rejects(Code::corrupt, [&] { objects.verify(digest, size + 1); });
    }
}

static void boundedCleanCache() {
    Fixture f;
    auto large = std::string(detail::blobLimit + 17, 'p');
    large.replace(detail::ioChunk - 2, 4, "edge");
    large.back() = 'z';
    const auto blob = std::string(detail::ioChunk + 2048, 'b');
    f.add("deps/large", large);
    f.add("deps/blob", blob);
    f.add("deps/tiny", "tiny");
    f.add("unused/dir/entry", "untouched");

    constexpr size_t budget = detail::ioChunk + 1024;
    Engine engine(f.objects, f.journal, f.baseline, f.entries, f.root, budget);
    const auto a = engine.openView("budget-a", 1), b = engine.openView("budget-b", 1);
    check(engine.stats().cleanBytes == 0 && engine.stats().indexBytes > 0,
          "identity-bound index was counted as clean bytes");
    for (int i = 0; i < 16; ++i) {
        rejects(Code::notFound, [&] { a->open("unused/dir/not-present"); });
        rejects(Code::exists, [&] { a->create("unused/dir/entry", fileMode); });
    }
    check(a->usage().privateNodes == 1, "failed lookups retained pristine ancestors");
    auto first = a->open("deps/large"), peer = b->open("deps/large");
    check(read(*a, first, detail::ioChunk - 2, 4) == "edge", "bounded cross-page read changed bytes");
    const auto warm = engine.stats();
    check(warm.cleanEvictions == 1 && warm.rangeBytes == detail::ioChunk && warm.wholeBytes == 0 &&
          warm.cleanPeakBytes <= budget, "cross-page read did not evict one cold clean page");
    check(read(*b, peer, detail::ioChunk, 2) == "ge" && engine.stats().cleanHits == warm.cleanHits + 1,
          "the second branch missed the same digest page");
    check(read(*b, peer, 0, large.size()) == large, "coalesced direct and cached spans changed the full object");
    auto tooBig = a->open("deps/blob");
    check(read(*a, tooBig, detail::ioChunk - 1, 4) == "bbbb", "oversized BLOB direct read changed bytes");
    auto tiny = a->open("deps/tiny");
    check(read(*a, tiny, 1, 2) == "in", "small BLOB read changed bytes");
    const auto tiered = engine.stats();
    check(tiered.wholeBytes == 4 && tiered.rangeBytes == detail::ioChunk &&
          tiered.cleanBytes >= tiered.wholeBytes + tiered.rangeBytes && tiered.cleanPeakBytes <= budget &&
          tiered.directReads >= 3 && tiered.bufferPeakBytes >= detail::ioChunk &&
          tiered.objectHandles == 1 && tiered.sqliteBytes > 0 && tiered.sqlitePeakBytes >= tiered.sqliteBytes,
          "bounded whole/page admission or direct, handle, and memory accounting is incorrect");

    {
        sqlite3* raw = nullptr;
        const auto opened = sqlite3_open_v2((f.root / "objects.db").c_str(), &raw, SQLITE_OPEN_READWRITE, nullptr);
        std::unique_ptr<sqlite3, decltype(&sqlite3_close)> db(raw, sqlite3_close);
        check(opened == SQLITE_OK, "could not open the fixture catalog for reinstallation");
        const auto replace = [&](const char* bytes) {
            const auto sql = std::string("UPDATE content_objects SET body=X'") + bytes +
                "' WHERE digest='" + f.entries[2].object + "'";
            check(sqlite3_exec(db.get(), sql.c_str(), nullptr, nullptr, nullptr) == SQLITE_OK &&
                  sqlite3_changes(db.get()) == 1, "could not replace the fixture BLOB");
        };
        replace("6576696c");
        rejects(Code::corrupt, [&] { read(*a, tiny, 1, 2); });
        replace("74696e79");
        check(read(*a, tiny, 1, 2) == "in" && engine.stats().cleanBytes == tiered.cleanBytes,
              "reinstalled BLOB did not rebind to the existing digest cache entry");
    }

    const auto churn = [&](View& view, Handle& handle, size_t start) {
        for (size_t i = 0; i < 40; ++i) {
            const auto offset = ((i + start) % 4) * detail::ioChunk + 1;
            check(read(view, handle, offset, 17) == std::string_view(large).substr(offset, 17),
                  "concurrent reader lost bytes during clean cache churn");
        }
    };
    auto concurrent = std::async(std::launch::async, [&] { churn(*b, peer, 2); });
    churn(*a, first, 0);
    concurrent.get();
    check(engine.stats().cleanPeakBytes <= budget, "simultaneous readers allocated clean pages beyond the budget");

    auto writer = a->open("deps/large", true);
    check(a->write(writer, 1, "!", 1) == 1 && engine.stats().privateResidentBytes == blockSize,
          "one dirty block was charged to the clean cache");
    check(read(*a, writer, 0, 3) == "p!p" && read(*b, peer, 0, 3) == "ppp",
          "cache churn discarded private bytes or modified the peer");
    writer.releaseWriter();
    const auto saved = a->checkpoint();
    check(engine.stats().privateResidentBytes == 0 && engine.stats().privateResidentPeakBytes == blockSize,
          "checkpoint did not persist one dirty block");
    const auto restored = engine.openView("budget-a", 2, saved.id);
    auto installed = restored->open("deps/large");
    check(read(*restored, installed, 0, 3) == "p!p", "checkpoint or eviction lost private data");

    detail::Objects uncached(f.objects, 0);
    char result = 0;
    uncached.read(f.entries[1].object, blob.size(), blob.size() - 1, &result, 1);
    check(result == 'b' && uncached.stats().cleanPeakBytes == 0 && uncached.stats().directReads == 1,
          "disabled admission did not fall back to a verified direct read");

    detail::Objects twoPages(f.objects, 2 * detail::ioChunk + 1024);
    for (const auto offset : {size_t(1), detail::ioChunk + 1, size_t(1), 2 * detail::ioChunk + 1, size_t(1)}) {
        twoPages.read(f.entries[0].object, large.size(), offset, &result, 1);
        check(result == large[offset], "LRU range read returned the wrong byte");
    }
    check(twoPages.stats().cleanEvictions == 1 && twoPages.stats().cleanHits == 2,
          "a recently read page was evicted ahead of the colder page");
}

static void corruptStorage() {
    Fixture f;
    f.add("bytes", "good", fileMode, true);
    f.add("target", "valid destination", fileMode, true);
    const auto object = f.objects / f.entries[0].object;
    const auto target = f.objects / f.entries[1].object;
    writeDisk(f.root / "matched-bytes", "linked");
    fs::create_symlink(f.root / "matched-bytes", f.objects / detail::hashOf("linked"));
    check(mkfifo((f.objects / detail::hashOf("fifo")).c_str(), 0600) == 0, "could not create fixture FIFO");
    writeDisk(f.root / "hardlink", "hardlink");
    fs::create_hard_link(f.root / "hardlink", f.objects / detail::hashOf("hardlink"));
    writeDisk(f.objects / detail::hashOf("unregistered"), "unregistered");
    {
        detail::ContentCatalog catalog(f.root);
        for (const auto bytes : {std::string_view("linked"), std::string_view("fifo"), std::string_view("hardlink")})
            check(catalog.insert(detail::hashOf(bytes), bytes.size()), "could not register invalid fixture location");
    }
    f.entries.push_back({"symlink", detail::hashOf("linked"), 6, fileMode});
    f.entries.push_back({"fifo", detail::hashOf("fifo"), 4, fileMode});
    f.entries.push_back({"hardlink", detail::hashOf("hardlink"), 8, fileMode});
    f.entries.push_back({"unregistered", detail::hashOf("unregistered"), 12, fileMode});
    Checkpoint checkpoint;
    {
        auto engine = f.engine();
        const auto branch = engine.openView("integrity", 1);
        auto input = branch->open("bytes"), linked = branch->open("symlink"), fifo = branch->open("fifo");
        check(read(*branch, input) == "good", "could not cache a valid object");
        const auto stamp = fs::last_write_time(object);
        writeDisk(object, "evil");
        fs::last_write_time(object, stamp - std::chrono::seconds(2));
        rejects(Code::corrupt, [&] { read(*branch, input); });
        rejects(Code::corrupt, [&] { read(*branch, linked); });
        rejects(Code::corrupt, [&] { read(*branch, fifo); });
        for (const auto* path : {"hardlink", "unregistered"}) {
            auto handle = branch->open(path);
            rejects(Code::corrupt, [&] { read(*branch, handle); });
        }
        auto targetHandle = branch->open("target");
        check(read(*branch, targetHandle, 0, 4) == "vali", "could not cache bytes before replacing the object");
        writeDisk(f.root / "replacement-object", "altered contents!");
        fs::rename(f.root / "replacement-object", target);
        rejects(Code::corrupt, [&] { read(*branch, targetHandle, 0, 4); });
        rejects(Code::corrupt, [&] { read(*branch, targetHandle, 0, 4); });
        writeDisk(f.root / "valid-object", "valid destination");
        fs::rename(f.root / "valid-object", target);
        check(read(*branch, targetHandle, 0, 4) == "vali", "valid reinstallation did not rebind the digest");

        const auto bad = engine.openView("bad-publish", 1);
        auto conflicting = bad->create("conflict", fileMode);
        check(bad->write(conflicting, 0, "good", 4) == 4, "short competing object write");
        conflicting.releaseWriter();
        rejects(Code::corrupt, [&] { bad->checkpoint(); });
        check(detail::readManifest(object) == "evil", "publish overwrote existing immutable data");

        auto output = branch->create("isolated", fileMode);
        check(branch->write(output, 0, "distinct", 8) == 8, "short checkpoint write");
        output.releaseWriter();
        checkpoint = branch->checkpoint();
    }
    const auto manifest = f.journal / (checkpoint.id + ".checkpoint");
    fs::rename(manifest, f.root / "good-manifest");
    fs::create_symlink(f.root / "good-manifest", manifest);
    auto engine = f.engine();
    rejects(Code::corrupt, [&] { engine.openView("integrity", 2, checkpoint.id); });
    fs::remove(manifest);
    writeDisk(manifest, "tampered manifest");
    rejects(Code::corrupt, [&] { engine.openView("integrity", 2, checkpoint.id); });
    writeDisk(f.tail("integrity"), "tampered tail");
    rejects(Code::corrupt, [&] { engine.openView("integrity", 2, checkpoint.id); });
    auto lease = f.tail("symlink-lease");
    lease.replace_extension(".lease");
    fs::create_symlink(target, lease);
    rejects(Code::corrupt, [&] { engine.openView("symlink-lease", 1); });
    check(detail::readManifest(target) == "valid destination", "opening a symlink lease touched its target");
}

static void sharedIndexAmplification() {
    using Clock = std::chrono::steady_clock;
    Fixture f;
    const std::string original(blockSize * 3, 'a'), shared(blockSize * 3, 'b');
    f.add("wide/main", original);
    f.add("shared-object", shared);
    for (size_t i = 0; i < 512; ++i)
        f.entries.push_back({"wide/p" + std::to_string(i), f.entries[0].object, original.size(), fileMode});

    auto engine = f.engine();
    std::shared_ptr<View> switchIndexPin;
    std::vector<std::shared_ptr<View>> groups;
    std::vector<Checkpoint> checkpoints;
    std::vector<Entry> changes;
    size_t built = 0, cached = 0;
    for (const size_t total : {1, 10, 100}) {
        const auto begin = groups.size();
        const auto measure = [](auto run) {
            const auto start = Clock::now();
            run();
            return std::chrono::duration_cast<std::chrono::microseconds>(Clock::now() - start).count();
        };
        const auto opened = measure([&] {
            for (auto i = begin; i < total; ++i) {
                auto group = engine.openView("group-" + std::to_string(i), 1);
                check(group->usage().privateNodes == 1 && group->usage().privateBlocks == 0 &&
                      group->usage().indexedNodesBuilt == built && group->usage().cachedBytes == cached,
                      "opening a clean branch allocated private metadata, an index, or object bytes");
                groups.push_back(std::move(group));
            }
        });
        if (changes.empty()) {
            for (const auto path : {"wide/main", "wide/p0", "wide/p1", "wide/p2"}) {
                changes.push_back({path, f.entries[1].object, shared.size(), fileMode});
            }
        }
        const auto installed = measure([&] {
            for (auto i = begin; i < total; ++i) {
                auto [group, checkpoint] = engine.switchView("group-" + std::to_string(i), 1, 0, changes);
                const auto usage = group->usage();
                if (!built) {
                    built = usage.indexedNodesBuilt;
                    cached = usage.cachedBytes;
                    switchIndexPin = group;
                    check(built == 6 && cached == shared.size(), "the index cloned siblings or counted the shared object more than once");
                }
                check(usage.indexedNodesBuilt == built && usage.cachedBytes == cached &&
                      usage.privateNodes == 1 && usage.privateBlocks == 0,
                      "installing the same version built another index or private metadata");
                check(checkpoint.changes.size() == changes.size(), "shared switch lost file changes");
                groups[i] = std::move(group);
                checkpoints.push_back(std::move(checkpoint));
            }
        });
        const auto listed = measure([&] {
            for (auto i = begin; i < total; ++i) {
                auto directory = groups[i]->open("wide");
                const auto page = groups[i]->list(directory, "p509", 2);
                check(page.size() == 2 && page[0].name == "p51" && page[1].name == "p510",
                      "paged merge skipped unchanged immutable entries");
                check(groups[i]->usage().privateNodes == 2, "listing promoted immutable file entries");
            }
        });
        const auto readFirst = measure([&] {
            for (auto i = begin; i < total; ++i) {
                {
                    auto file = groups[i]->open("wide/main");
                    check(read(*groups[i], file, blockSize - 1, 2) == "bb", "shared index read the wrong object");
                }
                check(groups[i]->usage().privateNodes == 1 && groups[i]->usage().cachedBytes == cached,
                      "closing a pristine file retained a private path or duplicated object bytes");
            }
        });
        const auto restored = measure([&] {
            for (auto i = begin; i < total; ++i) {
                const auto& checkpoint = checkpoints[i];
                groups[i] = engine.openView("group-" + std::to_string(i), 2, checkpoint.id);
                check(groups[i]->sequence() == checkpoint.seq && groups[i]->usage().privateNodes == 1 &&
                      groups[i]->usage().cachedBytes == cached, "restoring a group cloned mutable paths or object bytes");
                auto file = groups[i]->open("wide/main");
                check(groups[i]->stat(file).revision == 1 && read(*groups[i], file, 0, 1) == "b",
                      "restored shared entry lost its group revision or contents");
            }
        });
        const auto usage = groups.back()->usage();
        check(usage.indexedNodesBuilt == 12, "repeated historical restore constructed the same immutable index again");
        built = usage.indexedNodesBuilt;
        std::cout << "native-index groups=" << total << " new=" << total - begin << " open_us=" << opened
                  << " install_us=" << installed << " list_us=" << listed << " read_us=" << readFirst
                  << " restore_us=" << restored << " indexed_nodes_built=" << built
                  << " cached_object_bytes=" << cached << '\n';
    }

    sqlite3* raw = nullptr;
    const auto opened = sqlite3_open_v2((f.root / "objects.db").c_str(), &raw, SQLITE_OPEN_READONLY, nullptr);
    const std::unique_ptr<sqlite3, decltype(&sqlite3_close)> db(raw, sqlite3_close);
    check(opened == SQLITE_OK, "could not open the durable content catalog");
    const auto countObjects = [](void* result, int columns, char** values, char**) {
        if (columns != 2 || !values[0] || !values[1]) return 1;
        *static_cast<std::pair<uint64_t, uint64_t>*>(result) =
            {std::strtoull(values[0], nullptr, 10), std::strtoull(values[1], nullptr, 10)};
        return 0;
    };
    std::pair<uint64_t, uint64_t> retained;
    check(sqlite3_exec(db.get(), "SELECT count(*), sum(length(body)) FROM content_objects", countObjects, &retained, nullptr) ==
              SQLITE_OK && retained.first == 2 && retained.second == original.size() + shared.size(),
          "opening or restoring many groups added durable object bodies");

    auto& a = *groups.front();
    auto& b = *groups.back();
    auto file = a.open("wide/main", true);
    check(a.write(file, blockSize + 1, "x", 1) == 1 && a.usage().privateBlocks == 1 && b.usage().privateBlocks == 0,
          "one-byte draft did not stay in a single private block");
    a.truncate(file, blockSize + 2);
    a.truncate(file, blockSize * 3);
    auto peer = b.open("wide/main");
    check(read(a, file, blockSize, 5) == std::string("bx\0\0\0", 5) &&
          read(a, file, blockSize * 2, 3) == std::string(3, '\0') && read(b, peer, blockSize, 5) == "bbbbb",
          "truncate/reextend revived shared tail bytes or changed the peer");
    file.releaseWriter();
    const auto edited = a.checkpoint();
    const auto renewed = engine.openView("group-0", 3, edited.id);
    auto reopened = renewed->open("wide/main");
    check(read(*renewed, reopened, blockSize, 5) == std::string("bx\0\0\0", 5) &&
          read(b, peer, blockSize, 5) == "bbbbb", "durable recovery leaked a private block or its extent");

    const auto beforeRevert = b.sequence();
    const auto [reverted, revertedPoint] = engine.switchView("group-99", 2, beforeRevert, {});
    auto baseFile = reverted->open("wide/main");
    check(revertedPoint.changes.empty() && reverted->stat(baseFile).revision == beforeRevert + 1 &&
          read(*reverted, baseFile, 0, 3) == "aaa", "reverting an indexed file lost its distinct version or re-exposed the shared draft");
    rejects(Code::stale, [&] { engine.switchView("group-99", 2, beforeRevert, changes); });
    const auto nodesBeforeReplay = reverted->usage().indexedNodesBuilt;
    const auto [replayed, again] = engine.switchView("group-99", 2, revertedPoint.seq, changes);
    auto replayedFile = replayed->open("wide/main");
    check(again.seq == revertedPoint.seq + 1 && replayed->usage().indexedNodesBuilt == nodesBeforeReplay &&
          replayed->stat(replayedFile).revision == again.seq && read(*replayed, replayedFile, 0, 3) == "bbb" &&
          read(*reverted, baseFile, 0, 3) == "aaa" && read(b, peer, 0, 3) == "bbb",
          "reinstalling a pinned immutable index reused revisions or retargeted older handles");
}

static void abruptWriter() {
    Fixture f;
    f.add("file", "base");
    std::string confirmed;
    {
        auto engine = f.engine();
        const auto branch = engine.openView("crash", 1);
        confirmed = branch->checkpoint().id;
        auto competing = f.engine();
        rejects(Code::staleGeneration, [&] { competing.openView("crash", 2, confirmed); });
    }
    const auto child = fork();
    check(child != -1, "could not fork a writer");
    if (!child) {
        try {
            auto engine = f.engine();
            const auto branch = engine.openView("crash", 2, confirmed);
            auto output = branch->open("file", true);
            if (branch->write(output, 0, "new!", 4) != 4) _exit(1);
            _exit(42);
        } catch (...) { _exit(1); }
    }
    int status = 0;
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 42,
          "writer did not reach the pending-tail boundary");
    auto engine = f.engine();
    rejects(Code::unconfirmed, [&] { engine.openView("crash", 3, confirmed); });
    const auto recovered = engine.openView("crash", 3, confirmed, true);
    auto input = recovered->open("file");
    check(read(*recovered, input) == "base", "restart did not recover the confirmed bytes");
}

int main() {
    try {
        check(detail::hashOf("abc") == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "SHA-256 digest mismatch");
        names();
        modes();
        concurrentObjects();
        catalogRanges();
        boundedCleanCache();
        corruptStorage();
        sharedIndexAmplification();
        abruptWriter();
        std::cout << "POSIX core: names, mode persistence, concurrent IO, integrity, and abrupt recovery passed\n";
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
