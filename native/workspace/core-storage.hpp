#pragma once

#include "core.hpp"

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
        if (limit != SIZE_MAX && count > (limit - current) / sizeof(T)) throw CacheFull{};
        auto* result = std::allocator<T>{}.allocate(count);
        counter->add(count * sizeof(T));
        return result;
    }
    void deallocate(T* memory, size_t count) noexcept {
        std::allocator<T>{}.deallocate(memory, count);
        counter->subtract(count * sizeof(T));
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

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <bcrypt.h>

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
        LARGE_INTEGER position;
        position.QuadPart = static_cast<LONGLONG>(offset);
        if (!SetFilePointerEx(file_, position, nullptr, FILE_BEGIN)) systemFailure("seeking workspace data");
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
            if (!WriteFile(file_, ptr, count, &got, nullptr) || !got) systemFailure("writing workspace data");
            length -= got;
            ptr += got;
        }
    }
};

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

class DurableFile {
    const StoreDirectory& directory_;
    std::filesystem::path path_;
    DiskFile file_;
    bool published_ = false;
    static HANDLE create(const std::filesystem::path& directory, std::filesystem::path& path) {
        static std::atomic_uint64_t next{0};
        for (;;) {
            path = directory / (".pending-" + std::to_string(GetCurrentProcessId()) + "-" +
                                std::to_string(next.fetch_add(1, std::memory_order_relaxed)));
            const auto handle = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW,
                                            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_WRITE_THROUGH, nullptr);
            if (handle != INVALID_HANDLE_VALUE) return handle;
            const auto error = GetLastError();
            if (error != ERROR_FILE_EXISTS && error != ERROR_ALREADY_EXISTS)
                systemFailure("creating workspace temporary file", error);
        }
    }
