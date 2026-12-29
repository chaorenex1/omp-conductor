#pragma once

#include <windows.h>
#include <winioctl.h>
#include <winternl.h>
#include <algorithm>
#include <array>
#include <charconv>
#include <cstddef>
#include <cstring>
#include <map>
#include <memory>
#include <set>

#ifndef FSCTL_READ_UNPRIVILEGED_USN_JOURNAL
#define FSCTL_READ_UNPRIVILEGED_USN_JOURNAL CTL_CODE(FILE_DEVICE_FILE_SYSTEM, 234, METHOD_NEITHER, FILE_ANY_ACCESS)
#endif

namespace discovery {
namespace {

#ifdef __MINGW32__
// These versioned USN wire layouts are missing from the MinGW SDK.
using USN_JOURNAL_DATA_V0 = USN_JOURNAL_DATA;
using USN_RECORD_V2 = USN_RECORD;

struct USN_JOURNAL_DATA_V2 {
    DWORDLONG UsnJournalID;
    USN FirstUsn, NextUsn, LowestValidUsn, MaxUsn;
    DWORDLONG MaximumSize, AllocationDelta;
    WORD MinSupportedMajorVersion, MaxSupportedMajorVersion;
    DWORD Flags;
    DWORDLONG RangeTrackChunkSize;
    LONGLONG RangeTrackFileSizeThreshold;
};

struct READ_USN_JOURNAL_DATA_V1 {
    USN StartUsn;
    DWORD ReasonMask, ReturnOnlyOnClose;
    DWORDLONG Timeout, BytesToWaitFor, UsnJournalID;
    WORD MinMajorVersion, MaxMajorVersion;
};

struct USN_RECORD_COMMON_HEADER {
    DWORD RecordLength;
    WORD MajorVersion, MinorVersion;
};

struct USN_RECORD_V3 {
    DWORD RecordLength;
    WORD MajorVersion, MinorVersion;
    FILE_ID_128 FileReferenceNumber, ParentFileReferenceNumber;
    USN Usn;
    LARGE_INTEGER TimeStamp;
    DWORD Reason, SourceInfo, SecurityId, FileAttributes;
    WORD FileNameLength, FileNameOffset;
    WCHAR FileName[1];
};

static_assert(sizeof(USN_JOURNAL_DATA_V0) == 56 && sizeof(USN_JOURNAL_DATA_V2) == 80);
static_assert(sizeof(READ_USN_JOURNAL_DATA_V1) == 48 && sizeof(USN_RECORD_COMMON_HEADER) == 8);
static_assert(offsetof(USN_RECORD_V2, FileName) == 60 && offsetof(USN_RECORD_V3, FileName) == 76);
#endif

using FileId = uint64_t;
constexpr DWORD shareAll = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
constexpr DWORD directoryFlags = FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT;
constexpr DWORD nameReasons = USN_REASON_FILE_CREATE | USN_REASON_FILE_DELETE | USN_REASON_RENAME_OLD_NAME |
    USN_REASON_RENAME_NEW_NAME | USN_REASON_REPARSE_POINT_CHANGE | USN_REASON_HARD_LINK_CHANGE;
constexpr DWORD writeReasons = USN_REASON_DATA_OVERWRITE | USN_REASON_DATA_EXTEND | USN_REASON_DATA_TRUNCATION;
constexpr DWORD watchedReasons = nameReasons | writeReasons | USN_REASON_BASIC_INFO_CHANGE |
    USN_REASON_SECURITY_CHANGE | USN_REASON_CLOSE;
constexpr size_t ioBytes = 64 * 1024;
constexpr DWORD journalIntervalMs = 1000;
constexpr unsigned fenceNotifyBatches = 64;

struct WinHandle {
    HANDLE value;
    explicit WinHandle(HANDLE handle = INVALID_HANDLE_VALUE) : value(handle) {}
    ~WinHandle() { if (*this) CloseHandle(value); }
    WinHandle(const WinHandle&) = delete;
    WinHandle& operator=(const WinHandle&) = delete;
    explicit operator bool() const { return value && value != INVALID_HANDLE_VALUE; }
};

std::wstring widePath(std::string_view path) {
    if (path.empty() || path.size() > 4 * 32767) return {};
    const auto size = static_cast<int>(path.size());
    const auto chars = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path.data(), size, nullptr, 0);
    if (!chars || chars >= 32767) return {};
    std::wstring result(static_cast<size_t>(chars), L'\0');
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path.data(), size, result.data(), chars) != chars ||
        result.find(L'\0') != result.npos) return {};
    std::replace(result.begin(), result.end(), L'/', L'\\');
    if (result.compare(0, 4, L"\\\\?\\") == 0) return result;
    if (result.compare(0, 2, L"\\\\") == 0) return L"\\\\?\\UNC\\" + result.substr(2);
    if (result.size() >= 3 && result[1] == L':' && result[2] == L'\\') return L"\\\\?\\" + result;
    return {};
}

