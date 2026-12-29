#include "winfsp.hpp"

#include <winfsp/winfsp.h>
#include <sddl.h>
#include <bcrypt.h>
#include <winternl.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <map>
#include <mutex>
#include <shared_mutex>
#include <type_traits>

namespace workspace::mount {
class BranchHealth {
public:
    void record(IoOperation operation, NTSTATUS status, uint64_t fileId, uint64_t offset = 0, uint32_t length = 0) noexcept {
        AcquireSRWLockExclusive(&lock_);
        last_ = {last_.seq + 1, operation, static_cast<uint32_t>(status), fileId, offset, length};
        ReleaseSRWLockExclusive(&lock_);
    }

    IoFault fault() const noexcept {
        AcquireSRWLockShared(&lock_);
        const auto result = last_;
        ReleaseSRWLockShared(&lock_);
        return result;
    }

private:
    mutable SRWLOCK lock_ = SRWLOCK_INIT;
    IoFault last_;
};

IoFault Root::fault() const noexcept { return health ? health->fault() : IoFault{}; }

namespace {

struct Module {
    HMODULE handle;
    ~Module() { FreeLibrary(handle); }
};

HMODULE loadWinFsp() {
    wchar_t install[MAX_PATH];
    DWORD bytes = sizeof install;
    if (ERROR_SUCCESS != RegGetValueW(HKEY_LOCAL_MACHINE, L"SOFTWARE\\WinFsp", L"InstallDir",
            RRF_RT_REG_SZ | RRF_SUBKEY_WOW6432KEY, nullptr, install, &bytes))
        throw Failure("WINFSP_MISSING", "Install WinFsp Core for Windows and make its driver available; no fallback is used.");
    const auto dll = std::filesystem::path(install) / L"bin" / L"winfsp-x64.dll";
    auto module = LoadLibraryExW(dll.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!module)
        throw Failure("WINFSP_ABI", "Cannot load installed x64 WinFsp runtime (Win32 " + std::to_string(GetLastError()) + ").");
    return module;
}

struct Api {
    Module module{loadWinFsp()};
    template<class F> F symbol(const char* name) const {
        const auto address = GetProcAddress(module.handle, name);
        if (!address) throw Failure("WINFSP_ABI", std::string("WinFsp runtime does not export ") + name);
#pragma warning(suppress: 4191)
        return reinterpret_cast<F>(address);
    }
#define FSP(name) decltype(&name) name = symbol<decltype(&::name)>(#name)
    FSP(FspVersion);
    FSP(FspFileSystemPreflight);
    FSP(FspFileSystemCreate);
    FSP(FspFileSystemDelete);
    FSP(FspFileSystemStartDispatcher);
    FSP(FspFileSystemStopDispatcher);
    FSP(FspFileSystemAddDirInfo);
#undef FSP
};

const Api& api() { static const Api instance; return instance; }
wchar_t device[] = L"" FSP_FSCTL_DISK_DEVICE_NAME;

void check(NTSTATUS status, const char* code, const char* action) {
    if (NT_SUCCESS(status)) return;
    char number[11];
    std::snprintf(number, sizeof number, "0x%08lx", static_cast<unsigned long>(status));
    throw Failure(code, std::string(action) + " (NTSTATUS " + number + ").");
}

struct WinHandle {
    HANDLE handle;
    ~WinHandle() { close(); }
    void close() noexcept {
        if (handle == INVALID_HANDLE_VALUE) return;
        CloseHandle(handle);
        handle = INVALID_HANDLE_VALUE;
    }
};
struct LocalMemory {
    void* address;
    ~LocalMemory() { if (address) LocalFree(address); }
};

void publishDrive(PWSTR volumeName, std::wstring& drive, WinHandle& link) {
    using CreateLink = NTSTATUS (NTAPI*)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PUNICODE_STRING);
#pragma warning(suppress: 4191)
    const auto create = reinterpret_cast<CreateLink>(
        GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtCreateSymbolicLinkObject"));
    if (!create) throw Failure("WINFSP_MOUNT", "Cannot publish a temporary DOS drive link.");
    const auto drives = GetLogicalDrives();
    if (!drives) throw Failure("WINFSP_MOUNT", "Cannot enumerate the logon session's drive letters.");
    const auto targetBytes = static_cast<USHORT>(std::wcslen(volumeName) * sizeof(wchar_t));
    UNICODE_STRING target{targetBytes, targetBytes, volumeName};
    wchar_t name[] = L"\\??\\Z:";
    UNICODE_STRING path{sizeof name - sizeof(wchar_t), sizeof name, name};
    OBJECT_ATTRIBUTES attributes{};
    attributes.Length = sizeof attributes;
    attributes.ObjectName = &path;
    attributes.Attributes = OBJ_CASE_INSENSITIVE;
    drive = L"Z:";
    for (wchar_t letter = L'Z'; letter >= L'D'; --letter) {
        if (drives & (DWORD(1) << (letter - L'A'))) continue;
        name[4] = drive[0] = letter;
        HANDLE handle = INVALID_HANDLE_VALUE;
        // No OBJ_OPENIF or OBJ_PERMANENT: never replace another link. Windows
        // removes ours on the last close, without broadcasting a new drive to Explorer.
        const auto result = create(&handle, 0, &attributes, &target);
        if (result == STATUS_OBJECT_NAME_COLLISION) continue;
        check(result, "WINFSP_MOUNT", "Cannot create a temporary logon-session drive link");
        link.handle = handle;
        wchar_t actual[MAX_PATH];
        if (!QueryDosDeviceW(drive.c_str(), actual, MAX_PATH) || std::wcscmp(actual, volumeName) != 0)
            throw Failure("WINFSP_MOUNT", "The temporary drive link does not resolve to the provider volume.");
        return;
    }
    throw Failure("WINFSP_MOUNT", "No unused drive letter is available in this logon session.");
}

LocalMemory securityDescriptor() {
    HANDLE raw;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw))
        throw Failure("WINFSP_SECURITY", "Could not open provider identity token.");
    WinHandle token{raw};
    DWORD size = 0;
    GetTokenInformation(raw, TokenUser, nullptr, 0, &size);
    std::vector<std::byte> bytes(size);
    LPWSTR sid = nullptr;
    if (!size || !GetTokenInformation(raw, TokenUser, bytes.data(), size, &size) ||
        !ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(bytes.data())->User.Sid, &sid))
        throw Failure("WINFSP_SECURITY", "Could not read provider user SID.");
    LocalMemory sidMemory{sid};
    std::wstring sddl = L"O:" + std::wstring(sid) + L"G:" + sid + L"D:P(A;;FA;;;SY)(A;;FA;;;" + sid + L")";
    PSECURITY_DESCRIPTOR descriptor;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &descriptor, nullptr))
        throw Failure("WINFSP_SECURITY", "Could not construct the provider user-only ACL.");
    return {descriptor};
}

