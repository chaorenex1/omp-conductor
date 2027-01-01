#pragma once

#include <array>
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
    stale, readOnly, corrupt, io, resource, staleGeneration, writersPending, unconfirmed, deletePending, ephemeralConflict,
    noSpace, cancelled, temporaryWrite,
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
    bool protectPath = false; // Trusted switch input only; not part of a durable manifest.
};

struct Info {
    std::string name;
    uint64_t fileId;
    uint64_t revision;
    uint64_t size;
    uint32_t mode;
    bool readOnlyAttribute = false;
};

struct PathRevision {
    std::string path;
    uint64_t revision;
};

struct ViewCheckpointStatus {
    uint64_t liveSeq, durableSeq;
    std::string checkpointId;
    bool dirty, uncertain;
};

struct Checkpoint {
    std::shared_ptr<void> storage;
    std::string id;
    uint64_t seq = 0;
    std::vector<Entry> changes;
    std::vector<PathRevision> revisions;

    Checkpoint() = default;
    Checkpoint(std::string id, uint64_t seq, std::vector<Entry> changes, std::vector<PathRevision> revisions)
        : id(std::move(id)), seq(seq), changes(std::move(changes)), revisions(std::move(revisions)) {}
};

enum class CloneOutcome { cloned, unsupported, crossVolume, ineligible, failed, cancelled, verified };

struct CloneEvent {
    CloneOutcome outcome;
    uint64_t bytes; // Actual range cloned, not logical target size.
    unsigned systemError;
    bool nativeCall;
    // Volume and file identity pairs, valid for a successful clone.
    uint64_t sourceVolume = 0, sourceFile = 0, targetVolume = 0, targetFile = 0;
    std::string_view digest{}; // Set for a verified target; valid only during the callback.
};

struct CheckpointControl {
    const std::atomic_bool* cancelled = nullptr;
    // Observational only; called synchronously under the checkpoint fence.
    void (*observeClone)(void*, const CloneEvent&) noexcept = nullptr;
    void* context = nullptr;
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
    uint64_t cleanHits = 0, cleanMisses = 0, cleanEvictions = 0, directReads = 0;
    size_t indexBytes = 0, indexPeakBytes = 0;
    size_t bufferBytes = 0, bufferPeakBytes = 0, objectHandles = 0, objectHandlesPeak = 0;
    size_t sqliteBytes = 0, sqlitePeakBytes = 0;
    uint64_t validatedObjectBytes = 0, validatedObjects = 0;
    uint64_t mappingAttestationNs = 0;
    uint64_t sharedObjectWaits = 0, retainedObjectLoads = 0;
    uint64_t gitProcessLaunches = 0, gitProcessRestarts = 0, gitRequests = 0, gitResponses = 0, gitReadBytes = 0;
    uint64_t gitHotHits = 0, gitHotHitBytes = 0, gitHotMisses = 0, gitHotEvictions = 0, gitSharedWaits = 0, gitWindowHits = 0;
    size_t gitHotBytes = 0, gitHotPeakBytes = 0, gitReaderBytes = 0, gitReaderPeakBytes = 0;
    uint64_t gitWindowFileBytes = 0, gitWindowFilePeakBytes = 0;
    uint64_t directoryScanVisits = 0, directoryCollectVisits = 0, directoryDiffVisits = 0, directoryNamespaceVisits = 0;
    uint64_t directoryMoveVisits = 0, directoryCollisionVisits = 0, directoryCarryVisits = 0;
    uint64_t directoryNodesBuilt = 0, directoryNodeBytes = 0;
    std::array<std::string, 7> directoryVisitSamples;
    std::array<uint64_t, 7> directoryVisitSampleSeq{};
    size_t nonEvictableBytes = 0, nonEvictablePeakBytes = 0;
    size_t privateResidentBudgetBytes = 0, privateResidentBytes = 0, privateResidentPeakBytes = 0;
    size_t privateBufferBudgetBytes = 0, privateBufferBytes = 0, privateBufferPeakBytes = 0;
    size_t privateRangeBytes = 0, privateRangePeakBytes = 0;
    uint64_t temporaryFileBytes = 0, temporaryFileHighWaterBytes = 0;
    uint64_t temporaryUsedBytes = 0, temporaryFreeBytes = 0, temporaryPendingBytes = 0, temporaryPendingPeakBytes = 0;
    uint64_t temporaryPendingExtents = 0, temporaryLiveExtents = 0, temporaryFreeExtents = 0;
    uint64_t temporaryMetadataBytes = 0, temporaryMetadataPeakBytes = 0;
    uint64_t temporaryReadBytes = 0, temporaryVerificationReadBytes = 0, temporaryWriteBytes = 0, temporaryReusedBytes = 0;
    // Backing allocation sizes, counted once per live Payload regardless of residency, sharing or held slices.
    uint64_t privatePayloadBytes = 0, privatePayloadPeakBytes = 0;
    // Logical lengths (including holes), once per registered body. Unadopted candidates may be transiently registered.
    // The aggregate may exceed UINT64_MAX; each *High member supplies its upper 64 bits.
    uint64_t dedupUniqueBytes = 0, dedupUniqueBytesHigh = 0;
    uint64_t dedupUniquePeakBytes = 0, dedupUniquePeakBytesHigh = 0;
    uint64_t dedupUniqueBodies = 0, dedupUniquePeakBodies = 0;
    uint64_t dedupIndexEntries = 0, dedupIndexPeakEntries = 0;
    uint64_t dedupIndexBytes = 0, dedupIndexPeakBytes = 0;
    uint64_t dedupPending = 0, dedupPendingPeak = 0, dedupInFlight = 0, dedupInFlightPeak = 0;
    // Hits and matched logical lengths count successful adoptions, not current savings.
    uint64_t dedupHits = 0, dedupMatchedBytes = 0, dedupMatchedBytesHigh = 0;
    // Actual body bytes consumed; comparison counts both sides and sums elapsed monotonic nanoseconds.
    uint64_t dedupHashBytes = 0, dedupCompareBytes = 0, dedupCompareNs = 0;
    std::optional<uint64_t> temporaryAllocatedBytes, temporaryAllocatedHighWaterBytes;
    std::optional<bool> temporaryMemoryBacked;
};

