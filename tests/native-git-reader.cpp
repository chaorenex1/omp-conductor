#include "../native/workspace/core-storage.hpp"

#include <fstream>
#include <future>
#include <iostream>
#include <thread>

namespace fs = std::filesystem;
using namespace workspace;
using namespace workspace::detail;
using namespace std::chrono_literals;

static void check(bool valid, const char* detail) {
    if (!valid) throw std::runtime_error(detail);
}

template<class Action>
static void rejects(Action action, std::string_view diagnostic = {}) {
    try { action(); }
    catch (const Error& error) {
        if (std::string_view(error.what()).find(diagnostic) != std::string_view::npos) return;
        throw;
    }
    throw std::runtime_error("expected native Git read to fail");
}

static void stalledChild() {
    std::string request;
    std::getline(std::cin, request);
#ifdef _WIN32
    std::cout << GetCurrentProcessId();
#else
    std::cout << getpid();
#endif
    std::cout << '\n' << std::flush;
    std::this_thread::sleep_for(20s);
}

static void stalledBatch(const fs::path& exe, bool cancel) {
    std::atomic_bool cancelled{false};
#ifdef _WIN32
    HANDLE child = nullptr;
#else
    pid_t child = -1;
#endif
    {
        GitBatchProcess process(exe, fs::current_path(), cancel ? 10s : 500ms);
        process.request(std::string(40, '0'), cancel ? &cancelled : nullptr);
        std::string pid;
        for (char c; (c = process.character()) != '\n';) pid += c;
#ifdef _WIN32
        child = OpenProcess(SYNCHRONIZE, FALSE, std::stoul(pid));
        check(child != nullptr, "could not attest the stalled child process");
#else
        child = static_cast<pid_t>(std::stol(pid));
#endif
        if (cancel) {
            auto reading = std::async(std::launch::async, [&] {
                rejects([&] { process.character(); }, "cancelled");
            });
            check(reading.wait_for(40ms) == std::future_status::timeout, "the child did not stall");
            cancelled.store(true);
            check(reading.wait_for(2s) == std::future_status::ready, "cancellation did not interrupt the stalled read");
            reading.get();
        } else {
            rejects([&] { process.character(); }, "idle deadline");
        }
    }
#ifdef _WIN32
    const auto stopped = WaitForSingleObject(child, 2000);
    CloseHandle(child);
    check(stopped == WAIT_OBJECT_0, "Git job left a stalled child running");
#else
    int status;
    check(waitpid(child, &status, WNOHANG) == -1 && errno == ECHILD, "stalled Git child was not reaped");
#endif
}

static void eagerVerification(const fs::path& catalog, const fs::path& manifest, const fs::path& config) {
    Objects objects(catalog / "objects");
    std::ifstream input(manifest);
    std::vector<Entry> entries;
    for (Entry entry; input >> entry.object >> entry.size;) entries.push_back(std::move(entry));
    check(entries.size() == 96 && input.eof(), "could not read the eager-verification fixture");
    std::map<std::string_view, const Entry*> unique;
    for (const auto& entry : entries) unique.emplace(entry.object, &entry);
    const auto proof = objects.verifyIndex(unique);
    objects.requireIndexProof(unique, proof);
    const auto stats = objects.stats();
    check(stats.validatedObjects == entries.size() && stats.gitResponses == entries.size(),
        "eager verification did not validate each Git blob");
    check(stats.gitProcessLaunches == 1, "eager verification did not reuse one Git process across windows");
    fs::last_write_time(config, fs::last_write_time(config) + 2s);
    rejects([&] { objects.requireIndexProof(unique, proof); }, "source bindings changed before index installation");
    const auto after = objects.stats();
    check(after.gitProcessLaunches == stats.gitProcessLaunches && after.gitReadBytes == stats.gitReadBytes,
        "invalidating the eager proof started Git or re-read a blob");
    auto wrong = entries.front();
    ++wrong.size;
    const std::map<std::string_view, const Entry*> wrongBinding{{wrong.object, &wrong}};
    rejects([&] { objects.verifyIndex(wrongBinding); }, "Git blob source");
}

