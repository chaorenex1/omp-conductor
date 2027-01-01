#pragma once

#include "core-sqlite.hpp"

namespace workspace::detail {

struct GitDeltaAuthority {
    std::string ref, scope;
    std::array<std::string, 3> hidden;
    std::pair<uint64_t, uint64_t> control;
    sqlite3_int64 owner;
    bool accepted;

    bool operator==(const GitDeltaAuthority& other) const {
        return ref == other.ref && scope == other.scope && hidden == other.hidden && control == other.control && owner == other.owner;
    }
};

inline std::string_view gitSqlText(sqlite3_stmt* statement, int column) {
    if (sqlite().column_type(statement, column) != SQLITE_TEXT)
        fail(Code::corrupt, "invalid Git protection control field");
    const auto* bytes = reinterpret_cast<const char*>(sqlite().column_text(statement, column));
    if (!bytes) fail(Code::io, "reading Git protection control field");
    const std::string_view value(bytes, static_cast<size_t>(sqlite().column_bytes(statement, column)));
    if (value.find('\0') != std::string_view::npos) fail(Code::corrupt, "invalid Git protection control field");
    return value;
}

struct GitControlFile {
    std::pair<uint64_t, uint64_t> identity{};
    std::array<int64_t, 4> time{};
    uint64_t size = 0;

    bool operator==(const GitControlFile& other) const {
        return identity == other.identity && time == other.time && size == other.size;
    }
};

inline GitControlFile gitControlFile(const std::filesystem::path& path, bool optional, bool version = false) {
    std::array<int64_t, 4> time{};
#ifdef _WIN32
    const auto handle = CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, nullptr);
    if (handle == INVALID_HANDLE_VALUE) {
        const auto error = GetLastError();
        if (optional && error == ERROR_FILE_NOT_FOUND) return {};
        if (error == ERROR_PATH_NOT_FOUND || error == ERROR_FILE_NOT_FOUND)
            fail(Code::corrupt, "missing Git protection control database: " + path.u8string());
        systemFailure("opening Git protection control database", error);
    }
    const DiskFile file(handle);
    const auto id = file.identity();
    if (version) {
        FILE_BASIC_INFO basic{};
        if (!GetFileInformationByHandleEx(handle, FileBasicInfo, &basic, sizeof basic))
            systemFailure("checking Git protection control file version");
        time = {basic.LastWriteTime.QuadPart, basic.ChangeTime.QuadPart, 0, 0};
    }
#else
    // Do not close a standalone descriptor on a live SQLite file on POSIX.
    DiskIdentity id{};
    if (interrupted([&] { return ::lstat(path.c_str(), &id); }) == -1) {
        if (optional && errno == ENOENT) return {};
        if (errno == ENOENT) fail(Code::corrupt, "missing Git protection control database: " + path.u8string());
        systemFailure("inspecting Git protection control database");
    }
    if (!S_ISREG(id.st_mode)) fail(Code::corrupt, "Git protection control data is not an ordinary file: " + path.u8string());
    if (version) {
#ifdef __APPLE__
        const auto& m = id.st_mtimespec;
        const auto& c = id.st_ctimespec;
#else
        const auto& m = id.st_mtim;
        const auto& c = id.st_ctim;
#endif
        time = {m.tv_sec, m.tv_nsec, c.tv_sec, c.tv_nsec};
    }
#endif
    const auto identity = cloneIdentity(id);
    if (!identity.second || !singleLink(id)) fail(Code::corrupt, "invalid Git protection control file identity: " + path.u8string());
    return {identity, time, version ? dataSize(id) : 0};
}

inline std::string gitRefKey(std::string_view root, std::string_view common, std::string_view team) {
    Sha256 hash;
    hash.add("[", 1);
    bool first = true;
    for (auto value : {root, common, team}) {
        if (!first) hash.add(",", 1);
        first = false;
        hash.add("\"", 1);
        for (const unsigned char byte : value) {
            if (byte == '"' || byte == '\\') hash.add("\\", 1);
            if (byte < 0x20) {
                const char escape[] = {'\\', 'u', '0', '0', hex[byte >> 4], hex[byte & 15]};
                if (byte == '\b') hash.add("\\b", 2);
                else if (byte == '\f') hash.add("\\f", 2);
                else if (byte == '\n') hash.add("\\n", 2);
                else if (byte == '\r') hash.add("\\r", 2);
                else if (byte == '\t') hash.add("\\t", 2);
                else hash.add(escape, sizeof escape);
            } else hash.add(&byte, 1);
        }
        hash.add("\"", 1);
    }
    hash.add("]", 1);
    return hash.finish();
}

