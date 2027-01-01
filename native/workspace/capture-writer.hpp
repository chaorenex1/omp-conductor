#pragma once

#include "capture-writer-files.hpp"
#include "core-delta-schema.hpp"

#include <chrono>
#include <functional>
#include <thread>
#include <unordered_map>

namespace workspace::capture {

struct CaptureWriterStats {
    uint64_t busyRetries = 0, blockedFrames = 0, walPeakBytes = 0, batches = 0;
    uint64_t objectsReused = 0, bytesReused = 0, objectsWritten = 0, bytesWritten = 0, bytesVerifiedInCas = 0;
    double checkpointMs = 0, drainMs = 0, writeMs = 0;
};

// This connection belongs to one writer thread. After persist() SQLite no
// longer borrows any payload; the caller clears the batch before releasing permits.
class CaptureWriter {
    using Clock = std::chrono::steady_clock;
    using Db = std::unique_ptr<detail::sqlite3, void(*)(detail::sqlite3*)>;
    using Statement = std::unique_ptr<detail::sqlite3_stmt, void(*)(detail::sqlite3_stmt*)>;
    using Blob = std::unique_ptr<detail::sqlite3_blob, void(*)(detail::sqlite3_blob*)>;
    using Progress = std::function<void()>;
    static constexpr uint64_t maxSafeInteger = 9'007'199'254'740'991;
    static constexpr auto filename = "objects.db";
    static constexpr auto walName = "objects.db-wal";
    static constexpr auto registered = "SELECT 1 FROM content_objects WHERE digest=?1 "
        "UNION ALL SELECT 1 FROM content_deltas WHERE digest=?1 LIMIT 1";
    static constexpr size_t rowLimit = 4096, rowWeight = 128;
    static constexpr size_t normalBytes = 4 * 1024 * 1024, contendedBytes = 1024 * 1024;
    static constexpr int checkpointPages = 8192;

    const CaptureStore& store_;
    const std::atomic_bool& cancelled_;
    const detail::StoreDirectory& directory_;
#ifdef _WIN32
    detail::DiskFile catalogFile_;
#else
    std::optional<detail::DiskIdentity> identity_;
#endif
    CaptureWriterStats stats_;
    Db db_{nullptr, [](auto* db) { detail::sqlite().close(db); }};
    Clock::time_point contendedUntil_{};
    bool shrinkNext_ = false;
    bool privateUnchecked_;
    int checkpointError_ = 0;

    struct Pending {
        CapturePayload* payload;
        std::optional<writer_detail::LooseProof> loose;
    };

