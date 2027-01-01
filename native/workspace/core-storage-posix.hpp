#pragma once

#include <cerrno>
#include <cstdio>
#include <system_error>
#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#include <sys/clonefile.h>
#else
#include <linux/fs.h>
#include <openssl/evp.h>
#include <sys/ioctl.h>
#include <sys/syscall.h>
#endif

namespace workspace::detail {

[[noreturn]] inline void systemFailure(const char* operation, int error = errno) {
    fail(Code::io, std::string(operation) + ": " + std::generic_category().message(error));
}

template<class Call>
inline auto interrupted(Call call) {
    auto result = call();
    while (result == -1 && errno == EINTR) result = call();
    return result;
}

class Sha256 {
#ifdef __APPLE__
    CC_SHA256_CTX hash_;
#else
    std::unique_ptr<EVP_MD_CTX, decltype(&EVP_MD_CTX_free)> hash_{EVP_MD_CTX_new(), EVP_MD_CTX_free};
#endif
public:
    Sha256() {
#ifdef __APPLE__
        if (CC_SHA256_Init(&hash_) != 1) fail(Code::io, "initializing SHA-256 context");
#else
        if (!hash_ || EVP_DigestInit_ex(hash_.get(), EVP_sha256(), nullptr) != 1)
            fail(Code::io, "initializing SHA-256 context");
#endif
    }
    Sha256(const Sha256&) = delete;
    Sha256& operator=(const Sha256&) = delete;
    void add(const void* bytes, size_t length) {
#ifdef __APPLE__
        const auto* data = static_cast<const unsigned char*>(bytes);
        while (length) {
            const auto count = static_cast<CC_LONG>(std::min<size_t>(length, UINT32_MAX));
            if (CC_SHA256_Update(&hash_, data, count) != 1) fail(Code::io, "updating SHA-256 context");
            data += count;
            length -= count;
        }
#else
        if (EVP_DigestUpdate(hash_.get(), bytes, length) != 1) fail(Code::io, "updating SHA-256 context");
#endif
    }
    std::array<unsigned char, 32> finishBytes() {
        std::array<unsigned char, 32> digest;
#ifdef __APPLE__
        if (CC_SHA256_Final(digest.data(), &hash_) != 1) fail(Code::io, "finalizing SHA-256 context");
#else
        unsigned size = 0;
        if (EVP_DigestFinal_ex(hash_.get(), digest.data(), &size) != 1 || size != digest.size())
            fail(Code::io, "finalizing SHA-256 context");
#endif
        return digest;
    }
    std::string finish() { return hexDigest(finishBytes()); }
};

static_assert(sizeof(off_t) >= sizeof(int64_t), "workspace storage requires 64-bit file offsets");

class DiskFile {
    int file_ = -1;
public:
    DiskFile() = default;
    explicit DiskFile(int file) : file_(file) {}
    DiskFile(const DiskFile&) = delete;
    DiskFile& operator=(const DiskFile&) = delete;
    DiskFile(DiskFile&& other) noexcept : file_(std::exchange(other.file_, -1)) {}
    DiskFile& operator=(DiskFile&& other) noexcept {
        if (this != &other) {
            close();
            file_ = std::exchange(other.file_, -1);
        }
        return *this;
    }
    ~DiskFile() { close(); }
    explicit operator bool() const noexcept { return file_ != -1; }
    int get() const noexcept { return file_; }
    void close() noexcept { if (*this) ::close(std::exchange(file_, -1)); }
    void sync() const {
        if (interrupted([&] { return fsync(file_); }) == -1) systemFailure("flushing workspace data");
    }
    void syncDisk() const {
#ifdef __APPLE__
        // fsync alone need not flush volatile device caches on Darwin.
        if (interrupted([&] { return fcntl(file_, F_FULLFSYNC); }) == -1)
            systemFailure("flushing workspace data to persistent storage");
#endif
    }
    struct stat identity() const {
        struct stat info{};
        if (interrupted([&] { return fstat(file_, &info); }) == -1) systemFailure("inspecting workspace data");
        if (!S_ISREG(info.st_mode) || info.st_size < 0) fail(Code::corrupt, "workspace data is not an ordinary file");
        return info;
    }
    void readAt(uint64_t offset, void* data, size_t length) const {
        auto* ptr = static_cast<unsigned char*>(data);
        while (length) {
            const auto got = interrupted([&] { return pread(file_, ptr, std::min(length, ioChunk), static_cast<off_t>(offset)); });
            if (got == -1) systemFailure("reading workspace data");
            if (!got) fail(Code::corrupt, "workspace data ended before its declared length");
            offset += static_cast<uint64_t>(got);
            length -= static_cast<size_t>(got);
            ptr += got;
        }
    }
    void write(const void* data, size_t length) const {
        const auto* ptr = static_cast<const unsigned char*>(data);
        while (length) {
            const auto got = interrupted([&] { return ::write(file_, ptr, std::min(length, ioChunk)); });
            if (got <= 0) systemFailure("writing workspace data", got ? errno : EIO);
            length -= static_cast<size_t>(got);
            ptr += got;
        }
    }
    void writeAt(uint64_t offset, const void* data, size_t length) const {
        const auto* ptr = static_cast<const unsigned char*>(data);
        while (length) {
            const auto got = interrupted([&] { return pwrite(file_, ptr, std::min(length, ioChunk), static_cast<off_t>(offset)); });
            if (got <= 0) systemFailure("writing workspace data", got ? errno : EIO);
            offset += static_cast<uint64_t>(got);
            length -= static_cast<size_t>(got);
            ptr += got;
        }
    }
    void resize(uint64_t size) const {
        if (interrupted([&] { return ftruncate(file_, static_cast<off_t>(size)); }) == -1)
            systemFailure("resizing workspace data");
    }
};

using DiskIdentity = struct stat;
inline uint64_t dataSize(const DiskIdentity& info) { return static_cast<uint64_t>(info.st_size); }
inline bool singleLink(const DiskIdentity& info) { return info.st_nlink == 1; }
inline std::pair<uint64_t, uint64_t> cloneIdentity(const DiskIdentity& info) {
    return {static_cast<uint64_t>(info.st_dev), static_cast<uint64_t>(info.st_ino)};
}

inline CloneOutcome classifyCloneError(unsigned error) {
    switch (error) {
        case EXDEV: return CloneOutcome::crossVolume;
        case ECANCELED:
        case EINTR: return CloneOutcome::cancelled;
#if ENOTSUP != EOPNOTSUPP
        case ENOTSUP:
#endif
        case EOPNOTSUPP:
        case ENOTTY:
        case ENOSYS: return CloneOutcome::unsupported;
        case EINVAL: return CloneOutcome::ineligible;
        default: return CloneOutcome::failed;
    }
}
inline bool sameFile(const DiskIdentity& a, const DiskIdentity& b) {
    return S_ISREG(b.st_mode) && a.st_dev == b.st_dev && a.st_ino == b.st_ino;
}
inline bool sameVersion(const DiskIdentity& a, const DiskIdentity& b) {
#ifdef __APPLE__
    const auto& am = a.st_mtimespec;
    const auto& bm = b.st_mtimespec;
    const auto& ac = a.st_ctimespec;
    const auto& bc = b.st_ctimespec;
#else
    const auto& am = a.st_mtim;
    const auto& bm = b.st_mtim;
    const auto& ac = a.st_ctim;
    const auto& bc = b.st_ctim;
#endif
    return sameFile(a, b) && a.st_size == b.st_size && a.st_nlink == b.st_nlink &&
        am.tv_sec == bm.tv_sec && am.tv_nsec == bm.tv_nsec && ac.tv_sec == bc.tv_sec && ac.tv_nsec == bc.tv_nsec;
}

class StoreDirectory {
    DiskFile directory_;