NTSTATUS errorStatus(const Error& error) {
    switch (error.code) {
    case Code::notFound: return STATUS_OBJECT_NAME_NOT_FOUND;
    case Code::exists: return STATUS_OBJECT_NAME_COLLISION;
    case Code::notDirectory: return STATUS_NOT_A_DIRECTORY;
    case Code::isDirectory: return STATUS_FILE_IS_A_DIRECTORY;
    case Code::notEmpty: return STATUS_DIRECTORY_NOT_EMPTY;
    case Code::invalidPath: return STATUS_OBJECT_NAME_INVALID;
    case Code::accessDenied: return STATUS_ACCESS_DENIED;
    case Code::stale: return STATUS_FILE_LOCK_CONFLICT;
    case Code::deletePending: return STATUS_DELETE_PENDING;
    case Code::readOnly: return STATUS_MEDIA_WRITE_PROTECTED;
    case Code::corrupt: return STATUS_FILE_CORRUPT_ERROR;
    case Code::resource: return STATUS_INSUFFICIENT_RESOURCES;
    case Code::staleGeneration: return STATUS_VOLUME_DISMOUNTED;
    case Code::writersPending: return STATUS_SHARING_VIOLATION;
    case Code::unconfirmed:
    case Code::io: return STATUS_IO_DEVICE_ERROR;
    }
    return STATUS_INTERNAL_ERROR;
}

template<class F> NTSTATUS attempt(F run) noexcept {
    try { return run(); }
    catch (const Error& error) { return errorStatus(error); }
    catch (const std::bad_alloc&) { return STATUS_INSUFFICIENT_RESOURCES; }
    catch (...) { return STATUS_INTERNAL_ERROR; }
}

constexpr uint64_t volumeRootId = 1;
constexpr uint64_t rootFileId = 1;
constexpr size_t viewBits = identityBits;
constexpr size_t viewSecretBytes = 16;
constexpr std::wstring_view viewPrefix = L"view-";
constexpr UINT32 mutationAccess = FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_ATTRIBUTES |
    FILE_WRITE_EA | DELETE | WRITE_DAC | WRITE_OWNER;
constexpr UINT32 supportedAttributes = FILE_ATTRIBUTE_NORMAL | FILE_ATTRIBUTE_ARCHIVE | FILE_ATTRIBUTE_DIRECTORY;

struct BranchRoot {
    std::shared_ptr<View> view;
    uint64_t prefix;
    BranchHealth health;

    BranchRoot(std::shared_ptr<View> view, uint64_t prefix) : view(std::move(view)), prefix(prefix) {}
    std::shared_ptr<View> current() const { return std::atomic_load(&view); }
    void install(std::shared_ptr<View> next) noexcept { std::atomic_store(&view, std::move(next)); }
};
struct Path {
    std::shared_ptr<BranchRoot> branch;
    std::string inner;
    std::wstring_view mountName;
};
struct Open {
    std::shared_ptr<BranchRoot> branch;
    std::shared_ptr<View> view; // Keep the exact tree opened, not the current branch contents.
    Handle file;
    uint64_t fileId = 0;
    std::mutex cursor;
    uint64_t directoryRevision = std::numeric_limits<uint64_t>::max();
};

Open& opened(void* context) { return *static_cast<Open*>(context); }

bool ioError(NTSTATUS status) noexcept {
    return status == STATUS_IO_DEVICE_ERROR || status == STATUS_FILE_CORRUPT_ERROR || status == STATUS_INTERNAL_ERROR;
}

