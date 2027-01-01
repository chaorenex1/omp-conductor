#pragma once

#include "core.hpp"
#include "core-budget.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <condition_variable>
#include <cstring>
#include <exception>
#include <iterator>
#include <list>
#include <map>
#include <mutex>
#include <optional>
#include <type_traits>
#include <utility>

namespace workspace::detail {

inline constexpr uint64_t maxFileSize = INT64_MAX;
inline constexpr size_t ioChunk = 64 * 1024;
inline constexpr size_t maxManifest = 64 * 1024 * 1024;

struct CacheFull {};
struct CachePressure {};
inline thread_local size_t cleanNodesAllocated = 0;

template<class T>
struct CountedAllocator {
    using value_type = T;
    MemoryCounter* counter;
    size_t limit;

    explicit CountedAllocator(MemoryCounter& counter, size_t limit = SIZE_MAX) noexcept : counter(&counter), limit(limit) {}
    template<class U> CountedAllocator(const CountedAllocator<U>& other) noexcept : counter(other.counter), limit(other.limit) {}
    template<class U> bool operator==(const CountedAllocator<U>& other) const noexcept { return counter == other.counter; }
    template<class U> bool operator!=(const CountedAllocator<U>& other) const noexcept { return !(*this == other); }

    T* allocate(size_t count) {
        const auto current = counter->current.load(std::memory_order_relaxed);
        if (limit != SIZE_MAX && (current > limit || count > (limit - current) / sizeof(T))) throw CacheFull{};
        auto* result = std::allocator<T>{}.allocate(count);
        counter->add(count * sizeof(T));
        return result;
    }
    void deallocate(T* memory, size_t count) noexcept {
        std::allocator<T>{}.deallocate(memory, count);
        counter->subtract(count * sizeof(T));
    }
};

template<class T>
struct CleanAllocator {
    using value_type = T;
    MemoryCounter* counter;
    Budget* ledger;
    size_t limit;

    CleanAllocator(MemoryCounter& counter, Budget& ledger, size_t limit) noexcept
        : counter(&counter), ledger(&ledger), limit(limit) {}
    template<class U> CleanAllocator(const CleanAllocator<U>& other) noexcept
        : counter(other.counter), ledger(other.ledger), limit(other.limit) {}
    template<class U> bool operator==(const CleanAllocator<U>& other) const noexcept { return counter == other.counter; }
    template<class U> bool operator!=(const CleanAllocator<U>& other) const noexcept { return !(*this == other); }

    T* allocate(size_t count) {
        const auto current = counter->current.load(std::memory_order_relaxed);
        if (current > limit || count > (limit - current) / sizeof(T)) throw CacheFull{};
        auto* node = BudgetAllocator<T>(*ledger, BudgetClass::clean, counter).allocate(count);
        cleanNodesAllocated += count * sizeof(T);
        return node;
    }
    void deallocate(T* memory, size_t count) noexcept {
        BudgetAllocator<T>(*ledger, BudgetClass::clean, counter).deallocate(memory, count);
    }
};

[[noreturn]] inline void fail(Code code, const std::string& detail) { throw Error(code, detail); }

inline bool isHash(std::string_view id) {
    return id.size() == 64 && id.find_first_not_of("0123456789abcdef") == std::string_view::npos;
}

inline constexpr char hex[] = "0123456789abcdef";
inline std::string hexDigest(const std::array<unsigned char, 32>& digest) {
    std::string result(64, '\0');
    for (size_t i = 0; i < digest.size(); ++i) {
        result[2 * i] = hex[digest[i] >> 4];
        result[2 * i + 1] = hex[digest[i] & 15];
    }
    return result;
}

inline bool digestMatches(const std::array<unsigned char, 32>& digest, std::string_view expected) {
    if (expected.size() != 2 * digest.size()) return false;
    for (size_t i = 0; i < digest.size(); ++i) {
        if (expected[2 * i] != hex[digest[i] >> 4] || expected[2 * i + 1] != hex[digest[i] & 15]) return false;
    }
    return true;
}

} // namespace workspace::detail

#include "core-clone.hpp"

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <bcrypt.h>
#include <winioctl.h>

namespace workspace::detail {

[[noreturn]] inline void systemFailure(const char* operation, DWORD error = GetLastError()) {
    fail(Code::io, std::string(operation) + " (Win32 " + std::to_string(error) + ")");
}

class Sha256 {
    BCRYPT_HASH_HANDLE hash_ = nullptr;
public:
    Sha256() {
        static const auto algorithm = [] {
            BCRYPT_ALG_HANDLE alg;
            if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, nullptr, 0) < 0)
                fail(Code::io, "opening SHA-256 provider");
            return std::unique_ptr<void, decltype(&closeAlgorithm)>(alg, closeAlgorithm);
        }();
        if (BCryptCreateHash(algorithm.get(), &hash_, nullptr, 0, nullptr, 0, 0) < 0)
            fail(Code::io, "creating SHA-256 context");
    }
    Sha256(const Sha256&) = delete;
    Sha256& operator=(const Sha256&) = delete;
    ~Sha256() { BCryptDestroyHash(hash_); }
    void add(const void* bytes, size_t length) {
        const auto* data = static_cast<const unsigned char*>(bytes);
        while (length) {
            auto count = static_cast<ULONG>(std::min<size_t>(length, ULONG_MAX));
            if (BCryptHashData(hash_, const_cast<unsigned char*>(data), count, 0) < 0)
                fail(Code::io, "updating SHA-256 context");
            data += count;
            length -= count;
        }
    }
    std::array<unsigned char, 32> finishBytes() {
        std::array<unsigned char, 32> digest;
        if (BCryptFinishHash(hash_, digest.data(), static_cast<ULONG>(digest.size()), 0) < 0)
            fail(Code::io, "finalizing SHA-256 context");
        return digest;
    }
    std::string finish() { return hexDigest(finishBytes()); }
private:
    static void closeAlgorithm(void* alg) { BCryptCloseAlgorithmProvider(alg, 0); }
};

using DiskIdentity = BY_HANDLE_FILE_INFORMATION;
inline uint64_t dataSize(const DiskIdentity& info) { return (uint64_t(info.nFileSizeHigh) << 32) | info.nFileSizeLow; }
inline bool singleLink(const DiskIdentity& info) { return info.nNumberOfLinks == 1; }

class DiskFile {
    HANDLE file_;
    void seek(uint64_t offset) const {
        LARGE_INTEGER position;
        position.QuadPart = static_cast<LONGLONG>(offset);
        if (!SetFilePointerEx(file_, position, nullptr, FILE_BEGIN)) systemFailure("seeking workspace data");
    }
public:
    explicit DiskFile(HANDLE file = INVALID_HANDLE_VALUE) : file_(file) {}
    DiskFile(const DiskFile&) = delete;
    DiskFile& operator=(const DiskFile&) = delete;
    DiskFile(DiskFile&& other) noexcept : file_(std::exchange(other.file_, INVALID_HANDLE_VALUE)) {}
    DiskFile& operator=(DiskFile&& other) noexcept {
        if (this != &other) {
            close();
            file_ = std::exchange(other.file_, INVALID_HANDLE_VALUE);
        }
        return *this;
    }
    ~DiskFile() { close(); }
    explicit operator bool() const noexcept { return file_ != INVALID_HANDLE_VALUE; }
    HANDLE get() const noexcept { return file_; }
    void close() noexcept {
        if (file_ != INVALID_HANDLE_VALUE) CloseHandle(std::exchange(file_, INVALID_HANDLE_VALUE));
    }
    void sync() const {
        if (!FlushFileBuffers(file_)) systemFailure("flushing workspace data");
    }
    DiskIdentity identity() const {
        DiskIdentity info;
        if (!GetFileInformationByHandle(file_, &info)) systemFailure("inspecting workspace data");
        if (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))
            fail(Code::corrupt, "workspace data is not an ordinary file");
        return info;
    }
    void readAt(uint64_t offset, void* data, size_t length) const {
        seek(offset);
        auto* ptr = static_cast<unsigned char*>(data);
        while (length) {
            DWORD got;
            const auto count = static_cast<DWORD>(std::min<size_t>(length, 1u << 30));
            if (!ReadFile(file_, ptr, count, &got, nullptr)) systemFailure("reading workspace data");
            if (!got) fail(Code::corrupt, "workspace data ended before its declared length");
            length -= got;
            ptr += got;
        }
    }
    void write(const void* data, size_t length) const {
        const auto* ptr = static_cast<const unsigned char*>(data);
        while (length) {
            DWORD got;
            const auto count = static_cast<DWORD>(std::min<size_t>(length, 1u << 30));
            if (!WriteFile(file_, ptr, count, &got, nullptr)) systemFailure("writing workspace data");
            if (!got) systemFailure("writing workspace data", ERROR_WRITE_FAULT);
            length -= got;
            ptr += got;
        }
    }
    void writeAt(uint64_t offset, const void* data, size_t length) const {
        seek(offset);
        write(data, length);
    }
    void resize(uint64_t size) const {
        seek(size);
        if (!SetEndOfFile(file_)) systemFailure("resizing workspace data");
    }
};

inline std::pair<uint64_t, uint64_t> cloneIdentity(const DiskIdentity& info) {
    return {info.dwVolumeSerialNumber, (uint64_t(info.nFileIndexHigh) << 32) | info.nFileIndexLow};
}

inline bool sameVersion(const DiskIdentity& a, const DiskIdentity& b) {
    return cloneIdentity(a) == cloneIdentity(b) && dataSize(a) == dataSize(b) && singleLink(b) &&
        CompareFileTime(&a.ftLastWriteTime, &b.ftLastWriteTime) == 0;
}

inline CloneOutcome classifyCloneError(unsigned error) {
    switch (error) {
        case ERROR_NOT_SAME_DEVICE: return CloneOutcome::crossVolume;
        case ERROR_OPERATION_ABORTED: return CloneOutcome::cancelled;
        case ERROR_NOT_SUPPORTED:
        case ERROR_INVALID_FUNCTION: return CloneOutcome::unsupported;
        case ERROR_INVALID_PARAMETER:
#ifdef ERROR_BLOCK_TOO_MANY_REFERENCES
        case ERROR_BLOCK_TOO_MANY_REFERENCES:
#endif
            return CloneOutcome::ineligible;
        default: return CloneOutcome::failed;
    }
}

inline uint64_t cloneClusterSize(HANDLE target) {
    const auto flags = FILE_NAME_OPENED | VOLUME_NAME_GUID;
    const auto length = GetFinalPathNameByHandleW(target, nullptr, 0, flags);
    if (!length) {
        const auto error = GetLastError();
        // A network volume, for example, need not have a local volume GUID.
        if (error == ERROR_PATH_NOT_FOUND || error == ERROR_NOT_SUPPORTED) return 0;
        systemFailure("identifying workspace clone volume", error);
    }
    std::wstring path(length, L'\0');
    const auto written = GetFinalPathNameByHandleW(target, path.data(), length, flags);
    if (!written || written >= length) systemFailure("identifying workspace clone volume");
    const auto end = path.find(L"}\\");
    if (end == std::wstring::npos) fail(Code::io, "workspace clone volume has no volume GUID");
    path.resize(end + 2);
    DWORD sectors, bytes, freeClusters, clusters;
    if (!GetDiskFreeSpaceW(path.c_str(), &sectors, &bytes, &freeClusters, &clusters))
        systemFailure("reading workspace clone cluster size");
    if (!sectors || !bytes) fail(Code::io, "workspace clone volume has invalid cluster size");
    return uint64_t(sectors) * bytes;
}

class StoreDirectory {
    static DiskFile pin(const std::filesystem::path& path) {
        const auto handle = CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE,
            nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
        if (handle == INVALID_HANDLE_VALUE) systemFailure("opening workspace storage directory");
        DiskFile file(handle);
        FILE_ATTRIBUTE_TAG_INFO info;
        if (!GetFileInformationByHandleEx(handle, FileAttributeTagInfo, &info, sizeof(info)))
            systemFailure("inspecting workspace storage directory");
        if (!(info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) || (info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT))
            fail(Code::corrupt, "workspace storage path is not an ordinary directory");
        return file;
    }
    DiskFile directory_;
public:
    const std::filesystem::path path;
    explicit StoreDirectory(std::filesystem::path directory, bool create = false) : path(std::move(directory)) {
        if (create) {
            std::error_code error;
            std::filesystem::create_directories(path, error);
            if (error) fail(Code::io, "creating workspace checkpoint directory: " + error.message());
        }
        directory_ = pin(path.has_filename() || path == path.root_path() ? path : path.parent_path());
    }
    // Win32 sharing modes exclude writers and replacement for immutable sources.
    void verify(const char* name, const DiskIdentity&, const DiskFile& file) const {
        if (!singleLink(file.identity())) fail(Code::corrupt, "workspace data has multiple links: " + std::string(name));
    }
};

inline DiskFile lockJournal(const StoreDirectory& directory, const std::filesystem::path& tail) {
    auto path = directory.path / tail;
    path.replace_extension(".lease");
    const auto file = CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_ALWAYS,
                                  FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (file == INVALID_HANDLE_VALUE) {
        const auto error = GetLastError();
        if (error == ERROR_SHARING_VIOLATION)
            fail(Code::staleGeneration, "workspace journal is still owned by another provider");
        systemFailure("locking workspace journal", error);
    }
    DiskFile lease(file);
    FILE_ATTRIBUTE_TAG_INFO info;
    if (!GetFileInformationByHandleEx(file, FileAttributeTagInfo, &info, sizeof(info)))
        systemFailure("inspecting workspace journal lease");
    if (info.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))
        fail(Code::corrupt, "workspace journal lease is not an ordinary file");
    return lease;
}

inline void verifyJournalLease(const StoreDirectory&, const std::filesystem::path&, const DiskFile& lease) {
    if (!singleLink(lease.identity())) fail(Code::staleGeneration, "workspace journal lease changed");
}

inline DiskFile openData(const StoreDirectory& directory, const char* name, bool optional = false, bool immutable = false) {
    const auto path = directory.path / name;
    const auto share = FILE_SHARE_READ | (immutable ? 0 : FILE_SHARE_DELETE);
    const auto file = CreateFileW(path.c_str(), GENERIC_READ, share,
                                  nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (file == INVALID_HANDLE_VALUE) {
        const auto error = GetLastError();
        if (error == ERROR_FILE_NOT_FOUND && optional) return DiskFile();
        if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND)
            fail(Code::corrupt, "missing workspace data: " + std::string(name));
        systemFailure("opening workspace data", error);
    }
    FILE_ATTRIBUTE_TAG_INFO info;
    if (!GetFileInformationByHandleEx(file, FileAttributeTagInfo, &info, sizeof(info))) {
        const auto error = GetLastError();
        CloseHandle(file);
        systemFailure("inspecting workspace data", error);
    }
    if (info.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) {
        CloseHandle(file);
        fail(Code::corrupt, "workspace data is not an ordinary file");
    }
    return DiskFile(file);
}

