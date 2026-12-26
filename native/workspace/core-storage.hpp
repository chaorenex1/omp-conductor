#pragma once

#include "core.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <iterator>
#include <list>
#include <map>
#include <mutex>
#include <optional>
#include <utility>

namespace workspace::detail {

inline constexpr uint64_t maxFileSize = INT64_MAX;
inline constexpr size_t ioChunk = 64 * 1024;
inline constexpr size_t maxManifest = 64 * 1024 * 1024;

[[noreturn]] inline void fail(Code code, const std::string& detail) { throw Error(code, detail); }

inline bool isHash(std::string_view id) {
    return id.size() == 64 && id.find_first_not_of("0123456789abcdef") == std::string_view::npos;
}

inline std::string hexDigest(const std::array<unsigned char, 32>& digest) {
    constexpr char hex[] = "0123456789abcdef";
    std::string result(64, '\0');
    for (size_t i = 0; i < digest.size(); ++i) {
        result[2 * i] = hex[digest[i] >> 4];
        result[2 * i + 1] = hex[digest[i] & 15];
    }
    return result;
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
    std::string finish() {
        std::array<unsigned char, 32> digest;
        if (BCryptFinishHash(hash_, digest.data(), static_cast<ULONG>(digest.size()), 0) < 0)
            fail(Code::io, "finalizing SHA-256 context");
        return hexDigest(digest);
    }
private:
    static void closeAlgorithm(void* alg) { BCryptCloseAlgorithmProvider(alg, 0); }
};

using DiskIdentity = uint64_t;
inline uint64_t dataSize(DiskIdentity size) { return size; }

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
        LARGE_INTEGER size;
        if (!GetFileSizeEx(file_, &size)) systemFailure("getting workspace data size");
        return static_cast<uint64_t>(size.QuadPart);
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
public:
    const std::filesystem::path path;
    explicit StoreDirectory(std::filesystem::path directory, bool create = false) : path(std::move(directory)) {
        if (create) {
            std::error_code error;
            std::filesystem::create_directories(path, error);
            if (error) fail(Code::io, "creating workspace checkpoint directory: " + error.message());
        }
    }
    // Win32 sharing modes exclude writers and replacement for immutable sources.
    void verify(const char*, DiskIdentity, const DiskFile&) const noexcept {}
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
                                  nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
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
    struct Source {
        const DiskFile file;
        const DiskIdentity identity;
        const uint64_t size;
        std::mutex lock;
        std::atomic_bool verified{false};

        Source(const StoreDirectory& directory, const char* name, uint64_t length)
            : file(openData(directory, name, false, true)), identity(file.identity()), size(length) {}

        void verify(const StoreDirectory& directory, const std::string& object) {
            if (!verified.load(std::memory_order_acquire)) {
                std::lock_guard guard(lock);
                if (!verified.load(std::memory_order_relaxed)) {
                    if (dataSize(identity) != size) fail(Code::corrupt, "workspace object has unexpected size: " + object);
                    Sha256 hash;
                    std::array<unsigned char, ioChunk> buffer;
                    for (uint64_t offset = 0; offset < size;) {
                        const auto count = static_cast<size_t>(std::min<uint64_t>(size - offset, buffer.size()));
                        file.readAt(offset, buffer.data(), count);
                        hash.add(buffer.data(), count);
                        offset += count;
                    }
                    if (hash.finish() != object) fail(Code::corrupt, "workspace object has incorrect digest: " + object);
                    directory.verify(object.c_str(), identity, file);
                    verified.store(true, std::memory_order_release);
                    return;
                }
            }
            directory.verify(object.c_str(), identity, file);
        }

        void read(const StoreDirectory& directory, const char* name, uint64_t offset, void* dst, size_t length) {
#ifdef _WIN32
            std::lock_guard guard(lock);
#endif
            file.readAt(offset, dst, length);
            directory.verify(name, identity, file);
        }
    };

    using Key = std::pair<std::string, uint64_t>;
    using Page = std::vector<unsigned char>;
    using Item = std::pair<Key, std::shared_ptr<const Page>>;
    using Object = std::pair<std::string, std::shared_ptr<Source>>;
    static constexpr size_t limit = 8 * 1024 * 1024;
    static constexpr size_t handleLimit = 64;
    const StoreDirectory directory_;
    mutable std::mutex lock_;
    std::list<Item> pages_;
    std::map<Key, std::list<Item>::iterator> lookup_;
    std::list<Object> sources_;
    std::map<std::string, std::list<Object>::iterator> opened_;
    size_t bytes_ = 0;