    static DiskFile openDirectory(const std::filesystem::path& path) {
        const auto fd = interrupted([&] { return open(path.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC); });
        if (fd == -1) systemFailure("opening workspace storage directory");
        return DiskFile(fd);
    }
public:
    explicit StoreDirectory(const std::filesystem::path& path, bool create = false) {
        const auto leaf = path.has_filename() || path == path.root_path() ? path : path.parent_path();
        if (!create) {
            directory_ = openDirectory(leaf);
            return;
        }
        const auto parent = openDirectory(leaf.has_parent_path() ? leaf.parent_path() : std::filesystem::path("."));
        const auto name = leaf.filename();
        const auto result = interrupted([&] { return mkdirat(parent.get(), name.c_str(), 0700); });
        if (result == -1 && errno != EEXIST) systemFailure("creating workspace checkpoint directory");
        const auto fd = interrupted([&] {
            return openat(parent.get(), name.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        });
        if (fd == -1) systemFailure("opening workspace checkpoint directory");
        directory_ = DiskFile(fd);
        // Also make a directory created by the caller durable before issuing receipts.
        parent.sync();
    }
    int get() const noexcept { return directory_.get(); }
    void sync() const { directory_.sync(); }
    bool bound(const char* name, const DiskIdentity& identity) const {
        DiskIdentity current{};
        return interrupted([&] { return fstatat(get(), name, &current, AT_SYMLINK_NOFOLLOW); }) == 0 &&
            sameFile(identity, current);
    }
    void verify(const char* name, const DiskIdentity& identity, const DiskFile&) const {
        // The open descriptor prevents inode reuse. One stat checks the
        // current name and version together, including writes to that inode.
        DiskIdentity current{};
        if (interrupted([&] { return fstatat(get(), name, &current, AT_SYMLINK_NOFOLLOW); }) == -1 ||
            !sameVersion(identity, current))
            fail(Code::corrupt, "workspace data identity changed: " + std::string(name));
    }
};

inline DiskFile lockJournal(const StoreDirectory& directory, const std::filesystem::path& tail) {
    auto path = tail;
    path.replace_extension(".lease");
    const auto fd = interrupted([&] {
        return openat(directory.get(), path.c_str(), O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK, 0600);
    });
    if (fd == -1) {
        if (errno == ELOOP) fail(Code::corrupt, "workspace journal lease is a symlink");
        systemFailure("opening workspace journal lease");
    }
    DiskFile lease(fd);
    const auto identity = lease.identity();
    if (interrupted([&] { return flock(fd, LOCK_EX | LOCK_NB); }) == -1) {
        if (errno == EWOULDBLOCK || errno == EAGAIN)
            fail(Code::staleGeneration, "workspace journal is still owned by another provider");
        systemFailure("locking workspace journal");
    }
    if (!directory.bound(path.c_str(), identity)) fail(Code::corrupt, "workspace journal lease identity changed");
    return lease;
}

inline void verifyJournalLease(const StoreDirectory& directory, const std::filesystem::path& tail, const DiskFile& lease) {
    auto path = tail;
    path.replace_extension(".lease");
    const auto identity = lease.identity();
    if (!singleLink(identity) || !directory.bound(path.c_str(), identity))
        fail(Code::staleGeneration, "workspace journal lease changed");
}

inline DiskFile openData(const StoreDirectory& directory, const char* name, bool optional = false, bool = false) {
    const auto fd = interrupted([&] { return openat(directory.get(), name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK); });
    if (fd == -1) {
        const auto error = errno;
        if (error == ENOENT && optional) return {};
        if (error == ENOENT) fail(Code::corrupt, "missing workspace data: " + std::string(name));
        if (error == ELOOP) fail(Code::corrupt, "workspace data is a symlink: " + std::string(name));
        systemFailure("opening workspace data", error);
    }
    return DiskFile(fd);
}

class DurableFile {
    const StoreDirectory& directory_;
    std::string name_;
    DiskFile file_;
    bool published_ = false;

