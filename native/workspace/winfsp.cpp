#include "winfsp.hpp"
#include "core-budget.hpp"

#include <winfsp/winfsp.h>
#include <sddl.h>
#include <bcrypt.h>
#include <shellapi.h>
#include <objbase.h>
#include <winternl.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <charconv>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <map>
#include <mutex>
#include <optional>
#include <shared_mutex>
#include <thread>
#include <type_traits>

namespace workspace::mount {
class BranchHealth {
public:
    void record(IoOperation operation, NTSTATUS status, uint64_t fileId, uint64_t offset = 0, uint32_t length = 0,
                bool writeback = false) noexcept {
        AcquireSRWLockExclusive(&lock_);
        last_ = {last_.seq + 1, operation, static_cast<uint32_t>(status), fileId, offset, length};
        if (writeback && NT_SUCCESS(writebackFailure_)) writebackFailure_ = status;
        ReleaseSRWLockExclusive(&lock_);
    }

    IoFault fault() const noexcept {
        AcquireSRWLockShared(&lock_);
        const auto result = last_;
        ReleaseSRWLockShared(&lock_);
        return result;
    }

    NTSTATUS writebackFailure() const noexcept {
        AcquireSRWLockShared(&lock_);
        const auto result = writebackFailure_;
        ReleaseSRWLockShared(&lock_);
        return result;
    }

    std::atomic_uint64_t readRefusals{0};
private:
    mutable SRWLOCK lock_ = SRWLOCK_INIT;
    IoFault last_;
    NTSTATUS writebackFailure_ = STATUS_SUCCESS;
};

IoFault Root::fault() const noexcept { return health ? health->fault() : IoFault{}; }
uint64_t Root::readRefusals() const noexcept { return health ? health->readRefusals.load() : 0; }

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
    FSP(FspFileSystemSetMountPointEx);
    FSP(FspFileSystemRemoveMountPoint);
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
    explicit WinHandle(HANDLE value = INVALID_HANDLE_VALUE) noexcept : handle(value ? value : INVALID_HANDLE_VALUE) {}
    WinHandle(WinHandle&& other) noexcept : handle(std::exchange(other.handle, INVALID_HANDLE_VALUE)) {}
    WinHandle& operator=(WinHandle&& other) noexcept {
        close();
        handle = std::exchange(other.handle, INVALID_HANDLE_VALUE);
        return *this;
    }
    explicit operator bool() const noexcept { return handle != INVALID_HANDLE_VALUE; }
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

WinHandle processToken(HANDLE process) {
    HANDLE token;
    if (!OpenProcessToken(process, TOKEN_QUERY, &token))
        throw Failure("WINFSP_SECURITY", "Could not open provider identity token.");
    return WinHandle{token};
}

std::vector<std::byte> tokenUser(HANDLE token) {
    DWORD size = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &size);
    std::vector<std::byte> bytes(size);
    if (!size || !GetTokenInformation(token, TokenUser, bytes.data(), size, &size))
        throw Failure("WINFSP_SECURITY", "Could not read provider user SID.");
    return bytes;
}

LocalMemory securityDescriptor() {
    const auto token = processToken(GetCurrentProcess());
    const auto user = tokenUser(token.handle);
    LPWSTR sid = nullptr;
    if (!ConvertSidToStringSidW(reinterpret_cast<const TOKEN_USER*>(user.data())->User.Sid, &sid))
        throw Failure("WINFSP_SECURITY", "Could not convert provider user SID.");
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
    case Code::noSpace: return STATUS_DISK_FULL;
    case Code::cancelled: return STATUS_CANCELLED;
    case Code::staleGeneration: return STATUS_VOLUME_DISMOUNTED;
    case Code::ephemeralConflict:
    case Code::writersPending: return STATUS_SHARING_VIOLATION;
    case Code::unconfirmed:
    case Code::temporaryWrite:
    case Code::io: return STATUS_IO_DEVICE_ERROR;
    }
    return STATUS_INTERNAL_ERROR;
}

template<class F> NTSTATUS attempt(F run, Code* code = nullptr) noexcept {
    try { return run(); }
    catch (const Error& error) {
        if (code) *code = error.code;
        return errorStatus(error);
    }
    catch (const std::bad_alloc&) { return STATUS_INSUFFICIENT_RESOURCES; }
    catch (...) { return STATUS_INTERNAL_ERROR; }
}

