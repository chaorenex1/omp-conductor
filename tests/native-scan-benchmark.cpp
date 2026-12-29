// x64 MSVC: cl /nologo /std:c++17 /EHsc /W4 /O2 /MT native-scan-benchmark.cpp bcrypt.lib
// Linux: g++ -std=c++17 -D_FILE_OFFSET_BITS=64 -pthread -O2 -Wall -Wextra native-scan-benchmark.cpp -lcrypto -l:libsqlite3.so.0 -o native-scan-benchmark
// macOS: clang++ -std=c++17 -pthread -O2 -Wall -Wextra native-scan-benchmark.cpp -framework CoreFoundation -lsqlite3 -o native-scan-benchmark
// Compile from a disposable directory using the source's absolute path. Run --help for options.
#include "../native/workspace/core-storage.hpp"
#include "../native/workspace/core-sqlite.hpp"

#include <charconv>
#include <chrono>
#include <climits>
#include <condition_variable>
#include <deque>
#include <exception>
#include <iomanip>
#include <iostream>
#include <set>
#include <thread>

#ifndef _WIN32
#include <cstdlib>
#include <dirent.h>
#include <sys/utsname.h>
#ifdef __APPLE__
#include <sys/mount.h>
#include <sys/sysctl.h>
#else
#include <fstream>
#include <sstream>
#include <sys/vfs.h>
#endif
#endif

