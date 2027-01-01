// Built only by the versioned VFS acceptance driver, outside the source tree.
#include "../native/workspace/core-storage.hpp"
#include "../native/workspace/core-temporary.hpp"

#include <cerrno>
#include <chrono>
#include <future>
#include <iostream>
#include <thread>
#include <vector>

#ifndef _WIN32
#include <sys/mman.h>
#include <sys/wait.h>
#endif

using namespace workspace;
namespace fs = std::filesystem;
using namespace std::chrono_literals;
using detail::TemporaryTestAction;
using detail::TemporaryTestPhase;

namespace {
constexpr size_t chunk = 1024 * 1024;
constexpr const char* stable = "stable.bin";

void check(bool ok, const char* message) {
    if (!ok) throw std::runtime_error(message);
}

template<class F> void reject(Code expected, F&& run) {
    try { run(); }
    catch (const Error& error) {
        if (error.code == expected) return;
        throw;
    }
    throw std::runtime_error("fault was reported as success");
}

struct Fixture {
    fs::path root;
    std::unique_ptr<Engine> engine;
    std::shared_ptr<View> view;
    std::string original = std::string(chunk, '\x31');
    std::string newer = std::string(chunk, '\x6d');
    std::string attempted = std::string(chunk, '\x59');
    Checkpoint confirmed;

    explicit Fixture(fs::path folder) : root(std::move(folder)) {
        const auto objects = root / "objects";
        check(fs::create_directories(objects), "fixture must own a new object store");
        detail::ContentCatalog catalog(root, true);
        constexpr std::string_view rules = "*.tmp\n";
        auto rule = detail::Objects(objects).persist(rules.size(), [&](uint64_t offset, unsigned char* out, size_t count) {
            std::memcpy(out, rules.data() + offset, count);
        });
        engine = std::make_unique<Engine>(objects, root / "checkpoints", detail::hashOf("vfs-fault-acceptance"),
            std::vector<Entry>{{".gitignore", std::move(rule), rules.size(), fileMode}});
        view = engine->openView("faults", 1);
        {
            const auto budget = engine->stats().privateResidentBudgetBytes;
            check(budget > 0 && budget <= 64 * chunk, "unsupported private-resident test budget");
            const auto blockBytes = ((budget + blockSize - 1) / blockSize) * blockSize;
            auto pressure = view->create("pressure.tmp", fileMode);
            std::string scratch(chunk, '\0');
            for (size_t offset = 0; offset < blockBytes; offset += chunk) {
                std::fill(scratch.begin(), scratch.end(), static_cast<char>(1 + offset / chunk));
                write(*view, pressure, offset, std::string_view(scratch).substr(0, std::min(chunk, blockBytes - offset)));
            }
            auto writer = view->create(stable, fileMode);
            write(*view, writer, 0, original);
        }
        check(engine->stats().temporaryUsedBytes >= original.size(), "stable file did not spill during the pressure setup");
        confirmed = view->checkpoint();
        check(confirmed.changes.size() == 1 && confirmed.changes.front().object == detail::hashOf(original),
            "original object was not confirmed before testing");
    }

    static void write(View& target, Handle& writer, uint64_t offset, std::string_view value,
                      const std::atomic_bool* cancelled = nullptr) {
        check(target.write(writer, offset, value.data(), value.size(), false, false, cancelled) == value.size(),
            "write returned a short accepted prefix");
    }

    static std::string read(View& target, const char* path, size_t size = chunk) {
        auto reader = target.open(path);
        std::string bytes(size, '\0');
        bytes.resize(target.read(reader, 0, bytes.data(), bytes.size()));
        return bytes;
    }

    void spill(const char* path) {
        auto writer = view->create(path, fileMode);
        write(*view, writer, 0, attempted);
        check(engine->stats().temporaryUsedBytes >= attempted.size(), "ignored probe did not retain an actual temporary extent");
    }

    void preserved(std::string_view expected) {
        check(read(*view, stable) == expected, "live bytes no longer match the confirmed or winning content");
        const auto snapshot = engine->openSnapshot(confirmed.id, confirmed.changes);
        check(read(*snapshot, stable) == original, "previously confirmed content was damaged");
    }

    void sameReceipt() {
        const auto now = view->checkpoint();
        check(now.id == confirmed.id && now.seq == confirmed.seq, "failed I/O changed the confirmed version");
    }

