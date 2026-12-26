// Private inherited channel and single-provider lease. Neither gives a
// publisher an exclusive lock on the user's worktree.
#include <cerrno>
#include <csignal>
#include <cstdlib>
#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#else
#include <openssl/sha.h>
#endif

namespace workspace::mount {
class ControlPipe {
public:
    ControlPipe() {
        std::signal(SIGPIPE, SIG_IGN);
        for (int fd : {STDIN_FILENO, STDOUT_FILENO}) {
            struct stat info{};
            const int flags = fcntl(fd, F_GETFL);
            if (flags < 0 || fstat(fd, &info) || (!S_ISFIFO(info.st_mode) && !S_ISSOCK(info.st_mode)) ||
                fcntl(fd, F_SETFD, FD_CLOEXEC) || fcntl(fd, F_SETFL, flags & ~O_NONBLOCK))
                throw Failure("WORKSPACE_PROTOCOL", "Workspace control requires private inherited pipes.");
        }
    }
protected:
    bool read(void* data, size_t size, bool allowEnd) const {
        auto bytes = static_cast<uint8_t*>(data);
        while (size) {
            const auto n = ::read(STDIN_FILENO, bytes, size);
            if (n < 0 && errno == EINTR) continue;
            if (n == 0 && allowEnd) return false;
            if (n <= 0) throw Failure("PROVIDER_LOST", "Workspace control input was disconnected.");
            allowEnd = false;
            bytes += n;
            size -= n;
        }
        return true;
    }
    void write(const void* data, size_t size) const {
        auto bytes = static_cast<const uint8_t*>(data);
        while (size) {
            const auto n = ::write(STDOUT_FILENO, bytes, size);
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) throw Failure("PROVIDER_LOST", "Workspace control output was disconnected.");
            bytes += n;
            size -= n;
        }
    }
};

class File {
    std::filesystem::path path_;
    int fd_;
public:
    File(const std::filesystem::path& path, int flags) : path_(path),
        fd_(open(path.c_str(), flags | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK, 0600)) {
        if (fd_ == -1) throw Failure("WORKSPACE_ROOT", "Cannot open a workspace directory or lease without following links.");
    }
    ~File() { if (fd_ >= 0) close(fd_); }
    File(File&& other) noexcept : path_(std::move(other.path_)), fd_(other.fd_) { other.fd_ = -1; }
    int get() const { return fd_; }
    void verify() const {
        struct stat opened{}, named{};
        if (fstat(fd_, &opened) || lstat(path_.c_str(), &named) || opened.st_dev != named.st_dev ||
            opened.st_ino != named.st_ino || !opened.st_nlink)
            throw Failure("PROVIDER_LOST", "A workspace directory or the provider lease was replaced.");
    }
};

inline File pinDirectory(const std::filesystem::path& path) { return File(path, O_RDONLY | O_DIRECTORY); }

inline File acquireLease(const std::filesystem::path& path) {
    File file(path, O_CREAT | O_RDWR);
    struct stat info{};
    if (fstat(file.get(), &info) || !S_ISREG(info.st_mode) || info.st_nlink != 1 || info.st_uid != geteuid())
        throw Failure("WORKSPACE_ROOT", "The provider lease must be an owned, unlinked-to regular file.");
    if (flock(file.get(), LOCK_EX | LOCK_NB)) {
        if (errno == EWOULDBLOCK) throw Failure("WORKSPACE_ALREADY_MOUNTED", "This project already has a workspace provider.");
        throw Failure("WORKSPACE_ROOT", "Cannot acquire the project's workspace provider lease.");
    }
    file.verify();
    return file;
}
} // namespace workspace::mount