namespace {
namespace fs = std::filesystem;
using namespace workspace::detail;
using Clock = std::chrono::steady_clock;
using Digest = std::array<unsigned char, 32>;
using Bytes = std::unique_ptr<unsigned char[]>;

constexpr size_t MiB = 1024 * 1024;
constexpr size_t chunkSize = MiB, inFlightLimit = 8 * MiB, inFlightRows = 256;
constexpr size_t enumerationBatch = 32, enumerationQueue = 8;
constexpr char sqlitePageSize[] = "4096";
constexpr size_t fixtureBlock = 64 * 1024;
constexpr size_t sizes[] = {128, 512, 4096, 16384, 50176};
constexpr char generated[] = "generated";
constexpr char largePath[] = "generated/zz-large.dat";
constexpr int sqliteReadOnly = 1, sqliteNull = 5;

double ms(Clock::time_point start, Clock::time_point end = Clock::now()) {
    return std::chrono::duration<double, std::milli>(end - start).count();
}
void require(bool condition, std::string_view message) {
    if (!condition) throw std::runtime_error(std::string(message));
}

struct TempDir {
    fs::path path;
    TempDir() {
#ifdef _WIN32
        Digest random;
        require(BCryptGenRandom(nullptr, random.data(), static_cast<ULONG>(random.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG) >= 0,
            "could not generate fixture directory name");
        path = fs::temp_directory_path() / ("omp-native-scan-" + hexDigest(random).substr(0, 24));
        require(fs::create_directory(path), "fixture directory already exists");
#else
        auto name = (fs::temp_directory_path() / "omp-native-scan-XXXXXX").string();
        if (!mkdtemp(name.data())) systemFailure("creating fixture directory");
        path = std::move(name);
#endif
    }
    ~TempDir() {
        if (path.empty()) return;
        std::error_code error;
        fs::remove_all(path, error);
        if (error) std::cerr << "fixture cleanup failed: " << error.message() << '\n';
    }
    void finish() { fs::remove_all(path); path.clear(); }
};

struct Options {
    size_t count = 20000, largeBytes = 0, rounds = 3;
    size_t batchBytes = 4 * MiB, batchRows = 256, walPages = 1000, cacheKiB = 2048;
    bool tiny = false, rotate = true, persistFirst = false, drain = false;
    std::vector<unsigned> order{0, 1, 2, 4, 8};
};

constexpr char usage[] = "native-scan-benchmark [--count 1..100000] [--tiny] [--large-bytes 0..1073741824] "
    "[--rounds 1..15] [--order serial,1,2,4,8] [--fixed-order] [--persist-first] "
    "[--batch-mib 1..64] [--batch-rows 1..65536] [--wal-pages 0..262144] [--cache-kib 1..2147483647] [--drain]";

size_t number(std::string_view text, size_t low, size_t high) {
    size_t value = 0;
    const auto parsed = std::from_chars(text.data(), text.data() + text.size(), value);
    require(parsed.ec == std::errc{} && parsed.ptr == text.data() + text.size() && value >= low && value <= high,
        "invalid numeric option");
    return value;
}

Options parse(int argc, char** argv) {
    Options options;
    for (int i = 1; i < argc; ++i) {
        const std::string_view name(argv[i]);
        if (name == "--tiny") { options.tiny = true; continue; }
        if (name == "--fixed-order") { options.rotate = false; continue; }
        if (name == "--persist-first") { options.persistFirst = true; continue; }
        if (name == "--drain") { options.drain = true; continue; }
        require(i + 1 < argc, usage);
        std::string_view value(argv[++i]);
        if (name == "--count") options.count = number(value, 1, 100000);
        else if (name == "--large-bytes") options.largeBytes = number(value, 0, 1024 * MiB);
        else if (name == "--rounds") options.rounds = number(value, 1, 15);
        else if (name == "--batch-mib") options.batchBytes = number(value, 1, 64) * MiB;
        else if (name == "--batch-rows") options.batchRows = number(value, 1, 65536);
        else if (name == "--wal-pages") options.walPages = number(value, 0, 262144);
        else if (name == "--cache-kib") options.cacheKiB = number(value, 1, INT_MAX);
        else if (name == "--order") {
            options.order.clear();
            for (;;) {
                const auto comma = value.find(',');
                const auto part = value.substr(0, comma);
                const auto workers = part == "serial" ? 0u : static_cast<unsigned>(number(part, 1, 8));
                require(workers == 0 || workers == 1 || workers == 2 || workers == 4 || workers == 8, usage);
                require(std::find(options.order.begin(), options.order.end(), workers) == options.order.end(), "duplicate case");
                options.order.push_back(workers);
                if (comma == value.npos) break;
                value.remove_prefix(comma + 1);
            }
        } else require(false, usage);
    }
    return options;
}

struct Expected { size_t size; Digest seed, hash; };
using Manifest = std::map<std::string, Expected, std::less<>>;

void fill(unsigned char* buffer, size_t length, const Digest& seed) {
    size_t done = std::min(seed.size(), length);
    std::memcpy(buffer, seed.data(), done);
    while (done < length) {
        const auto next = std::min(done, length - done);
        std::memcpy(buffer + done, buffer, next);
        done += next;
    }
}

Manifest fixture(const fs::path& root, const Options& options) {
    Manifest expected;
    fs::create_directory(root / generated);
    unsigned char bytes[fixtureBlock];
    auto file = [&](const std::string& key, size_t size) {
        Sha256 seedHash;
        seedHash.add(key.data(), key.size());
        seedHash.add("\0" "0", 2);
        const auto seed = seedHash.finishBytes();
        fill(bytes, std::min(size, fixtureBlock), seed);
        Sha256 expectedHash;
        for (size_t offset = 0; offset < size; offset += fixtureBlock)
            expectedHash.add(bytes, std::min(fixtureBlock, size - offset));
        expected.emplace(key, Expected{size, seed, expectedHash.finishBytes()});
        const auto path = root / key;
#ifdef _WIN32
        DiskFile output(CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr));
#else
        DiskFile output(interrupted([&] { return open(path.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600); }));
#endif
        if (!output) systemFailure("creating fixture file");
        for (size_t offset = 0; offset < size; offset += fixtureBlock)
            output.write(bytes, std::min(fixtureBlock, size - offset));
    };
    for (size_t i = 0; i < options.count; ++i) {
        const auto dir = std::string(generated) + '/' + std::to_string(100000 + i / 128).substr(1);
        if (i % 128 == 0) fs::create_directory(root / dir);
        file(dir + "/file-" + std::to_string(1000000 + i).substr(1) + ".dat", options.tiny ? 128 : sizes[i % std::size(sizes)]);
    }
    if (options.largeBytes) file(largePath, options.largeBytes);
    return expected;
}

struct Entry { std::string key; uint64_t size; };
struct Record { std::string key; uint64_t offset; size_t size; Bytes data; std::optional<Digest> finalHash; };

#ifdef _WIN32
struct FindHandle {
    HANDLE handle;
    ~FindHandle() { if (handle != INVALID_HANDLE_VALUE) FindClose(handle); }
};

template<class Emit>
void enumerate(const fs::path& root, const std::string& dir, const Emit& emit) {
    WIN32_FIND_DATAW data;
    const auto wildcard = root / dir / L"*";
    const FindHandle find{FindFirstFileExW(wildcard.c_str(), FindExInfoBasic, &data, FindExSearchNameMatch, nullptr,
        FIND_FIRST_EX_LARGE_FETCH)};
    if (find.handle == INVALID_HANDLE_VALUE) systemFailure("enumerating fixture directory");
    do {
        const std::wstring_view name(data.cFileName);
        if (name == L"." || name == L"..") continue;
        require(!(data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT), "unexpected reparse point in fixture");
        std::string key = dir + '/';
        for (auto c : name) {
            require(c > 0 && c <= 127, "unexpected non-ASCII fixture key");
            key += static_cast<char>(c);
        }
        if (data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) enumerate(root, key, emit);
        else emit(Entry{std::move(key), (uint64_t(data.nFileSizeHigh) << 32) | data.nFileSizeLow});
    } while (FindNextFileW(find.handle, &data));
    const auto error = GetLastError();
    if (error != ERROR_NO_MORE_FILES) systemFailure("advancing fixture enumeration", error);
}
#else
template<class Emit>
void enumerate(const fs::path& root, const std::string& dir, const Emit& emit) {
    const std::unique_ptr<DIR, int(*)(DIR*)> stream(opendir((root / dir).c_str()), closedir);
    if (!stream) systemFailure("enumerating fixture directory");
    const int parent = dirfd(stream.get());
    for (;;) {
        errno = 0;
        const auto* item = readdir(stream.get());
        if (!item) {
            if (errno) systemFailure("advancing fixture enumeration");
            return;
        }
        const std::string_view name(item->d_name);
        if (name == "." || name == "..") continue;
        require(std::all_of(name.begin(), name.end(), [](unsigned char c) { return c > 0 && c <= 127; }),
            "unexpected non-ASCII fixture key");
        DiskIdentity info{};
        if (interrupted([&] { return fstatat(parent, item->d_name, &info, AT_SYMLINK_NOFOLLOW); }) == -1)
            systemFailure("inspecting fixture directory entry");
        std::string key = dir + '/';
        key += name;
        if (S_ISDIR(info.st_mode)) enumerate(root, key, emit);
        else {
            require(S_ISREG(info.st_mode) && info.st_size >= 0, "unexpected non-regular fixture entry");
            emit(Entry{std::move(key), dataSize(info)});
        }
    }
}
#endif

struct Seen { Entry entry; Digest hash; };
struct Reader {
    size_t files = 0;
    uint64_t bytes = 0;
    std::vector<Seen> seen;
    Bytes scratch;
    size_t scratchSize = 0;
};

using Send = std::function<void(Record)>;
using Reserve = std::function<void(size_t)>;

void readFile(const fs::path& root, Entry entry, Reader& reader, const Send& send, const Reserve& reserve = {}) {
    const auto path = root / entry.key;
#ifdef _WIN32
    const HANDLE raw = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
    const DiskFile file(raw);
#else
    const DiskFile file(interrupted([&] { return open(path.c_str(), O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK); }));
#endif
    try {
        if (!file) systemFailure("opening fixture file");
#ifdef _WIN32
        require(GetFileType(raw) == FILE_TYPE_DISK, "fixture is not a disk file");
#endif
        const auto before = file.identity();
        require(dataSize(before) == entry.size && entry.size > 0 && singleLink(before), "unexpected fixture file size or links");
        Sha256 hash;
        for (uint64_t offset = 0; offset < entry.size;) {
            const auto count = static_cast<size_t>(std::min<uint64_t>(chunkSize, entry.size - offset));
            Bytes bytes;
            if (send) {
                if (reserve) reserve(count);
                bytes.reset(new unsigned char[count]);
            } else if (reader.scratchSize < count) {
                reader.scratch.reset(new unsigned char[count]);
                reader.scratchSize = count;
            }
            auto* buffer = send ? bytes.get() : reader.scratch.get();
#ifdef _WIN32
            for (size_t done = 0; done < count;) {
                DWORD got = 0;
                if (!ReadFile(raw, buffer + done, static_cast<DWORD>(count - done), &got, nullptr)) systemFailure("reading fixture file");
                require(got != 0, "unexpected end of fixture file");
                done += got;
            }
#else
            file.readAt(offset, buffer, count);
#endif
            hash.add(buffer, count);
            const bool last = offset + count == entry.size;
            std::optional<Digest> digest;
            if (last) {
                const auto after = file.identity();
#ifdef _WIN32
                require(dataSize(after) == entry.size && after.dwVolumeSerialNumber == before.dwVolumeSerialNumber &&
                    after.nFileIndexHigh == before.nFileIndexHigh && after.nFileIndexLow == before.nFileIndexLow && singleLink(after) &&
                    CompareFileTime(&after.ftLastWriteTime, &before.ftLastWriteTime) == 0, "fixture file changed during read");
#else
                // POSIX has no Win32 sharing mode to exclude replacement of the leaf.
                DiskIdentity named{};
                require(sameVersion(before, after) && interrupted([&] { return lstat(path.c_str(), &named); }) == 0 &&
                    sameVersion(after, named), "fixture file changed during read");
#endif
                digest = hash.finishBytes();
            }
            if (send) send(Record{entry.key, offset, count, std::move(bytes), digest});
            else if (last) reader.seen.push_back({entry, *digest});
            offset += count;
        }
        ++reader.files;
        reader.bytes += entry.size;
    } catch (const std::exception& error) {
        throw std::runtime_error(entry.key + ": " + error.what());
    }
}

using Statement = std::unique_ptr<sqlite3_stmt, std::remove_cv_t<decltype(sqlite().finalize)>>;
using Blob = std::unique_ptr<sqlite3_blob, std::remove_cv_t<decltype(sqlite().blob_close)>>;

struct Db {
    std::unique_ptr<sqlite3, std::remove_cv_t<decltype(sqlite().close)>> handle{nullptr, sqlite().close};
    Db(const fs::path& path, int flags) {
        sqlite3* raw = nullptr;
        const auto rc = sqlite().open_v2(path.u8string().c_str(), &raw, flags, nullptr);
        handle.reset(raw);
        check(rc, SQLITE_OK, "opening database");
        command("PRAGMA temp_store=MEMORY");
    }
    void check(int result, int expected, const char* phase) const {
        if (result != expected) throw std::runtime_error(std::string(phase) + " (SQLite " + std::to_string(result) + "): " +
            (handle ? sqlite().errmsg(handle.get()) : "no database handle"));
    }
    void command(const char* sql) const { check(sqlite().exec(handle.get(), sql, nullptr, nullptr, nullptr), SQLITE_OK, sql); }
    Statement prepare(const char* sql) const {
        sqlite3_stmt* stmt = nullptr;
        const auto rc = sqlite().prepare_v2(handle.get(), sql, -1, &stmt, nullptr);
        Statement result(stmt, sqlite().finalize);
        check(rc, SQLITE_OK, sql);
        return result;
    }
    std::string scalar(const char* sql) const {
        auto stmt = prepare(sql);
        check(sqlite().step(stmt.get()), SQLITE_ROW, sql);
        const auto* text = sqlite().column_text(stmt.get(), 0);
        require(text != nullptr, "expected SQLite scalar text");
        return reinterpret_cast<const char*>(text);
    }
    void close() {
        check(sqlite().close(handle.get()), SQLITE_OK, "closing database");
        handle.release();
    }
};

class Writer {
    Db db;
    Statement insert;
    const size_t batchBytes, batchRows;
    size_t pendingRecords = 0, pendingBytes = 0;
    Clock::time_point transactionStart, lockAcquired;
public:
    size_t records = 0, peakBatchBytes = 0, peakBatchRecords = 0, peakRecordBytes = 0;
    uint64_t payloadBytes = 0;
    std::vector<double> transactionMs;
    double commitMs = 0, lockHoldMaxMsLowerBound = 0;
    Writer(const fs::path& path, const Options& options) : db(path, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE),
        insert(nullptr, sqlite().finalize), batchBytes(options.batchBytes), batchRows(options.batchRows) {
        db.command((std::string("PRAGMA page_size=") + sqlitePageSize).c_str());
        require(db.scalar("PRAGMA journal_mode=WAL") == "wal", "SQLite did not enter WAL mode");
        const auto walPages = std::to_string(options.walPages);
        const auto cacheSize = "-" + std::to_string(options.cacheKiB);
        db.command(("PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=" + walPages + "; PRAGMA cache_size=" + cacheSize).c_str());
        require(db.scalar("PRAGMA page_size") == sqlitePageSize && db.scalar("PRAGMA synchronous") == "2" &&
            db.scalar("PRAGMA wal_autocheckpoint") == walPages && db.scalar("PRAGMA cache_size") == cacheSize, "unexpected SQLite settings");
        db.command("CREATE TABLE objects(path TEXT NOT NULL, off INTEGER NOT NULL, hash TEXT, body BLOB NOT NULL, PRIMARY KEY(path,off))");
        insert = db.prepare("INSERT INTO objects(path,off,hash,body) VALUES(?1,?2,?3,?4)");
    }
    static int clear(sqlite3_stmt* stmt) {
#ifdef _WIN32
        using Clear = int(__cdecl*)(sqlite3_stmt*);
        static const auto call = Sqlite::load<Clear>(sqlite().library.get(), "sqlite3_clear_bindings");
        return call(stmt);
#else
        return sqlite3_clear_bindings(stmt);
#endif
    }
    void add(const Record& record) {
        if (pendingRecords && (pendingRecords == batchRows || record.size > batchBytes - pendingBytes)) flush();
        if (!pendingRecords) {
            transactionStart = Clock::now();
            db.command("BEGIN IMMEDIATE");
            lockAcquired = Clock::now();
        }
        auto* stmt = insert.get();
        const auto digest = record.finalHash ? hexDigest(*record.finalHash) : std::string{};
        try {
            db.check(sqlite().bind_text(stmt, 1, record.key.data(), static_cast<int>(record.key.size()), nullptr), SQLITE_OK, "binding key");
            db.check(sqlite().bind_int64(stmt, 2, static_cast<sqlite3_int64>(record.offset)), SQLITE_OK, "binding offset");
            db.check(sqlite().bind_text(stmt, 3, digest.empty() ? nullptr : digest.data(), static_cast<int>(digest.size()), nullptr),
                SQLITE_OK, "binding hash");
            db.check(sqlite().bind_blob(stmt, 4, record.data.get(), static_cast<int>(record.size), nullptr), SQLITE_OK, "binding BLOB");
            db.check(sqlite().step(stmt), SQLITE_DONE, "inserting BLOB");
            db.check(sqlite().reset(stmt), SQLITE_OK, "resetting insert");
            db.check(clear(stmt), SQLITE_OK, "releasing bound buffers");
        } catch (...) {
            insert.reset(); // Finalize before the SQLITE_STATIC buffers leave scope.
            throw;
        }
        ++pendingRecords;
        ++records;
        pendingBytes += record.size;
        payloadBytes += record.size;
        peakBatchBytes = std::max(peakBatchBytes, pendingBytes);
        peakBatchRecords = std::max(peakBatchRecords, pendingRecords);
        peakRecordBytes = std::max(peakRecordBytes, record.size);
        if (pendingRecords == batchRows || pendingBytes == batchBytes) flush();
    }
    void flush() {
        if (!pendingRecords) return;
        const auto start = Clock::now();
        db.command("COMMIT");
        const auto end = Clock::now();
        commitMs += ms(start, end);
        transactionMs.push_back(ms(transactionStart, end));
        // COMMIT can release the write lock before its automatic checkpoint finishes.
        lockHoldMaxMsLowerBound = std::max(lockHoldMaxMsLowerBound, ms(lockAcquired, start));
        pendingRecords = pendingBytes = 0;
    }
    void drain() const {
        constexpr char sql[] = "PRAGMA main.wal_checkpoint(TRUNCATE)";
        const auto stmt = db.prepare(sql);
        db.check(sqlite().step(stmt.get()), SQLITE_ROW, sql);
        const auto busy = sqlite().column_int64(stmt.get(), 0);
        const auto log = sqlite().column_int64(stmt.get(), 1);
        const auto checkpointed = sqlite().column_int64(stmt.get(), 2);
        if (busy != 0 || log != 0 || checkpointed != 0)
            throw std::runtime_error(std::string(sql) + " did not drain WAL: busy=" + std::to_string(busy) +
                ", logFrames=" + std::to_string(log) + ", checkpointedFrames=" + std::to_string(checkpointed));
        db.check(sqlite().step(stmt.get()), SQLITE_DONE, sql);
    }
    void close() { insert.reset(); db.close(); }
};

using Batch = std::vector<Entry>;

class Pipeline {
    std::mutex mutex;
    std::condition_variable inputReady, inputRoom, outputReady, payloadRoom;
    std::deque<Batch> input;
    std::deque<Record> output;
    std::exception_ptr error;
    bool enumerated = false;
    unsigned active;
    size_t bytes = 0, records = 0;

