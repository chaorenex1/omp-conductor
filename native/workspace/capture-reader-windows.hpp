#pragma once

#include <winternl.h>

namespace workspace::capture::reader_detail {

class Handle {
    HANDLE value_ = INVALID_HANDLE_VALUE;
public:
    Handle() = default;
    explicit Handle(HANDLE value) : value_(value) {}
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    Handle(Handle&& other) noexcept : value_(std::exchange(other.value_, INVALID_HANDLE_VALUE)) {}
    ~Handle() { if (*this) CloseHandle(value_); }
    explicit operator bool() const noexcept { return value_ != INVALID_HANDLE_VALUE; }
    HANDLE get() const noexcept { return value_; }
};

constexpr DWORD shareAll = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
constexpr DWORD shareWithoutWrite = FILE_SHARE_READ | FILE_SHARE_DELETE;
constexpr ULONG openExisting = 1, openReparse = 0x00200000, synchronous = 0x20, sequential = 4;
constexpr ULONG noReparseIgnoreCase = 0x1000 | 0x40;

[[noreturn]] inline void windowsError(const char* action, DWORD error) {
    const bool retry = error == ERROR_SHARING_VIOLATION || error == ERROR_LOCK_VIOLATION || error == ERROR_DELETE_PENDING ||
        error == ERROR_DIRECTORY || error == ERROR_CANT_ACCESS_FILE || error == ERROR_ACCESS_DENIED;
    throw CaptureError(retry ? "UNSTABLE" : "IO", std::string(action) + " (Win32 " + std::to_string(error) + ")");
}

inline bool absent(DWORD error) { return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND; }

inline std::wstring wide(std::string_view name) {
    if (name.empty() || name.size() > 4 * 32767 || name.find('\0') != name.npos)
        throw CaptureError("CAPTURE_PATH", "Invalid Windows working path");
    const auto size = static_cast<int>(name.size());
    const auto length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, name.data(), size, nullptr, 0);
    if (!length || length >= 32767) throw CaptureError("CAPTURE_PATH", "Invalid Windows working path");
    std::wstring result(static_cast<size_t>(length), L'\0');
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, name.data(), size, result.data(), length) != length)
        throw CaptureError("CAPTURE_PATH", "Invalid Windows working path");
    return result;
}

inline std::string utf8(std::wstring_view name) {
    const auto size = static_cast<int>(name.size());
    const auto length = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, name.data(), size, nullptr, 0, nullptr, nullptr);
    if (!length || name.find(L'\0') != name.npos) throw CaptureError("CAPTURE_PATH", "Working directory contains a non-UTF-8 name");
    std::string result(static_cast<size_t>(length), '\0');
    if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, name.data(), size, result.data(), length, nullptr, nullptr) != length)
        throw CaptureError("CAPTURE_PATH", "Working directory contains a non-UTF-8 name");
    return result;
}

struct NtFiles {
    using Create = NTSTATUS (NTAPI*)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK,
        PLARGE_INTEGER, ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);
    using WinError = ULONG (NTAPI*)(NTSTATUS);
    const Create create;
    const WinError winError;
    explicit NtFiles(HMODULE module) :
        create(reinterpret_cast<Create>(GetProcAddress(module, "NtCreateFile"))),
        winError(reinterpret_cast<WinError>(GetProcAddress(module, "RtlNtStatusToDosError"))) {
        if (!create || !winError) throw CaptureError("IO", "Relative Windows file APIs are unavailable");
    }
};