std::string utf8(std::wstring_view text) {
    if (text.empty()) return {};
    const auto size = static_cast<int>(text.size());
    const auto bytes = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(), size, nullptr, 0, nullptr, nullptr);
    if (!bytes) return {};
    std::string result(static_cast<size_t>(bytes), '\0');
    if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(), size, result.data(), bytes, nullptr, nullptr) != bytes)
        return {};
    return result;
}

std::string relativeName(std::wstring_view path) {
    for (size_t start = 0;;) {
        const auto next = path.find(L'\\', start);
        const auto leaf = path.substr(start, next == path.npos ? next : next - start);
        if (leaf.empty() || leaf == L"." || leaf == L".." || leaf.find_first_of(L"/:") != leaf.npos ||
            leaf.find(L'\0') != leaf.npos) return {};
        if (next == path.npos) break;
        start = next + 1;
    }
    auto result = utf8(path);
    std::replace(result.begin(), result.end(), '\\', '/');
    return result;
}

FileId inode(const BY_HANDLE_FILE_INFORMATION& meta) {
    return (static_cast<FileId>(meta.nFileIndexHigh) << 32) | meta.nFileIndexLow;
}

// The collector uses Bun's bigint Stat.dev:ino, not the hex FILE_ID_INFO representation.
std::string identity(DWORD serial, FileId id) {
    return id ? std::to_string(serial) + ':' + std::to_string(id) : std::string{};
}

bool directoryMeta(HANDLE handle, BY_HANDLE_FILE_INFORMATION& meta) {
    return GetFileInformationByHandle(handle, &meta) && inode(meta) &&
        (meta.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) == FILE_ATTRIBUTE_DIRECTORY;
}

std::wstring volumeName(HANDLE handle) {
    std::array<wchar_t, 32768> path;
    const auto count = GetFinalPathNameByHandleW(handle, path.data(), static_cast<DWORD>(path.size()), VOLUME_NAME_GUID);
    return count && count < path.size() ? std::wstring(path.data(), count) : std::wstring{};
}

class WinWatch {
public:
    explicit WinWatch(const std::wstring& root)
        : directory(CreateFileW(root.c_str(), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, shareAll, nullptr, OPEN_EXISTING,
              directoryFlags | FILE_FLAG_OVERLAPPED, nullptr)) {}

    ~WinWatch() {
        if (!pending_) return;
        CancelIoEx(directory.value, &io_->request);
        DWORD bytes;
        if (!GetOverlappedResultEx(directory.value, &io_->request, &bytes, 1000, FALSE)) {
            const auto error = GetLastError();
            // An uncancellable driver must not get a pointer to freed storage; this process is exiting.
            if (error == WAIT_TIMEOUT || error == ERROR_IO_INCOMPLETE) io_.release();
        }
    }

    bool arm() {
        if (!io_->event || !ResetEvent(io_->event.value)) return false;
        io_->request = {};
        io_->request.hEvent = io_->event.value;
        pending_ = ReadDirectoryChangesW(directory.value, io_->buffer.data(), static_cast<DWORD>(io_->buffer.size()),
            TRUE, FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME | FILE_NOTIFY_CHANGE_ATTRIBUTES |
            FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE | FILE_NOTIFY_CHANGE_CREATION |
            FILE_NOTIFY_CHANGE_SECURITY, nullptr, &io_->request, nullptr) || GetLastError() == ERROR_IO_PENDING;
        return pending_;
    }