    template<class Ready>
    void wait(std::unique_lock<std::mutex>& lock, std::condition_variable& cv, const Ready& ready, double& duration) {
        if (!error && !ready()) {
            const auto start = Clock::now();
            cv.wait(lock, [&] { return error || ready(); });
            duration += ms(start);
        }
        if (error) std::rethrow_exception(error);
    }
public:
    double enqueueWaitMs = 0, readerWaitMs = 0, writerWaitMs = 0, budgetWaitMs = 0;
    size_t peakBytes = 0, peakRecords = 0;
    explicit Pipeline(unsigned readers) : active(readers) {}
    void abort() {
        std::lock_guard lock(mutex);
        if (!error) error = std::current_exception();
        inputReady.notify_all(); inputRoom.notify_all(); outputReady.notify_all(); payloadRoom.notify_all();
    }
    void rethrow() const { if (error) std::rethrow_exception(error); }
    void push(Batch batch) {
        std::unique_lock lock(mutex);
        wait(lock, inputRoom, [&] { return input.size() < enumerationQueue; }, enqueueWaitMs);
        input.push_back(std::move(batch));
        inputReady.notify_one();
    }
    Batch take() {
        std::unique_lock lock(mutex);
        wait(lock, inputReady, [&] { return !input.empty() || enumerated; }, readerWaitMs);
        if (input.empty()) return {};
        auto batch = std::move(input.front());
        input.pop_front();
        inputRoom.notify_one();
        return batch;
    }
    void endInput() { std::lock_guard lock(mutex); enumerated = true; inputReady.notify_all(); }
    void endReader() { std::lock_guard lock(mutex); if (!--active) outputReady.notify_one(); }
    // Charge before allocation and release only after SQLite has consumed and unbound the record.
    void reserve(size_t size) {
        std::unique_lock lock(mutex);
        wait(lock, payloadRoom, [&] { return bytes + size <= inFlightLimit && records < inFlightRows; }, budgetWaitMs);
        bytes += size;
        peakBytes = std::max(peakBytes, bytes);
        peakRecords = std::max(peakRecords, ++records);
    }
    void deliver(Record record) {
        std::lock_guard lock(mutex);
        rethrow();
        output.push_back(std::move(record));
        outputReady.notify_one();
    }
    std::optional<Record> next() {
        std::unique_lock lock(mutex);
        wait(lock, outputReady, [&] { return !output.empty() || !active; }, writerWaitMs);
        if (output.empty()) return std::nullopt;
        auto record = std::move(output.front());
        output.pop_front();
        return record;
    }
    void release(size_t size) {
        std::lock_guard lock(mutex);
        bytes -= size;
        --records;
        payloadRoom.notify_all();
    }
};

struct Capture {
    std::vector<Reader> readers;
    size_t peakBytes = 0, peakRecords = 0;
    double enqueueWaitMs = 0, readerWaitMs = 0, writerWaitMs = 0, budgetWaitMs = 0;
};

Capture capture(const fs::path& root, unsigned workers, Writer* writer) {
    Capture result;
    result.readers.resize(std::max(1u, workers));
    if (!workers) {
        const Send send = writer ? Send{[&](Record row) { writer->add(row); }} : Send{};
        enumerate(root, generated, [&](Entry entry) { readFile(root, std::move(entry), result.readers.front(), send); });
        if (writer) {
            writer->flush();
            result.peakBytes = writer->peakRecordBytes;
            result.peakRecords = 1;
        }
        return result;
    }
    Pipeline pipe(workers);
    const Send send = writer ? Send{[&](Record row) { pipe.deliver(std::move(row)); }} : Send{};
    const Reserve reserve = [&](size_t size) { pipe.reserve(size); };
    std::vector<std::thread> threads;
    threads.reserve(workers + 1);
    auto launch = [&](auto run) {
        threads.emplace_back([&, run] { try { run(); } catch (...) { pipe.abort(); } });
    };
    try {
        launch([&] {
            Batch batch;
            batch.reserve(enumerationBatch);
            enumerate(root, generated, [&](Entry entry) {
                batch.push_back(std::move(entry));
                if (batch.size() != enumerationBatch) return;
                pipe.push(std::exchange(batch, {}));
                batch.reserve(enumerationBatch);
            });
            if (!batch.empty()) pipe.push(std::move(batch));
            pipe.endInput();
        });
        for (auto& reader : result.readers) launch([&, target = &reader] {
            for (;;) {
                auto batch = pipe.take();
                if (batch.empty()) break;
                for (auto& entry : batch) readFile(root, std::move(entry), *target, send, reserve);
            }
            pipe.endReader();
        });
        if (writer) {
            while (auto row = pipe.next()) {
                writer->add(*row);
                const auto size = row->size;
                row.reset();
                pipe.release(size);
            }
            writer->flush();
        }
    } catch (...) { pipe.abort(); }
    for (auto& thread : threads) thread.join();
    pipe.rethrow();
    result.peakBytes = pipe.peakBytes;
    result.peakRecords = pipe.peakRecords;
    result.enqueueWaitMs = pipe.enqueueWaitMs;
    result.readerWaitMs = pipe.readerWaitMs;
    result.writerWaitMs = pipe.writerWaitMs;
    result.budgetWaitMs = pipe.budgetWaitMs;
    return result;
}

void verifyScan(const Capture& actual, const Manifest& expected, uint64_t expectedBytes, bool scanOnly) {
    size_t files = 0;
    uint64_t bytes = 0;
    std::set<std::string_view> keys;
    for (const auto& reader : actual.readers) {
        files += reader.files;
        bytes += reader.bytes;
        for (const auto& seen : reader.seen) {
            const auto it = expected.find(seen.entry.key);
            require(it != expected.end() && it->second.size == seen.entry.size && it->second.hash == seen.hash &&
                keys.emplace(seen.entry.key).second, "scan key, length or digest mismatch: " + seen.entry.key);
        }
    }
    require(files == expected.size() && bytes == expectedBytes && (!scanOnly || keys.size() == expected.size()), "scan work mismatch");
}

void verifyDb(const fs::path& path, const Manifest& expected) {
    const Db db(path, sqliteReadOnly);
    const auto stmt = db.prepare("SELECT path,off,hash,rowid,length(CAST(path AS BLOB)),length(CAST(hash AS BLOB)) "
        "FROM objects ORDER BY path,off");
    unsigned char actual[fixtureBlock], wanted[fixtureBlock];
    for (const auto& [key, image] : expected) {
        Sha256 hash;
        fill(wanted, std::min(image.size, fixtureBlock), image.seed);
        for (size_t offset = 0; offset < image.size; offset += chunkSize) {
            db.check(sqlite().step(stmt.get()), SQLITE_ROW, "reading expected BLOB row");
            const auto* name = reinterpret_cast<const char*>(sqlite().column_text(stmt.get(), 0));
            require(name && key == name && sqlite().column_int64(stmt.get(), 4) == static_cast<sqlite3_int64>(key.size()) &&
                sqlite().column_int64(stmt.get(), 1) == static_cast<sqlite3_int64>(offset), "reopened key or offset mismatch: " + key);
            const auto length = std::min(chunkSize, image.size - offset);
            if (offset + length == image.size) {
                const auto* digest = reinterpret_cast<const char*>(sqlite().column_text(stmt.get(), 2));
                require(digest && digestMatches(image.hash, digest) && sqlite().column_int64(stmt.get(), 5) == 64,
                    "reopened stored digest mismatch: " + key);
            } else require(sqlite().column_type(stmt.get(), 2) == sqliteNull, "premature final hash: " + key);
            sqlite3_blob* raw = nullptr;
            const auto rc = sqlite().blob_open(db.handle.get(), "main", "objects", "body", sqlite().column_int64(stmt.get(), 3), 0, &raw);
            const Blob blob(raw, sqlite().blob_close);
            db.check(rc, SQLITE_OK, "opening reopened BLOB");
            require(sqlite().blob_bytes(blob.get()) == static_cast<int>(length), "reopened BLOB size mismatch: " + key);
            for (size_t done = 0; done < length;) {
                const auto count = std::min(fixtureBlock, length - done);
                db.check(sqlite().blob_read(blob.get(), actual, static_cast<int>(count), static_cast<int>(done)), SQLITE_OK, "reading reopened BLOB");
                require(std::memcmp(actual, wanted, count) == 0, "reopened BLOB content mismatch: " + key);
                hash.add(actual, count);
                done += count;
            }
        }
        require(hash.finishBytes() == image.hash, "reopened content digest mismatch: " + key);
    }
    db.check(sqlite().step(stmt.get()), SQLITE_DONE, "checking for extra BLOB rows");
}

uintmax_t sidecarBytes(const fs::path& path) {
    std::error_code error;
    const auto bytes = fs::file_size(path, error);
    if (error == std::errc::no_such_file_or_directory) return 0;
    if (error) throw fs::filesystem_error("measuring SQLite sidecar", path, error);
    return bytes;
}

const char* phase(unsigned workers) { return workers ? "scanOnlyMs" : "secondPassMs"; }
struct Sample { double scan = 0, persisted = 0; };

Sample sample(const fs::path& root, const Manifest& expected, uint64_t bytes, unsigned workers, size_t round, size_t slot,
    const Options& options) {
    const auto database = root / "capture.db", wal = root / "capture.db-wal", shm = root / "capture.db-shm";
    require(!fs::exists(database), "unexpected existing candidate database");
    Sample result;
    double verifyMs = 0;
    auto scanOnly = [&] {
        const auto start = Clock::now();
        const auto observed = capture(root, workers, nullptr);
        result.scan = ms(start);
        const auto check = Clock::now();
        verifyScan(observed, expected, bytes, true);
        verifyMs += ms(check);
    };
    if (workers && !options.persistFirst) scanOnly();
    const auto setup = Clock::now();
    Writer writer(database, options);
    const auto setupMs = ms(setup);
    const auto start = Clock::now();
    const auto observed = capture(root, workers, &writer);
    const auto captureMs = ms(start);
    const auto preDrainWalBytes = fs::file_size(wal);
    auto walBeforeCloseBytes = preDrainWalBytes;
    double drainMs = 0;
    if (options.drain) {
        const auto drain = Clock::now();
        writer.drain();
        drainMs = ms(drain);
        walBeforeCloseBytes = fs::file_size(wal);
        require(walBeforeCloseBytes == 0, "checkpoint left a nonempty WAL");
    }
    const auto close = Clock::now();
    writer.close();
    const auto closeMs = ms(close);
    result.persisted = setupMs + captureMs + drainMs + closeMs;
    const auto dbBytes = fs::file_size(database), walAfterCloseBytes = sidecarBytes(wal), shmAfterCloseBytes = sidecarBytes(shm);
    if (!workers || options.persistFirst) scanOnly();
    const auto check = Clock::now();
    verifyScan(observed, expected, bytes, false);
    verifyDb(database, expected);
    verifyMs += ms(check);
    auto& timings = writer.transactionMs;
    const auto transactions = timings.size();
    require(transactions > 0 && writer.payloadBytes == bytes && writer.peakBatchBytes <= options.batchBytes &&
        writer.peakBatchRecords <= options.batchRows && observed.peakBytes <= inFlightLimit &&
        observed.peakRecords <= inFlightRows, "persisted work or budget mismatch");
    std::sort(timings.begin(), timings.end());
    fs::remove(wal);
    fs::remove(shm);
    require(fs::remove(database), "could not remove candidate database");
    std::cout << "{\"type\":\"sample\",\"round\":" << round << ",\"slot\":" << slot << ",\"readers\":" << workers
        << ",\"scanFirst\":" << (workers && !options.persistFirst) << ",\"filesPerPass\":" << expected.size() << ",\"bytesPerPass\":" << bytes
        << ",\"algorithmSourceBytes\":" << (workers ? bytes : 2 * bytes) << ",\"" << phase(workers) << "\":" << result.scan
        << ",\"persistedMs\":" << result.persisted << ",\"setupMs\":" << setupMs << ",\"captureMs\":" << captureMs
        << ",\"drainMs\":" << drainMs << ",\"closeMs\":" << closeMs << ",\"baselineTwoPassMs\":";
    if (workers) std::cout << "null"; else std::cout << result.persisted + result.scan;
    std::cout << ",\"oracleAndReopenMs\":" << verifyMs << ",\"transactions\":" << transactions
        << ",\"transactionP50Ms\":" << (timings[(transactions - 1) / 2] + timings[transactions / 2]) / 2
        << ",\"transactionP95Ms\":" << timings[(transactions * 95 + 99) / 100 - 1] << ",\"transactionMaxMs\":" << timings.back()
        << ",\"lockHoldMaxMsLowerBound\":" << writer.lockHoldMaxMsLowerBound << ",\"commitMs\":" << writer.commitMs
        << ",\"preDrainWalBytes\":" << preDrainWalBytes << ",\"walBeforeCloseBytes\":" << walBeforeCloseBytes
        << ",\"dbAfterCloseBytes\":" << dbBytes << ",\"walAfterCloseBytes\":" << walAfterCloseBytes
        << ",\"shmAfterCloseBytes\":" << shmAfterCloseBytes
        << ",\"payloadBytes\":" << writer.payloadBytes << ",\"blobRows\":" << writer.records
        << ",\"peakBatchBytes\":" << writer.peakBatchBytes << ",\"peakBatchRows\":" << writer.peakBatchRecords
        << ",\"peakInFlightBytes\":" << observed.peakBytes << ",\"peakInFlightRows\":" << observed.peakRecords
        << ",\"enumerationQueueWaitMs\":" << observed.enqueueWaitMs << ",\"readerInputWaitMsSum\":" << observed.readerWaitMs
        << ",\"writerInputWaitMs\":" << observed.writerWaitMs << ",\"readerBudgetWaitMsSum\":" << observed.budgetWaitMs
        << ",\"verified\":true}" << std::endl;
    return result;
}

void distribution(std::vector<double> raw) {
    std::cout << "{\"samples\":[";
    for (size_t i = 0; i < raw.size(); ++i) std::cout << (i ? "," : "") << raw[i];
    std::sort(raw.begin(), raw.end());
    std::cout << "],\"median\":" << (raw[(raw.size() - 1) / 2] + raw[raw.size() / 2]) / 2 << ",\"p95\":";
    if (raw.size() > 1) std::cout << raw[(raw.size() * 95 + 99) / 100 - 1]; else std::cout << "null";
    std::cout << ",\"max\":" << raw.back() << '}';
}

#ifndef _WIN32
std::string filesystemType(const fs::path& root) {
    struct statfs filesystem{};
#ifdef __APPLE__
    if (statfs(root.c_str(), &filesystem) == 0) return filesystem.f_fstypename;
#else
#ifdef STATX_MNT_ID
    // The mount ID distinguishes ext4 from other filesystems sharing its statfs magic.
    struct statx mount{};
    if (statx(AT_FDCWD, root.c_str(), 0, STATX_MNT_ID, &mount) == 0 && (mount.stx_mask & STATX_MNT_ID)) {
        const auto prefix = std::to_string(mount.stx_mnt_id) + ' ';
        std::ifstream mounts("/proc/self/mountinfo");
        for (std::string line; std::getline(mounts, line);) {
            if (line.compare(0, prefix.size(), prefix) != 0) continue;
            const auto separator = line.find(" - ", prefix.size());
            if (separator != std::string::npos) {
                const auto type = separator + 3;
                return line.substr(type, line.find(' ', type) - type);
            }
            break;
        }
    }
#endif
    if (statfs(root.c_str(), &filesystem) == 0) {
        std::ostringstream type;
        type << "statfs:0x" << std::hex << static_cast<std::make_unsigned_t<decltype(filesystem.f_type)>>(filesystem.f_type);
        return type.str();
    }
#endif
    return "unknown";
}
#endif

void environment(const fs::path& root, const Options& options, uint64_t bytes, const Manifest& expected) {
#ifdef _WIN32
    wchar_t volume[MAX_PATH], filesystem[MAX_PATH];
    if (!GetVolumePathNameW(root.c_str(), volume, MAX_PATH) ||
        !GetVolumeInformationW(volume, nullptr, 0, nullptr, nullptr, nullptr, filesystem, MAX_PATH)) systemFailure("querying fixture filesystem");
    using Version = LONG(WINAPI*)(OSVERSIONINFOW*);
    const auto version = reinterpret_cast<Version>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "RtlGetVersion"));
    OSVERSIONINFOW os{};
    os.dwOSVersionInfoSize = sizeof(os);
    require(version && version(&os) == 0, "could not query Windows version");
    MEMORYSTATUSEX memory{};
    memory.dwLength = sizeof(memory);
    if (!GlobalMemoryStatusEx(&memory)) systemFailure("querying physical memory");
    const Db reference(root / "environment.db", SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE);
    std::cout << std::boolalpha << std::fixed << std::setprecision(3)
        << "{\"type\":\"environment\",\"windows\":\"" << os.dwMajorVersion << '.' << os.dwMinorVersion << '.' << os.dwBuildNumber
        << "\",\"architecture\":\"x64\",\"msvcVersion\":" << _MSC_FULL_VER << ",\"sqlite\":\"" << reference.scalar("SELECT sqlite_version()")
        << "\",\"filesystem\":\"" << fs::path(filesystem).u8string() << "\",\"logicalCpus\":" << GetActiveProcessorCount(ALL_PROCESSOR_GROUPS)
        << ",\"physicalMemoryBytes\":" << memory.ullTotalPhys;
