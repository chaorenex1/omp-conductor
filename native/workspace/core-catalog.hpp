#pragma once

#include "core-sqlite.hpp"
#include "retained-source.hpp"

namespace workspace::detail {

#ifdef _WIN32
inline DiskFile openCatalogFile(const StoreDirectory& directory, const char* name, bool optional = false) {
    const auto file = CreateFileW((directory.path / name).c_str(), FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (file == INVALID_HANDLE_VALUE) {
        const auto error = GetLastError();
        if (error == ERROR_FILE_NOT_FOUND && optional) return DiskFile();
        if (error == ERROR_FILE_NOT_FOUND) fail(Code::corrupt, "missing workspace data: " + std::string(name));
        systemFailure("opening workspace catalog data", error);
    }
    DiskFile result(file);
    if (!singleLink(result.identity()))
        fail(Code::corrupt, "workspace catalog data has multiple links: " + std::string(name));
    return result;
}
#else
// Do not open a separate descriptor: closing it can release SQLite's POSIX
// process-wide record locks while another connection is still using the file.
inline std::optional<DiskIdentity> catalogStat(const StoreDirectory& directory, const char* name, bool optional = false) {
    DiskIdentity info;
    if (interrupted([&] { return fstatat(directory.get(), name, &info, AT_SYMLINK_NOFOLLOW); }) == -1) {
        if (errno == ENOENT && optional) return std::nullopt;
        if (errno == ENOENT) fail(Code::corrupt, "missing workspace data: " + std::string(name));
        systemFailure("inspecting workspace catalog data");
    }
    if (!S_ISREG(info.st_mode) || !singleLink(info))
        fail(Code::corrupt, "workspace catalog data is not an ordinary single-link file: " + std::string(name));
    return info;
}
#endif

// The owning Objects instance serializes access. A lookup cursor is held only
// for the access consuming its row, never in the object cache.
class ContentCatalog {
    static constexpr auto filename = "objects.db";
    static constexpr auto schema = "CREATE TABLE IF NOT EXISTS content_objects("
        "id INTEGER PRIMARY KEY, digest TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, kind INTEGER NOT NULL, body BLOB, "
        "CHECK(size>=0 AND ((kind=0 AND body IS NULL) OR (kind=1 AND typeof(body)='blob' AND length(body)=size))))";

    static void closeDb(sqlite3* db) { sqlite().close(db); }
    static void closeStatement(sqlite3_stmt* stmt) { sqlite().finalize(stmt); }
    static void closeBlob(sqlite3_blob* blob) { sqlite().blob_close(blob); }
    using Statement = std::unique_ptr<sqlite3_stmt, decltype(&closeStatement)>;
    using Blob = std::unique_ptr<sqlite3_blob, decltype(&closeBlob)>;
    const StoreDirectory directory_;
#ifdef _WIN32
    DiskFile catalogFile_;
#else
    std::optional<DiskIdentity> identity_;
#endif
    std::unique_ptr<sqlite3, decltype(&closeDb)> db_{nullptr, closeDb};
    Statement version_{nullptr, closeStatement};
    mutable size_t peakBytes_ = 0;
    mutable bool hasRetainedSchema_ = false, transactionFailed_ = false;

    size_t sample() const {
        size_t total = 0;
        for (const int metric : {SQLITE_DBSTATUS_CACHE_USED, SQLITE_DBSTATUS_SCHEMA_USED, SQLITE_DBSTATUS_STMT_USED}) {
            int current = 0, unused = 0;
            check(sqlite().db_status(db_.get(), metric, &current, &unused, 0), "measuring SQLite memory");
            total += static_cast<size_t>(current);
        }
        peakBytes_ = std::max(peakBytes_, total);
        return total;
    }

    [[noreturn]] void failure(int result, const char* phase, const char* digest = "") const {
        const auto code = result & 255;
        fail(code == SQLITE_CORRUPT || code == SQLITE_NOTADB || code == SQLITE_ERROR ? Code::corrupt : Code::io,
            std::string("workspace content catalog ") + phase + digest + " (SQLite " + std::to_string(result) + "): " +
            (db_ ? sqlite().errmsg(db_.get()) : "could not open database"));
    }
    void check(int result, const char* phase, const char* digest = "") const {
        if (result != SQLITE_OK) failure(result, phase, digest);
    }
    Statement prepare(const char* sql, const char* phase, const char* digest = "") const {
        if (transactionFailed_) fail(Code::io, "workspace content catalog transaction could not roll back");
        sqlite3_stmt* raw = nullptr;
        const auto result = sqlite().prepare_v2(db_.get(), sql, -1, &raw, nullptr);
        Statement statement(raw, closeStatement);
        check(result, phase, digest);
        return statement;
    }
    void bindDigest(sqlite3_stmt* statement, const std::string& digest) const {
        const auto result = sqlite().bind_text(statement, 1, digest.data(), static_cast<int>(digest.size()), nullptr);
        if (result != SQLITE_OK) failure(result, "binding object ", digest.c_str());
    }
    void command(const char* sql) const { check(sqlite().exec(db_.get(), sql, nullptr, nullptr, nullptr), sql); }
    bool retainedSchema() const {
        if (hasRetainedSchema_) return true;
        static constexpr auto phase = "looking for retained source schema";
        const auto stmt = prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='retained_content_sources'", phase);
        const auto step = sqlite().step(stmt.get());
        if (step != SQLITE_ROW && step != SQLITE_DONE) failure(step, phase);
        return hasRetainedSchema_ = step == SQLITE_ROW;
    }
    static std::string_view retainedText(sqlite3_stmt* stmt, int field) {
        if (sqlite().column_type(stmt, field) != SQLITE_TEXT) return {};
        const auto* bytes = reinterpret_cast<const char*>(sqlite().column_text(stmt, field));
        if (!bytes) return {};
        return {bytes, static_cast<size_t>(sqlite().column_bytes(stmt, field))};
    }
    void rollback() const noexcept {
        if (!sqlite().get_autocommit(db_.get()) && sqlite().exec(db_.get(), "ROLLBACK", nullptr, nullptr, nullptr) != SQLITE_OK)
            transactionFailed_ = !sqlite().get_autocommit(db_.get());
    }
public:
    struct Entry { sqlite3_int64 id; uint64_t size; bool blob; Statement cursor; };
    struct ReadEntry { std::optional<Entry> object; std::optional<RetainedSource> retained; };

    // Creation is limited to isolated test/probe stores; TS performs real workspace bootstrap.
    explicit ContentCatalog(const std::filesystem::path& path, bool create = false) : directory_(path) {
#ifdef _WIN32
        catalogFile_ = openCatalogFile(directory_, filename, create);
        for (const auto* sidecar : {"objects.db-wal", "objects.db-shm", "objects.db-journal"})
            openCatalogFile(directory_, sidecar, true);
#else
        identity_ = catalogStat(directory_, filename, create);
        for (const auto* sidecar : {"objects.db-wal", "objects.db-shm", "objects.db-journal"})
            catalogStat(directory_, sidecar, true);
#endif
        int flags = SQLITE_OPEN_READWRITE | (create ? SQLITE_OPEN_CREATE : 0);
#ifdef SQLITE_OPEN_NOFOLLOW
        flags |= SQLITE_OPEN_NOFOLLOW;
#endif
        sqlite3* raw = nullptr;
        const auto result = sqlite().open_v2((path / filename).u8string().c_str(), &raw, flags, nullptr);
        db_.reset(raw);
        check(result, "opening objects.db");
#ifdef _WIN32
        if (!catalogFile_) catalogFile_ = openCatalogFile(directory_, filename);
#else
        if (!identity_) identity_ = catalogStat(directory_, filename);
#endif
        verifyLocation();
        check(sqlite().busy_timeout(db_.get(), 1500), "setting busy timeout");
        {
            static constexpr auto phase = "requiring WAL journal mode";
            const auto stmt = prepare(create ? "PRAGMA journal_mode=WAL" : "PRAGMA journal_mode", phase);
            const auto step = sqlite().step(stmt.get());
            if (step != SQLITE_ROW) failure(step, phase);
            const auto* mode = sqlite().column_text(stmt.get(), 0);
            if (!mode || std::strcmp(reinterpret_cast<const char*>(mode), "wal") != 0)
                fail(Code::corrupt, "workspace content catalog must use WAL: objects.db");
        }
        command("PRAGMA synchronous=FULL");
        command("PRAGMA cache_size=-2048");
#ifdef __APPLE__
        command("PRAGMA fullfsync=ON");
        command("PRAGMA checkpoint_fullfsync=ON");
#endif
        if (create) command(schema);
        prepare("SELECT id, digest, size, kind, body FROM content_objects LIMIT 0", "opening content_objects");
        version_ = prepare("PRAGMA data_version", "preparing data version");
    }
    std::pair<size_t, size_t> memory() const { const auto current = sample(); return {current, peakBytes_}; }
    void verifyLocation() const {
        if (transactionFailed_) fail(Code::io, "workspace content catalog transaction could not roll back");
#ifdef _WIN32
        if (!singleLink(catalogFile_.identity()))
#else
        if (!sameFile(*identity_, *catalogStat(directory_, filename)))
#endif
            fail(Code::corrupt, "workspace content catalog identity changed: objects.db");
    }
    sqlite3_int64 version() const {
        verifyLocation();
        static constexpr auto phase = "reading data version";
        const auto step = sqlite().step(version_.get());
        const auto value = step == SQLITE_ROW ? sqlite().column_int64(version_.get(), 0) : 0;
        sqlite().reset(version_.get());
        if (step != SQLITE_ROW) failure(step, phase);
        return value;
    }
    std::optional<Entry> lookup(const std::string& digest) const {
        static constexpr auto phase = "looking up object ";
        auto stmt = prepare("SELECT id,size,kind,CASE WHEN body IS NULL THEN 0 WHEN typeof(body)='blob' THEN 1 ELSE -1 END "
            "FROM content_objects WHERE digest=?1", phase, digest.c_str());
        bindDigest(stmt.get(), digest);
        const auto step = sqlite().step(stmt.get());
        if (step == SQLITE_DONE) return std::nullopt;
        if (step != SQLITE_ROW) failure(step, phase, digest.c_str());
        sample();
        const auto id = sqlite().column_int64(stmt.get(), 0);
        const auto size = sqlite().column_int64(stmt.get(), 1);
        const auto kind = sqlite().column_int64(stmt.get(), 2);
        if (id <= 0 || size < 0 || (kind != 0 && kind != 1) || kind != sqlite().column_int64(stmt.get(), 3) ||
            (kind && static_cast<uint64_t>(size) > blobLimit) ||
            sqlite().column_type(stmt.get(), 0) != SQLITE_INTEGER || sqlite().column_type(stmt.get(), 1) != SQLITE_INTEGER ||
            sqlite().column_type(stmt.get(), 2) != SQLITE_INTEGER)
            fail(Code::corrupt, "invalid workspace catalog row for object " + digest);
        // Keep the SQLite snapshot pinned from digest lookup through BLOB
        // verification; a concurrent commit could otherwise reassign the rowid.
        return Entry{id, static_cast<uint64_t>(size), kind == 1, std::move(stmt)};
    }
    ReadEntry lookupRead(const std::string& digest) const {
        if (auto entry = lookup(digest)) return {std::move(entry), {}};
        // An older catalog can lack the source table. On a miss, observe
        // absence of CAS and the source proof in the same SQLite snapshot.
        if (retainedSchema()) {
            static constexpr auto phase = "looking up retained Git object ";
            const auto stmt = prepare(
                "SELECT byte_length,kind,snapshot_id,object_format,object_id,byte_semantics,"
                "CASE WHEN byte_length BETWEEN 1 AND 262144 AND typeof(compressed_bytes)='blob' "
                "AND length(compressed_bytes)<byte_length THEN compressed_bytes END "
                "FROM retained_content_sources AS r WHERE id=?1 "
                "AND NOT EXISTS(SELECT 1 FROM content_objects WHERE digest=r.id)", phase, digest.c_str());
            bindDigest(stmt.get(), digest);
            const auto step = sqlite().step(stmt.get());
            if (step == SQLITE_ROW) {
                const auto size = sqlite().column_int64(stmt.get(), 0);
                const auto kind = retainedText(stmt.get(), 1);
                const auto snapshotId = retainedText(stmt.get(), 2);
                const auto format = retainedText(stmt.get(), 3);
                const auto objectId = retainedText(stmt.get(), 4);
                const auto semantics = retainedText(stmt.get(), 5);
                const auto compressedSize = sqlite().column_type(stmt.get(), 6) == SQLITE_BLOB ?
                    sqlite().column_bytes(stmt.get(), 6) : 0;
                if (sqlite().column_type(stmt.get(), 0) != SQLITE_INTEGER || size <= 0 || size > static_cast<sqlite3_int64>(blobLimit) ||
                    kind != "git-loose" || !isHash(snapshotId) || (format != "sha1" && format != "sha256") ||
                    objectId.size() != (format == "sha1" ? 40u : 64u) ||
                    objectId.find_first_not_of("0123456789abcdef") != std::string_view::npos ||
                    semantics != "git-blob-raw" || compressedSize <= 0 || compressedSize >= size)
                    fail(Code::corrupt, "invalid retained Git source for workspace object " + digest);
                const auto* compressed = sqlite().column_blob(stmt.get(), 6);
                if (!compressed) failure(SQLITE_ERROR, phase, digest.c_str());
                RetainedSource source{static_cast<size_t>(size), static_cast<size_t>(compressedSize),
                    format == "sha1" ? GitObjectFormat::sha1 : GitObjectFormat::sha256,
                    std::string(snapshotId), std::string(objectId), std::unique_ptr<unsigned char[]>(new unsigned char[compressedSize])};
                std::memcpy(source.compressed.get(), compressed, source.compressedSize);
                const auto end = sqlite().step(stmt.get());
                if (end == SQLITE_ROW) fail(Code::corrupt, "ambiguous retained Git source for workspace object " + digest);
                if (end != SQLITE_DONE) failure(end, phase, digest.c_str());
                sample();
                return {{}, std::move(source)};
            }
            if (step != SQLITE_DONE) failure(step, phase, digest.c_str());
        }
        // Another connection may have installed CAS and retired the proof
        // since the first lookup. Never fall back through a CAS row.
        return {lookup(digest), {}};
    }

    // The caller verified this exact proof and owns bytes for the duration of
    // the operation. False means a CAS winner must be verified independently.
    bool completeRetained(const std::string& digest, const RetainedSource& proof, const void* bytes) const {
        verifyLocation();
        command("BEGIN IMMEDIATE");
        try {
            if (const auto winner = lookup(digest)) {
                finishLookup(digest, *winner);
                command("COMMIT");
                return false;
            }
            static constexpr auto phase = "materializing retained Git object ";
            {
                const auto stmt = prepare(
                    "INSERT INTO content_objects(digest,size,kind,body) SELECT ?1,?2,1,?3 "
                    "WHERE EXISTS(SELECT 1 FROM retained_content_sources WHERE id=?1 AND byte_length=?2 "
                    "AND snapshot_id=?4 AND object_format=?5 AND object_id=?6 AND compressed_bytes=?7 "
                    "AND kind='git-loose' AND byte_semantics='git-blob-raw')", phase, digest.c_str());
                bindDigest(stmt.get(), digest);
                check(sqlite().bind_int64(stmt.get(), 2, static_cast<sqlite3_int64>(proof.size)), phase, digest.c_str());
                check(sqlite().bind_blob(stmt.get(), 3, bytes, static_cast<int>(proof.size), nullptr), phase, digest.c_str());
                check(sqlite().bind_text(stmt.get(), 4, proof.snapshotId.data(), 64, nullptr), phase, digest.c_str());
                check(sqlite().bind_text(stmt.get(), 5, proof.format == GitObjectFormat::sha1 ? "sha1" : "sha256", -1, nullptr),
                    phase, digest.c_str());
                check(sqlite().bind_text(stmt.get(), 6, proof.objectId.data(), static_cast<int>(proof.objectId.size()), nullptr),
                    phase, digest.c_str());
                check(sqlite().bind_blob(stmt.get(), 7, proof.compressed.get(), static_cast<int>(proof.compressedSize), nullptr),
                    phase, digest.c_str());
                const auto step = sqlite().step(stmt.get());
                if (step != SQLITE_DONE) failure(step, phase, digest.c_str());
                if (sqlite().changes(db_.get()) != 1)
                    fail(Code::corrupt, "retained Git source changed before workspace object installation: " + digest);
            }
            // The production insertion trigger also retires sources when
            // ordinary, independently verified CAS production wins.
            {
                const auto stmt = prepare("DELETE FROM retained_content_sources WHERE id=?1 AND snapshot_id=?2", phase, digest.c_str());
                bindDigest(stmt.get(), digest);
                check(sqlite().bind_text(stmt.get(), 2, proof.snapshotId.data(), 64, nullptr), phase, digest.c_str());
                const auto step = sqlite().step(stmt.get());
                if (step != SQLITE_DONE) failure(step, phase, digest.c_str());
            }
            sample();
            command("COMMIT");
            return true;
        } catch (...) {
            rollback();
            throw;
        }
    }

    void finishLookup(const std::string& digest, const Entry& entry) const {
        const auto end = sqlite().step(entry.cursor.get());
        if (end == SQLITE_ROW) fail(Code::corrupt, "ambiguous workspace catalog row for object " + digest);
        if (end != SQLITE_DONE) failure(end, "looking up object ", digest.c_str());
    }
    bool contains(const std::string& digest) const {
        const auto entry = lookup(digest);
        if (!entry) return false;
        finishLookup(digest, *entry);
        return true;
    }
    // The caller already owns verified immutable bytes. Reuse them only if
    // the current authoritative row is still the same exact BLOB.
    bool matchesBlob(const std::string& digest, uint64_t size, const void* bytes) const {
        if (size > blobLimit) return false;
        static constexpr auto phase = "matching verified workspace BLOB ";
        const auto stmt = prepare(
            "SELECT typeof(id)='integer' AND id>0 AND typeof(size)='integer' AND size=?2 "
            "AND typeof(kind)='integer' AND kind=1 AND typeof(body)='blob' AND body=?3 "
            "FROM content_objects WHERE digest=?1", phase, digest.c_str());
        bindDigest(stmt.get(), digest);
        check(sqlite().bind_int64(stmt.get(), 2, static_cast<sqlite3_int64>(size)), phase, digest.c_str());
        check(sqlite().bind_blob(stmt.get(), 3, size ? bytes : "", static_cast<int>(size), nullptr), phase, digest.c_str());
        const auto step = sqlite().step(stmt.get());
        if (step == SQLITE_DONE) return false;
        if (step != SQLITE_ROW) failure(step, phase, digest.c_str());
        const auto matches = sqlite().column_int64(stmt.get(), 0) == 1;
        const auto end = sqlite().step(stmt.get());
        if (end == SQLITE_ROW) fail(Code::corrupt, "ambiguous workspace catalog row for object " + digest);
        if (end != SQLITE_DONE) failure(end, phase, digest.c_str());
        sample();
        return matches;
    }
    template<class Callback>
    void withBlob(const std::string& digest, const Entry& entry, Callback consume) const {
        sqlite3_blob* raw = nullptr;
        const auto result = sqlite().blob_open(db_.get(), "main", "content_objects", "body", entry.id, 0, &raw);
        Blob blob(raw, closeBlob);
        if (result != SQLITE_OK) failure(result, "opening BLOB for object ", digest.c_str());
        if (static_cast<uint64_t>(sqlite().blob_bytes(blob.get())) != entry.size)
            fail(Code::corrupt, "workspace BLOB has unexpected size: " + digest);
        consume([&](size_t offset, void* dst, size_t length) {
            if (!length) return;
            const auto read = sqlite().blob_read(blob.get(), dst, static_cast<int>(length), static_cast<int>(offset));
            if (read != SQLITE_OK) failure(read, "reading BLOB for object ", digest.c_str());
        });
        finishLookup(digest, entry);
        sample();
    }
    // The caller has already verified the bytes and durably installed any loose payload.
    // A concurrent winner is considered successful only after independent verification.
    bool insert(const std::string& digest, uint64_t size, const void* bytes = nullptr) const {
        verifyLocation();
        static constexpr auto phase = "registering object ";
        const auto stmt = prepare(bytes ? "INSERT OR IGNORE INTO content_objects(digest,size,kind,body) VALUES(?1,?2,1,?3)" :
            "INSERT OR IGNORE INTO content_objects(digest,size,kind,body) VALUES(?1,?2,0,NULL)", phase, digest.c_str());
        bindDigest(stmt.get(), digest);
        check(sqlite().bind_int64(stmt.get(), 2, static_cast<sqlite3_int64>(size)), phase, digest.c_str());
        if (bytes) check(sqlite().bind_blob(stmt.get(), 3, bytes, static_cast<int>(size), nullptr), phase, digest.c_str());
        const auto step = sqlite().step(stmt.get());
        if (step != SQLITE_DONE) failure(step, phase, digest.c_str());
        sample();
        return sqlite().changes(db_.get()) == 1;
    }
};

} // namespace workspace::detail
