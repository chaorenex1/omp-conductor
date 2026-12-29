#pragma once

#ifndef _WIN32
#include <sqlite3.h>
#endif

namespace workspace::detail {

// Windows uses the OS copy, not a DLL resolved through the project or PATH.
#ifdef _WIN32
struct sqlite3;
struct sqlite3_stmt;
struct sqlite3_blob;
using sqlite3_int64 = int64_t;
using SqlDestructor = void(__cdecl*)(void*);
using SqlCallback = int(__cdecl*)(void*, int, char**, char**);
inline constexpr int SQLITE_OK = 0, SQLITE_ERROR = 1, SQLITE_CORRUPT = 11, SQLITE_NOTADB = 26;
inline constexpr int SQLITE_BUSY = 5, SQLITE_LOCKED = 6, SQLITE_INTERRUPT = 9;
inline constexpr int SQLITE_CHECKPOINT_PASSIVE = 0, SQLITE_CHECKPOINT_TRUNCATE = 3;
inline constexpr int SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE = 1006;
inline constexpr int SQLITE_ROW = 100, SQLITE_DONE = 101, SQLITE_INTEGER = 1, SQLITE_TEXT = 3, SQLITE_BLOB = 4;
inline constexpr int SQLITE_OPEN_READWRITE = 2, SQLITE_OPEN_CREATE = 4;
inline constexpr int SQLITE_DBSTATUS_CACHE_USED = 1, SQLITE_DBSTATUS_SCHEMA_USED = 2, SQLITE_DBSTATUS_STMT_USED = 3;
#else
using ::sqlite3;
using ::sqlite3_stmt;
using ::sqlite3_blob;
using SqlDestructor = sqlite3_destructor_type;
using SqlCallback = int(*)(void*, int, char**, char**);
#endif

#define WORKSPACE_SQLITE_FUNCTIONS(X) \
    X(int, open_v2, (const char*, sqlite3**, int, const char*)) \
    X(int, close, (sqlite3*)) \
    X(int, busy_timeout, (sqlite3*, int)) \
    X(const char*, errmsg, (sqlite3*)) \
    X(int, exec, (sqlite3*, const char*, SqlCallback, void*, char**)) \
    X(int, prepare_v2, (sqlite3*, const char*, int, sqlite3_stmt**, const char**)) \
    X(int, finalize, (sqlite3_stmt*)) \
    X(int, reset, (sqlite3_stmt*)) \
    X(int, bind_text, (sqlite3_stmt*, int, const char*, int, SqlDestructor)) \
    X(int, bind_int64, (sqlite3_stmt*, int, sqlite3_int64)) \
    X(int, bind_blob, (sqlite3_stmt*, int, const void*, int, SqlDestructor)) \
    X(int, step, (sqlite3_stmt*)) \
    X(int, column_type, (sqlite3_stmt*, int)) \
    X(sqlite3_int64, column_int64, (sqlite3_stmt*, int)) \
    X(const unsigned char*, column_text, (sqlite3_stmt*, int)) \
    X(const void*, column_blob, (sqlite3_stmt*, int)) \
    X(int, column_bytes, (sqlite3_stmt*, int)) \
    X(int, get_autocommit, (sqlite3*)) \
    X(int, changes, (sqlite3*)) \
    X(int, db_status, (sqlite3*, int, int*, int*, int)) \
    X(int, blob_open, (sqlite3*, const char*, const char*, const char*, sqlite3_int64, int, sqlite3_blob**)) \
    X(int, blob_close, (sqlite3_blob*)) \
    X(int, blob_read, (sqlite3_blob*, void*, int, int)) \
    X(int, blob_bytes, (sqlite3_blob*))

struct Sqlite {
#ifdef _WIN32
    template<class F> static F load(HMODULE library, const char* name) {
        const auto symbol = GetProcAddress(library, name);
        if (!symbol) fail(Code::io, std::string("Windows system SQLite is missing ") + name);
        return reinterpret_cast<F>(symbol);
    }
    const std::unique_ptr<std::remove_pointer_t<HMODULE>, decltype(&FreeLibrary)> library{
        LoadLibraryExW(L"winsqlite3.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32), FreeLibrary};
    Sqlite() {
        if (!library) systemFailure("loading Windows system SQLite (winsqlite3.dll)");
#define BIND(_, name, args) name = load<decltype(name)>(library.get(), "sqlite3_" #name);
        WORKSPACE_SQLITE_FUNCTIONS(BIND)
#undef BIND
    }
#define DECLARE(result, name, args) result (__cdecl* name) args;
#else
#define DECLARE(result, name, args) static constexpr auto name = &sqlite3_##name;
#endif
    WORKSPACE_SQLITE_FUNCTIONS(DECLARE)
#undef DECLARE
};
#undef WORKSPACE_SQLITE_FUNCTIONS

inline const Sqlite& sqlite() { static const Sqlite api; return api; }

// Only --collect needs these APIs; loading them does not change the mount provider.
#define WORKSPACE_CAPTURE_SQLITE_FUNCTIONS(X) \
    X(sqlite3_int64, last_insert_rowid, (sqlite3*)) \
    X(int, bind_null, (sqlite3_stmt*, int)) \
    X(int, clear_bindings, (sqlite3_stmt*)) \
    X(int, db_config, (sqlite3*, int, ...)) \
    X(void, progress_handler, (sqlite3*, int, int(*)(void*), void*)) \
    X(void*, wal_hook, (sqlite3*, int(*)(void*, sqlite3*, const char*, int), void*)) \
    X(int, wal_checkpoint_v2, (sqlite3*, const char*, int, int*, int*))

struct CaptureSqlite {
#ifdef _WIN32
    CaptureSqlite() {
        const auto library = sqlite().library.get();
#define BIND(_, name, args) name = Sqlite::load<decltype(name)>(library, "sqlite3_" #name);
        WORKSPACE_CAPTURE_SQLITE_FUNCTIONS(BIND)
#undef BIND
    }
#define DECLARE(result, name, args) result (__cdecl* name) args;
#else
#define DECLARE(result, name, args) static constexpr auto name = &sqlite3_##name;
#endif
    WORKSPACE_CAPTURE_SQLITE_FUNCTIONS(DECLARE)
#undef DECLARE
};
#undef WORKSPACE_CAPTURE_SQLITE_FUNCTIONS

inline const CaptureSqlite& captureSqlite() { static const CaptureSqlite api; return api; }

} // namespace workspace::detail