std::wstring viewName() {
    std::array<unsigned char, viewSecretBytes> bytes;
    if (!NT_SUCCESS(BCryptGenRandom(nullptr, bytes.data(), static_cast<ULONG>(bytes.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG)))
        throw Failure("WORKSPACE_RESOURCE", "Cannot generate a private workspace root name.");
    constexpr wchar_t hex[] = L"0123456789abcdef";
    std::wstring result(viewPrefix);
    result.reserve(viewPrefix.size() + 2 * bytes.size());
    for (const auto byte : bytes) {
        result += hex[byte >> 4];
        result += hex[byte & 15];
    }
    return result;
}

std::wstring viewKey(std::wstring_view name) {
    std::wstring key(name);
    for (auto& c : key) if (c >= L'A' && c <= L'Z') c += L'a' - L'A';
    return key;
}

bool same(std::wstring_view left, std::wstring_view right) {
    return CompareStringOrdinal(left.data(), static_cast<int>(left.size()), right.data(), static_cast<int>(right.size()), TRUE)
        == CSTR_EQUAL;
}

} // namespace

std::wstring widen(std::string_view text) {
    if (text.empty()) return {};
    const int len = static_cast<int>(text.size());
    const int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), len, nullptr, 0);
    if (!n) throw Error(Code::invalidPath, "Invalid UTF-8 in workspace path.");
    std::wstring result(n, L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), len, result.data(), n);
    return result;
}

std::string narrow(std::wstring_view text) {
    if (text.empty()) return {};
    const int len = static_cast<int>(text.size());
    const int n = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(), len, nullptr, 0, nullptr, nullptr);
    if (!n) throw Error(Code::invalidPath, "Invalid UTF-16 in workspace path.");
    std::string result(n, '\0');
    WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(), len, result.data(), n, nullptr, nullptr);
    return result;
}

static uint32_t preflight() {
    uint32_t version;
    check(api().FspVersion(&version), "WINFSP_ABI", "Cannot read WinFsp runtime version");
    if ((version >> 16) != 2) throw Failure("WINFSP_ABI", "This provider requires a WinFsp 2.x runtime.");
    check(api().FspFileSystemPreflight(device, nullptr), "WINFSP_UNAVAILABLE",
        "WinFsp driver is unavailable or no free drive letter can be mounted");
    return version;
}

struct Mount::State {
    FSP_FILE_SYSTEM* fs = nullptr;
    bool started = false;
    std::atomic_bool stopped{false};
    detail::MemoryCounter handles, probeBuffers;
    detail::MemoryCounter& buffers;
    const bool probing;
    std::mutex releaseLock;
    std::condition_variable released;
    const uint32_t driverVersion;
    WinHandle driveLink{INVALID_HANDLE_VALUE};
    bool closing = false;
    std::shared_mutex lock;
    std::map<std::wstring, std::shared_ptr<BranchRoot>> branches;
    std::wstring drive;
    std::string instance;
    Root mounted;
    uint32_t serial;
    uint64_t time;
    LocalMemory acl{securityDescriptor()};

    State(std::string instance, bool probing, detail::MemoryCounter* buffers)
        : buffers(buffers ? *buffers : probeBuffers), probing(probing), driverVersion(preflight()), instance(std::move(instance)) {
        serial = static_cast<uint32_t>(std::hash<std::string>{}(this->instance));
        if (!serial) serial = 1;
        FILETIME now;
        GetSystemTimePreciseAsFileTime(&now);
        time = (uint64_t(now.dwHighDateTime) << 32) | now.dwLowDateTime;
    }
    ~State() { unmount(); }
    void unmount() noexcept {
        if (!fs) return;
        driveLink.close();
        if (started) api().FspFileSystemStopDispatcher(fs);
        api().FspFileSystemDelete(fs);
        fs = nullptr;
    }
    static State& get(FSP_FILE_SYSTEM* fs) { return *static_cast<State*>(fs->UserContext); }
    static const FSP_FILE_SYSTEM_INTERFACE& callbacks();

    void operational() const {
        if (!fs || stopped)
            throw Failure("PROVIDER_LOST", "WinFsp dispatcher stopped; workspace results are unconfirmed.");
    }