#else
    struct utsname os{};
    if (uname(&os) == -1) systemFailure("querying benchmark operating system");
    const std::string_view machine(os.machine);
    const auto architecture = machine == "x86_64" ? "x64" : machine == "aarch64" ? "arm64" : machine;
#ifdef __APPLE__
    constexpr auto platform = "darwin";
    uint64_t memory = 0;
    size_t memorySize = sizeof(memory);
    if (sysctlbyname("hw.memsize", &memory, &memorySize, nullptr, 0) == -1) memory = 0;
#else
    constexpr auto platform = "linux";
    const auto pages = sysconf(_SC_PHYS_PAGES), pageSize = sysconf(_SC_PAGESIZE);
    const auto memory = pages > 0 && pageSize > 0 ? static_cast<uint64_t>(pages) * static_cast<uint64_t>(pageSize) : 0;
#endif
    const Db reference(root / "environment.db", SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE);
    std::cout << std::boolalpha << std::fixed << std::setprecision(3)
        << "{\"type\":\"environment\",\"platform\":\"" << platform << "\",\"os\":" << std::quoted(os.sysname)
        << ",\"kernelRelease\":" << std::quoted(os.release) << ",\"architecture\":" << std::quoted(architecture)
        << ",\"compiler\":" << std::quoted(__VERSION__) << ",\"sqlite\":" << std::quoted(reference.scalar("SELECT sqlite_version()"))
        << ",\"filesystem\":" << std::quoted(filesystemType(root)) << ",\"logicalCpus\":" << std::thread::hardware_concurrency()
        << ",\"physicalMemoryBytes\":";
    if (memory) std::cout << memory; else std::cout << "null";
