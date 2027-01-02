#pragma once

#include <chrono>
#include <climits>
#ifdef _WIN32
#include <cwchar>
#include "windows-user.hpp"
#else
#include <csignal>
#include <poll.h>
#include <spawn.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <thread>
#endif

namespace workspace::detail {

struct GitLaunch {
    std::filesystem::path executable;
    std::string directory, identity, format, rootIdentity;

    static GitLaunch fromProvider() {
#ifdef _WIN32
        const auto value = [](const wchar_t* name) {
            const auto size = GetEnvironmentVariableW(name, nullptr, 0);
            if (!size) return std::wstring{};
            std::wstring result(size, L'\0');
            const auto count = GetEnvironmentVariableW(name, result.data(), size);
            if (!count || count >= size) fail(Code::io, "cannot read workspace Git launch settings");
            result.resize(count);
            return result;
        };
        return {std::filesystem::path(value(L"OMP_WORKSPACE_GIT_EXE")),
            std::filesystem::path(value(L"OMP_WORKSPACE_GIT_COMMON_DIR")).u8string(),
            std::filesystem::path(value(L"OMP_WORKSPACE_GIT_COMMON_IDENTITY")).u8string(),
            std::filesystem::path(value(L"OMP_WORKSPACE_GIT_OBJECT_FORMAT")).u8string(),
            std::filesystem::path(value(L"OMP_WORKSPACE_GIT_ROOT_IDENTITY")).u8string()};
#else
        const auto value = [](const char* name) { const char* result = std::getenv(name); return result ? result : ""; };
        return {value("OMP_WORKSPACE_GIT_EXE"), value("OMP_WORKSPACE_GIT_COMMON_DIR"),
            value("OMP_WORKSPACE_GIT_COMMON_IDENTITY"), value("OMP_WORKSPACE_GIT_OBJECT_FORMAT"),
            value("OMP_WORKSPACE_GIT_ROOT_IDENTITY")};
#endif
    }
};

// One private local-only cat-file stream. The caller serializes requests and
// discards the child on any failed exchange rather than trying to resync it.
class GitBatchProcess {
#ifdef _WIN32
    struct Handle {
        HANDLE value = nullptr;
        ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
        void adopt(HANDLE other) { value = other; }
    };
    Handle job_, child_, input_, output_, outputReady_;

    static void appendArgument(std::wstring& line, std::wstring_view arg) {
        line += L" \"";
        size_t slashes = 0;
        for (const auto c : arg) {
            if (c == L'\\') { ++slashes; continue; }
            line.append(c == L'"' ? 2 * slashes + 1 : slashes, L'\\');
            line += c;
            slashes = 0;
        }
        line.append(2 * slashes, L'\\');
        line += L'"';
    }