    Path path(std::wstring_view name) const {
        if (name == L"\\") return {};
        if (name.empty() || name.front() != L'\\' || name.back() == L'\\' || name.find(L'/') != name.npos)
            throw Error(Code::invalidPath, "Invalid mounted workspace path.");
        const auto split = name.find(L'\\', 1);
        const auto branch = branches.find(viewKey(name.substr(1, split == name.npos ? name.npos : split - 1)));
        if (branch == branches.end()) throw Error(Code::notFound, "No mounted branch root.");
        if (split == name.npos) return {branch->second, {}, branch->first};
        auto relative = narrow(name.substr(split + 1));
        std::replace(relative.begin(), relative.end(), '\\', '/');
        return {branch->second, std::move(relative), branch->first};
    }
    static NTSTATUS normalizedName(const Path& path, const Open& handle, FSP_FSCTL_OPEN_FILE_INFO& info) {
        // Leaving the name unset makes WinFsp treat the entire path as uppercase, hiding some case-only renames.
        auto* dest = info.NormalizedName;
        const auto capacity = info.NormalizedNameSize / sizeof(wchar_t);
        size_t used = 1;
        dest[0] = L'\\';
        if (path.branch) {
            std::copy(path.mountName.begin(), path.mountName.end(), dest + used);
            used += path.mountName.size();
            if (!path.inner.empty()) {
                const auto canonical = handle.view->canonicalPath(handle.file);
                dest[used++] = L'\\';
                const auto written = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, canonical.data(),
                    static_cast<int>(canonical.size()), dest + used, static_cast<int>(capacity - used));
                if (!written) return STATUS_OBJECT_NAME_INVALID;
                std::replace(dest + used, dest + used + written, L'/', L'\\');
                used += written;
            }
        }
        info.NormalizedNameSize = static_cast<UINT16>(used * sizeof(wchar_t));
        return STATUS_SUCCESS;
    }
    static Info synthetic() { return {"", volumeRootId, 0, 0, directoryMode}; }
    static Info info(const Open& handle) { return handle.view ? handle.view->stat(handle.file) : synthetic(); }
    static uint64_t prefix(const Open& handle) { return handle.branch ? handle.branch->prefix : 0; }
    void attributes(const Info& info, uint64_t prefix, bool readOnly, FSP_FSCTL_FILE_INFO* out) const {
        if (info.fileId >> viewBits) throw Error(Code::resource, "Workspace file identity exceeds the volume's address space.");
        *out = {};
        out->FileAttributes = info.mode == directoryMode ? FILE_ATTRIBUTE_DIRECTORY : 0;
        if (readOnly) out->FileAttributes |= FILE_ATTRIBUTE_READONLY;
        if (!out->FileAttributes) out->FileAttributes = FILE_ATTRIBUTE_NORMAL;
        out->FileSize = info.size;
        out->AllocationSize = (info.size + blockSize - 1) & ~(uint64_t(blockSize) - 1);
        out->CreationTime = out->LastAccessTime = time;
        out->ChangeTime = out->LastWriteTime = time + info.revision * 10000;
        out->IndexNumber = prefix | info.fileId;
    }
    void attributes(const Open& handle, FSP_FSCTL_FILE_INFO* out) const {
        attributes(info(handle), prefix(handle), handle.view && handle.view->readOnly(), out);
    }
    NTSTATUS security(PSECURITY_DESCRIPTOR result, SIZE_T* size) const {
        if (!size) return STATUS_SUCCESS;
        const auto needed = GetSecurityDescriptorLength(acl.address);
        const auto supplied = *size;
        *size = needed;
        if (supplied < needed) return STATUS_BUFFER_OVERFLOW;
        if (result) std::memcpy(result, acl.address, needed);
        return STATUS_SUCCESS;
    }
    std::string identity(const std::wstring& path, uint64_t expected = 0) const {
        operational();
        WinHandle root{CreateFileW(path.c_str(), 0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr)};
        if (root.handle == INVALID_HANDLE_VALUE)
            throw Failure("PROVIDER_LOST", "Cannot open mounted workspace directory (Win32 " + std::to_string(GetLastError()) + ").");
        BY_HANDLE_FILE_INFORMATION actual;
        if (!GetFileInformationByHandle(root.handle, &actual))
            throw Failure("PROVIDER_LOST", "Cannot query mounted workspace directory identity (Win32 " + std::to_string(GetLastError()) + ").");
        if (!(actual.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) || actual.dwVolumeSerialNumber != serial)
            throw Failure("PROVIDER_LOST", "Mounted workspace directory is no longer on its original WinFsp volume.");
        const auto id = (uint64_t(actual.nFileIndexHigh) << 32) | actual.nFileIndexLow;
        if (!id || (expected && id != expected))
            throw Failure("PROVIDER_LOST", "Mounted workspace directory has an unexpected file identity.");
        return instance + ":" + std::to_string(serial) + ":" + std::to_string(id);
    }

    static NTSTATUS volume(FSP_FILE_SYSTEM*, FSP_FSCTL_VOLUME_INFO* out) noexcept {
        *out = {};
        out->TotalSize = out->FreeSize = 1ull << 40;
        constexpr wchar_t label[] = L"Conductor P0";
        out->VolumeLabelLength = sizeof label - sizeof(wchar_t);
        std::memcpy(out->VolumeLabel, label, out->VolumeLabelLength);
        return STATUS_SUCCESS;
    }
    static NTSTATUS securityByName(FSP_FILE_SYSTEM* fs, PWSTR name, PUINT32 attr, PSECURITY_DESCRIPTOR sd, SIZE_T* size) noexcept {
        return attempt([&]() -> NTSTATUS {
            auto& state = get(fs);
            std::shared_lock lock(state.lock);
            if (state.closing) return STATUS_VOLUME_DISMOUNTED;
            auto path = state.path(name);
            const auto view = path.branch ? path.branch->current() : nullptr;
            auto info = view ? view->stat(path.inner) : synthetic();
            if (attr) {
                FSP_FSCTL_FILE_INFO file;
                state.attributes(info, 0, view && view->readOnly(), &file);
                *attr = file.FileAttributes;
            }
            return state.security(sd, size);
        });
    }
    static NTSTATUS createOrOpen(FSP_FILE_SYSTEM* fs, PWSTR name, UINT32 options, UINT32 access,
            UINT32 attr, UINT64 allocation, PVOID* context, FSP_FSCTL_FILE_INFO* out, bool create) noexcept {
        return attempt([&]() -> NTSTATUS {
            auto& state = get(fs);
            std::shared_lock lock(state.lock);
            if (state.closing) return STATUS_VOLUME_DISMOUNTED;
            if (create && (attr & ~supportedAttributes)) return STATUS_NOT_SUPPORTED;
            auto& openInfo = *FspFileSystemGetOpenFileInfo(out);
            if (openInfo.NormalizedNameSize / sizeof(wchar_t) < std::wcslen(name)) return STATUS_NAME_TOO_LONG;
            const auto path = state.path(name);
            const auto writer = (access & mutationAccess) != 0 || (options & FILE_DELETE_ON_CLOSE) != 0;
            if (!path.branch && (create || writer)) return STATUS_ACCESS_DENIED;
            if (path.branch && path.inner.empty() && (create || (access & DELETE) || (options & FILE_DELETE_ON_CLOSE)))
                return STATUS_ACCESS_DENIED;
            auto handle = std::make_unique<Open>();
            handle->branch = path.branch;
            if (path.branch) {
                handle->view = path.branch->current();
                auto& view = *handle->view;
                handle->file = create ? view.create(path.inner, options & FILE_DIRECTORY_FILE ? directoryMode : fileMode, allocation)
                                      : view.open(path.inner, writer);
            }
            state.attributes(*handle, out);
            const auto directory = (out->FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
            if ((options & FILE_DIRECTORY_FILE) && !directory) return STATUS_NOT_A_DIRECTORY;
            if ((options & FILE_NON_DIRECTORY_FILE) && directory) return STATUS_FILE_IS_A_DIRECTORY;
            const auto normalized = normalizedName(path, *handle, openInfo);
            if (!NT_SUCCESS(normalized)) return normalized;
            handle->fileId = out->IndexNumber & ((uint64_t(1) << viewBits) - 1);
            const auto disposition = options >> 24;
            if (!create && !directory && !out->FileSize && (access & FILE_READ_DATA) &&
                disposition != FILE_SUPERSEDE && disposition != FILE_OVERWRITE && disposition != FILE_OVERWRITE_IF) {
                // WinFsp may complete EOF before dispatching a read. A separate
                // overwrite callback replaces the file without consuming it.
                const auto status = attempt([&]() -> NTSTATUS {
                    handle->view->verifyEmpty(handle->file);
                    return STATUS_SUCCESS;
                });
                if (ioError(status) || status == STATUS_INSUFFICIENT_RESOURCES)
                    handle->branch->health.record(IoOperation::read, status, handle->fileId);
                if (!NT_SUCCESS(status)) return status;
            }
            if (options & FILE_DELETE_ON_CLOSE) handle->view->prepareDelete(handle->file, path.inner, true);
            state.handles.add(1);
            *context = handle.release();
            return STATUS_SUCCESS;
        });
    }
    static NTSTATUS create(FSP_FILE_SYSTEM* fs, PWSTR name, UINT32 options, UINT32 access, UINT32 attr,
            PSECURITY_DESCRIPTOR, UINT64 allocation, PVOID* context, FSP_FSCTL_FILE_INFO* out) noexcept {
        return createOrOpen(fs, name, options, access, attr, allocation, context, out, true);
    }
    static NTSTATUS open(FSP_FILE_SYSTEM* fs, PWSTR name, UINT32 options, UINT32 access,
            PVOID* context, FSP_FSCTL_FILE_INFO* out) noexcept {
        return createOrOpen(fs, name, options, access, 0, 0, context, out, false);
    }
    static NTSTATUS overwrite(FSP_FILE_SYSTEM* fs, PVOID context, UINT32 attr, BOOLEAN, UINT64, FSP_FSCTL_FILE_INFO* out) noexcept {
        if (attr & ~supportedAttributes) return STATUS_NOT_SUPPORTED;
        return setSize(fs, context, 0, FALSE, out);
    }
    static VOID cleanup(FSP_FILE_SYSTEM* fs, PVOID context, PWSTR name, ULONG flags) noexcept {
        if (!(flags & FspCleanupDelete)) return;
        auto& state = get(fs);
        auto& handle = opened(context);
        const auto status = attempt([&]() -> NTSTATUS {
            std::shared_lock lock(state.lock);
            const auto resolved = state.path(name);
            if (!handle.branch || handle.branch != resolved.branch) return STATUS_ACCESS_DENIED;
            handle.view->finishDelete(handle.file, resolved.inner);
            return STATUS_SUCCESS;
        });
        if (!NT_SUCCESS(status) && handle.branch) handle.branch->health.record(IoOperation::remove, status, handle.fileId);
    }
    static VOID close(FSP_FILE_SYSTEM* fs, PVOID context) noexcept {
        delete static_cast<Open*>(context);
        auto& state = get(fs);
        if (state.probing) {
            std::lock_guard lock(state.releaseLock);
            state.handles.subtract(1);
            if (!state.handles.current.load()) state.released.notify_one();
        } else {
            state.handles.subtract(1);
        }
    }
    static NTSTATUS read(FSP_FILE_SYSTEM*, PVOID context, PVOID bytes, UINT64 offset, ULONG length, PULONG count) noexcept {
        *count = 0;
        auto& open = opened(context);
        if (!open.branch) return STATUS_FILE_IS_A_DIRECTORY;
        const auto status = attempt([&]() -> NTSTATUS {
            *count = static_cast<ULONG>(open.view->read(open.file, offset, bytes, length));
            return !*count && length ? STATUS_END_OF_FILE : STATUS_SUCCESS;
        });
        if (ioError(status) || status == STATUS_INSUFFICIENT_RESOURCES)
            open.branch->health.record(IoOperation::read, status, open.fileId, offset, length);
        return status;
    }
    static NTSTATUS write(FSP_FILE_SYSTEM* fs, PVOID context, PVOID bytes, UINT64 offset, ULONG length,
            BOOLEAN append, BOOLEAN constrained, PULONG count, FSP_FSCTL_FILE_INFO* out) noexcept {
        *count = 0;
        auto& open = opened(context);
        if (!open.branch) return STATUS_FILE_IS_A_DIRECTORY;
        const auto status = attempt([&]() -> NTSTATUS {
            *count = static_cast<ULONG>(open.view->write(open.file, offset, bytes, length, append, constrained));
            get(fs).attributes(open, out);
            return STATUS_SUCCESS;
        });
        if (ioError(status)) open.branch->health.record(IoOperation::write, status, open.fileId, offset, length);
        return status;
    }
    static NTSTATUS flushBranch(BranchRoot& branch, View& view, uint64_t fileId) noexcept {
        const auto status = attempt([&]() -> NTSTATUS { view.flush(); return STATUS_SUCCESS; });
        if (!NT_SUCCESS(status)) branch.health.record(IoOperation::flush, status, fileId);
        return status;
    }
    static NTSTATUS flush(FSP_FILE_SYSTEM* fs, PVOID context, FSP_FSCTL_FILE_INFO* out) noexcept {
        return attempt([&]() -> NTSTATUS {
            auto& state = get(fs);
            if (context) {
                auto& open = opened(context);
                if (open.branch) {
                    const auto status = flushBranch(*open.branch, *open.view, open.fileId);
                    if (!NT_SUCCESS(status)) return status;
                }
                state.attributes(open, out);
                return STATUS_SUCCESS;
            }
            std::shared_lock lock(state.lock);
            NTSTATUS result = STATUS_SUCCESS;
            for (const auto& [_, branch] : state.branches) {
                const auto status = flushBranch(*branch, *branch->current(), 0);
                if (NT_SUCCESS(result) && !NT_SUCCESS(status)) result = status;
            }
            return result;
        });
    }
    static NTSTATUS getInfo(FSP_FILE_SYSTEM* fs, PVOID context, FSP_FSCTL_FILE_INFO* out) noexcept {
        return attempt([&]() -> NTSTATUS { get(fs).attributes(opened(context), out); return STATUS_SUCCESS; });
    }
    static NTSTATUS setBasic(FSP_FILE_SYSTEM* fs, PVOID context, UINT32 attr, UINT64 create,
            UINT64 access, UINT64 write, UINT64 change, FSP_FSCTL_FILE_INFO* out) noexcept {
        const auto result = getInfo(fs, context, out);
        if (!NT_SUCCESS(result)) return result;
        // The branch model preserves content, type and executable mode, not Windows metadata.
        return (create && create != out->CreationTime) || (access && access != out->LastAccessTime) ||
            (write && write != out->LastWriteTime) || (change && change != out->ChangeTime) ||
            (attr != INVALID_FILE_ATTRIBUTES && attr != out->FileAttributes)
            ? STATUS_NOT_SUPPORTED : STATUS_SUCCESS;
    }
    static NTSTATUS setSize(FSP_FILE_SYSTEM* fs, PVOID context, UINT64 size, BOOLEAN allocation, FSP_FSCTL_FILE_INFO* out) noexcept {
        return attempt([&]() -> NTSTATUS {
            auto& open = opened(context);
            if (!open.branch) return STATUS_FILE_IS_A_DIRECTORY;
            if (!allocation || size < info(open).size) open.view->truncate(open.file, size);
            get(fs).attributes(open, out);
            return STATUS_SUCCESS;
        });
    }
    static NTSTATUS setDelete(FSP_FILE_SYSTEM* fs, PVOID context, PWSTR name, BOOLEAN pending) noexcept {
        return attempt([&]() -> NTSTATUS {
            auto& state = get(fs);
            std::shared_lock lock(state.lock);
            auto& open = opened(context);
            if (!open.branch || open.fileId == rootFileId) return STATUS_ACCESS_DENIED;
            if (pending) {
                const auto resolved = state.path(name);
                if (open.branch != resolved.branch) return STATUS_ACCESS_DENIED;
                open.view->prepareDelete(open.file, resolved.inner);
            } else {
                open.view->cancelDelete(open.file);
            }
            return STATUS_SUCCESS;
        });
    }
    static NTSTATUS rename(FSP_FILE_SYSTEM* fs, PVOID context, PWSTR oldName, PWSTR newName, BOOLEAN replace) noexcept {
        return attempt([&]() -> NTSTATUS {
            auto& state = get(fs);
            std::shared_lock lock(state.lock);
            auto& open = opened(context);
            if (!open.branch) return STATUS_ACCESS_DENIED;
            const auto before = state.path(oldName);
            const auto after = state.path(newName);
            if (before.branch != open.branch || before.branch != after.branch) return STATUS_NOT_SAME_DEVICE;
            open.view->rename(open.file, before.inner, after.inner, replace);
            return STATUS_SUCCESS;
        });
    }
    static NTSTATUS getSecurity(FSP_FILE_SYSTEM* fs, PVOID, PSECURITY_DESCRIPTOR sd, SIZE_T* size) noexcept {
        return get(fs).security(sd, size);
    }
    static constexpr int directoryNameLimit = 255;
    static constexpr size_t directoryInfoBytes = sizeof(FSP_FSCTL_DIR_INFO) + directoryNameLimit * sizeof(wchar_t);

    static NTSTATUS readDirectory(FSP_FILE_SYSTEM* fs, PVOID context, PWSTR pattern, PWSTR marker,
            PVOID buffer, ULONG length, PULONG count) noexcept {
        *count = 0;
        return attempt([&]() -> NTSTATUS {
            auto& state = get(fs);
            auto& open = opened(context);
            const detail::MemoryCharge charge(state.buffers, directoryInfoBytes);
            const auto emit = [&](const auto& name, const Info& info, uint64_t prefix, bool readonly) {
                alignas(FSP_FSCTL_DIR_INFO) std::byte bytes[directoryInfoBytes]{};
                auto* entry = reinterpret_cast<FSP_FSCTL_DIR_INFO*>(bytes);
                size_t chars;
                if constexpr (std::is_same_v<std::decay_t<decltype(name)>, std::string_view>) {
                    chars = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, name.data(), static_cast<int>(name.size()),
                                               entry->FileNameBuf, directoryNameLimit);
                    if (!chars) throw Error(Code::corrupt, "Workspace directory entry has an invalid name.");
                } else {
                    const std::wstring_view wide(name);
                    chars = wide.size();
                    if (chars > directoryNameLimit) throw Error(Code::corrupt, "Workspace directory entry has an invalid length.");
                    std::memcpy(entry->FileNameBuf, wide.data(), chars * sizeof(wchar_t));
                }
                entry->Size = static_cast<UINT16>(sizeof(FSP_FSCTL_DIR_INFO) + chars * sizeof(wchar_t));
                state.attributes(info, prefix, readonly, &entry->FileInfo);
                return api().FspFileSystemAddDirInfo(entry, buffer, length, count) != FALSE;
            };
            if (!open.branch) {
                // Exact lookup by the full capability name works, but parent/wildcard walks cannot discover siblings.
                if (!marker && pattern && std::wcslen(pattern) == viewPrefix.size() + 2 * viewSecretBytes) {
                    std::shared_lock lock(state.lock);
                    const auto found = state.branches.find(viewKey(pattern));
                    if (found != state.branches.end()) {
                        const auto view = found->second->current();
                        if (!emit(found->first, view->stat(""), found->second->prefix, view->readOnly()))
                            return STATUS_SUCCESS;
                    }
                }
            } else {
                std::lock_guard cursor(open.cursor);
                const auto parent = info(open);
                if (parent.mode != directoryMode) return STATUS_NOT_A_DIRECTORY;
                const bool readonly = open.view->readOnly();
                const auto prefix = open.branch->prefix;
                const std::wstring_view after = marker ? marker : L"";
                if (after.empty() || open.directoryRevision == std::numeric_limits<uint64_t>::max())
                    open.directoryRevision = parent.revision;
                if (after.empty() && !emit(L".", parent, prefix, readonly)) return STATUS_SUCCESS;
                if (after.empty() || same(after, L".")) {
                    const bool branchRoot = parent.fileId == rootFileId;
                    const auto ancestor = branchRoot ? synthetic() : open.view->parent(open.file);
                    if (!emit(L"..", ancestor, branchRoot ? 0 : prefix, !branchRoot && readonly)) return STATUS_SUCCESS;
                }
                const auto last = after.empty() || same(after, L".") || same(after, L"..") ? std::string{} : narrow(after);
                bool full = false;
                const auto emitChild = [&](std::string_view name, const Info& info) {
                    full = !emit(name, info, prefix, readonly);
                    return !full;
                };
                open.view->enumerate(open.file, last, open.directoryRevision, std::cref(emitChild));
                if (full) return STATUS_SUCCESS;
            }
            api().FspFileSystemAddDirInfo(nullptr, buffer, length, count);
            return STATUS_SUCCESS;
        });
    }
    static VOID dispatcherStopped(FSP_FILE_SYSTEM* fs, BOOLEAN normal) noexcept {
        if (!normal) get(fs).stopped = true;
    }
};