struct PackedFixture {
    Budget budget{defaultBudgetBytes, defaultIoHeadroomBytes, defaultCompletionBytes};
    GitBatchReader reader;
    MemoryCounter buffers;
    const GitBlobSource source;
    const std::string digest;

    static GitBlobSource packedSource(const std::vector<fs::path>& args) {
        GitBlobSource result{std::stoull(args[7].u8string()), GitObjectFormat::sha1};
        const auto oid = args[5].u8string();
        check(oid.size() == result.oid().size(), "invalid packed fixture OID length");
        std::copy(oid.begin(), oid.end(), result.id.begin());
        return result;
    }

    explicit PackedFixture(const std::vector<fs::path>& args)
        : reader(budget, {args[2], args[3].u8string(), args[4].u8string(), "sha1", {}}),
          source(packedSource(args)), digest(args[6].u8string()) {}

    bool checkRange() {
        struct Validation {
            Sha256 hash;
            bool checked = false;
            void add(const void* bytes, size_t length) { hash.add(bytes, length); }
            bool matches(const std::string& wanted) {
                checked = true;
                return digestMatches(hash.finishBytes(), wanted);
            }
        } validation;
        unsigned char byte = 0;
        reader.read(source, digest, 1, &byte, 1, buffers, validation);
        check(byte == 'q', "packed range did not return the expected bytes");
        return validation.checked;
    }
};

static void incrementalIndex(const std::vector<fs::path>& args) {
    PackedFixture fixture(args);
    check(fixture.checkRange(), "incremental MIDX cold range did not verify the blob");
    check(!fixture.checkRange(), "incremental MIDX range did not reuse the verified window");
    for (size_t i = 8; i < args.size(); ++i) {
        // Change the existing file's version without changing the directory
        // or making Git fall back to its ordinary per-pack index.
        fs::permissions(args[i], fs::perms::owner_write, fs::perm_options::add);
        fs::last_write_time(args[i], fs::last_write_time(args[i]) + 2s);
        check(fixture.checkRange(), "changing an incremental MIDX file did not invalidate the verified window");
        check(!fixture.checkRange(), "incremental MIDX did not cache the newly verified window");
    }
}

struct DigestValidation {
    Sha256 hash;
    void add(const void* bytes, size_t length) { hash.add(bytes, length); }
    bool matches(const std::string& wanted) { return digestMatches(hash.finishBytes(), wanted); }
};

