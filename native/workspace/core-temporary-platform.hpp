#pragma once

#include "core.hpp"

#include <array>
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <system_error>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <bcrypt.h>
#include <sddl.h>
#include <shlobj.h>
#include <winternl.h>
#pragma comment(lib, "bcrypt.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "ole32.lib")
#else
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef __linux__
#include <linux/magic.h>
#include <sys/random.h>
#include <sys/vfs.h>
#else
#include <sys/mount.h>
#endif
#endif

namespace workspace::detail::temporary_platform {

namespace fs = std::filesystem;
using ScratchBuffer = std::array<unsigned char, blockSize>;

struct Identity {
    uint64_t device = 0, file = 0;
    bool operator==(const Identity& other) const noexcept { return device == other.device && file == other.file; }
};

struct Exclusion {
    fs::path spelling;
    fs::path resolved;
    std::optional<Identity> identity;
};

struct Transfer {
    size_t bytes;
    unsigned error;
};

struct DiskUsage {
    std::optional<uint64_t> length;
    std::optional<uint64_t> allocated;
};

inline void checkCancelled(const std::atomic_bool* cancelled) {
    if (cancelled && cancelled->load(std::memory_order_relaxed))
        throw Error(Code::cancelled, "Temporary workspace I/O cancelled");
}

#ifdef _WIN32
using Native = HANDLE;
inline const Native invalid = INVALID_HANDLE_VALUE;
inline constexpr unsigned shortTransfer = ERROR_WRITE_FAULT;
inline constexpr unsigned eof = ERROR_HANDLE_EOF;
#else
using Native = int;
inline constexpr Native invalid = -1;
inline constexpr unsigned shortTransfer = EIO;
inline constexpr unsigned eof = EIO;
#endif

class File {
    Native value_ = invalid;
public:
    File() = default;
    explicit File(Native value) noexcept : value_(value) {}
    File(const File&) = delete;
    File& operator=(const File&) = delete;
    File(File&& other) noexcept : value_(std::exchange(other.value_, invalid)) {}
    File& operator=(File&& other) noexcept {
        std::swap(value_, other.value_);
        return *this;
    }
    ~File() {
        if (!*this) return;
#ifdef _WIN32
        CloseHandle(value_);
#else
        ::close(value_);
#endif
    }
    explicit operator bool() const noexcept { return value_ != invalid; }
    Native get() const noexcept { return value_; }
    Native release() noexcept { return std::exchange(value_, invalid); }
    uintptr_t nativeValue() const noexcept {
#ifdef _WIN32
        return reinterpret_cast<uintptr_t>(value_);
#else
        return static_cast<uintptr_t>(value_);
#endif
    }
};

inline bool sameComponent(const fs::path& a, const fs::path& b) noexcept {
#ifdef _WIN32
    return CompareStringOrdinal(a.c_str(), -1, b.c_str(), -1, TRUE) == CSTR_EQUAL;
#else
    return a == b;
#endif
}

inline bool within(const fs::path& child, const fs::path& parent) noexcept {
    if (parent.empty()) return false;
    auto at = child.begin();
    for (auto part = parent.begin(); part != parent.end(); ++part, ++at) {
        if (at == child.end()) return part->empty();
        if (!part->empty() && !sameComponent(*at, *part)) return false;
    }
    return true;
}

inline bool allowed(const fs::path& path, const std::vector<Exclusion>& excluded) noexcept {
    for (const auto& entry : excluded)
        if (within(path, entry.spelling) || within(path, entry.resolved)) return false;
    return true;
}

inline bool allowed(const Identity& identity, const std::vector<Exclusion>& excluded) noexcept {
    for (const auto& entry : excluded)
        if (entry.identity && identity == *entry.identity) return false;
    return true;
}

[[noreturn]] inline void ioFailure(bool writing, const char* operation, unsigned error) {
#ifdef _WIN32
    const bool noSpace = error == ERROR_DISK_FULL || error == ERROR_HANDLE_DISK_FULL || error == ERROR_DISK_QUOTA_EXCEEDED;
    const bool cancelled = error == ERROR_OPERATION_ABORTED || error == ERROR_CANCELLED;
    constexpr auto domain = " (Win32 ";
#else
    const bool noSpace = error == ENOSPC || error == EDQUOT || error == EFBIG;
    const bool cancelled = error == ECANCELED;
    constexpr auto domain = " (errno ";
#endif
    throw Error(cancelled ? Code::cancelled : noSpace && writing ? Code::noSpace : writing ? Code::temporaryWrite : Code::io,
                std::string(operation) + domain + std::to_string(error) + ')');
}

inline void randomBytes(unsigned char* bytes, size_t size) {
#ifdef _WIN32
    if (BCryptGenRandom(nullptr, bytes, static_cast<ULONG>(size), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0)
        throw Error(Code::temporaryWrite, "Generating a private temporary workspace file name failed");
#elif defined(__linux__)
    while (size) {
        const auto count = ::getrandom(bytes, size, 0);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) ioFailure(true, "Generating a private temporary workspace file name", count ? errno : EIO);
        bytes += count;
        size -= static_cast<size_t>(count);
    }
#else
    ::arc4random_buf(bytes, size);
#endif
}

inline fs::path randomLeaf() {
    std::array<unsigned char, 16> bytes;
    randomBytes(bytes.data(), bytes.size());
    constexpr char hex[] = "0123456789abcdef";
    std::string result = ".omp-vfs-pool-";
    result.reserve(result.size() + 2 * bytes.size());
    for (const auto byte : bytes) {
        result.push_back(hex[byte >> 4]);
        result.push_back(hex[byte & 15]);
    }
    return fs::path(std::move(result));
}

#ifdef _WIN32

inline std::optional<Identity> identity(HANDLE handle, bool directory) noexcept {
    BY_HANDLE_FILE_INFORMATION info{};
    if (!GetFileInformationByHandle(handle, &info) ||
        (info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE)) ||
        directory != bool(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) return std::nullopt;
    const auto file = (uint64_t(info.nFileIndexHigh) << 32) | info.nFileIndexLow;
    if (directory && !file) return std::nullopt;
    return Identity{info.dwVolumeSerialNumber, file};
}

inline std::optional<Identity> directoryIdentity(const fs::path& path) noexcept {
    const File file(CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    return file ? identity(file.get(), true) : std::nullopt;
}

class RelativeFiles {
    using Create = NTSTATUS (NTAPI*)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK,
        PLARGE_INTEGER, ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);
    using WinError = ULONG (NTAPI*)(NTSTATUS);
    const Create create_;
    const WinError winError_;
public:
    RelativeFiles() :
        create_(reinterpret_cast<Create>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtCreateFile"))),
        winError_(reinterpret_cast<WinError>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "RtlNtStatusToDosError"))) {
        if (!create_ || !winError_) throw Error(Code::temporaryWrite, "Relative Windows file open is unavailable");
    }