#ifdef __MINGW32__
// MinGW exposes FSCTL_DUPLICATE_EXTENTS_TO_FILE but omits its input layout.
struct DUPLICATE_EXTENTS_DATA {
    HANDLE FileHandle;
    LARGE_INTEGER SourceFileOffset, TargetFileOffset, ByteCount;
};
static_assert(sizeof(DUPLICATE_EXTENTS_DATA) == 32);
#endif

class DurableFile {
    const StoreDirectory& directory_;
    std::filesystem::path path_;
    DiskFile file_;
    bool published_ = false;
    static HANDLE create(const std::filesystem::path& directory, std::filesystem::path& path, bool clone) {
        static std::atomic_uint64_t next{0};
        for (;;) {
            path = directory / (".pending-" + std::to_string(GetCurrentProcessId()) + "-" +
                                std::to_string(next.fetch_add(1, std::memory_order_relaxed)));
            const auto handle = CreateFileW(path.c_str(), GENERIC_WRITE | (clone ? GENERIC_READ : 0), 0, nullptr, CREATE_NEW,
                                            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_WRITE_THROUGH, nullptr);
            if (handle != INVALID_HANDLE_VALUE) return handle;
            const auto error = GetLastError();
            if (error != ERROR_FILE_EXISTS && error != ERROR_ALREADY_EXISTS)
                systemFailure("creating workspace temporary file", error);
        }
    }
public:
    explicit DurableFile(const StoreDirectory& directory, bool clone = false)
        : directory_(directory), file_(create(directory.path, path_, clone)) {}
    ~DurableFile() {
        file_.close();
        if (!published_) DeleteFileW(path_.c_str());
    }
    void write(const void* data, size_t length) const { file_.write(data, length); }
    const DiskFile& disk() const { return file_; }
    void verify(const DiskIdentity& identity) const {
        const auto current = file_.identity();
        if (!singleLink(current) || dataSize(current) != dataSize(identity))
            fail(Code::corrupt, "workspace clone target identity changed");
    }
    CloneEvent cloneFrom(const DiskFile& source, const DiskIdentity& input, uint64_t visible,
                         const CheckpointControl& control) const {
#ifdef OMP_WORKSPACE_CLONE_TEST
        if (cloneErrorForTest) return {classifyCloneError(cloneErrorForTest), 0, cloneErrorForTest, false};
#endif
        const auto output = file_.identity();
        if (input.dwVolumeSerialNumber != output.dwVolumeSerialNumber)
            return {CloneOutcome::crossVolume, 0, ERROR_NOT_SAME_DEVICE, false};
        DWORD features;
        if (!GetVolumeInformationByHandleW(file_.get(), nullptr, 0, nullptr, nullptr, &features, nullptr, 0))
            systemFailure("checking workspace clone volume capabilities");
        if (!(features & FILE_SUPPORTS_BLOCK_REFCOUNTING))
            return {CloneOutcome::unsupported, 0, ERROR_NOT_SUPPORTED, false};
        constexpr DWORD matching = FILE_ATTRIBUTE_SPARSE_FILE | FILE_ATTRIBUTE_INTEGRITY_STREAM |
            FILE_ATTRIBUTE_COMPRESSED | FILE_ATTRIBUTE_ENCRYPTED;
        if ((input.dwFileAttributes ^ output.dwFileAttributes) & matching)
            return {CloneOutcome::ineligible, 0, ERROR_INVALID_PARAMETER, false};
        const auto cluster = cloneClusterSize(file_.get());
        if (!cluster) return {CloneOutcome::ineligible, 0, ERROR_PATH_NOT_FOUND, false};
        const auto aligned = visible - visible % cluster;
        if (!aligned) return {CloneOutcome::ineligible, 0, ERROR_INVALID_PARAMETER, false};
        const auto stride = (uint64_t(1) << 30) / cluster * cluster;
        if (!stride) return {CloneOutcome::ineligible, 0, ERROR_INVALID_PARAMETER, false};

        file_.resize(aligned);
        for (uint64_t offset = 0; offset < aligned;) {
            if (checkpointCancelled(control)) return {CloneOutcome::cancelled, offset, ERROR_OPERATION_ABORTED, offset != 0};
            const auto count = std::min(stride, aligned - offset);
            DUPLICATE_EXTENTS_DATA ranges{};
            ranges.FileHandle = source.get();
            ranges.SourceFileOffset.QuadPart = ranges.TargetFileOffset.QuadPart = static_cast<LONGLONG>(offset);
            ranges.ByteCount.QuadPart = static_cast<LONGLONG>(count);
            DWORD ignored;
            if (!DeviceIoControl(file_.get(), FSCTL_DUPLICATE_EXTENTS_TO_FILE, &ranges, sizeof(ranges), nullptr, 0, &ignored, nullptr)) {
                const auto error = GetLastError();
                return {classifyCloneError(error), offset, error, true};
            }
            offset += count;
        }
        return {CloneOutcome::cloned, aligned, ERROR_SUCCESS, true};
    }
    void preparePublish() { file_.sync(); }
    bool installPrepared(const std::filesystem::path& path, bool replace = false) {
        const auto destination = directory_.path / path;
        file_.close();
        if (!MoveFileExW(path_.c_str(), destination.c_str(), MOVEFILE_WRITE_THROUGH | (replace ? MOVEFILE_REPLACE_EXISTING : 0))) {
            const auto error = GetLastError();
            if (!replace && (error == ERROR_ALREADY_EXISTS || error == ERROR_FILE_EXISTS)) return false;
            systemFailure("publishing workspace data", error);
        }
        published_ = true;
        return true;
    }
    template<class BeforePublish = void(*)()>
    bool publish(const std::filesystem::path& path, bool replace = false, BeforePublish beforePublish = [] {}) {
        if (!replace && GetFileAttributesW((directory_.path / path).c_str()) != INVALID_FILE_ATTRIBUTES) return false;
        preparePublish();
        beforePublish();
        return installPrepared(path, replace);
    }
};

} // namespace workspace::detail
#else
#include "core-storage-posix.hpp"
#endif

#include "core-catalog.hpp"

namespace workspace::detail {

inline std::string hashOf(std::string_view bytes) {
    Sha256 hash;
    hash.add(bytes.data(), bytes.size());
    return hash.finish();
}

inline std::string readManifest(const DiskFile& file) {
    const auto size = dataSize(file.identity());
    if (size > maxManifest) fail(Code::resource, "workspace manifest exceeds size limit");
    std::string data(static_cast<size_t>(size), '\0');
    if (!data.empty()) file.readAt(0, data.data(), data.size());
    return data;
}

inline std::string readManifest(const StoreDirectory& directory, const char* name) {
    return readManifest(openData(directory, name));
}

inline std::optional<std::string> readManifestIfPresent(const StoreDirectory& directory, const char* name) {
    const auto file = openData(directory, name, true);
    if (!file) return std::nullopt;
    return readManifest(file);
}

inline std::string readManifest(const std::filesystem::path& path) {
    return readManifest(StoreDirectory(path.parent_path()), path.filename().u8string().c_str());
}

inline constexpr std::array<unsigned char, ioChunk> zeroWindow{};
template<class Visit>
void streamZeros(uint64_t at, uint64_t length, Visit visit) {
    while (length) {
        const auto count = static_cast<size_t>(std::min<uint64_t>(length, zeroWindow.size()));
        visit(at, zeroWindow.data(), count);
        at += count;
        length -= count;
    }
}

// The base producer still authenticates bytes hidden by the overlay. Advancing
// across a replacement in one step lets a complete fragment be verified once,
// even when it crosses the current base reader's window.
template<class Next, class Base, class Patch, class Visit>
void streamOverlay(uint64_t size, uint64_t visible, Next next, Base base, Patch patch, Visit visit) {
    uint64_t at = 0;
    auto replacement = next();
    const auto consume = [&](uint64_t start, const unsigned char* bytes, uint64_t end) {
        while (at < end) {
            if (replacement && replacement->start == at) {
                patch(*replacement, visit);
                at += replacement->length;
                replacement = next();
            } else {
                const auto until = replacement ? std::min(end, replacement->start) : end;
                const auto count = static_cast<size_t>(std::min<uint64_t>(until - at, ioChunk));
                visit(at, bytes ? bytes + static_cast<size_t>(at - start) : zeroWindow.data(), count);
                at += count;
            }
        }
    };
    if (visible) base([&](uint64_t start, const unsigned char* bytes, size_t length) {
        if (start < visible) consume(start, bytes, std::min<uint64_t>(visible, start + length));
    });
    consume(visible, nullptr, size);
}

struct GitDeltaGrantCharge {
    Budget::Ticket ticket;
};

class Objects {
    struct ValidationCounts {
        std::atomic_uint64_t bytes{0}, objects{0};
    };
    // Publish actual hash work once per attempt, including rejected digests.
    class Validation {
        ValidationCounts& counts_;
        Sha256 hash_;
        uint64_t bytes_ = 0;
        bool complete_ = false;
    public:
        explicit Validation(ValidationCounts& counts) : counts_(counts) {}
        ~Validation() {
            if (bytes_) counts_.bytes.fetch_add(bytes_, std::memory_order_relaxed);
            if (complete_) counts_.objects.fetch_add(1, std::memory_order_relaxed);
        }
        void add(const void* bytes, size_t length) {
            hash_.add(bytes, length);
            bytes_ += length;
        }
        bool matches(std::string_view expected) {
            const auto digest = hash_.finishBytes();
            complete_ = true;
            return digestMatches(digest, expected);
        }
    };

    struct Source {
        const MemoryCharge handle;
        const DiskFile file;
        const DiskIdentity identity;
        const uint64_t size, serial;
        std::mutex lock;
        std::atomic_bool verified{false};
        std::exception_ptr verificationError;
        sqlite3_int64 catalogVersion = -1; // Objects::lock_, not the source I/O lock.

        Source(const StoreDirectory& directory, const char* name, uint64_t length, uint64_t serial,
               MemoryCounter& handles) try
            : handle(handles, 1), file(openData(directory, name, false, true)), identity(file.identity()),
              size(length), serial(serial) {
            if (!singleLink(identity)) fail(Code::corrupt, "data has multiple links");
        } catch (const Error& error) {
            fail(error.code, "opening loose workspace object " + std::string(name) + ": " + error.what());
        }

        void readBytes(const char* name, uint64_t offset, void* dst, size_t length) const {
            try { file.readAt(offset, dst, length); }
            catch (const Error& error) {
                fail(error.code, "reading loose workspace object " + std::string(name) + ": " + error.what());
            }
        }

        void hashRange(const char* name, Validation& hash, uint64_t offset, uint64_t end, Budget& ledger,
                       MemoryCounter& buffers) const {
            auto reservation = objectScratch(ledger, ioChunk);
            reservation.commit();
            reservation.setPinned(true);
            const MemoryCharge charge(buffers, ioChunk);
            std::array<unsigned char, ioChunk> buffer;
            while (offset < end) {
                const auto count = static_cast<size_t>(std::min<uint64_t>(end - offset, buffer.size()));
                readBytes(name, offset, buffer.data(), count);
                hash.add(buffer.data(), count);
                offset += count;
            }
        }

        // Verification belongs to this pinned file and version, not its digest.
        // A cold direct read can return bytes from the verification pass itself.
        bool verify(const StoreDirectory& directory, const std::string& object, Budget& ledger, MemoryCounter& buffers,
                    ValidationCounts& counts, uint64_t offset = 0, void* dst = nullptr, size_t length = 0) {
            if (!verified.load(std::memory_order_acquire)) {
                std::lock_guard guard(lock);
                if (!verified.load(std::memory_order_relaxed)) {
                    if (verificationError) std::rethrow_exception(verificationError);
                    try {
                        if (dataSize(identity) != size) fail(Code::corrupt, "workspace object has unexpected size: " + object);
                        Validation hash(counts);
                        if (offset) hashRange(object.c_str(), hash, 0, offset, ledger, buffers);
                        if (length) {
                            readBytes(object.c_str(), offset, dst, length);
                            hash.add(dst, length);
                        }
                        if (offset + length < size) hashRange(object.c_str(), hash, offset + length, size, ledger, buffers);
                        if (!hash.matches(object)) fail(Code::corrupt, "workspace object has incorrect digest: " + object);
                        directory.verify(object.c_str(), identity, file);
                        verified.store(true, std::memory_order_release);
                        return true;
                    } catch (const Error& error) {
                        if (error.code != Code::resource) verificationError = std::current_exception();
                        throw;
                    }
                }
            }
            directory.verify(object.c_str(), identity, file);
            return false;
        }

        void read(const StoreDirectory& directory, const char* name, uint64_t offset, void* dst, size_t length) {
#ifdef _WIN32
            std::lock_guard guard(lock);
#endif
            readBytes(name, offset, dst, length);
            directory.verify(name, identity, file);
        }
    };

    using PageQuery = std::pair<std::string_view, uint64_t>;
    struct Key {
        std::array<char, 64> digest;
        uint64_t offset;
        explicit Key(PageQuery key) : offset(key.second) { std::copy_n(key.first.data(), digest.size(), digest.data()); }
        PageQuery query() const { return {{digest.data(), digest.size()}, offset}; }
    };
    struct Keys {
        using is_transparent = void;
        bool operator()(const Key& a, const Key& b) const { return a.query() < b.query(); }
        bool operator()(PageQuery a, const Key& b) const { return a < b.query(); }
        bool operator()(const Key& a, PageQuery b) const { return a.query() < b; }
    };
    inline static thread_local size_t wholeAllocated_ = 0;
    template<class T>
    struct WholeAllocator {
        using value_type = T;
        Budget* ledger;
        explicit WholeAllocator(Budget& budget) noexcept : ledger(&budget) {}
        template<class U> WholeAllocator(const WholeAllocator<U>& other) noexcept : ledger(other.ledger) {}
        template<class U> bool operator==(const WholeAllocator<U>& other) const noexcept { return ledger == other.ledger; }
        template<class U> bool operator!=(const WholeAllocator<U>& other) const noexcept { return !(*this == other); }
        T* allocate(size_t n) {
            auto* memory = BudgetAllocator<T>(*ledger, BudgetClass::reclaimable).allocate(n);
            wholeAllocated_ += n * sizeof(T);
            return memory;
        }
        void deallocate(T* memory, size_t n) noexcept {
            BudgetAllocator<T>(*ledger, BudgetClass::reclaimable).deallocate(memory, n);
        }
    };
    struct WholeBytes {
        ObjectBuffer bytes;
        const size_t offset;
        size_t header = 0;
        std::optional<GitBatchReader::Proof> git;
        std::mutex pinLock;
        size_t pins = 0;

        WholeBytes(ObjectBuffer body, size_t offset) : bytes(std::move(body)), offset(offset) {}
        unsigned char* writeData() { return offset ? bytes.get() + offset : bytes.get(); }
        const unsigned char* data() const { return offset ? bytes.get() + offset : bytes.get(); }