static void replayLarge(const std::vector<fs::path>& args) {
    constexpr uint64_t MiB = 1024 * 1024;
    Budget budget(defaultBudgetBytes, defaultIoHeadroomBytes, defaultCompletionBytes);
    GitBatchReader reader(budget, {args[2], args[3].u8string(), args[4].u8string(), "sha1", {}});
    MemoryCounter buffers;
    struct Body {
        GitBlobSource source;
        std::string digest;
        std::optional<GitBatchReader::Proof> proof;
    };
    const auto load = [&](size_t at) {
        Body result{{std::stoull(args[at + 2].u8string()), GitObjectFormat::sha1}, args[at + 1].u8string(), {}};
        const auto oid = args[at].u8string();
        check(oid.size() == result.source.oid().size(), "invalid large replay fixture OID");
        std::copy(oid.begin(), oid.end(), result.source.id.begin());
        return result;
    };
    std::array<Body, 2> bodies{load(5), load(8)};
    const auto range = [&](size_t body, uint64_t offset, size_t count) {
        unsigned char bytes[32];
        auto& value = bodies[body];
        DigestValidation raw;
        value.proof = reader.read(value.source, value.digest, offset, bytes, count, buffers, raw, nullptr,
            value.proof ? &*value.proof : nullptr);
        for (size_t index = 0; index < count; ++index)
            check(bytes[index] == ((offset + index) / MiB + 1 + body) % 251, "replayed boundary returned incorrect bytes");
    };
    range(0, 0, 1); // The ordinary blob path, not a caller-provided proof.
    auto& deltaBase = bodies[1];
    DigestValidation raw;
    uint64_t seen = 0;
    deltaBase.proof = reader.stream(deltaBase.source, deltaBase.digest, buffers, raw,
        [&](uint64_t at, const unsigned char*, size_t count) {
            check(at == seen && count <= ioChunk, "cold delta base was not streamed in bounded order");
            seen += count;
        }, nullptr, 0, 1);
    check(seen == deltaBase.source.size, "cold delta stream was not complete");

    CacheStats verified, afterOpen;
    reader.stats(verified);
    // Windows can probe the terminal bytes and return to the front before
    // open() returns. Do not spend the forward cursor on those tail reads.
    for (size_t body = 0; body < bodies.size(); ++body) {
        range(body, bodies[body].source.size - 32, 32);
        range(body, 0, 16);
    }
    reader.stats(afterOpen);
    check(afterOpen.gitReadBytes == verified.gitReadBytes && afterOpen.gitRequests == verified.gitRequests,
        "prefix/terminal/prefix probes consumed the Git forward replay before the scan");

    for (const auto at : {64 * MiB - 4, 64 * MiB + 7, 128 * MiB - 4, 128 * MiB + 7}) {
        range(0, at, 16);
        range(1, at, 16);
    }
    CacheStats stats;
    reader.stats(stats);
    check(stats.gitReadBytes <= 2 * (bodies[0].source.size + bodies[1].source.size),
        "alternating ranges reconsumed a complete base at a window boundary");
    check(stats.gitRequests == 4 && stats.gitProcessLaunches == 3 &&
        stats.gitProcessRestarts == 0,
        "expected one validation and one uninterrupted replay per body, with two reusable cursors");
    check(verified.gitWindowFileBytes > 2 * (64 * MiB + ioChunk) &&
        stats.gitWindowFilePeakBytes >= std::max(verified.gitWindowFileBytes, stats.gitWindowFileBytes) &&
        stats.gitWindowFilePeakBytes <= 2 * (64 * MiB + 2 * ioChunk),
        "Git replay files were not separately metered or exceeded their bounded extent");
    check(buffers.current.load() == 0, "replay retained a working I/O allocation");
}

static void changeProtectionPhase(const fs::path& storage, const char* sql) {
    sqlite3* connection = nullptr;
    const auto opened = sqlite().open_v2((storage / "state.db").u8string().c_str(), &connection, SQLITE_OPEN_READWRITE, nullptr);
    const auto close = [](sqlite3* db) { sqlite().close(db); };
    const std::unique_ptr<sqlite3, decltype(close)> owner(connection, close);
    check(opened == SQLITE_OK, "opening fixture state writer");
    check(sqlite().exec(connection, sql, nullptr, nullptr, nullptr) == SQLITE_OK,
        "fixture control update was blocked by a live reader snapshot");
}

