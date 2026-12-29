#pragma once

#include <dirent.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#if defined(__linux__)
#include <sys/sysmacros.h>
#endif

namespace workspace::capture::reader_detail {

using Handle = detail::DiskFile;
#if defined(__linux__)
constexpr int pinDirectory = O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
#elif defined(O_SEARCH)
constexpr int pinDirectory = O_SEARCH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
#else
constexpr int pinDirectory = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
#endif
constexpr int readDirectory = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;

inline std::string errnoName(int error) {
    switch (error) {
        case EACCES: return "EACCES";
        case EAGAIN: return "EAGAIN";
        case EBADF: return "EBADF";
        case EBUSY: return "EBUSY";
        case EINVAL: return "EINVAL";
        case EIO: return "EIO";
        case EISDIR: return "EISDIR";
        case ELOOP: return "ELOOP";
        case EMFILE: return "EMFILE";
        case ENAMETOOLONG: return "ENAMETOOLONG";
        case ENFILE: return "ENFILE";
        case ENOENT: return "ENOENT";
        case ENOMEM: return "ENOMEM";
        case ENOSYS: return "ENOSYS";
        case ENOTDIR: return "ENOTDIR";
        case EOPNOTSUPP: return "EOPNOTSUPP";
        case EOVERFLOW: return "EOVERFLOW";
        case EPERM: return "EPERM";
        case ESTALE: return "ESTALE";
        default: return "errno " + std::to_string(error);
    }
}

[[noreturn]] inline void posixError(const char* action, int error) {
    const bool retry = error == ESTALE || error == EAGAIN || error == EBUSY || error == EACCES || error == EPERM;
    throw CaptureError(retry ? "UNSTABLE" : "IO",
        std::string(action) + " (" + errnoName(error) + "): " + std::generic_category().message(error));
}

inline Node posixNode(uint64_t dev, uint64_t ino, uint64_t size, uint32_t mode, uint64_t links,
                      int64_t birth, int64_t modified, int64_t changed) {
    const uint32_t kind = S_ISDIR(mode) ? directoryMode : S_ISREG(mode) ?
        (mode & S_IXUSR ? executableMode : fileMode) : 0;
    if (!ino || (kind && size > uint64_t(INT64_MAX))) throw CaptureError("UNSTABLE", "Cannot identify working path");
    return {dev, ino, size, links, birth, modified, changed, mode, kind};
}

inline std::optional<Node> inspect(int descriptor, const char* leaf) {
#ifdef __linux__
    // Bun's bigint stat uses the same device number and statx birth time.
    struct statx x{};
    if (detail::interrupted([&] { return ::statx(descriptor, leaf ? leaf : "",
            leaf ? AT_SYMLINK_NOFOLLOW : AT_EMPTY_PATH, STATX_BASIC_STATS | STATX_BTIME, &x); }) == 0) {
        constexpr auto required = STATX_TYPE | STATX_MODE | STATX_NLINK | STATX_INO | STATX_SIZE | STATX_MTIME | STATX_CTIME;
        if ((x.stx_mask & required) != required) throw CaptureError("UNSTABLE", "Incomplete working path metadata");
        return posixNode(makedev(x.stx_dev_major, x.stx_dev_minor), x.stx_ino, x.stx_size, x.stx_mode, x.stx_nlink,
            (x.stx_mask & STATX_BTIME) ? nanoseconds(x.stx_btime.tv_sec, x.stx_btime.tv_nsec) : 0,
            nanoseconds(x.stx_mtime.tv_sec, x.stx_mtime.tv_nsec), nanoseconds(x.stx_ctime.tv_sec, x.stx_ctime.tv_nsec));
    }
    if (errno == ENOENT) return std::nullopt;
    if (errno != ENOSYS && errno != EINVAL && errno != EOPNOTSUPP) posixError("Inspecting working path", errno);
#endif
    struct stat info{};
    if (detail::interrupted([&] { return leaf ? ::fstatat(descriptor, leaf, &info, AT_SYMLINK_NOFOLLOW) : ::fstat(descriptor, &info); }) < 0) {
        if (errno == ENOENT) return std::nullopt;
        posixError("Inspecting working path", errno);
    }
#ifdef __APPLE__
    const auto birth = nanoseconds(info.st_birthtimespec.tv_sec, info.st_birthtimespec.tv_nsec);
    const auto& modified = info.st_mtimespec;
    const auto& changed = info.st_ctimespec;
#else
    const int64_t birth = 0;
    const auto& modified = info.st_mtim;
    const auto& changed = info.st_ctim;
#endif
    return posixNode(static_cast<std::make_unsigned_t<dev_t>>(info.st_dev), info.st_ino,
        static_cast<uint64_t>(info.st_size), info.st_mode, info.st_nlink, birth,
        nanoseconds(modified.tv_sec, modified.tv_nsec), nanoseconds(changed.tv_sec, changed.tv_nsec));
}

inline Node metadata(const Handle& handle) {
    const auto info = inspect(handle.get(), nullptr);
    if (!info) throw CaptureError("UNSTABLE", "Missing working path handle metadata");
    return *info;
}

inline std::optional<Node> at(const Handle& parent, const std::string& leaf) {
    return inspect(parent.get(), leaf.c_str());
}

inline Handle openDirectory(const Handle& parent, const std::string& leaf, Node& node, bool = false) {
    Handle handle(detail::interrupted([&] { return ::openat(parent.get(), leaf.c_str(), pinDirectory); }));
    if (!handle) {
        const auto error = errno;
        if (error == ENOENT || error == ENOTDIR || error == ELOOP) return Handle{};
        posixError("Opening working directory", error);
    }
    node = metadata(handle);
    return handle;
}

inline Handle openAnchor(const std::filesystem::path& root, std::vector<std::string>& components) {
    for (const auto& part : root.relative_path()) {
        const auto leaf = part.native();
        if (leaf.empty()) continue;
        if (leaf == "." || leaf == ".." || leaf.find('\0') != leaf.npos)
            throw CaptureError("CAPTURE_PATH", "Capture root is not normalized");
        components.push_back(leaf);
    }
    Handle handle(detail::interrupted([&] { return ::open("/", pinDirectory); }));
    if (!handle) posixError("Opening filesystem root", errno);
    return handle;
}

inline Handle openFile(const Handle& parent, const std::string& leaf, const Node& expected, bool& writeExcluded) {
    writeExcluded = false; // POSIX locks do not exclude independent writers.
#ifdef __linux__
    // Obtain a path handle first, so a replacement device or FIFO cannot be
    // opened for I/O between the no-follow metadata check and the byte read.
    const Handle pinned(detail::interrupted([&] {
        return ::openat(parent.get(), leaf.c_str(), O_PATH | O_NOFOLLOW | O_CLOEXEC);
    }));
    if (!pinned) {
        const auto error = errno;
        if (error == ENOENT || error == ENOTDIR || error == ELOOP)
            throw CaptureError("UNSTABLE", "Working file changed while opening");
        posixError("Pinning working file", error);
    }
    if (!sameVersion(expected, metadata(pinned))) throw CaptureError("UNSTABLE", "Working file changed while opening");
    const auto fdPath = "/proc/self/fd/" + std::to_string(pinned.get());
    Handle handle(detail::interrupted([&] { return ::open(fdPath.c_str(), O_RDONLY | O_NONBLOCK | O_CLOEXEC); }));
#else
    (void)expected;
    Handle handle(detail::interrupted([&] {
        return ::openat(parent.get(), leaf.c_str(), O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    }));
#endif
    if (!handle) {
        const auto error = errno;
        if (error == ENOENT || error == ENOTDIR || error == ELOOP)
            throw CaptureError("UNSTABLE", "Working file changed while opening");
        posixError("Opening working file", error);
    }
    return handle;
}

inline size_t readSome(const Handle& handle, unsigned char* out, size_t size, uint64_t offset) {
    const auto got = detail::interrupted([&] { return ::pread(handle.get(), out, size, static_cast<off_t>(offset)); });
    if (got < 0) posixError("Reading working file", errno);
    return static_cast<size_t>(got);
}

inline bool nestedMarker(const Handle& parent) {
    // Marker lookup mirrors lstat(".git"), including dangling symlinks and
    // case-insensitive Darwin volumes, without opening its contents.
    struct stat info{};
    if (detail::interrupted([&] { return ::fstatat(parent.get(), ".git", &info, AT_SYMLINK_NOFOLLOW); }) == 0) return true;
    if (errno == ENOENT) return false;
    posixError("Inspecting nested Git marker", errno);
}

inline void enumerate(const Handle& directory, const Cancel& cancel, const ListEntry& emit) {
    const auto fd = detail::interrupted([&] { return ::openat(directory.get(), ".", readDirectory); });
    if (fd < 0) posixError("Opening working directory stream", errno);
    const std::unique_ptr<DIR, decltype(&::closedir)> stream(::fdopendir(fd), ::closedir);
    if (!stream) {
        const auto error = errno;
        ::close(fd);
        posixError("Opening working directory stream", error);
    }
    for (;;) {
        cancel();
        errno = 0;
        const auto* item = ::readdir(stream.get());
        if (!item) {
            if (errno == EINTR) continue;
            if (errno) posixError("Reading working directory", errno);
            return;
        }
        const std::string_view name(item->d_name);
        if (name == "." || name == "..") continue;
        if (!detail::validUtf8(name)) throw CaptureError("CAPTURE_PATH", "Working directory contains a non-UTF-8 name");
        const auto info = inspect(fd, item->d_name);
        // The readdir inode may belong to the directory hidden under a mount
        // point, not to the visible entry. The parent version fences its names.
        if (!info) throw CaptureError("UNSTABLE", "Working path changed during directory enumeration");
        emit({std::string(name), stamp(*info)});
    }
}

} // namespace workspace::capture::reader_detail