inline std::filesystem::path gitRelative(const std::filesystem::path& parent, const std::filesystem::path& child) {
    if (!parent.is_absolute() || !child.is_absolute()) return {};
    auto at = child.begin();
    for (const auto& part : parent)
        if (at == child.end() || !sameGitPath(part, *at++)) return {};
    std::filesystem::path relative;
    for (; at != child.end(); ++at) relative /= *at;
    return relative;
}

[[noreturn]] inline void gitControlSqlFailure(sqlite3* handle, int result) {
    const auto code = result & 255;
    fail(code == SQLITE_CORRUPT || code == SQLITE_NOTADB || code == SQLITE_ERROR ? Code::corrupt : Code::io,
        std::string("reading Git protection control database: ") + (handle ? sqlite().errmsg(handle) : "open failed"));
}

inline GitDeltaAuthority gitDeltaAuthority(sqlite3* handle, const std::filesystem::path& root, GitScope scope,
                                           const std::string& pin, const std::string& commit, bool issuance,
                                           std::pair<uint64_t, uint64_t> control, sqlite3_int64 owner) {
    const auto& api = sqlite();
    const auto sqlFailure = [&](int result) { gitControlSqlFailure(handle, result); };
    const auto sql = std::string(R"SQL(
        WITH owner AS (
          SELECT p.goal_id, p.phase, p.root_identity, p.common_dir, p.common_identity, p.object_format, p.oid, g.id AS owner,
            CASE WHEN p.phase='accepted' THEN json_extract(g.snapshot,'$.board.workspace')
                 ELSE json_extract(g.snapshot,'$.board.workspaceRemoved.anchor') END AS anchor
          FROM workspace_git_protections p JOIN goals g ON )SQL") +
          (owner ? "g.id=?3 AND json_valid(g.snapshot)" : "json_valid(g.snapshot)") + R"SQL(
          WHERE p.id=?1 AND g.goal_format=11 AND (
            (p.phase='accepted' AND json_extract(g.snapshot,'$.board.workspace.goalId')=p.goal_id
              AND json_extract(g.snapshot,'$.board.workspace.gitProtection')=p.id
              AND json_type(g.snapshot,'$.board.workspace.baselineId')='text'
              AND json_extract(g.snapshot,'$.board.workspace.baselineId')<>''
              AND json_type(g.snapshot,'$.board.workspaceRemoved') IS NULL
              AND EXISTS (SELECT 1 FROM workspace_baselines b LEFT JOIN workspace_baseline_reviews r
                ON r.goal_id=b.goal_id AND r.kind='baseline' WHERE b.goal_id=p.goal_id
                AND COALESCE(json_extract(r.summary,'$.head'),CASE WHEN json_valid(b.payload) THEN json_extract(b.payload,'$.head') END)=p.oid))
            OR (?2=0 AND p.phase='removed' AND json_extract(g.snapshot,'$.board.workspaceRemoved.goalId')=p.goal_id
              AND json_extract(g.snapshot,'$.board.workspaceRemoved.gitProtection')=p.id
              AND json_type(g.snapshot,'$.board.closed')='true' AND json_type(g.snapshot,'$.board.workspace') IS NULL
              AND json_type(g.snapshot,'$.board.workspaceRemoved.at')='integer'
              AND json_extract(g.snapshot,'$.board.workspaceRemoved.at') BETWEEN 0 AND 9007199254740991
              AND NOT EXISTS (SELECT 1 FROM workspace_baselines b WHERE b.goal_id=p.goal_id))
          )
        )
        SELECT goal_id, root_identity, common_dir, common_identity, object_format, oid,
          json_extract(anchor,'$.root'),json_extract(anchor,'$.rootIdentity'),
          json_extract(anchor,'$.repository.commonDir'),json_extract(anchor,'$.repository.commonIdentity'),
          json_extract(anchor,'$.repository.objectFormat'),json_extract(anchor,'$.repository.worktree'),
          json_extract(anchor,'$.repository.scope'),json_extract(anchor,'$.repository.gitDir'),json_extract(anchor,'$.repository.indexPath'),
          owner, phase
        FROM owner
    )SQL";
    sqlite3_stmt* query = nullptr;
    const auto prepared = api.prepare_v2(handle, sql.c_str(), -1, &query, nullptr);
    const auto finalize = [&](sqlite3_stmt* stmt) { api.finalize(stmt); };
    const std::unique_ptr<sqlite3_stmt, decltype(finalize)> statement(query, finalize);
    if (prepared != SQLITE_OK) sqlFailure(prepared);
    auto bound = api.bind_text(query, 1, pin.data(), static_cast<int>(pin.size()), nullptr);
    if (bound == SQLITE_OK) bound = api.bind_int64(query, 2, issuance);
    if (bound == SQLITE_OK && owner) bound = api.bind_int64(query, 3, owner);
    if (bound != SQLITE_OK) sqlFailure(bound);
    const auto row = api.step(query);
    const auto invalid = [&] { fail(Code::corrupt, "missing or mismatched Git delta protection " + pin); };
    if (row == SQLITE_DONE) invalid();
    if (row != SQLITE_ROW) sqlFailure(row);
    const auto text = [&](int column) { return gitSqlText(query, column); };
    if (text(0).empty() || text(1) != scope.rootIdentity || text(2) != scope.directory || text(3) != scope.identity ||
        text(4) != scope.format || text(5) != commit || !sameGitPath(root, std::filesystem::u8path(text(6))) ||
        text(7) != scope.rootIdentity || text(8) != scope.directory || text(9) != scope.identity || text(10) != scope.format)
        invalid();
    const auto worktree = std::filesystem::u8path(text(11));
    const auto project = gitRelative(worktree, root);
    auto projectText = std::filesystem::u8path(text(12));
    projectText.make_preferred();
    if (!worktree.is_absolute() || (project.empty() && !sameGitPath(worktree, root)) || !sameGitPath(project, projectText)) invalid();
    const auto gitDir = std::filesystem::u8path(text(13)), indexPath = std::filesystem::u8path(text(14));
    if (!gitDir.is_absolute() || !indexPath.is_absolute()) invalid();
    const auto rowId = api.column_int64(query, 15);
    if (api.column_type(query, 15) != SQLITE_INTEGER || rowId <= 0) invalid();
    GitDeltaAuthority result{
        "refs/omp-conductor/baselines/" + gitRefKey(scope.rootIdentity, scope.identity, text(0)) + '/' + pin,
        project.generic_u8string(), {gitRelative(root, gitDir).generic_u8string(), gitRelative(root, std::filesystem::u8path(scope.directory)).generic_u8string(),
            gitRelative(root, indexPath).generic_u8string()}, control, rowId, text(16) == "accepted"};
    const auto done = api.step(query);
    if (done == SQLITE_ROW) invalid();
    if (done != SQLITE_DONE) sqlFailure(done);
    return result;
}