#endif
    std::cout << ",\"regularFiles\":" << options.count
        << ",\"actualFiles\":" << expected.size() << ",\"logicalKeys\":" << expected.size() << ",\"largeBytes\":" << options.largeBytes
        << ",\"fixtureBytes\":" << bytes << ",\"sizePattern\":" << (options.tiny ? "[128]" : "[128,512,4096,16384,50176]")
        << ",\"firstKeyExpectedSha256\":\"" << hexDigest(expected.begin()->second.hash) << "\",\"rounds\":" << options.rounds
        << ",\"rotateOrder\":" << options.rotate << ",\"parallelPersistFirst\":" << options.persistFirst << ",\"order\":[";
    for (size_t i = 0; i < options.order.size(); ++i) std::cout << (i ? "," : "") << options.order[i];
    std::cout << "],\"sourceCache\":\"OS cache unmanaged; fixture just written; repeated samples reuse the same tree\","
        << "\"journalMode\":\"WAL\",\"synchronous\":\"FULL\",\"pageSizeBytes\":" << sqlitePageSize
        << ",\"autoCheckpointPages\":" << options.walPages << ",\"cacheKiB\":" << options.cacheKiB << ",\"drain\":" << options.drain
        << ",\"commitTiming\":\"COMMIT including any SQLite automatic checkpoint\""
        << ",\"transactionTiming\":\"BEGIN IMMEDIATE entry through COMMIT return\""
        << ",\"batchRows\":" << options.batchRows << ",\"batchBytes\":" << options.batchBytes
        << ",\"inFlightPayloadBytes\":" << inFlightLimit << ",\"inFlightRows\":" << inFlightRows
        << ",\"blobChunkBytes\":" << chunkSize << ",\"enumerationBatchEntries\":" << enumerationBatch
        << ",\"queuedEnumerationBatches\":" << enumerationQueue
        << ",\"notCovered\":[\"cold cache control\",\"Git HEAD/index or Conductor integration\",\"WinFsp/installed product\","
        << "\"concurrent edits, ancestor rebinding or USN replay\",\"CAS/deduplication\",\"crash recovery or physical write amplification\"]}"
        << std::endl;
}
} // namespace