    static double ms(Clock::time_point since) {
        return std::chrono::duration<double, std::milli>(Clock::now() - since).count();
    }
    bool stopped() const { return cancelled_.load(std::memory_order_relaxed); }
    void checkCancelled() const {
        if (stopped()) detail::fail(Code::io, "native capture was interrupted");
    }
    static bool busy(int result) {
        using namespace detail;
        return (result & 255) == SQLITE_BUSY || (result & 255) == SQLITE_LOCKED;
    }
    [[noreturn]] void failure(int result, const char* phase) const {
        using namespace detail;
        if ((result & 255) == SQLITE_INTERRUPT) checkCancelled();
        const auto code = result & 255;
        fail(code == SQLITE_CORRUPT || code == SQLITE_NOTADB || code == SQLITE_ERROR ? Code::corrupt : Code::io,
            std::string("native capture catalog ") + phase + " (SQLite " + std::to_string(result) + "): " +
            (db_ ? sqlite().errmsg(db_.get()) : "could not open database"));
    }
    void check(int result, const char* phase) const {
        using namespace detail;
        if (result != SQLITE_OK) failure(result, phase);
    }
    template<class F>
    int retryBusy(F attempt, bool sqliteContention = true) {
        using namespace std::chrono;
        const auto deadline = Clock::now() + seconds(5);
        auto backoff = milliseconds(1);
        for (;;) {
            checkCancelled();
            const auto rc = attempt();
            if (!busy(rc)) return rc;
            const auto now = Clock::now();
            if (now >= deadline) return rc;
            if (sqliteContention) {
                ++stats_.busyRetries;
                shrinkNext_ = true;
                contendedUntil_ = now + milliseconds(250);
            }
            std::this_thread::sleep_for(backoff);
            backoff = std::min(backoff * 2, milliseconds(16));
        }
    }
    int exec(const char* statement) const {
        return detail::sqlite().exec(db_.get(), statement, nullptr, nullptr, nullptr);
    }
    void command(const char* statement) { check(retryBusy([&] { return exec(statement); }), statement); }
    Statement prepare(const char* sql, const char* phase) const {
        using namespace detail;
        detail::sqlite3_stmt* raw = nullptr;
        const auto rc = sqlite().prepare_v2(db_.get(), sql, -1, &raw, nullptr);
        Statement statement(raw, [](auto* value) { detail::sqlite().finalize(value); });
        check(rc, phase);
        return statement;
    }
    void requireMode(const char* query, const char* expected) {
        using namespace detail;
        const auto rc = retryBusy([&] {
            detail::sqlite3_stmt* raw = nullptr;
            const auto prepared = sqlite().prepare_v2(db_.get(), query, -1, &raw, nullptr);
            Statement statement(raw, [](auto* value) { detail::sqlite().finalize(value); });
            if (prepared != SQLITE_OK) return prepared;
            const auto step = sqlite().step(statement.get());
            if (step != SQLITE_ROW) return step;
            const auto mode = sqlite().column_text(statement.get(), 0);
            if (!mode || std::strcmp(reinterpret_cast<const char*>(mode), expected) != 0)
                fail(Code::corrupt, std::string("native capture catalog requires journal mode ") + expected);
            return sqlite().step(statement.get());
        });
        if (rc != SQLITE_DONE) failure(rc, query);
    }
    void checkSidecars(bool requireAbsent = false) const {
        using namespace detail;
        for (const auto* sidecar : {walName, "objects.db-shm", "objects.db-journal"}) {
#ifdef _WIN32
            const auto found = openCatalogFile(directory_, sidecar, true);
#else
            const auto found = catalogStat(directory_, sidecar, true);
#endif
            if (requireAbsent && found) fail(Code::corrupt, "unexpected sidecar in private native capture catalog");
        }
    }
    void verifyLocation(bool fresh = false) const {
        using namespace detail;
        store_.verify();
#ifdef _WIN32
        const auto current = catalogFile_.identity();
        if (!singleLink(current))
#else
        const auto current = *catalogStat(directory_, filename);
        if (!sameFile(*identity_, current))
#endif
            fail(Code::corrupt, "native capture catalog was replaced");
        if (fresh && dataSize(current) != 0) fail(Code::corrupt, "reserved native capture catalog is not empty");
        checkSidecars(fresh);
    }
    void sampleWal() {
        using namespace detail;
        uint64_t length = 0;
#ifdef _WIN32
        WIN32_FILE_ATTRIBUTE_DATA data;
        if (GetFileAttributesExW((directory_.path / walName).c_str(), GetFileExInfoStandard, &data)) {
            length = (uint64_t(data.nFileSizeHigh) << 32) | data.nFileSizeLow;
        } else if (GetLastError() != ERROR_FILE_NOT_FOUND) systemFailure("measuring native capture WAL");
#else
        if (const auto wal = catalogStat(directory_, walName, true)) length = dataSize(*wal);
#endif
        stats_.walPeakBytes = std::max(stats_.walPeakBytes, length);
    }
    int checkpoint(int mode, double& elapsed) noexcept {
        using namespace detail;
        const auto start = Clock::now();
        int log = -1, checkpointed = -1;
        const auto rc = captureSqlite().wal_checkpoint_v2(db_.get(), "main", mode, &log, &checkpointed);
        elapsed += ms(start);
        if (checkpointed >= 0 && log > checkpointed)
            stats_.blockedFrames = std::max(stats_.blockedFrames, static_cast<uint64_t>(log - checkpointed));
        return rc;
    }
    static int onWal(void* context, detail::sqlite3*, const char*, int frames) noexcept {
        using namespace detail;
        auto& writer = *static_cast<CaptureWriter*>(context);
        if (frames >= checkpointPages && !writer.stopped()) {
            // Like SQLite's automatic checkpoint, this is PASSIVE, but measured
            // separately. A busy reader is not a failure of the durable commit.
            const auto rc = writer.checkpoint(SQLITE_CHECKPOINT_PASSIVE, writer.stats_.checkpointMs);
            if (rc != SQLITE_OK && !busy(rc)) writer.checkpointError_ = rc;
        }
        return SQLITE_OK;
    }
    void emptyPrivateCatalog() {
        using namespace detail;
        if (!privateUnchecked_) return;
        const auto stmt = prepare("SELECT 1 FROM content_objects UNION ALL SELECT 1 FROM content_deltas LIMIT 1",
            "checking fresh catalog is empty");
        const auto step = sqlite().step(stmt.get());
        if (step == SQLITE_ROW) fail(Code::corrupt, "native capture private catalog is not empty");
        if (step != SQLITE_DONE) failure(step, "checking fresh catalog is empty");
        privateUnchecked_ = false;
    }
    class Transaction {
        CaptureWriter& writer_;
        bool active_ = true;
    public:
        explicit Transaction(CaptureWriter& writer, bool write = true) : writer_(writer) {
            writer_.command(write ? "BEGIN IMMEDIATE" : "BEGIN");
        }
        ~Transaction() { if (active_) writer_.exec("ROLLBACK"); }
        void commit() {
            writer_.command("COMMIT");
            active_ = false;
        }
    };
    int stepRegistered(detail::sqlite3_stmt* statement) const {
        using namespace detail;
        const auto rc = sqlite().step(statement);
        sqlite().reset(statement);
        if (rc != SQLITE_ROW && rc != SQLITE_DONE && !busy(rc)) failure(rc, "rechecking loose winner");
        return rc;
    }
    std::optional<writer_detail::LooseProof> openWinner(const CapturePayload& input, detail::sqlite3_stmt* recheck = nullptr) {
        const auto& objects = store_.objects_.directory;
#ifdef _WIN32
        using namespace detail;
        std::optional<writer_detail::LooseProof> proof;
        const auto result = retryBusy([&] {
            // A committed full or D1 object is authoritative over an unregistered file.
            if (recheck) {
                const auto step = stepRegistered(recheck);
                if (step == SQLITE_ROW) return SQLITE_DONE;
                if (busy(step)) return step;
            }
            proof = writer_detail::tryOpenLooseProof(objects, input.digest, input.size, recheck != nullptr);
            return proof ? SQLITE_OK : SQLITE_BUSY;
        }, false);
        if (busy(result)) fail(Code::io, "native capture loose winner remained busy: " + input.digest);
        return proof;
#else
        return writer_detail::tryOpenLooseProof(objects, input.digest, input.size, recheck != nullptr);
#endif
    }