const FSP_FILE_SYSTEM_INTERFACE& Mount::State::callbacks() {
    static const auto table = [] {
        FSP_FILE_SYSTEM_INTERFACE callbacks{};
        callbacks.GetVolumeInfo = volume;
        callbacks.GetSecurityByName = securityByName;
        callbacks.Create = create;
        callbacks.Open = open;
        callbacks.Overwrite = overwrite;
        callbacks.Cleanup = cleanup;
        callbacks.Close = close;
        callbacks.Read = read;
        callbacks.Write = write;
        callbacks.Flush = flush;
        callbacks.GetFileInfo = getInfo;
        callbacks.SetBasicInfo = setBasic;
        callbacks.SetFileSize = setSize;
        callbacks.SetDelete = setDelete;
        callbacks.Rename = rename;
        callbacks.GetSecurity = getSecurity;
        callbacks.ReadDirectory = readDirectory;
        callbacks.DispatcherStopped = dispatcherStopped;
        return callbacks;
    }();
    return table;
}

Mount::Mount(std::string instance, detail::MemoryCounter* buffers) : Mount(std::move(instance), false, buffers) {}
Mount::Mount(std::string instance, bool probing, detail::MemoryCounter* buffers)
    : state_(std::make_unique<State>(std::move(instance), probing, buffers)) {
    auto& state = *state_;
    FSP_FSCTL_VOLUME_PARAMS params{};
    params.Version = sizeof params;
    params.SectorSize = 512;
    params.SectorsPerAllocationUnit = blockSize / params.SectorSize;
    params.MaxComponentLength = 255 * sizeof(wchar_t);
    params.VolumeSerialNumber = state.serial;
    params.VolumeCreationTime = state.time;
    // A kernel data cache shared by opens of one pathname cannot represent
    // the historical and current tree simultaneously.
    params.FileInfoTimeout = 0;
    params.CasePreservedNames = params.UnicodeOnDisk = params.PersistentAcls = TRUE;
    params.UmFileContextIsUserContext2 = params.FlushAndPurgeOnCleanup = params.PassQueryDirectoryPattern = TRUE;
    params.SupportsPosixUnlinkRename = TRUE;
    wcscpy_s(params.FileSystemName, L"Conductor");
    check(api().FspFileSystemCreate(device, &params, &State::callbacks(), &state.fs), "WINFSP_MOUNT", "Cannot create WinFsp volume");
    state.fs->UserContext = &state;
    check(api().FspFileSystemStartDispatcher(state.fs, 0), "WINFSP_MOUNT", "Cannot start WinFsp dispatcher");
    state.started = true;
    publishDrive(state.fs->VolumeName, state.drive, state.driveLink);
    const auto root = state.drive + L"\\";
    state.mounted = {narrow(root), state.identity(root, volumeRootId), nullptr};
}

