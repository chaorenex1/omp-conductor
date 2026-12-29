// Disposable local-only CFAPI provider for view-l3.live.ts. No Explorer registration,
// network, shell integration, or existing user directories as sync roots.
#define NOMINMAX
#include <windows.h>
#include <cfapi.h>
#include <algorithm>
#include <atomic>
#include <cstring>
#include <filesystem>
#include <iostream>
#include <memory>
#include <string>
#include <vector>
#pragma comment(lib, "CldApi.lib")
namespace fs = std::filesystem;

static void check(HRESULT hr, const char* operation) {
    if (FAILED(hr)) {
        std::cerr << operation << ": 0x" << std::hex << unsigned(hr) << std::dec << std::endl;
        throw std::runtime_error(operation);
    }
}
struct File {
    fs::path relative;
    HANDLE source = INVALID_HANDLE_VALUE;
    CF_FS_METADATA metadata{};
    explicit File(const fs::path& path) : relative(path.lexically_relative(L"project")) {
        // Pin a single shared snapshot, rather than reading whichever version
        // happens to be at the original pathname during a delayed callback.
        source = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr);
        if (source == INVALID_HANDLE_VALUE) check(HRESULT_FROM_WIN32(GetLastError()), "open baseline");
        if (!GetFileInformationByHandleEx(source, FileBasicInfo, &metadata.BasicInfo, sizeof(FILE_BASIC_INFO)) ||
            !GetFileSizeEx(source, &metadata.FileSize)) {
            auto error = GetLastError(); CloseHandle(source); check(HRESULT_FROM_WIN32(error), "stat baseline");
        }
    }
    ~File() { CloseHandle(source); }
};
static std::vector<std::unique_ptr<File>> snapshot;
static std::vector<fs::path> directories;
struct Counters { std::atomic<long long> requests{0}, bytes{0}, errors{0}, cancelled{0}; };

