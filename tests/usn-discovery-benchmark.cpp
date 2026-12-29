// From an x64 MSVC developer prompt, with outputs directed to a disposable build directory:
// cl /nologo /std:c++17 /EHsc /W4 /O2 /Fo"%TEMP%\usn-discovery-benchmark.obj" /Fe"%TEMP%\usn-discovery-benchmark.exe" tests\usn-discovery-benchmark.cpp
// Run unelevated: usn-discovery-benchmark.exe [--count 20000]. The count includes the five workload files.
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <winioctl.h>
#include <algorithm>
#include <array>
#include <charconv>
#include <chrono>
#include <cstddef>
#include <cstring>
#include <filesystem>
#include <iostream>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>

#pragma comment(lib, "advapi32.lib")

#ifndef FSCTL_READ_UNPRIVILEGED_USN_JOURNAL
#define FSCTL_READ_UNPRIVILEGED_USN_JOURNAL CTL_CODE(FILE_DEVICE_FILE_SYSTEM, 234, METHOD_NEITHER, FILE_ANY_ACCESS)
#endif

namespace {
namespace fs = std::filesystem;
using Clock = std::chrono::steady_clock;
using Paths = std::set<std::wstring>;
using FileId = ULONGLONG;
constexpr DWORD sharing = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
constexpr DWORD idleMs = 30, watchLimitMs = 500, cancelLimitMs = 1000;
constexpr FILETIME seededTime{0xB6A78000, 0x01D9AA40};
constexpr wchar_t editPath[] = L"edit.txt", renameFrom[] = L"nested\\shard-0\\rename.txt", renameTo[] = L"nested\\renamed.txt";
constexpr wchar_t replacePath[] = L"replace.txt", stagingPath[] = L"stage.txt", deletePath[] = L"delete.txt";
constexpr wchar_t newPath[] = L"nested\\shard-0\\new.txt";
constexpr char queryApi[] = "FSCTL_QUERY_USN_JOURNAL";
constexpr char readApi[] = "FSCTL_READ_UNPRIVILEGED_USN_JOURNAL";

struct Error { const char* api; DWORD code; };
void check(bool ok, const char* api) { if (!ok) throw Error{api, GetLastError()}; }
void require(bool ok, const char* condition) { if (!ok) throw Error{condition, ERROR_INVALID_DATA}; }
double elapsed(Clock::time_point begin) { return std::chrono::duration<double, std::milli>(Clock::now() - begin).count(); }

struct Handle {
  HANDLE value = INVALID_HANDLE_VALUE;
  explicit Handle(HANDLE handle = INVALID_HANDLE_VALUE) : value(handle) {}
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  Handle(Handle&& other) noexcept : value(std::exchange(other.value, INVALID_HANDLE_VALUE)) {}
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
  explicit operator bool() const { return value && value != INVALID_HANDLE_VALUE; }
};

Handle open(const fs::path& path, DWORD access, DWORD disposition = OPEN_EXISTING,
            DWORD flags = FILE_FLAG_OPEN_REPARSE_POINT, DWORD share = sharing) {
  Handle file(CreateFileW(path.c_str(), access, share, nullptr, disposition, flags, nullptr));
  check(static_cast<bool>(file), "CreateFileW");
  return file;
}

struct TempDir {
  fs::path path;
  TempDir() {
    const auto base = fs::temp_directory_path();
    for (unsigned i = 0; i != 16; ++i) {
      path = base / (L"omp-usn-" + std::to_wstring(GetCurrentProcessId()) + L"-" +
                     std::to_wstring(GetTickCount64()) + L"-" + std::to_wstring(i));
      if (CreateDirectoryW(path.c_str(), nullptr)) return;
      if (const auto code = GetLastError(); code != ERROR_ALREADY_EXISTS) throw Error{"CreateDirectoryW", code};
    }
    throw Error{"CreateDirectoryW", ERROR_ALREADY_EXISTS};
  }
  void clean() {
    std::error_code error;
    fs::remove_all(path, error);
    if (error) throw Error{"remove_fixture", static_cast<DWORD>(error.value())};
    path.clear();
  }
  ~TempDir() {
    if (path.empty()) return;
    try { clean(); }
    catch (const Error& error) {
      std::cout << "{\"type\":\"failure\",\"api\":\"" << error.api << "\",\"error\":" << error.code << "}\n";
    }
  }
};

BY_HANDLE_FILE_INFORMATION info(HANDLE file) {
  BY_HANDLE_FILE_INFORMATION result{};
  check(GetFileInformationByHandle(file, &result), "GetFileInformationByHandle");
  return result;
}
FileId id(const BY_HANDLE_FILE_INFORMATION& meta) {
  return (static_cast<FileId>(meta.nFileIndexHigh) << 32) | meta.nFileIndexLow;
}
void put(const fs::path& path, std::string_view value, DWORD disposition) {
  const auto file = open(path, GENERIC_WRITE, disposition);
  DWORD written = 0;
  check(WriteFile(file.value, value.data(), static_cast<DWORD>(value.size()), &written, nullptr), "WriteFile");
  require(written == value.size(), "short_fixture_write");
}
void stamp(const fs::path& path) {
  const auto file = open(path, FILE_WRITE_ATTRIBUTES);
  check(SetFileTime(file.value, nullptr, nullptr, &seededTime), "SetFileTime");
}

struct Entry { FileId file; FILETIME time; std::string bytes; };
using Image = std::map<std::wstring, Entry, std::less<>>;
using Contents = std::map<std::wstring, std::string>;
using Patch = std::map<std::wstring, std::optional<Entry>, std::less<>>;
bool equal(const Entry& a, const Entry& b) {
  return a.file == b.file && a.bytes == b.bytes && CompareFileTime(&a.time, &b.time) == 0;
}
Entry readEntry(const fs::path& path, DWORD volume, size_t& bytesRead, std::optional<FileId> expectedId = {}) {
  const auto file = open(path, GENERIC_READ, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ);
  const auto meta = info(file.value);
  require(meta.dwVolumeSerialNumber == volume && meta.nFileSizeHigh == 0 && meta.nFileSizeLow <= 4096 &&
    !(meta.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)), "unexpected_fixture_file");
  if (expectedId) require(id(meta) == *expectedId, "candidate_identity_changed");
  std::string content(meta.nFileSizeLow, '\0');
  DWORD read = 0;
  check(ReadFile(file.value, content.data(), meta.nFileSizeLow, &read, nullptr), "ReadFile");
  require(read == meta.nFileSizeLow, "short_fixture_read");
  if (expectedId) {
    const auto after = info(file.value);
    require(id(after) == *expectedId && after.nFileSizeHigh == 0 && after.nFileSizeLow == read &&
      CompareFileTime(&meta.ftLastWriteTime, &after.ftLastWriteTime) == 0, "candidate_changed_during_read");
  }
  bytesRead += read;
  return {id(meta), meta.ftLastWriteTime, std::move(content)};
}