    void retry() {
        {
            auto writer = view->open(stable, true);
            write(*view, writer, 0, newer);
        }
        preserved(newer);
        const auto next = view->checkpoint();
        check(next.seq > confirmed.seq && next.changes.size() == 1 && next.changes.front().object == detail::hashOf(newer),
            "retry did not confirm the complete new content");
    }
};

struct Hook {
    TemporaryTestPhase phase;
    size_t limit = SIZE_MAX;
    int error = 0;
    std::atomic_size_t hits{0};
    std::atomic_size_t requested{0};
    std::promise<void>* arrived = nullptr;
    std::shared_future<void> resume;
};

thread_local Hook* current = nullptr;
TemporaryTestAction inject(TemporaryTestPhase phase, uint64_t, size_t length) {
    if (!current || current->phase != phase || current->hits.fetch_add(1) != 0) return {};
    current->requested = length;
    if (current->arrived) {
        current->arrived->set_value();
        if (current->resume.wait_for(8s) != std::future_status::ready) throw std::runtime_error("spill barrier was not released");
    }
    return {current->limit, current->error};
}

struct TargetHook {
    explicit TargetHook(Hook& trace) { current = &trace; }
    ~TargetHook() { current = nullptr; }
};

void allocationsReturned(Engine& engine, const CacheStats& before) {
    const auto after = engine.stats();
    check(after.bufferBytes == before.bufferBytes && after.privateBufferBytes == before.privateBufferBytes,
        "failed I/O leaked an in-flight buffer or write reservation");
    check(after.temporaryUsedBytes == before.temporaryUsedBytes, "failed I/O leaked a live pool reservation");
}

void faults(const fs::path& base) {
    detail::temporaryTestHook = inject;
    {
        Fixture f(base / "short-write");
        auto before = f.engine->stats();
        Hook hook{TemporaryTestPhase::beforeWrite, 17};
        {
            auto writer = f.view->open(stable, true);
            TargetHook active(hook);
            reject(Code::temporaryWrite, [&] { Fixture::write(*f.view, writer, 0, f.attempted); });
        }
        check(hook.hits && hook.requested > hook.limit && f.engine->stats().temporaryWriteBytes == before.temporaryWriteBytes + 17,
            "short-write injection did not issue exactly the intended native transfer");
        allocationsReturned(*f.engine, before);
        f.preserved(f.original);
        f.sameReceipt();
        f.retry();
        std::cout << "PASS short-write nativeBytes=17 requested=" << hook.requested << " prior=" << f.confirmed.id << '\n';
    }
    for (const bool shortRead : {true, false}) {
        Fixture f(base / (shortRead ? "short-read" : "read-error"));
        const auto transient = "read-probe.tmp";
        f.spill(transient);
        f.confirmed = f.view->checkpoint();
        const auto before = f.engine->stats();
        check(before.temporaryUsedBytes > 0, "ignored range did not stay on temporary backing after checkpoint");
        Hook hook{TemporaryTestPhase::beforeRead, shortRead ? 13 : SIZE_MAX, shortRead ? 0 : EIO};
        {
            TargetHook active(hook);
            reject(Code::io, [&] { Fixture::read(*f.view, transient); });
        }
        check(hook.hits && hook.requested > 13 &&
            f.engine->stats().temporaryReadBytes == before.temporaryReadBytes + (shortRead ? 13 : 0),
            "read injection did not issue exactly the intended native transfer");
        allocationsReturned(*f.engine, before);
        check(Fixture::read(*f.view, transient) == f.attempted, "temporary original did not survive the read fault");
        f.preserved(f.original);
        f.sameReceipt();
        f.retry();
        std::cout << "PASS " << (shortRead ? "short-read nativeBytes=13" : "read-error errno=EIO")
                  << " requested=" << hook.requested << " prior=" << f.confirmed.id << '\n';
    }
    for (const auto* mode : {"cancel", "same-file", "replacement"}) {
        const std::string_view kind(mode);
        Fixture f(base / mode);
        auto before = f.engine->stats();
        std::atomic_bool cancelled = false;
        std::promise<void> arrived, release;
        auto arrival = arrived.get_future();
        Hook hook{TemporaryTestPhase::afterWrite, SIZE_MAX, 0, 0, 0, &arrived, release.get_future().share()};
        const auto previous = f.view->stat(stable);
        auto stale = std::async(std::launch::async, [&] {
            auto writer = f.view->open(stable, true);
            TargetHook active(hook);
            reject(kind == "cancel" ? Code::cancelled : Code::stale,
                [&] { Fixture::write(*f.view, writer, 0, f.attempted, &cancelled); });
        });
        try {
            check(arrival.wait_for(8s) == std::future_status::ready, "staged real pool write did not reach the publication barrier");
            if (kind == "cancel") cancelled = true;
            else if (kind == "same-file") {
                auto competing = f.view->open(stable, true);
                Fixture::write(*f.view, competing, 0, f.newer);
            } else {
                auto replacement = f.view->create("replacement.bin", fileMode);
                Fixture::write(*f.view, replacement, 0, f.newer);
                f.view->rename(replacement, "replacement.bin", stable, true);
                check(f.view->stat(stable).fileId != previous.fileId, "replacement did not displace the stale file identity");
            }
            // The winner owns its extents. The loser is still blocked before
            // publication of its first native allocation at this sample.
            before.temporaryUsedBytes = f.engine->stats().temporaryUsedBytes;
        } catch (...) {
            release.set_value();
            throw;
        }
        release.set_value();
        stale.get();
        check(hook.hits && hook.requested > 0, "fault was not ordered after real pool writes");
        allocationsReturned(*f.engine, before);
        f.preserved(kind == "cancel" ? f.original : f.newer);
        if (kind == "cancel") {
            f.sameReceipt();
            f.retry();
        } else {
            const auto result = f.view->checkpoint();
            check(result.seq > f.confirmed.seq && result.changes.size() == 1 &&
                result.changes.front().object == detail::hashOf(f.newer), "racing write did not preserve the winning receipt");
        }
        std::cout << "PASS " << mode << " staged=" << hook.requested << " prior=" << f.confirmed.id << '\n';
    }
    detail::temporaryTestHook = nullptr;
}

void capacity(const fs::path& base, const fs::path& volume) {
    detail::temporaryTestRoot() = volume;
    Fixture f(base / "capacity");
    const auto before = f.engine->stats();
    std::string oversized(12 * chunk, '\x58');
    std::string nativeError;
    {
        auto writer = f.view->open(stable, true);
        try { Fixture::write(*f.view, writer, 0, oversized); }
        catch (const Error& error) {
            if (error.code != Code::noSpace) throw;
            nativeError = error.what();
        }
    }
#ifdef _WIN32
    check(nativeError.find("Win32 " + std::to_string(ERROR_DISK_FULL)) != std::string::npos ||
          nativeError.find("Win32 " + std::to_string(ERROR_HANDLE_DISK_FULL)) != std::string::npos,
          "did not get an actual Win32 disk-full status from the underlying volume");
#else
    check(nativeError.find("errno " + std::to_string(ENOSPC)) != std::string::npos,
        "did not get actual ENOSPC from the underlying volume");
#endif
    const auto failed = f.engine->stats();
    check(failed.temporaryWriteBytes > before.temporaryWriteBytes, "capacity failure never wrote to the real volume");
    allocationsReturned(*f.engine, before);
    f.preserved(f.original);
    f.sameReceipt();
    // The failed allocation must leave space for a complete retry.
    f.retry();
    const auto retried = f.engine->stats();
    check(retried.temporaryWriteBytes > failed.temporaryWriteBytes, "retry did not write to the restored backing volume");
    std::cout << "PASS native-capacity error=ENOSPC prior=" << f.confirmed.id
              << " initialReservation=" << before.privateBufferBytes << " failedReservation=" << failed.privateBufferBytes
              << " retriedWriteBytes=" << retried.temporaryWriteBytes - failed.temporaryWriteBytes
              << " kernel=" << nativeError << '\n';
}

std::atomic_uintptr_t poolHandle{0};

void checkInheritance(const fs::path& self, const fs::path& base) {
    detail::temporaryTestOpened = [](uintptr_t handle) { poolHandle = handle; };
    auto fixture = std::make_unique<Fixture>(base / "inheritance");
    detail::temporaryTestOpened = nullptr;
    fixture->spill("inheritance.tmp");
    const auto value = poolHandle.load();
    check(value > 0, "no native backing handle observed");
    check(fixture->engine->stats().temporaryUsedBytes > 0, "inheritance observed without live backing bytes");
#ifdef _WIN32
    const auto pool = reinterpret_cast<HANDLE>(value);
    DWORD flags = 0;
    check(GetHandleInformation(pool, &flags) != 0 && !(flags & HANDLE_FLAG_INHERIT), "pool handle is inheritable");
    SECURITY_ATTRIBUTES security{sizeof(security), nullptr, TRUE};
    HANDLE marker = CreateEventW(&security, FALSE, FALSE, nullptr);
    check(marker != nullptr, "could not create inheritable control handle");
    std::wstring command = L"\"" + self.wstring() + L"\" inherited " + std::to_wstring(value) +
        L" " + std::to_wstring(reinterpret_cast<uintptr_t>(marker));
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION child{};
    const auto started = CreateProcessW(self.c_str(), command.data(), nullptr, nullptr, TRUE, 0, nullptr, nullptr, &startup, &child);
    CloseHandle(marker);
    check(started != 0, "could not start Windows handle-inheritance child");
    CloseHandle(child.hThread);
    const auto observed = WaitForSingleObject(child.hProcess, 8000);
    DWORD exit = 1;
    if (observed == WAIT_TIMEOUT) {
        TerminateProcess(child.hProcess, exit);
        WaitForSingleObject(child.hProcess, INFINITE);
    }
    const auto readExit = GetExitCodeProcess(child.hProcess, &exit);
    CloseHandle(child.hProcess);
    check(observed == WAIT_OBJECT_0 && readExit && exit == 0, "child inherited the pool or failed the inheritance control");
    FILE_STANDARD_INFO allocation{};
    check(GetFileInformationByHandleEx(pool, FileStandardInfo, &allocation, sizeof(allocation)) != 0 &&
        allocation.AllocationSize.QuadPart > 0, "Windows did not observe physical allocation on the actual backing handle");
    std::vector<wchar_t> path(32768);
    const auto length = GetFinalPathNameByHandleW(pool, path.data(), static_cast<DWORD>(path.size()), FILE_NAME_OPENED);
    check(length && length < path.size(), "could not identify the protected backing path");
    HANDLE outside = CreateFileW(path.data(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr, OPEN_EXISTING, 0, nullptr);
    const auto denied = GetLastError();
    if (outside != INVALID_HANDLE_VALUE) CloseHandle(outside);
    check(outside == INVALID_HANDLE_VALUE && (denied == ERROR_SHARING_VIOLATION || denied == ERROR_ACCESS_DENIED),
        "the protected pool could be reopened externally");
    fixture.reset();
    check(GetFileAttributesW(path.data()) == INVALID_FILE_ATTRIBUTES && GetLastError() == ERROR_FILE_NOT_FOUND,
        "the exact backing file survived last close");
    std::cout << "PASS pool-inheritance method=GetHandleInformation+CreateProcessW child=" << child.dwProcessId
              << " allocated=" << allocation.AllocationSize.QuadPart << " logical=" << allocation.EndOfFile.QuadPart
              << " outsideOpenError=" << denied << " finalBackingAbsent=1\n";
#else
    const auto pool = static_cast<int>(value);
    const auto flags = fcntl(pool, F_GETFD);
    check(flags >= 0 && (flags & FD_CLOEXEC), "pool file descriptor does not close on exec");
    const auto marker = open("/dev/null", O_RDONLY);
    check(marker >= 0, "could not open inheritable control descriptor");
    const auto raw = std::to_string(value), control = std::to_string(marker), exe = self.string();
    const auto child = fork();
    if (child == 0) {
        execl(exe.c_str(), exe.c_str(), "inherited", raw.c_str(), control.c_str(), nullptr);
        _exit(127);
    }
    close(marker);
    int status = 0;
    check(child > 0 && waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 0,
        "exec child inherited the pool or failed the inheritance control");
    struct stat backing{};
    check(fstat(pool, &backing) == 0 && backing.st_nlink == 0 && backing.st_blocks > 0,
        "POSIX did not observe an unlinked physically allocated temporary file");
    std::cout << "PASS pool-inheritance method=FD_CLOEXEC+exec child=" << child << " allocated="
              << backing.st_blocks * 512 << " logical=" << backing.st_size << '\n';
#endif
}

void assertChildInheritance(uintptr_t pool, uintptr_t marker) {
#ifdef _WIN32
    DWORD flags = 0;
    check(GetHandleInformation(reinterpret_cast<HANDLE>(marker), &flags) != 0, "inheritable control did not reach child");
    check(GetHandleInformation(reinterpret_cast<HANDLE>(pool), &flags) == 0 && GetLastError() == ERROR_INVALID_HANDLE,
        "temporary pool handle reached the child");
#else
    check(fcntl(static_cast<int>(marker), F_GETFD) >= 0, "inheritable control descriptor did not survive exec");
    check(fcntl(static_cast<int>(pool), F_GETFD) < 0 && errno == EBADF, "temporary pool descriptor survived exec");
#endif
}

#ifdef _WIN32
struct CloseNative {
    void operator()(HANDLE handle) const noexcept {
        if (handle && handle != INVALID_HANDLE_VALUE) CloseHandle(handle);
    }
};
using NativeGuard = std::unique_ptr<void, CloseNative>;

void windowsPool(DWORD pid, uint64_t birth, bool includeGit) {
    const NativeGuard owner(OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_DUP_HANDLE, FALSE, pid));
    check(owner != nullptr, "unable to query the owned provider process");
    FILETIME create{}, exit{}, kernel{}, user{};
    check(GetProcessTimes(owner.get(), &create, &exit, &kernel, &user) &&
        (uint64_t(create.dwHighDateTime) << 32 | create.dwLowDateTime) == birth,
        "provider process birth identity changed");
    std::vector<wchar_t> path(32768);
    auto imageLength = static_cast<DWORD>(path.size());
    check(QueryFullProcessImageNameW(owner.get(), 0, path.data(), &imageLength), "could not identify the owned provider executable");
    std::cout << "IMAGE\t" << fs::path(std::wstring_view(path.data(), imageLength)).u8string() << '\n';

    // ProcessHandleInformation is scoped to this process handle, unlike a
    // system handle scan. Duplicates exist only while their metadata is read.
    struct HandleEntry {
        HANDLE handle;
        ULONG_PTR count, pointerCount;
        ULONG access, type, attributes, reserved;
    };
    struct HandleSnapshot { ULONG_PTR count, reserved; HandleEntry handles[1]; };
    constexpr auto processHandleInformation = 51;
    constexpr auto lengthMismatch = static_cast<LONG>(0xc0000004);
    using Query = LONG(WINAPI*)(HANDLE, ULONG, PVOID, ULONG, PULONG);
    const auto fn = reinterpret_cast<Query>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtQueryInformationProcess"));
    check(fn != nullptr, "Windows process handle query is unavailable");
    std::vector<unsigned char> buffer(16 * 1024);
    ULONG needed = 0;
    for (;;) {
        const auto result = fn(owner.get(), processHandleInformation, buffer.data(), static_cast<ULONG>(buffer.size()), &needed);
        if (result != lengthMismatch) {
            check(result >= 0, "Windows provider handle snapshot failed");
            break;
        }
        const auto size = std::max<size_t>(needed, buffer.size() * 2);
        check(size <= 4 * 1024 * 1024, "Windows provider handle snapshot exceeded the probe budget");
        buffer.resize(size);
    }
    const auto& snapshot = *reinterpret_cast<const HandleSnapshot*>(buffer.data());
    check(snapshot.count <= (buffer.size() - offsetof(HandleSnapshot, handles)) / sizeof(HandleEntry),
        "invalid Windows provider handle snapshot");

    const auto gitPrefix = includeGit ? L".omp-git-" + std::to_wstring(pid) + L"-" : std::wstring{};
    for (ULONG_PTR i = 0; i < snapshot.count; ++i) {
        const auto& handle = snapshot.handles[i];
        if (!(handle.access & FILE_WRITE_DATA)) continue;
        HANDLE duplicate = nullptr;
        if (!DuplicateHandle(owner.get(), handle.handle, GetCurrentProcess(), &duplicate, 0, FALSE, DUPLICATE_SAME_ACCESS)) continue;
        const NativeGuard probe(duplicate);
        if (GetFileType(probe.get()) != FILE_TYPE_DISK) continue;
        FILE_STANDARD_INFO allocation{};
        if (!GetFileInformationByHandleEx(probe.get(), FileStandardInfo, &allocation, sizeof(allocation)) || allocation.Directory) continue;
        auto length = GetFinalPathNameByHandleW(probe.get(), path.data(), static_cast<DWORD>(path.size()), FILE_NAME_OPENED);
        const bool ntName = !length;
        if (ntName) length = GetFinalPathNameByHandleW(probe.get(), path.data(), static_cast<DWORD>(path.size()),
            FILE_NAME_OPENED | VOLUME_NAME_NT);
        if (!length || length >= path.size()) continue;
        const fs::path opened(std::wstring_view(path.data(), length));
        const auto leaf = opened.filename().native();
        const bool pool = leaf.rfind(L".omp-vfs-pool-", 0) == 0;
        const bool git = includeGit && leaf.rfind(gitPrefix, 0) == 0;
        if (!pool && !git) continue;
        check((handle.attributes & 2) == 0, "actual WinFsp provider scratch handle is inheritable");
        BY_HANDLE_FILE_INFORMATION identity{};
        check(GetFileInformationByHandle(probe.get(), &identity), "could not identify the owned scratch file");
        std::cout << (pool ? "POOL\t" : "GIT\t") << identity.dwVolumeSerialNumber << '\t'
                  << (uint64_t(identity.nFileIndexHigh) << 32 | identity.nFileIndexLow) << '\t'
                  << allocation.AllocationSize.QuadPart << '\t' << allocation.EndOfFile.QuadPart << '\t'
                  << (ntName ? "\\\\?\\GLOBALROOT" : "") << opened.u8string() << '\n';
    }
}

void windowsCapacityWrite(const fs::path& path, bool retry, size_t limit) {
    check(limit >= chunk && limit <= 128 * chunk && limit % blockSize == 0, "invalid capacity write budget");
    NativeGuard file(CreateFileW(path.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
        CREATE_NEW, FILE_FLAG_NO_BUFFERING | FILE_FLAG_WRITE_THROUGH, nullptr));
    check(file.get() != INVALID_HANDLE_VALUE, "could not open unbuffered WinFsp capacity writer");
    const auto release = [](void* bytes) { if (bytes) VirtualFree(bytes, 0, MEM_RELEASE); };
    const std::unique_ptr<void, decltype(release)> block(VirtualAlloc(nullptr, chunk, MEM_COMMIT | MEM_RESERVE,
        PAGE_READWRITE), release);
    check(block != nullptr, "cannot allocate an aligned Windows write buffer");
    std::memset(block.get(), retry ? 0x2a : 0x7c, chunk);
    size_t accepted = 0;
    DWORD failure = 0;
    while (accepted < limit) {
        DWORD written = 0;
        if (!WriteFile(file.get(), block.get(), static_cast<DWORD>(std::min(chunk, limit - accepted)), &written, nullptr)) {
            failure = GetLastError();
            check(written <= chunk, "failed WinFsp WriteFile reported an invalid prefix");
            accepted += written;
            break;
        }
        check(written > 0 && written <= chunk && written % blockSize == 0, "invalid WinFsp accepted prefix");
        accepted += written;
    }
    if (retry) check(!failure && accepted == limit, "WinFsp retry did not write the entire input");
    else check(failure == ERROR_DISK_FULL || failure == ERROR_HANDLE_DISK_FULL,
        "WinFsp callback did not propagate a real disk-full error");
    LARGE_INTEGER size{};
    check(GetFileSizeEx(file.get(), &size) && static_cast<uint64_t>(size.QuadPart) == accepted,
        "mounted size disagrees with synchronous WriteFile results");
    file.reset();
    std::cout << "MOUNT-WRITE error=" << failure << " accepted=" << accepted << '\n';
}
#endif

// The child reports readiness after native open, or after native close with
// a mapping still live. It writes only after the parent probes the fences.
void heldFile(const fs::path& path, bool mapped) {
    constexpr char late[] = "fault-late-write";
    constexpr size_t start = blockSize - 4;
#ifdef _WIN32
    HANDLE file = CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, 0, nullptr);
    check(file != INVALID_HANDLE_VALUE, "could not open live Windows writer");
    void* memory = nullptr;
    HANDLE section = nullptr;
    if (mapped) {
        section = CreateFileMappingW(file, nullptr, PAGE_READWRITE, 0, 0, nullptr);
        check(section != nullptr, "CreateFileMappingW failed");
        memory = MapViewOfFile(section, FILE_MAP_WRITE, 0, 0, blockSize * 2);
        check(memory != nullptr && CloseHandle(file), "MapViewOfFile/CloseHandle failed");
        file = INVALID_HANDLE_VALUE;
    }
    std::cout << "READY pid=" << GetCurrentProcessId() << " fileHandleOpen=" << !mapped << " mapped=" << mapped << std::endl;
    check(std::cin.get() == 'w', "writer did not receive release command");
    if (mapped) {
        std::memcpy(static_cast<char*>(memory) + start, late, sizeof(late) - 1);
        check(FlushViewOfFile(memory, blockSize * 2) && UnmapViewOfFile(memory) && CloseHandle(section),
            "flush/release of Windows mapping failed");
    } else {
        LARGE_INTEGER position{};
        position.QuadPart = start;
        DWORD bytes = 0;
        check(SetFilePointerEx(file, position, nullptr, FILE_BEGIN) &&
            WriteFile(file, late, sizeof(late) - 1, &bytes, nullptr) &&
            bytes == sizeof(late) - 1 && FlushFileBuffers(file) && CloseHandle(file), "Windows late write failed");
    }
#else
    int file = open(path.c_str(), O_RDWR | O_CLOEXEC);
    check(file >= 0, "could not open live POSIX writer");
    void* memory = nullptr;
    if (mapped) {
        memory = mmap(nullptr, blockSize * 2, PROT_READ | PROT_WRITE, MAP_SHARED, file, 0);
        check(memory != MAP_FAILED && close(file) == 0, "mmap/close failed");
        file = -1;
    }
    std::cout << "READY pid=" << getpid() << " fileHandleOpen=" << !mapped << " mapped=" << mapped << std::endl;
    check(std::cin.get() == 'w', "writer did not receive release command");
    if (mapped) {
        std::memcpy(static_cast<char*>(memory) + start, late, sizeof(late) - 1);
        check(msync(memory, blockSize * 2, MS_SYNC) == 0 && munmap(memory, blockSize * 2) == 0,
            "msync/munmap failed");
    } else {
        check(pwrite(file, late, sizeof(late) - 1, start) == sizeof(late) - 1 && fsync(file) == 0 && close(file) == 0,
            "POSIX late write failed");
    }
#endif
    std::cout << "PASS released-native-writer offset=" << start << " bytes=" << sizeof(late) - 1 << '\n';
}
}