class GitDeltaControl {
    struct Location {
        std::filesystem::path file;
        std::array<GitControlFile, 4> files;
        std::string omp, storage;

        bool sameFiles(const Location& other) const {
            if (!sameGitPath(file, other.file) || omp != other.omp || storage != other.storage) return false;
            for (size_t at = 0; at < files.size(); ++at)
                if (files[at].identity != other.files[at].identity) return false;
            return true;
        }
    };
    static Location locate(const std::filesystem::path& storage, GitScope scope) {
        const auto omp = storage.parent_path(), root = omp.parent_path();
        if (scope.rootIdentity.empty() || !root.is_absolute() || storage.filename() != "conductor" || omp.filename() != ".omp" ||
            gitDirectoryIdentity(root) != scope.rootIdentity)
            fail(Code::corrupt, "Git protection is outside the bound workspace root");
        return {storage / "state.db", {gitControlFile(storage / "state.db", false, true),
            gitControlFile(storage / "state.db-wal", true, true), gitControlFile(storage / "state.db-shm", true),
            gitControlFile(storage / "state.db-journal", true)}, gitDirectoryIdentity(omp), gitDirectoryIdentity(storage)};
    }
    static void close(sqlite3* handle) { sqlite().close(handle); }
    static void finalize(sqlite3_stmt* stmt) { sqlite().finalize(stmt); }
    std::mutex lock_;
    std::optional<Location> location_;
    std::unique_ptr<sqlite3, decltype(&close)> database_{nullptr, close};
    std::unique_ptr<sqlite3_stmt, decltype(&finalize)> version_{nullptr, finalize};
    uint64_t generation_ = 0;
    sqlite3_int64 observedVersion_ = -1;