    void start(const std::filesystem::path& exe, const std::filesystem::path& repo, std::string_view ref) {
        SECURITY_ATTRIBUTES inheritable{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
        Handle childInput, childOutput, childError;
        if (!CreatePipe(&childInput.value, &input_.value, &inheritable, 0) ||
            !SetHandleInformation(input_.value, HANDLE_FLAG_INHERIT, 0)) systemFailure("creating private Git batch input");

        // CreatePipe cannot give the reader an overlapped handle. Open both
        // ends of an unguessable local pipe before starting the child.
        std::array<uint64_t, 2> nonce;
        if (BCryptGenRandom(nullptr, reinterpret_cast<unsigned char*>(nonce.data()), static_cast<ULONG>(sizeof nonce),
                BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0)
            fail(Code::io, "naming private Git batch output");
        const auto name = L"\\\\.\\pipe\\omp-git-" + std::to_wstring(nonce[0]) + L'-' + std::to_wstring(nonce[1]);
        output_.adopt(CreateNamedPipeW(name.c_str(), PIPE_ACCESS_INBOUND | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, 0, 0, 0, nullptr));
        if (output_.value == INVALID_HANDLE_VALUE) systemFailure("creating private Git batch output");
        childOutput.adopt(CreateFileW(name.c_str(), GENERIC_WRITE, 0, &inheritable, OPEN_EXISTING, 0, nullptr));
        if (childOutput.value == INVALID_HANDLE_VALUE) systemFailure("connecting private Git batch output");
        outputReady_.adopt(CreateEventW(nullptr, TRUE, FALSE, nullptr));
        if (!outputReady_.value) systemFailure("creating Git batch output event");

        childError.adopt(CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &inheritable,
            OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
        if (childError.value == INVALID_HANDLE_VALUE) systemFailure("opening Git batch diagnostics sink");
        STARTUPINFOEXW si{};
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = childInput.value;
        si.StartupInfo.hStdOutput = childOutput.value;
        si.StartupInfo.hStdError = childError.value;
        std::wstring line = L"git --no-optional-locks --no-replace-objects";
        appendArgument(line, L"--git-dir=" + repo.native());
        if (ref.empty()) line += L" cat-file --batch";
        else {
            line += L" for-each-ref --count=1";
            appendArgument(line, L"--format=%(objectname) %(refname) %(symref)");
            appendArgument(line, std::wstring(ref.begin(), ref.end()));
        }

        // CreateProcess receives a new sorted Unicode environment, not a
        // filtered copy of the provider or the real worktree's environment.
        const std::wstring settings[] = {L"GIT_ALLOW_PROTOCOL=", L"GIT_COMMON_DIR=" + repo.native(),
            L"GIT_CONFIG_GLOBAL=NUL", L"GIT_CONFIG_NOSYSTEM=1", L"GIT_NO_LAZY_FETCH=1",
            L"GIT_OBJECT_DIRECTORY=" + (repo / "objects").native(), L"GIT_TERMINAL_PROMPT=0", L"LC_ALL=C"};
        std::wstring env;
        for (const auto& entry : settings) { env += entry; env += L'\0'; }
        wchar_t systemRoot[MAX_PATH];
        const auto rootSize = GetEnvironmentVariableW(L"SystemRoot", systemRoot, MAX_PATH);
        if (!rootSize || rootSize >= MAX_PATH) systemFailure("resolving Windows system directory for Git batch");
        env += L"SystemRoot=";
        env.append(systemRoot, rootSize);
        env += L'\0';
        job_.adopt(CreateJobObjectW(nullptr, nullptr));
        if (!job_.value) systemFailure("creating local Git batch job");
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(job_.value, JobObjectExtendedLimitInformation, &limits, sizeof limits))
            systemFailure("configuring local Git batch cleanup");
        PROCESS_INFORMATION process{};
        const DWORD flags = CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED;
        if (windows::userToken) {
            // Secondary Logon transfers the three standard handles, not the
            // caller's inheritable handle table. Git always gets the host token.
            si.StartupInfo.cb = sizeof(STARTUPINFOW);
            windows::ProcessAccess access;
            if (!CreateProcessWithTokenW(windows::userToken, 0, exe.c_str(), line.data(),
                    flags, env.data(), repo.c_str(), &si.StartupInfo, &process))
                systemFailure("starting local Git batch as the workspace user");
        } else {
            HANDLE handles[] = {childInput.value, childOutput.value, childError.value};
            SIZE_T bytes = 0;
            InitializeProcThreadAttributeList(nullptr, 1, 0, &bytes);
            if (!bytes) systemFailure("sizing Git batch handle list");
            const auto storage = std::make_unique<unsigned char[]>(bytes);
            const auto list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.get());
            if (!InitializeProcThreadAttributeList(list, 1, 0, &bytes)) systemFailure("initializing Git batch handle list");
            const std::unique_ptr<std::remove_pointer_t<LPPROC_THREAD_ATTRIBUTE_LIST>, decltype(&DeleteProcThreadAttributeList)>
                release(list, DeleteProcThreadAttributeList);
            if (!UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, sizeof handles, nullptr, nullptr))
                systemFailure("restricting Git batch handle inheritance");
            si.StartupInfo.cb = sizeof(si);
            si.lpAttributeList = list;
            if (!CreateProcessW(exe.c_str(), line.data(), nullptr, nullptr, TRUE, flags | EXTENDED_STARTUPINFO_PRESENT,
                    env.data(), repo.c_str(), &si.StartupInfo, &process)) systemFailure("starting local Git batch");
        }
        child_.adopt(process.hProcess);
        Handle thread;
        thread.adopt(process.hThread);
        if (!AssignProcessToJobObject(job_.value, child_.value) || ResumeThread(thread.value) == DWORD(-1)) {
            const auto error = GetLastError();
            TerminateProcess(child_.value, 1);
            WaitForSingleObject(child_.value, 1000);
            systemFailure("starting supervised local Git batch", error);
        }
    }
#else
    DiskFile channel_;
    pid_t child_ = -1;