static void CALLBACK fetch(const CF_CALLBACK_INFO* info, const CF_CALLBACK_PARAMETERS* request) noexcept {
    auto& metrics = *static_cast<Counters*>(info->CallbackContext);
    ++metrics.requests;
    CF_OPERATION_INFO op{};
    op.StructSize = sizeof(op);
    op.Type = CF_OPERATION_TYPE_TRANSFER_DATA;
    op.ConnectionKey = info->ConnectionKey;
    op.TransferKey = info->TransferKey;
    op.CorrelationVector = info->CorrelationVector;
    op.RequestKey = info->RequestKey;
    CF_OPERATION_PARAMETERS args{};
    args.ParamSize = FIELD_OFFSET(CF_OPERATION_PARAMETERS, TransferData) + sizeof(args.TransferData);
    auto& transfer = args.TransferData;
    auto offset = request->FetchData.RequiredFileOffset.QuadPart;
    auto length = request->FetchData.RequiredLength.QuadPart;
    DWORD index = MAXDWORD;
    if (info->FileIdentityLength == sizeof(index)) std::memcpy(&index, info->FileIdentity, sizeof(index));
    // Identity indexes the immutable table even if the view's file was renamed.
    const auto file = index < snapshot.size() ? snapshot[index].get() : nullptr;
    constexpr DWORD block = 128 * 1024;
    // Supply page-aligned memory even to non-buffered kernel I/O.
    std::unique_ptr<void, decltype(&_aligned_free)> buffer(_aligned_malloc(block, 4096), &_aligned_free);
    while (length > 0) {
        const auto available = file ? file->metadata.FileSize.QuadPart - offset : 0;
        const auto n = std::min<LONGLONG>({block, length, available});
        OVERLAPPED position{};
        position.Offset = DWORD(offset);
        position.OffsetHigh = DWORD(offset >> 32);
        DWORD read = 0;
        const bool ok = n > 0 && buffer && ReadFile(file->source, buffer.get(), DWORD(n), &read, &position) && read == n;
        transfer.CompletionStatus = ok ? 0 : NTSTATUS(0xC000CF12L); // STATUS_CLOUD_FILE_UNSUCCESSFUL
        transfer.Buffer = ok ? buffer.get() : nullptr;
        transfer.Offset.QuadPart = offset;
        transfer.Length.QuadPart = ok ? n : length;
        HRESULT hr = CfExecute(&op, &args);
        // The kernel may cancel speculative read-ahead when a handle closes.
        if (ok && hr == HRESULT_FROM_WIN32(ERROR_CLOUD_FILE_REQUEST_CANCELED)) { ++metrics.cancelled; break; }
        if (!ok || FAILED(hr)) {
            std::fprintf(stderr, "transfer id=%lu offset=%lld length=%lld read=%lu hr=0x%08lx\n",
                index, offset, length, read, static_cast<unsigned long>(hr));
            ++metrics.errors;
            break;
        }
        metrics.bytes += n;
        length -= n;
        offset += n;
        if (n == available) break;
    }
}
static const CF_CALLBACK_REGISTRATION handlers[] = {
    { CF_CALLBACK_TYPE_FETCH_DATA, fetch }, CF_CALLBACK_REGISTRATION_END
};
struct View {
    const fs::path root;
    CF_CONNECTION_KEY key{};
    Counters counters;
    bool registered = false, connected = false;
    explicit View(const wchar_t* name) : root(fs::absolute(name)) {}
    void connect() {
        check(CfConnectSyncRoot(root.c_str(), handlers, &counters, CF_CONNECT_FLAG_BLOCK_SELF_IMPLICIT_HYDRATION, &key), "connect");
        connected = true;
    }
    void start() {
        if (!fs::create_directory(root)) throw std::runtime_error("refusing existing view");
        CF_SYNC_REGISTRATION reg{};
        reg.StructSize = sizeof(reg);
        reg.ProviderName = L"Conductor local test";
        reg.ProviderVersion = L"1.0";
        CF_SYNC_POLICIES policy{};
        policy.StructSize = sizeof(policy);
        // PARTIAL saved bytes on random reads but failed concurrent cold rg
        // reads with ERROR_OFFSET_ALIGNMENT_VIOLATION on the test NTFS volume.
        policy.Hydration.Primary = CF_HYDRATION_POLICY_FULL;
        policy.Hydration.Modifier = CF_HYDRATION_POLICY_MODIFIER_AUTO_DEHYDRATION_ALLOWED;
        // An ordinary subdirectory containing cloud files lost every nested
        // hit in the native no-follow search. Populate all levels explicitly.
        policy.Population.Primary = CF_POPULATION_POLICY_FULL;
        check(CfRegisterSyncRoot(root.c_str(), &reg, &policy,
            CF_REGISTER_FLAG_DISABLE_ON_DEMAND_POPULATION_ON_ROOT | CF_REGISTER_FLAG_MARK_IN_SYNC_ON_ROOT), "register");
        registered = true;
        connect();
        for (const auto& dir : directories) {
            auto name = dir.filename();
            CF_PLACEHOLDER_CREATE_INFO item{};
            item.RelativeFileName = name.c_str();
            item.FsMetadata.BasicInfo.FileAttributes = FILE_ATTRIBUTE_DIRECTORY;
            item.FileIdentity = dir.c_str();
            item.FileIdentityLength = DWORD(dir.native().size() * sizeof(wchar_t));
            item.Flags = CF_PLACEHOLDER_CREATE_FLAG_DISABLE_ON_DEMAND_POPULATION | CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC;
            check(CfCreatePlaceholders((root / dir.parent_path()).c_str(), &item, 1,
                CF_CREATE_FLAG_STOP_ON_ERROR, nullptr), "create directory");
            check(item.Result, "directory entry");
        }
        for (DWORD id = 0; id < snapshot.size(); ++id) {
            const auto& f = *snapshot[id];
            auto name = f.relative.filename();
            CF_PLACEHOLDER_CREATE_INFO item{};
            item.RelativeFileName = name.c_str();
            item.FsMetadata = f.metadata;
            item.FileIdentity = &id;
            item.FileIdentityLength = sizeof(id);
            item.Flags = CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC;
            DWORD processed = 0;
            check(CfCreatePlaceholders((root / f.relative.parent_path()).c_str(), &item, 1,
                CF_CREATE_FLAG_STOP_ON_ERROR, &processed), "create placeholder");
            check(item.Result, "create entry");
            if (processed != 1) throw std::runtime_error("incomplete namespace");
        }
    }
    void disconnect() {
        if (connected) check(CfDisconnectSyncRoot(key), "disconnect");
        connected = false;
    }
    void stop() {
        disconnect();
        if (registered) check(CfUnregisterSyncRoot(root.c_str()), "unregister");
        registered = false;
    }
    ~View() {
        if (connected) CfDisconnectSyncRoot(key);
        if (registered && FAILED(CfUnregisterSyncRoot(root.c_str()))) std::cerr << "unregister failed" << std::endl;
    }
    // Inspect only existing files. New and atomically replaced files are
    // ordinary NTFS files. Never evict a dirty file, even at a test barrier.
    void inspect(bool trim) {
        long long onDisk = 0, ordinary = 0, modified = 0;
        int files = 0, clean = 0, trimmed = 0, resident = 0;
        for (const auto& entry : fs::recursive_directory_iterator(root)) {
            if (entry.is_directory()) continue;
            ++files;
            HANDLE h = CreateFileW(entry.path().c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
            if (h == INVALID_HANDLE_VALUE) check(HRESULT_FROM_WIN32(GetLastError()), "inspect");
            alignas(CF_PLACEHOLDER_STANDARD_INFO) BYTE data[sizeof(CF_PLACEHOLDER_STANDARD_INFO) + 4096]{};
            auto& state = *reinterpret_cast<CF_PLACEHOLDER_STANDARD_INFO*>(data);
            auto hr = CfGetPlaceholderInfo(h, CF_PLACEHOLDER_INFO_STANDARD, data, sizeof(data), nullptr);
            CloseHandle(h);
            if (hr == HRESULT_FROM_WIN32(ERROR_NOT_A_CLOUD_FILE)) { ordinary += entry.file_size(); continue; }
            check(hr, "placeholder status");
            onDisk += state.OnDiskDataSize.QuadPart;
            if (state.OnDiskDataSize.QuadPart) ++resident;
            modified += state.ModifiedDataSize.QuadPart;
            if (state.InSyncState != CF_IN_SYNC_STATE_IN_SYNC || state.ModifiedDataSize.QuadPart) continue;
            ++clean;
            if (trim && state.OnDiskDataSize.QuadPart) {
                check(CfOpenFileWithOplock(entry.path().c_str(), CF_OPEN_FILE_FLAG_EXCLUSIVE | CF_OPEN_FILE_FLAG_WRITE_ACCESS, &h), "exclusive cache handle");
                LARGE_INTEGER all{}; all.QuadPart = -1;
                hr = CfDehydratePlaceholder(h, {}, all, CF_DEHYDRATE_FLAG_NONE, nullptr);
                CfCloseHandle(h);
                check(hr, "evict clean data");
                ++trimmed;
            }
        }
        std::cout << "{\"files\":" << files << ",\"clean\":" << clean << ",\"onDisk\":" << onDisk << ",\"resident\":" << resident
                  << ",\"ordinary\":" << ordinary << ",\"modified\":" << modified << ",\"trimmed\":" << trimmed
                  << ",\"requests\":" << counters.requests.load() << ",\"served\":" << counters.bytes.load()
                  << ",\"cancelled\":" << counters.cancelled.load() << ",\"errors\":" << counters.errors.load() << "}";
    }
};
int main() {
    try {
        if (!fs::is_regular_file(L"fixture-only") || !fs::is_directory(L"project")) return 2;
        for (const auto& entry : fs::recursive_directory_iterator(L"project")) {
            const auto attrs = GetFileAttributesW(entry.path().c_str());
            if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) throw std::runtime_error("unsupported source reparse point");
            if (entry.is_directory()) directories.push_back(entry.path().lexically_relative(L"project"));
            else snapshot.push_back(std::make_unique<File>(entry.path()));
        }
        View a(L"Alpha"), b(L"Beta");
        a.start(); b.start();
        std::cout << "{\"ready\":true}" << std::endl;
        std::string command;
        while (std::getline(std::cin, command) && command != "stop") {
            if (command == "disconnect") a.disconnect();
            else if (command == "connect") a.connect();
            else if (command != "inspect" && command != "trim") throw std::runtime_error("unknown command");
            std::cout << "["; a.inspect(command == "trim"); std::cout << ","; b.inspect(command == "trim"); std::cout << "]" << std::endl;
        }
        a.stop(); b.stop();
        std::cout << "{\"unregistered\":true}" << std::endl;
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << std::endl;
        return 1;
    }
}