        void pin() {
            std::lock_guard guard(pinLock);
            if (++pins == 1) bytes.pin(true);
        }
        void unpin() {
            std::lock_guard guard(pinLock);
            if (--pins == 0) bytes.pin(false);
        }
        bool promote(MemoryCounter& clean) {
            std::lock_guard guard(pinLock);
            return bytes.promote(clean);
        }
    };
    struct WholePin {
        std::shared_ptr<WholeBytes> value;
        WholePin() = default;
        WholePin(const WholePin&) = delete;
        void operator=(const WholePin&) = delete;
        ~WholePin() { if (value) value->unpin(); }
        void set(std::shared_ptr<WholeBytes> next) {
            if (next == value) return;
            if (next) next->pin();
            if (value) value->unpin();
            value = std::move(next);
        }
        explicit operator bool() const { return bool(value); }
        WholeBytes* operator->() const { return value.get(); }
        WholeBytes& operator*() const { return *value; }
    };
    enum class WholeOrigin { unchecked, unresolved, missing, retained, blob, loose, git };
    struct WholeFlight {
        explicit WholeFlight(size_t size) : size(size) {}
        const size_t size;
        sqlite3_int64 version = -1;
        sqlite3_int64 rowId = 0;
        uint64_t rowSize = 0;
        WholeOrigin origin = WholeOrigin::unchecked;
        std::optional<RetainedSource> retained;
        std::shared_ptr<Source> loose;
        WholePin payload;
        std::exception_ptr error;
        std::condition_variable ready;
        bool done = false;
    };
    struct Page {
        const Key* key = nullptr;
        Page* newer = nullptr;
        Page* older = nullptr;
        std::atomic_size_t pins{0};
        const size_t size;
        size_t cost = 0, readEnd = 0;
        uint64_t sourceSerial = 0;
        sqlite3_int64 wholeVersion = -1;
        bool protectedGit = false, ready = false;
        const MemoryCharge header;
        const std::shared_ptr<WholeBytes> whole;
        ObjectBuffer range;

        Page(size_t count, MemoryCounter& clean, size_t budget, Budget& ledger, const std::shared_ptr<WholeBytes>& payload)
            : size(count), header(clean, payload ? headerCost(count, clean, budget, *payload) : 0),
              whole(payload), range(payload ? ObjectBuffer() : ObjectBuffer(check(count, clean, budget), &ledger, &clean, BudgetClass::clean)) {
            if (payload) {
                if (!payload->promote(clean)) throw CachePressure{};
                ready = true;
            }
        }
        const unsigned char* data() const { return whole ? whole->data() : range.get(); }
        bool isGit() const { return whole && whole->git.has_value(); }

        static size_t check(size_t count, MemoryCounter& clean, size_t budget) {
            const auto used = clean.current.load(std::memory_order_relaxed);
            if (used > budget || count > budget - used) throw CacheFull{};
            return count;
        }
        static size_t headerCost(size_t count, MemoryCounter& clean, size_t budget, const WholeBytes& payload) {
            check(count + payload.offset + payload.header, clean, budget);
            return payload.header;
        }
    };
    struct Pin {
        Page* page;
        std::mutex& lock;
        Pin(Page* value, std::mutex& lock) : page(value), lock(lock) {
            if (page && page->pins++ == 0) page->range.pin(true);
        }
        Pin(const Pin&) = delete;
        Pin& operator=(const Pin&) = delete;
        ~Pin() {
            if (!page) return;
            std::lock_guard guard(lock);
            releaseLocked();
        }
        void releaseLocked() {
            auto* pinned = std::exchange(page, nullptr);
            if (--pinned->pins == 0) pinned->range.pin(false);
        }
    };
    using Cache = std::map<Key, Page, Keys, CleanAllocator<std::pair<const Key, Page>>>;
    using Object = std::pair<Key, std::shared_ptr<Source>>;
    static constexpr size_t handleLimit = 64;
    static constexpr size_t cacheEntries = 4096;
    std::optional<Budget> ownedBudget_;
    Budget& ledger_;
    const StoreDirectory directory_;
    const std::filesystem::path storageParent_;
    ContentCatalog catalog_;
    GitBatchReader git_;
    const size_t budget_;
    Budget::Ticket grantMemory_;
    const GitDeltaGrant grant_;
    mutable std::mutex lock_, catalogLock_;
    MemoryCounter cacheBytes_, handles_, buffers_, gitCacheBytes_;
    std::optional<Cache> pages_;
    struct Lru { Page* newest = nullptr; Page* oldest = nullptr; };
    Lru probation_, protected_;
    size_t protectedBytes_ = 0, protectedEntries_ = 0;
    using Sources = std::list<Object, BudgetAllocator<Object>>;
    using Opened = std::map<std::string_view, Sources::iterator, std::less<>,
        BudgetAllocator<std::pair<const std::string_view, Sources::iterator>>>;
    using Flights = std::map<Key, std::shared_ptr<WholeFlight>, Keys,
        BudgetAllocator<std::pair<const Key, std::shared_ptr<WholeFlight>>>>;
    Sources sources_;
    Opened opened_;
    Flights wholeFlights_;
    size_t wholeBytes_ = 0, rangeBytes_ = 0;
    uint64_t nextSource_ = 0, misses_ = 0, evictions_ = 0, sharedWaits_ = 0;
    uint64_t gitHotHits_ = 0, gitHotHitBytes_ = 0, gitHotMisses_ = 0, gitHotEvictions_ = 0, gitSharedWaits_ = 0;
    std::atomic_uint64_t hits_{0}, direct_{0}, retainedLoads_{0};
    ValidationCounts validation_;

    struct LooseStamp {
        std::array<unsigned char, 32> digest;
        DiskIdentity identity;
#ifdef _WIN32
        LONGLONG changed;
        static LONGLONG changeTime(const DiskFile& file) {
            FILE_BASIC_INFO info;
            if (!GetFileInformationByHandleEx(file.get(), FileBasicInfo, &info, sizeof(info)))
                systemFailure("inspecting workspace delta fragment change time");
            return info.ChangeTime.QuadPart;
        }
#endif
        LooseStamp(const std::array<unsigned char, 32>& digest, const DiskFile& file)
            : digest(digest), identity(file.identity())
#ifdef _WIN32
              , changed(changeTime(file))
#endif
        {}
        void verify(const StoreDirectory& directory, const char* name, const DiskFile& file) const {
            if (!sameVersion(identity, file.identity())
#ifdef _WIN32
                || changed != changeTime(file)
#endif
            ) fail(Code::corrupt, "workspace loose object identity changed: " + std::string(name));
            directory.verify(name, identity, file);
        }
        void append(Sha256& hash) const {
            const auto [volume, id] = cloneIdentity(identity);
            const uint64_t version[] = {volume, id, dataSize(identity),
#ifdef _WIN32
                identity.ftLastWriteTime.dwHighDateTime, identity.ftLastWriteTime.dwLowDateTime, static_cast<uint64_t>(changed)
#elif defined(__APPLE__)
                static_cast<uint64_t>(identity.st_mtimespec.tv_sec), static_cast<uint64_t>(identity.st_mtimespec.tv_nsec),
                static_cast<uint64_t>(identity.st_ctimespec.tv_sec), static_cast<uint64_t>(identity.st_ctimespec.tv_nsec)
#else
                static_cast<uint64_t>(identity.st_mtim.tv_sec), static_cast<uint64_t>(identity.st_mtim.tv_nsec),
                static_cast<uint64_t>(identity.st_ctim.tv_sec), static_cast<uint64_t>(identity.st_ctim.tv_nsec)
#endif
            };
            hash.add(version, sizeof version);
        }
    };
    using LooseStamps = std::vector<LooseStamp, BudgetAllocator<LooseStamp>>;
    struct DeltaProof {
        sqlite3_int64 version;
        DeltaRecord record;
        std::shared_ptr<Source> loose;
        std::optional<GitBlobSource> git;
        std::optional<GitBatchReader::Proof> gitProof;
        std::optional<GitBatchReader::DeltaProtection> protection;
        LooseStamps fragments;
        DeltaProof(sqlite3_int64 version, DeltaRecord record, Budget& ledger, MemoryCounter& buffers)
            : version(version), record(std::move(record)), fragments(LooseStamps::allocator_type(ledger, BudgetClass::io, &buffers)) {}
    };
    std::mutex deltaLock_;
    std::array<std::shared_ptr<DeltaProof>, 8> deltaProofs_{};
    struct DeltaReadNeeded {
        std::string digest;
        uint64_t size, offset;
        size_t length;
    };
    struct GitReadNeeded {
        GitBlobSource source;
        Key key;
        uint64_t offset;
        size_t length;
    };
    struct GitReadResult {
        GitBatchReader::Proof proof;
        uint64_t offset;
        size_t length;
        ObjectBuffer bytes;
    };
    struct GitReads {
        using Map = std::multimap<Key, GitReadResult, Keys, BudgetAllocator<std::pair<const Key, GitReadResult>>>;
        Objects& owner;
        Map results;
        struct DeltaResult {
            std::shared_ptr<DeltaProof> proof;
            uint64_t offset;
            size_t length;
            ObjectBuffer bytes;
        };
        using Deltas = std::multimap<Key, DeltaResult, Keys, BudgetAllocator<std::pair<const Key, DeltaResult>>>;
        Deltas deltas;
        explicit GitReads(Objects& owner) : owner(owner),
            results(Keys{}, Map::allocator_type(owner.ledger_, BudgetClass::io, &owner.buffers_)),
            deltas(Keys{}, Deltas::allocator_type(owner.ledger_, BudgetClass::io, &owner.buffers_)) {}
    };
    inline static thread_local GitReads* pausedGitReads_ = nullptr;
    inline static thread_local const std::atomic_bool* gitCancelled_ = nullptr;
    struct GitPause {
        GitReads* previous;
        explicit GitPause(GitReads* reads) : previous(std::exchange(pausedGitReads_, reads)) {}
        ~GitPause() { pausedGitReads_ = previous; }
    };

    std::optional<GitBlobSource> gitSource(const std::string& object, uint64_t size) const {
        std::lock_guard guard(catalogLock_);
        catalog_.verifyLocation();
        return catalog_.lookupGit(object, size, git_.scope());
    }

    bool replayGit(const GitBlobSource& source, const std::string& object, uint64_t offset, unsigned char* output, size_t length) {
        const auto [first, end] = pausedGitReads_->results.equal_range(PageQuery{object, 0});
        for (auto it = first; it != end;) {
            const auto& result = it->second;
            if (length && (result.offset > offset || offset - result.offset > result.length ||
                length > result.length - (offset - result.offset))) {
                ++it;
                continue;
            }
            if (!git_.current(source, result.proof)) {
                it = pausedGitReads_->results.erase(it);
                continue;
            }
            if (length) std::memcpy(output, result.bytes.get() + (offset - result.offset), length);
            return true;
        }
        return false;
    }

    bool readPausedGit(const std::string& object, uint64_t size, uint64_t offset, unsigned char* output, size_t length) {
        if (!pausedGitReads_ || &pausedGitReads_->owner != this) return false;
        auto candidate = gitSource(object, size);
        if (!candidate) return false;
        if (replayGit(*candidate, object, offset, output, length)) return true;
        throw GitReadNeeded{*candidate, Key({object, 0}), offset, length};
    }

    std::shared_ptr<Source> source(const std::string& object, uint64_t size, sqlite3_int64 catalogVersion) {
        std::lock_guard guard(lock_);
        std::shared_ptr<Source> input;
        const auto found = opened_.find(object);
        if (found != opened_.end()) {
            sources_.splice(sources_.begin(), sources_, found->second);
            input = found->second->second;
            if (input->size != size) fail(Code::corrupt, "workspace object has inconsistent size: " + object);
        } else {
            if (handles_.current.load(std::memory_order_relaxed) == handleLimit) {
                const auto unused = std::find_if(sources_.rbegin(), sources_.rend(), [](const Object& item) {
                    return item.second.use_count() == 1;
                });
                if (unused == sources_.rend()) fail(Code::resource, "all workspace object handles are in use");
                opened_.erase(unused->first.query().first);
                sources_.erase(std::prev(unused.base()));
            }
            input = std::allocate_shared<Source>(BudgetAllocator<Source>(ledger_, BudgetClass::reclaimable),
                directory_, object.c_str(), size, ++nextSource_, handles_);
            sources_.emplace_front(Key({object, 0}), input);
            try { opened_.emplace(sources_.front().first.query().first, sources_.begin()); }
            catch (...) { sources_.pop_front(); throw; }
        }
        if (catalogVersion != -1) input->catalogVersion = catalogVersion;
        return input;
    }

    template<class Access>
    void useSource(const std::string& object, const std::shared_ptr<Source>& input, Access access) {
        try { access(*input); }
        catch (const Error& error) {
            if (error.code == Code::corrupt || error.code == Code::io) {
                std::lock_guard guard(lock_);
                const auto found = opened_.find(object);
                if (found != opened_.end() && found->second->second == input) {
                    const auto owner = found->second;
                    opened_.erase(found);
                    sources_.erase(owner);
                }
            }
            throw;
        }
    }

    void verifyIdentity(const std::string& object, const std::shared_ptr<Source>& input) {
        if (input) useSource(object, input, [&](Source& pinned) {
            directory_.verify(object.c_str(), pinned.identity, pinned.file);
        });
    }

    static void detach(Lru& queue, Page& page) {
        if (page.newer) page.newer->older = page.older; else queue.newest = page.older;
        if (page.older) page.older->newer = page.newer; else queue.oldest = page.newer;
    }

    static void recent(Lru& queue, Page& page) {
        page.newer = nullptr;
        page.older = queue.newest;
        if (queue.newest) queue.newest->newer = &page; else queue.oldest = &page;
        queue.newest = &page;
    }

    Lru& queueFor(const Page& page) { return page.protectedGit ? protected_ : probation_; }
    void touch(Page& page) {
        auto& queue = queueFor(page);
        if (queue.newest != &page) {
            detach(queue, page);
            recent(queue, page);
        }
    }
    Page* cached(PageQuery key) {
        if (!pages_) return nullptr;
        const auto it = pages_->find(key);
        return it == pages_->end() ? nullptr : &it->second;
    }

    void gitDemand(Page& page, size_t offset, size_t count) {
        if (!count) return;
        const auto protectedLimit = budget_ - budget_ / 4;
        // Adjacent forward reads are a single sequential pass, not evidence
        // of a revisited file. Flight followers do not promote either.
        if (!page.protectedGit && offset < page.readEnd && page.cost <= protectedLimit) {
            while (protectedBytes_ > protectedLimit - page.cost || protectedEntries_ >= cacheEntries * 3 / 4) {
                auto& cold = *protected_.oldest;
                detach(protected_, cold);
                protectedBytes_ -= cold.cost;
                --protectedEntries_;
                cold.protectedGit = false;
                cold.readEnd = 0;
                recent(probation_, cold);
            }
            detach(probation_, page);
            page.protectedGit = true;
            protectedBytes_ += page.cost;
            ++protectedEntries_;
            recent(protected_, page);
        } else {
            page.readEnd = std::max(page.readEnd, offset + count);
            touch(page);
        }
    }