Image scan(const fs::path& root, DWORD volume, size_t& bytesRead) {
  Image image;
  for (const auto& entry : fs::recursive_directory_iterator(root)) {
    const auto attrs = GetFileAttributesW(entry.path().c_str());
    check(attrs != INVALID_FILE_ATTRIBUTES, "GetFileAttributesW");
    require(!(attrs & FILE_ATTRIBUTE_REPARSE_POINT), "fixture_reparse_point");
    if (!(attrs & FILE_ATTRIBUTE_DIRECTORY)) {
      image.emplace(entry.path().lexically_relative(root).native(), readEntry(entry.path(), volume, bytesRead));
    }
  }
  return image;
}
void verifyBytes(const Image& image, const Contents& expected) {
  require(image.size() == expected.size(), "unexpected_fixture_file_count");
  for (const auto& [path, bytes] : expected) {
    const auto entry = image.find(path);
    require(entry != image.end() && entry->second.bytes == bytes, "incorrect_fixture_bytes");
  }
}
Paths delta(const Image& before, const Image& after) {
  Paths changed;
  for (const auto& [path, old] : before) {
    const auto found = after.find(path);
    if (found == after.end() || !equal(old, found->second)) changed.insert(path);
  }
  for (const auto& [path, entry] : after) if (!before.count(path)) changed.insert(path);
  return changed;
}

std::wstring_view parentOf(std::wstring_view path) {
  const auto slash = path.rfind(L'\\');
  return slash == std::wstring_view::npos ? std::wstring_view{} : path.substr(0, slash);
}

struct Saved {
  using PathRefs = std::set<std::wstring_view>;
  struct Folder { std::wstring path; PathRefs children; };
  Image image;
  std::map<FileId, PathRefs> files;
  std::map<FileId, Folder> directories;
  std::map<std::wstring, FileId, std::less<>> directoryIds;

  void addDirectory(FileId file, std::wstring path) {
    require(directoryIds.emplace(path, file).second && directories.emplace(file, Folder{std::move(path), {}}).second,
      "duplicate_directory_identity");
  }
  Folder& parent(std::wstring_view path) {
    const auto found = directoryIds.find(parentOf(path));
    require(found != directoryIds.end(), "unmapped_candidate_parent");
    return directories.at(found->second);
  }
  void index(const Image::value_type& entry) {
    files[entry.second.file].insert(entry.first);
    parent(entry.first).children.insert(entry.first);
  }
  void reset(Image&& next) {
    files.clear();
    for (auto& directory : directories) directory.second.children.clear();
    image = std::move(next);
    for (const auto& entry : image) index(entry);
  }
  void apply(Patch&& patch) {
    while (!patch.empty()) {
      auto change = patch.extract(patch.begin());
      const auto old = image.find(change.key());
      if (old != image.end()) {
        auto aliases = files.find(old->second.file);
        aliases->second.erase(old->first);
        if (aliases->second.empty()) files.erase(aliases);
        parent(old->first).children.erase(old->first);
        image.erase(old);
      }
      if (change.mapped()) index(*image.emplace(std::move(change.key()), std::move(*change.mapped())).first);
    }
  }
};