    const char* read(DWORD wait, std::vector<Candidate>& out) {
        DWORD bytes = 0;
        if (!GetOverlappedResultEx(directory.value, &io_->request, &bytes, wait, FALSE)) {
            const auto error = GetLastError();
            if (error == WAIT_TIMEOUT || error == ERROR_IO_INCOMPLETE) return nullptr;
            pending_ = false;
            if (error == ERROR_NOTIFY_ENUM_DIR) return "windows-notify-overflow";
            return error == ERROR_OPERATION_ABORTED ? "windows-notify-cancelled" : "windows-notify-lost";
        }
        pending_ = false;
        if (!bytes || bytes > io_->buffer.size()) return "windows-notify-overflow";
        constexpr size_t header = offsetof(FILE_NOTIFY_INFORMATION, FileName);
        bool oldName = false;
        for (size_t offset = 0;;) {
            const auto remaining = bytes - offset;
            if (remaining < header) return "windows-notify-record";
            FILE_NOTIFY_INFORMATION record{};
            std::memcpy(&record, io_->buffer.data() + offset, header);
            const auto length = record.FileNameLength;
            const auto next = record.NextEntryOffset;
            if (length == 0 || length % sizeof(wchar_t) || length > remaining - header ||
                (next && (next % alignof(DWORD) || next < header + length || next >= remaining))) return "windows-notify-record";
            const auto action = record.Action;
            if (action < FILE_ACTION_ADDED || action > FILE_ACTION_RENAMED_NEW_NAME) return "windows-notify-action";
            if (oldName != (action == FILE_ACTION_RENAMED_NEW_NAME)) return "windows-notify-rename";
            oldName = action == FILE_ACTION_RENAMED_OLD_NAME;
            std::wstring name(length / sizeof(wchar_t), L'\0');
            std::memcpy(name.data(), io_->buffer.data() + offset + header, length);
            auto path = relativeName(name);
            if (path.empty() || out.size() == maxCandidates) return "windows-notify-range";
            out.push_back({std::move(path), {}, {}, action == FILE_ACTION_MODIFIED ? 0u : subtree});
            if (!next) break;
            offset += next;
        }
        if (oldName) return "windows-notify-rename";
        return arm() ? nullptr : "windows-notify-rearm";
    }