    void erase(Page& page) {
        detach(queueFor(page), page);
        if (page.protectedGit) {
            protectedBytes_ -= page.cost;
            --protectedEntries_;
        }
        if (page.isGit()) gitCacheBytes_.subtract(page.cost);
        (page.whole ? wholeBytes_ : rangeBytes_) -= page.size;
        pages_->erase(*page.key);
    }

    void discard(Page& page) {
        if (page.isGit()) ++gitHotEvictions_;
        erase(page);
        ++evictions_;
    }

    bool evict() {
        for (auto* page = probation_.oldest; page; page = page->newer) {
            if (page->pins.load() != 0 || (page->whole && page->whole.use_count() != 1)) continue;
            discard(*page);
            return true;
        }
        return false;
    }

    // A miss never evicts an active copy. Foreground whole loads that cannot
    // fit are shared only with their current waiters, not kept in the LRU.
    Page* admit(PageQuery key, size_t size, const std::shared_ptr<WholeBytes>& whole = {}) {
        if (whole && !whole->bytes.cacheable()) return nullptr;
        const auto bytes = whole ? size + whole->offset + whole->header : size;
        if (bytes > budget_ || budget_ - bytes < sizeof(Cache::value_type)) return nullptr;
        try {
            if (!pages_) pages_.emplace(Keys{}, Cache::allocator_type(cacheBytes_, ledger_, budget_));
        } catch (const CacheFull&) { return nullptr; }
        catch (const Error& error) { if (error.code == Code::resource) return nullptr; throw; }
        for (;;) {
            if (pages_->size() < cacheEntries && bytes <= budget_ - cacheBytes_.current.load(std::memory_order_relaxed)) {
                try {
                    const auto before = cleanNodesAllocated;
                    auto it = pages_->try_emplace(Key(key), size, cacheBytes_, budget_, ledger_, whole).first;
                    auto& page = it->second;
                    page.key = &it->first;
                    page.cost = bytes + cleanNodesAllocated - before;
                    recent(probation_, page);
                    (whole ? wholeBytes_ : rangeBytes_) += size;
                    if (page.isGit()) gitCacheBytes_.add(page.cost);
                    return &page;
                } catch (const CacheFull&) {}
                catch (const CachePressure&) { return nullptr; }
                catch (const Error& error) { if (error.code == Code::resource) return nullptr; throw; }
            }
            if (!evict()) return nullptr;
        }
    }

    sqlite3_int64 catalogVersion() const {
        std::lock_guard guard(catalogLock_);
        return catalog_.version();
    }

    std::shared_ptr<WholeBytes> allocateWhole(ObjectBuffer body, size_t offset = 0) {
        const auto before = wholeAllocated_;
        auto payload = std::allocate_shared<WholeBytes>(WholeAllocator<WholeBytes>(ledger_), std::move(body), offset);
        payload->header = wholeAllocated_ - before;
        return payload;
    }

    std::shared_ptr<WholeBytes> allocateWhole(size_t size) {
        return allocateWhole(ObjectBuffer(size, &ledger_, &buffers_));
    }

    void loadWhole(const std::string& object, WholeFlight& flight, const std::shared_ptr<WholeBytes>& resident,
                   uint64_t residentSerial, bool requireCas, const std::optional<GitBatchReader::Proof>& previousGit) {
        std::unique_lock guard(catalogLock_);
        flight.version = catalog_.version();
        // Another connection can commit without changing this row. Compare to
        // the resident, verified bytes before opening a new BLOB or hashing.
        if (resident && !resident->git && catalog_.matchesBlob(object, flight.size, resident->data())) {
            flight.payload.set(resident);
            return;
        }
        if (!requireCas) flight.origin = WholeOrigin::unresolved;
        auto candidate = requireCas ? ContentCatalog::ReadEntry{catalog_.lookupFull(object, flight.size), {}, {}, {}} :
            catalog_.lookupRead(object, flight.size, &ledger_, &buffers_, git_.scope());
        if (candidate.git) {
            flight.origin = WholeOrigin::git;
            guard.unlock();
            flight.payload.set(allocateWhole(flight.size));
            Validation hash(validation_);
            flight.payload->git = git_.read(*candidate.git, object, 0, flight.payload->writeData(), flight.size,
                buffers_, hash, gitCancelled_, previousGit ? &*previousGit : nullptr);
            return;
        }
        if (candidate.retained) {
            flight.origin = WholeOrigin::retained;
            flight.retained = std::move(candidate.retained);
            const auto& source = *flight.retained;
            if (source.size != flight.size) fail(Code::corrupt, "workspace object has inconsistent size: " + object);
            guard.unlock();
            ++retainedLoads_;
            auto bytes = verifyRetained(object, source, [&](size_t size) {
                validation_.bytes.fetch_add(size, std::memory_order_relaxed);
                validation_.objects.fetch_add(1, std::memory_order_relaxed);
            }, &ledger_, &buffers_);
            auto payload = allocateWhole(std::move(bytes.bytes), bytes.offset);
            guard.lock();
            const bool installed = catalog_.completeRetained(object, source, payload->data());
            flight.retained.reset();
            if (installed) {
                flight.payload.set(std::move(payload));
                return;
            }
            // A concurrent writer won. Do not fall back to the proof or use
            // our own bytes to hide a missing or damaged materialized winner.
            flight.version = catalog_.version();
            flight.origin = WholeOrigin::unchecked; // A retired proof cannot be selected again.
            candidate.object = catalog_.lookupFull(object, flight.size);
        }

        const auto& row = candidate.object;
        if (!row) {
            if (flight.origin == WholeOrigin::unresolved) flight.origin = WholeOrigin::missing;
            fail(Code::corrupt, "missing workspace catalog object: " + object);
        }
        flight.rowId = row->id;
        flight.rowSize = row->size;
        flight.origin = row->blob ? WholeOrigin::blob : WholeOrigin::loose;
        if (row->size != flight.size) fail(Code::corrupt, "workspace object has inconsistent size: " + object);
        if (row->blob) {
            auto payload = allocateWhole(flight.size);
            catalog_.withBlob(object, *row, [&](auto read) { read(0, payload->writeData(), flight.size); });
            candidate.object.reset();
            guard.unlock();
            flight.payload.set(std::move(payload));
            Validation hash(validation_);
            if (flight.size) hash.add(flight.payload->data(), flight.size);
            if (!hash.matches(object)) fail(Code::corrupt, "workspace BLOB has incorrect digest: " + object);
        } else {
            catalog_.finishLookup(object, *row);
            candidate.object.reset();
            guard.unlock();
            flight.loose = source(object, flight.size, flight.version);
            if (resident && !resident->git && flight.loose->serial == residentSerial) {
                verifyIdentity(object, flight.loose);
                flight.payload.set(resident);
                return;
            }
            auto payload = allocateWhole(flight.size);
            useSource(object, flight.loose, [&](Source& pinned) {
                if (dataSize(pinned.identity) != flight.size)
                    fail(Code::corrupt, "workspace object has unexpected size: " + object);
                if (flight.size) pinned.read(directory_, object.c_str(), 0, payload->writeData(), flight.size);
                else directory_.verify(object.c_str(), pinned.identity, pinned.file);
                Validation hash(validation_);
                if (flight.size) hash.add(payload->data(), flight.size);
                if (!hash.matches(object)) fail(Code::corrupt, "workspace object has incorrect digest: " + object);
            });
            flight.payload.set(std::move(payload));
        }
    }

    enum class WholeRetry { none, current, cas };

    WholeRetry retryWholeFailure(const std::string& object, const WholeFlight& flight) {
        try { std::rethrow_exception(flight.error); }
        catch (const Error& error) {
            if (error.code != Code::corrupt && error.code != Code::io) return WholeRetry::none;
        } catch (...) { return WholeRetry::none; }
        if (flight.origin == WholeOrigin::unchecked || flight.origin == WholeOrigin::git) return WholeRetry::none;

        std::unique_lock guard(catalogLock_);
        const auto version = catalog_.version();
        if (flight.origin == WholeOrigin::retained || flight.origin == WholeOrigin::missing ||
            flight.origin == WholeOrigin::unresolved) {
            // Also check for native inserts on this connection: data_version
            // only reflects commits by other connections.
            if (version == flight.version)
                return catalog_.contains(object) ? WholeRetry::cas : WholeRetry::none;
            const auto now = catalog_.lookupRead(object, {}, &ledger_, &buffers_);
            if (now.object) return WholeRetry::cas;
            if (!now.retained) return flight.retained ? WholeRetry::current : WholeRetry::none;
            const auto& b = *now.retained;
            if (!flight.retained) return WholeRetry::current;
            const auto& a = *flight.retained;
            const bool same = a.size == b.size && a.format == b.format && a.snapshotId == b.snapshotId &&
                a.objectId == b.objectId && a.compressedSize == b.compressedSize &&
                std::memcmp(a.compressed.get(), b.compressed.get(), a.compressedSize) == 0;
            return same ? WholeRetry::none : WholeRetry::current;
        }
        if (version != flight.version) {
            const auto row = catalog_.lookupFull(object, flight.size);
            if (!row) return WholeRetry::cas;
            const bool same = row->id == flight.rowId && row->size == flight.rowSize &&
                row->blob == (flight.origin == WholeOrigin::blob);
            catalog_.finishLookup(object, *row);
            if (!same || (row->blob && flight.payload &&
                !catalog_.matchesBlob(object, flight.size, flight.payload->data()))) return WholeRetry::cas;
        }
        guard.unlock();
        // A refreshed loose source must prove its bytes again. An unchanged
        // pinned inode is not retried merely because another row committed.
        try { verifyIdentity(object, flight.loose); }
        catch (const Error& error) {
            if (error.code == Code::corrupt) return WholeRetry::cas;
            throw;
        }
        return WholeRetry::none;
    }

    bool currentWhole(const std::string& object, const WholeFlight& flight) {
        {
            std::lock_guard guard(catalogLock_);
            if (catalog_.version() != flight.version) {
                if (!flight.loose) return catalog_.matchesBlob(object, flight.size, flight.payload->data());
                const auto row = catalog_.lookupFull(object, flight.size);
                if (!row) return false;
                catalog_.finishLookup(object, *row);
                if (row->blob || row->size != flight.size) return false;
            }
        }
        try { verifyIdentity(object, flight.loose); }
        catch (const Error& error) {
            if (error.code == Code::corrupt) return false;
            throw;
        }
        return true;
    }

    bool currentGit(const std::string& object, size_t size, const GitBatchReader::Proof& proof) {
        if (gitCancelled_ && gitCancelled_->load(std::memory_order_relaxed))
            fail(Code::cancelled, "workspace Git read was cancelled");
        const auto source = gitSource(object, size);
        return source && git_.current(*source, proof);
    }

    void readWhole(const std::string& object, size_t size, size_t offset, unsigned char* dst, size_t count) {
        const PageQuery key{object, 0}, flightKey{object, size};
        bool requireCas = false;
        const auto copy = [&](const WholeBytes& payload) {
            if (count) std::memcpy(dst, payload.data() + offset, count);
        };
        for (;;) {
            std::unique_lock guard(lock_);
            auto havingFlight = wholeFlights_.find(flightKey);
            WholePin resident;
            uint64_t residentSerial = 0;
            std::optional<GitBatchReader::Proof> previousGit;
            auto* page = cached(key);
            if (havingFlight == wholeFlights_.end() && page) {
                if (!page->whole || page->size != size)
                    fail(Code::corrupt, "workspace object has inconsistent size: " + object);
                resident.set(page->whole);
                residentSerial = page->sourceSerial;
                const auto version = page->wholeVersion;
                guard.unlock();
                if (resident->git) {
                    const auto current = currentGit(object, size, *resident->git);
                    guard.lock();
                    page = cached(key);
                    if (current) {
                        if (count) {
                            if (page && page->whole == resident.value) gitDemand(*page, offset, count);
                            ++gitHotHits_;
                            gitHotHitBytes_ += count;
                            ++hits_;
                        }
                        guard.unlock();
                        copy(*resident);
                        return;
                    }
                    if (page && page->whole == resident.value) discard(*page);
                    previousGit = *resident->git;
                    resident.set(nullptr);
                } else {
                    const auto current = catalogVersion();
                    guard.lock();
                    page = cached(key);
                    if (page && page->whole == resident.value && page->wholeVersion == version && current == version) {
                        std::shared_ptr<Source> input;
                        if (residentSerial) {
                            const auto opened = opened_.find(object);
                            if (opened != opened_.end() && opened->second->second->serial == residentSerial) {
                                sources_.splice(sources_.begin(), sources_, opened->second);
                                input = opened->second->second;
                            }
                        }
                        if (!residentSerial || input) {
                            touch(*page);
                            guard.unlock();
                            try { verifyIdentity(object, input); }
                            catch (const Error& error) {
                                if (error.code != Code::corrupt) throw;
                                requireCas = true;
                                continue;
                            }
                            if (count) ++hits_;
                            copy(*resident);
                            return;
                        }
                    }
                }
                havingFlight = wholeFlights_.find(flightKey);
            }
            const bool leader = havingFlight == wholeFlights_.end();
            const auto flight = leader ?
                std::allocate_shared<WholeFlight>(BudgetAllocator<WholeFlight>(ledger_, BudgetClass::io, &buffers_), size) :
                havingFlight->second;
            if (leader) {
                const auto owned = wholeFlights_.try_emplace(Key(flightKey), flight).first;
                guard.unlock();
                try {
                    loadWhole(object, *flight, resident.value, residentSerial, requireCas, previousGit);
                    guard.lock();
                    page = cached(key);
                    if (page && (!page->whole || page->size != size))
                        fail(Code::corrupt, "workspace object has inconsistent size: " + object);
                    const bool git = flight->origin == WholeOrigin::git;
                    if (page && (page->isGit() != git || (git && page->whole != flight->payload.value))) {
                        discard(*page);
                        page = nullptr;
                    }
                    const bool reused = page && !git;
                    if (!page) page = admit(key, size, flight->payload.value);
                    if (count) {
                        if (reused) ++hits_; else ++misses_;
                        if (git) ++gitHotMisses_;
                    }
                    if (page) {
                        if (git) gitDemand(*page, offset, count);
                        else {
                            page->wholeVersion = flight->version;
                            page->sourceSerial = flight->loose ? flight->loose->serial : 0;
                            touch(*page);
                            // A new proof of the same bytes can rebind the
                            // verified allocation already resident in the LRU.
                            flight->payload.set(page->whole);
                        }
                    } else if (count) ++direct_;
                } catch (...) {
                    if (!guard.owns_lock()) guard.lock();
                    if (count) {
                        ++misses_;
                        if (flight->origin == WholeOrigin::git) ++gitHotMisses_;
                    }
                    flight->error = std::current_exception();
                }
                flight->done = true;
                wholeFlights_.erase(owned);
                guard.unlock();
                flight->ready.notify_all();
            } else {
                ++sharedWaits_;
                if (!gitCancelled_) flight->ready.wait(guard, [&] { return flight->done; });
                else while (!flight->done) {
                    if (gitCancelled_->load(std::memory_order_relaxed))
                        fail(Code::cancelled, "workspace object wait was cancelled");
                    flight->ready.wait_for(guard, std::chrono::milliseconds(20));
                }
                guard.unlock();
            }
            if (flight->error) {
                if (!leader && (!gitCancelled_ || !gitCancelled_->load(std::memory_order_relaxed))) {
                    try { std::rethrow_exception(flight->error); }
                    catch (const Error& error) { if (error.code == Code::cancelled) continue; }
                    catch (...) {}
                }
                const auto retry = retryWholeFailure(object, *flight);
                if (retry == WholeRetry::none) std::rethrow_exception(flight->error);
                requireCas = requireCas || retry == WholeRetry::cas;
                continue;
            }
            if (!leader) {
                if (flight->origin == WholeOrigin::git) {
                    if (!currentGit(object, size, *flight->payload->git)) continue;
                    if (count) {
                        std::lock_guard tally(lock_);
                        ++gitSharedWaits_;
                    }
                } else if (!currentWhole(object, *flight)) {
                    requireCas = true;
                    continue;
                }
            }
            copy(*flight->payload);
            return;
        }
    }