Mount::~Mount() = default;
const Root& Mount::root() const { return state_->mounted; }

HandleStats Mount::handles() const {
    const auto count = state_->handles.current.load();
    return {count, std::max(count, state_->handles.peak.load())};
}

void Mount::verify(const Root& root) const {
    if (state_->identity(widen(root.cwd)) != root.identity)
        throw Failure("PROVIDER_LOST", "Mounted workspace root identity changed.");
}

Root Mount::add(std::shared_ptr<View> view) {
    auto& state = *state_;
    state.operational();
    std::unique_lock lock(state.lock);
    const auto slot = state.branches.size() + 1;
    if (slot > UINT16_MAX) throw Failure("WORKSPACE_RESOURCE", "Too many mounted workspace roots.");
    auto label = viewName();
    auto path = state.drive + L"\\" + label;
    const auto prefix = uint64_t(slot) << viewBits;
    auto branch = std::make_shared<BranchRoot>(std::move(view), prefix);
    if (!state.branches.emplace(std::move(label), branch).second)
        throw Failure("WORKSPACE_RESOURCE", "Cannot assign a unique workspace root name.");
    lock.unlock();
    return {narrow(path), state.identity(path, prefix | rootFileId), {branch, &branch->health}};
}

std::pair<std::shared_ptr<View>, Checkpoint> Mount::switchView(const Root& root, Engine& engine, std::string_view group,
        uint64_t generation, uint64_t expectedSeq, const std::vector<Entry>& changes, std::string_view restoreToken) {
    auto& state = *state_;
    std::shared_ptr<BranchRoot> branch;
    {
        std::shared_lock lock(state.lock);
        const auto path = widen(root.cwd);
        const auto found = state.branches.find(path.substr(state.drive.size() + 1));
        if (found == state.branches.end()) throw Failure("PROVIDER_LOST", "The mounted root no longer exists.");
        branch = found->second;
    }
    auto result = engine.switchView(group, generation, expectedSeq, changes, restoreToken);
    branch->install(result.first);
    return result;
}

void Mount::close() {
    auto& state = *state_;
    state.operational();
    {
        std::unique_lock lock(state.lock);
        if (const auto open = state.handles.current.load()) throw Failure("VIEWS_BUSY",
            "Workspace still has " + std::to_string(open) + " open handles or active mappings; leave it mounted until they release.");
        for (const auto& [_, branch] : state.branches)
            check(State::flushBranch(*branch, *branch->current(), 0), "WORKSPACE_IO_FAULT", "Cannot flush workspace before unmount");
        state.closing = true;
    }
    state.unmount();
}

uint32_t probe() {
    Mount mount("probe", true, nullptr);
    auto& state = *mount.state_;
    {
        // The mount's root-identity check closes its Win32 handle synchronously,
        // but WinFsp can deliver the corresponding Close callback later.
        std::unique_lock lock(state.releaseLock);
        if (!state.released.wait_for(lock, std::chrono::seconds(2), [&] { return state.handles.current.load() == 0; }))
            throw Failure("VIEWS_BUSY", "WinFsp did not release the probe mount's open handles before its deadline.");
    }
    mount.close(); // Still refuses any handle opened after the release observation.
    return state.driverVersion;
}

} // namespace workspace::mount