    HANDLE signal() const { return io_->event.value; }
    WinHandle directory;
private:
    struct IO {
        WinHandle event{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
        OVERLAPPED request{};
        alignas(DWORD) std::array<unsigned char, ioBytes> buffer;
    };
    std::unique_ptr<IO> io_{new IO};
    bool pending_ = false;
};

bool currentRoot(const std::wstring& root, const BY_HANDLE_FILE_INFORMATION& original, std::wstring_view volume) {
    const WinHandle current(CreateFileW(root.c_str(), FILE_READ_ATTRIBUTES, shareAll, nullptr, OPEN_EXISTING,
        directoryFlags, nullptr));
    BY_HANDLE_FILE_INFORMATION meta{};
    if (!current || !directoryMeta(current.value, meta) || meta.dwVolumeSerialNumber != original.dwVolumeSerialNumber ||
        inode(meta) != inode(original)) return false;
    if (volume.empty()) return true;
    const auto physical = volumeName(current.value);
    return physical.size() >= volume.size() &&
        CompareStringOrdinal(physical.data(), static_cast<int>(volume.size()), volume.data(),
            static_cast<int>(volume.size()), TRUE) == CSTR_EQUAL;
}

const char* queryJournal(HANDLE handle, USN_JOURNAL_DATA_V2& data) {
    data = {};
    DWORD count = 0;
    if (!DeviceIoControl(handle, FSCTL_QUERY_USN_JOURNAL, nullptr, 0, &data, sizeof(data), &count, nullptr))
        return "windows-journal-unavailable";
    if (count < sizeof(USN_JOURNAL_DATA_V0) || !data.UsnJournalID || data.FirstUsn < 0 || data.LowestValidUsn < 0 ||
        data.NextUsn <= 0 || data.FirstUsn > data.NextUsn || data.LowestValidUsn > data.NextUsn) return "windows-journal-query";
    if ((data.MaxSupportedMajorVersion && data.MaxSupportedMajorVersion < 2) || data.MaxSupportedMajorVersion > 4 ||
        data.MinSupportedMajorVersion > 3 || (count >= sizeof(data) && data.Flags)) return "windows-journal-version";
    return nullptr;
}

bool containsCursor(const USN_JOURNAL_DATA_V2& journal, USN cursor) {
    return cursor > 0 && cursor >= journal.FirstUsn && cursor >= journal.LowestValidUsn && cursor <= journal.NextUsn;
}

FileId id128(const FILE_ID_128& encoded) {
    uint64_t low, high;
    std::memcpy(&low, encoded.Identifier, sizeof(low));
    std::memcpy(&high, encoded.Identifier + sizeof(low), sizeof(high));
    return high ? 0 : low;
}

// Query a handle by ID, not a name that another process could replace before link enumeration.
// Only the destination parent IDs matter here; the collector enumerates their actual names.
bool linkParents(HANDLE volume, FileId id, std::set<FileId>& parents) {
    constexpr auto fileHardLinkInformation = static_cast<FILE_INFORMATION_CLASS>(46);
    using Query = NTSTATUS (NTAPI*)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, FILE_INFORMATION_CLASS);
    static const auto query = [] {
        const auto address = GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtQueryInformationFile");
        Query result;
        static_assert(sizeof(result) == sizeof(address));
        std::memcpy(&result, &address, sizeof(result));
        return result;
    }();
    if (!query) return false;
    FILE_ID_DESCRIPTOR descriptor{};
    descriptor.dwSize = sizeof(descriptor);
    descriptor.Type = FileIdType;
    std::memcpy(&descriptor.FileId.QuadPart, &id, sizeof(id));
    const WinHandle file(OpenFileById(volume, &descriptor, FILE_READ_ATTRIBUTES, shareAll, nullptr, FILE_FLAG_OPEN_REPARSE_POINT));
    if (!file) return GetLastError() == ERROR_FILE_NOT_FOUND;

    struct Entry { ULONG next; FileId parent; ULONG chars; wchar_t name[1]; };
    struct Links { ULONG needed, count; Entry first; };
    alignas(8) std::array<unsigned char, ioBytes> buffer;
    IO_STATUS_BLOCK io{};
    const auto result = query(file.value, &io, buffer.data(), static_cast<ULONG>(buffer.size()), fileHardLinkInformation);
    if (result != 0 || io.Information < offsetof(Links, first) || io.Information > buffer.size()) return false;
    Links links{};
    std::memcpy(&links, buffer.data(), offsetof(Links, first));
    if (!links.count || links.count > maxCandidates) return false;
    constexpr auto header = offsetof(Entry, name);
    auto offset = offsetof(Links, first);
    for (ULONG i = 0; i < links.count; ++i) {
        const auto remaining = io.Information - offset;
        if (remaining < header) return false;
        Entry entry{};
        std::memcpy(&entry, buffer.data() + offset, header);
        if (!entry.parent || !entry.chars || entry.chars > (remaining - header) / sizeof(wchar_t)) return false;
        parents.insert(entry.parent);
        if (i + 1 == links.count) return entry.next == 0;
        if (entry.next < header + entry.chars * sizeof(wchar_t) || entry.next >= remaining) return false;
        offset += entry.next;
    }
    return false;
}

struct JournalRecord {
    FileId id, parent;
    USN cursor;
    DWORD reasons, attributes;
};

template<class Record> FileId referenceId(const Record& id) { return id128(id); }
FileId referenceId(DWORDLONG id) { return id; }

template<class Record> bool decodeRecord(const unsigned char* raw, size_t size, JournalRecord& out) {
    constexpr auto header = offsetof(Record, FileName);
    if (size < header) return false;
    Record record{};
    std::memcpy(&record, raw, header);
    out = {referenceId(record.FileReferenceNumber), referenceId(record.ParentFileReferenceNumber),
        record.Usn, record.Reason, record.FileAttributes};
    return out.id && out.parent;
}