    void loose(Source& input, const std::string& object, uint64_t size, uint64_t offset,
               unsigned char* dst, size_t length) {
        const auto end = offset + length;
        const bool stream = length >= ioChunk;
        while (offset < end) {
            const auto start = offset - offset % ioChunk;
            const auto span = static_cast<size_t>(std::min<uint64_t>(ioChunk, size - start));
            const auto skip = static_cast<size_t>(offset - start);
            auto count = static_cast<size_t>(std::min<uint64_t>(end - offset, span - skip));
            std::unique_lock guard(lock_);
            const PageQuery key{object, start};
            auto* page = cached(key);
            bool blocked = false;
            if (page && !page->whole && (!page->ready || page->sourceSerial != input.serial)) {
                blocked = page->pins.load() != 0;
                if (!blocked) erase(*page);
                page = nullptr;
            }
            if (page) {
                if (page->whole || page->size != span)
                    fail(Code::corrupt, "workspace object has inconsistent size: " + object);
                touch(*page);
                hits_.fetch_add(1, std::memory_order_relaxed);
            } else {
                ++misses_;
                if (!stream && (skip || count < span)) {
                    if (!blocked) page = admit(key, span);
                    if (page) {
                        Pin loading(page, lock_);
                        guard.unlock();
                        try { input.read(directory_, object.c_str(), start, page->range.get(), span); }
                        catch (...) {
                            guard.lock();
                            loading.releaseLocked();
                            erase(*page);
                            throw;
                        }
                        guard.lock();
                        page->sourceSerial = input.serial;
                        page->ready = true;
                        loading.releaseLocked();
                    }
                } else if (pages_) {
                    const auto next = pages_->upper_bound(key);
                    count = static_cast<size_t>(std::min(end, next != pages_->end() &&
                        next->first.query().first == object ? next->first.offset : end) - offset);
                } else {
                    count = static_cast<size_t>(end - offset);
                }
            }
            const Pin pin(page, lock_);
            guard.unlock();
            if (page) std::memcpy(dst, page->data() + skip, count);
            else {
                ++direct_;
                input.read(directory_, object.c_str(), offset, dst, count);
            }
            dst += count;
            offset += count;
        }
    }

    static void validate(const std::string& object, uint64_t size) {
        if (!isHash(object) || size > maxFileSize)
            fail(Code::corrupt, "invalid workspace object digest or size: " + object);
    }

    void checkIoCancelled() const {
        if (gitCancelled_ && gitCancelled_->load(std::memory_order_relaxed))
            fail(Code::cancelled, "workspace content read was cancelled");
    }

    template<class Visit>
    void streamLoose(const std::string& digest, uint64_t size, const std::shared_ptr<Source>& file, Visit visit) {
        Validation hash(validation_);
        ObjectBuffer window(ioChunk, &ledger_, &buffers_);
        useSource(digest, file, [&](Source& input) {
            if (dataSize(input.identity) != size) fail(Code::corrupt, "workspace object has unexpected size: " + digest);
            for (uint64_t at = 0; at < size;) {
                checkIoCancelled();
                const auto count = static_cast<size_t>(std::min<uint64_t>(size - at, ioChunk));
                input.read(directory_, digest.c_str(), at, window.get(), count);
                hash.add(window.get(), count);
                visit(at, window.get(), count);
                at += count;
            }
            directory_.verify(digest.c_str(), input.identity, input.file);
        });
        if (!hash.matches(digest)) fail(Code::corrupt, "workspace object has incorrect digest: " + digest);
    }

    // Fragments have no source fallback. Copy BLOB bytes under one catalog
    // snapshot, then release the cursor before hashing or emitting them.
    void loadFragment(const DeltaRange& range, unsigned char* output, LooseStamps* stamps) {
        const auto digest = hexDigest(range.digest);
        bool loose;
        {
            std::lock_guard guard(catalogLock_);
            const auto row = catalog_.lookupFull(digest, range.length);
            if (!row) fail(Code::corrupt, "missing complete workspace delta fragment: " + digest);
            loose = !row->blob;
            if (loose) catalog_.finishLookup(digest, *row);
            else catalog_.withBlob(digest, *row, [&](auto read) { read(0, output, static_cast<size_t>(range.length)); });
        }
        if (loose) {
            const auto file = openData(directory_, digest.c_str(), false, true);
            const LooseStamp stamp(range.digest, file);
            if (dataSize(stamp.identity) != range.length || !singleLink(stamp.identity))
                fail(Code::corrupt, "workspace delta fragment has incorrect size or links: " + digest);
            file.readAt(0, output, static_cast<size_t>(range.length));
            stamp.verify(directory_, digest.c_str(), file);
            if (stamps) stamps->push_back(stamp);
        }
        if (!stamps && !loose) return;
        Validation hash(validation_);
        hash.add(output, static_cast<size_t>(range.length));
        if (!hash.matches(digest)) fail(Code::corrupt, "workspace delta fragment has incorrect digest: " + digest);
    }

    void verifyFragments(const LooseStamps& stamps) {
        for (const auto& stamp : stamps) {
            const auto digest = hexDigest(stamp.digest);
            const auto file = openData(directory_, digest.c_str(), false, true);
            stamp.verify(directory_, digest.c_str(), file);
        }
    }

    bool currentDeltaBase(const DeltaProof& proof) {
        if (proof.loose) {
            verifyIdentity(proof.record.base.digest, proof.loose);
            return true;
        }
        return git_.current(*proof.git, *proof.gitProof) &&
            git_.currentDeltaProtection(storageParent_, proof.record.base, *proof.protection);
    }

    bool currentDelta(const DeltaProof& proof) {
        checkIoCancelled();
        if (catalogVersion() != proof.version || !currentDeltaBase(proof)) return false;
        verifyFragments(proof.fragments);
        return catalogVersion() == proof.version;
    }

    // A concurrent catalog commit need not force another large base pass.
    // Rebind the same descriptor and independently reverify all fragments
    // before moving a private proof to the new catalog version.
    bool rebindDelta(DeltaProof& proof) {
        if (currentDelta(proof)) return true;
        {
            std::lock_guard guard(catalogLock_);
            const auto version = catalog_.version();
            if (version == proof.version) return false;
            const auto& record = proof.record;
            const auto current = catalog_.lookupDelta(record.digest, record.size, &ledger_, &buffers_);
            if (!current || current->seal != record.seal) return false;
            const auto& base = record.base;
            if (base.git) catalog_.lookupExactGit(base, git_.scope());
            else {
                const auto row = catalog_.lookupFull(base.digest, base.size);
                if (!row || row->blob) fail(Code::corrupt, "workspace delta base is no longer registered loose content: " + base.digest);
                catalog_.finishLookup(base.digest, *row);
            }
            proof.version = version;
        }
        proof.fragments.clear();
        ObjectBuffer fragment;
        for (const auto& range : proof.record.ranges) {
            if (range.zero) continue;
            checkIoCancelled();
            if (!fragment.get()) fragment = ObjectBuffer(blobLimit, &ledger_, &buffers_);
            loadFragment(range, fragment.get(), &proof.fragments);
        }
        return currentDelta(proof);
    }

    template<class Visit>
    void streamDelta(DeltaProof& proof, Visit visit, uint64_t warmOffset = 0, size_t warmLength = 0) {
        proof.fragments.clear();
        const auto& record = proof.record;
        const auto& base = record.base;
        {
            std::lock_guard guard(catalogLock_);
            if (base.git) {
                proof.git = catalog_.lookupExactGit(base, git_.scope());
            } else {
                const auto row = catalog_.lookupFull(base.digest, base.size);
                if (!row || row->blob) fail(Code::corrupt, "workspace delta base is not registered loose content: " + base.digest);
                catalog_.finishLookup(base.digest, *row);
            }
        }
        if (base.git) proof.protection = git_.protectDelta(storageParent_, base, gitCancelled_);
        else proof.loose = source(base.digest, base.size, -1);
        Validation hash(validation_);
        ObjectBuffer fragment;
        auto next = record.ranges.begin();
        streamOverlay(record.size, base.visible, [&]() -> const DeltaRange* {
            return next == record.ranges.end() ? nullptr : &*next++;
        }, [&](auto consume) {
            if (proof.git) {
                Validation raw(validation_);
                proof.gitProof = git_.stream(*proof.git, base.digest, buffers_, raw, consume, gitCancelled_, warmOffset, warmLength);
            } else streamLoose(base.digest, base.size, proof.loose, consume);
        }, [&](const DeltaRange& range, auto consume) {
            checkIoCancelled();
            if (range.zero) streamZeros(range.start, range.length, consume);
            else {
                if (!fragment.get()) fragment = ObjectBuffer(blobLimit, &ledger_, &buffers_);
                loadFragment(range, fragment.get(), &proof.fragments);
                consume(range.start, fragment.get(), static_cast<size_t>(range.length));
            }
        }, [&](uint64_t offset, const unsigned char* bytes, size_t count) {
            checkIoCancelled();
            hash.add(bytes, count);
            visit(offset, bytes, count);
        });
        if (!hash.matches(record.digest)) fail(Code::corrupt, "workspace delta has incorrect content digest: " + record.digest);
        if (!rebindDelta(proof)) fail(Code::stale, "workspace delta source changed during verification: " + record.digest);
    }

    std::shared_ptr<DeltaProof> allocateDelta(DeltaRecord record, sqlite3_int64 version) {
        return std::allocate_shared<DeltaProof>(BudgetAllocator<DeltaProof>(ledger_, BudgetClass::io, &buffers_),
                                               version, std::move(record), ledger_, buffers_);
    }

    std::shared_ptr<DeltaProof> replayDelta(const DeltaRecord& record, uint64_t offset, unsigned char* output, size_t length) {
        if (!record.base.git || !pausedGitReads_ || &pausedGitReads_->owner != this) return {};
        auto& results = pausedGitReads_->deltas;
        const auto [first, end] = results.equal_range(PageQuery{record.digest, 0});
        for (auto at = first; at != end;) {
            const auto& result = at->second;
            if (result.proof->record.seal != record.seal || !currentDelta(*result.proof)) {
                at = results.erase(at);
                continue;
            }
            if (!length || (offset >= result.offset && offset - result.offset <= result.length &&
                length <= result.length - (offset - result.offset))) {
                if (length) std::memcpy(output, result.bytes.get() + (offset - result.offset), length);
                return result.proof;
            }
            ++at;
        }
        throw DeltaReadNeeded{record.digest, record.size, offset, length};
    }

    void copyVerifiedDelta(const DeltaProof& proof, uint64_t offset, unsigned char* output, size_t length) {
        const auto& record = proof.record;
        const auto end = offset + length;
        const auto baseEnd = std::min(end, record.base.visible);
        auto firstRange = std::lower_bound(record.ranges.begin(), record.ranges.end(), offset,
            [](const DeltaRange& part, uint64_t at) { return part.start + part.length <= at; });
        // Skip overwritten edges. Interior gaps are covered by one bounded
        // Git window request, not one GET for each uncovered span.
        auto left = offset;
        auto right = baseEnd;
        for (auto at = firstRange; at != record.ranges.end() && at->start <= left && left < right; ++at)
            left = at->start + at->length;
        if (left < right) {
            auto at = std::lower_bound(firstRange, record.ranges.end(), right,
                [](const DeltaRange& part, uint64_t limit) { return part.start < limit; });
            while (at != firstRange && left < right) {
                const auto& part = *--at;
                if (part.start + part.length < right) break;
                right = part.start;
            }
        }
        if (left < right) {
            const auto count = static_cast<size_t>(right - left);
            if (proof.git) {
                Validation raw(validation_);
                git_.read(*proof.git, record.base.digest, left, output + (left - offset), count,
                          buffers_, raw, gitCancelled_, &*proof.gitProof);
            } else {
                useSource(record.base.digest, proof.loose, [&](Source& input) {
                    input.read(directory_, record.base.digest.c_str(), left, output + (left - offset), count);
                });
            }
        }
        if (baseEnd < end) {
            const auto zeroAt = std::max(baseEnd, offset);
            std::memset(output + (zeroAt - offset), 0, static_cast<size_t>(end - zeroAt));
        }
        ObjectBuffer fragment;
        for (auto range = firstRange; range != record.ranges.end() && range->start < end; ++range) {
            const auto first = std::max(range->start, offset), last = std::min(range->start + range->length, end);
            const auto count = static_cast<size_t>(last - first);
            checkIoCancelled();
            if (range->zero) std::memset(output + (first - offset), 0, count);
            else {
                if (!fragment.get()) fragment = ObjectBuffer(blobLimit, &ledger_, &buffers_);
                loadFragment(*range, fragment.get(), nullptr);
                std::memcpy(output + (first - offset), fragment.get() + (first - range->start), count);
            }
        }
    }

    auto findDeltaProof(std::string_view digest) {
        return std::find_if(deltaProofs_.begin(), deltaProofs_.end(), [&](const auto& proof) {
            return proof && proof->record.digest == digest;
        });
    }

    std::shared_ptr<DeltaProof> cachedDelta(std::string_view digest) {
        std::lock_guard guard(deltaLock_);
        auto at = findDeltaProof(digest);
        if (at == deltaProofs_.end()) return {};
        if (at != deltaProofs_.begin()) {
            auto proof = std::move(*at);
            std::move_backward(deltaProofs_.begin(), at, at + 1);
            deltaProofs_.front() = std::move(proof);
        }
        return deltaProofs_.front();
    }

