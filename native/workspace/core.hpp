#pragma once

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <functional>
#include <limits>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace workspace {

inline constexpr uint32_t directoryMode = 0040000;
inline constexpr uint32_t fileMode = 0100644;
inline constexpr uint32_t executableMode = 0100755;
inline constexpr size_t blockSize = 4096;
inline constexpr size_t identityBits = 48;

enum class Code {
    notFound, exists, notDirectory, isDirectory, notEmpty, invalidPath, accessDenied,
    stale, readOnly, corrupt, io, resource, staleGeneration, writersPending, unconfirmed, deletePending,
};

class Error : public std::runtime_error {
public:
    const Code code;
    Error(Code code, const std::string& detail) : std::runtime_error(detail), code(code) {}
};

struct Entry {
    std::string path;
    std::string object;
    uint64_t size = 0;
    uint32_t mode = 0;
    uint64_t fileId = 0;
    uint64_t revision = 0;
    uint64_t baseFileId = 0; // Output only; 0 if this exact path was absent in the baseline.
};

struct Info {
    std::string name;
    uint64_t fileId;
    uint64_t revision;
    uint64_t size;
    uint32_t mode;
};

struct PathRevision {
    std::string path;
    uint64_t revision;
};

struct Checkpoint {
    std::string id;
    uint64_t seq;
    std::vector<Entry> changes;
    std::vector<PathRevision> revisions;
};

struct MappingAttestation {
    std::string mapping;
    std::string checkpointId;
    uint64_t seq;
    std::string allocations;
};

struct Usage {
    size_t privateBlocks;
    size_t cachedBytes;
    size_t writableHandles;
    size_t privateNodes;      // Mutable nodes and currently open identities in this branch.
    size_t indexedNodesBuilt; // Cumulative derived index allocations across this engine, excluding the baseline.
};

inline constexpr size_t defaultCleanBudget = 8 * 1024 * 1024;

struct CacheStats {
    size_t cleanBudgetBytes = 0, cleanBytes = 0, cleanPeakBytes = 0;
    size_t wholeBytes = 0, rangeBytes = 0;
    // Directory pages are streamed from the identity index; misses are not retained.
    size_t directoryBytes = 0, negativeBytes = 0;
    uint64_t cleanHits = 0, cleanMisses = 0, cleanEvictions = 0, directReads = 0;
    size_t indexBytes = 0, indexPeakBytes = 0, dirtyBytes = 0, dirtyPeakBytes = 0;
    size_t bufferBytes = 0, bufferPeakBytes = 0, objectHandles = 0, objectHandlesPeak = 0;
    size_t sqliteBytes = 0, sqlitePeakBytes = 0;
    uint64_t validatedObjectBytes = 0, validatedObjects = 0;
    uint64_t mappingAttestationNs = 0;
    uint64_t sharedObjectWaits = 0, retainedObjectLoads = 0;
};

namespace detail {
struct Branch;
struct OpenFile;
struct Repo;
struct Views;

struct MemoryCounter {
    std::atomic_size_t current{0}, peak{0};
    void add(size_t bytes) noexcept {
        const auto value = current.fetch_add(bytes, std::memory_order_relaxed) + bytes;
        auto high = peak.load(std::memory_order_relaxed);
        while (high < value && !peak.compare_exchange_weak(high, value, std::memory_order_relaxed)) {}
    }
    void subtract(size_t bytes) noexcept {
        if (bytes) current.fetch_sub(bytes, std::memory_order_relaxed);
    }
};

class MemoryCharge {
    MemoryCounter& counter_;
    size_t size_ = 0;
public:
    explicit MemoryCharge(MemoryCounter& counter, size_t size = 0) : counter_(counter) { resize(size); }
    MemoryCharge(const MemoryCharge&) = delete;
    MemoryCharge& operator=(const MemoryCharge&) = delete;
    ~MemoryCharge() { counter_.subtract(size_); }
    void resize(size_t size) noexcept {
        if (size > size_) counter_.add(size - size_);
        else if (size < size_) counter_.subtract(size_ - size);
        size_ = size;
    }
};
}