const char* replayJournal(HANDLE handle, DWORD serial, USN start, const USN_JOURNAL_DATA_V2& end,
    std::map<FileId, FileId>& openWrites, std::vector<Candidate>& out) {
    struct Hit { DWORD reasons = 0, attrs = 0; };
    std::map<std::pair<FileId, FileId>, Hit> hits;
    READ_USN_JOURNAL_DATA_V1 request{};
    request.StartUsn = start;
    request.UsnJournalID = end.UsnJournalID;
    request.MinMajorVersion = 2;
    request.MaxMajorVersion = end.MaxSupportedMajorVersion ? end.MaxSupportedMajorVersion : WORD{3};
    request.ReasonMask = watchedReasons;
    // A close-only filter would hide writes whose next same-kind mutation is not logged until close.
    alignas(8) std::array<unsigned char, ioBytes> buffer;
    for (unsigned batch = 0;; ++batch) {
        if (batch == 128) return "windows-journal-budget";
        DWORD bytes;
        if (!DeviceIoControl(handle, FSCTL_READ_UNPRIVILEGED_USN_JOURNAL, &request, sizeof(request), buffer.data(),
            static_cast<DWORD>(buffer.size()), &bytes, nullptr)) return "windows-journal-read";
        if (bytes < sizeof(USN) || bytes > buffer.size()) return "windows-journal-record";
        USN next;
        std::memcpy(&next, buffer.data(), sizeof(next));
        if (next < request.StartUsn || (next == request.StartUsn && next < end.NextUsn)) return "windows-journal-stalled";
        auto last = request.StartUsn - 1;
        for (size_t offset = sizeof(USN); offset < bytes;) {
            USN_RECORD_COMMON_HEADER header;
            const auto* raw = buffer.data() + offset;
            const auto remaining = bytes - offset;
            if (remaining < sizeof(header)) return "windows-journal-record";
            std::memcpy(&header, raw, sizeof(header));
            if (header.RecordLength < sizeof(header) || header.RecordLength > remaining || header.RecordLength % 8)
                return "windows-journal-record";
            JournalRecord record;
            if (header.MajorVersion == 2) {
                if (!decodeRecord<USN_RECORD_V2>(raw, header.RecordLength, record)) return "windows-journal-identity";
            } else if (header.MajorVersion == 3) {
                if (!decodeRecord<USN_RECORD_V3>(raw, header.RecordLength, record)) return "windows-journal-identity";
            } else return "windows-journal-version";
            if (record.cursor <= last || record.cursor >= next) return "windows-journal-record";
            last = record.cursor;
            if (record.cursor >= end.NextUsn) break;
            offset += header.RecordLength;
            if (record.reasons & USN_REASON_CLOSE) {
                if (openWrites.erase(record.id)) record.reasons |= writeReasons;
            } else if (record.reasons & writeReasons) {
                openWrites.insert_or_assign(record.id, record.parent);
                if (openWrites.size() > 8 * maxCandidates) return "windows-journal-budget";
            } else if (const auto writer = openWrites.find(record.id); writer != openWrites.end()) {
                writer->second = record.parent;
            }
            if (record.reasons & (watchedReasons & ~USN_REASON_CLOSE)) {
                auto& hit = hits[{record.id, record.parent}];
                hit.reasons |= record.reasons;
                hit.attrs |= record.attributes;
                if (hits.size() > maxCandidates) return "windows-journal-budget";
            }
        }
        if (next >= end.NextUsn) break;
        request.StartUsn = next;
    }
    std::map<FileId, bool> linkProof;
    for (const auto& [ids, hit] : hits) {
        const auto file = identity(serial, ids.first);
        const auto parent = identity(serial, ids.second);
        uint32_t flags = (hit.reasons & nameReasons ? subtree : 0u) |
            (hit.attrs & FILE_ATTRIBUTE_DIRECTORY ? directory : 0u) | (openWrites.count(ids.first) ? unclosed : 0u);
        if (hit.reasons & USN_REASON_HARD_LINK_CHANGE) {
            const auto [proof, fresh] = linkProof.try_emplace(ids.first, false);
            if (fresh) {
                std::set<FileId> parents;
                proof->second = linkParents(handle, ids.first, parents);
                if (proof->second) for (const auto linkParent : parents) {
                    if (linkParent == ids.second) continue;
                    if (out.size() == maxCandidates) return "windows-journal-budget";
                    out.push_back({{}, file, identity(serial, linkParent), flags});
                }
            }
            if (!proof->second) flags |= uncertainMembership;
        }
        if (out.size() == maxCandidates) return "windows-journal-budget";
        out.push_back({{}, file, parent, flags});
    }
    USN_JOURNAL_DATA_V2 verified;
    if (const auto* failure = queryJournal(handle, verified)) return failure;
    if (verified.UsnJournalID != end.UsnJournalID || !containsCursor(verified, start) || verified.NextUsn < end.NextUsn)
        return "windows-journal-discontinuous";
    return nullptr;
}

} // namespace

