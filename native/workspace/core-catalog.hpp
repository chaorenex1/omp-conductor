#pragma once

#include "core-sqlite.hpp"
#include "retained-source.hpp"
#include "git-batch-reader.hpp"
#include "core-delta-schema.hpp"
#include "core-delta.hpp"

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

#ifdef OMP_WORKSPACE_CLONE_TEST
inline thread_local std::function<void()> deltaFragmentInsertedForTest;
#endif

// Active stores pair objects.db and state.db in the same control directory.
// Private collector bootstrap has an explicit project marker instead.
inline int activeContentCatalogApplicationId(const StoreDirectory& directory) {
#ifdef _WIN32
    return openCatalogFile(directory, "state.db", true) ? managedContentCatalogId : 0;
#else
    return catalogStat(directory, "state.db", true) ? managedContentCatalogId : 0;
#endif
}

// The owning Objects instance serializes access. The exact BLOB lookup cursor
// is held only for its immediate consumer, never in the object cache.
class ContentCatalog {
    static constexpr auto filename = "objects.db";
    static constexpr auto fullLookupSql = "SELECT id,size,full_kind,"
        "CASE WHEN body IS NULL THEN 0 WHEN typeof(body)='blob' AND length(body)=size THEN 1 ELSE -1 END,"
        "EXISTS(SELECT 1 FROM content_deltas WHERE digest=?1) FROM content_objects WHERE digest=?1";
    static constexpr auto blobInsertSql = "INSERT INTO content_objects(digest,size,full_kind,body) VALUES(?1,?2,1,?3)";
    static constexpr auto looseInsertSql = "INSERT INTO content_objects(digest,size,full_kind,body) VALUES(?1,?2,0,NULL)";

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
    mutable Statement lastFullId_{nullptr, closeStatement};
    mutable size_t peakBytes_ = 0;
    mutable bool transactionFailed_ = false;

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
    void bindText(sqlite3_stmt* statement, int field, std::string_view text, const char* phase) const {
        check(sqlite().bind_text(statement, field, text.empty() ? "" : text.data(), static_cast<int>(text.size()), nullptr), phase);
    }
    void bindDigest(sqlite3_stmt* statement, const std::string& digest) const {
        bindText(statement, 1, digest, "binding object ");
    }
    void bindInteger(sqlite3_stmt* statement, int field, uint64_t value, const char* phase) const {
        check(sqlite().bind_int64(statement, field, static_cast<sqlite3_int64>(value)), phase);
    }
    void bindBytes(sqlite3_stmt* statement, int field, const void* data, size_t bytes, const char* phase) const {
        check(sqlite().bind_blob(statement, field, bytes ? data : "", static_cast<int>(bytes), nullptr), phase);
    }
    void command(const char* sql) const { check(sqlite().exec(db_.get(), sql, nullptr, nullptr, nullptr), sql); }
    static std::string_view sourceText(sqlite3_stmt* stmt, int field) {
        if (sqlite().column_type(stmt, field) != SQLITE_TEXT) return {};
        const auto* bytes = reinterpret_cast<const char*>(sqlite().column_text(stmt, field));
        if (!bytes) return {};
        return {bytes, static_cast<size_t>(sqlite().column_bytes(stmt, field))};
    }
    void rollback() const noexcept {
        if (!sqlite().get_autocommit(db_.get()) && sqlite().exec(db_.get(), "ROLLBACK", nullptr, nullptr, nullptr) != SQLITE_OK)
            transactionFailed_ = !sqlite().get_autocommit(db_.get());
    }
    template<class Write> auto writeTransaction(Write write) const {
        verifyLocation();
        command("BEGIN IMMEDIATE");
        try {
            auto result = write();
            sample();
            command("COMMIT");
            return result;
        } catch (...) {
            rollback();
            throw;
        }
    }
    sqlite3_int64 dataVersion() const {
        static constexpr auto phase = "reading data version";
        const auto step = sqlite().step(version_.get());
        const auto value = step == SQLITE_ROW ? sqlite().column_int64(version_.get(), 0) : 0;
        sqlite().reset(version_.get());
        if (step != SQLITE_ROW) failure(step, phase);
        return value;
    }
    int stepRow(const Statement& stmt, const char* phase, const std::string& digest) const {
        const auto result = sqlite().step(stmt.get());
        if (result != SQLITE_ROW && result != SQLITE_DONE) failure(result, phase, digest.c_str());
        return result;
    }
    void uniqueRow(const Statement& stmt, const char* phase, const std::string& digest) const {
        if (stepRow(stmt, phase, digest) != SQLITE_DONE)
            fail(Code::corrupt, "ambiguous workspace catalog row for object " + digest);
    }
    void insertedRow(const Statement& stmt, const char* phase, const std::string& digest) const {
        const auto step = sqlite().step(stmt.get());
        if (step != SQLITE_DONE) failure(step, phase, digest.c_str());
        if (sqlite().changes(db_.get()) != 1) fail(Code::corrupt, "content catalog registration lost: " + digest);
    }
    static void requireSafeFullId(sqlite3_int64 id, const std::string& digest) {
        if (id <= 0 || static_cast<uint64_t>(id) > deltaMaxInteger)
            fail(Code::corrupt, "unsafe object row ID: " + digest);
    }
    void insertedFullRow(const Statement& stmt, const char* phase, const std::string& digest) const {
        insertedRow(stmt, phase, digest);
        if (!lastFullId_) lastFullId_ = prepare("SELECT last_insert_rowid()", phase, digest.c_str());
        const auto result = sqlite().step(lastFullId_.get());
        const auto id = result == SQLITE_ROW ? sqlite().column_int64(lastFullId_.get(), 0) : 0;
        const auto reset = sqlite().reset(lastFullId_.get());
        if (result != SQLITE_ROW) failure(result, phase, digest.c_str());
        check(reset, phase, digest.c_str());
        requireSafeFullId(id, digest);
    }
    void putFull(const Statement& stmt, const std::string& digest, uint64_t size, const void* bytes) const {
        static constexpr auto phase = "registering full object ";
        bindDigest(stmt.get(), digest);
        bindInteger(stmt.get(), 2, size, phase);
        if (bytes) bindBytes(stmt.get(), 3, bytes, static_cast<size_t>(size), phase);
        insertedFullRow(stmt, phase, digest);
    }
    void putFull(const std::string& digest, uint64_t size, const void* bytes) const {
        const auto stmt = prepare(bytes ? blobInsertSql : looseInsertSql, "registering full object ", digest.c_str());
        putFull(stmt, digest, size, bytes);
    }