inline Handle openRelative(const Handle& parent, std::wstring_view leaf, ACCESS_MASK access,
                           DWORD share, ULONG flags, DWORD& error) {
    static const NtFiles api(GetModuleHandleW(L"ntdll.dll"));
    const auto length = static_cast<USHORT>(leaf.size() * sizeof(wchar_t));
    UNICODE_STRING name{length, length, const_cast<wchar_t*>(leaf.data())};
    OBJECT_ATTRIBUTES attributes{};
    attributes.Length = sizeof(attributes);
    attributes.RootDirectory = parent.get();
    attributes.ObjectName = &name;
    attributes.Attributes = noReparseIgnoreCase;
    IO_STATUS_BLOCK statusBlock{};
    HANDLE handle = INVALID_HANDLE_VALUE;
    const auto status = api.create(&handle, access | SYNCHRONIZE, &attributes, &statusBlock, nullptr, FILE_ATTRIBUTE_NORMAL,
        share, openExisting, openReparse | synchronous | flags, nullptr, 0);
    error = status < 0 ? api.winError(status) : ERROR_SUCCESS;
    return Handle(status < 0 ? INVALID_HANDLE_VALUE : handle);
}

inline int64_t fileNanoseconds(int64_t time) {
    constexpr uint64_t epoch100ns = 116444736000000000ULL;
    return static_cast<int64_t>((static_cast<uint64_t>(time) - epoch100ns) * 100);
}

inline Node winNode(DWORD attributes, DWORD dev, uint64_t ino, uint64_t size, uint64_t links,
                    int64_t modified, int64_t changed) {
    const uint32_t kind = attributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE) ? 0 :
        attributes & FILE_ATTRIBUTE_DIRECTORY ? directoryMode : fileMode;
    if (!ino && kind) throw CaptureError("UNSTABLE", "Cannot identify Windows working path");
    return {dev, ino, kind == fileMode ? size : 0, links, 0, fileNanoseconds(modified),
        fileNanoseconds(changed), attributes, kind};
}

inline Node metadata(const Handle& handle) {
    BY_HANDLE_FILE_INFORMATION ID{};
    FILE_BASIC_INFO basic{};
    if (!GetFileInformationByHandle(handle.get(), &ID) ||
        !GetFileInformationByHandleEx(handle.get(), FileBasicInfo, &basic, sizeof(basic)))
        windowsError("Inspecting working path", GetLastError());
    // Step 13's NTFS discovery identity is the Bun bigint Stat.dev:ino pair.
    return winNode(basic.FileAttributes, ID.dwVolumeSerialNumber,
        (uint64_t(ID.nFileIndexHigh) << 32) | ID.nFileIndexLow,
        (uint64_t(ID.nFileSizeHigh) << 32) | ID.nFileSizeLow, ID.nNumberOfLinks,
        basic.LastWriteTime.QuadPart, basic.ChangeTime.QuadPart);
}

inline void verifyName(const Handle& handle, std::wstring_view expected) {
    // Relative opens cannot leave the pinned parent, but can accept an
    // 8.3 alias or another case spelling. Certify the actual directory name.
    std::array<wchar_t, 512> local;
    const auto flags = VOLUME_NAME_NONE | FILE_NAME_NORMALIZED;
    auto length = GetFinalPathNameByHandleW(handle.get(), local.data(), static_cast<DWORD>(local.size()), flags);
    if (!length) windowsError("Checking working path spelling", GetLastError());
    std::wstring longPath;
    std::wstring_view path;
    if (length < local.size()) path = {local.data(), length};
    else {
        longPath.resize(length);
        length = GetFinalPathNameByHandleW(handle.get(), longPath.data(), static_cast<DWORD>(longPath.size()), flags);
        if (!length) windowsError("Checking working path spelling", GetLastError());
        if (length >= longPath.size()) throw CaptureError("UNSTABLE", "Working path changed while checking its spelling");
        path = {longPath.data(), length};
    }
    if (path.substr(path.find_last_of(L'\\') + 1) != expected)
        throw CaptureError("UNSTABLE", "Working path spelling does not match the captured name");
}

inline std::optional<Node> at(const Handle& parent, const std::string& leaf) {
    DWORD error;
    const auto name = wide(leaf);
    const auto handle = openRelative(parent, name, FILE_READ_ATTRIBUTES, shareAll, 0, error);
    if (!handle) {
        if (absent(error)) return std::nullopt;
        windowsError("Inspecting working path", error);
    }
    const auto node = metadata(handle);
    if (node.kind) verifyName(handle, name);
    return node;
}