int observe(const Request& request) {
    Source source{request.rootIdentity, {}, {}};
    const auto root = widePath(request.root);
    if (root.empty()) { loss(source, "windows-root-invalid"); return 1; }
    WinWatch watcher(root);
    BY_HANDLE_FILE_INFORMATION meta;
    if (!watcher.directory || !directoryMeta(watcher.directory.value, meta) ||
        source.rootIdentity != identity(meta.dwVolumeSerialNumber, inode(meta))) {
        loss(source, "windows-root-changed");
        return 1;
    }
    source.volume = std::to_string(meta.dwVolumeSerialNumber);
    if (!watcher.arm()) { loss(source, "windows-notify-unavailable"); return 1; }
    const auto physical = volumeName(watcher.directory.value);
    const auto separator = physical.find(L'\\', 4);
    const auto volumePrefix = separator == physical.npos ? 0 : separator + 1;
    const auto volumePath = physical.substr(0, volumePrefix);
    wchar_t filesystem[32];
    const bool ntfs = volumePath.compare(0, 11, L"\\\\?\\Volume{") == 0 &&
        GetVolumeInformationByHandleW(watcher.directory.value, nullptr, 0, nullptr, nullptr, nullptr, filesystem, 32) &&
        std::wstring_view(filesystem) == L"NTFS";
    const WinHandle volume(ntfs ? CreateFileW(volumePath.c_str(), FILE_READ_ATTRIBUTES, shareAll, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS, nullptr) : INVALID_HANDLE_VALUE);
    FILE_ID_INFO rootId, volumeId;
    const bool bound = volume && GetFileInformationByHandleEx(watcher.directory.value, FileIdInfo, &rootId, sizeof(rootId)) &&
        GetFileInformationByHandleEx(volume.value, FileIdInfo, &volumeId, sizeof(volumeId)) &&
        rootId.VolumeSerialNumber == volumeId.VolumeSerialNumber && id128(rootId.FileId) == inode(meta);
    const char* gap = "windows-journal-unavailable";
    USN next = 0;
    DWORDLONG journalId = 0;
    std::string from;
    std::map<FileId, FileId> openWrites;
    std::vector<Candidate> candidates;
    if (bound) {
        source.volume = utf8(volumePath) + ':' + std::to_string(volumeId.VolumeSerialNumber);
        USN_JOURNAL_DATA_V2 top;
        gap = queryJournal(volume.value, top);
        if (!gap) {
            journalId = top.UsnJournalID;
            source.journal = std::to_string(journalId);
            USN start = 0;
            const auto end = request.cursor.data() + request.cursor.size();
            const auto parsed = std::from_chars(request.cursor.data(), end, start);
            const bool same = request.volume == source.volume && request.journal == source.journal &&
                parsed.ec == std::errc{} && parsed.ptr == end && containsCursor(top, start);
            gap = replayJournal(volume.value, meta.dwVolumeSerialNumber, same ? start : top.NextUsn, top, openWrites, candidates);
            if (!gap) {
                next = top.NextUsn;
                if (same) from = std::to_string(start);
                else gap = request.cursor.empty() ? "windows-no-cursor" : "windows-journal-discontinuous";
            } else {
                candidates.clear();
                openWrites.clear();
                if (std::string_view(gap) == "windows-journal-budget" &&
                    !replayJournal(volume.value, meta.dwVolumeSerialNumber, top.NextUsn, top, openWrites, candidates)) next = top.NextUsn;
            }
        }
    }
    const std::wstring_view boundVolume = bound ? std::wstring_view(volumePath) : std::wstring_view{};
    if (!currentRoot(root, meta, boundVolume)) { loss(source, "windows-root-changed"); return 1; }
    if (!ready(source, from, next ? std::to_string(next) : std::string{}, gap ? gap : "", candidates)) {
        loss(source, "windows-ready-range");
        return 1;
    }
    auto reported = next;
    const auto catchUp = [&](bool fence) -> const char* {
        if (!currentRoot(root, meta, boundVolume)) return "windows-root-changed";
        if (!next) return nullptr;
        USN_JOURNAL_DATA_V2 top;
        if (const auto* failure = queryJournal(volume.value, top)) return failure;
        if (journalId != top.UsnJournalID || !containsCursor(top, next)) return "windows-journal-discontinuous";
        candidates.clear();
        if (next != top.NextUsn) {
            if (const auto* failure = replayJournal(volume.value, meta.dwVolumeSerialNumber, next, top, openWrites, candidates))
                return failure;
            next = top.NextUsn;
        }
        if (fence || !candidates.empty()) {
            if (!currentRoot(root, meta, boundVolume)) return "windows-root-changed";
            if (!events(source, std::to_string(reported), std::to_string(next), candidates)) return "windows-journal-range";
            reported = next;
        }
        return nullptr;
    };
    constexpr auto notifyBudget = "windows-notify-fence-budget";
    const auto notifications = [&](bool drain) -> const char* {
        for (unsigned batch = 0; batch < fenceNotifyBatches; ++batch) {
            candidates.clear();
            if (const auto* failure = watcher.read(0, candidates)) return failure;
            if (candidates.empty()) return nullptr;
            if (!events(source, {}, {}, candidates)) return "windows-notify-range";
            if (!drain) return nullptr;
        }
        return notifyBudget;
    };
    const auto finishFence = [&](uint32_t id) -> const char* {
        // Share the emitter with live hints: publish queued notifications and the USN prefix first.
        // A notification alone is not a kernel barrier, especially for cached writes.
        const char* failure = notifications(true);
        if (!failure) failure = catchUp(true);
        if (!failure) failure = notifications(true);
        if (!failure && !currentRoot(root, meta, boundVolume)) failure = "windows-root-changed";
        const bool lost = failure && failure != notifyBudget;
        if (!failure && !next) failure = gap ? gap : "windows-journal-unavailable";
        if (!failure && !openWrites.empty()) {
            if (openWrites.size() > maxCandidates) failure = "windows-fence-writer-budget";
            else {
                // Refresh this evidence even at a quiet fence; an absent new record does not close a writer.
                // Writers whose epoch predates the observed interval still need the scanner's share checks.
                candidates.clear();
                for (const auto& [file, parent] : openWrites)
                    candidates.push_back({{}, identity(meta.dwVolumeSerialNumber, file),
                        identity(meta.dwVolumeSerialNumber, parent), unclosed});
                const auto cursor = std::to_string(next);
                if (!events(source, cursor, cursor, candidates)) return "windows-journal-range";
            }
        }
        if (!fenced(source, id, failure ? failure : "")) return "windows-fence-reply";
        return lost ? failure : nullptr;
    };
    const HANDLE signals[] = {fenceSignal(), watcher.signal()};
    auto at = GetTickCount64() + journalIntervalMs;
    for (;;) {
        const auto now = GetTickCount64();
        const auto wake = WaitForMultipleObjects(2, signals, FALSE, static_cast<DWORD>(at > now ? at - now : 0));
        const char* failure = nullptr;
        if (wake == WAIT_OBJECT_0) {
            if (const auto id = takeFence()) {
                failure = finishFence(id);
                at = GetTickCount64() + journalIntervalMs;
            }
        } else if (wake == WAIT_OBJECT_0 + 1) failure = notifications(false);
        else if (wake != WAIT_TIMEOUT) failure = "windows-notify-wait";
        if (!failure && GetTickCount64() >= at) {
            failure = catchUp(false);
            at = GetTickCount64() + journalIntervalMs;
        }
        if (failure) { loss(source, failure); return 1; }
    }
}

} // namespace discovery