    File open(Native parent, const fs::path& leaf, bool directory, PSECURITY_DESCRIPTOR acl, DWORD& error) const {
        constexpr ULONG objectDoNotReparse = 0x1000;
        constexpr ULONG objectIgnoreCase = 0x40;
        constexpr ULONG openReparse = 0x00200000;
        constexpr ULONG directoryFile = 0x1, nonDirectoryFile = 0x40, synchronous = 0x20, deleteOnClose = 0x1000;
        constexpr ULONG openExisting = 1, createNew = 2;
        if (leaf.native().size() > 255) { error = ERROR_FILENAME_EXCED_RANGE; return {}; }
        const auto bytes = static_cast<USHORT>(leaf.native().size() * sizeof(wchar_t));
        UNICODE_STRING name{bytes, bytes, const_cast<wchar_t*>(leaf.c_str())};
        OBJECT_ATTRIBUTES attributes{};
        attributes.Length = sizeof(attributes);
        attributes.RootDirectory = parent;
        attributes.ObjectName = &name;
        attributes.Attributes = objectDoNotReparse | objectIgnoreCase;
        attributes.SecurityDescriptor = acl;
        IO_STATUS_BLOCK result{};
        HANDLE handle = invalid;
        // FILE_DELETE_ON_CLOSE is the native equivalent of FILE_FLAG_DELETE_ON_CLOSE.
        const auto status = create_(&handle, directory ? FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE :
            FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE, &attributes, &result, nullptr, FILE_ATTRIBUTE_NORMAL,
            directory ? FILE_SHARE_READ | FILE_SHARE_WRITE : 0, directory ? openExisting : createNew,
            openReparse | (directory ? directoryFile | synchronous : nonDirectoryFile | deleteOnClose), nullptr, 0);
        error = status < 0 ? winError_(status) : ERROR_SUCCESS;
        return File(status < 0 ? invalid : handle);
    }
};

inline const RelativeFiles& relativeFiles() {
    static const RelativeFiles api;
    return api;
}

class DirectoryPins {
    ScratchBuffer& scratch_;
    size_t used_ = 0;
public:
    explicit DirectoryPins(ScratchBuffer& scratch) noexcept : scratch_(scratch) {}
    DirectoryPins(const DirectoryPins&) = delete;
    DirectoryPins& operator=(const DirectoryPins&) = delete;
    ~DirectoryPins() { clear(); }

    bool empty() const noexcept { return !used_; }
    Native back() const noexcept {
        Native handle;
        std::memcpy(&handle, scratch_.data() + used_ - sizeof(handle), sizeof(handle));
        return handle;
    }
    bool push(File file) noexcept {
        if (scratch_.size() - used_ < sizeof(Native)) return false;
        const auto handle = file.release();
        std::memcpy(scratch_.data() + used_, &handle, sizeof(handle));
        used_ += sizeof(handle);
        return true;
    }
    void clear() noexcept {
        while (!empty()) {
            const File pin(back());
            used_ -= sizeof(Native);
        }
    }
};

