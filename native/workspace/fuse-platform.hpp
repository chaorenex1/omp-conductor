#pragma once

#include "mount.hpp"

#ifdef __APPLE__
#define FUSE_USE_VERSION 26
#include <sys/sysctl.h>
#else
#define FUSE_USE_VERSION 31
#include <linux/fs.h>
#include <linux/magic.h>
#include <sys/vfs.h>
#include <spawn.h>
#include <sys/wait.h>
#endif

#include <fuse_lowlevel.h>
#include <sys/mount.h>
#include <unistd.h>

#include <array>
#include <cerrno>
#include <cstdlib>
#include <cstring>
#include <optional>
#include <system_error>

#ifndef __APPLE__
extern char** environ;
#endif

namespace workspace::mount::posix {

inline std::string systemError(int error) { return std::generic_category().message(error); }

struct Fd {
    int value;
    explicit Fd(int value) : value(value) {}
    ~Fd() { if (value >= 0) ::close(value); }
    Fd(const Fd&) = delete;
    Fd& operator=(const Fd&) = delete;
};

inline std::string secret() {
    std::array<unsigned char, 16> bytes;
    Fd source(::open("/dev/urandom", O_RDONLY | O_CLOEXEC));
    if (source.value < 0) throw Failure("WORKSPACE_RESOURCE", "Cannot open the system random source: " + systemError(errno));
    size_t offset = 0;
    while (offset < bytes.size()) {
        const auto count = ::read(source.value, bytes.data() + offset, bytes.size() - offset);
        if (count < 0 && errno == EINTR) continue;
        if (count <= 0) throw Failure("WORKSPACE_RESOURCE", "Cannot read the system random source.");
        offset += static_cast<size_t>(count);
    }
    constexpr char hex[] = "0123456789abcdef";
    std::string name(bytes.size() * 2, '\0');
    for (size_t i = 0; i < bytes.size(); ++i) {
        name[i * 2] = hex[bytes[i] >> 4];
        name[i * 2 + 1] = hex[bytes[i] & 15];
    }
    return name;
}

#ifdef __APPLE__
constexpr char driverFailure[] = "MACFUSE_UNAVAILABLE";
constexpr char mountHelp[] = "Cannot mount a private macFUSE volume. Install a compatible macFUSE release, approve its system extension if required, and check that your user can mount it. No fallback is used.";
constexpr char detachHelp[] = "Cannot unmount macFUSE; leave the workspace mounted and check the mount owner's permissions and remaining users.";
#else
constexpr char driverFailure[] = "FUSE3_UNAVAILABLE";
constexpr char mountHelp[] = "Cannot mount a private FUSE3 volume. Make /dev/fuse accessible and ensure fusermount3 is installed and permitted in this environment. No fallback is used.";
constexpr char detachHelp[] = "fusermount3 could not unmount the workspace. Check for processes still using the root and verify the mount helper's permissions.";
#endif

inline uint32_t driverVersion() {
    const auto version = fuse_version();
#ifdef __APPLE__
    if (version != 29) throw Failure("MACFUSE_ABI", "The provider requires the macFUSE 2.9 libfuse ABI.");
#else
    if (version < 310 || version >= 400) throw Failure("FUSE3_ABI", "The provider requires libfuse3 3.10 or later.");
    Fd device(::open("/dev/fuse", O_RDWR | O_CLOEXEC));
    if (device.value < 0) {
        const auto error = errno;
        throw Failure(driverFailure, std::string("Cannot open /dev/fuse: ") + systemError(error) + ". " + mountHelp);
    }
#endif
    return static_cast<uint32_t>(version);
}

struct Args {
    fuse_args value = FUSE_ARGS_INIT(0, nullptr);
    explicit Args(const std::string& options) {
        if (fuse_opt_add_arg(&value, "omp-workspace") != 0 || fuse_opt_add_arg(&value, options.c_str()) != 0) {
            fuse_opt_free_args(&value);
            throw std::bad_alloc();
        }
    }
    ~Args() { fuse_opt_free_args(&value); }
};

struct MountPoint {
    std::string path;
    struct stat original{};