    void retainDelta(const std::shared_ptr<DeltaProof>& proof) {
        std::lock_guard guard(deltaLock_);
        auto at = findDeltaProof(proof->record.digest);
        if (at == deltaProofs_.end()) at = std::prev(at);
        if (at != deltaProofs_.begin()) std::move_backward(deltaProofs_.begin(), at, at + 1);
        deltaProofs_.front() = proof;
    }

    std::shared_ptr<DeltaProof> refreshDeltaProof(std::shared_ptr<DeltaProof> proof) {
        if (!proof || currentDelta(*proof)) return proof;
        if ((pausedGitReads_ && &pausedGitReads_->owner == this) || catalogVersion() == proof->version) return {};
        auto replacement = allocateDelta(proof->record, proof->version);
        replacement->loose = proof->loose;
        replacement->git = proof->git;
        replacement->gitProof = proof->gitProof;
        replacement->protection = proof->protection;
        if (!rebindDelta(*replacement)) return {};
        retainDelta(replacement);
        return replacement;
    }

    std::shared_ptr<DeltaProof> readVerifiedDelta(std::shared_ptr<DeltaProof> proof, uint64_t offset,
                                                  unsigned char* output, size_t length) {
        if (!length) return proof;
        if (auto replayed = replayDelta(proof->record, offset, output, length)) return replayed;
        for (unsigned attempt = 0; attempt < 2; ++attempt) {
            copyVerifiedDelta(*proof, offset, output, length);
            auto current = refreshDeltaProof(proof);
            if (current == proof) return proof;
            if (!current) break;
            proof = std::move(current);
        }
        fail(Code::stale, "workspace delta source changed during read: " + proof->record.digest);
    }

    std::shared_ptr<DeltaProof> readDelta(DeltaRecord record, sqlite3_int64 version,
                                          uint64_t offset, unsigned char* output, size_t length) {
        if (auto replayed = replayDelta(record, offset, output, length)) return replayed;
        if (auto cached = cachedDelta(record.digest); cached && cached->record.seal == record.seal) {
            if (auto proof = refreshDeltaProof(std::move(cached)))
                return readVerifiedDelta(std::move(proof), offset, output, length);
        }
        auto proof = allocateDelta(std::move(record), version);
        const auto visible = proof->record.base.visible;
        streamDelta(*proof, [&](uint64_t at, const unsigned char* bytes, size_t count) {
            const auto first = std::max(offset, at), end = std::min(offset + length, at + count);
            if (first < end) std::memcpy(output + (first - offset), bytes + (first - at), static_cast<size_t>(end - first));
        }, std::min(offset, visible), static_cast<size_t>(offset < visible ? std::min<uint64_t>(length, visible - offset) : 0));
        retainDelta(proof);
        return proof;
    }
public:
    explicit Objects(const std::filesystem::path& directory, size_t budget = defaultCleanBudget, Budget* ledger = nullptr,
                     GitDeltaGrant grant = {}, GitDeltaGrantCharge* decodedGrantCharge = nullptr)
        : ledger_(ledger ? *ledger : ownedBudget_.emplace(defaultBudgetBytes, defaultIoHeadroomBytes, defaultCompletionBytes)),
          directory_(directory),
          storageParent_(directory.parent_path().empty() ? std::filesystem::path(".") : directory.parent_path()),
          catalog_(storageParent_),
          git_(ledger_), budget_(budget), grant_(std::move(grant)),
          sources_(Sources::allocator_type(ledger_, BudgetClass::reclaimable)),
          opened_(std::less<>{}, Opened::allocator_type(ledger_, BudgetClass::reclaimable)),
          wholeFlights_(Keys{}, Flights::allocator_type(ledger_, BudgetClass::io, &buffers_)) {
        if (grant_.pin.empty()) return;
        if (decodedGrantCharge && decodedGrantCharge->ticket) {
            grantMemory_ = std::move(decodedGrantCharge->ticket);
            if (!grantMemory_.tryTransfer(BudgetClass::reclaimable))
                fail(Code::resource, "workspace Git delta grant exceeds the provider budget");
        } else {
            size_t bytes = grant_.blobs.capacity() * sizeof(std::string) + grant_.pin.capacity() + grant_.commit.capacity() + 2;
            for (const auto& oid : grant_.blobs) bytes += oid.capacity() + 1;
            grantMemory_ = ledger_.tryReserve(BudgetClass::reclaimable, bytes);
            if (!grantMemory_) fail(Code::resource, "workspace Git delta grant exceeds the provider budget");
        }
        grantMemory_.commit();
        grantMemory_.setPinned(true);
    }
    CacheStats stats() const {
        const auto [sqliteBytes, sqlitePeakBytes] = [&] {
            std::lock_guard guard(catalogLock_);
            return catalog_.memory();
        }();
        std::lock_guard guard(lock_);
        CacheStats result;
        result.cleanBudgetBytes = budget_;
        result.cleanBytes = cacheBytes_.current.load();
        result.cleanPeakBytes = cacheBytes_.peak.load();
        result.wholeBytes = wholeBytes_;
        result.rangeBytes = rangeBytes_;
        result.cleanHits = hits_.load(std::memory_order_relaxed);
        result.cleanMisses = misses_;
        result.cleanEvictions = evictions_;
        result.directReads = direct_.load();
        result.sharedObjectWaits = sharedWaits_;
        result.retainedObjectLoads = retainedLoads_.load(std::memory_order_relaxed);
        result.validatedObjectBytes = validation_.bytes.load(std::memory_order_relaxed);
        result.validatedObjects = validation_.objects.load(std::memory_order_relaxed);
        result.objectHandles = handles_.current.load();
        result.objectHandlesPeak = handles_.peak.load();
        result.bufferBytes = buffers_.current.load();
        result.bufferPeakBytes = std::max(result.bufferBytes, buffers_.peak.load());
        result.sqliteBytes = sqliteBytes;
        result.sqlitePeakBytes = sqlitePeakBytes;
        result.gitHotHits = gitHotHits_;
        result.gitHotHitBytes = gitHotHitBytes_;
        result.gitHotMisses = gitHotMisses_;
        result.gitHotEvictions = gitHotEvictions_;
        result.gitSharedWaits = gitSharedWaits_;
        result.gitHotBytes = gitCacheBytes_.current.load(std::memory_order_relaxed);
        result.gitHotPeakBytes = gitCacheBytes_.peak.load(std::memory_order_relaxed);
        git_.stats(result);
        return result;
    }
    size_t bytes() const {
        std::lock_guard guard(lock_);
        return wholeBytes_ + rangeBytes_;
    }
    MemoryCounter& buffers() { return buffers_; }

    bool hasGitSources() const { return git_.bound(); }

    bool deferNamespaceGit() const {
        return hasGitSources() && (!pausedGitReads_ || &pausedGitReads_->owner != this);
    }

    template<class Operation>
    auto immediateGit(Operation operation, const std::atomic_bool* cancelled = nullptr) {
        const GitPause resume(nullptr);
        struct RestoreCancellation {
            const std::atomic_bool* previous;
            ~RestoreCancellation() { gitCancelled_ = previous; }
        } cancelScope{std::exchange(gitCancelled_, cancelled)};
        return operation();
    }

    struct IndexProof {
        sqlite3_int64 version;
        std::array<unsigned char, 32> bindings{};
        DiskFile protection{};
        uint64_t protectionBytes = 0;
    };

private:
    struct IndexSource {
        std::optional<DeltaRecord> delta;
        std::optional<GitBlobSource> git;
        bool loose = false;
    };

    IndexSource indexSource(const Entry& entry) {
        const auto& digest = entry.object;
        std::lock_guard guard(catalogLock_);
        catalog_.verifyLocation();
        if (auto full = catalog_.lookupFull(digest, entry.size)) {
            catalog_.finishLookup(digest, *full);
            return {{}, {}, !full->blob};
        }
        if (auto delta = catalog_.lookupDelta(digest, entry.size, &ledger_, &buffers_))
            return {std::move(delta), {}, false};
        if (hasGitSources()) return {{}, catalog_.lookupGit(digest, entry.size, git_.scope()), false};
        return {};
    }

    void appendLooseIndexProof(Sha256& aggregate, const std::string& digest, uint64_t size,
                               const Source* source = nullptr) {
        const auto append = [&](const DiskFile& file) {
            const LooseStamp stamp({}, file);
            if (dataSize(stamp.identity) != size || !singleLink(stamp.identity))
                fail(Code::corrupt, "workspace index loose object has incorrect size or links: " + digest);
            if (source) directory_.verify(digest.c_str(), source->identity, file);
            stamp.verify(directory_, digest.c_str(), file);
            stamp.append(aggregate);
        };
        if (source) append(source->file);
        else append(openData(directory_, digest.c_str(), false, true));
    }

    static void appendIndexTag(Sha256& aggregate, char kind, const std::string& digest) {
        aggregate.add(&kind, 1);
        aggregate.add(digest.data(), digest.size());
    }

    void appendVerifiedDelta(Sha256& aggregate, IndexProof& index, const DeltaProof& proof) {
        const auto& record = proof.record;
        appendIndexTag(aggregate, 'D', record.digest);
        aggregate.add(record.seal.data(), record.seal.size());
        if (record.base.git) {
            GitBatchReader::appendProof(aggregate, record.base.digest, *proof.gitProof);
            git_.appendIndexProtection(aggregate, *proof.protection, index.protection, index.protectionBytes);
        } else appendLooseIndexProof(aggregate, record.base.digest, record.base.size, proof.loose.get());
        for (const auto& fragment : proof.fragments) fragment.append(aggregate);
    }

    void appendCurrentDelta(Sha256& aggregate, const DeltaRecord& record, const DiskFile& protection, uint64_t& cursor) {
        appendIndexTag(aggregate, 'D', record.digest);
        aggregate.add(record.seal.data(), record.seal.size());
        const auto& base = record.base;
        if (base.git) {
            const auto source = [&] {
                std::lock_guard guard(catalogLock_);
                return catalog_.lookupExactGit(base, git_.scope());
            }();
            GitBatchReader::appendProof(aggregate, base.digest, git_.inspect(source));
            git_.appendIndexProtection(aggregate, storageParent_, base, protection, cursor);
        } else appendLooseIndexProof(aggregate, base.digest, base.size);
        for (const auto& range : record.ranges) {
            if (range.zero) continue;
            const auto digest = hexDigest(range.digest);
            const bool loose = [&] {
                std::lock_guard guard(catalogLock_);
                const auto full = catalog_.lookupFull(digest, range.length);
                if (!full) fail(Code::corrupt, "missing complete workspace delta fragment: " + digest);
                catalog_.finishLookup(digest, *full);
                return !full->blob;
            }();
            if (loose) appendLooseIndexProof(aggregate, digest, range.length);
        }
    }

public:
    template<class Allocator>
    IndexProof verifyIndex(const std::map<std::string_view, const Entry*, std::less<std::string_view>, Allocator>& objects) {
        for (unsigned attempt = 0; attempt < 2; ++attempt) {
            IndexProof result{catalogVersion()};
            Sha256 aggregate;
            for (const auto& [_, entry] : objects) {
                validate(entry->object, entry->size);
                auto resolved = indexSource(*entry);
                if (resolved.delta) {
                    const auto proof = readDelta(std::move(*resolved.delta), result.version, 0, nullptr, 0);
                    appendVerifiedDelta(aggregate, result, *proof);
                } else if (resolved.git) {
                    Validation hash(validation_);
                    const auto proof = git_.read(*resolved.git, entry->object, 0, nullptr, 0, buffers_, hash, gitCancelled_);
                    appendIndexTag(aggregate, 'G', entry->object);
                    GitBatchReader::appendProof(aggregate, entry->object, proof);
                } else if (resolved.loose) {
                    const auto pinned = source(entry->object, entry->size, -1);
                    useSource(entry->object, pinned, [&](Source& input) {
                        input.verify(directory_, entry->object, ledger_, buffers_, validation_);
                        appendIndexTag(aggregate, 'L', entry->object);
                        appendLooseIndexProof(aggregate, entry->object, entry->size, &input);
                    });
                } else verify(entry->object, entry->size);
            }
            if (catalogVersion() == result.version) {
                result.bindings = aggregate.finishBytes();
                return result;
            }
        }
        fail(Code::stale, "workspace content catalog changed during index verification");
    }

    template<class Allocator>
    void requireIndexProof(const std::map<std::string_view, const Entry*, std::less<std::string_view>, Allocator>& objects,
                           const IndexProof& proof) {
        if (catalogVersion() != proof.version)
            fail(Code::stale, "workspace content catalog changed before index installation");
        Sha256 aggregate;
        uint64_t cursor = 0;
        for (const auto& [_, entry] : objects) {
            auto resolved = indexSource(*entry);
            if (resolved.delta) {
                appendCurrentDelta(aggregate, *resolved.delta, proof.protection, cursor);
            } else if (resolved.git) {
                appendIndexTag(aggregate, 'G', entry->object);
                GitBatchReader::appendProof(aggregate, entry->object, git_.inspect(*resolved.git));
            } else if (resolved.loose) {
                appendIndexTag(aggregate, 'L', entry->object);
                appendLooseIndexProof(aggregate, entry->object, entry->size);
            }
        }
        if (cursor != proof.protectionBytes || aggregate.finishBytes() != proof.bindings || catalogVersion() != proof.version)
            fail(Code::stale, "workspace content source bindings changed before index installation");
    }

    // Retry a pre-commit filesystem operation on a fresh namespace snapshot
    // after fetching exact Git ranges. Stack unwinding drops its locks before
    // Git starts; the retry rechecks names, revisions and catalog precedence.
    template<class Operation>
    auto outsideNamespaceGit(Operation operation) {
        GitReads reads(*this);
        const auto load = [&](GitReadNeeded& request) {
            ObjectBuffer body(request.length, &ledger_, &buffers_, BudgetClass::io, false);
            Validation hash(validation_);
            const auto proof = git_.read(request.source, std::string(request.key.query().first), request.offset, body.get(),
                request.length, buffers_, hash, gitCancelled_);
            reads.results.emplace(request.key,
                GitReadResult{proof, request.offset, request.length, std::move(body)});
        };
        for (;;) {
            try {
                const GitPause resume(&reads);
                return operation();
            } catch (GitReadNeeded& request) {
                load(request);
            } catch (const DeltaReadNeeded& request) {
                ObjectBuffer body(request.length, &ledger_, &buffers_, BudgetClass::io, false);
                sqlite3_int64 version;
                auto delta = [&] {
                    std::lock_guard guard(catalogLock_);
                    version = catalog_.version();
                    return catalog_.lookupDelta(request.digest, request.size, &ledger_, &buffers_);
                }();
                if (delta) {
                    auto proof = readDelta(std::move(*delta), version, request.offset, body.get(), request.length);
                    reads.deltas.emplace(Key({request.digest, 0}),
                        GitReads::DeltaResult{std::move(proof), request.offset, request.length, std::move(body)});
                }
            }
        }
    }