    void nextName() {
        static std::atomic_uint64_t next{0};
        name_ = ".pending-" + std::to_string(getpid()) + "-" + std::to_string(next.fetch_add(1, std::memory_order_relaxed));
    }
    DiskFile create(bool clone) {
        for (;;) {
            nextName();
            const auto fd = interrupted([&] {
                return openat(directory_.get(), name_.c_str(),
                    (clone ? O_RDWR : O_WRONLY) | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
            });
            if (fd != -1) return DiskFile(fd);
            if (errno != EEXIST) systemFailure("creating workspace temporary file");
        }
    }
public:
    explicit DurableFile(const StoreDirectory& directory, bool clone = false) : directory_(directory) {
#ifdef __APPLE__
        // fclonefileat creates a new name; it cannot clone onto an existing file.
        if (clone) return;
#endif
        file_ = create(clone);
    }
    ~DurableFile() {
        if (published_ || name_.empty()) return;
        DiskIdentity identity{};
        if (!file_ || (fstat(file_.get(), &identity) == 0 && directory_.bound(name_.c_str(), identity)))
            unlinkat(directory_.get(), name_.c_str(), 0);
    }
    void write(const void* data, size_t length) const { file_.write(data, length); }
    const DiskFile& disk() const { return file_; }
    void verify(const DiskIdentity& identity) const { directory_.verify(name_.c_str(), identity, file_); }
    CloneEvent cloneFrom(const DiskFile& source, const DiskIdentity& input, uint64_t,
                         const CheckpointControl& control) {
        checkCancelled(control);
#ifdef OMP_WORKSPACE_CLONE_TEST
        if (cloneErrorForTest) return {classifyCloneError(cloneErrorForTest), 0, cloneErrorForTest, false};
#endif
#ifdef __APPLE__
        for (;;) {
            nextName();
            if (fclonefileat(source.get(), directory_.get(), name_.c_str(), CLONE_NOOWNERCOPY) == 0) break;
            const auto error = errno;
            if (error == EEXIST) continue;
            name_.clear();
            return {classifyCloneError(error), 0, static_cast<unsigned>(error), true};
        }
        const auto fd = interrupted([&] {
            return openat(directory_.get(), name_.c_str(), O_RDWR | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
        });
        if (fd == -1) systemFailure("opening workspace clone target");
        file_ = DiskFile(fd);
        const auto identity = file_.identity();
        if (!singleLink(identity) || sameFile(input, identity))
            fail(Code::corrupt, "workspace clone target is not private");
        directory_.verify(name_.c_str(), identity, file_);
        if (interrupted([&] { return fchmod(file_.get(), 0600); }) == -1)
            systemFailure("protecting workspace clone target");
#else
        if (ioctl(file_.get(), FICLONE, source.get()) == -1) {
            const auto error = errno;
            return {classifyCloneError(error), 0, static_cast<unsigned>(error), true};
        }
#endif
        return {CloneOutcome::cloned, dataSize(input), 0, true};
    }
    void preparePublish() {
        file_.sync();
        file_.syncDisk();
    }
    bool installPrepared(const std::filesystem::path& path, bool replace = false) {
        const auto dir = directory_.get();
        const auto identity = file_.identity();
        if (!singleLink(identity) || !directory_.bound(name_.c_str(), identity))
            fail(Code::corrupt, "workspace temporary file identity changed");
        const auto result = interrupted([&]() -> long {
            if (replace) return renameat(dir, name_.c_str(), dir, path.c_str());
#ifdef __APPLE__
            return renameatx_np(dir, name_.c_str(), dir, path.c_str(), RENAME_EXCL);
#else
            return syscall(SYS_renameat2, dir, name_.c_str(), dir, path.c_str(), RENAME_NOREPLACE);
#endif
        });
        if (result == -1 && (replace || errno != EEXIST)) systemFailure("publishing workspace data");
        published_ = result == 0;
        // Even when another writer won, its directory entry must be durable before
        // our checkpoint can refer to it. The writer flushed its bytes before rename.
        try {
            directory_.sync();
            file_.syncDisk();
        } catch (const Error& error) {
            if (published_ && replace)
                fail(Code::unconfirmed, "workspace journal was renamed but its durability could not be confirmed: " + std::string(error.what()));
            throw;
        }
        return published_;
    }
    template<class BeforePublish = void(*)()>
    bool publish(const std::filesystem::path& path, bool replace = false, BeforePublish beforePublish = [] {}) {
        preparePublish();
        beforePublish();
        return installPrepared(path, replace);
    }
};

} // namespace workspace::detail