    struct FullRow { sqlite3_int64 id; uint64_t size; bool blob; };
    static FullRow readFullRow(sqlite3_stmt* stmt, const std::string& digest, std::optional<uint64_t> expectedSize) {
        const auto id = sqlite().column_int64(stmt, 0);
        requireSafeFullId(id, digest);
        const auto size = sqlite().column_int64(stmt, 1);
        const auto kind = sqlite().column_int64(stmt, 2);
        if (size < 0 || (kind != 0 && kind != 1) || kind != sqlite().column_int64(stmt, 3) ||
            (kind && static_cast<uint64_t>(size) > blobLimit) ||
            (expectedSize && static_cast<uint64_t>(size) != *expectedSize) || sqlite().column_int64(stmt, 4) ||
            sqlite().column_type(stmt, 0) != SQLITE_INTEGER || sqlite().column_type(stmt, 1) != SQLITE_INTEGER ||
            sqlite().column_type(stmt, 2) != SQLITE_INTEGER)
            fail(Code::corrupt, "invalid workspace catalog row for object " + digest);
        return {id, static_cast<uint64_t>(size), kind == 1};
    }
    static std::string_view gitFormat(const DeltaBase& base) { return base.oid.size() == 40 ? "sha1" : "sha256"; }

    // Equivalent to JSON.stringify of the TS git-blob-source-v1 tuple. Hash
    // only its small identity envelope, never open Git or the source file here.
    static std::string gitVerification(const DeltaBase& base, GitScope scope) {
        Sha256 hash;
        const auto text = [&](std::string_view data) { hash.add(data.data(), data.size()); };
        const auto field = [&](std::string_view value) {
            text(",\"");
            size_t start = 0;
            for (size_t i = 0; i < value.size(); ++i) {
                const auto c = static_cast<unsigned char>(value[i]);
                if (c >= 32 && c != '"' && c != '\\') continue;
                text(value.substr(start, i - start));
                switch (c) {
                    case '"': text("\\\""); break;
                    case '\\': text("\\\\"); break;
                    case '\b': text("\\b"); break;
                    case '\t': text("\\t"); break;
                    case '\n': text("\\n"); break;
                    case '\f': text("\\f"); break;
                    case '\r': text("\\r"); break;
                    default: {
                        const char escape[] = {'\\', 'u', '0', '0', hex[c >> 4], hex[c & 15]};
                        text({escape, sizeof(escape)});
                    }
                }
                start = i + 1;
            }
            text(value.substr(start));
            text("\"");
        };
        text("[\"git-blob-source-v1\"");
        field(scope.rootIdentity);
        field(base.digest);
        text(",");
        text(std::to_string(base.size));
        field(base.oid);
        field(gitFormat(base));
        field(scope.directory);
        field(scope.identity);
        text("]");
        return hash.finish();
    }
    void requireExactGitRow(const DeltaBase& base, GitScope scope, const std::string& verification) const {
        static constexpr auto phase = "looking up exact Git delta base ";
        if (!base.git || !isHash(base.digest) || base.size <= blobLimit || base.size > deltaMaxInteger ||
            !deltaHex(base.oid, gitFormat(base) == "sha1" ? 40 : 64) ||
            scope.rootIdentity.empty() || scope.directory.empty() || scope.identity.empty() || scope.format != gitFormat(base))
            fail(Code::corrupt, "workspace Git delta base has no matching bound source: " + base.digest);
        const auto stmt = prepare("SELECT 1 FROM git_blob_sources WHERE digest=?1 AND typeof(size)='integer' AND size=?2 "
            "AND oid=?3 AND object_format=?4 AND common_dir=?5 AND common_identity=?6 AND verification=?7", phase, base.digest.c_str());
        bindDigest(stmt.get(), base.digest);
        bindInteger(stmt.get(), 2, base.size, phase);
        bindText(stmt.get(), 3, base.oid, phase);
        bindText(stmt.get(), 4, scope.format, phase);
        bindText(stmt.get(), 5, scope.directory, phase);
        bindText(stmt.get(), 6, scope.identity, phase);
        bindText(stmt.get(), 7, verification, phase);
        if (stepRow(stmt, phase, base.digest) != SQLITE_ROW)
            fail(Code::corrupt, "missing or changed exact Git delta base: " + base.digest);
        uniqueRow(stmt, phase, base.digest);
    }
    bool matchesDeltaSeal(const DeltaRecord& record) const {
        static constexpr auto phase = "rechecking inherited content delta ";
        const auto stmt = prepare("SELECT 1 FROM content_deltas WHERE digest=?1 AND size=?2 AND seal=?3 "
            "AND NOT EXISTS(SELECT 1 FROM content_objects WHERE digest=?1)", phase, record.digest.c_str());
        bindDigest(stmt.get(), record.digest);
        bindInteger(stmt.get(), 2, record.size, phase);
        bindText(stmt.get(), 3, record.seal, phase);
        if (stepRow(stmt, phase, record.digest) != SQLITE_ROW) return false;
        uniqueRow(stmt, phase, record.digest);
        return true;
    }
public:
    enum class Winner { full, delta };
    enum class DeltaInsert { installed, winner, stale, loose };
    struct DeltaFragment { const DeltaRange* range; const void* bytes; };
    struct Entry { sqlite3_int64 id; uint64_t size; bool blob; Statement cursor; };
    struct ReadEntry {
        std::optional<Entry> object;
        std::optional<RetainedSource> retained;
        std::optional<GitBlobSource> git;
        std::optional<DeltaRecord> delta = {};
    };