namespace detail {
class Budget;
struct Branch;
struct GitDeltaGrantCharge;
struct OpenFile;
struct Repo;
struct Views;

struct MemoryCounter {
    std::atomic_size_t current{0}, peak{0};

    explicit MemoryCounter(MemoryCounter* aggregate = nullptr) : aggregate_(aggregate) {}
    void add(size_t bytes) noexcept {
        if (!bytes) return;
        const auto value = current.fetch_add(bytes, std::memory_order_relaxed) + bytes;
        auto high = peak.load(std::memory_order_relaxed);
        while (high < value && !peak.compare_exchange_weak(high, value, std::memory_order_relaxed)) {}
        if (aggregate_) aggregate_->add(bytes);
    }
    void subtract(size_t bytes) noexcept {
        if (!bytes) return;
        current.fetch_sub(bytes, std::memory_order_relaxed);
        if (aggregate_) aggregate_->subtract(bytes);
    }
private:
    MemoryCounter* const aggregate_;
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
                 bool append = false, bool constrained = false, const std::atomic_bool* cancelled = nullptr);
    void truncate(Handle& handle, uint64_t size, const std::atomic_bool* cancelled = nullptr);
    // Metadata changes do not require a writable data handle.
    void chmod(Handle& handle, uint32_t mode);
#ifdef _WIN32
    // Live Windows attribute, not part of a saved mode or checkpoint.
    void setReadOnlyAttribute(const Handle& handle, bool readOnly);
#endif
    void remove(const Handle& handle, std::string_view path);
    void prepareDelete(const Handle& handle, std::string_view path, bool deleteOnClose = false);
    void cancelDelete(const Handle& handle);
    void finishDelete(const Handle& handle, std::string_view path);
    void rename(const Handle& handle, std::string_view from, std::string_view to, bool replace);

    void flush();
    // Install exact saved or accepted path names for this mounted branch.
    void protectPaths(const std::vector<std::string>& paths);
    // Restore or confirm move origins using exact saved entry identities.
    void restoreMoveOrigins(const std::vector<Entry>& sources);
    // nullptr fences the entire view. Explicit scopes fence only intersecting paths.
    Checkpoint checkpoint(const std::vector<std::string>* paths = nullptr, const CheckpointControl& control = {});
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
    // Observe the mounted journal without opening its replaceable tail file.
    ViewCheckpointStatus checkpointStatus() const;
    bool readOnly() const noexcept;
    size_t writableHandles() const noexcept;
    Usage usage() const;
private:
    friend class Engine;
    explicit View(std::shared_ptr<detail::Branch> branch);
    std::shared_ptr<detail::Branch> branch_;
};

// Issuance authority from the leased owner's accepted Git baseline. Reading an
// existing delta verifies its own protected source, not this mount's grant.
struct GitDeltaGrant {
    std::string pin, commit;
    std::vector<std::string> blobs; // Sorted unique Git OIDs from the protected commit.
};

class Engine {
public:
    Engine(std::filesystem::path objectDir, std::filesystem::path checkpointDir,
           std::string baselineId, const std::vector<Entry>& entries,
           const std::filesystem::path& projectDirectory = {}, size_t cleanBudget = defaultCleanBudget,
           std::shared_ptr<detail::Budget> budget = {}, GitDeltaGrant gitDeltaGrant = {},
           detail::GitDeltaGrantCharge* decodedGrantCharge = nullptr);
    ~Engine();
    // Bind the real mount root before opening any views.
    void bindTemporaryMount(const std::filesystem::path& mountDirectory);
    bool caseSensitiveNames() const noexcept;
    CacheStats stats() const;
    std::shared_ptr<View> openView(std::string_view groupId, uint64_t generation,
                                   std::string_view restore = {}, bool discardUnconfirmed = false,
                                   std::string_view restoreToken = {});
    std::pair<std::shared_ptr<View>, Checkpoint> switchView(std::string_view groupId, uint64_t generation,
        uint64_t expectedSeq, const std::vector<Entry>& changes, std::string_view restoreToken = {},
        const std::function<void()>& lockPublication = {});
    std::shared_ptr<View> openSnapshot(std::string_view id, const std::vector<Entry>& changes);
private:
    std::shared_ptr<detail::Repo> repo_;
    std::unique_ptr<detail::Views> views_;
};

} // namespace workspace