inline bool openDirectory(const fs::path& path, const std::vector<Exclusion>& excluded, DirectoryPins& directories) {
    const auto root = path.root_path();
    const auto& name = root.native();
    if (name.size() != 3 || name[1] != L':' || name[2] != L'\\') return false;
    const auto drive = GetDriveTypeW(root.c_str());
    if (drive != DRIVE_FIXED && drive != DRIVE_RAMDISK) return false;
    File rootHandle(CreateFileW(root.c_str(), FILE_TRAVERSE | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    if (!rootHandle) return false;
    const auto rootInfo = identity(rootHandle.get(), true);
    if (!rootInfo || !allowed(*rootInfo, excluded) || !directories.push(std::move(rootHandle))) return false;
    for (const auto& part : path.relative_path()) {
        if (part.empty() || part == L".") continue;
        if (part == L".." || part.native().find(L':') != std::wstring::npos) return false;
        DWORD error;
        auto next = relativeFiles().open(directories.back(), part, true, nullptr, error);
        if (!next) return false;
        const auto info = identity(next.get(), true);
        // Keep ancestors pinned against rename until the private file is opened.
        if (!info || info->device != rootInfo->device || !allowed(*info, excluded) || !directories.push(std::move(next)))
            return false;
    }
    return true;
}

inline std::vector<fs::path> roots() {
    PWSTR path = nullptr;
    // FOLDERID_LocalAppData. Do not resolve TEMP/TMP from the provider environment.
    static constexpr GUID localAppData = {0xf1b32785, 0x6fba, 0x4fcf, {0x9d, 0x55, 0x7b, 0x8e, 0x7f, 0x15, 0x70, 0x91}};
    const auto status = SHGetKnownFolderPath(localAppData, KF_FLAG_DONT_VERIFY, nullptr, &path);
    const std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> result(path, CoTaskMemFree);
    if (FAILED(status)) return {};
    const fs::path profile(result.get());
    return {profile / L"Temp", profile};
}

inline File create(const fs::path& path, const std::vector<Exclusion>& excluded, bool testing,
                   std::optional<bool>& memoryBacked, ScratchBuffer& scratch) {
    DirectoryPins dirs(scratch);
    if (!openDirectory(path, excluded, dirs)) dirs.clear();
#ifdef OMP_WORKSPACE_TEMPORARY_TEST
    if (testing && dirs.empty()) {
        // A bounded test volume may be attached as a junction. Only a normal child on
        // a separate volume is accepted; never follow a final reparse or open by name.
        File directory(CreateFileW(path.c_str(), FILE_TRAVERSE | FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
        const auto info = directory ? identity(directory.get(), true) : std::nullopt;
        if (info) {
            for (const auto& entry : excluded)
                if (entry.identity && info->device == entry.identity->device) return {};
            if (!dirs.push(std::move(directory))) return {};
        }
    }
#endif
    if (dirs.empty()) return {};

    const auto parent = dirs.back();
    std::array<wchar_t, 32> filesystem{};
    if (!GetVolumeInformationByHandleW(parent, nullptr, 0, nullptr, nullptr, nullptr,
                                       filesystem.data(), static_cast<DWORD>(filesystem.size()))) {
        if (!testing) return {};
    } else {
        const std::wstring_view type(filesystem.data());
        if (type == L"NTFS" || type == L"ReFS") memoryBacked = GetDriveTypeW(path.root_path().c_str()) == DRIVE_RAMDISK;
        else if (!testing) return {};
    }

    PSECURITY_DESCRIPTOR descriptor = nullptr;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(L"D:P(A;;FA;;;OW)(A;;FA;;;SY)",
        SDDL_REVISION_1, &descriptor, nullptr)) ioFailure(true, "Securing temporary workspace file", GetLastError());
    const std::unique_ptr<void, decltype(&LocalFree)> security(descriptor, LocalFree);
    for (unsigned attempt = 0; attempt < 8; ++attempt) {
        DWORD error;
        auto file = relativeFiles().open(dirs.back(), randomLeaf(), false, descriptor, error);
        if (!file) {
            if (error == ERROR_ACCESS_DENIED || error == ERROR_NOT_SUPPORTED || error == ERROR_WRITE_PROTECT) return {};
            if (error == ERROR_FILE_EXISTS || error == ERROR_ALREADY_EXISTS) continue;
            ioFailure(true, "Creating delete-on-close temporary workspace file", error);
        }
        DWORD flags = 0;
        FILE_STANDARD_INFO info{};
        // NTFS does not mark DeletePending until the delete-on-close handle closes.
        if (!GetHandleInformation(file.get(), &flags) || (flags & HANDLE_FLAG_INHERIT) || !identity(file.get(), false) ||
            !GetFileInformationByHandleEx(file.get(), FileStandardInfo, &info, sizeof(info)) ||
            info.EndOfFile.QuadPart != 0 || info.NumberOfLinks > 1)
            throw Error(Code::temporaryWrite, "Cannot verify temporary workspace file lifetime");
        return file;
    }
    throw Error(Code::temporaryWrite, "Cannot allocate a unique temporary workspace file name");
}

inline Transfer transfer(Native file, bool writing, uint64_t offset, void* data, size_t length,
                         const std::atomic_bool* cancelled) {
    struct Event {
        HANDLE value = nullptr;
        ~Event() { if (value) CloseHandle(value); }
    };
    thread_local Event event;
    if (!event.value) {
        event.value = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!event.value) return {0, GetLastError()};
    }
    if (!ResetEvent(event.value)) return {0, GetLastError()};
    OVERLAPPED operation{};
    operation.Offset = static_cast<DWORD>(offset);
    operation.OffsetHigh = static_cast<DWORD>(offset >> 32);
    operation.hEvent = event.value;
    const auto started = writing ? WriteFile(file, data, static_cast<DWORD>(length), nullptr, &operation) :
        ReadFile(file, data, static_cast<DWORD>(length), nullptr, &operation);
    if (!started) {
        const auto error = GetLastError();
        if (error != ERROR_IO_PENDING) return {0, error};
        if (cancelled) {
            while (WaitForSingleObject(event.value, 16) == WAIT_TIMEOUT) {
                if (cancelled->load(std::memory_order_relaxed)) {
                    CancelIoEx(file, &operation);
                    break;
                }
            }
        }
    }
    DWORD count = 0;
    if (!GetOverlappedResult(file, &operation, &count, TRUE)) return {count, GetLastError()};
    return {count, 0};
}

inline bool truncate(Native file, uint64_t size) noexcept {
    FILE_END_OF_FILE_INFO length{};
    length.EndOfFile.QuadPart = static_cast<LONGLONG>(size);
    if (!SetFileInformationByHandle(file, FileEndOfFileInfo, &length, sizeof(length))) return false;
    // NTFS can retain allocation after EOF shrinks. The logical trim remains
    // successful if the filesystem declines to surrender its physical allocation.
    FILE_ALLOCATION_INFO allocation{};
    allocation.AllocationSize = length.EndOfFile;
    SetFileInformationByHandle(file, FileAllocationInfo, &allocation, sizeof(allocation));
    return true;
}

inline DiskUsage usage(Native file) noexcept {
    DiskUsage result;
    FILE_STANDARD_INFO basic{};
    const auto standard = GetFileInformationByHandleEx(file, FileStandardInfo, &basic, sizeof(basic));
    if (standard && basic.EndOfFile.QuadPart >= 0) result.length = static_cast<uint64_t>(basic.EndOfFile.QuadPart);
    FILE_ATTRIBUTE_TAG_INFO attributes{};
    if (!GetFileInformationByHandleEx(file, FileAttributeTagInfo, &attributes, sizeof(attributes))) return result;
    if (attributes.FileAttributes & (FILE_ATTRIBUTE_COMPRESSED | FILE_ATTRIBUTE_SPARSE_FILE)) {
        FILE_COMPRESSION_INFO compressed{};
        if (GetFileInformationByHandleEx(file, FileCompressionInfo, &compressed, sizeof(compressed)) &&
            compressed.CompressedFileSize.QuadPart >= 0) result.allocated = static_cast<uint64_t>(compressed.CompressedFileSize.QuadPart);
    } else if (standard && basic.AllocationSize.QuadPart >= 0) {
        result.allocated = static_cast<uint64_t>(basic.AllocationSize.QuadPart);
    }
    return result;
}

#else

template<class F> inline auto retryInterrupted(F&& call) noexcept {
    auto result = call();
    while (result == -1 && errno == EINTR) result = call();
    return result;
}

inline std::optional<Identity> directoryIdentity(const fs::path& path) noexcept {
    struct stat info{};
    if (retryInterrupted([&] { return ::stat(path.c_str(), &info); }) == -1 || !S_ISDIR(info.st_mode)) return std::nullopt;
    return Identity{static_cast<uint64_t>(info.st_dev), static_cast<uint64_t>(info.st_ino)};
}

inline bool trustedDirectory(int dir, const std::vector<Exclusion>& excluded) noexcept {
    struct stat info{};
    if (retryInterrupted([&] { return ::fstat(dir, &info); }) == -1 || !S_ISDIR(info.st_mode) ||
        (info.st_uid != 0 && info.st_uid != ::geteuid()) ||
        ((info.st_mode & (S_IWGRP | S_IWOTH)) && !(info.st_mode & S_ISVTX))) return false;
    return allowed(Identity{static_cast<uint64_t>(info.st_dev), static_cast<uint64_t>(info.st_ino)}, excluded);
}

inline File openDirectory(const fs::path& path, const std::vector<Exclusion>& excluded) {
    constexpr int flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW;
    File directory(retryInterrupted([&] { return ::open("/", flags); }));
    if (!directory || !trustedDirectory(directory.get(), excluded)) return {};
    for (const auto& part : path.relative_path()) {
        if (part.empty() || part == ".") continue;
        if (part == "..") return {};
        File next(retryInterrupted([&] { return ::openat(directory.get(), part.c_str(), flags); }));
        if (!next || !trustedDirectory(next.get(), excluded)) return {};
        directory = std::move(next);
    }
    return directory;
}

inline std::vector<fs::path> roots() {
    std::vector<fs::path> paths;
    if (const auto* dir = std::getenv("TMPDIR"); dir && *dir) paths.emplace_back(dir);
#ifdef __APPLE__
    const auto count = ::confstr(_CS_DARWIN_USER_TEMP_DIR, nullptr, 0);
    if (count > 1) {
        std::string path(count, '\0');
        if (::confstr(_CS_DARWIN_USER_TEMP_DIR, path.data(), count) == count) {
            path.resize(count - 1);
            // Darwin's OS-selected /var is a system symlink; use its native spelling.
            if (path.compare(0, 5, "/var/") == 0) path.insert(0, "/private");
            paths.emplace_back(std::move(path));
        }
    }
    paths.emplace_back("/private/tmp");
    paths.emplace_back("/private/var/tmp");
#else
    paths.emplace_back("/tmp");
    paths.emplace_back("/var/tmp");
#endif
    return paths;
}

#ifdef __linux__

struct ProcWindow {
    unsigned char* data;
    size_t size;
};

inline constexpr size_t mountInfoLimit = 2 * 1024 * 1024;

class ProcStream {
    File file_;
    ProcWindow window_;
    size_t limit_, next_ = 0, end_ = 0;
    bool valid_ = false, eof_ = false;
public:
    ProcStream(const char* path, size_t limit, ProcWindow window) noexcept
        : file_(retryInterrupted([&] { return ::open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW); })),
          window_(window), limit_(limit) {
        struct statfs info{};
        valid_ = file_ && retryInterrupted([&] { return ::fstatfs(file_.get(), &info); }) == 0 && info.f_type == PROC_SUPER_MAGIC;
    }
    bool valid() const noexcept { return valid_; }
    int byte() noexcept {
        if (next_ == end_) {
            if (!valid_ || eof_) return -1;
            const auto count = retryInterrupted([&] { return ::read(file_.get(), window_.data, window_.size); });
            if (count < 0 || static_cast<size_t>(count) > limit_) {
                valid_ = false;
                return -1;
            }
            if (!count) {
                eof_ = true;
                return -1;
            }
            next_ = 0;
            end_ = static_cast<size_t>(count);
            limit_ -= end_;
        }
        return window_.data[next_++];
    }
    bool number(int first, int separator, uint64_t& value) noexcept {
        if (first < '0' || first > '9') return false;
        value = 0;
        for (int digit = first; digit != separator; digit = byte()) {
            if (digit < '0' || digit > '9') return false;
            const auto next = static_cast<unsigned>(digit - '0');
            if (value > (UINT64_MAX - next) / 10) return false;
            value = value * 10 + next;
        }
        return true;
    }
    int pathByte() noexcept {
        const auto next = byte();
        if (next == ' ') return 0;
        if (next <= 0 || next == '\n') return -1;
        if (next != '\\') return next;
        int decoded = 0;
        for (unsigned i = 0; i < 3; ++i) {
            const auto digit = byte();
            if (digit < '0' || digit > '7') return -1;
            decoded = (decoded << 3) + digit - '0';
        }
        return decoded && decoded <= 255 ? decoded : -1;
    }
    template<class F> bool path(F&& consume) noexcept {
        auto next = pathByte();
        if (next != '/') return false;
        for (; next > 0; next = pathByte()) consume(static_cast<char>(next));
        return next == 0;
    }
    bool endLine(int next) noexcept {
        for (; next >= 0 && next != '\n'; next = byte()) {}
        return next == '\n';
    }
};

struct MountPrefix {
    std::string_view path;
    size_t bytes = 0;
    bool matches = true, slashAfterPath = false;

    void push(char value) noexcept {
        if (bytes < path.size()) matches = matches && value == path[bytes];
        else if (bytes == path.size()) slashAfterPath = value == '/';
        ++bytes;
    }
    bool coversPath() const noexcept {
        return matches && bytes <= path.size() && (bytes == 1 || bytes == path.size() || path[bytes] == '/');
    }
    bool insidePath() const noexcept {
        return matches && bytes >= path.size() && (path == "/" || bytes == path.size() || slashAfterPath);
    }
};

struct MountIdentity {
    uint64_t id, device;
    bool volumeRoot;
};

inline bool mountHeader(ProcStream& records, int first, MountIdentity& mount) noexcept {
    uint64_t parent, major, minor;
    if (!records.number(first, ' ', mount.id) || !records.number(records.byte(), ' ', parent) ||
        !records.number(records.byte(), ':', major) || major > UINT32_MAX ||
        !records.number(records.byte(), ' ', minor) || minor > UINT32_MAX) return false;
    mount.device = (major << 32) | minor;
    return true;
}

template<class F> inline bool scanMounts(std::string_view path, ProcWindow window, F&& visit) {
    while (path.size() > 1 && path.back() == '/') path.remove_suffix(1);
    ProcStream records("/proc/self/mountinfo", mountInfoLimit, window);
    for (auto first = records.byte(); first >= 0; first = records.byte()) {
        MountIdentity mount{};
        size_t rootBytes = 0;
        MountPrefix point{path};
        if (!mountHeader(records, first, mount) || !records.path([&](char) { ++rootBytes; }) ||
            !records.path([&](char value) { point.push(value); }) || !records.endLine(records.byte())) return false;
        mount.volumeRoot = rootBytes == 1;
        if (!visit(mount, point)) return false;
    }
    return records.valid();
}

inline bool seekMountRoot(ProcStream& records, MountIdentity expected) noexcept {
    for (auto first = records.byte(); first >= 0; first = records.byte()) {
        MountIdentity mount{};
        if (!mountHeader(records, first, mount)) return false;
        if (mount.id == expected.id) return mount.device == expected.device && records.pathByte() == '/';
        if (!records.endLine(records.byte())) return false;
    }
    return false;
}

class InVolumePath {
    ProcStream* root_;
    std::string_view tail_;
    int queued_ = 0;
    bool first_ = true;

    int raw() noexcept {
        if (root_) {
            if (const auto next = root_->pathByte()) return next;
            root_ = nullptr;
        }
        if (tail_.empty()) return 0;
        const auto next = static_cast<unsigned char>(tail_.front());
        tail_.remove_prefix(1);
        return next;
    }
public:
    InVolumePath(ProcStream* root, std::string_view tail) noexcept : root_(root), tail_(tail) {}

    // Omit the leading/trailing slash and collapse the join between the volume root and its relative path.
    int byte() noexcept {
        auto next = queued_ ? std::exchange(queued_, 0) : raw();
        if (next == '/') {
            do next = raw(); while (next == '/');
            if (!first_ && next > 0) {
                queued_ = next;
                return '/';
            }
        }
        first_ = false;
        return next;
    }
};

inline std::string_view mountTail(std::string_view path, size_t mountPointBytes) noexcept {
    return mountPointBytes == 1 ? path : path.substr(mountPointBytes);
}

inline bool separateVolumePaths(MountIdentity candidate, std::string_view candidateTail, ProcWindow candidateWindow,
                                MountIdentity excluded, std::string_view excludedTail, ProcWindow excludedWindow) {
    std::optional<ProcStream> candidateRoot, excludedRoot;
    if (!candidate.volumeRoot) {
        candidateRoot.emplace("/proc/self/mountinfo", mountInfoLimit, candidateWindow);
        if (!seekMountRoot(*candidateRoot, candidate)) return false;
    }
    if (!excluded.volumeRoot) {
        excludedRoot.emplace("/proc/self/mountinfo", mountInfoLimit, excludedWindow);
        if (!seekMountRoot(*excludedRoot, excluded)) return false;
    }
    InVolumePath backing(candidateRoot ? &*candidateRoot : nullptr, candidateTail);
    InVolumePath protectedPath(excludedRoot ? &*excludedRoot : nullptr, excludedTail);
    bool hasParent = false;
    for (;;) {
        const auto parent = protectedPath.byte();
        const auto child = backing.byte();
        if (parent < 0 || child < 0) return false;
        if (!parent) return hasParent && child != 0 && child != '/';
        if (parent != child) return true;
        hasParent = true;
    }
}

inline std::optional<MountIdentity> separateMount(std::string_view path, const std::vector<Exclusion>& excluded,
                                                 ScratchBuffer& scratch) {
    // Check before opening paths that might recurse into our FUSE callbacks. Compare decoded
    // in-volume paths with independent cursors into the same borrowed verification window.
    const auto third = scratch.size() / 3;
    const ProcWindow scan{scratch.data(), third};
    const ProcWindow candidateRoot{scratch.data() + third, third};
    const ProcWindow excludedRoot{scratch.data() + 2 * third, scratch.size() - 2 * third};
    std::optional<MountIdentity> candidate;
    size_t depth = 0;
    if (!scanMounts(path, scan, [&](MountIdentity mount, const MountPrefix& point) {
        if (point.coversPath() && point.bytes >= depth) {
            if (point.bytes == depth) candidate.reset(); // Stacked mounts are ambiguous from the spelling alone.
            else candidate = mount;
            depth = point.bytes;
        }
        return true;
    }) || !candidate) return std::nullopt;
    const auto candidateTail = mountTail(path, depth);
    for (const auto& entry : excluded) {
        const auto separated = [&](const fs::path& name) {
            return name.empty() || scanMounts(name.native(), scan, [&](MountIdentity mount, const MountPrefix& point) {
                if (mount.id == candidate->id || mount.device != candidate->device ||
                    (!point.coversPath() && !point.insidePath())) return true;
                const auto protectedTail = point.coversPath() ? mountTail(name.native(), point.bytes) : std::string_view{};
                return separateVolumePaths(*candidate, candidateTail, candidateRoot, mount, protectedTail, excludedRoot);
            });
        };
        if (!separated(entry.spelling) || (entry.spelling != entry.resolved && !separated(entry.resolved)))
            return std::nullopt;
    }
    return candidate;
}

inline bool verifyMount(const File& directory, MountIdentity expected, ScratchBuffer& scratch) noexcept {
    char fdInfo[64];
    const auto bytes = std::snprintf(fdInfo, sizeof(fdInfo), "/proc/self/fdinfo/%d", directory.get());
    if (bytes < 0 || static_cast<size_t>(bytes) >= sizeof(fdInfo)) return false;
    ProcStream info(fdInfo, scratch.size(), {scratch.data(), scratch.size()});
    constexpr std::string_view key = "mnt_id:";
    for (auto next = info.byte(); next >= 0; next = info.byte()) {
        size_t matched = 0;
        while (matched < key.size() && next == key[matched]) {
            ++matched;
            next = info.byte();
        }
        if (matched == key.size()) {
            while (next == ' ' || next == '\t') next = info.byte();
            uint64_t id;
            return info.number(next, '\n', id) && id == expected.id;
        }
        if (!info.endLine(next)) return false;
    }
    return false;
}

#endif

inline void verifyFile(const File& file) {
    struct stat info{};
    const auto flags = retryInterrupted([&] { return ::fcntl(file.get(), F_GETFD); });
    if (flags < 0 || !(flags & FD_CLOEXEC) || retryInterrupted([&] { return ::fstat(file.get(), &info); }) == -1 ||
        !S_ISREG(info.st_mode) || info.st_uid != ::geteuid() || (info.st_mode & 0777) != 0600 ||
        info.st_size != 0 || info.st_nlink != 0)
        throw Error(Code::temporaryWrite, "Cannot verify anonymous temporary workspace file");
}

inline File create(const fs::path& path, const std::vector<Exclusion>& excluded, bool testing,
                   std::optional<bool>& memoryBacked, [[maybe_unused]] ScratchBuffer& scratch) {
#ifdef __linux__
    const auto mount = separateMount(path.native(), excluded, scratch);
    if (!mount) return {};
#endif
    const auto directory = openDirectory(path, excluded);
    if (!directory) return {};
    struct statfs fs{};
    if (retryInterrupted([&] { return ::fstatfs(directory.get(), &fs); }) == -1) return {};
#ifdef __linux__
    if (!testing && (fs.f_type == FUSE_SUPER_MAGIC || fs.f_type == NFS_SUPER_MAGIC ||
        fs.f_type == CIFS_SUPER_MAGIC || fs.f_type == SMB2_SUPER_MAGIC || fs.f_type == V9FS_MAGIC)) return {};
    if (!verifyMount(directory, *mount, scratch)) return {};
    if (fs.f_type == TMPFS_MAGIC || fs.f_type == RAMFS_MAGIC) memoryBacked = true;
    else if (fs.f_type == EXT4_SUPER_MAGIC || fs.f_type == XFS_SUPER_MAGIC || fs.f_type == BTRFS_SUPER_MAGIC)
        memoryBacked = false;
    // O_EXCL prevents anybody with an fd reference from linking this inode.
    File anonymous(retryInterrupted([&] { return ::openat(directory.get(), ".", O_TMPFILE | O_EXCL | O_RDWR | O_CLOEXEC, 0600); }));
    if (anonymous) {
        verifyFile(anonymous);
        return anonymous;
    }
    const auto error = errno;
    if (error != ENOTSUP && error != EINVAL && error != EISDIR && error != ENOENT && error != ENOSYS) {
        if (error == EACCES || error == EROFS || error == EPERM) return {};
        ioFailure(true, "Creating anonymous temporary workspace file", error);
    }
#else
    // Reject FUSE-backed directories unless a test explicitly pins a dedicated volume.
    const std::string_view type(fs.f_fstypename);
    if (!testing && (!(fs.f_flags & MNT_LOCAL) || type.find("fuse") != type.npos)) return {};
    if (type == "tmpfs") memoryBacked = true;
#endif
    // This directory is either private or trusted and sticky; nobody else can unlink or replace our entry.
    for (unsigned attempt = 0; attempt < 8; ++attempt) {
        const auto name = randomLeaf();
        File file(retryInterrupted([&] { return ::openat(directory.get(), name.c_str(),
            O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600); }));
        if (!file) {
            const auto error = errno;
            if (error == EEXIST) continue;
            if (error == EACCES || error == EROFS || error == EPERM) return {};
            ioFailure(true, "Creating exclusive temporary workspace file", error);
        }
        if (retryInterrupted([&] { return ::unlinkat(directory.get(), name.c_str(), 0); }) == -1)
            ioFailure(true, "Unlinking temporary workspace file before use", errno);
        verifyFile(file);
        return file;
    }
    throw Error(Code::temporaryWrite, "Cannot allocate a unique temporary workspace file name");
}

template<class F> inline auto withFileSizeSignalGuard(uint64_t end, F&& call) noexcept {
    struct rlimit limit{};
    if (::getrlimit(RLIMIT_FSIZE, &limit) == 0 && (limit.rlim_cur == RLIM_INFINITY || end <= limit.rlim_cur))
        return call();

    // A finite inherited limit can otherwise kill the provider rather than
    // reject a candidate. Do not change dispositions or other threads' masks.
    using Result = decltype(call());
    sigset_t signal, previous, pending;
    ::sigemptyset(&signal);
    ::sigaddset(&signal, SIGXFSZ);
    if (const auto error = ::pthread_sigmask(SIG_BLOCK, &signal, &previous)) {
        errno = error;
        return Result(-1);
    }
    const auto inspected = ::sigpending(&pending);
    const bool alreadyPending = inspected == 0 && ::sigismember(&pending, SIGXFSZ) == 1;
    const auto result = inspected == 0 ? call() : Result(-1);
    const auto operationError = errno;
    if (inspected == 0 && !alreadyPending && ::sigpending(&pending) == 0 && ::sigismember(&pending, SIGXFSZ) == 1) {
        int received;
        ::sigwait(&signal, &received);
    }
    ::pthread_sigmask(SIG_SETMASK, &previous, nullptr);
    errno = operationError;
    return result;
}

inline Transfer transfer(Native file, bool writing, uint64_t offset, void* data, size_t length,
                         const std::atomic_bool* cancelled) {
    for (;;) {
        checkCancelled(cancelled);
        const auto count = writing ? withFileSizeSignalGuard(offset + length,
            [&] { return ::pwrite(file, data, length, static_cast<off_t>(offset)); }) :
            ::pread(file, data, length, static_cast<off_t>(offset));
        if (count >= 0) return {static_cast<size_t>(count), 0};
        if (errno != EINTR) return {0, static_cast<unsigned>(errno)};
    }
}

inline bool truncate(Native file, uint64_t size) noexcept {
    return retryInterrupted([&] {
        return withFileSizeSignalGuard(size, [&] { return ::ftruncate(file, static_cast<off_t>(size)); });
    }) == 0;
}

inline DiskUsage usage(Native file) noexcept {
    struct stat info{};
    if (retryInterrupted([&] { return ::fstat(file, &info); }) == -1) return {};
    DiskUsage result;
    if (info.st_size >= 0) result.length = static_cast<uint64_t>(info.st_size);
    if (info.st_blocks >= 0) result.allocated = static_cast<uint64_t>(info.st_blocks) * 512;
    return result;
}

#endif

inline Exclusion exclusion(const fs::path& path) {
    auto spelling = fs::absolute(path).lexically_normal();
    std::error_code error;
    auto resolved = fs::weakly_canonical(spelling, error);
    if (error) resolved.clear();
    auto identity = directoryIdentity(resolved.empty() ? spelling : resolved);
    return {std::move(spelling), std::move(resolved), identity};
}

inline File open(const std::vector<Exclusion>& excluded, const fs::path& testRoot, std::optional<bool>& memoryBacked,
                 ScratchBuffer& scratch) {
    for (auto path : testRoot.empty() ? roots() : std::vector<fs::path>{testRoot}) {
        if (!path.is_absolute()) continue;
        path = path.lexically_normal();
        if (!allowed(path, excluded)) continue;
        std::optional<bool> memory;
        auto file = create(path, excluded, !testRoot.empty(), memory, scratch);
        if (file) {
            memoryBacked = memory;
            return file;
        }
    }
    throw Error(Code::temporaryWrite, "No secure temporary workspace directory is available outside the project, mount and object store");
}

} // namespace workspace::detail::temporary_platform