int main(int argc, char** argv) {
    static_assert(sizeof(void*) == 8, "build a 64-bit benchmark");
    if (argc == 2 && std::string_view(argv[1]) == "--help") { std::cout << usage << '\n'; return 0; }
    try {
        const auto options = parse(argc, argv);
        TempDir temp;
        const auto expected = fixture(temp.path, options);
        uint64_t bytes = 0;
        for (const auto& item : expected) bytes += item.second.size;
        environment(temp.path, options, bytes, expected);
        std::map<unsigned, std::vector<Sample>> samples;
        for (size_t round = 0; round < options.rounds; ++round) {
            for (size_t slot = 0; slot < options.order.size(); ++slot) {
                const auto workers = options.order[(slot + (options.rotate ? round : 0)) % options.order.size()];
                samples[workers].push_back(sample(temp.path, expected, bytes, workers, round + 1, slot + 1, options));
            }
        }
        temp.finish();
        for (const auto& [workers, group] : samples) {
            std::vector<double> scan, persisted, total;
            for (const auto& row : group) {
                scan.push_back(row.scan);
                persisted.push_back(row.persisted);
                if (!workers) total.push_back(row.scan + row.persisted);
            }
            std::cout << "{\"type\":\"summary\",\"readers\":" << workers << ",\"n\":" << group.size() << ",\"" << phase(workers) << "\":";
            distribution(std::move(scan));
            std::cout << ",\"persistedMs\":";
            distribution(std::move(persisted));
            if (!workers) { std::cout << ",\"baselineTwoPassMs\":"; distribution(std::move(total)); }
            std::cout << "}\n";
        }
    } catch (const std::exception& error) {
        std::cerr << "native scan benchmark failed: " << error.what() << '\n';
        return 1;
    }
}