    void read(const std::string& object, uint64_t size, uint64_t offset, void* dst, size_t length) {
        validate(object, size);
        if (offset > size || length > size - offset)
            fail(Code::corrupt, "workspace object read exceeds its declared extent: " + object);
        auto* output = static_cast<unsigned char*>(dst);
        if (size <= blobLimit) {
            if (!readPausedGit(object, size, offset, output, length))
                readWhole(object, static_cast<size_t>(size), static_cast<size_t>(offset), output, length);
            return;
        }
        if (auto proof = refreshDeltaProof(cachedDelta(object))) {
            if (size != proof->record.size) fail(Code::corrupt, "workspace delta has inconsistent size: " + object);
            readVerifiedDelta(std::move(proof), offset, output, length);
            return;
        }
        if (readPausedGit(object, size, offset, output, length)) return;
        sqlite3_int64 looseVersion;
        std::optional<GitBlobSource> git;
        std::optional<DeltaRecord> delta;
        {
            std::lock_guard catalogGuard(catalogLock_);
            looseVersion = catalog_.version();
            bool current = false;
            {
                std::lock_guard guard(lock_);
                const auto opened = opened_.find(object);
                current = opened != opened_.end() && opened->second->second->catalogVersion == looseVersion;
            }
            if (!current) {
                delta = catalog_.lookupDelta(object, size, &ledger_, &buffers_);
                auto entry = delta ? std::optional<ContentCatalog::Entry>() : catalog_.lookupFull(object, size);
                if (!delta && !entry) {
                    git = catalog_.lookupGit(object, size, git_.scope());
                    if (!git) {
                        delta = catalog_.lookupDelta(object, size, &ledger_, &buffers_);
                        if (!delta) entry = catalog_.lookupFull(object, size);
                    }
                }
                if (entry) {
                    if (entry->size != size || entry->blob)
                        fail(Code::corrupt, "workspace object has inconsistent size: " + object);
                    catalog_.finishLookup(object, *entry);
                } else if (!git && !delta) fail(Code::corrupt, "missing workspace catalog object: " + object);
            }
        }
        if (delta) {
            readDelta(std::move(*delta), looseVersion, offset, output, length);
            return;
        }
        if (git) {
            {
                std::lock_guard guard(lock_);
                if (length) ++misses_;
            }
            if (length) ++direct_;
            Validation hash(validation_);
            git_.read(*git, object, offset, output, length, buffers_, hash, gitCancelled_);
            return;
        }
        useSource(object, source(object, size, looseVersion), [&](Source& input) {
            const bool direct = length && (length >= ioChunk || length == size);
            if (input.verify(directory_, object, ledger_, buffers_, validation_, direct ? offset : 0, direct ? output : nullptr,
                             direct ? length : 0) && direct) {
                std::lock_guard guard(lock_);
                ++misses_;
                ++direct_;
            } else if (length) {
                loose(input, object, size, offset, output, length);
            }
        });
    }
    void verify(const std::string& object, uint64_t size) { read(object, size, 0, nullptr, 0); }

    // Optional COW compaction must never load bytes just to see whether it can
    // drop a private block. A later read still validates the source it uses.
    bool cachedEquals(const std::string& object, uint64_t size, uint64_t offset, const void* bytes, size_t length) {
        if (!length) return true;
        const auto start = size <= blobLimit ? 0 : offset - offset % ioChunk;
        const auto skip = static_cast<size_t>(offset - start);
        try {
            std::unique_lock guard(lock_);
            auto* page = cached({object, start});
            if (!page || !page->ready || page->isGit() || skip >= page->size || length > page->size - skip ||
                (page->whole && page->size != size) ||
                std::memcmp(page->data() + skip, bytes, length) != 0) return false;
            auto version = page->wholeVersion;
            std::shared_ptr<Source> input;
            if (page->sourceSerial) {
                const auto found = opened_.find(object);
                if (found == opened_.end()) return false;
                input = found->second->second;
                if (input->size != size || input->serial != page->sourceSerial ||
                    (!page->whole && !input->verified.load(std::memory_order_acquire))) return false;
                if (page->whole && version != input->catalogVersion) return false;
                version = input->catalogVersion;
            }
            // Only the result of the comparison and the source identity
            // cross the unlock. Do not keep a Page* across a catalog change.
            touch(*page);
            guard.unlock();
            if (version != catalogVersion()) return false;
            verifyIdentity(object, input);
            return true;
        } catch (const Error& error) {
            if (error.code != Code::corrupt && error.code != Code::io) throw;
            return false;
        }
    }

    struct FrozenInput {
        const std::string& object;
        uint64_t size, visible;
    };

private:
    bool looseNameExists(const std::string& digest) const {
#ifdef _WIN32
        if (GetFileAttributesW((directory_.path / digest).c_str()) != INVALID_FILE_ATTRIBUTES) return true;
        const auto error = GetLastError();
        if (error == ERROR_FILE_NOT_FOUND) return false;
        systemFailure("checking loose workspace object name", error);
#else
        DiskIdentity identity{};
        if (interrupted([&] { return fstatat(directory_.get(), digest.c_str(), &identity, AT_SYMLINK_NOFOLLOW); }) == 0) return true;
        if (errno == ENOENT) return false;
        systemFailure("checking loose workspace object name");
#endif
    }

    // The caller's fence is held on success. Existing winners are always
    // authenticated outside it before a fresh admission.
    template<class Admit, class Release>
    void reuseWinner(const std::string& digest, uint64_t size, Admit admit, Release release) {
        release();
        sqlite3_int64 version;
        std::optional<DeltaRecord> delta;
        bool loose = false;
        {
            std::lock_guard guard(catalogLock_);
            version = catalog_.version();
            delta = catalog_.lookupDelta(digest, size, &ledger_, &buffers_);
            if (!delta) {
                const auto row = catalog_.lookupFull(digest, size);
                if (!row) fail(Code::stale, "workspace object winner disappeared before checkpoint: " + digest);
                loose = !row->blob;
                catalog_.finishLookup(digest, *row);
            }
        }
        std::shared_ptr<DeltaProof> proof;
        std::shared_ptr<Source> full;
        if (delta) {
            proof = readDelta(std::move(*delta), version, 0, nullptr, 0);
            version = proof->version;
        } else {
            if (loose) full = source(digest, size, -1);
            verify(digest, size);
        }
        admit();
        if (proof && !currentDelta(*proof))
            fail(Code::stale, "workspace delta winner changed before checkpoint: " + digest);
        if (full) verifyIdentity(digest, full);
        std::lock_guard guard(catalogLock_);
        if (catalog_.version() != version || !catalog_.lookupWinner(digest, size))
            fail(Code::stale, "workspace object winner changed before checkpoint: " + digest);
    }

    template<class Admit, class Release>
    void registerLoose(const std::string& digest, uint64_t size, DurableFile* output,
                       Admit admit, Release release, const DiskIdentity* cloned = nullptr) {
        bool named = output == nullptr;
        if (output) {
            bool hasWinner;
            {
                std::lock_guard guard(catalogLock_);
                hasWinner = catalog_.lookupWinner(digest, size).has_value();
            }
            if (hasWinner) {
                reuseWinner(digest, size, admit, release);
                return;
            }
            output->preparePublish();
            admit();
            {
                std::lock_guard guard(catalogLock_);
                if (catalog_.insertLoose(digest, size, [&] {
                    if (cloned) output->verify(*cloned);
                    if (output->installPrepared(std::filesystem::u8path(digest))) return true;
                    named = true;
                    return false;
                })) return;
            }
            if (!named) {
                reuseWinner(digest, size, admit, release);
                return;
            }
        }
        release();
        auto existing = source(digest, size, -1);
        useSource(digest, existing, [&](Source& pinned) {
            pinned.verify(directory_, digest, ledger_, buffers_, validation_);
        });
        admit();
        {
            std::lock_guard guard(catalogLock_);
            if (catalog_.insertLoose(digest, size, [&] {
                directory_.verify(digest.c_str(), existing->identity, existing->file);
#ifndef _WIN32
                directory_.sync();
                existing->file.syncDisk();
#endif
                return true;
            })) return;
        }
        reuseWinner(digest, size, admit, release);
    }

    template<class Stream, class Patch, class Admit, class Release>
    std::string writeFull(uint64_t size, Stream stream, Patch patch, const FrozenInput* input,
                          const std::shared_ptr<Source>& sourceFile, const CheckpointControl& control,
                          Admit admit, Release release) {
        checkCancelled(control);
        std::optional<DurableFile> output;
        CloneEvent event{CloneOutcome::ineligible, 0, 0, false};
        if (sourceFile) {
            verifyIdentity(input->object, sourceFile);
            output.emplace(directory_, true);
            event = output->cloneFrom(sourceFile->file, sourceFile->identity, input->visible, control);
            if (event.outcome == CloneOutcome::cloned) {
                const auto [sourceVolume, sourceId] = cloneIdentity(sourceFile->identity);
                const auto [targetVolume, targetId] = cloneIdentity(output->disk().identity());
                if (sourceVolume == targetVolume && sourceId == targetId)
                    fail(Code::corrupt, "workspace clone target is not private");
                event.sourceVolume = sourceVolume;
                event.sourceFile = sourceId;
                event.targetVolume = targetVolume;
                event.targetFile = targetId;
            }
            observeClone(control, event);
            if (event.outcome == CloneOutcome::failed || event.outcome == CloneOutcome::cancelled)
                systemFailure(("cloning workspace object " + input->object).c_str(), event.systemError);
            checkCancelled(control);
            verifyIdentity(input->object, sourceFile);
        }

        Sha256 hash;
        std::optional<DiskIdentity> cloneVersion;
        if (event.outcome == CloneOutcome::cloned) {
            const auto& disk = output->disk();
            const auto kept = std::min(event.bytes, input->visible);
            // A whole-file clone may have cloned an old tail. Discard it
            // before extending, including when the final size is unchanged.
            if (event.bytes != kept) disk.resize(kept);
            if (kept != size) disk.resize(size);
            ObjectBuffer window(ioChunk, &ledger_, &buffers_);
            const auto chunks = [&](uint64_t offset, uint64_t end, auto visit) {
                while (offset < end) {
                    checkCancelled(control);
                    const auto count = static_cast<size_t>(std::min<uint64_t>(end - offset, ioChunk));
                    visit(offset, window.get(), count);
                    offset += count;
                }
            };
            chunks(kept, input->visible, [&](uint64_t offset, unsigned char* data, size_t count) {
                sourceFile->read(directory_, input->object.c_str(), offset, data, count);
                disk.writeAt(offset, data, count);
            });
            patch(disk);
            cloneVersion = disk.identity();
            if (dataSize(*cloneVersion) != size || !singleLink(*cloneVersion))
                fail(Code::corrupt, "workspace clone target has incorrect size or links");
            chunks(0, size, [&](uint64_t offset, unsigned char* data, size_t count) {
                disk.readAt(offset, data, count);
                hash.add(data, count);
            });
            Sha256 expected;
            stream([&](uint64_t, const unsigned char* data, size_t count) { expected.add(data, count); });
            auto id = hash.finish();
            if (!digestMatches(expected.finishBytes(), id))
                fail(Code::corrupt, "workspace clone did not match the logical file: " + id);
            event.outcome = CloneOutcome::verified;
            event.digest = id;
            observeClone(control, event);
            registerLoose(id, size, &*output, admit, release, &*cloneVersion);
            return id;
        }

        // Never write into an unsuccessful partial clone attempt.
        output.emplace(directory_);
        stream([&](uint64_t, const unsigned char* bytes, size_t count) {
            checkCancelled(control);
            hash.add(bytes, count);
            output->write(bytes, count);
        });
        auto id = hash.finish();
        if (sourceFile) {
            event.outcome = CloneOutcome::verified;
            event.digest = id;
            observeClone(control, event);
        }
        registerLoose(id, size, &*output, admit, release);
        return id;
    }

    template<class Admit, class Release>
    std::string writeBlob(const unsigned char* bytes, size_t size, Admit admit, Release release) {
        Sha256 hash;
        if (size) hash.add(bytes, size);
        auto id = hash.finish();
        admit();
        {
            std::lock_guard guard(catalogLock_);
            if (catalog_.insert(id, size, size ? bytes : reinterpret_cast<const unsigned char*>(""))) return id;
        }
        reuseWinner(id, size, admit, release);
        return id;
    }

public:
    // Ordinary full-object producers never choose a D1 representation.
    template<class Read>
    std::string persist(uint64_t size, Read read) {
        if (size > maxFileSize) fail(Code::corrupt, "workspace object exceeds the maximum size");
        if (size <= blobLimit) {
            const ObjectBuffer data(static_cast<size_t>(size), &ledger_, &buffers_);
            if (size) read(0, data.get(), static_cast<size_t>(size));
            return writeBlob(data.get(), static_cast<size_t>(size), [] {}, [] {});
        }
        return writeFull(size, [&](auto visit) {
            ObjectBuffer window(ioChunk, &ledger_, &buffers_);
            for (uint64_t at = 0; at < size;) {
                const auto count = static_cast<size_t>(std::min<uint64_t>(size - at, ioChunk));
                read(at, window.get(), count);
                visit(at, window.get(), count);
                at += count;
            }
        }, [](const DiskFile&) {}, nullptr, {}, {}, [] {}, [] {});
    }