    void start(const std::filesystem::path& exe, const std::filesystem::path& repo, std::string_view ref) {
        int fds[2];
#ifdef __linux__
        if (::socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, fds) == -1) systemFailure("creating private Git batch channel");
#else
        if (::socketpair(AF_UNIX, SOCK_STREAM, 0, fds) == -1) systemFailure("creating private Git batch channel");
#endif
        DiskFile parent(fds[0]), child(fds[1]);
        if (::fcntl(parent.get(), F_SETFL, O_NONBLOCK) == -1) systemFailure("configuring nonblocking Git batch channel");
#ifndef __linux__
        if (::fcntl(parent.get(), F_SETFD, FD_CLOEXEC) == -1 || ::fcntl(child.get(), F_SETFD, FD_CLOEXEC) == -1)
            systemFailure("restricting Git batch channel inheritance");
        const int yes = 1;
        if (::setsockopt(parent.get(), SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof yes) == -1)
            systemFailure("configuring private Git batch channel");
#endif
        std::string args[] = {exe.native(), "-C", repo.native(), "--no-optional-locks", "--no-replace-objects",
            "--git-dir=" + repo.native(), ref.empty() ? "cat-file" : "for-each-ref", ref.empty() ? "--batch" : "--count=1",
            "--format=%(objectname) %(refname) %(symref)", std::string(ref)};
        char* argv[] = {args[0].data(), args[1].data(), args[2].data(), args[3].data(), args[4].data(),
            args[5].data(), args[6].data(), args[7].data(), ref.empty() ? nullptr : args[8].data(), args[9].data(), nullptr};
        std::string settings[] = {"GIT_ALLOW_PROTOCOL=", "GIT_COMMON_DIR=" + repo.native(),
            "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "GIT_NO_LAZY_FETCH=1",
            "GIT_OBJECT_DIRECTORY=" + (repo / "objects").native(), "GIT_TERMINAL_PROMPT=0", "LC_ALL=C"};
        char* env[] = {settings[0].data(), settings[1].data(), settings[2].data(), settings[3].data(), settings[4].data(),
            settings[5].data(), settings[6].data(), settings[7].data(), nullptr};
        posix_spawn_file_actions_t files;
        int result = posix_spawn_file_actions_init(&files);
        if (result) systemFailure("initializing local Git batch actions", result);
        if (child.get() <= STDERR_FILENO || parent.get() <= STDERR_FILENO) result = EBADF;
        if (!result) result = posix_spawn_file_actions_adddup2(&files, child.get(), STDIN_FILENO);
        if (!result) result = posix_spawn_file_actions_adddup2(&files, child.get(), STDOUT_FILENO);
        if (!result) result = posix_spawn_file_actions_addopen(&files, STDERR_FILENO, "/dev/null", O_WRONLY, 0);
        if (!result) {
            posix_spawnattr_t attributes;
            result = posix_spawnattr_init(&attributes);
            if (!result) {
                result = posix_spawnattr_setpgroup(&attributes, 0);
                if (!result) result = posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETPGROUP);
                if (!result) result = posix_spawn(&child_, exe.c_str(), &files, &attributes, argv, env);
                posix_spawnattr_destroy(&attributes);
            }
        }
        posix_spawn_file_actions_destroy(&files);
        if (result) systemFailure("starting local Git batch", result);
        channel_ = std::move(parent);
    }