constexpr auto releaseGrace = std::chrono::milliseconds(75);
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
    std::string label;

    std::wstring volumePath;

    BranchRoot(std::shared_ptr<View> view, uint64_t prefix, std::string label, std::wstring volumePath)
        : view(std::move(view)), prefix(prefix), label(std::move(label)), volumePath(std::move(volumePath)) {}
    std::shared_ptr<View> current() const { return std::atomic_load(&view); }
    void install(std::shared_ptr<View> next) noexcept { std::atomic_store(&view, std::move(next)); }
};
struct Path {
    std::shared_ptr<BranchRoot> branch;
    std::string inner;
    std::wstring_view mountName;
};
struct Open {
    Open* next = nullptr;
    Open** link = nullptr;
    bool dataAccess = false;
    bool cleaned = false;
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

std::wstring privateName(std::wstring_view prefix) {
    std::array<unsigned char, viewSecretBytes> bytes;
    if (!NT_SUCCESS(BCryptGenRandom(nullptr, bytes.data(), static_cast<ULONG>(bytes.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG)))
        throw Failure("WORKSPACE_RESOURCE", "Cannot generate a private workspace root name.");
    constexpr wchar_t hex[] = L"0123456789abcdef";
    std::wstring result(prefix);
    result.reserve(prefix.size() + 2 * bytes.size());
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

#include "winfsp-mount-manager.hpp"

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
    return version;
}

int runMountManager(int argc, char** argv) {
    try { return mountManagerChild(argc, argv); }
    catch (const Failure& error) { return std::strcmp(error.code, mountPathFailed) == 0 ? helperBadTemp : helperRejected; }
    catch (const std::exception&) { return helperRejected; }
}

struct Mount::State {
    FSP_FILE_SYSTEM* fs = nullptr;
    MountManagerHelper mountManager;
    std::optional<PinnedTemp> directMount;
    bool started = false;
    std::atomic_bool stopped{false};
    detail::MemoryCounter handles;
    std::unique_ptr<detail::Budget> probeBudget;
    detail::Budget& budget;
    std::mutex releaseLock;
    Open* firstOpen = nullptr;
    std::function<void()> onIdle;
    std::thread purgeWorker;
    bool purging = false;
    bool stopPurge = false;
    size_t cleanedFiles = 0;
    std::condition_variable released;
    const uint32_t driverVersion;
    bool closing = false;
    std::shared_mutex lock;
    std::map<std::wstring, std::shared_ptr<BranchRoot>> branches;
    std::wstring directory;
    std::string instance;
    Root mounted;
    uint32_t serial;
    uint64_t time;
    LocalMemory acl{securityDescriptor()};

    State(std::string instance, detail::Budget* budget)
        : probeBudget(budget ? nullptr : std::make_unique<detail::Budget>(detail::defaultBudgetBytes)),
          budget(budget ? *budget : *probeBudget), driverVersion(preflight()), instance(std::move(instance)) {
        serial = static_cast<uint32_t>(std::hash<std::string>{}(this->instance));
        if (!serial) serial = 1;
        FILETIME now;
        GetSystemTimePreciseAsFileTime(&now);
        time = (uint64_t(now.dwHighDateTime) << 32) | now.dwLowDateTime;
    }
    void startPurge() {
        if (!purgeWorker.joinable()) purgeWorker = std::thread([this] { drainSections(); });
        purging = true;
        released.notify_all();
    }

    // Cleanup can precede the last unmap. Windows can then keep the section on
    // standby indefinitely without issuing Close. A metadata-only open/close
    // lets FlushAndPurgeOnCleanup run again; only the real Close retires a handle.
    void drainSections() {
        std::unique_lock guard(releaseLock);
        while (!stopPurge) {
            released.wait(guard, [&] { return stopPurge || (purging && cleanedFiles); });
            auto delay = std::chrono::milliseconds(125);
            while (!stopPurge && purging && cleanedFiles) {
                std::vector<std::wstring> paths;
                for (auto* h = firstOpen; h; h = h->next) {
                    if (!h->cleaned) continue;
                    try {
                        auto path = widen(h->view->canonicalPath(h->file));
                        std::replace(path.begin(), path.end(), L'/', L'\\');
                        paths.push_back(h->branch->volumePath + path);
                    } catch (const Error&) {
                        // An unlinked entry has no path to reopen. Keep waiting for Close.
                    }
                }
                guard.unlock();
                std::sort(paths.begin(), paths.end());
                paths.erase(std::unique(paths.begin(), paths.end()), paths.end());
                for (const auto& path : paths) {
                    WinHandle probe{CreateFileW(path.c_str(), 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                        nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
                }
                guard.lock();
                if (released.wait_for(guard, delay, [&] { return stopPurge || !purging || !cleanedFiles; })) break;
                delay = std::min(delay * 2, std::chrono::milliseconds(4000));
            }
        }
    }

    ~State() { unmount(); }
    bool unmount() noexcept {
        if (!fs) return true;
        if (purgeWorker.joinable()) {
            {
                std::lock_guard guard(releaseLock);
                stopPurge = true;
            }
            released.notify_all();
            purgeWorker.join();
        }
        const auto removed = mountManager.stop();
        // WinFsp releases its own delete-on-close junction handle.
        api().FspFileSystemRemoveMountPoint(fs);
        directMount.reset();
        if (started) api().FspFileSystemStopDispatcher(fs);
        api().FspFileSystemDelete(fs);
        fs = nullptr;
        return removed;
    }
    static State& get(FSP_FILE_SYSTEM* fs) { return *static_cast<State*>(fs->UserContext); }
    static const FSP_FILE_SYSTEM_INTERFACE& callbacks();

    void operational() const {
        if (!fs || stopped)
            throw Failure("PROVIDER_LOST", "WinFsp dispatcher stopped; workspace results are unconfirmed.");
        if (!mountManager.running())
            throw Failure("PROVIDER_LOST", "WinFsp Mount Manager helper exited; workspace results are unconfirmed.");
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
        if (readOnly || info.readOnlyAttribute) out->FileAttributes |= FILE_ATTRIBUTE_READONLY;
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
    std::string identity(const std::wstring& path, uint64_t expected = 0, bool verifyDosPath = false) const {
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
        if (verifyDosPath && !same(dosPath(root.handle), path))
            throw Failure("WINFSP_REALPATH", "WinFsp did not resolve the mounted workspace directory to its ordinary DOS path.");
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
            const auto disposition = options >> 24;
            const bool replacing = disposition == FILE_SUPERSEDE || disposition == FILE_OVERWRITE || disposition == FILE_OVERWRITE_IF;
            // GetSecurityByName supplies WinFsp's access check. Recheck on the
            // opened identity in case its attributes changed since that check.
            if (!create && !directory && (out->FileAttributes & FILE_ATTRIBUTE_READONLY)) {
                if (options & FILE_DELETE_ON_CLOSE) return STATUS_CANNOT_DELETE;
                if ((access & (FILE_WRITE_DATA | FILE_APPEND_DATA)) || replacing) return STATUS_ACCESS_DENIED;
            }
            handle->dataAccess = !directory && (access & (FILE_READ_DATA | FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_EXECUTE));
            if ((options & FILE_DIRECTORY_FILE) && !directory) return STATUS_NOT_A_DIRECTORY;
            if ((options & FILE_NON_DIRECTORY_FILE) && directory) return STATUS_FILE_IS_A_DIRECTORY;
            const auto normalized = normalizedName(path, *handle, openInfo);
            if (!NT_SUCCESS(normalized)) return normalized;
            handle->fileId = out->IndexNumber & ((uint64_t(1) << viewBits) - 1);
            if (!create && !directory && !out->FileSize && (access & FILE_READ_DATA) && !replacing) {
                // WinFsp may complete EOF before dispatching a read. A separate
                // overwrite callback replaces the file without consuming it.
                auto code = Code::io;
                const auto status = attempt([&]() -> NTSTATUS {
                    handle->view->verifyEmpty(handle->file);
                    return STATUS_SUCCESS;
                }, &code);
                observeRead(*handle, status, code);
                if (!NT_SUCCESS(status)) return status;
            }
            if (options & FILE_DELETE_ON_CLOSE) handle->view->prepareDelete(handle->file, path.inner, true);
            // Intrusive list: no separate allocation or pathname copy on the open path.
            std::lock_guard guard(state.releaseLock);
            handle->link = &state.firstOpen;
            handle->next = state.firstOpen;
            if (handle->next) handle->next->link = &handle->next;
            state.firstOpen = handle.get();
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
        auto& state = get(fs);
        auto& handle = opened(context);
        if (handle.dataAccess) {
            std::lock_guard guard(state.releaseLock);
            handle.cleaned = true;
            ++state.cleanedFiles;
            if (state.purging) state.released.notify_all();
        }
        if (!(flags & FspCleanupDelete)) return;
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
        auto& state = get(fs);
        {
            std::lock_guard lock(state.releaseLock);
            auto* handle = static_cast<Open*>(context);
            *handle->link = handle->next;
            if (handle->next) handle->next->link = handle->link;
            if (handle->cleaned) --state.cleanedFiles;
            delete handle;
            state.handles.subtract(1);
            if (!state.firstOpen) {
                state.purging = false;
                if (state.onIdle) std::exchange(state.onIdle, {})();
            }
        }
        state.released.notify_all();
    }
    static void observeRead(Open& open, NTSTATUS status, Code code, uint64_t offset = 0, uint32_t length = 0) noexcept {
        if (!open.branch) return;
        if (code == Code::resource || code == Code::cancelled) ++open.branch->health.readRefusals;
        else if (ioError(status) || status == STATUS_INSUFFICIENT_RESOURCES)
            open.branch->health.record(IoOperation::read, status, open.fileId, offset, length);
    }
    static NTSTATUS read(FSP_FILE_SYSTEM*, PVOID context, PVOID bytes, UINT64 offset, ULONG length, PULONG count) noexcept {
        *count = 0;
        auto& open = opened(context);
        if (!open.branch) return STATUS_FILE_IS_A_DIRECTORY;
        auto code = Code::io;
        const auto status = attempt([&]() -> NTSTATUS {
            *count = static_cast<ULONG>(open.view->read(open.file, offset, bytes, length));
            return !*count && length ? STATUS_END_OF_FILE : STATUS_SUCCESS;
        }, &code);
        observeRead(open, status, code, offset, length);
        return status;
    }
    template<class F> static NTSTATUS writeJournal(Open& open, bool deferred, uint64_t offset, uint32_t length, F run) noexcept {
        auto code = Code::io;
        const auto status = attempt(run, &code);
        if ((ioError(status) && code != Code::temporaryWrite) || (deferred && !NT_SUCCESS(status)))
            open.branch->health.record(IoOperation::write, status, open.fileId, offset, length, deferred);
        return status;
    }

    static NTSTATUS write(FSP_FILE_SYSTEM* fs, PVOID context, PVOID bytes, UINT64 offset, ULONG length,
            BOOLEAN append, BOOLEAN constrained, PULONG count, FSP_FSCTL_FILE_INFO* out) noexcept {
        *count = 0;
        auto& open = opened(context);
        if (!open.branch) return STATUS_FILE_IS_A_DIRECTORY;
        return writeJournal(open, constrained, offset, length, [&]() -> NTSTATUS {
            *count = static_cast<ULONG>(open.view->write(open.file, offset, bytes, length, append, constrained));
            get(fs).attributes(open, out);
            return STATUS_SUCCESS;
        });
    }
    static NTSTATUS flushBranch(BranchRoot& branch, View& view, uint64_t fileId, Code* failure = nullptr) noexcept {
        // Flushing the current bytes cannot prove that a failed kernel writeback arrived.
        const auto writeback = branch.health.writebackFailure();
        if (!NT_SUCCESS(writeback)) return writeback;
        auto code = Code::io;
        const auto status = attempt([&]() -> NTSTATUS { view.flush(); return STATUS_SUCCESS; }, &code);
        if (!NT_SUCCESS(status)) {
            if (failure) *failure = code;
            if (code != Code::writersPending && code != Code::resource && code != Code::cancelled)
                branch.health.record(IoOperation::flush, status, fileId);
        }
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
        if ((create && create != out->CreationTime) || (access && access != out->LastAccessTime) ||
            (write && write != out->LastWriteTime) || (change && change != out->ChangeTime))
            return STATUS_NOT_SUPPORTED;
        if (attr == INVALID_FILE_ATTRIBUTES || attr == out->FileAttributes) return STATUS_SUCCESS;
        if ((out->FileAttributes & FILE_ATTRIBUTE_DIRECTORY) || (attr & ~FILE_ATTRIBUTE_READONLY))
            return STATUS_NOT_SUPPORTED;
        // WinFsp strips NORMAL before dispatch; zero clears READONLY.
        auto& open = opened(context);
        return attempt([&]() -> NTSTATUS {
            open.view->setReadOnlyAttribute(open.file, attr == FILE_ATTRIBUTE_READONLY);
            out->FileAttributes = attr ? attr : FILE_ATTRIBUTE_NORMAL;
            return STATUS_SUCCESS;
        });
    }
    static NTSTATUS setSize(FSP_FILE_SYSTEM* fs, PVOID context, UINT64 size, BOOLEAN allocation, FSP_FSCTL_FILE_INFO* out) noexcept {
        auto& open = opened(context);
        if (!open.branch) return STATUS_FILE_IS_A_DIRECTORY;
        return writeJournal(open, false, size, 0, [&]() -> NTSTATUS {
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
        auto& open = opened(context);
        auto code = Code::io;
        const auto status = attempt([&]() -> NTSTATUS {
            auto& state = get(fs);
            auto charge = state.budget.reserve(detail::BudgetClass::io, directoryInfoBytes);
            alignas(FSP_FSCTL_DIR_INFO) std::byte bytes[directoryInfoBytes]{};
            charge.commit();
            charge.setPinned(true);
            const auto emit = [&](const auto& name, const Info& info, uint64_t prefix, bool readonly) {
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
        }, &code);
        if (!NT_SUCCESS(status)) *count = 0;
        observeRead(open, status, code, 0, length);
        return status;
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

Mount::Mount(std::string instance, const std::filesystem::path& parent, detail::Budget* budget)
    : state_(std::make_unique<State>(std::move(instance), budget)) {
    auto& state = *state_;
    // "probe" cannot be a hello instance ID. Only --probe uses an ordinary,
    // disposable directory mount; a real workspace never falls back to it.
    const bool probeOnly = state.instance == "probe";
    const auto nonce = privateName(L"");
    WinHandle temp;
    if (probeOnly) {
        state.directory = (parent / (L"omp-workspace-" + nonce)).lexically_normal().make_preferred().wstring();
    } else {
        temp = openMountTemp(parent);
        state.directory = mountPath(dosPath(temp.handle), nonce);
    }
    auto attachPath = probeOnly ? state.directory : L"\\\\.\\" + state.directory;
    check(api().FspFileSystemPreflight(device, attachPath.data()), "WINFSP_UNAVAILABLE",
        "WinFsp driver or the private directory mount point is unavailable");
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
    if (probeOnly || isElevated(GetCurrentProcess())) {
        if (!probeOnly) {
            state.directMount.emplace(temp.handle, nonce, state.acl.address);
            requireWin(same(mountPath(state.directMount->path, nonce), state.directory), mountPathFailed,
                "The provider's TEMP path changed before the WinFsp mount.");
        }
        check(api().FspFileSystemSetMountPointEx(state.fs, attachPath.data(), state.acl.address),
            "WINFSP_MOUNT", "Cannot attach WinFsp to the private directory mount point");
    } else {
        const auto pins = pinDirectories(state.directory.substr(0, state.directory.rfind(L'\\')));
        requireWin(sameFile(temp.handle, pins.back().handle), mountPathFailed, "The provider's TEMP directory was replaced.");
        state.mountManager.start(state.fs->VolumeHandle, temp.handle, nonce);
    }
    state.mounted = {narrow(state.directory), state.identity(state.directory, volumeRootId, !probeOnly), nullptr};
}

Mount::~Mount() = default;
const Root& Mount::root() const { return state_->mounted; }

HandleStats Mount::handles() const {
    const auto count = state_->handles.current.load();
    return {count, std::max(count, state_->handles.peak.load())};
}

void Mount::verify(const Root& root) const {
    auto& state = *state_;
    const auto path = widen(root.cwd);
    uint64_t expected = volumeRootId;
    if (path != state.directory) {
        const auto prefix = state.directory.size();
        if (path.size() <= prefix || path.compare(0, prefix, state.directory) != 0 || path[prefix] != L'\\')
            throw Failure("PROVIDER_LOST", "Workspace root is not under its original mount.");
        std::shared_lock lock(state.lock);
        const auto found = state.branches.find(path.substr(prefix + 1));
        if (found == state.branches.end() || &found->second->health != root.health.get())
            throw Failure("PROVIDER_LOST", "Workspace root is not an issued branch capability.");
        expected = found->second->prefix | rootFileId;
    }
    if (state.identity(path, expected) != root.identity)
        throw Failure("PROVIDER_LOST", "Mounted workspace root identity changed.");
}

void Mount::drainWriters(const View& view) const {
    auto& state = *state_;
    state.operational();
    std::unique_lock lock(state.releaseLock);
    state.released.wait_for(lock, releaseGrace, [&] { return state.stopped || !view.writableHandles(); });
    state.operational();
}

Root Mount::add(std::shared_ptr<View> view, std::string group) {
    auto& state = *state_;
    verify(state.mounted);
    std::unique_lock lock(state.lock);
    const auto slot = state.branches.size() + 1;
    if (slot > UINT16_MAX) throw Failure("WORKSPACE_RESOURCE", "Too many mounted workspace roots.");
    auto label = privateName(viewPrefix);
    auto path = state.directory + L"\\" + label;
    const auto prefix = uint64_t(slot) << viewBits;
    // Address this exact device, never a replaceable junction in the temp directory.
    auto volumePath = std::wstring(L"\\\\?\\GLOBALROOT") + state.fs->VolumeName + L"\\" + label + L"\\";
    auto branch = std::make_shared<BranchRoot>(std::move(view), prefix, std::move(group), std::move(volumePath));
    const auto inserted = state.branches.emplace(std::move(label), branch);
    if (!inserted.second) throw Failure("WORKSPACE_RESOURCE", "Cannot assign a unique workspace root name.");
    lock.unlock();
    try { return {narrow(path), state.identity(path, prefix | rootFileId, state.instance != "probe"), {branch, &branch->health}}; }
    catch (...) {
        lock.lock();
        state.branches.erase(inserted.first);
        throw;
    }
}

std::pair<std::shared_ptr<View>, Checkpoint> Mount::switchView(const Root& root, Engine& engine, std::string_view group,
        uint64_t generation, uint64_t expectedSeq, const std::vector<Entry>& changes, std::string_view restoreToken) {
    auto& state = *state_;
    verify(root);
    std::shared_ptr<BranchRoot> branch;
    {
        std::shared_lock lock(state.lock);
        const auto path = widen(root.cwd);
        const auto found = state.branches.find(path.substr(state.directory.size() + 1));
        if (found == state.branches.end() || &found->second->health != root.health.get())
            throw Failure("PROVIDER_LOST", "The mounted root is not an issued branch capability.");
        branch = found->second;
    }
    drainWriters(*branch->current());
    auto result = engine.switchView(group, generation, expectedSeq, changes, restoreToken);
    branch->install(result.first);
    return result;
}

std::string Mount::watchHandles(std::function<void()> onIdle) {
    auto& state = *state_;
    std::lock_guard guard(state.releaseLock);
    if (!state.firstOpen) return {};
    state.onIdle = std::move(onIdle);
    state.startPurge();
    BusyHandles busy;
    for (auto* h = state.firstOpen; h; h = h->next) {
        if (!busy.sample(h->branch ? std::string_view(h->branch->label) : std::string_view{}, h->view.get(), h->file)) break;
    }
    return busy.describe(state.handles.current.load());
}

void Mount::close(std::function<void()> onIdle) {
    auto& state = *state_;
    state.operational();
    {
        // Root verification closes Win32 handles before WinFsp delivers Close.
        // Let callbacks drain without blocking pending filesystem operations.
        std::unique_lock lock(state.releaseLock);
        // Revisit standby images within the grace period, before reporting a busy mount.
        // Arm the owner's idle notification only if the final check still refuses close.
        if (state.cleanedFiles) state.startPurge();
        state.released.wait_for(lock, releaseGrace, [&] { return state.stopped || !state.handles.current.load(); });
    }
    {
        std::unique_lock lock(state.lock);
        state.operational();
        // Admission is closed and Close cannot pass between the check and arming the wakeup.
        const auto busy = watchHandles(std::move(onIdle));
        if (!busy.empty()) throw Failure("VIEWS_BUSY", busy);
        for (const auto& [_, branch] : state.branches) {
            auto code = Code::io;
            const auto status = State::flushBranch(*branch, *branch->current(), 0, &code);
            if (code == Code::resource || code == Code::cancelled)
                throw Error(code, "Workspace flush could not obtain memory before unmount.");
            check(status, "WORKSPACE_IO_FAULT", "Cannot flush workspace before unmount");
        }
        state.closing = true;
    }
    if (!state.unmount()) throw Failure("PROVIDER_LOST", "WinFsp Mount Manager helper did not confirm mount cleanup.");
}

uint32_t probe() {
    Mount mount("probe", std::filesystem::temp_directory_path());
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