    template<class Next, class ReadPatch, class Check, class Owner, class Release>
    std::string persistFrozen(uint64_t size, const FrozenInput& input, Next edits, ReadPatch readPatch,
                              Check check, const CheckpointControl& control, Owner owner, Release release) {
        if (size > maxFileSize) fail(Code::corrupt, "workspace object exceeds the maximum size");
        checkCancelled(control);
        if (size <= blobLimit) {
            const ObjectBuffer data(static_cast<size_t>(size), &ledger_, &buffers_);
            const auto visible = static_cast<size_t>(std::min(input.visible, size));
            bool usesGit = false;
            if (visible) {
                if (hasGitSources()) {
                    std::lock_guard guard(catalogLock_);
                    const auto delta = input.size > blobLimit ?
                        catalog_.lookupDelta(input.object, input.size, &ledger_, &buffers_) : std::optional<DeltaRecord>();
                    usesGit = delta ? delta->base.git : catalog_.lookupGit(input.object, input.size, git_.scope()).has_value();
                }
                read(input.object, input.size, 0, data.get(), visible);
            }
            if (visible < size) std::memset(data.get() + visible, 0, static_cast<size_t>(size - visible));
            while (const auto edit = edits()) {
                checkCancelled(control);
                readPatch(edit->start, data.get() + edit->start, static_cast<size_t>(edit->length));
            }
            check();
            return writeBlob(data.get(), static_cast<size_t>(size), [&] {
                checkCancelled(control);
                owner(usesGit);
                checkCancelled(control);
            }, release);
        }
        std::shared_ptr<DeltaProof> previous;
        std::shared_ptr<Source> loose;
        std::optional<sqlite3_int64> looseId;
        std::optional<GitBlobSource> git;
        sqlite3_int64 version = -1;
        if (input.visible && input.size > blobLimit) {
            validate(input.object, input.size);
            std::optional<DeltaRecord> record;
            {
                std::lock_guard guard(catalogLock_);
                version = catalog_.version();
                auto entry = catalog_.lookupRead(input.object, input.size, &ledger_, &buffers_, git_.scope());
                if (entry.object) {
                    if (entry.object->blob) fail(Code::corrupt, "large workspace base has a BLOB row: " + input.object);
                    catalog_.finishLookup(input.object, *entry.object);
                    looseId = entry.object->id;
                } else if (entry.delta) record = std::move(entry.delta);
                else if (entry.git) git = entry.git;
                else fail(Code::corrupt, "missing workspace checkpoint base: " + input.object);
            }
            if (looseId) loose = source(input.object, input.size, -1);
            if (record) previous = allocateDelta(std::move(*record), version);
        }
        const bool usesGit = git || (previous && previous->record.base.git) ||
            (input.visible && input.size <= blobLimit && hasGitSources() && gitSource(input.object, input.size).has_value());
        std::optional<GitBatchReader::Proof> gitProof;
        std::optional<GitBatchReader::DeltaProtection> protection;
        std::optional<DeltaBase> base;
        const auto ownsGit = [&](std::string_view oid) {
            return !grant_.pin.empty() && std::binary_search(grant_.blobs.begin(), grant_.blobs.end(), oid,
                [](std::string_view first, std::string_view second) { return first < second; });
        };
        if (size <= deltaMaxInteger && input.visible && input.size > blobLimit && input.size <= deltaMaxInteger) {
            if (previous) {
                base = previous->record.base;
                base->visible = std::min({base->visible, input.visible, size});
            } else if (loose) {
                base = DeltaBase{false, input.object, input.size, std::min(input.visible, size), {}, {}, {}};
            } else if (git && ownsGit(git->oid())) {
                base = DeltaBase{true, input.object, input.size, std::min(input.visible, size),
                                 grant_.pin, grant_.commit, std::string(git->oid())};
                {
                    std::lock_guard guard(catalogLock_);
                    git = catalog_.lookupExactGit(*base, git_.scope());
                }
                protection = git_.protectDelta(storageParent_, *base, gitCancelled_, true);
            }
        }
        const auto admit = [&] {
            checkCancelled(control);
            // Rebinding can read fragments, so run it before obtaining the
            // namespace fence. Recheck stamps again after owner has waited
            // for that fence and potentially refreshed its rules.
            if (previous && !rebindDelta(*previous))
                fail(Code::stale, "workspace checkpoint delta base changed: " + input.object);
            owner(usesGit);
            checkCancelled(control);
            if (previous && !currentDelta(*previous))
                fail(Code::stale, "workspace checkpoint delta base changed at admission: " + input.object);
            if (gitProof && (!git_.current(*git, *gitProof) ||
                (protection && !git_.currentDeltaProtection(storageParent_, *base, *protection, true))))
                fail(Code::stale, "workspace checkpoint Git base changed: " + input.object);
            if (looseId) {
                verifyIdentity(input.object, loose);
                std::lock_guard guard(catalogLock_);
                const auto row = catalog_.lookupFull(input.object, input.size);
                if (!row || row->blob || row->id != *looseId)
                    fail(Code::corrupt, "workspace checkpoint loose base registration changed: " + input.object);
                catalog_.finishLookup(input.object, *row);
            }
        };
        const auto overlay = [&](auto visit) {
            ObjectBuffer data;
            streamOverlay(size, input.visible, edits, [&](auto consume) {
                if (previous) streamDelta(*previous, consume);
                else if (loose) streamLoose(input.object, input.size, loose, consume);
                else if (git) {
                    Validation raw(validation_);
                    gitProof = git_.stream(*git, input.object, buffers_, raw, consume, gitCancelled_);
                } else {
                    ObjectBuffer body(static_cast<size_t>(input.size), &ledger_, &buffers_);
                    read(input.object, input.size, 0, body.get(), static_cast<size_t>(input.size));
                    consume(0, body.get(), static_cast<size_t>(input.size));
                }
            }, [&](const DeltaEdit& edit, auto consume) {
                if (!data.get()) data = ObjectBuffer(ioChunk, &ledger_, &buffers_);
                const auto end = edit.start + edit.length;
                for (auto at = edit.start; at < end;) {
                    checkCancelled(control);
                    const auto count = static_cast<size_t>(std::min<uint64_t>(end - at, ioChunk));
                    readPatch(at, data.get(), count);
                    consume(at, data.get(), count);
                    at += count;
                }
            }, [&](uint64_t at, const unsigned char* bytes, size_t count) {
                check();
                visit(at, bytes, count);
            });
        };
        if (base && base->visible) {
            auto plans = composeDeltaRanges(previous ? &previous->record : nullptr, input.visible, size,
                                            edits, &ledger_, &buffers_);
            if (plans) {
                // Fixed working-set limit, independent of file size. Score
                // only new unique full fragments plus the encoded descriptor.
                const auto costLimit = size / 2;
                struct PreparedBody {
                    uint64_t size = 0;
                    ObjectBuffer bytes;
                    bool queued = false;
                };
                using FragmentKey = std::array<unsigned char, 32>;
                using Body = std::pair<const FragmentKey, PreparedBody>;
                using Bodies = std::map<FragmentKey, PreparedBody, std::less<>, BudgetAllocator<Body>>;
                Bodies bodies(std::less<>{}, BudgetAllocator<Body>(ledger_, BudgetClass::io, &buffers_));
                LooseStamps fragmentStamps{LooseStamps::allocator_type(ledger_, BudgetClass::io, &buffers_)};
                DeltaRecord record{"", size, *base, DeltaRanges(deltaAllocator<DeltaRange>(&ledger_, &buffers_)), ""};
                record.ranges.reserve(plans->size());
                const auto addZero = [&](uint64_t start, uint64_t length) {
                    if (start >= base->visible) return;
                    length = std::min(length, base->visible - start);
                    if (!record.ranges.empty() && record.ranges.back().zero &&
                        record.ranges.back().start + record.ranges.back().length == start)
                        record.ranges.back().length += length;
                    else record.ranges.push_back({start, length, true, {}});
                };
                size_t stagedBytes = 0, newBodies = 0;
                auto next = edits;
                auto edit = next();
                size_t old = 0;
                const DeltaRange* lastLoaded = nullptr;
                ObjectBuffer oldBytes;
                bool full = false;
                for (const auto& item : *plans) {
                    checkCancelled(control);
                    check();
                    if (item.zero) addZero(item.start, item.length);
                    else if (item.reuse) record.ranges.push_back(*item.reuse);
                    else {
                        ObjectBuffer fragment(static_cast<size_t>(item.length), &ledger_, &buffers_);
                        const auto end = item.start + item.length;
                        for (auto at = item.start; at < end;) {
                            while (edit && edit->start + edit->length <= at) edit = next();
                            if (edit && edit->start <= at) {
                                const auto last = std::min(end, edit->start + edit->length);
                                readPatch(at, fragment.get() + (at - item.start), static_cast<size_t>(last - at));
                                at = last;
                            } else {
                                // Normalization can split or merge an old
                                // replacement; no proposed fragment contains
                                // bytes from the ordinary base prefix.
                                if (!previous) fail(Code::corrupt, "workspace delta plan has no frozen edit");
                                const auto& ranges = previous->record.ranges;
                                while (old < ranges.size() && ranges[old].start + ranges[old].length <= at) ++old;
                                if (old == ranges.size() || ranges[old].start > at || ranges[old].zero)
                                    fail(Code::corrupt, "workspace delta plan has no prior data range");
                                const auto& part = ranges[old];
                                auto last = std::min(end, part.start + part.length);
                                if (edit) last = std::min(last, edit->start);
                                if (lastLoaded != &part) {
                                    if (!oldBytes.get()) oldBytes = ObjectBuffer(blobLimit, &ledger_, &buffers_);
                                    loadFragment(part, oldBytes.get(), &fragmentStamps);
                                    lastLoaded = &part;
                                }
                                std::memcpy(fragment.get() + (at - item.start), oldBytes.get() + (at - part.start),
                                            static_cast<size_t>(last - at));
                                at = last;
                            }
                        }
                        if (std::all_of(fragment.get(), fragment.get() + item.length,
                                         [](unsigned char value) { return value == 0; })) {
                            addZero(item.start, item.length);
                        } else {
                            Sha256 hash;
                            hash.add(fragment.get(), static_cast<size_t>(item.length));
                            const auto value = hash.finishBytes();
                            auto& range = record.ranges.emplace_back(DeltaRange{item.start, item.length, false, value});
                            auto [at, inserted] = bodies.try_emplace(value);
                            if (!inserted && at->second.size != range.length)
                                fail(Code::corrupt, "workspace delta fragments with one digest have different sizes");
                            if (inserted) {
                                at->second.size = item.length;
                                bool exists;
                                {
                                    std::lock_guard guard(catalogLock_);
                                    exists = catalog_.lookupWinner(hexDigest(value), item.length).has_value();
                                }
                                if (exists) loadFragment(range, fragment.get(), &fragmentStamps);
                                else {
                                    if (item.length > deltaMaxStagedBytes - stagedBytes) { full = true; break; }
                                    stagedBytes += static_cast<size_t>(item.length);
                                    ++newBodies;
                                    at->second.bytes = std::move(fragment);
                                }
                            }
                        }
                    }
                    if (512 + record.ranges.size() * deltaRecordBytes + stagedBytes + 96 * newBodies >= costLimit) {
                        full = true;
                        break;
                    }
                }
                if (!full) {
                    oldBytes = {};
                    Sha256 hash;
                    overlay([&](uint64_t, const unsigned char* bytes, size_t count) { hash.add(bytes, count); });
                    record.digest = hash.finish();
                    if (previous && record.digest == input.object) {
                        admit();
                        return record.digest;
                    }
                    if (record.digest == base->digest) {
                        if (size != base->size)
                            fail(Code::corrupt, "workspace checkpoint base digest has inconsistent length: " + record.digest);
                        if (!base->git) {
                            admit();
                            return record.digest;
                        }
                        const auto hasWinner = [&] {
                            std::lock_guard guard(catalogLock_);
                            return catalog_.lookupWinner(record.digest, size).has_value();
                        };
                        if (hasWinner()) {
                            reuseWinner(record.digest, size, admit, release);
                            return record.digest;
                        }
                        if (ownsGit(base->oid)) {
                            // Returning a bare Git digest cannot carry the
                            // previous delta's protection into this team's history.
                            auto own = *base;
                            own.pin = grant_.pin;
                            own.commit = grant_.commit;
                            const auto ownProtection = git_.protectDelta(storageParent_, own, gitCancelled_, true);
                            admit();
                            if (!git_.currentDeltaProtection(storageParent_, own, ownProtection, true))
                                fail(Code::stale, "workspace Git grant changed at checkpoint admission: " + record.digest);
                            if (hasWinner()) reuseWinner(record.digest, size, admit, release);
                            else {
                                std::lock_guard guard(catalogLock_);
                                catalog_.lookupExactGit(own, git_.scope());
                            }
                            return record.digest;
                        }
                        // No self-delta and no borrowed pin: the full writer
                        // below installs independent content or reuses a durable winner.
                        full = true;
                    }
                }
                if (!full) {
                    using Fragment = ContentCatalog::DeltaFragment;
                    using Fragments = std::vector<Fragment, BudgetAllocator<Fragment>>;
                    Fragments staged{BudgetAllocator<Fragment>(ledger_, BudgetClass::io, &buffers_)};
                    for (const auto& range : record.ranges) {
                        if (range.zero) continue;
                        const auto at = bodies.find(range.digest);
                        if (at == bodies.end() || !at->second.bytes.get() || at->second.queued) continue;
                        staged.push_back({&range, at->second.bytes.get()});
                        at->second.queued = true;
                    }
                    if (const auto fresh = catalogVersion(); fresh != version) {
                        // A different producer may have committed while the
                        // base was being hashed. Revalidate any fragment
                        // without staged bytes against that observed catalog.
                        version = fresh;
                        fragmentStamps.clear();
                        ObjectBuffer current;
                        for (const auto& range : record.ranges) {
                            if (range.zero) continue;
                            const auto at = bodies.find(range.digest);
                            if (at != bodies.end() && at->second.bytes.get()) continue;
                            checkCancelled(control);
                            if (!current.get()) current = ObjectBuffer(blobLimit, &ledger_, &buffers_);
                            loadFragment(range, current.get(), &fragmentStamps);
                        }
                    }
                    admit();
                    verifyFragments(fragmentStamps);
                    const auto result = [&] {
                        std::lock_guard guard(catalogLock_);
                        return catalog_.insertDelta(record, staged.data(), staged.size(), git_.scope(), version,
                            previous ? &previous->record : nullptr, [&] { return looseNameExists(record.digest); }, [&] {
                                checkCancelled(control);
#ifdef OMP_WORKSPACE_CLONE_TEST
                                if (deltaCheckpointFaultForTest) deltaCheckpointFaultForTest(false);
#endif
                            });
                    }();
                    switch (result) {
                        case ContentCatalog::DeltaInsert::installed:
#ifdef OMP_WORKSPACE_CLONE_TEST
                            if (deltaCheckpointFaultForTest) deltaCheckpointFaultForTest(true);
#endif
                            checkCancelled(control);
                            break;
                        case ContentCatalog::DeltaInsert::winner: reuseWinner(record.digest, size, admit, release); break;
                        case ContentCatalog::DeltaInsert::loose: registerLoose(record.digest, size, nullptr, admit, release); break;
                        case ContentCatalog::DeltaInsert::stale:
                            fail(Code::stale, "workspace delta inputs changed before admission: " + record.digest);
                    }
                    return record.digest;
                }
            }
        }
        return writeFull(size, overlay, [&](const DiskFile& disk) {
            auto next = edits;
            ObjectBuffer data;
            while (const auto edit = next()) {
                if (!data.get()) data = ObjectBuffer(ioChunk, &ledger_, &buffers_);
                const auto end = edit->start + edit->length;
                for (auto offset = edit->start; offset < end;) {
                    checkCancelled(control);
                    const auto count = static_cast<size_t>(std::min<uint64_t>(end - offset, ioChunk));
                    readPatch(offset, data.get(), count);
                    disk.writeAt(offset, data.get(), count);
                    offset += count;
                }
            }
        }, &input, loose, control, admit, release);
    }
};

} // namespace workspace::detail