#ifdef _WIN32
int wmain(int argc, wchar_t** argv) try {
#else
int main(int argc, char** argv) try {
#endif
    check(argc >= 3, "expected mode and an unused fixture directory");
    const fs::path base(argv[2]);
    const auto mode = fs::path(argv[1]).string();
    if ((mode == "faults" || mode == "inheritance") && argc == 3) {
        const auto pool = base / "pool";
        check(fs::create_directories(pool), "fixture must own a new temporary pool directory");
        // Independent of a relocated profile, and outside each fixture's
        // object/control roots. Mounted production tests still use OS discovery.
        detail::temporaryTestRoot() = fs::canonical(pool);
        if (mode == "faults") faults(base);
        else checkInheritance(fs::absolute(fs::path(argv[0])), base);
        check(fs::is_empty(pool), "standalone diagnostics left a backing file after closing");
    } else if (mode == "capacity" && argc == 4) capacity(base, fs::path(argv[3]));
    else if (mode == "inherited" && argc == 4) assertChildInheritance(std::stoull(argv[2]), std::stoull(argv[3]));
    else if (mode == "handle" && argc == 3) heldFile(base, false);
    else if (mode == "mapping" && argc == 3) heldFile(base, true);
#ifdef _WIN32
    else if ((mode == "windows-pool" || mode == "windows-scratch") && argc == 4)
        windowsPool(std::stoul(argv[2]), std::stoull(argv[3]), mode == "windows-scratch");
    else if (mode == "windows-capacity" && argc == 5) windowsCapacityWrite(base, std::wstring_view(argv[3]) == L"retry",
        std::stoull(argv[4]));
#endif
    else throw std::runtime_error("invalid fault fixture mode or arguments");
    return 0;
} catch (const Error& error) {
    std::cerr << "workspace error code=" << static_cast<int>(error.code) << ": " << error.what() << '\n';
    return 1;
} catch (const std::exception& error) {
    std::cerr << error.what() << '\n';
    return 1;
}