public:
    explicit DurableFile(const StoreDirectory& directory) : directory_(directory), file_(create(directory.path, path_)) {}
    ~DurableFile() {
        file_.close();
        if (!published_) DeleteFileW(path_.c_str());
    }
    void write(const void* data, size_t length) const { file_.write(data, length); }
    bool publish(const std::filesystem::path& path, bool replace = false) {
        const auto destination = directory_.path / path;
        if (!replace && GetFileAttributesW(destination.c_str()) != INVALID_FILE_ATTRIBUTES) return false;
        file_.sync();
        file_.close();
        if (!MoveFileExW(path_.c_str(), destination.c_str(), MOVEFILE_WRITE_THROUGH | (replace ? MOVEFILE_REPLACE_EXISTING : 0))) {
            const auto error = GetLastError();
            if (!replace && (error == ERROR_ALREADY_EXISTS || error == ERROR_FILE_EXISTS)) return false;
            systemFailure("publishing workspace data", error);
        }
        published_ = true;
        return true;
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

        void hashRange(const char* name, Validation& hash, uint64_t offset, uint64_t end, MemoryCounter& buffers) const {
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
        bool verify(const StoreDirectory& directory, const std::string& object, MemoryCounter& buffers,
                    ValidationCounts& counts, uint64_t offset = 0, void* dst = nullptr, size_t length = 0) {
            if (!verified.load(std::memory_order_acquire)) {
                std::lock_guard guard(lock);
                if (!verified.load(std::memory_order_relaxed)) {
                    if (verificationError) std::rethrow_exception(verificationError);
                    try {
                        if (dataSize(identity) != size) fail(Code::corrupt, "workspace object has unexpected size: " + object);
                        Validation hash(counts);
                        if (offset) hashRange(object.c_str(), hash, 0, offset, buffers);
                        if (length) {
                            readBytes(object.c_str(), offset, dst, length);
                            hash.add(dst, length);
                        }
                        if (offset + length < size) hashRange(object.c_str(), hash, offset + length, size, buffers);
                        if (!hash.matches(object)) fail(Code::corrupt, "workspace object has incorrect digest: " + object);
                        directory.verify(object.c_str(), identity, file);
                        verified.store(true, std::memory_order_release);
                        return true;
                    } catch (const Error&) {
                        verificationError = std::current_exception();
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
    // allocate_shared rebinds to the platform's actual object/control block
    // type. Measure that request without keeping allocator state past creation.
    inline static thread_local size_t wholeAllocated_ = 0;
    template<class T>
    struct WholeAllocator {
        using value_type = T;
        WholeAllocator() = default;
        template<class U> WholeAllocator(const WholeAllocator<U>&) noexcept {}
        template<class U> bool operator==(const WholeAllocator<U>&) const noexcept { return true; }
        template<class U> bool operator!=(const WholeAllocator<U>&) const noexcept { return false; }
        T* allocate(size_t n) {
            auto* memory = std::allocator<T>{}.allocate(n);
            wholeAllocated_ += n * sizeof(T);
            return memory;
        }
        void deallocate(T* memory, size_t n) noexcept { std::allocator<T>{}.deallocate(memory, n); }
    };
    struct WholeBytes {
        const std::unique_ptr<unsigned char[]> bytes;
        const size_t offset;
        size_t allocation;
        MemoryCharge buffer;

        WholeBytes(MemoryCounter& buffers, size_t size, std::unique_ptr<unsigned char[]> bytes, size_t offset)
            : bytes(std::move(bytes)), offset(offset), allocation(size + offset), buffer(buffers, allocation) {}
        unsigned char* writeData() { return bytes.get() + offset; }
        const unsigned char* data() const { return bytes.get() + offset; }
    };
    enum class WholeOrigin { unchecked, unresolved, missing, retained, blob, loose };
    struct WholeFlight {
        WholeFlight(size_t size, MemoryCounter& buffers) : size(size), compressed(buffers) {}
        const size_t size;
        sqlite3_int64 version = -1;
        sqlite3_int64 rowId = 0;
        uint64_t rowSize = 0;
        WholeOrigin origin = WholeOrigin::unchecked;
        MemoryCharge compressed;
        std::optional<RetainedSource> retained;
        std::shared_ptr<Source> loose;
        std::shared_ptr<WholeBytes> payload;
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
        uint64_t sourceSerial = 0;
        sqlite3_int64 wholeVersion = -1;
        const MemoryCharge charge;
        const std::shared_ptr<WholeBytes> whole;
        const std::unique_ptr<unsigned char[]> range;

        Page(size_t count, MemoryCounter& cache, size_t budget, const std::shared_ptr<WholeBytes>& payload = {})
            : size(count), charge(cache, reserve(payload ? payload->allocation : count, cache, budget)),
              whole(payload), range(payload ? nullptr : new unsigned char[count]) {
            if (payload) payload->buffer.resize(0);
        }
        const unsigned char* data() const { return whole ? whole->data() : range.get(); }

        static size_t reserve(size_t count, MemoryCounter& cache, size_t budget) {
            if (count > budget - cache.current.load(std::memory_order_relaxed)) throw CacheFull{};
            return count;
        }
    };
    struct Pin {
        Page* const page;
        explicit Pin(Page* value) : page(value) {
            if (page) ++page->pins;
        }
        Pin(const Pin&) = delete;
        Pin& operator=(const Pin&) = delete;
        ~Pin() { if (page) --page->pins; }
    };
    using Cache = std::map<Key, Page, Keys, CountedAllocator<std::pair<const Key, Page>>>;
    using Object = std::pair<std::string, std::shared_ptr<Source>>;
    static constexpr size_t handleLimit = 64;
    static constexpr size_t cacheEntries = 4096;
    const StoreDirectory directory_;
    ContentCatalog catalog_;
    const size_t budget_;
    mutable std::mutex lock_, catalogLock_;
    MemoryCounter cacheBytes_, handles_, buffers_;
    std::optional<Cache> pages_;
    Page* newest_ = nullptr;
    Page* oldest_ = nullptr;
    std::list<Object> sources_;
    std::map<std::string, std::list<Object>::iterator, std::less<>> opened_;
    std::map<Key, std::shared_ptr<WholeFlight>, Keys> wholeFlights_;
    size_t wholeBytes_ = 0, rangeBytes_ = 0;
    uint64_t nextSource_ = 0, misses_ = 0, evictions_ = 0, sharedWaits_ = 0;
    std::atomic_uint64_t hits_{0}, direct_{0}, retainedLoads_{0};
    ValidationCounts validation_;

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
                opened_.erase(unused->first);
                sources_.erase(std::prev(unused.base()));
            }
            input = std::make_shared<Source>(directory_, object.c_str(), size, ++nextSource_, handles_);
            sources_.emplace_front(object, input);
            try { opened_.emplace(object, sources_.begin()); }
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
                    sources_.erase(found->second);
                    opened_.erase(found);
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

    void detach(Page& page) {
        if (page.newer) page.newer->older = page.older; else newest_ = page.older;
        if (page.older) page.older->newer = page.newer; else oldest_ = page.newer;
    }

    void recent(Page& page) {
        page.newer = nullptr;
        page.older = newest_;
        if (newest_) newest_->newer = &page; else oldest_ = &page;
        newest_ = &page;
    }

    Page* cached(PageQuery key) {
        if (!pages_) return nullptr;
        const auto it = pages_->find(key);
        if (it == pages_->end()) return nullptr;
        auto& page = it->second;
        if (newest_ != &page) {
            detach(page);
            recent(page);
        }
        return &page;
    }

    void erase(Page& page) {
        detach(page);
        (page.whole ? wholeBytes_ : rangeBytes_) -= page.size;
        pages_->erase(*page.key);
    }

    bool evict() {
        for (auto* page = oldest_; page; page = page->newer) {
            if (page->pins.load() != 0 || (page->whole && page->whole.use_count() != 1)) continue;
            erase(*page);
            ++evictions_;
            return true;
        }
        return false;
    }

    // A miss never evicts an active copy. Foreground whole loads that cannot
    // fit are shared only with their current waiters, not kept in the LRU.
    Page* admit(PageQuery key, size_t size, const std::shared_ptr<WholeBytes>& whole = {}) {
        const auto bytes = whole ? whole->allocation : size;
        if (bytes > budget_ || budget_ - bytes < sizeof(Cache::value_type)) return nullptr;
        try {
            if (!pages_) pages_.emplace(Keys{}, Cache::allocator_type(cacheBytes_, budget_));
        } catch (const CacheFull&) { return nullptr; }
        for (;;) {
            if (pages_->size() < cacheEntries && bytes <= budget_ - cacheBytes_.current.load(std::memory_order_relaxed)) {
                try {
                    auto it = pages_->try_emplace(Key(key), size, cacheBytes_, budget_, whole).first;
                    auto& page = it->second;
                    page.key = &it->first;
                    recent(page);
                    (whole ? wholeBytes_ : rangeBytes_) += size;
                    return &page;
                } catch (const CacheFull&) {}
            }
            if (!evict()) return nullptr;
        }
    }

    sqlite3_int64 catalogVersion() const {
        std::lock_guard guard(catalogLock_);
        return catalog_.version();
    }

    std::shared_ptr<WholeBytes> allocateWhole(size_t size, std::unique_ptr<unsigned char[]> body, size_t offset = 0) {
        const auto before = wholeAllocated_;
        auto payload = std::allocate_shared<WholeBytes>(
            WholeAllocator<WholeBytes>{}, buffers_, size, std::move(body), offset);
        payload->allocation += wholeAllocated_ - before;
        payload->buffer.resize(payload->allocation);
        return payload;
    }

    std::shared_ptr<WholeBytes> allocateWhole(size_t size) {
        return allocateWhole(size, std::unique_ptr<unsigned char[]>(new unsigned char[size]));
    }

    void loadWhole(const std::string& object, WholeFlight& flight, const std::shared_ptr<WholeBytes>& resident,
                   uint64_t residentSerial, bool requireCas) {
        std::unique_lock guard(catalogLock_);
        flight.version = catalog_.version();
        // Another connection can commit without changing this row. Compare to
        // the resident, verified bytes before opening a new BLOB or hashing.
        if (resident && catalog_.matchesBlob(object, flight.size, resident->data())) {
            flight.payload = resident;
            return;
        }
        if (!requireCas) flight.origin = WholeOrigin::unresolved;
        auto candidate = requireCas ? ContentCatalog::ReadEntry{catalog_.lookup(object), {}} : catalog_.lookupRead(object);
        if (candidate.retained) {
            flight.origin = WholeOrigin::retained;
            flight.retained = std::move(candidate.retained);
            const auto& source = *flight.retained;
            flight.compressed.resize(source.compressedSize);
            if (source.size != flight.size) fail(Code::corrupt, "workspace object has inconsistent size: " + object);
            guard.unlock();
            ++retainedLoads_;
            MemoryCharge inflate(buffers_, flight.size + 12); // "blob ", at most six digits, NUL.
            auto bytes = verifyRetained(object, source, [&](size_t size) {
                validation_.bytes.fetch_add(size, std::memory_order_relaxed);
                validation_.objects.fetch_add(1, std::memory_order_relaxed);
            });
            inflate.resize(0);
            auto payload = allocateWhole(flight.size, std::move(bytes.bytes), bytes.offset);
            guard.lock();
            const bool installed = catalog_.completeRetained(object, source, payload->data());
            flight.retained.reset();
            flight.compressed.resize(0);
            if (installed) {
                flight.payload = std::move(payload);
                return;
            }
            // A concurrent writer won. Do not fall back to the proof or use
            // our own bytes to hide a missing or damaged materialized winner.
            flight.version = catalog_.version();
            flight.origin = WholeOrigin::unchecked; // A retired proof cannot be selected again.
            candidate.object = catalog_.lookup(object);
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
            flight.payload = std::move(payload);
            Validation hash(validation_);
            if (flight.size) hash.add(flight.payload->data(), flight.size);
            if (!hash.matches(object)) fail(Code::corrupt, "workspace BLOB has incorrect digest: " + object);
        } else {
            catalog_.finishLookup(object, *row);
            candidate.object.reset();
            guard.unlock();
            flight.loose = source(object, flight.size, flight.version);
            if (resident && flight.loose->serial == residentSerial) {
                verifyIdentity(object, flight.loose);
                flight.payload = resident;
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
            flight.payload = std::move(payload);
        }
    }

    enum class WholeRetry { none, current, cas };

    WholeRetry retryWholeFailure(const std::string& object, const WholeFlight& flight) {
        try { std::rethrow_exception(flight.error); }
        catch (const Error& error) {
            if (error.code != Code::corrupt && error.code != Code::io) return WholeRetry::none;
        } catch (...) { return WholeRetry::none; }
        if (flight.origin == WholeOrigin::unchecked) return WholeRetry::none;

        std::unique_lock guard(catalogLock_);
        const auto version = catalog_.version();
        if (flight.origin == WholeOrigin::retained || flight.origin == WholeOrigin::missing ||
            flight.origin == WholeOrigin::unresolved) {
            // Also check for native inserts on this connection: data_version
            // only reflects commits by other connections.
            if (version == flight.version)
                return catalog_.contains(object) ? WholeRetry::cas : WholeRetry::none;
            const auto now = catalog_.lookupRead(object);
            if (now.object) return WholeRetry::cas;
            if (!now.retained) return flight.retained ? WholeRetry::current : WholeRetry::none;
            const auto& b = *now.retained;
            const MemoryCharge charge(buffers_, b.compressedSize);
            if (!flight.retained) return WholeRetry::current;
            const auto& a = *flight.retained;
            const bool same = a.size == b.size && a.format == b.format && a.snapshotId == b.snapshotId &&
                a.objectId == b.objectId && a.compressedSize == b.compressedSize &&
                std::memcmp(a.compressed.get(), b.compressed.get(), a.compressedSize) == 0;
            return same ? WholeRetry::none : WholeRetry::current;
        }
        if (version != flight.version) {
            const auto row = catalog_.lookup(object);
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
                const auto row = catalog_.lookup(object);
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

    void readWhole(const std::string& object, size_t size, size_t offset, unsigned char* dst, size_t count) {
        const PageQuery key{object, 0}, flightKey{object, size};
        bool requireCas = false;
        const auto copy = [&](const WholeBytes& payload) {
            if (count) std::memcpy(dst, payload.data() + offset, count);
        };
        for (;;) {
            std::unique_lock guard(lock_);
            auto havingFlight = wholeFlights_.find(flightKey);
            std::shared_ptr<WholeBytes> resident;
            uint64_t residentSerial = 0;
            if (havingFlight == wholeFlights_.end() && cached(key)) {
                guard.unlock();
                const auto version = catalogVersion();
                guard.lock();
                havingFlight = wholeFlights_.find(flightKey);
                if (havingFlight == wholeFlights_.end()) {
                    if (auto* page = cached(key)) {
                        if (!page->whole || page->size != size)
                            fail(Code::corrupt, "workspace object has inconsistent size: " + object);
                        resident = page->whole;
                        residentSerial = page->sourceSerial;
                        if (page->wholeVersion == version) {
                            std::shared_ptr<Source> input;
                            if (page->sourceSerial) {
                                const auto opened = opened_.find(object);
                                if (opened != opened_.end() && opened->second->second->serial == page->sourceSerial) {
                                    sources_.splice(sources_.begin(), sources_, opened->second);
                                    input = opened->second->second;
                                }
                            }
                            if (!page->sourceSerial || input) {
                                guard.unlock();
                                try { verifyIdentity(object, input); }
                                catch (const Error& error) {
                                    if (error.code != Code::corrupt) throw;
                                    requireCas = true;
                                    continue;
                                }
                                if (count) hits_.fetch_add(1, std::memory_order_relaxed);
                                copy(*resident);
                                return;
                            }
                        }
                    }
                }
            }
            const bool leader = havingFlight == wholeFlights_.end();
            const auto flight = leader ? std::make_shared<WholeFlight>(size, buffers_) : havingFlight->second;
            if (leader) {
                const auto owned = wholeFlights_.try_emplace(Key(flightKey), flight).first;
                guard.unlock();
                try {
                    loadWhole(object, *flight, resident, residentSerial, requireCas);
                    guard.lock();
                    auto* page = cached(key);
                    if (page && (!page->whole || page->size != size))
                        fail(Code::corrupt, "workspace object has inconsistent size: " + object);
                    const bool reused = page != nullptr;
                    if (!page) page = admit(key, size, flight->payload);
                    if (count) {
                        if (reused) hits_.fetch_add(1, std::memory_order_relaxed); else ++misses_;
                    }
                    if (page) {
                        page->wholeVersion = flight->version;
                        page->sourceSerial = flight->loose ? flight->loose->serial : 0;
                        // A new proof of the same bytes can rebind the
                        // verified allocation already resident in the LRU.
                        flight->payload = page->whole;
                    } else if (count) {
                        ++direct_;
                    }
                } catch (...) {
                    if (!guard.owns_lock()) guard.lock();
                    if (count) ++misses_;
                    flight->error = std::current_exception();
                }
                flight->done = true;
                wholeFlights_.erase(owned);
                guard.unlock();
                flight->ready.notify_all();
            } else {
                ++sharedWaits_;
                flight->ready.wait(guard, [&] { return flight->done; });
                guard.unlock();
            }
            if (flight->error) {
                const auto retry = retryWholeFailure(object, *flight);
                if (retry == WholeRetry::none) std::rethrow_exception(flight->error);
                requireCas = requireCas || retry == WholeRetry::cas;
                continue;
            }
            if (!leader && !currentWhole(object, *flight)) {
                requireCas = true;
                continue;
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
            if (page && !page->whole && page->sourceSerial != input.serial) {
                blocked = page->pins.load() != 0;
                if (!blocked) erase(*page);
                page = nullptr;
            }
            if (page) {
                if (page->whole || page->size != span)
                    fail(Code::corrupt, "workspace object has inconsistent size: " + object);
                hits_.fetch_add(1, std::memory_order_relaxed);
            } else {
                ++misses_;
                if (!stream && (skip || count < span)) {
                    if (!blocked) page = admit(key, span);
                    if (page) {
                        try { input.read(directory_, object.c_str(), start, page->range.get(), span); }
                        catch (...) { erase(*page); throw; }
                        page->sourceSerial = input.serial;
                    }
                } else if (pages_) {
                    const auto next = pages_->upper_bound(key);
                    count = static_cast<size_t>(std::min(end, next != pages_->end() &&
                        next->first.query().first == object ? next->first.offset : end) - offset);
                } else {
                    count = static_cast<size_t>(end - offset);
                }
            }
            const Pin pin(page);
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

    bool registered(const std::string& object) {
        std::lock_guard guard(catalogLock_);
        catalog_.verifyLocation();
        return catalog_.contains(object);
    }
public:
    explicit Objects(const std::filesystem::path& directory, size_t budget = defaultCleanBudget)
        : directory_(directory), catalog_(directory.parent_path().empty() ? std::filesystem::path(".") : directory.parent_path()),
          budget_(budget) {}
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
        return result;
    }
    size_t bytes() const {
        std::lock_guard guard(lock_);
        return wholeBytes_ + rangeBytes_;
    }
    MemoryCounter& buffers() { return buffers_; }

    void read(const std::string& object, uint64_t size, uint64_t offset, void* dst, size_t length) {
        validate(object, size);
        if (offset > size || length > size - offset)
            fail(Code::corrupt, "workspace object read exceeds its declared extent: " + object);
        auto* output = static_cast<unsigned char*>(dst);
        if (size <= blobLimit) {
            readWhole(object, static_cast<size_t>(size), static_cast<size_t>(offset), output, length);
            return;
        }
        sqlite3_int64 looseVersion;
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
                const auto entry = catalog_.lookup(object);
                if (!entry) fail(Code::corrupt, "missing workspace catalog object: " + object);
                if (entry->size != size || entry->blob)
                    fail(Code::corrupt, "workspace object has inconsistent size: " + object);
                catalog_.finishLookup(object, *entry);
            }
        }
        useSource(object, source(object, size, looseVersion), [&](Source& input) {
            const bool direct = length && (length >= ioChunk || length == size);
            if (input.verify(directory_, object, buffers_, validation_, direct ? offset : 0, direct ? output : nullptr,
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
            if (!page || skip >= page->size || length > page->size - skip ||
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
            const Pin pin(page);
            guard.unlock();
            if (version != catalogVersion()) return false;
            verifyIdentity(object, input);
            return true;
        } catch (const Error& error) {
            if (error.code != Code::corrupt && error.code != Code::io) throw;
            return false;
        }
    }

    template<class Read>
    std::string persist(uint64_t size, Read read) {
        if (size > maxFileSize) fail(Code::corrupt, "workspace object exceeds the maximum size");
        // Reading the source can reenter this Objects instance. Do it before
        // opening any catalog statement, and never hold the lock across it.
        if (size <= blobLimit) {
            const MemoryCharge charge(buffers_, static_cast<size_t>(size));
            const auto data = size ? std::unique_ptr<unsigned char[]>(new unsigned char[static_cast<size_t>(size)]) : nullptr;
            if (size) read(0, data.get(), static_cast<size_t>(size));
            Sha256 hash;
            if (size) hash.add(data.get(), static_cast<size_t>(size));
            auto id = hash.finish();
            {
                std::lock_guard guard(catalogLock_);
                if (catalog_.insert(id, size, size ? data.get() : reinterpret_cast<const unsigned char*>(""))) return id;
            }
            verify(id, size);
            return id;
        }
        DurableFile output(directory_);
        Sha256 hash;
        const MemoryCharge charge(buffers_, ioChunk);
        std::array<unsigned char, ioChunk> buffer;
        for (uint64_t offset = 0; offset < size;) {
            const auto count = static_cast<size_t>(std::min<uint64_t>(size - offset, buffer.size()));
            read(offset, buffer.data(), count);
            hash.add(buffer.data(), count);
            output.write(buffer.data(), count);
            offset += count;
        }
        auto id = hash.finish();
        if (registered(id)) {
            verify(id, size);
            return id;
        }
        const bool installed = output.publish(id);
        bool inserted = false;
        const auto registerLoose = [&](const Source* winner) {
            std::lock_guard guard(catalogLock_);
            if (winner) directory_.verify(id.c_str(), winner->identity, winner->file);
            inserted = catalog_.insert(id, size);
        };
        if (installed) registerLoose(nullptr);
        else useSource(id, source(id, size, -1), [&](Source& winner) {
            winner.verify(directory_, id, buffers_, validation_);
            registerLoose(&winner);
        });
        if (!inserted) verify(id, size);
        return id;
    }
};

} // namespace workspace::detail