#endif
    using Clock = std::chrono::steady_clock;
    const std::chrono::milliseconds idle_;
    Clock::time_point deadline_;
    const std::atomic_bool* cancelled_ = nullptr;
    std::array<char, 128> prefix_;
    size_t next_ = 0, buffered_ = 0;

    void progress() { deadline_ = Clock::now() + idle_; }

    void checkCancellation() const {
        if (cancelled_ && cancelled_->load(std::memory_order_relaxed))
            fail(Code::io, "local Git batch read was cancelled");
    }

    int waitTime(int maximum) const {
        checkCancellation();
        const auto remaining = deadline_ - Clock::now();
        if (remaining <= Clock::duration::zero()) fail(Code::io, "local Git batch made no progress before its idle deadline");
        return static_cast<int>(std::min<int64_t>(std::chrono::ceil<std::chrono::milliseconds>(remaining).count(), maximum));
    }

#ifndef _WIN32
    void waitChannel(short events) const {
        pollfd socket{channel_.get(), events, 0};
        for (;;) {
            const auto ready = ::poll(&socket, 1, waitTime(cancelled_ ? 20 : INT_MAX));
            if (ready > 0) return; // The I/O reports EOF or a socket error.
            if (ready < 0 && errno != EINTR) systemFailure("waiting for local Git batch");
        }
    }
#endif

    size_t readSome(void* bytes, size_t length) {
        const auto count = std::min(length, ioChunk);
        checkCancellation();
#ifdef _WIN32
        DWORD got = 0;
        OVERLAPPED read{};
        read.hEvent = outputReady_.value;
        const auto started = ReadFile(output_.value, bytes, static_cast<DWORD>(count), nullptr, &read);
        auto error = started ? ERROR_SUCCESS : GetLastError();
        bool childExited = false;
        if (error == ERROR_IO_PENDING) {
            const HANDLE events[] = {outputReady_.value, child_.value};
            DWORD ready;
            try {
                do {
                    ready = WaitForMultipleObjects(2, events, FALSE, static_cast<DWORD>(waitTime(cancelled_ ? 10 : INT_MAX)));
                } while (ready == WAIT_TIMEOUT);
                if (ready != WAIT_OBJECT_0 && ready != WAIT_OBJECT_0 + 1)
                    systemFailure("waiting for local Git batch output");
            } catch (...) {
                // The kernel may still own the OVERLAPPED and caller's buffer.
                CancelIoEx(output_.value, &read);
                GetOverlappedResult(output_.value, &read, &got, TRUE);
                throw;
            }
            // A descendant can outlive the launcher and still hold the
            // writer open. Stop waiting, but accept a completed read.
            childExited = ready == WAIT_OBJECT_0 + 1;
            if (childExited) CancelIoEx(output_.value, &read);
        }
        if (started || error == ERROR_IO_PENDING)
            error = GetOverlappedResult(output_.value, &read, &got, TRUE) ? ERROR_SUCCESS : GetLastError();
        if (error != ERROR_SUCCESS && error != ERROR_BROKEN_PIPE && error != ERROR_HANDLE_EOF &&
            !(childExited && error == ERROR_OPERATION_ABORTED))
            systemFailure("reading local Git batch", error);
#else
        ssize_t got;
        for (;;) {
            got = ::recv(channel_.get(), bytes, count, 0);
            if (got >= 0) break;
            if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) systemFailure("reading local Git batch");
            waitChannel(POLLIN);
        }
#endif
        if (!got) fail(Code::corrupt, "local Git batch exited or ended before its declared extent");
        progress();
        return static_cast<size_t>(got);
    }