static void protectedStream(const std::vector<fs::path>& args) {
    const auto format = args[7].u8string(), state = args[15].u8string();
    const auto storage = args[5] / ".omp" / "conductor";
    Budget budget(defaultBudgetBytes, defaultIoHeadroomBytes, defaultCompletionBytes);
    GitBatchReader reader(budget, {args[2], args[3].u8string(), args[4].u8string(), format, args[6].u8string()});
    MemoryCounter buffers;
    const uint64_t size = std::stoull(args[12].u8string());
    const DeltaBase base{true, args[11].u8string(), size, size, args[8].u8string(), args[9].u8string(), args[10].u8string()};
    GitBlobSource source{size, format == "sha1" ? GitObjectFormat::sha1 : GitObjectFormat::sha256};
    std::copy(base.oid.begin(), base.oid.end(), source.id.begin());
    if (state == "symbolic") {
        rejects([&] { reader.protectDelta(storage, base); }, "not the expected direct reference");
        return;
    }
    const bool issuing = state == "accepted";
    auto protection = reader.protectDelta(storage, base, nullptr, issuing);
    check(reader.currentDeltaProtection(storage, base, protection, issuing), "protected Git source did not recheck");
    auto second = base;
    second.oid = args[14].u8string();
    CacheStats firstMember, secondMember;
    reader.stats(firstMember);
    const auto member = reader.protectDelta(storage, second, nullptr, issuing);
    reader.stats(secondMember);
    check(reader.currentDeltaProtection(storage, second, member, issuing) &&
        secondMember.gitProcessLaunches == firstMember.gitProcessLaunches,
        "proving a second scoped member launched a redundant direct-ref command");

    DiskFile spool;
    uint64_t extent = 0;
    Sha256 issued;
    reader.appendIndexProtection(issued, protection, spool, extent);
    reader.appendIndexProtection(issued, member, spool, extent);
    const auto expectedIndex = issued.finishBytes();
    const auto index = [&] {
        uint64_t cursor = 0;
        Sha256 aggregate;
        reader.appendIndexProtection(aggregate, storage, base, spool, cursor);
        reader.appendIndexProtection(aggregate, storage, second, spool, cursor);
        check(cursor == extent, "eager Git proof recheck did not consume exactly its causal chain spool");
        CacheStats measured;
        reader.stats(measured);
        check(measured.gitRequests == secondMember.gitRequests && measured.gitProcessLaunches == secondMember.gitProcessLaunches,
            "eager Git protection recheck invoked Git");
        return aggregate.finishBytes();
    };
    check(index() == expectedIndex, "eager Git proof fingerprint differed before any source change");
    if (issuing) {
        changeProtectionPhase(storage, "UPDATE workspace_git_protections SET phase='pending'");
        rejects([&] { reader.currentDeltaProtection(storage, base, protection, true); }, "mismatched Git delta protection");
        changeProtectionPhase(storage, "UPDATE workspace_git_protections SET phase='accepted'");
        check(reader.currentDeltaProtection(storage, base, protection, true), "restored accepted owner did not revalidate");
        const auto ref = args[16], hidden = fs::path(ref).concat(".hidden");
        fs::rename(ref, hidden);
        check(!reader.currentDeltaProtection(storage, base, protection, true), "deleting the direct ref did not invalidate its proof");
        check(index() != expectedIndex, "eager Git protection accepted a disappeared direct ref");
        rejects([&] { reader.protectDelta(storage, base, nullptr, true); }, "workspace Git delta protection");
        fs::rename(hidden, ref);
        protection = reader.protectDelta(storage, base, nullptr, true);
    } else {
        rejects([&] { reader.protectDelta(storage, base, nullptr, true); }, "missing or mismatched Git delta protection");
        protection = reader.protectDelta(storage, base);
    }
    auto outside = base;
    outside.oid = args[13].u8string();
    rejects([&] { reader.protectDelta(storage, outside); }, "outside protected commit");
    protection = reader.protectDelta(storage, base, nullptr, issuing);

    CacheStats before, after, warm;
    reader.stats(before);
    uint64_t written = 0;
    Sha256 output;
    DigestValidation valid;
    const auto proof = reader.stream(source, base.digest, buffers, valid, [&](uint64_t at, const unsigned char* bytes, size_t count) {
        check(at == written && count && count <= ioChunk, "Git stream delivered out-of-order or unbounded bytes");
        output.add(bytes, count);
        written += count;
    }, nullptr, source.size / 2, blockSize);
    check(written == size && output.finish() == base.digest, "bounded callback stream differs from the complete source");
    reader.stats(after);
    check(after.gitRequests - before.gitRequests == 1 && after.gitReadBytes - before.gitReadBytes == size,
        "one stream read the same Git base more than once");
    for (const auto at : {uint64_t{0}, size / 2, size - 1}) {
        DigestValidation notNeeded;
        unsigned char byte = 0;
        reader.read(source, base.digest, at, &byte, 1, buffers, notNeeded, nullptr, &proof);
        check(byte == 'q', "verified Git window served incorrect bytes");
        check(reader.currentDeltaProtection(storage, base, protection, issuing), "ref proof changed during a warm read");
    }
    reader.stats(warm);
    check(warm.gitReadBytes == after.gitReadBytes && warm.gitWindowHits == after.gitWindowHits + 3,
        "range reads did not reuse the bounded verified window");

    DigestValidation interrupted;
    rejects([&] {
        reader.stream(source, base.digest, buffers, interrupted, [](uint64_t at, const unsigned char*, size_t) {
            if (at) fail(Code::resource, "fixture backpressure in active Git exchange");
        });
    }, "fixture backpressure");
    DigestValidation restart;
    written = 0;
    reader.stream(source, base.digest, buffers, restart, [&](uint64_t, const unsigned char*, size_t count) { written += count; });
    check(written == size, "a failed consumer left the Git pipe out of sync");
}