    // Creation is limited to isolated test/probe stores; TS performs real workspace bootstrap.
    explicit ContentCatalog(const std::filesystem::path& path, bool create = false) : directory_(path) {
#ifdef _WIN32
        catalogFile_ = openCatalogFile(directory_, filename, create);
        const bool fresh = !catalogFile_;
        for (const auto* sidecar : {"objects.db-wal", "objects.db-shm", "objects.db-journal"})
            openCatalogFile(directory_, sidecar, true);
#else
        identity_ = catalogStat(directory_, filename, create);
        const bool fresh = !identity_;
        for (const auto* sidecar : {"objects.db-wal", "objects.db-shm", "objects.db-journal"})
            catalogStat(directory_, sidecar, true);
#endif
        const auto applicationId = activeContentCatalogApplicationId(directory_);
        if (fresh && applicationId)
            fail(Code::corrupt, "native workspace cannot initialize a managed object catalog: objects.db");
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
            const auto stmt = prepare(fresh ? "PRAGMA journal_mode=WAL" : "PRAGMA journal_mode", phase);
            const auto step = sqlite().step(stmt.get());
            if (step != SQLITE_ROW) failure(step, phase);
            if (sourceText(stmt.get(), 0) != "wal") fail(Code::corrupt, "workspace content catalog must use WAL: objects.db");
        }
        command("PRAGMA synchronous=FULL");
        command("PRAGMA cache_size=-2048");
#ifdef __APPLE__
        command("PRAGMA fullfsync=ON");
        command("PRAGMA checkpoint_fullfsync=ON");
#endif
        if (fresh) writeTransaction([&] {
            createContentCatalogSchema([&](const char* sql) { command(sql); });
            return true;
        });
        assertContentCatalogSchema(db_.get(), applicationId);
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
        return dataVersion();
    }
    std::optional<Winner> lookupWinner(const std::string& digest, std::optional<uint64_t> expectedSize = {}) const {
        static constexpr auto phase = "looking up content winner ";
        const auto stmt = prepare("SELECT size,0,id FROM content_objects WHERE digest=?1 "
            "UNION ALL SELECT size,1,NULL FROM content_deltas WHERE digest=?1", phase, digest.c_str());
        bindDigest(stmt.get(), digest);
        if (stepRow(stmt, phase, digest) == SQLITE_DONE) return std::nullopt;
        const auto size = sqlite().column_int64(stmt.get(), 0);
        const auto delta = sqlite().column_int64(stmt.get(), 1) == 1;
        if (!delta) requireSafeFullId(sqlite().column_int64(stmt.get(), 2), digest);
        if (sqlite().column_type(stmt.get(), 0) != SQLITE_INTEGER || size < 0 ||
            (delta && (static_cast<uint64_t>(size) <= blobLimit || static_cast<uint64_t>(size) > deltaMaxInteger)) ||
            (expectedSize && static_cast<uint64_t>(size) != *expectedSize))
            fail(Code::corrupt, "workspace content winner has unexpected size: " + digest);
        uniqueRow(stmt, phase, digest);
        return delta ? Winner::delta : Winner::full;
    }
    std::optional<Entry> lookupFull(const std::string& digest, std::optional<uint64_t> expectedSize = {}) const {
        static constexpr auto phase = "looking up full object ";
        auto stmt = prepare(fullLookupSql, phase, digest.c_str());
        bindDigest(stmt.get(), digest);
        if (stepRow(stmt, phase, digest) == SQLITE_DONE) return std::nullopt;
        sample();
        const auto row = readFullRow(stmt.get(), digest, expectedSize);
        return Entry{row.id, row.size, row.blob, std::move(stmt)};
    }

    std::optional<DeltaRecord> lookupDelta(const std::string& digest, std::optional<uint64_t> expectedSize = {},
                                          Budget* budget = nullptr, MemoryCounter* buffers = nullptr) const {
        static constexpr auto phase = "looking up content delta ";
        std::optional<DeltaRecord> record;
        DeltaBytes encoded(deltaAllocator<unsigned char>(budget, buffers));
        {
            const auto stmt = prepare(
                "SELECT size,version,base_kind,base_size,visible,"
                "CASE WHEN length(CAST(base_digest AS BLOB))=64 THEN base_digest END,"
                "CASE WHEN length(CAST(git_pin AS BLOB))<=36 THEN git_pin END,"
                "CASE WHEN length(CAST(git_commit AS BLOB))<=64 THEN git_commit END,"
                "CASE WHEN length(CAST(git_oid AS BLOB))<=64 THEN git_oid END,"
                "CASE WHEN length(CAST(seal AS BLOB))=64 THEN seal END,"
                "CASE WHEN typeof(ranges)='blob' AND length(ranges)<=200704 AND length(ranges)%49=0 THEN ranges END,"
                "EXISTS(SELECT 1 FROM content_objects WHERE digest=?1) "
                "FROM content_deltas WHERE digest=?1", phase, digest.c_str());
            bindDigest(stmt.get(), digest);
            if (stepRow(stmt, phase, digest) == SQLITE_DONE) return std::nullopt;
            for (int i = 0; i < 5; ++i)
                if (sqlite().column_type(stmt.get(), i) != SQLITE_INTEGER || sqlite().column_int64(stmt.get(), i) < 0)
                    badDelta(digest);
            for (int i = 5; i < 10; ++i)
                if (sqlite().column_type(stmt.get(), i) != SQLITE_TEXT) badDelta(digest);
            const auto kind = sqlite().column_int64(stmt.get(), 2);
            const auto size = static_cast<uint64_t>(sqlite().column_int64(stmt.get(), 0));
            if ((expectedSize && size != *expectedSize) || sqlite().column_int64(stmt.get(), 1) != 1 ||
                kind > 1 || sqlite().column_type(stmt.get(), 10) != SQLITE_BLOB || sqlite().column_int64(stmt.get(), 11))
                badDelta(digest);
            record.emplace(DeltaRecord{digest, size, {kind == 1, std::string(sourceText(stmt.get(), 5)),
                static_cast<uint64_t>(sqlite().column_int64(stmt.get(), 3)), static_cast<uint64_t>(sqlite().column_int64(stmt.get(), 4)),
                std::string(sourceText(stmt.get(), 6)), std::string(sourceText(stmt.get(), 7)), std::string(sourceText(stmt.get(), 8))},
                DeltaRanges(deltaAllocator<DeltaRange>(budget, buffers)), std::string(sourceText(stmt.get(), 9))});
            const auto bytes = static_cast<size_t>(sqlite().column_bytes(stmt.get(), 10));
            if (bytes) {
                const auto* p = static_cast<const unsigned char*>(sqlite().column_blob(stmt.get(), 10));
                if (!p) failure(SQLITE_ERROR, phase, digest.c_str());
                encoded.assign(p, p + bytes);
            }
            uniqueRow(stmt, phase, digest);
            sample();
        }
        decodeDeltaRanges(*record, encoded.data(), encoded.size());
        return record;
    }
    std::optional<GitBlobSource> lookupGit(const std::string& digest, uint64_t expectedSize, GitScope scope) const {
        static constexpr auto phase = "looking up local Git blob ";
        const auto stmt = prepare("SELECT size,CASE WHEN length(oid) IN (40,64) THEN oid END,"
            "CASE WHEN length(object_format) IN (4,6) THEN object_format END,"
            "CASE WHEN length(common_dir) BETWEEN 1 AND 32767 THEN common_dir END,"
            "CASE WHEN length(common_identity) BETWEEN 1 AND 64 THEN common_identity END "
            "FROM git_blob_sources WHERE digest=?1 AND NOT EXISTS(SELECT 1 FROM content_objects WHERE digest=?1) "
            "AND NOT EXISTS(SELECT 1 FROM content_deltas WHERE digest=?1) "
            "AND NOT EXISTS(SELECT 1 FROM retained_content_sources WHERE id=?1)", phase, digest.c_str());
        bindDigest(stmt.get(), digest);
        if (stepRow(stmt, phase, digest) == SQLITE_DONE) return std::nullopt;
        const auto size = sqlite().column_int64(stmt.get(), 0);
        const auto oid = sourceText(stmt.get(), 1);
        const auto format = sourceText(stmt.get(), 2);
        const auto directory = sourceText(stmt.get(), 3);
        const auto identity = sourceText(stmt.get(), 4);
        if (sqlite().column_type(stmt.get(), 0) != SQLITE_INTEGER || size < 0 || static_cast<uint64_t>(size) != expectedSize ||
            (format != "sha1" && format != "sha256") || !deltaHex(oid, format == "sha1" ? 40u : 64u) ||
            directory.empty() || directory.find('\0') != std::string_view::npos ||
            identity.empty() || identity.find_first_not_of("0123456789-:") != std::string_view::npos)
            fail(Code::corrupt, "invalid Git blob source for workspace object " + digest);
        if (directory != scope.directory || identity != scope.identity || format != scope.format)
            fail(Code::corrupt, "Git blob source does not belong to this workspace baseline: " + digest);
        GitBlobSource source{static_cast<uint64_t>(size), format == "sha1" ? GitObjectFormat::sha1 : GitObjectFormat::sha256};
        std::copy(oid.begin(), oid.end(), source.id.begin());
        uniqueRow(stmt, phase, digest);
        sample();
        return source;
    }
    GitBlobSource lookupExactGit(const DeltaBase& base, GitScope scope) const {
        requireExactGitRow(base, scope, gitVerification(base, scope));
        GitBlobSource source{base.size, base.oid.size() == 40 ? GitObjectFormat::sha1 : GitObjectFormat::sha256};
        std::copy(base.oid.begin(), base.oid.end(), source.id.begin());
        return source;
    }

    ReadEntry lookupRead(const std::string& digest, std::optional<uint64_t> expectedSize = {},
                         Budget* budget = nullptr, MemoryCounter* buffers = nullptr, GitScope scope = {}) const {
        if (auto entry = lookupFull(digest, expectedSize)) return {std::move(entry), {}, {}};
        if (auto delta = lookupDelta(digest, expectedSize, budget, buffers)) return {{}, {}, {}, std::move(delta)};
        // Observe the absence of either primary representation in the same
        // SQLite snapshot as each fallback source, not only on the first miss.
        {
            static constexpr auto phase = "looking up retained Git object ";
            const auto stmt = prepare(
                "SELECT byte_length,kind,snapshot_id,object_format,object_id,byte_semantics,"
                "CASE WHEN byte_length BETWEEN 1 AND 262144 AND typeof(compressed_bytes)='blob' "
                "AND length(compressed_bytes)<byte_length THEN compressed_bytes END "
                "FROM retained_content_sources WHERE id=?1 AND NOT EXISTS(SELECT 1 FROM content_objects WHERE digest=?1) "
                "AND NOT EXISTS(SELECT 1 FROM content_deltas WHERE digest=?1)", phase, digest.c_str());
            bindDigest(stmt.get(), digest);
            if (stepRow(stmt, phase, digest) == SQLITE_ROW) {
                const auto size = sqlite().column_int64(stmt.get(), 0);
                const auto kind = sourceText(stmt.get(), 1);
                const auto snapshotId = sourceText(stmt.get(), 2);
                const auto format = sourceText(stmt.get(), 3);
                const auto objectId = sourceText(stmt.get(), 4);
                const auto semantics = sourceText(stmt.get(), 5);
                const auto compressedSize = sqlite().column_type(stmt.get(), 6) == SQLITE_BLOB ?
                    sqlite().column_bytes(stmt.get(), 6) : 0;
                if (sqlite().column_type(stmt.get(), 0) != SQLITE_INTEGER || size <= 0 || size > static_cast<sqlite3_int64>(blobLimit) ||
                    (expectedSize && static_cast<uint64_t>(size) != *expectedSize) || kind != "git-loose" || !isHash(snapshotId) ||
                    (format != "sha1" && format != "sha256") || !deltaHex(objectId, format == "sha1" ? 40u : 64u) ||
                    semantics != "git-blob-raw" || compressedSize <= 0 || compressedSize >= size)
                    fail(Code::corrupt, "invalid retained Git source for workspace object " + digest);
                const auto* compressed = sqlite().column_blob(stmt.get(), 6);
                if (!compressed) failure(SQLITE_ERROR, phase, digest.c_str());
                RetainedSource source{static_cast<size_t>(size), static_cast<size_t>(compressedSize),
                    format == "sha1" ? GitObjectFormat::sha1 : GitObjectFormat::sha256,
                    {}, {}, ObjectBuffer(static_cast<size_t>(compressedSize), budget, buffers)};
                std::copy(snapshotId.begin(), snapshotId.end(), source.snapshotId.begin());
                std::copy(objectId.begin(), objectId.end(), source.objectId.begin());
                std::memcpy(source.compressed.get(), compressed, source.compressedSize);
                uniqueRow(stmt, phase, digest);
                sample();
                return {{}, std::move(source), {}};
            }
        }
        if (expectedSize) {
            if (auto source = lookupGit(digest, *expectedSize, scope)) return {{}, {}, std::move(source)};
        }
        // Resolve the final miss in one snapshot: otherwise full installation
        // between the last two representation-specific queries can be missed.
        const auto winner = lookupWinner(digest, expectedSize);
        if (!winner) return {};
        if (*winner == Winner::full) {
            if (auto entry = lookupFull(digest, expectedSize)) return {std::move(entry), {}, {}};
        } else if (auto delta = lookupDelta(digest, expectedSize, budget, buffers)) {
            return {{}, {}, {}, std::move(delta)};
        }
        fail(Code::corrupt, "workspace content winner disappeared: " + digest);
    }

    // The caller verified the exact proof and owns the bytes throughout.
    bool completeRetained(const std::string& digest, const RetainedSource& proof, const void* bytes) const {
        return writeTransaction([&] {
            if (lookupWinner(digest, proof.size)) return false;
            static constexpr auto phase = "materializing retained Git object ";
            const auto stmt = prepare(
                "INSERT INTO content_objects(digest,size,full_kind,body) SELECT ?1,?2,1,?3 "
                "WHERE EXISTS(SELECT 1 FROM retained_content_sources WHERE id=?1 AND byte_length=?2 "
                "AND snapshot_id=?4 AND object_format=?5 AND object_id=?6 AND compressed_bytes=?7 "
                "AND kind='git-loose' AND byte_semantics='git-blob-raw')", phase, digest.c_str());
            bindDigest(stmt.get(), digest);
            bindInteger(stmt.get(), 2, proof.size, phase);
            bindBytes(stmt.get(), 3, bytes, proof.size, phase);
            bindText(stmt.get(), 4, {proof.snapshotId.data(), 64}, phase);
            bindText(stmt.get(), 5, proof.format == GitObjectFormat::sha1 ? "sha1" : "sha256", phase);
            bindText(stmt.get(), 6, proof.oid(), phase);
            bindBytes(stmt.get(), 7, proof.compressed.get(), proof.compressedSize, phase);
            insertedFullRow(stmt, phase, digest); // The schema trigger retires the old proof.
            return true;
        });
    }

    void finishLookup(const std::string& digest, const Entry& entry) const {
        uniqueRow(entry.cursor, "looking up full object ", digest);
    }
    bool contains(const std::string& digest) const { return lookupWinner(digest).has_value(); }

    // Reuse verified immutable bytes only if the authoritative row is still
    // an exact BLOB, not a different representation of the digest.
    bool matchesBlob(const std::string& digest, uint64_t size, const void* bytes) const {
        if (size > blobLimit) return false;
        static constexpr auto phase = "matching verified workspace BLOB ";
        const auto stmt = prepare("SELECT id,typeof(size)='integer' AND size=?2 "
            "AND typeof(full_kind)='integer' AND full_kind=1 AND typeof(body)='blob' AND body=?3 "
            "AND NOT EXISTS(SELECT 1 FROM content_deltas WHERE digest=?1) FROM content_objects WHERE digest=?1", phase, digest.c_str());
        bindDigest(stmt.get(), digest);
        bindInteger(stmt.get(), 2, size, phase);
        bindBytes(stmt.get(), 3, bytes, static_cast<size_t>(size), phase);
        if (stepRow(stmt, phase, digest) == SQLITE_DONE) return false;
        requireSafeFullId(sqlite().column_int64(stmt.get(), 0), digest);
        const auto matches = sqlite().column_int64(stmt.get(), 1) == 1;
        uniqueRow(stmt, phase, digest);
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
            if (offset > entry.size || length > entry.size - offset)
                fail(Code::corrupt, "out-of-bounds workspace BLOB read: " + digest);
            const auto read = sqlite().blob_read(blob.get(), dst, static_cast<int>(length), static_cast<int>(offset));
            if (read != SQLITE_OK) failure(read, "reading BLOB for object ", digest.c_str());
        });
        finishLookup(digest, entry);
        sample();
    }

    // Only the bounded no-overwrite installation and its metadata fence may
    // run inside this transaction. Prepare, sync and verify file bytes first.
    template<class Install>
    bool insertLoose(const std::string& digest, uint64_t size, Install install) const {
        if (!isHash(digest) || size > maxFileSize) fail(Code::corrupt, "invalid loose object registration: " + digest);
        return writeTransaction([&] {
            if (lookupWinner(digest, size) || !install()) return false;
            putFull(digest, size, nullptr);
            return true;
        });
    }
    bool insert(const std::string& digest, uint64_t size, const void* bytes = nullptr) const {
        // Direct registration without a payload is used by native fixtures
        // whose files are already at a private, isolated store's digest paths.
        if (!bytes) return insertLoose(digest, size, [] { return true; });
        if (!isHash(digest) || size > blobLimit) fail(Code::corrupt, "invalid BLOB object registration: " + digest);
        return writeTransaction([&] {
            if (lookupWinner(digest, size)) return false;
            putFull(digest, size, bytes);
            return true;
        });
    }

    // Candidate bytes and every reused dependency have already been verified.
    // Fragments with staged bytes are ordered by their positions in record.ranges.
    template<class HasLoose = bool(*)(), class BeforeDescriptor = void(*)()>
    DeltaInsert insertDelta(DeltaRecord& record, const DeltaFragment* fragments, size_t count, GitScope scope,
        std::optional<sqlite3_int64> observedVersion = {}, const DeltaRecord* prior = nullptr,
        HasLoose hasLoose = [] { return false; }, BeforeDescriptor beforeDescriptor = [] {}) const {
        const auto encoded = encodeDeltaRanges(record);
        if (count > record.ranges.size() || (count && !fragments)) badDelta(record.digest);
        size_t staged = 0, stagedBytes = 0;
        for (const auto& range : record.ranges) {
            if (staged == count) break;
            if (fragments[staged].range != &range) continue;
            if (range.zero || !fragments[staged].bytes || range.length > deltaMaxStagedBytes - stagedBytes)
                badDelta(record.digest);
            ++staged;
            stagedBytes += static_cast<size_t>(range.length);
        }
        if (staged != count) badDelta(record.digest);
        if (prior && (prior->base.git != record.base.git || prior->base.digest != record.base.digest ||
            prior->base.size != record.base.size || prior->base.visible < record.base.visible ||
            prior->base.pin != record.base.pin || prior->base.commit != record.base.commit || prior->base.oid != record.base.oid))
            badDelta(record.digest);
        const auto gitProof = record.base.git ? gitVerification(record.base, scope) : std::string{};
        return writeTransaction([&] {
            if (lookupWinner(record.digest, record.size)) return DeltaInsert::winner;
            if (hasLoose()) return DeltaInsert::loose;
            if ((observedVersion && dataVersion() != *observedVersion) || (prior && !matchesDeltaSeal(*prior)))
                return DeltaInsert::stale;
            if (record.base.git) requireExactGitRow(record.base, scope, gitProof);
            else {
                const auto base = lookupFull(record.base.digest, record.base.size);
                if (!base || base->blob) fail(Code::corrupt, "missing full loose workspace delta base: " + record.base.digest);
                finishLookup(record.base.digest, *base);
            }
            staged = 0;
            std::string digest;
            Statement lookup(nullptr, closeStatement), insert(nullptr, closeStatement);
            static constexpr auto fragmentPhase = "rechecking full delta fragment ";
            for (const auto& range : record.ranges) {
                if (range.zero) continue;
                if (!lookup) {
                    digest.resize(64);
                    lookup = prepare(fullLookupSql, fragmentPhase);
                }
                for (size_t i = 0; i < range.digest.size(); ++i) {
                    digest[2 * i] = hex[range.digest[i] >> 4];
                    digest[2 * i + 1] = hex[range.digest[i] & 15];
                }
                const auto* bytes = staged < count && fragments[staged].range == &range ? fragments[staged++].bytes : nullptr;
                bindDigest(lookup.get(), digest);
                if (stepRow(lookup, fragmentPhase, digest) == SQLITE_ROW) {
                    const auto existing = readFullRow(lookup.get(), digest, range.length);
                    uniqueRow(lookup, fragmentPhase, digest);
                    if (bytes && !existing.blob) fail(Code::stale, "loose workspace delta fragment won registration: " + digest);
                    if (bytes && !matchesBlob(digest, range.length, bytes))
                        fail(Code::corrupt, "workspace delta fragment winner has different bytes: " + digest);
                } else {
                    if (!bytes) fail(Code::corrupt, "missing complete workspace delta fragment: " + digest);
                    if (!insert) insert = prepare(blobInsertSql, "registering delta fragment ");
                    putFull(insert, digest, range.length, bytes);
#ifdef OMP_WORKSPACE_CLONE_TEST
                    if (deltaFragmentInsertedForTest) deltaFragmentInsertedForTest();
#endif
                    check(sqlite().reset(insert.get()), "resetting delta fragment insert");
                }
                check(sqlite().reset(lookup.get()), fragmentPhase);
            }
            beforeDescriptor();
            static constexpr auto phase = "registering content delta ";
            const auto stmt = prepare("INSERT INTO content_deltas(digest,size,version,base_kind,base_digest,base_size,visible,"
                "git_pin,git_commit,git_oid,ranges,seal) VALUES(?1,?2,1,?3,?4,?5,?6,?7,?8,?9,?10,?11)", phase, record.digest.c_str());
            bindDigest(stmt.get(), record.digest);
            bindInteger(stmt.get(), 2, record.size, phase);
            bindInteger(stmt.get(), 3, record.base.git ? 1 : 0, phase);
            bindText(stmt.get(), 4, record.base.digest, phase);
            bindInteger(stmt.get(), 5, record.base.size, phase);
            bindInteger(stmt.get(), 6, record.base.visible, phase);
            bindText(stmt.get(), 7, record.base.pin, phase);
            bindText(stmt.get(), 8, record.base.commit, phase);
            bindText(stmt.get(), 9, record.base.oid, phase);
            bindBytes(stmt.get(), 10, encoded.data(), encoded.size(), phase);
            bindText(stmt.get(), 11, record.seal, phase);
            insertedRow(stmt, phase, record.digest);
            return DeltaInsert::installed;
        });
    }
};

} // namespace workspace::detail