    void verifyLoose(const std::string& digest, uint64_t size, writer_detail::LooseProof& proof, const Progress& progress) {
        using namespace detail;
        Sha256 hash;
        std::array<unsigned char, ioChunk> scratch;
        for (uint64_t offset = 0; offset < size;) {
            checkCancelled();
            const auto count = static_cast<size_t>(std::min<uint64_t>(scratch.size(), size - offset));
            proof.file.readAt(offset, scratch.data(), count);
            hash.add(scratch.data(), count);
            stats_.bytesVerifiedInCas += count;
            offset += count;
            if (progress) progress();
        }
        if (!digestMatches(hash.finishBytes(), digest)) fail(Code::corrupt, "native capture loose winner has incorrect digest: " + digest);
        proof.verify(store_.objects_.directory, digest);
    }
    bool verifyCatalogWinner(detail::sqlite3_stmt* lookup, const CapturePayload& input, const Progress& progress) {
        using namespace detail;
        check(sqlite().bind_text(lookup, 1, input.digest.data(), static_cast<int>(input.digest.size()), nullptr), "binding conflict lookup");
        const auto rc = sqlite().step(lookup);
        if (rc != SQLITE_ROW) {
            if (rc != SQLITE_DONE) failure(rc, "reading catalog conflict winner");
            fail(Code::corrupt, "native capture catalog conflict winner disappeared: " + input.digest);
        }
        const auto id = sqlite().column_int64(lookup, 0);
        const auto size = sqlite().column_int64(lookup, 1);
        const auto kind = sqlite().column_int64(lookup, 2);
        if (id <= 0 || static_cast<uint64_t>(id) > maxSafeInteger || size < 0 || static_cast<uint64_t>(size) != input.size ||
            (kind != 0 && kind != 1) ||
            kind != sqlite().column_int64(lookup, 3) || (kind == 1 && (store_.legacyLoose || input.size > blobLimit)) ||
            sqlite().column_type(lookup, 0) != SQLITE_INTEGER || sqlite().column_type(lookup, 1) != SQLITE_INTEGER ||
            sqlite().column_type(lookup, 2) != SQLITE_INTEGER)
            fail(Code::corrupt, "native capture catalog winner has unexpected type or size: " + input.digest);
        const auto end = sqlite().step(lookup);
        if (end != SQLITE_DONE) {
            if (end != SQLITE_ROW) failure(end, "finishing catalog conflict lookup");
            fail(Code::corrupt, "native capture catalog conflict has multiple winners: " + input.digest);
        }
        check(sqlite().reset(lookup), "resetting catalog conflict lookup");
        check(captureSqlite().clear_bindings(lookup), "unbinding catalog conflict lookup");
        if (!kind) return false;
        detail::sqlite3_blob* raw = nullptr;
        const auto result = sqlite().blob_open(db_.get(), "main", "content_objects", "body", id, 0, &raw);
        Blob blob(raw, [](auto* value) { detail::sqlite().blob_close(value); });
        check(result, "opening catalog conflict BLOB");
        if (static_cast<uint64_t>(sqlite().blob_bytes(blob.get())) != input.size)
            fail(Code::corrupt, "native capture catalog BLOB winner has unexpected size: " + input.digest);
        Sha256 hash;
        std::array<unsigned char, ioChunk> scratch;
        for (size_t offset = 0; offset < input.size;) {
            checkCancelled();
            const auto count = std::min(scratch.size(), static_cast<size_t>(input.size) - offset);
            check(sqlite().blob_read(blob.get(), scratch.data(), static_cast<int>(count), static_cast<int>(offset)),
                "reading catalog conflict BLOB");
            hash.add(scratch.data(), count);
            stats_.bytesVerifiedInCas += count;
            offset += count;
            if (progress) progress();
        }
        if (!digestMatches(hash.finishBytes(), input.digest))
            fail(Code::corrupt, "native capture catalog BLOB winner has incorrect digest: " + input.digest);
        return true;
    }
    std::string deltaWinner(detail::sqlite3_stmt* statement, const CapturePayload& input) {
        using namespace detail;
        check(sqlite().bind_text(statement, 1, input.digest.data(), static_cast<int>(input.digest.size()), nullptr),
            "binding delta winner lookup");
        std::string seal;
        const auto rc = sqlite().step(statement);
        if (rc == SQLITE_ROW) {
            if (store_.private_ || store_.legacyLoose || sqlite().column_type(statement, 0) != SQLITE_INTEGER ||
                sqlite().column_int64(statement, 0) != static_cast<sqlite3_int64>(input.size) || input.size <= blobLimit ||
                sqlite().column_type(statement, 1) != SQLITE_INTEGER || sqlite().column_int64(statement, 1) != 1 ||
                sqlite().column_type(statement, 2) != SQLITE_TEXT || sqlite().column_int64(statement, 3) != 0)
                fail(Code::corrupt, "native capture catalog has an invalid delta winner: " + input.digest);
            const auto* text = reinterpret_cast<const char*>(sqlite().column_text(statement, 2));
            if (!text || sqlite().column_bytes(statement, 2) != 64 || !isHash(std::string_view(text, 64)))
                fail(Code::corrupt, "native capture catalog has an invalid delta winner seal: " + input.digest);
            seal.assign(text, 64);
            const auto end = sqlite().step(statement);
            if (end != SQLITE_DONE) failure(end, "finishing delta winner lookup");
        } else if (rc != SQLITE_DONE) failure(rc, "reading delta winner");
        check(sqlite().reset(statement), "resetting delta winner lookup");
        return seal;
    }
    bool insert(detail::sqlite3_stmt* statement, const CapturePayload& input) {
        using namespace detail;
        const auto size = static_cast<sqlite3_int64>(input.size);
        const bool loose = bool(input.temp);
        check(sqlite().bind_text(statement, 1, input.digest.data(), static_cast<int>(input.digest.size()), nullptr), "binding capture digest");
        check(sqlite().bind_int64(statement, 2, size), "binding capture length");
        check(sqlite().bind_int64(statement, 3, loose ? 0 : 1), "binding capture kind");
        static constexpr unsigned char empty = 0;
        check(loose ? captureSqlite().bind_null(statement, 4) : sqlite().bind_blob(statement, 4,
            size ? input.bytes.get() : &empty, static_cast<int>(size), nullptr), "binding capture content");
        const auto rc = sqlite().step(statement);
        if (rc != SQLITE_DONE) failure(rc, "inserting capture object");
        const bool won = sqlite().changes(db_.get()) == 1;
        if (won) {
            const auto id = captureSqlite().last_insert_rowid(db_.get());
            if (id <= 0 || static_cast<uint64_t>(id) > maxSafeInteger)
                fail(Code::corrupt, "native capture allocated an unsafe object row ID");
        }
        check(sqlite().reset(statement), "resetting capture insert");
        check(captureSqlite().clear_bindings(statement), "unbinding capture bytes");
        return won;
    }
    void persistGroup(Pending* first, Pending* last, const Progress& progress) {
        using namespace detail;
        const auto started = Clock::now();
        const auto& objects = store_.objects_.directory;
        for (auto* item = first; item != last; ++item) if (item->payload->temp) {
            checkCancelled();
            item->payload->temp->flush(item->payload->size);
            if (progress) progress();
        }
        std::vector<Pending*> conflicts;
        for (;;) {
            Pending* orphan = nullptr;
            uint64_t objectsWritten = 0, bytesWritten = 0, objectsReused = 0, bytesReused = 0;
            conflicts.clear();
            verifyLocation();
            {
                Transaction transaction(*this);
                emptyPrivateCatalog();
                {
                    // Arbitrate under the same write lock that covers loose installation.
                    const auto statement = prepare("INSERT INTO content_objects(digest,size,full_kind,body) "
                        "SELECT ?1,?2,?3,?4 WHERE NOT EXISTS(SELECT 1 FROM content_deltas WHERE digest=?1) "
                        "ON CONFLICT(digest) DO NOTHING", "preparing capture insert");
                    Statement delta(nullptr, [](auto* value) { detail::sqlite().finalize(value); });
                    for (auto* item = first; item != last; ++item) {
                        checkCancelled();
                        auto& input = *item->payload;
                        if (!insert(statement.get(), input)) {
                            if (!delta) delta = prepare("SELECT size,version,CASE WHEN length(CAST(seal AS BLOB))=64 THEN seal END,"
                                "EXISTS(SELECT 1 FROM content_objects WHERE digest=?1) FROM content_deltas WHERE digest=?1",
                                "preparing delta winner lookup");
                            input.deltaSeal = deltaWinner(delta.get(), input);
                            if (input.deltaSeal.empty()) conflicts.push_back(item);
                            else {
                                ++objectsReused;
                                bytesReused += input.size;
                            }
                            if (progress) progress();
                            continue;
                        }
                        input.deltaSeal.clear();
                        if (input.temp) {
                            // A previously committed row with a missing loose file
                            // never takes this branch; verify that winner as-is.
                            if (!item->loose) item->loose = input.temp->install(input.digest, input.size);
                            if (!item->loose) { orphan = item; break; }
                            item->loose->verify(objects, input.digest);
                        }
                        if (input.temp && !input.temp->installed_) {
                            ++objectsReused;
                            bytesReused += input.size;
                        } else {
                            ++objectsWritten;
                            bytesWritten += input.size;
                        }
                        if (progress) progress();
                    }
                }
                if (!orphan) {
                    verifyLocation();
                    transaction.commit();
                    ++stats_.batches;
                    stats_.objectsWritten += objectsWritten;
                    stats_.bytesWritten += bytesWritten;
                    stats_.objectsReused += objectsReused;
                    stats_.bytesReused += bytesReused;
                    if (progress) progress();
                }
            }
            if (!orphan) break;
            // An installed digest with no row can be the residue of a prior crash.
            // End the write lock before hashing an arbitrarily large winning file.
            const auto& input = *orphan->payload;
            const auto lookup = prepare(registered, "preparing loose winner recheck");
            check(sqlite().bind_text(lookup.get(), 1, input.digest.data(), static_cast<int>(input.digest.size()), nullptr),
                "binding loose winner recheck");
            const auto appeared = [&] {
                const auto step = retryBusy([&] { return stepRegistered(lookup.get()); });
                if (step != SQLITE_ROW && step != SQLITE_DONE) failure(step, "rechecking loose winner");
                return step == SQLITE_ROW;
            };
            if (appeared()) continue;
            try {
                auto proof = openWinner(input, lookup.get());
                if (!proof) continue;
                verifyLoose(input.digest, input.size, *proof, progress);
                proof->file.sync();
                writer_detail::durableLooseDirectory(objects, proof->file);
                orphan->loose = std::move(proof);
            } catch (const workspace::Error&) {
                // Another writer may have won while we inspected crash residue.
                if (stopped() || !appeared()) throw;
            }
        }
        sampleWal();
        if (checkpointError_) failure(checkpointError_, "running automatic passive checkpoint");
        if (!conflicts.empty()) {
            // The row and any SQLite BLOB share one read snapshot. Drop it before
            // reading loose winners so their size cannot pin the active WAL.
            auto* looseEnd = conflicts.data();
            {
                Transaction transaction(*this, false);
                {
                    const auto lookup = prepare("SELECT id,size,full_kind,CASE WHEN body IS NULL THEN 0 WHEN typeof(body)='blob' THEN 1 ELSE -1 END "
                        "FROM content_objects WHERE digest=?1", "preparing catalog conflict lookup");
                    for (auto* item : conflicts) {
                        checkCancelled();
                        if (!verifyCatalogWinner(lookup.get(), *item->payload, progress)) {
                            *looseEnd++ = item;
                        } else {
                            ++stats_.objectsReused;
                            stats_.bytesReused += item->payload->size;
                        }
                    }
                }
                transaction.commit();
            }
            for (auto* it = conflicts.data(); it != looseEnd; ++it) {
                checkCancelled();
                auto& item = **it;
                const auto& input = *item.payload;
                if (item.loose) {
                    item.loose->verify(objects, input.digest);
                } else {
                    auto proof = openWinner(input);
                    verifyLoose(input.digest, input.size, *proof, progress);
                }
                ++stats_.objectsReused;
                stats_.bytesReused += input.size;
            }
        }
        verifyLocation();
        stats_.writeMs += ms(started);
    }
public:
    CaptureWriter(const CaptureStore& store, const std::atomic_bool& cancelled, const std::string& databaseIdentity = {})
        : store_(store), cancelled_(cancelled), directory_(store.catalog().directory), privateUnchecked_(bool(store.private_)) {
        using namespace detail;
        checkCancelled();
        store_.verify();
        if (!store_.private_ && !databaseIdentity.empty()) fail(Code::invalidPath, "private native capture identity supplied for active catalog");
#ifdef _WIN32
        catalogFile_ = openCatalogFile(directory_, filename);
#else
        identity_ = catalogStat(directory_, filename);
#endif
        const bool fresh = bool(store_.private_);
        if (fresh && !writer_detail::matchesCatalogIdentity(
#ifdef _WIN32
            catalogFile_.identity(),
#else
            *identity_,
#endif
            databaseIdentity))
            fail(Code::corrupt, "native capture private catalog does not match its reservation");
        verifyLocation(fresh);
        int flags = SQLITE_OPEN_READWRITE;
#ifdef SQLITE_OPEN_NOFOLLOW
        flags |= SQLITE_OPEN_NOFOLLOW;
#endif
        detail::sqlite3* raw = nullptr;
        const auto path = (store_.catalog().path / filename).u8string();
        const auto result = sqlite().open_v2(path.c_str(), &raw, flags, nullptr);
        db_.reset(raw);
        check(result, "opening objects.db");
        verifyLocation(fresh);
        check(sqlite().busy_timeout(db_.get(), 0), "disabling blocking SQLite busy timeout");
        captureSqlite().progress_handler(db_.get(), 1000, [](void* context) -> int {
            return static_cast<CaptureWriter*>(context)->stopped() ? 1 : 0;
        }, this);
        command("PRAGMA cache_size=-2048");
#ifdef __APPLE__
        command("PRAGMA fullfsync=ON");
        command("PRAGMA checkpoint_fullfsync=ON");
#endif
        if (store_.private_) {
            requireMode("PRAGMA journal_mode=DELETE", "delete");
            command("PRAGMA synchronous=EXTRA");
            Transaction transaction(*this);
            createContentCatalogSchema([&](const char* sql) { command(sql); });
            command("PRAGMA application_id=0x4f4d5044");
            transaction.commit();
        } else {
            requireMode("PRAGMA journal_mode", "wal");
            command("PRAGMA synchronous=FULL");
            check(captureSqlite().db_config(db_.get(), SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, 1, static_cast<int*>(nullptr)),
                "preventing implicit active WAL truncation");
            captureSqlite().wal_hook(db_.get(), onWal, this);
        }
        assertContentCatalogSchema(db_.get(), store_.private_ ? managedContentCatalogId : activeContentCatalogApplicationId(directory_));
        sampleWal();
    }