public:
    explicit GitBatchProcess(const std::filesystem::path& exe, const std::filesystem::path& repo,
                             std::chrono::milliseconds idle = std::chrono::seconds(10)) : idle_(idle) { start(exe, repo, {}); }
    GitBatchProcess(const std::filesystem::path& exe, const std::filesystem::path& repo, std::string_view ref,
                    const std::atomic_bool* cancelled) : idle_(std::chrono::seconds(10)), cancelled_(cancelled) {
        checkCancellation();
        start(exe, repo, ref);
        progress();
    }
    GitBatchProcess(const GitBatchProcess&) = delete;
    GitBatchProcess& operator=(const GitBatchProcess&) = delete;
    ~GitBatchProcess() {
#ifdef _WIN32
        if (child_.value) {
            CloseHandle(std::exchange(job_.value, nullptr)); // Also stops Git for Windows launcher descendants.
            WaitForSingleObject(child_.value, 1000);
        }
#else
        if (child_ > 0) {
            ::kill(-child_, SIGKILL);
            const auto deadline = Clock::now() + std::chrono::milliseconds(250);
            while (interrupted([&] { return ::waitpid(child_, nullptr, WNOHANG); }) == 0) {
                if (Clock::now() >= deadline) {
                    // Uninterruptible kernel I/O can delay SIGKILL. Reap when
                    // it returns without holding up a mount or its teardown.
                    const auto child = child_;
                    try { std::thread([child] { interrupted([&] { return ::waitpid(child, nullptr, 0); }); }).detach(); }
                    catch (const std::system_error&) { interrupted([&] { return ::waitpid(child, nullptr, 0); }); }
                    break;
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(1));
            }
        }
#endif
    }

    void request(std::string_view oid, const std::atomic_bool* cancelled = nullptr) {
        cancelled_ = cancelled;
        checkCancellation();
        progress();
        if (next_ != buffered_) fail(Code::corrupt, "unexpected trailing data from local Git batch");
        char line[65];
        std::memcpy(line, oid.data(), oid.size());
        line[oid.size()] = '\n';
        const auto length = oid.size() + 1;
        for (size_t at = 0; at < length;) {
#ifdef _WIN32
            // The sole request fits an empty pipe; the previous response is
            // fully consumed before another request is sent.
            DWORD sent = 0;
            if (!WriteFile(input_.value, line + at, static_cast<DWORD>(length - at), &sent, nullptr) || !sent)
                systemFailure("writing local Git batch request");
#else
#ifdef __linux__
            const auto sent = ::send(channel_.get(), line + at, length - at, MSG_NOSIGNAL);
#else
            const auto sent = ::send(channel_.get(), line + at, length - at, 0);
#endif
            if (sent < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) {
                waitChannel(POLLOUT);
                continue;
            }
            if (sent <= 0) systemFailure("writing local Git batch request", sent < 0 ? errno : EIO);
#endif
            at += static_cast<size_t>(sent);
            progress();
        }
    }

    void resumeResponse(const std::atomic_bool* cancelled) {
        cancelled_ = cancelled;
        checkCancellation();
        progress();
    }

    void pauseResponse() noexcept { cancelled_ = nullptr; }

    void finishResponse() {
        checkCancellation();
        cancelled_ = nullptr;
        if (next_ != buffered_) fail(Code::corrupt, "unexpected trailing data from local Git batch");
    }

    void finishRef() {
        if (next_ != buffered_) fail(Code::corrupt, "unexpected trailing data from local Git protection ref");
#ifdef _WIN32
        for (;;) {
            const auto status = WaitForSingleObject(child_.value, static_cast<DWORD>(waitTime(20)));
            if (status == WAIT_OBJECT_0) break;
            if (status != WAIT_TIMEOUT) systemFailure("waiting for local Git protection ref");
        }
        DWORD status;
        if (!GetExitCodeProcess(child_.value, &status)) systemFailure("checking local Git protection ref exit");
        if (status) fail(Code::corrupt, "local Git protection ref command failed");
#else
        int status;
        for (;;) {
            const auto result = interrupted([&] { return ::waitpid(child_, &status, WNOHANG); });
            if (result == child_) break;
            if (result < 0) systemFailure("waiting for local Git protection ref");
            std::this_thread::sleep_for(std::chrono::milliseconds(waitTime(1)));
        }
        child_ = -1;
        if (!WIFEXITED(status) || WEXITSTATUS(status)) fail(Code::corrupt, "local Git protection ref command failed");
#endif
        checkCancellation();
    }

    char character() {
        if (next_ == buffered_) {
            buffered_ = readSome(prefix_.data(), prefix_.size());
            next_ = 0;
        }
        return prefix_[next_++];
    }

    void read(void* bytes, size_t length) {
        auto* at = static_cast<unsigned char*>(bytes);
        if (next_ != buffered_) {
            const auto count = std::min(length, buffered_ - next_);
            std::memcpy(at, prefix_.data() + next_, count);
            at += count;
            length -= count;
            next_ += count;
        }
        while (length) {
            const auto got = readSome(at, length);
            at += got;
            length -= got;
        }
    }
};

} // namespace workspace::detail