static void packReplacement(const std::vector<fs::path>& args) {
    PackedFixture fixture(args);
    fs::permissions(args[8], fs::perms::owner_write, fs::perm_options::add);
    check(fixture.checkRange(), "first packed range did not verify the blob");
    check(!fixture.checkRange(), "warm packed range did not reuse the verified window");
    auto wrongSize = fixture.source;
    ++wrongSize.size;
    DigestValidation mismatch;
    rejects([&] { fixture.reader.read(wrongSize, fixture.digest, 0, nullptr, 0, fixture.buffers, mismatch); }, "batch blob header");
    check(fixture.checkRange(), "valid source did not recover after rejecting its incorrect size");
    {
        std::fstream pack(args[8], std::ios::in | std::ios::out | std::ios::binary);
        pack.write("BAD!", 4);
        pack.close();
        check(pack.good(), "could not corrupt the live pack in place");
    }
    DigestValidation validation;
    rejects([&] { fixture.reader.read(fixture.source, fixture.digest, 0, nullptr, 0, fixture.buffers, validation); });
    rejects([&] { fixture.checkRange(); });
}

#ifdef _WIN32
int wmain(int argc, wchar_t** argv) {
#else
int main(int argc, char** argv) {
#endif
    try {
        const std::vector<fs::path> args(argv, argv + argc);
        if (args.back() == "--batch") stalledChild();
        else if (argc == 2 && args[1] == "stall") {
            const auto executable = fs::canonical(args[0]);
            stalledBatch(executable, false);
            stalledBatch(executable, true);
            std::cout << "PASS stalled batch timeout, cancellation and child reap\n";
        } else if (argc == 9 && args[1] == "pack-change") {
            packReplacement(args);
            std::cout << "PASS warm packed range rejected an incorrect size and in-place pack damage\n";
        } else if (argc >= 10 && args[1] == "incremental-midx") {
            incrementalIndex(args);
            std::cout << "PASS incremental MIDX range reuse and chain/layer invalidation\n";
        } else if (argc == 11 && args[1] == "large-replay") {
            replayLarge(args);
            std::cout << "PASS alternating large ordinary and delta-base reads with one validation and one replay each\n";
        } else if ((argc == 16 || argc == 17) && args[1] == "protected") {
            protectedStream(args);
            std::cout << "PASS exact pinned membership, stream and verified range reuse: " << args[7].u8string() << ' '
                      << args[15].u8string() << '\n';
        } else if (argc == 5 && args[1] == "eager") {
            eagerVerification(args[2], args[3], args[4]);
            std::cout << "PASS eager Git index reused one child and rejected changed binding or incorrect extent\n";
        } else {
            throw std::runtime_error("expected stall, pack-change, incremental-midx, large-replay, protected, or eager fixture mode");
        }
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