class Handle {
public:
    Handle();
    ~Handle();
    Handle(Handle&&) noexcept;
    Handle& operator=(Handle&&) noexcept;
    void releaseWriter() noexcept;
private:
    friend class View;
    std::unique_ptr<detail::OpenFile> file_;
};

class View {
public:
    Info stat(std::string_view path) const;
    Info stat(const Handle& handle) const;
    Info parent(const Handle& handle) const;
    std::string canonicalPath(const Handle& handle) const;
    void enumerate(const Handle& directory, std::string_view marker, uint64_t revision,
                   const std::function<bool(std::string_view, const Info&)>& emit,
                   size_t limit = std::numeric_limits<size_t>::max()) const;
    std::vector<Info> list(const Handle& directory, std::string_view marker = {},
                           size_t limit = std::numeric_limits<size_t>::max(),
                           uint64_t revision = std::numeric_limits<uint64_t>::max()) const;
    Handle open(std::string_view path, bool writable = false) const;
    Handle create(std::string_view path, uint32_t mode, uint64_t allocationSize = 0);
    size_t read(Handle& handle, uint64_t offset, void* data, size_t length) const;
    // Mounts can observe EOF without issuing a read for a sealed empty file.
    void verifyEmpty(const Handle& handle) const;
    size_t write(Handle& handle, uint64_t offset, const void* data, size_t length,
                 bool append = false, bool constrained = false);
    void truncate(Handle& handle, uint64_t size);
    // Metadata changes do not require a writable data handle.
    void chmod(Handle& handle, uint32_t mode);
    void remove(const Handle& handle, std::string_view path);
    void prepareDelete(const Handle& handle, std::string_view path, bool deleteOnClose = false);
    void cancelDelete(const Handle& handle);
    void finishDelete(const Handle& handle, std::string_view path);
    void rename(const Handle& handle, std::string_view from, std::string_view to, bool replace);

    void flush();
    // nullptr fences the entire view. Explicit scopes fence only intersecting paths.
    Checkpoint checkpoint(const std::vector<std::string>* paths = nullptr);
    // Persist an immutable preflight tree without publishing it to the journal.
    Checkpoint capture(const std::vector<std::string>* paths = nullptr);
    // Install before publishing the live root; subsequent versions inherit the listener.
    void onWritersReleased(std::function<void(View)> listener);
    void flushReleasedWriters() noexcept;
    // Present only while the attested installation is still current and quiescent.
    std::optional<MappingAttestation> mappingAttestation() const;
    std::vector<uint64_t> baselineFileIds(std::string_view checkpointId, std::string_view mapping, uint64_t seq,
                                         const std::vector<std::string>& paths) const;
    void finishRestore(std::string_view token, uint64_t generation, uint64_t seq, std::string_view checkpointId,
                       bool abandon = false);
    uint64_t sequence() const noexcept;
    bool readOnly() const noexcept;
    size_t writableHandles() const noexcept;
    Usage usage() const;
private:
    friend class Engine;
    explicit View(std::shared_ptr<detail::Branch> branch);
    std::shared_ptr<detail::Branch> branch_;
};

class Engine {
public:
    Engine(std::filesystem::path objectDir, std::filesystem::path checkpointDir,
           std::string baselineId, const std::vector<Entry>& entries,
           const std::filesystem::path& projectDirectory = {}, size_t cleanBudget = defaultCleanBudget);
    ~Engine();
    bool caseSensitiveNames() const noexcept;
    CacheStats stats() const;
    detail::MemoryCounter& buffers() const noexcept;
    std::shared_ptr<View> openView(std::string_view groupId, uint64_t generation,
                                   std::string_view restore = {}, bool discardUnconfirmed = false,
                                   std::string_view restoreToken = {});
    std::pair<std::shared_ptr<View>, Checkpoint> switchView(std::string_view groupId, uint64_t generation,
        uint64_t expectedSeq, const std::vector<Entry>& changes, std::string_view restoreToken = {});
    std::shared_ptr<View> openSnapshot(std::string_view id, const std::vector<Entry>& changes);
private:
    std::shared_ptr<detail::Repo> repo_;
    std::unique_ptr<detail::Views> views_;
};

} // namespace workspace
