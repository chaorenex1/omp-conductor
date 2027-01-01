#pragma once

#include <optional>
#include "core-sqlite.hpp"

namespace workspace::detail {

inline constexpr int contentCatalogVersion = 1;
inline constexpr int managedContentCatalogId = 0x4f4d5044; // OMPD
struct ContentSchemaItem { const char* name; const char* sql; };

// Matches object-schema.ts, including the legacy source tables now required by
// v1 and the physical full_kind column that fences older readers and writers.
inline constexpr ContentSchemaItem contentCatalogSchema[] = {
    {"content_objects", "CREATE TABLE content_objects("
        "id INTEGER PRIMARY KEY, digest TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, full_kind INTEGER NOT NULL, body BLOB, "
        "CHECK(size>=0 AND ((full_kind=0 AND body IS NULL) OR (full_kind=1 AND typeof(body)='blob' AND length(body)=size))))"},
    {"retained_content_sources", "CREATE TABLE retained_content_sources("
        "id TEXT PRIMARY KEY CHECK(length(id)=64 AND id NOT GLOB '*[^0-9a-f]*'), "
        "byte_length INTEGER NOT NULL CHECK(typeof(byte_length)='integer' AND byte_length BETWEEN 1 AND 262144), "
        "kind TEXT NOT NULL CHECK(kind='git-loose'), "
        "snapshot_id TEXT NOT NULL CHECK(length(snapshot_id)=64 AND snapshot_id NOT GLOB '*[^0-9a-f]*'), "
        "object_format TEXT NOT NULL CHECK(object_format IN ('sha1','sha256')), "
        "object_id TEXT NOT NULL CHECK(length(object_id)=CASE object_format WHEN 'sha1' THEN 40 ELSE 64 END AND object_id NOT GLOB '*[^0-9a-f]*'), "
        "byte_semantics TEXT NOT NULL CHECK(byte_semantics='git-blob-raw'), "
        "compressed_bytes BLOB NOT NULL CHECK(typeof(compressed_bytes)='blob' AND length(compressed_bytes)>0 AND length(compressed_bytes)<byte_length)"
        ") WITHOUT ROWID"},
    {"retained_content_sources_retire", "CREATE TRIGGER retained_content_sources_retire AFTER INSERT ON content_objects BEGIN "
        "DELETE FROM retained_content_sources WHERE id=NEW.digest; END"},
    {"retained_content_sources_retire_update", "CREATE TRIGGER retained_content_sources_retire_update AFTER UPDATE OF digest ON content_objects "
        "WHEN OLD.digest != NEW.digest BEGIN DELETE FROM retained_content_sources WHERE id=NEW.digest; END"},
    {"git_blob_sources", "CREATE TABLE git_blob_sources("
        "digest TEXT PRIMARY KEY, size INTEGER NOT NULL, oid TEXT NOT NULL, object_format TEXT NOT NULL, "
        "common_dir TEXT NOT NULL, common_identity TEXT NOT NULL, verification TEXT NOT NULL) WITHOUT ROWID"},
    {"git_blob_sources_oid", "CREATE UNIQUE INDEX git_blob_sources_oid ON git_blob_sources(common_dir,common_identity,object_format,oid)"},
    {"content_deltas", "CREATE TABLE content_deltas("
        "digest TEXT PRIMARY KEY CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'), "
        "size INTEGER NOT NULL CHECK(typeof(size)='integer' AND size BETWEEN 262145 AND 9007199254740991), "
        "version INTEGER NOT NULL CHECK(version=1), "
        "base_kind INTEGER NOT NULL CHECK(base_kind IN(0,1)), "
        "base_digest TEXT NOT NULL CHECK(length(base_digest)=64 AND base_digest NOT GLOB '*[^0-9a-f]*' AND base_digest<>digest), "
        "base_size INTEGER NOT NULL CHECK(typeof(base_size)='integer' AND base_size BETWEEN 262145 AND 9007199254740991), "
        "visible INTEGER NOT NULL CHECK(typeof(visible)='integer' AND visible BETWEEN 1 AND min(size,base_size)), "
        "git_pin TEXT NOT NULL, git_commit TEXT NOT NULL, git_oid TEXT NOT NULL, "
        "ranges BLOB NOT NULL CHECK(typeof(ranges)='blob' AND length(ranges)<=200704 AND length(ranges)%49=0), "
        "seal TEXT NOT NULL CHECK(length(seal)=64 AND seal NOT GLOB '*[^0-9a-f]*'), "
        "CHECK((base_kind=0 AND git_pin='' AND git_commit='' AND git_oid='') OR "
        "(base_kind=1 AND length(git_pin)=36 AND length(git_commit) IN(40,64) AND length(git_oid)=length(git_commit)))"
        ") WITHOUT ROWID"},
    {"content_delta_pins", "CREATE INDEX content_delta_pins ON content_deltas(git_pin)"},
    {"full_not_delta", "CREATE TRIGGER full_not_delta BEFORE INSERT ON content_objects "
        "WHEN EXISTS(SELECT 1 FROM content_deltas WHERE digest=NEW.digest) BEGIN SELECT RAISE(ABORT,'Conflicting content delta'); END"},
    {"delta_not_full", "CREATE TRIGGER delta_not_full BEFORE INSERT ON content_deltas "
        "WHEN EXISTS(SELECT 1 FROM content_objects WHERE digest=NEW.digest) BEGIN SELECT RAISE(ABORT,'Conflicting full object'); END"},
    {"full_digest_immutable", "CREATE TRIGGER full_digest_immutable BEFORE UPDATE OF digest ON content_objects "
        "WHEN NEW.digest<>OLD.digest BEGIN SELECT RAISE(ABORT,'Immutable content digest'); END"},
    {"delta_digest_immutable", "CREATE TRIGGER delta_digest_immutable BEFORE UPDATE OF digest ON content_deltas "
        "WHEN NEW.digest<>OLD.digest BEGIN SELECT RAISE(ABORT,'Immutable content digest'); END"},
};

// Call inside the owner's fresh-store transaction. Existing stores have a
// separate upgrade/admission flow in the host, never opportunistic DDL here.
template<class Command> void createContentCatalogSchema(Command command) {
    for (const auto& item : contentCatalogSchema) command(item.sql);
    command("PRAGMA user_version=1");
}

inline std::string normalizedContentSchemaSql(std::string_view sql) {
    std::string normalized;
    normalized.reserve(sql.size());
    for (size_t i = 0; i < sql.size(); ++i) {
        const auto c = sql[i];
        if (c == '"') {
            // ALTER TABLE may quote the renamed column; new schema objects
            // must otherwise match the same DDL as object-schema.ts.
            const auto rest = sql.substr(i);
            if (rest.substr(0, 11) == "\"full_kind\"") { normalized += "full_kind"; i += 10; continue; }
            if (rest.substr(0, 6) == "\"kind\"") { normalized += "kind"; i += 5; continue; }
        }
        if (c != ' ' && !(c >= '\t' && c <= '\r')) normalized += c;
    }
    return normalized;
}

// The sqlite_master name also works with older system SQLite on Windows.
inline void assertContentCatalogSchema(sqlite3* db, std::optional<int> expectedApplicationId = {}) {
    static constexpr const char* message = "unsupported or incomplete workspace content catalog schema: objects.db";
    const auto query = [&](const char* sql) {
        sqlite3_stmt* raw = nullptr;
        const auto result = sqlite().prepare_v2(db, sql, -1, &raw, nullptr);
        std::unique_ptr<sqlite3_stmt, decltype(sqlite().finalize)> statement(raw, sqlite().finalize);
        if (result != SQLITE_OK) fail(Code::corrupt, message);
        return statement;
    };
    {
        const auto marker = query("PRAGMA user_version");
        if (sqlite().step(marker.get()) != SQLITE_ROW || sqlite().column_int64(marker.get(), 0) != contentCatalogVersion)
            fail(Code::corrupt, message);
    }
    {
        const auto marker = query("PRAGMA application_id");
        if (sqlite().step(marker.get()) != SQLITE_ROW) fail(Code::corrupt, message);
        const auto id = sqlite().column_int64(marker.get(), 0);
        if (id != 0 && id != managedContentCatalogId) fail(Code::corrupt, message);
        if (expectedApplicationId && id != *expectedApplicationId)
            fail(Code::corrupt, "workspace object catalog does not match its project ownership: objects.db");
    }
    {
        const auto schema = query("SELECT sql FROM sqlite_master WHERE name=?1");
        for (const auto& item : contentCatalogSchema) {
            if (sqlite().bind_text(schema.get(), 1, item.name, -1, nullptr) != SQLITE_OK ||
                sqlite().step(schema.get()) != SQLITE_ROW || sqlite().column_type(schema.get(), 0) != SQLITE_TEXT)
                fail(Code::corrupt, message);
            const auto* text = reinterpret_cast<const char*>(sqlite().column_text(schema.get(), 0));
            const auto expected = std::string_view(item.sql);
            if (!text || normalizedContentSchemaSql(text) != normalizedContentSchemaSql(expected) ||
                sqlite().step(schema.get()) != SQLITE_DONE || sqlite().reset(schema.get()) != SQLITE_OK)
                fail(Code::corrupt, message);
        }
    }
}

} // namespace workspace::detail