    void persist(std::vector<CapturePayload>& batch, const std::function<void()>& progress = {}) {
        using namespace detail;
        checkCancelled();
        if (batch.empty()) return;
        if (!db_) fail(Code::io, "native capture writer is closed");
        std::vector<Pending> items;
        items.reserve(batch.size());
        uint64_t duplicates = 0, duplicateBytes = 0;
        std::unordered_map<std::string_view, CapturePayload*> seen;
        seen.reserve(batch.size());
        for (auto& input : batch) {
            const bool loose = store_.legacyLoose || input.size > blobLimit;
            if (!isHash(input.digest) || input.size > maxSafeInteger || bool(input.temp) != loose ||
                (loose && (input.bytes || &input.temp->store_ != &store_)) || (!loose && input.size && !input.bytes))
                fail(Code::corrupt, "invalid native capture payload: " + input.digest);
            const auto [same, inserted] = seen.emplace(input.digest, &input);
            if (inserted) items.push_back(Pending{&input, std::nullopt});
            else {
                if (same->second->size != input.size)
                    fail(Code::corrupt, "native capture batch contains conflicting object sizes: " + input.digest);
                ++duplicates;
                duplicateBytes += input.size;
            }
        }
        auto* first = items.data();
        const auto* end = first + items.size();
        while (first != end) {
            checkCancelled();
            const auto budget = std::exchange(shrinkNext_, false) || Clock::now() < contendedUntil_ ? contendedBytes : normalBytes;
            auto* last = first;
            size_t bytes = 0;
            for (; last != end && static_cast<size_t>(last - first) < rowLimit; ++last) {
                const auto& input = *last->payload;
                const auto weight = rowWeight + (input.temp ? 0 : static_cast<size_t>(input.size));
                if (weight > budget - bytes) break;
                bytes += weight;
            }
            persistGroup(first, last, progress);
            for (; first != last; ++first) first->loose.reset();
            if (first != end) std::this_thread::yield();
        }
        checkCancelled();
        if (duplicates) for (auto& input : batch) if (input.size > blobLimit) {
            const auto* winner = seen.find(input.digest)->second;
            if (winner != &input) input.deltaSeal = winner->deltaSeal;
        }
        stats_.objectsReused += duplicates;
        stats_.bytesReused += duplicateBytes;
    }