    sqlite3_int64 bind(const std::filesystem::path& storage, GitScope scope) {
        auto location = locate(storage, scope);
        if (location_ && location_->sameFiles(location)) {
            const auto observed = version();
            // Ordinary SQLite commits do not replace the binding. If only the
            // file stamp moved, reopen to avoid reusing externally edited pages.
            if (observed != observedVersion_ || location.files == location_->files) {
                observedVersion_ = observed;
                location_ = std::move(location);
                return observed;
            }
        }
        location_.reset();
        version_.reset();
        database_.reset();
        sqlite3* handle = nullptr;
        const auto opened = sqlite().open_v2(location.file.u8string().c_str(), &handle, 1 /* SQLITE_OPEN_READONLY */, nullptr);
        database_.reset(handle);
        if (opened != SQLITE_OK) gitControlSqlFailure(handle, opened);
        const auto configured = sqlite().exec(handle, "PRAGMA cache_size=-64", nullptr, nullptr, nullptr);
        if (configured != SQLITE_OK) gitControlSqlFailure(handle, configured);
        sqlite3_stmt* statement = nullptr;
        const auto prepared = sqlite().prepare_v2(handle, "PRAGMA data_version", -1, &statement, nullptr);
        version_.reset(statement);
        if (prepared != SQLITE_OK) gitControlSqlFailure(handle, prepared);
        observedVersion_ = version(); // The first read may create WAL sidecars.
        auto attached = locate(storage, scope);
        if (attached.files[0].identity != location.files[0].identity || attached.omp != location.omp ||
            attached.storage != location.storage)
            fail(Code::stale, "Git protection control database changed while opening");
        for (size_t i = 1; i < location.files.size(); ++i) {
            if (location.files[i].identity.second && location.files[i].identity != attached.files[i].identity)
                fail(Code::stale, "Git protection control sidecar changed while opening");
        }
        location_ = std::move(attached);
        ++generation_;
        return observedVersion_;
    }

    sqlite3_int64 version() {
        const auto step = sqlite().step(version_.get());
        const auto value = step == SQLITE_ROW ? sqlite().column_int64(version_.get(), 0) : -1;
        sqlite().reset(version_.get()); // No reader snapshot may survive a call.
        if (step != SQLITE_ROW) gitControlSqlFailure(database_.get(), step);
        return value;
    }

    sqlite3_int64 finish(const std::filesystem::path& storage, GitScope scope) {
        const auto observed = version();
        auto location = locate(storage, scope);
        if (!location_->sameFiles(location))
            fail(Code::stale, "Git protection control database changed during source verification");
        if (observed != observedVersion_) {
            observedVersion_ = observed;
            location_ = std::move(location);
        }
        return observed;
    }

public:
    struct Revision { uint64_t generation; sqlite3_int64 version; bool accepted; };

    std::pair<GitDeltaAuthority, Revision> read(const std::filesystem::path& storage, GitScope scope,
                                                const std::string& pin, const std::string& commit, bool issuance,
                                                sqlite3_int64 owner = 0) {
        const std::lock_guard guard(lock_);
        const auto before = bind(storage, scope);
        auto result = gitDeltaAuthority(database_.get(), storage.parent_path().parent_path(), scope, pin, commit, issuance,
            location_->files[0].identity, owner);
        const auto after = finish(storage, scope);
        const auto accepted = result.accepted;
        return {std::move(result), {generation_, before == after ? after : -1, accepted}};
    }

    bool current(const std::filesystem::path& storage, GitScope scope, const std::string& pin,
                 const std::string& commit, bool issuance, const GitDeltaAuthority& proof, Revision& revision) {
        const std::lock_guard guard(lock_);
        const auto before = bind(storage, scope);
        if (revision.generation == generation_ && revision.version == before && (!issuance || revision.accepted)) return true;
        if (location_->files[0].identity != proof.control) return false;
        const auto row = gitDeltaAuthority(database_.get(), storage.parent_path().parent_path(), scope, pin, commit, issuance,
            location_->files[0].identity, proof.owner);
        const auto after = finish(storage, scope);
        if (!(row == proof)) return false;
        revision = {generation_, before == after ? after : -1, row.accepted};
        return true;
    }
};

} // namespace workspace::detail