struct Watch {
  struct Request {
    Handle event{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
    OVERLAPPED overlapped{};
    alignas(DWORD) std::array<unsigned char, 64 * 1024> buffer;
  };
  Handle directory;
  std::unique_ptr<Request> io = std::make_unique<Request>();
  bool pending = false;
  explicit Watch(const fs::path& root)
    : directory(open(root, FILE_LIST_DIRECTORY, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED)) {
    check(static_cast<bool>(io->event), "CreateEventW");
  }
  void arm() {
    check(ResetEvent(io->event.value), "ResetEvent");
    io->overlapped = {};
    io->overlapped.hEvent = io->event.value;
    if (!ReadDirectoryChangesW(directory.value, io->buffer.data(), static_cast<DWORD>(io->buffer.size()), TRUE,
      FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME | FILE_NOTIFY_CHANGE_SIZE |
      FILE_NOTIFY_CHANGE_LAST_WRITE | FILE_NOTIFY_CHANGE_CREATION, nullptr, &io->overlapped, nullptr)) {
      const auto code = GetLastError();
      if (code != ERROR_IO_PENDING) throw Error{"ReadDirectoryChangesW", code};
    }
    pending = true;
  }
  void receive(Paths& paths, size_t& records, const Paths& expected, Clock::time_point begin, double& firstMs) {
    const DWORD limit = expected.empty() ? idleMs : watchLimitMs;
    for (;;) {
      const double spent = elapsed(begin);
      if (spent >= limit) return;
      const DWORD remaining = static_cast<DWORD>(limit - spent) + 1;
      DWORD read = 0;
      if (!GetOverlappedResultEx(directory.value, &io->overlapped, &read, remaining, FALSE)) {
        const auto code = GetLastError();
        if (code == WAIT_TIMEOUT || code == ERROR_IO_INCOMPLETE) return;
        pending = false;
        throw Error{"GetOverlappedResultEx", code};
      }
      pending = false;
      if (!read) throw Error{"ReadDirectoryChangesW", ERROR_NOTIFY_ENUM_DIR};
      require(read <= io->buffer.size(), "invalid_notify_size");
      if (firstMs < 0) firstMs = elapsed(begin);
      constexpr size_t header = offsetof(FILE_NOTIFY_INFORMATION, FileName);
      for (size_t offset = 0;;) {
        require(read - offset >= header, "truncated_notify_record");
        DWORD next = 0, nameBytes = 0;
        const auto* record = io->buffer.data() + offset;
        std::memcpy(&next, record, sizeof(next));
        std::memcpy(&nameBytes, record + offsetof(FILE_NOTIFY_INFORMATION, FileNameLength), sizeof(nameBytes));
        require(nameBytes && nameBytes % sizeof(wchar_t) == 0 && nameBytes <= read - offset - header,
                "invalid_notify_name");
        std::wstring name(nameBytes / sizeof(wchar_t), L'\0');
        std::memcpy(name.data(), record + header, nameBytes);
        paths.insert(std::move(name));
        ++records;
        if (!next) break;
        require(next >= header + nameBytes && next < read - offset, "invalid_notify_offset");
        offset += next;
      }
      if (!expected.empty() && std::includes(paths.begin(), paths.end(), expected.begin(), expected.end())) return;
      arm();
    }
  }
  DWORD stop() noexcept {
    if (!pending) return ERROR_SUCCESS;
    CancelIoEx(directory.value, &io->overlapped);
    DWORD ignored = 0;
    DWORD error = ERROR_SUCCESS;
    if (!GetOverlappedResultEx(directory.value, &io->overlapped, &ignored, cancelLimitMs, FALSE)) error = GetLastError();
    pending = false;
    // Cancellation can remain outstanding; keep its buffer and event valid until process exit.
    if (error == WAIT_TIMEOUT || error == ERROR_IO_INCOMPLETE) io.release();
    return error == ERROR_OPERATION_ABORTED ? ERROR_SUCCESS : error;
  }
  ~Watch() { stop(); }
};

USN_JOURNAL_DATA_V0 query(HANDLE root) {
  USN_JOURNAL_DATA_V0 result{};
  DWORD read = 0;
  check(DeviceIoControl(root, FSCTL_QUERY_USN_JOURNAL, nullptr, 0, &result, sizeof(result), &read, nullptr), queryApi);
  require(read >= sizeof(result), "truncated_journal_query");
  return result;
}

struct Hit { DWORD reasons = 0; std::set<FileId> parents; };
using Hits = std::map<FileId, Hit>;
struct Replay { Hits hits; size_t fixtureRecords = 0, batches = 0; };
constexpr DWORD renameReasons = USN_REASON_RENAME_OLD_NAME | USN_REASON_RENAME_NEW_NAME;
constexpr DWORD namespaceReasons = USN_REASON_FILE_CREATE | USN_REASON_FILE_DELETE | renameReasons |
  USN_REASON_HARD_LINK_CHANGE | USN_REASON_REPARSE_POINT_CHANGE;
constexpr DWORD relevantReasons = namespaceReasons | USN_REASON_DATA_OVERWRITE | USN_REASON_DATA_EXTEND |
  USN_REASON_DATA_TRUNCATION | USN_REASON_BASIC_INFO_CHANGE;
void continuity(const USN_JOURNAL_DATA_V0& begin, const USN_JOURNAL_DATA_V0& end) {
  if (!begin.NextUsn || begin.UsnJournalID != end.UsnJournalID || begin.NextUsn < end.FirstUsn ||
      begin.NextUsn < end.LowestValidUsn || begin.NextUsn > end.NextUsn) throw Error{"journal_continuity", ERROR_JOURNAL_ENTRY_DELETED};
}
void replay(HANDLE root, const USN_JOURNAL_DATA_V0& begin, const USN_JOURNAL_DATA_V0& end,
            const Saved& saved, Replay& result) {
  continuity(begin, end);
  READ_USN_JOURNAL_DATA_V1 request{};
  request.StartUsn = begin.NextUsn;
  request.UsnJournalID = begin.UsnJournalID;
  request.ReasonMask = relevantReasons;
  // This NTFS experiment reads V2 file IDs only, not range-tracking records.
  request.MinMajorVersion = request.MaxMajorVersion = 2;
  alignas(8) std::array<unsigned char, 64 * 1024> buffer;
  for (unsigned batch = 0;; ++batch) {
    if (batch == 128) throw Error{"journal_replay_limit", ERROR_TIMEOUT};
    DWORD read = 0;
    check(DeviceIoControl(root, FSCTL_READ_UNPRIVILEGED_USN_JOURNAL, &request, sizeof(request),
        buffer.data(), static_cast<DWORD>(buffer.size()), &read, nullptr), readApi);
    ++result.batches;
    require(read >= sizeof(USN) && read <= buffer.size(), "invalid_usn_buffer_size");
    USN next = 0;
    std::memcpy(&next, buffer.data(), sizeof(next));
    require(next >= request.StartUsn && (next > request.StartUsn || next >= end.NextUsn), "stalled_usn_cursor");
    for (size_t offset = sizeof(USN); offset < read;) {
      constexpr size_t header = offsetof(USN_RECORD_V2, FileName);
      USN_RECORD_V2 record{};
      require(read - offset >= header, "truncated_usn_record");
      std::memcpy(&record, buffer.data() + offset, header);
      require(record.MajorVersion == 2 && record.RecordLength >= header && record.RecordLength <= read - offset &&
        record.Usn >= request.StartUsn && record.Usn < next, "invalid_usn_record");
      offset += record.RecordLength;
      if (record.Usn < end.NextUsn && (saved.directories.count(record.ParentFileReferenceNumber) ||
          saved.files.count(record.FileReferenceNumber) || saved.directories.count(record.FileReferenceNumber))) {
        // Do not look at names from the volume; only retain IDs that match the fixture.
        auto& hit = result.hits[record.FileReferenceNumber];
        hit.reasons |= record.Reason;
        hit.parents.insert(record.ParentFileReferenceNumber);
        ++result.fixtureRecords;
      }
    }
    if (next >= end.NextUsn) break;
    request.StartUsn = next;
  }
  continuity(begin, query(root));
}

using Names = std::map<std::wstring, FileId, std::less<>>;
Names listParent(HANDLE dir, const std::wstring& folderPath) {
  Names names;
  alignas(8) std::array<unsigned char, 64 * 1024> buffer;
  auto mode = FileIdBothDirectoryRestartInfo;
  for (;;) {
    if (!GetFileInformationByHandleEx(dir, mode, buffer.data(), static_cast<DWORD>(buffer.size()))) {
      const auto code = GetLastError();
      if (code == ERROR_NO_MORE_FILES) return names;
      throw Error{"GetFileInformationByHandleEx(FileIdBothDirectoryInfo)", code};
    }
    mode = FileIdBothDirectoryInfo;
    for (size_t offset = 0;;) {
      constexpr size_t header = offsetof(FILE_ID_BOTH_DIR_INFO, FileName);
      FILE_ID_BOTH_DIR_INFO item{};
      const size_t remaining = buffer.size() - offset;
      require(remaining >= header, "truncated_child_record");
      std::memcpy(&item, buffer.data() + offset, header);
      require(item.FileNameLength && item.FileNameLength % sizeof(wchar_t) == 0 &&
        item.FileNameLength <= remaining - header, "invalid_child_name");
      std::wstring name(item.FileNameLength / sizeof(wchar_t), L'\0');
      std::memcpy(name.data(), buffer.data() + offset + header, item.FileNameLength);
      if (name != L"." && name != L"..") {
        require(name.find_first_of(L"\\/:") == std::wstring::npos && name.find(L'\0') == std::wstring::npos &&
          !(item.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT), "unsafe_child_name_or_type");
        if (!(item.FileAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
          if (!folderPath.empty()) name.insert(0, folderPath + L"\\");
          require(names.emplace(std::move(name), static_cast<FileId>(item.FileId.QuadPart)).second,
            "duplicate_listed_file");
        }
      }
      if (!item.NextEntryOffset) break;
      require(item.NextEntryOffset >= header + item.FileNameLength && item.NextEntryOffset < remaining,
        "invalid_child_offset");
      offset += item.NextEntryOffset;
    }
  }
}

struct Resolution {
  Patch patch;
  size_t candidates = 0, parentsListed = 0, filesListed = 0, filesRead = 0, bytesRead = 0;
};

Resolution resolve(const fs::path& root, DWORD volume, const Saved& saved, const Hits& hits) {
  // A known data-only change is a point read. Namespace changes resolve both ends through immediate parents.
  std::map<std::wstring, std::optional<FileId>, std::less<>> candidates;
  std::set<FileId> parents, located;
  const auto parentId = [&](std::wstring_view path) {
    const auto parent = saved.directoryIds.find(parentOf(path));
    require(parent != saved.directoryIds.end(), "unmapped_candidate_parent");
    return parent->second;
  };
  for (const auto& [file, hit] : hits) {
    if (saved.directories.count(file)) {
      require(!(hit.reasons & namespaceReasons), "directory_namespace_requires_full_scan");
      continue;
    }
    const auto old = saved.files.find(file);
    const bool listNames = old == saved.files.end() || (hit.reasons & namespaceReasons);
    for (const auto parent : hit.parents) {
      require(saved.directories.count(parent) != 0, "journal_parent_requires_full_scan");
      if (listNames) parents.insert(parent);
    }
    if (old != saved.files.end()) {
      for (const auto path : old->second) {
        candidates.emplace(path, file);
        if (listNames) parents.insert(parentId(path));
      }
    }
  }
  std::map<FileId, Handle> openedParents;
  const auto guard = [&](FileId parent) {
    const auto found = openedParents.find(parent);
    if (found != openedParents.end()) return found->second.value;
    const auto& path = saved.directories.at(parent).path;
    auto dir = open(path.empty() ? root : root / path, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
      OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ | FILE_SHARE_WRITE);
    const auto meta = info(dir.value);
    require(meta.dwVolumeSerialNumber == volume && id(meta) == parent &&
      (meta.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) == FILE_ATTRIBUTE_DIRECTORY,
      "candidate_parent_identity_changed");
    return openedParents.emplace(parent, std::move(dir)).first->second.value;
  };
  Resolution result;
  for (const auto parent : parents) {
    const auto& folder = saved.directories.at(parent);
    const auto names = listParent(guard(parent), folder.path);
    ++result.parentsListed;
    result.filesListed += names.size();
    for (const auto path : folder.children) {
      if (!names.count(path)) candidates.insert_or_assign(std::wstring(path), std::nullopt);
    }
    for (const auto& [path, file] : names) {
      const auto old = saved.image.find(path);
      if (hits.count(file)) located.insert(file);
      if (hits.count(file) || candidates.count(path) || old == saved.image.end() || old->second.file != file) {
        candidates.insert_or_assign(path, file);
      }
    }
  }
  for (const auto& [file, hit] : hits) {
    require(saved.files.count(file) || saved.directories.count(file) || located.count(file) ||
      (hit.reasons & USN_REASON_FILE_DELETE), "unlocated_journal_id");
  }
  result.candidates = candidates.size();
  for (const auto& [path, currentId] : candidates) {
    const auto old = saved.image.find(path);
    if (!currentId) {
      if (old != saved.image.end()) result.patch.emplace(path, std::nullopt);
    } else {
      guard(parentId(path));
      auto entry = readEntry(root / path, volume, result.bytesRead, *currentId);
      ++result.filesRead;
      if (old == saved.image.end() || !equal(old->second, entry)) result.patch.emplace(path, std::move(entry));
    }
  }
  return result;
}

bool matchesOracle(const Patch& patch, const Image& after, const Paths& changed) {
  if (patch.size() != changed.size()) return false;
  for (const auto& [path, entry] : patch) {
    if (!changed.count(path)) return false;
    const auto oracle = after.find(path);
    if (entry ? oracle == after.end() || !equal(*entry, oracle->second) : oracle != after.end()) return false;
  }
  return true;
}

struct Phase { const char* name; Paths paths; };
const std::array<Phase, 5> phases{{
  {"no-change", {}}, {"same-size-restored-time", {editPath}}, {"rename", {renameFrom, renameTo}},
  {"replacement-delete", {stagingPath, replacePath, deletePath}}, {"new-file", {newPath}},
}};
void mutate(size_t phase, const fs::path& root, Contents& expected) {
  switch (phase) {
  case 1:
    put(root / editPath, "after!", OPEN_EXISTING);
    stamp(root / editPath);
    expected.at(editPath) = "after!";
    break;
  case 2: {
    check(MoveFileExW((root / renameFrom).c_str(), (root / renameTo).c_str(), 0), "MoveFileExW(rename)");
    auto node = expected.extract(renameFrom);
    node.key() = renameTo;
    expected.insert(std::move(node));
    break;
  }
  case 3:
    check(MoveFileExW((root / stagingPath).c_str(), (root / replacePath).c_str(), MOVEFILE_REPLACE_EXISTING),
      "MoveFileExW(replace)");
    check(DeleteFileW((root / deletePath).c_str()), "DeleteFileW");
    expected.erase(stagingPath);
    expected.erase(deletePath);
    break;
  case 4:
    put(root / newPath, "new file", CREATE_NEW);
    expected.emplace(newPath, "new file");
    break;
  }
}

size_t misses(const Paths& actual, const Paths& expected) {
  size_t count = 0;
  for (const auto& path : expected) if (!actual.count(path)) ++count;
  return count;
}
void errorFields(const Error& error) {
  if (error.api) std::cout << ",\"api\":\"" << error.api << "\",\"error\":" << error.code;
}
bool journalUnavailable(DWORD error) {
  return error == ERROR_ACCESS_DENIED || error == ERROR_PRIVILEGE_NOT_HELD || error == ERROR_INVALID_FUNCTION ||
    error == ERROR_NOT_SUPPORTED || error == ERROR_JOURNAL_NOT_ACTIVE;
}

bool run(const fs::path& root, unsigned count) {
  HANDLE tokenValue = nullptr;
  check(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &tokenValue), "OpenProcessToken");
  Handle token(tokenValue);
  TOKEN_ELEVATION elevation{};
  DWORD size = 0;
  check(GetTokenInformation(token.value, TokenElevation, &elevation, sizeof(elevation), &size), "GetTokenInformation");
  const auto dir = open(root, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, OPEN_EXISTING,
    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ | FILE_SHARE_WRITE);
  const auto meta = info(dir.value);
  wchar_t filesystem[32]{};
  check(GetVolumeInformationByHandleW(dir.value, nullptr, 0, nullptr, nullptr, nullptr, filesystem, 32),
        "GetVolumeInformationByHandleW");
  const bool ntfs = std::wstring_view(filesystem) == L"NTFS";
  const bool eligible = ntfs && !elevation.TokenIsElevated;
  Handle journal;
  Error journalSetup{nullptr, 0};
  if (eligible) {
    try {
      std::array<wchar_t, 32768> volumeRoot;
      check(GetVolumePathNameW(root.c_str(), volumeRoot.data(), static_cast<DWORD>(volumeRoot.size())),
        "GetVolumePathNameW");
      auto volume = open(volumeRoot.data(), FILE_READ_ATTRIBUTES, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS);
      require(info(volume.value).dwVolumeSerialNumber == meta.dwVolumeSerialNumber, "journal_volume_mismatch");
      journal.value = std::exchange(volume.value, INVALID_HANDLE_VALUE);
    } catch (const Error& error) { journalSetup = error; }
  } else {
    journalSetup = {elevation.TokenIsElevated ? "unelevated_token_required" : queryApi, ERROR_NOT_SUPPORTED};
  }
  Saved saved;
  saved.addDirectory(id(meta), L"");
  const auto seedDirectory = [&](std::wstring path) {
    const auto absolute = root / path;
    check(CreateDirectoryW(absolute.c_str(), nullptr), "CreateDirectoryW");
    const auto folder = open(absolute, FILE_READ_ATTRIBUTES, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS);
    const auto childMeta = info(folder.value);
    require(childMeta.dwVolumeSerialNumber == meta.dwVolumeSerialNumber, "fixture_volume_changed");
    saved.addDirectory(id(childMeta), std::move(path));
  };
  seedDirectory(L"nested");
  seedDirectory(L"nested\\shard-0");
  Contents expected{{editPath, "before"}, {renameFrom, "rename"}, {replacePath, "same"}, {stagingPath, "same"},
                    {deletePath, "delete"}};
  for (const auto& [path, bytes] : expected) put(root / path, bytes, CREATE_NEW);
  constexpr unsigned shardSize = 128;
  const auto filler = count - static_cast<unsigned>(expected.size());
  for (unsigned i = 0; i < filler;) {
    const auto shard = L"nested\\shard-" + std::to_wstring(i / shardSize);
    if (i) seedDirectory(shard);
    const auto end = std::min(i + shardSize, filler);
    for (; i < end; ++i) {
      const auto relative = shard + L"\\fixed-" + std::to_wstring(i) + L".txt";
      const auto bytes = "fixed payload " + std::to_string(i);
      put(root / relative, bytes, CREATE_NEW);
      expected.emplace(relative, bytes);
    }
  }
  for (const auto* path : {editPath, replacePath, stagingPath}) stamp(root / path);
  std::cout << "{\"type\":\"environment\",\"os\":\"win32\",\"compiler\":" << _MSC_FULL_VER
    << ",\"pointerBits\":" << sizeof(void*) * 8 << ",\"elevated\":" << (elevation.TokenIsElevated ? "true" : "false")
    << ",\"ntfs\":" << (ntfs ? "true" : "false") << ",\"seededFiles\":" << expected.size()
    << ",\"seededDirectories\":" << saved.directories.size() << ",\"fillerFilesPerShard\":" << shardSize
    << ",\"idleWaitMs\":" << idleMs << ",\"watchLimitMs\":" << watchLimitMs
    << ",\"journalMode\":\"unprivileged-v2-no-names\",\"samplesPerPhase\":1}\n";
  size_t bytesRead = 0;
  saved.reset(scan(root, meta.dwVolumeSerialNumber, bytesRead));
  verifyBytes(saved.image, expected);
  USN_JOURNAL_DATA_V0 checkpoint{};
  auto checkpointError = journalSetup;
  const auto saveCheckpoint = [&] {
    checkpointError = journalSetup;
    if (!checkpointError.api) {
      try { checkpoint = query(journal.value); }
      catch (const Error& error) { checkpointError = error; }
    }
  };
  saveCheckpoint();
  bool ok = true;
  for (size_t i = 0; i < phases.size(); ++i) {
    const auto& phase = phases[i];
    std::unique_ptr<Watch> watch;
    Error watchError{nullptr, 0};
    try { watch = std::make_unique<Watch>(root); watch->arm(); }
    catch (const Error& error) { watchError = error; }

    // The notification sample is a separate comparator: the journal uses only its last verified cursor.
    mutate(i, root, expected);
    const auto mutationEnd = Clock::now();
    Paths hints;
    size_t events = 0;
    double firstMs = -1;
    if (!watchError.api) {
      try { watch->receive(hints, events, phase.paths, mutationEnd, firstMs); }
      catch (const Error& error) { watchError = error; }
    }
    const auto watchMs = elapsed(mutationEnd);
    if (watch) {
      const auto stopped = watch->stop();
      if (stopped) watchError = {"CancelIoEx/GetOverlappedResultEx", stopped};
      watch.reset();
    }

    Replay discovery;
    USN_JOURNAL_DATA_V0 end{}, post{};
    auto journalError = checkpointError;
    const auto replayBegin = Clock::now();
    if (!journalError.api) {
      try {
        end = query(journal.value);
        replay(journal.value, checkpoint, end, saved, discovery);
      } catch (const Error& error) { journalError = error; }
    }
    const auto discoveryMs = elapsed(replayBegin);
    const bool journalSkipped = !discovery.batches && journalError.api && journalUnavailable(journalError.code);
    const auto resolutionBegin = Clock::now();
    Resolution resolved;
    if (!journalError.api) {
      try {
        resolved = resolve(root, meta.dwVolumeSerialNumber, saved, discovery.hits);
        // A further fixture change during resolution invalidates the candidate byte reads.
        post = query(journal.value);
        continuity(end, post);
        if (end.NextUsn != post.NextUsn) {
          Replay tail;
          replay(journal.value, end, post, saved, tail);
          require(tail.hits.empty(), "fixture_changed_during_resolution");
        }
      } catch (const Error& error) { journalError = error; }
    }
    const auto resolutionMs = elapsed(resolutionBegin);

    // This full walk starts only after the journal patch is resolved; it never supplies lookup data to it.
    const auto fullBegin = Clock::now();
    bytesRead = 0;
    auto after = scan(root, meta.dwVolumeSerialNumber, bytesRead);
    const auto& before = saved.image;
    const auto changed = delta(before, after);
    const auto fullMs = elapsed(fullBegin);
    // These checks use the workload's explicit expected state, independent of either change feed.
    verifyBytes(after, expected);
    require(changed == phase.paths, "incorrect_full_comparison");
    if (i == 1) {
      const auto& old = before.at(editPath);
      const auto& edit = after.at(editPath);
      require(old.file == edit.file && old.bytes.size() == edit.bytes.size() && old.bytes != edit.bytes &&
        CompareFileTime(&old.time, &edit.time) == 0, "edit_must_preserve_id_size_and_write_time");
    } else if (i == 2) {
      require(before.at(renameFrom).file == after.at(renameTo).file, "rename_must_preserve_id");
    } else if (i == 3) {
      const auto& old = before.at(replacePath);
      const auto& replacement = after.at(replacePath);
      require(before.at(stagingPath).file == replacement.file && old.file != replacement.file &&
        old.bytes == replacement.bytes && CompareFileTime(&old.time, &replacement.time) == 0,
        "replacement_must_change_id_not_bytes_or_write_time");
    }
    std::cout << "{\"type\":\"sample\",\"phase\":\"" << phase.name
      << "\",\"source\":\"full-comparison\",\"status\":\"verified\",\"ms\":" << fullMs
      << ",\"filesRead\":" << after.size() << ",\"bytesRead\":" << bytesRead << ",\"changedPaths\":" << changed.size() << "}\n";
    const auto watchMisses = misses(hints, changed);
    const bool watchOk = !watchError.api && !watchMisses;
    std::cout << "{\"type\":\"sample\",\"phase\":\"" << phase.name << "\",\"source\":\"ReadDirectoryChangesW\",\"status\":\""
      << (watchOk ? "candidate-hints" : "incomplete") << "\",\"ms\":" << watchMs << ",\"records\":" << events
      << ",\"candidatePaths\":" << hints.size() << ",\"missingExpected\":" << watchMisses;
    if (firstMs >= 0) std::cout << ",\"firstBatchMs\":" << firstMs;
    errorFields(watchError);
    std::cout << "}\n";
    if (!journalError.api && !matchesOracle(resolved.patch, after, changed)) {
      journalError = {"journal_patch_differs_from_full_comparison", ERROR_INVALID_DATA};
    }
    if (!journalError.api) {
      const auto saw = [&](FileId file, DWORD mask) {
        const auto found = discovery.hits.find(file);
        return found != discovery.hits.end() && (found->second.reasons & mask) == mask;
      };
      const bool sawOperation = i == 0 || (i == 1 && saw(before.at(editPath).file, USN_REASON_DATA_OVERWRITE)) ||
        (i == 2 && saw(before.at(renameFrom).file, renameReasons)) ||
        (i == 3 && saw(before.at(stagingPath).file, renameReasons) && saw(before.at(deletePath).file, USN_REASON_FILE_DELETE)) ||
        (i == 4 && saw(after.at(newPath).file, USN_REASON_FILE_CREATE));
      if (!sawOperation) journalError = {"expected_usn_reasons", ERROR_INVALID_DATA};
    }
    std::cout << "{\"type\":\"sample\",\"phase\":\"" << phase.name << "\",\"source\":\"USN\",\"status\":\""
      << (journalSkipped ? "not-executed" : journalError.api ? "incomplete" : "verified-patch") << "\",\"ms\":"
      << discoveryMs + resolutionMs << ",\"discoveryMs\":" << discoveryMs << ",\"resolutionMs\":" << resolutionMs
      << ",\"journalBatches\":" << discovery.batches << ",\"fixtureRecords\":" << discovery.fixtureRecords
      << ",\"candidatePaths\":" << resolved.candidates
      << ",\"changedPaths\":" << resolved.patch.size() << ",\"parentsListed\":" << resolved.parentsListed
      << ",\"filesListed\":" << resolved.filesListed << ",\"filesRead\":" << resolved.filesRead
      << ",\"bytesRead\":" << resolved.bytesRead;
    errorFields(journalError);
    std::cout << "}\n";
    ok = ok && watchOk && (!journalError.api || journalSkipped);
    if (!journalError.api) {
      saved.apply(std::move(resolved.patch));
      checkpoint = post;
    } else {
      saved.reset(std::move(after));
      saveCheckpoint();
    }
  }
  return ok;
}
}  // namespace

int main(int argc, char** argv) {
  try {
    unsigned count = 37;
    if (argc != 1) {
      if (argc != 3 || std::string_view(argv[1]) != "--count") throw Error{"usage: --count 5..20000", ERROR_INVALID_PARAMETER};
      const auto* end = argv[2] + std::strlen(argv[2]);
      const auto parsed = std::from_chars(argv[2], end, count);
      if (parsed.ptr != end || parsed.ec != std::errc{} || count < 5 || count > 20000) {
        throw Error{"usage: --count 5..20000", ERROR_INVALID_PARAMETER};
      }
    }
    TempDir fixture;
    const bool ok = run(fixture.path, count);
    fixture.clean();
    return ok ? 0 : 1;
  } catch (const Error& error) {
    std::cout << "{\"type\":\"failure\",\"api\":\"" << error.api << "\",\"error\":" << error.code << "}\n";
  } catch (const fs::filesystem_error& error) {
    std::cout << "{\"type\":\"failure\",\"api\":\"filesystem\",\"error\":" << error.code().value() << "}\n";
  } catch (...) {
    std::cout << "{\"type\":\"failure\",\"api\":\"unexpected_exception\"}\n";
  }
  return 1;
}