inline Handle openDirectory(const Handle& parent, const std::string& leaf, Node& node, bool listing = false) {
    DWORD error;
    const auto name = wide(leaf);
    const ACCESS_MASK access = FILE_READ_ATTRIBUTES | (listing ? FILE_LIST_DIRECTORY : 0);
    auto handle = openRelative(parent, name, access, shareAll, 0, error);
    if (!handle) {
        if (absent(error)) return Handle{};
        windowsError("Opening working directory", error);
    }
    node = metadata(handle);
    if (node.kind != directoryMode) return Handle{};
    verifyName(handle, name);
    return handle;
}

inline Handle openAnchor(const std::filesystem::path& root, std::vector<std::string>& components) {
    auto path = root.native();
    std::replace(path.begin(), path.end(), L'/', L'\\');
    if (path.compare(0, 4, L"\\\\?\\") != 0) {
        if (path.compare(0, 4, L"\\\\.\\") == 0) throw CaptureError("CAPTURE_PATH", "Unsupported Windows capture root");
        path = path.compare(0, 2, L"\\\\") == 0 ? L"\\\\?\\UNC\\" + path.substr(2) : L"\\\\?\\" + path;
    }
    size_t anchor = path.npos;
    if (path.compare(4, 4, L"UNC\\") == 0) {
        const auto server = path.find(L'\\', 8);
        if (server != path.npos && server > 8) {
            const auto share = path.find(L'\\', server + 1);
            if (share == path.npos && server + 1 < path.size()) {
                path.push_back(L'\\');
                anchor = path.size() - 1;
            } else if (share != path.npos && share > server + 1) anchor = share;
        }
    } else if (path.size() >= 7 && path[5] == L':' && path[6] == L'\\') anchor = 6;
    else if (path.compare(4, 7, L"Volume{") == 0) anchor = path.find(L'\\', 11);
    if (anchor == path.npos) throw CaptureError("CAPTURE_PATH", "Unsupported Windows capture root");
    for (size_t start = anchor + 1; start < path.size();) {
        const auto end = path.find(L'\\', start);
        const auto leaf = std::wstring_view(path).substr(start, end == path.npos ? path.npos : end - start);
        if (leaf.empty() || leaf == L"." || leaf == L".." || leaf.find_first_of(L":*") != leaf.npos)
            throw CaptureError("CAPTURE_PATH", "Capture root is not normalized");
        components.push_back(utf8(leaf));
        if (end == path.npos) break;
        start = end + 1;
    }
    const auto volume = path.substr(0, anchor + 1);
    const DWORD access = FILE_READ_ATTRIBUTES | (components.empty() ? FILE_LIST_DIRECTORY : 0);
    Handle handle(CreateFileW(volume.c_str(), access, shareAll, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    if (!handle) windowsError("Opening filesystem root", GetLastError());
    return handle;
}

inline Handle openFile(const Handle& parent, const std::string& leaf, const Node&, bool& writeExcluded) {
    DWORD error;
    const auto name = wide(leaf);
    auto handle = openRelative(parent, name, FILE_READ_ATTRIBUTES | FILE_READ_DATA, shareWithoutWrite, sequential, error);
    writeExcluded = static_cast<bool>(handle);
    if (handle) {
        verifyName(handle, name);
        return handle;
    }
    if (error == ERROR_SHARING_VIOLATION || error == ERROR_LOCK_VIOLATION) {
        // Still sample a stable version when an idle writer exists, but it
        // cannot seed a journal cursor. Access/read errors are not downgraded.
        auto shared = openRelative(parent, name, FILE_READ_ATTRIBUTES | FILE_READ_DATA, shareAll, sequential, error);
        if (shared) {
            verifyName(shared, name);
            return shared;
        }
    }
    if (absent(error)) throw CaptureError("UNSTABLE", "Working file changed while opening");
    windowsError("Opening working file", error);
}

inline bool ntfsIdentity(const Handle& handle, const Node& node) {
    // The resume index and Windows journal are keyed by the same NTFS
    // 64-bit inode. Refuse seed evidence for IDs requiring 128 bits.
    FILE_ID_INFO info;
    if (!GetFileInformationByHandleEx(handle.get(), FileIdInfo, &info, sizeof(info))) return false;
    std::array<uint64_t, 2> bits;
    std::memcpy(bits.data(), info.FileId.Identifier, sizeof(bits));
    return bits[1] == 0 && bits[0] == node.ino && static_cast<DWORD>(info.VolumeSerialNumber) == node.dev;
}

inline size_t readSome(const Handle& handle, unsigned char* out, size_t size, uint64_t) {
    DWORD received = 0;
    if (!ReadFile(handle.get(), out, static_cast<DWORD>(size), &received, nullptr))
        windowsError("Reading working file", GetLastError());
    return received;
}

inline bool nestedMarker(const Handle& directory) {
    DWORD error;
    const auto marker = openRelative(directory, L".git", FILE_READ_ATTRIBUTES, shareAll, 0, error);
    if (marker) return true;
    if (absent(error)) return false;
    windowsError("Inspecting nested Git marker", error);
}

inline void enumerate(const Handle& directory, const Cancel& cancel, const ListEntry& emit) {
    const auto original = metadata(directory);
    alignas(FILE_ID_BOTH_DIR_INFO) std::array<unsigned char, 64 * 1024> bytes;
    auto informationClass = FileIdBothDirectoryRestartInfo;
    constexpr size_t header = offsetof(FILE_ID_BOTH_DIR_INFO, FileName);
    for (;;) {
        cancel();
        if (!GetFileInformationByHandleEx(directory.get(), informationClass, bytes.data(), static_cast<DWORD>(bytes.size()))) {
            const auto failure = GetLastError();
            if (failure == ERROR_NO_MORE_FILES || failure == ERROR_FILE_NOT_FOUND) return;
            windowsError("Reading working directory", failure);
        }
        informationClass = FileIdBothDirectoryInfo;
        for (size_t offset = 0;;) {
            cancel();
            const auto remaining = bytes.size() - offset;
            if (remaining < header) throw CaptureError("IO", "Incomplete Windows directory record");
            FILE_ID_BOTH_DIR_INFO entry{};
            std::memcpy(&entry, bytes.data() + offset, header);
            const auto next = entry.NextEntryOffset;
            const auto length = entry.FileNameLength;
            if (!length || length % sizeof(wchar_t) || length > remaining - header || length > 255 * sizeof(wchar_t) ||
                (next && (next % alignof(FILE_ID_BOTH_DIR_INFO) || next < header + length || next >= remaining)))
                throw CaptureError("IO", "Invalid Windows directory record");
            const std::wstring_view name(reinterpret_cast<const wchar_t*>(bytes.data() + offset + header), length / sizeof(wchar_t));
            if (name != L"." && name != L"..") {
                // NTFS can leave the directory-record size and timestamps
                // stale when a different hard-link name was used for a write.
                // Keep batched name enumeration, but use only handle metadata
                // as evidence that a namespace entry is unchanged.
                DWORD error;
                const auto child = openRelative(directory, name, FILE_READ_ATTRIBUTES, shareAll, 0, error);
                if (!child) {
                    if (absent(error)) throw CaptureError("UNSTABLE", "Working path vanished during directory enumeration");
                    windowsError("Inspecting working directory entry", error);
                }
                const auto node = metadata(child);
                const auto listedId = static_cast<uint64_t>(entry.FileId.QuadPart);
                if (node.dev != original.dev || (listedId && node.ino != listedId))
                    throw CaptureError("UNSTABLE", "Working path changed during directory enumeration");
                emit({utf8(name), stamp(node)});
            }
            if (!next) break;
            offset += next;
        }
    }
}

} // namespace workspace::capture::reader_detail