    void close() {
        using namespace detail;
        if (!db_) return;
        verifyLocation();
        checkCancelled();
        if (store_.private_) {
            if (privateUnchecked_) {
                Transaction transaction(*this);
                emptyPrivateCatalog();
                transaction.commit();
            }
            requireMode("PRAGMA journal_mode=WAL", "wal");
            command("PRAGMA synchronous=FULL");
            check(checkpoint(SQLITE_CHECKPOINT_TRUNCATE, stats_.drainMs), "draining private catalog WAL");
        } else {
            const auto rc = checkpoint(SQLITE_CHECKPOINT_PASSIVE, stats_.drainMs);
            if (!busy(rc)) check(rc, "draining active catalog WAL");
        }
        sampleWal();
        verifyLocation();
        check(sqlite().close(db_.get()), "closing catalog");
        db_.release();
        if (store_.private_) {
            checkSidecars(true);
#ifdef _WIN32
            const DiskFile file(CreateFileW((directory_.path / filename).c_str(), GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
            if (!file) systemFailure("opening sealed private native capture catalog");
            if (!writer_detail::sameObjectFile(catalogFile_.identity(), file.identity()))
                fail(Code::corrupt, "private native capture catalog changed after close");
            file.sync(); // TS publishes the closed database with a write-through rename.
#else
            const auto file = writer_detail::openForFlush(directory_, filename);
            if (!sameFile(*identity_, file.identity())) fail(Code::corrupt, "private native capture catalog changed after close");
            file.sync();
            writer_detail::durableLooseDirectory(directory_, file);
#endif
        }
        checkCancelled();
    }
    const CaptureWriterStats& stats() const noexcept { return stats_; }
};

} // namespace workspace::capture
