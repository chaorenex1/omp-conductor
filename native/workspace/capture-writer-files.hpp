#pragma once

#include "core-storage.hpp"

#include <charconv>

namespace workspace::capture {
namespace writer_detail {
namespace fs = std::filesystem;
using namespace workspace::detail;

class PinnedDirectory {
public:
    const fs::path path;
    const StoreDirectory directory;

    explicit PinnedDirectory(fs::path name) : path(std::move(name)), directory(path) {}
    void verify() const {
#ifndef _WIN32
        // SQLite takes a pathname, not our fd. Check that it leads to the pinned directories.
        struct stat opened{}, current{};
        if (interrupted([&] { return fstat(directory.get(), &opened); }) == -1)
            systemFailure("checking pinned capture directory");
        if (interrupted([&] { return lstat(path.c_str(), &current); }) == -1 || !S_ISDIR(current.st_mode) ||
            current.st_dev != opened.st_dev || current.st_ino != opened.st_ino)
            fail(Code::corrupt, "native capture storage directory was replaced");
#endif
        // StoreDirectory pins each Windows component without FILE_SHARE_DELETE.
    }
};

inline fs::path captureRoot(fs::path path) {
    if (!path.is_absolute()) fail(Code::invalidPath, "native capture requires an absolute project root");
    path = path.lexically_normal();
    return path.has_filename() || path == path.root_path() ? path : path.parent_path();
}

inline std::string temporaryName(const std::string& operation) {
    if (operation.size() != 36) fail(Code::invalidPath, "invalid native capture operation");
    for (size_t i = 0; i < operation.size(); ++i) {
        const bool dash = i == 8 || i == 13 || i == 18 || i == 23;
        if (dash ? operation[i] != '-' : std::string_view(hex, 16).find(operation[i]) == std::string_view::npos)
            fail(Code::invalidPath, "invalid native capture operation");
    }
    return ".tmp-" + operation;
}

inline fs::path privateLocation(const PinnedDirectory& control, const fs::path& catalog, const std::string& operation) {
    const auto expected = control.path / (".objects-bootstrap-" + operation);
    if (catalog != expected) fail(Code::invalidPath, "native capture requires an operation-owned private catalog directory");
    return expected;
}

#ifdef _WIN32
inline bool sameObjectFile(const DiskIdentity& a, const DiskIdentity& b) {
    return a.dwVolumeSerialNumber == b.dwVolumeSerialNumber && a.nFileIndexHigh == b.nFileIndexHigh &&
        a.nFileIndexLow == b.nFileIndexLow;
}
inline bool sameObjectVersion(const DiskIdentity& a, const DiskIdentity& b) {
    return sameObjectFile(a, b) && dataSize(a) == dataSize(b) && a.nNumberOfLinks == b.nNumberOfLinks &&
        CompareFileTime(&a.ftLastWriteTime, &b.ftLastWriteTime) == 0;
}
inline bool sameRenamedVersion(const DiskIdentity& a, const DiskIdentity& b) { return sameObjectVersion(a, b); }
#else
inline bool sameObjectFile(const DiskIdentity& a, const DiskIdentity& b) { return sameFile(a, b); }
inline bool sameObjectVersion(const DiskIdentity& a, const DiskIdentity& b) { return sameVersion(a, b); }
inline bool sameRenamedVersion(const DiskIdentity& a, const DiskIdentity& b) {
    // Rename legitimately changes ctime, but not the file's content mtime.
#ifdef __APPLE__
    const auto& oldTime = a.st_mtimespec;
    const auto& newTime = b.st_mtimespec;
#else
    const auto& oldTime = a.st_mtim;
    const auto& newTime = b.st_mtim;
#endif
    return sameFile(a, b) && a.st_size == b.st_size && a.st_nlink == b.st_nlink &&
        oldTime.tv_sec == newTime.tv_sec && oldTime.tv_nsec == newTime.tv_nsec;
}
#endif

inline std::string_view identityText(const DiskIdentity& identity, char (&text)[42]) {
#ifdef _WIN32
    const uint64_t device = identity.dwVolumeSerialNumber;
    const uint64_t inode = (uint64_t(identity.nFileIndexHigh) << 32) | identity.nFileIndexLow;
#else
    const uint64_t device = static_cast<std::make_unsigned_t<dev_t>>(identity.st_dev);
    const auto inode = static_cast<uint64_t>(identity.st_ino);
#endif
    if (!inode) fail(Code::corrupt, "native capture file has no stable identity");
    auto* end = std::to_chars(text, text + 20, device).ptr;
    *end++ = ':';
    end = std::to_chars(end, text + sizeof(text) - 1, inode).ptr;
    return {text, static_cast<size_t>(end - text)};
}

inline bool matchesCatalogIdentity(const DiskIdentity& identity, std::string_view expected) {
    char text[42]; // Two uint64 decimal fields, ':' and room for a newline.
    return identityText(identity, text) == expected;
}

inline DiskFile createExclusive(const StoreDirectory& directory, const char* name) {
#ifdef _WIN32
    const auto handle = CreateFileW((directory.path / name).c_str(), GENERIC_WRITE | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ, nullptr, CREATE_NEW,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (handle == INVALID_HANDLE_VALUE) systemFailure("creating native capture temporary file");
    return DiskFile(handle);
#else
    const auto fd = interrupted([&] {
        return openat(directory.get(), name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    });
    if (fd == -1) systemFailure("creating native capture temporary file");
    return DiskFile(fd);
#endif
}

inline constexpr auto streamName = "stream";

class OwnershipWitness {
    static constexpr auto name = "ownership";
    const StoreDirectory& directory_;
#ifdef _WIN32
    const HANDLE handle_;
#else
    const int handle_;
#endif
    const DiskFile file_;
    const DiskIdentity reserved_;

    static auto openHandle(const StoreDirectory& directory) {
#ifdef _WIN32
        const auto handle = CreateFileW((directory.path / name).c_str(), GENERIC_WRITE | FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
        if (handle == INVALID_HANDLE_VALUE) systemFailure("opening reserved native capture witness");
        return handle;
#else
        const auto fd = interrupted([&] {
            return openat(directory.get(), name, O_WRONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
        });
        if (fd == -1) systemFailure("opening reserved native capture witness");
        return fd;
#endif
    }

    void rewind() const {
#ifdef _WIN32
        if (!SetFilePointerEx(handle_, LARGE_INTEGER{}, nullptr, FILE_BEGIN))
            systemFailure("seeking native capture ownership witness");
#else
        if (interrupted([&] { return lseek(handle_, 0, SEEK_SET); }) == -1)
            systemFailure("seeking native capture ownership witness");
#endif
    }

    void sync() const {
        file_.sync();
#ifndef _WIN32
        file_.syncDisk();
#endif
    }
public:
    OwnershipWitness(const StoreDirectory& directory, const std::string& expected)
        : directory_(directory), handle_(openHandle(directory_)), file_(handle_), reserved_(file_.identity()) {
        if (dataSize(reserved_) || !matchesCatalogIdentity(reserved_, expected))
            fail(Code::corrupt, "native capture ownership witness does not match its empty reservation");
        verify();
    }

    void verify() const {
        if (!singleLink(file_.identity())
#ifndef _WIN32
            || !directory_.bound(name, reserved_)
#endif
        ) fail(Code::corrupt, "native capture ownership witness was replaced");
    }

    void prepareStream() const {
        verify();
        // A previous failed cleanup must keep its evidence. Never invalidate a
        // witness while its stream name could still designate an owned file.
#ifdef _WIN32
        if (GetFileAttributesW((directory_.path / streamName).c_str()) != INVALID_FILE_ATTRIBUTES)
            fail(Code::corrupt, "native capture spool is still occupied");
        if (const auto error = GetLastError(); error != ERROR_FILE_NOT_FOUND)
            systemFailure("checking native capture spool vacancy", error);
#else
        DiskIdentity existing;
        if (interrupted([&] { return fstatat(directory_.get(), streamName, &existing, AT_SYMLINK_NOFOLLOW); }) == 0)
            fail(Code::corrupt, "native capture spool is still occupied");
        if (errno != ENOENT) systemFailure("checking native capture spool vacancy");
#endif
        // Invalidate a prior record before another inode can acquire this name.
        if (!dataSize(file_.identity())) return;
#ifdef _WIN32
        rewind();
        if (!SetEndOfFile(handle_)) systemFailure("invalidating prior native capture ownership witness");
#else
        if (interrupted([&] { return ftruncate(handle_, 0); }) == -1)
            systemFailure("invalidating prior native capture ownership witness");
#endif
        sync();
    }

    void record(const DiskIdentity& stream) const {
        verify();
        char text[42];
        const auto size = identityText(stream, text).size();
        text[size] = '\n';
        rewind();
        file_.write(text, size + 1);
        sync();
        verify();
    }
};

// A proof applies to the still-pinned installed or independently verified file, not a digest string.
struct LooseProof {
    DiskFile file;
    DiskIdentity identity;

    void verify(const StoreDirectory& directory, const std::string& digest) const {
        directory.verify(digest.c_str(), identity, file);
        if (!sameObjectVersion(identity, file.identity()))
            fail(Code::corrupt, "native capture loose object changed: " + digest);
    }
};

inline void durableLooseDirectory(const StoreDirectory& directory, const DiskFile& file) {
#ifdef _WIN32
    // Windows namespace durability comes from MOVEFILE_WRITE_THROUGH, not from opening a directory
    // as an ordinary file. A losing publisher additionally flushes the actual winning file.
    (void)directory;
    (void)file;
#else
    directory.sync();
    file.syncDisk();
#endif
}

#ifndef _WIN32
inline DiskFile openForFlush(const StoreDirectory& directory, const char* name) {
    const auto fd = interrupted([&] { return openat(directory.get(), name, O_RDWR | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK); });
    if (fd == -1) systemFailure("opening native capture file for durability");
    return DiskFile(fd);
}
#endif

inline std::optional<LooseProof> tryOpenLooseProof(const StoreDirectory& directory, const std::string& digest,
                                                   uint64_t size, bool flushOrphan) {
#ifdef _WIN32
    const auto handle = CreateFileW((directory.path / digest).c_str(), GENERIC_READ | (flushOrphan ? GENERIC_WRITE : 0),
        FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, nullptr);
    if (handle == INVALID_HANDLE_VALUE) {
        const auto error = GetLastError();
        if (error == ERROR_SHARING_VIOLATION || error == ERROR_LOCK_VIOLATION) return std::nullopt;
        if (error == ERROR_FILE_NOT_FOUND) fail(Code::corrupt, "missing native capture loose object: " + digest);
        systemFailure("opening native capture loose object", error);
    }
    DiskFile file(handle);
#else
    auto file = flushOrphan ? openForFlush(directory, digest.c_str()) : openData(directory, digest.c_str(), false, true);
#endif
    const auto identity = file.identity();
    if (!singleLink(identity) || dataSize(identity) != size)
        fail(Code::corrupt, "native capture loose object has unexpected type or size: " + digest);
    return LooseProof{std::move(file), identity};
}

} // namespace writer_detail

class CaptureStore {
    const writer_detail::PinnedDirectory root_;
    const writer_detail::PinnedDirectory omp_;
    const writer_detail::PinnedDirectory control_;
    const writer_detail::PinnedDirectory objects_;
    const writer_detail::PinnedDirectory spool_;
    const writer_detail::OwnershipWitness witness_;
    // Active catalogs use control_ directly. Only an operation's reserved sibling may be private.
    std::optional<writer_detail::PinnedDirectory> private_;
    friend class CaptureTemp;
    friend class CaptureWriter;
public:
    const bool legacyLoose;

    CaptureStore(const std::filesystem::path& root, const std::filesystem::path& catalogDirectory,
                 const std::string& operation, bool legacy, const std::string& ownershipIdentity)
        : root_(writer_detail::captureRoot(root)), omp_(root_.path / ".omp"), control_(omp_.path / "conductor"),
          objects_(control_.path / "objects"), spool_(objects_.path / writer_detail::temporaryName(operation)),
          witness_(spool_.directory, ownershipIdentity), legacyLoose(legacy) {
        if (catalogDirectory != control_.path)
            private_.emplace(writer_detail::privateLocation(control_, catalogDirectory, operation));
        verify();
    }
private:
    const writer_detail::PinnedDirectory& catalog() const { return private_ ? *private_ : control_; }
    void verify() const {
        root_.verify();
        omp_.verify();
        control_.verify();
        objects_.verify();
        spool_.verify();
        witness_.verify();
        if (private_) private_->verify();
    }
};

class CaptureSpoolError : public workspace::Error {
public:
    explicit CaptureSpoolError(const workspace::Error& error) : workspace::Error(error) {}
};

// Only the reader may write; it hands over its exclusive spool and keeps the
// stream permit charged until the writer destroys it. The path is reserved in control first.
class CaptureTemp {
    const CaptureStore& store_;
    workspace::detail::DiskFile file_;
    workspace::detail::DiskIdentity original_;
    std::optional<workspace::detail::DiskIdentity> sealed_;
    bool installed_ = false;
    static constexpr auto name = writer_detail::streamName;
    friend class CaptureWriter;
    static auto create(const CaptureStore& store) {
        store.verify();
        store.witness_.prepareStream();
        return writer_detail::createExclusive(store.spool_.directory, name);
    }
public:
    explicit CaptureTemp(const CaptureStore& store) try
        : store_(store), file_(create(store)),
          original_(file_.identity()) {
        try { store_.witness_.record(original_); }
        catch (const workspace::Error&) { discard(); throw; }
    }
    catch (const workspace::Error& error) { throw CaptureSpoolError(error); }
    CaptureTemp(const CaptureTemp&) = delete;
    CaptureTemp& operator=(const CaptureTemp&) = delete;
    void write(const void* data, size_t length) {
        try { file_.write(data, length); }
        catch (const workspace::Error& error) { throw CaptureSpoolError(error); }
    }
    void finish(uint64_t size) {
        using namespace writer_detail;
        try {
            const auto before = file_.identity();
            if (!singleLink(before) || !sameObjectFile(original_, before) || dataSize(before) != size)
                fail(Code::corrupt, "native capture spool has unexpected identity or size");
#ifdef _WIN32
            // Windows may finalize last-write time at the last writer close.
            // Flush first, then pin the final ordinary file without share-write.
            file_.sync();
            file_.close();
            file_ = pinSealed();
            const auto after = file_.identity();
            if (!singleLink(after) || !sameObjectFile(before, after) || dataSize(after) != size)
                fail(Code::corrupt, "native capture spool changed while sealing");
            sealed_ = after;
#else
            if (!store_.spool_.directory.bound(name, before))
                fail(Code::corrupt, "native capture spool was replaced while sealing");
            sealed_ = before;
#endif
        } catch (const workspace::Error& error) { throw CaptureSpoolError(error); }
    }
    ~CaptureTemp() { discard(); }
private:
    void discard() noexcept {
        if (installed_) return;
        const auto& directory = store_.spool_.directory;
#ifdef _WIN32
        file_.close();
        // Delete only our file, not a later object that appeared at the same name.
        try {
            const auto path = directory.path / name;
            const auto handle = CreateFileW(path.c_str(), DELETE | FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
            workspace::detail::DiskFile owned(handle);
            if (owned && writer_detail::sameObjectFile(original_, owned.identity())) {
                FILE_DISPOSITION_INFO disposition{TRUE};
                SetFileInformationByHandle(handle, FileDispositionInfo, &disposition, sizeof(disposition));
            }
        } catch (...) {} // The operation reservation lets recovery retry this cleanup after exit.
#else
        if (directory.bound(name, original_)) unlinkat(directory.get(), name, 0);
#endif
    }
#ifdef _WIN32
    workspace::detail::DiskFile pinSealed() const {
        using namespace writer_detail;
        const auto from = store_.spool_.directory.path / name;
        const auto handle = CreateFileW(from.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_DELETE,
            nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
        if (handle == INVALID_HANDLE_VALUE) systemFailure("pinning sealed native capture spool");
        return DiskFile(handle);
    }
#endif

    void verifySeal(uint64_t size) const {
        using namespace writer_detail;
        if (!sealed_ || dataSize(*sealed_) != size || !sameObjectVersion(*sealed_, file_.identity())
#ifndef _WIN32
            || !store_.spool_.directory.bound(name, *sealed_)
#endif
        ) fail(Code::corrupt, "native capture spool changed after sealing");
    }

    void flush(uint64_t size) const {
        verifySeal(size);
#ifndef _WIN32
        file_.sync();
        file_.syncDisk();
        verifySeal(size);
#endif
    }

    std::optional<writer_detail::LooseProof> install(const std::string& digest, uint64_t size) {
        using namespace writer_detail;
        const auto& directory = store_.objects_.directory;
        const auto& spool = store_.spool_.directory;
        verifySeal(size);
#ifdef _WIN32
        const auto from = spool.path / name;
        const auto to = directory.path / digest;
        const auto named = pinSealed();
        if (!sameObjectVersion(*sealed_, named.identity()))
            fail(Code::corrupt, "native capture spool changed after sealing");
        if (!MoveFileExW(from.c_str(), to.c_str(), MOVEFILE_WRITE_THROUGH)) {
            const auto error = GetLastError();
            if (error == ERROR_FILE_EXISTS || error == ERROR_ALREADY_EXISTS ||
                ((error == ERROR_SHARING_VIOLATION || error == ERROR_ACCESS_DENIED) &&
                    GetFileAttributesW(to.c_str()) != INVALID_FILE_ATTRIBUTES)) return std::nullopt;
            systemFailure("durably installing native capture loose object", error);
        }
        installed_ = true;
#else
        const auto result = interrupted([&]() -> long {
#ifdef __APPLE__
            return renameatx_np(spool.get(), name, directory.get(), digest.c_str(), RENAME_EXCL);
#else
            return syscall(SYS_renameat2, spool.get(), name, directory.get(), digest.c_str(), RENAME_NOREPLACE);
#endif
        });
        if (result == -1) {
            if (errno == EEXIST) return std::nullopt;
            systemFailure("installing native capture loose object without replacement");
        }
        installed_ = true;
        spool.sync();
        durableLooseDirectory(directory, file_);
#endif
        auto proof = tryOpenLooseProof(directory, digest, size, false);
        if (!proof || !sameRenamedVersion(*sealed_, proof->identity))
            fail(Code::corrupt, "native capture loose object changed during installation: " + digest);
        return proof;
    }
};

struct CapturePayload {
    std::string digest;
    uint64_t size;
    std::unique_ptr<unsigned char[]> bytes;
    std::unique_ptr<CaptureTemp> temp;
    std::string deltaSeal;
};

} // namespace workspace::capture