    std::shared_ptr<Source> source(const std::string& object, uint64_t size) {
        std::shared_ptr<Source> input;
        {
            std::lock_guard guard(lock_);
            const auto found = opened_.find(object);
            if (found != opened_.end()) {
                sources_.splice(sources_.begin(), sources_, found->second);
                input = found->second->second;
                if (input->size != size) fail(Code::corrupt, "workspace object has inconsistent size: " + object);
            } else {
                if (sources_.size() == handleLimit) {
                    const auto unused = std::find_if(sources_.rbegin(), sources_.rend(), [](const Object& item) {
                        return item.second.use_count() == 1;
                    });
                    if (unused == sources_.rend()) fail(Code::resource, "all workspace object handles are in use");
                    opened_.erase(unused->first);
                    sources_.erase(std::prev(unused.base()));
                }
                input = std::make_shared<Source>(directory_, object.c_str(), size);
                sources_.emplace_front(object, input);
                opened_.emplace(object, sources_.begin());
            }
        }
        // An evicted source must verify again before trusting digest-keyed pages.
        try {
            input->verify(directory_, object);
        } catch (...) {
            std::lock_guard guard(lock_);
            const auto found = opened_.find(object);
            if (found != opened_.end() && found->second->second == input) {
                sources_.erase(found->second);
                opened_.erase(found);
            }
            throw;
        }
        return input;
    }

    std::shared_ptr<const Page> page(const std::string& object, Source& input, uint64_t offset) {
        Key key{object, offset};
        const auto find = [&]() -> std::shared_ptr<const Page> {
            const auto found = lookup_.find(key);
            if (found == lookup_.end()) return {};
            pages_.splice(pages_.begin(), pages_, found->second);
            return found->second->second;
        };
        {
            std::lock_guard guard(lock_);
            if (const auto result = find()) return result;
        }
        auto data = std::make_shared<Page>(static_cast<size_t>(std::min<uint64_t>(ioChunk, input.size - offset)));
        input.read(directory_, object.c_str(), offset, data->data(), data->size());
        std::lock_guard guard(lock_);
        if (const auto result = find()) return result;
        while (bytes_ > limit - data->size()) {
            const auto& old = pages_.back();
            bytes_ -= old.second->size();
            lookup_.erase(old.first);
            pages_.pop_back();
        }
        pages_.emplace_front(key, data);
        lookup_.emplace(std::move(key), pages_.begin());
        bytes_ += data->size();
        return data;
    }
public:
    explicit Objects(std::filesystem::path directory) : directory_(std::move(directory)) {}
    size_t bytes() const {
        std::lock_guard guard(lock_);
        return bytes_;
    }
    void read(const std::string& object, uint64_t size, uint64_t offset, void* dst, size_t length) {
        if (!length) return;
        if (offset > size || length > size - offset) fail(Code::corrupt, "workspace object read exceeds its declared extent");
        const auto input = source(object, size);
        if (length >= ioChunk) {
            input->read(directory_, object.c_str(), offset, dst, length);
            return;
        }
        auto* output = static_cast<unsigned char*>(dst);
        while (length) {
            const auto start = offset - offset % ioChunk;
            const auto data = page(object, *input, start);
            const auto skip = static_cast<size_t>(offset - start);
            const auto count = std::min(length, data->size() - skip);
            std::copy_n(data->data() + skip, count, output);
            offset += count;
            output += count;
            length -= count;
        }
    }
    void verify(const std::string& object, uint64_t size) { source(object, size); }
    template<class Read>
    std::string persist(uint64_t size, Read read) {
        DurableFile output(directory_);
        Sha256 hash;
        std::array<unsigned char, ioChunk> buffer;
        for (uint64_t offset = 0; offset < size;) {
            const auto count = static_cast<size_t>(std::min<uint64_t>(size - offset, buffer.size()));
            read(offset, buffer.data(), count);
            hash.add(buffer.data(), count);
            output.write(buffer.data(), count);
            offset += count;
        }
        auto id = hash.finish();
        if (!output.publish(id)) verify(id, size);
        return id;
    }
};

} // namespace workspace::detail