    void create() {
        std::error_code error;
        auto parent = std::filesystem::temp_directory_path(error);
        if (!error) parent = std::filesystem::canonical(parent, error);
        if (error || !parent.is_absolute())
            throw Failure("WORKSPACE_ROOT", "Cannot locate an absolute workspace temporary directory: " + error.message());
        path = (parent / "omp-workspace-XXXXXXXX").native();
        if (!mkdtemp(path.data())) {
            const auto cause = errno;
            path.clear();
            throw Failure("WORKSPACE_ROOT", "Cannot create a private FUSE mount directory: " + systemError(cause));
        }
        if (::lstat(path.c_str(), &original) == -1 || !S_ISDIR(original.st_mode) ||
            original.st_uid != geteuid() || (original.st_mode & 0777) != 0700)
            throw Failure("WORKSPACE_ROOT", "The FUSE mount directory is not a private directory owned by this user.");
    }

    bool exposed() const noexcept {
        struct stat info{};
        return !path.empty() && ::lstat(path.c_str(), &info) == 0 && S_ISDIR(info.st_mode) &&
            info.st_dev == original.st_dev && info.st_ino == original.st_ino;
    }

    bool remove() noexcept {
        if (!exposed() || ::rmdir(path.c_str()) != 0) return false;
        path.clear();
        return true;
    }
};

#ifdef __APPLE__
inline std::optional<fsid_t> mountedAt(const std::string& path, const std::string& source) noexcept {
    struct statfs* mounts = nullptr;
    const auto count = getmntinfo(&mounts, MNT_NOWAIT);
    for (int i = 0; i < count; ++i)
        if (path == mounts[i].f_mntonname && source == mounts[i].f_mntfromname &&
            mounts[i].f_owner == geteuid() && std::string_view(mounts[i].f_fstypename) == "macfuse")
            return mounts[i].f_fsid;
    return std::nullopt;
}

inline int unmountById(fsid_t fsid, int flags) noexcept {
    int mib[CTL_MAXNAME + 1];
    size_t size = CTL_MAXNAME;
    if (sysctlnametomib("vfs.generic.ctlbyfsid", mib, &size) != 0) return errno;
    mib[size++] = VFS_CTL_UMOUNT;
    vfsidctl operation{};
    operation.vc_vers = VFS_CTL_VERS1;
    operation.vc_fsid = fsid;
    operation.vc_ptr = &flags;
    operation.vc_len = sizeof flags;
    return sysctl(mib, static_cast<unsigned>(size), nullptr, nullptr, &operation, sizeof operation) == 0 ? 0 : errno;
}
#endif

inline int unmountClean(const std::string& path) noexcept {
#ifdef __APPLE__
    return ::unmount(path.c_str(), 0) == 0 ? 0 : errno;
#else
    if (::umount2(path.c_str(), 0) == 0) return 0;
    const auto directError = errno;
    if (directError != EPERM && directError != EACCES) return directError;
    // The library's teardown is lazy. Use the platform's owner-authorized helper
    // without -z so a process retaining just its cwd can still prevent close.
    char program[] = "fusermount3", option[] = "-u", separator[] = "--";
    char* const argv[] = {program, option, separator, const_cast<char*>(path.c_str()), nullptr};
    posix_spawn_file_actions_t actions;
    int result = posix_spawn_file_actions_init(&actions);
    if (result) return result;
    // stdout belongs to the binary protocol even while the helper is running.
    result = posix_spawn_file_actions_adddup2(&actions, STDERR_FILENO, STDOUT_FILENO);
    pid_t child;
    if (!result) result = posix_spawnp(&child, program, &actions, nullptr, argv, environ);
    posix_spawn_file_actions_destroy(&actions);
    if (result) return result;
    while (waitpid(child, &result, 0) < 0) if (errno != EINTR) return errno;
    return WIFEXITED(result) && WEXITSTATUS(result) == 0 ? 0 : EIO;
#endif
}

} // namespace workspace::mount::posix
