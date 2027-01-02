#pragma once

#include "core-temporary-platform.hpp"
#include "windows-user.hpp"

#include <algorithm>
#include <condition_variable>
#include <cstring>
#include <initializer_list>
#include <iterator>
#include <map>
#include <mutex>
#include <thread>

namespace workspace::detail {

#ifdef OMP_WORKSPACE_TEMPORARY_TEST
enum class TemporaryTestPhase { beforeRead, beforeWrite, afterWrite };
struct TemporaryTestAction {
    size_t limit = std::numeric_limits<size_t>::max();
    int error = 0;
};
using TemporaryTestHook = TemporaryTestAction(*)(TemporaryTestPhase, uint64_t offset, size_t length);
using TemporaryTestOpened = void(*)(uintptr_t);
inline std::atomic<TemporaryTestHook> temporaryTestHook{nullptr};
inline std::atomic<TemporaryTestOpened> temporaryTestOpened{nullptr};
inline std::filesystem::path& temporaryTestRoot() {
    static std::filesystem::path root;
    return root;
}
#endif

class TemporaryPool {
    struct Metadata {
        std::mutex lock;
        size_t bytes = 0, peak = 0;

        std::pair<size_t, size_t> usage() {
            std::lock_guard guard(lock);
            return {bytes, peak};
        }
    };

    template<class T> struct MetadataAllocator {
        using value_type = T;
        std::shared_ptr<Metadata> metadata;

        explicit MetadataAllocator(const std::shared_ptr<Metadata>& metadata) noexcept : metadata(metadata) {}
        template<class U> MetadataAllocator(const MetadataAllocator<U>& other) noexcept : metadata(other.metadata) {}
        template<class U> bool operator==(const MetadataAllocator<U>& other) const noexcept { return metadata == other.metadata; }
        template<class U> bool operator!=(const MetadataAllocator<U>& other) const noexcept { return !(*this == other); }

        T* allocate(size_t count) {
            std::lock_guard guard(metadata->lock);
            auto* data = std::allocator<T>{}.allocate(count);
            metadata->bytes += count * sizeof(T);
            metadata->peak = std::max(metadata->peak, metadata->bytes);
            return data;
        }
        void deallocate(T* data, size_t count) noexcept {
            std::lock_guard guard(metadata->lock);
            std::allocator<T>{}.deallocate(data, count);
            metadata->bytes -= count * sizeof(T);
        }
    };

    using FreeMap = std::map<uint64_t, uint64_t, std::less<>, MetadataAllocator<std::pair<const uint64_t, uint64_t>>>;
    struct State;

public:
    class Extent {
        friend class TemporaryPool;
        friend struct State;
        struct ConstructionKey { explicit ConstructionKey() = default; };
        std::shared_ptr<State> state_;
        FreeMap::node_type recycle_;
        uint64_t offset_ = 0, generation_ = 0, reused_ = 0;
        const size_t length_;
        bool published_ = false;
    public:
        Extent(ConstructionKey, const std::shared_ptr<State>& state, size_t length) noexcept : state_(state), length_(length) {}
        ~Extent();
        Extent(const Extent&) = delete;
        Extent& operator=(const Extent&) = delete;
        uint64_t offset() const noexcept { return offset_; }
        size_t length() const noexcept { return length_; }
        uint64_t generation() const noexcept { return generation_; }
    };
    using Range = std::shared_ptr<const Extent>;
    using VerificationBuffer = temporary_platform::ScratchBuffer;

    struct Stats {
        uint64_t liveBytes = 0, freeBytes = 0, fileBytes = 0, peakFileBytes = 0;
        uint64_t pendingBytes = 0, peakPendingBytes = 0;
        uint64_t liveExtents = 0, pendingExtents = 0, freeExtents = 0;
        // Native allocator requests for pool state, extent controls and map nodes.
        // A tail needs no index node; bodies, scratch and OS handles are separate.
        uint64_t metadataBytes = 0, peakMetadataBytes = 0;
        uint64_t readBytes = 0, writeBytes = 0, reusedBytes = 0, verificationReadBytes = 0;
        std::optional<uint64_t> allocatedBytes{0}, peakAllocatedBytes{0};
        std::optional<bool> memoryBacked;
    };

    explicit TemporaryPool(std::initializer_list<std::filesystem::path> excluded = {}) : state_(makeState()) {
        for (const auto& path : excluded) exclude(path);
    }
    TemporaryPool(const TemporaryPool&) = delete;
    TemporaryPool& operator=(const TemporaryPool&) = delete;

    void exclude(const std::filesystem::path& path) {
        if (path.empty()) return;
        std::lock_guard lock(state_->admission);
        if (state_->file) throw Error(Code::temporaryWrite, "Temporary workspace exclusions cannot change after use");
        state_->excluded.push_back(temporary_platform::exclusion(path));
    }

    Range store(const void* data, size_t length, VerificationBuffer& verification, const std::atomic_bool* cancelled = nullptr) {
        temporary_platform::checkCancelled(cancelled);
        if (!length || length > maxOffset) throw Error(Code::resource, "Invalid temporary workspace extent length");
        auto extent = std::allocate_shared<Extent>(MetadataAllocator<Extent>(state_->allocation),
            Extent::ConstructionKey{}, state_, length);
        {
            std::lock_guard lock(state_->admission);
            state_->open(verification);
            temporary_platform::checkCancelled(cancelled);
            state_->reserve(*extent);
        }
        state_->transfer(true, extent->offset_, const_cast<void*>(data), length, cancelled);
#ifdef OMP_WORKSPACE_TEMPORARY_TEST
        testError(true, testAction(TemporaryTestPhase::afterWrite, extent->offset_, length).error);
#endif
        state_->verify(extent->offset_, data, length, verification, cancelled);
        temporary_platform::checkCancelled(cancelled);
        state_->publish(*extent);
        return extent;
    }

    void read(const Range& extent, uint64_t offset, void* data, size_t length, const std::atomic_bool* cancelled = nullptr) const {
        if (!extent || extent->state_.get() != state_.get())
            throw Error(Code::io, "Temporary workspace extent belongs to another pool");
        if (offset > extent->length_ || length > extent->length_ - offset)
            throw Error(Code::io, "Temporary workspace read exceeds initialized extent");
        temporary_platform::checkCancelled(cancelled);
        if (length) state_->transfer(false, extent->offset_ + offset, data, length, cancelled);
    }

    Stats stats() const { return state_->stats(); }

private:
    static constexpr uint64_t maxOffset = INT64_MAX;
    static constexpr uint64_t trimTailBytes = 1024 * 1024;
    static constexpr size_t transferWindow = 1024 * 1024;

#ifdef OMP_WORKSPACE_TEMPORARY_TEST
    static TemporaryTestAction testAction(TemporaryTestPhase phase, uint64_t offset, size_t length) {
        const auto hook = temporaryTestHook.load(std::memory_order_acquire);
        return hook ? hook(phase, offset, length) : TemporaryTestAction{};
    }

    static void testError(bool write, int error) {
        if (!error) return;
        throw Error(error == ECANCELED ? Code::cancelled : write && (error == ENOSPC || error == EFBIG) ? Code::noSpace :
            write ? Code::temporaryWrite : Code::io, "Injected temporary workspace transfer failure (errno " + std::to_string(error) + ')');
    }
#endif

    struct State {
        // Admission serializes open, reservation and tail trimming, not data I/O.
        // Extent destruction acquires only metadata and never calls the filesystem.
        std::mutex admission, metadata;
        std::condition_variable reclaimReady;
        std::thread reclaimer;
        bool reclaimRequested = false, stopping = false;
        temporary_platform::File file;
        std::vector<temporary_platform::Exclusion> excluded;
        const std::shared_ptr<Metadata> allocation;
        FreeMap free;
        uint64_t end = 0, generation = 0, live = 0, freeInterior = 0, largestFree = 0, reused = 0;
        uint64_t pendingBytes = 0, peakPendingBytes = 0, pending = 0, liveExtents = 0;
        std::atomic_uint64_t written{0}, read{0}, verificationRead{0}, fileEnd{0}, peakFileEnd{0};
        std::optional<uint64_t> peakAllocation{0};
        std::optional<bool> memoryBacked;

        explicit State(const std::shared_ptr<Metadata>& allocation)
            : allocation(allocation), free(FreeMap::allocator_type(allocation)) {}

        ~State() {
            if (!reclaimer.joinable()) return;
            {
                std::lock_guard lock(metadata);
                stopping = true;
            }
            reclaimReady.notify_one();
            reclaimer.join();
        }

        static void raise(std::atomic_uint64_t& target, uint64_t value) noexcept {
            auto current = target.load(std::memory_order_relaxed);
            while (current < value && !target.compare_exchange_weak(current, value, std::memory_order_relaxed)) {}
        }

        void open(VerificationBuffer& scratch) {
            if (file) return;
            // An already-admitted spill can be completing with normal I/O queued behind it.
            auto opened = temporary_platform::open(excluded,
#ifdef OMP_WORKSPACE_TEMPORARY_TEST
                temporaryTestRoot(),
#else
                {},
#endif
                memoryBacked, scratch);
#ifdef OMP_WORKSPACE_TEMPORARY_TEST
            if (const auto observer = temporaryTestOpened.load(std::memory_order_acquire)) observer(opened.nativeValue());
#endif
            try {
                reclaimer = std::thread([this] {
#ifdef _WIN32
                    windows::useUserToken();
#endif
                    reclaimLoop();
                });
            } catch (const std::system_error& error) {
                throw Error(Code::resource, std::string("Starting temporary workspace reclamation: ") + error.what());
            }
            file = std::move(opened);
            std::vector<temporary_platform::Exclusion>{}.swap(excluded);
            peakAllocation = std::nullopt;
        }

        void reserve(Extent& extent) {
            std::lock_guard lock(metadata);
            if (generation == std::numeric_limits<uint64_t>::max())
                throw Error(Code::resource, "Temporary workspace generation is exhausted");
            const auto length = static_cast<uint64_t>(extent.length_);
            auto hole = free.end();
            if (length <= largestFree) {
                uint64_t largest = 0;
                for (auto at = free.begin(); at != free.end(); ++at) {
                    const auto available = at->second;
                    if (available >= length) { hole = at; break; }
                    largest = std::max(largest, available);
                }
                // The cached upper bound can be stale after splitting or consuming a hole.
                if (hole == free.end()) largestFree = largest;
            }
            if (hole == free.end() && length > maxOffset - end)
                throw Error(Code::resource, "Temporary workspace offset space is exhausted");

            const bool exact = hole != free.end() && hole->second == length;
            if (!exact) {
                // Prepare the return node before mutating allocator state. Releasing the last reference
                // must work during memory pressure and cannot allocate, even for a newly created hole.
                const auto spare = free.emplace_hint(free.end(), maxOffset + 1, 0);
                extent.recycle_ = free.extract(spare);
            }
            if (hole != free.end()) {
                extent.offset_ = hole->first;
                extent.reused_ = length;
                auto remainder = free.extract(hole);
                if (exact) extent.recycle_ = std::move(remainder);
                else {
                    remainder.key() += length;
                    remainder.mapped() -= length;
                    free.insert(std::move(remainder));
                }
                freeInterior -= length;
            } else {
                extent.offset_ = end;
                const auto eof = fileEnd.load(std::memory_order_relaxed);
                if (eof > end) extent.reused_ = std::min(length, eof - end);
                end += length;
            }
            extent.generation_ = ++generation;
            ++pending;
            pendingBytes += length;
            peakPendingBytes = std::max(peakPendingBytes, pendingBytes);
        }

        void publish(Extent& extent) noexcept {
            std::lock_guard lock(metadata);
            --pending;
            pendingBytes -= extent.length_;
            live += extent.length_;
            ++liveExtents;
            reused += extent.reused_;
            extent.published_ = true;
            requestReclaim();
        }

        void release(Extent& extent) noexcept {
            if (!extent.recycle_) return;
            std::lock_guard lock(metadata);
            if (extent.published_) {
                live -= extent.length_;
                --liveExtents;
            } else {
                --pending;
                pendingBytes -= extent.length_;
            }

            auto start = extent.offset_;
            uint64_t length = extent.length_;
            auto after = free.lower_bound(start);
            if (after != free.begin()) {
                const auto before = std::prev(after);
                if (before->first + before->second == start) {
                    start = before->first;
                    length += before->second;
                    freeInterior -= before->second;
                    free.erase(before);
                }
            }
            if (after != free.end() && start + length == after->first) {
                length += after->second;
                freeInterior -= after->second;
                after = free.erase(after);
            }
            if (start + length == end) end = start;
            else {
                freeInterior += length;
                largestFree = std::max(largestFree, length);
                extent.recycle_.key() = start;
                extent.recycle_.mapped() = length;
                free.insert(after, std::move(extent.recycle_));
            }
            requestReclaim();
        }

        static bool reclaimable(uint64_t tail, uint64_t eof) noexcept {
            return !tail || (eof > tail && eof - tail >= trimTailBytes);
        }

        // Called under metadata. Deletion and failed staging need not wait for either
        // a status request or a filesystem operation to enqueue physical reclamation.
        void requestReclaim() noexcept {
            if (pending || reclaimRequested || !reclaimable(end, fileEnd.load(std::memory_order_relaxed))) return;
            reclaimRequested = true;
            reclaimReady.notify_one();
        }

        void reclaimLoop() {
            std::unique_lock lock(metadata);
            for (;;) {
                reclaimReady.wait(lock, [&] { return stopping || reclaimRequested; });
                if (stopping) return;
                reclaimRequested = false;
                lock.unlock();
                {
                    std::lock_guard gate(admission);
                    measureAndReclaim(false);
                }
                lock.lock();
            }
        }

        void transfer(bool write, uint64_t offset, void* data, size_t length, const std::atomic_bool* cancelled) {
            auto* bytes = static_cast<unsigned char*>(data);
            size_t limit = length;
#ifdef OMP_WORKSPACE_TEMPORARY_TEST
            const auto action = testAction(write ? TemporaryTestPhase::beforeWrite : TemporaryTestPhase::beforeRead, offset, length);
            limit = std::min(length, action.limit);
            if (action.error && limit == length) testError(write, action.error);
#endif
            size_t done = 0;
            while (done < limit) {
                temporary_platform::checkCancelled(cancelled);
                const auto transfer = temporary_platform::transfer(file.get(), write, offset + done, bytes + done,
                    std::min(limit - done, transferWindow), cancelled);
                done += transfer.bytes;
                if (transfer.bytes) {
                    if (write) {
                        written.fetch_add(transfer.bytes, std::memory_order_relaxed);
                        raise(peakFileEnd, offset + done);
                        raise(fileEnd, offset + done);
                    } else read.fetch_add(transfer.bytes, std::memory_order_relaxed);
                }
                if (transfer.error || !transfer.bytes)
                    temporary_platform::ioFailure(write, write ? "Writing temporary workspace extent" : "Reading temporary workspace extent",
                        transfer.error ? transfer.error : write ? temporary_platform::shortTransfer : temporary_platform::eof);
            }
#ifdef OMP_WORKSPACE_TEMPORARY_TEST
            testError(write, action.error);
#endif
            if (done != length)
                temporary_platform::ioFailure(write, write ? "Short temporary workspace write" : "Short temporary workspace read",
                    temporary_platform::shortTransfer);
            temporary_platform::checkCancelled(cancelled);
        }

        void verify(uint64_t offset, const void* data, size_t length, VerificationBuffer& buffer,
                    const std::atomic_bool* cancelled) {
            const auto* source = static_cast<const unsigned char*>(data);
            for (size_t done = 0; done < length;) {
                temporary_platform::checkCancelled(cancelled);
                const auto result = temporary_platform::transfer(file.get(), false, offset + done, buffer.data(),
                    std::min(length - done, buffer.size()), cancelled);
                if (result.bytes) verificationRead.fetch_add(result.bytes, std::memory_order_relaxed);
                if (result.error || !result.bytes)
                    temporary_platform::ioFailure(true, "Verifying temporary workspace extent",
                        result.error ? result.error : temporary_platform::eof);
                if (std::memcmp(source + done, buffer.data(), result.bytes))
                    throw Error(Code::temporaryWrite, "Temporary workspace extent did not match the staged bytes");
                done += result.bytes;
            }
        }

        // Admission is held; no new writer can reserve a range. A released reference may
        // lower end while the filesystem runs, but ranges still alive never reach past trimAt.
        std::optional<uint64_t> measureAndReclaim(bool measure) {
            uint64_t trimAt;
            bool canTrim;
            {
                std::lock_guard lock(metadata);
                trimAt = end;
                canTrim = pending == 0;
            }
            if (!measure && (!canTrim || !reclaimable(trimAt, fileEnd.load(std::memory_order_relaxed))))
                return std::nullopt;
            // At a quiescent tail, observe actual blocks before surrendering them. The logical EOF
            // high-water records real transfers even if stats is first called after release.
            const auto measured = temporary_platform::usage(file.get());
            if (measured.allocated && (!peakAllocation || *measured.allocated > *peakAllocation))
                peakAllocation = measured.allocated;
            if (measured.length) {
                raise(peakFileEnd, *measured.length);
                raise(fileEnd, *measured.length);
            }
            const auto eof = fileEnd.load(std::memory_order_relaxed);
            if (canTrim && reclaimable(trimAt, eof) &&
                (eof > trimAt || (!trimAt && measured.allocated.value_or(0))) &&
                temporary_platform::truncate(file.get(), trimAt)) {
                fileEnd.store(trimAt, std::memory_order_relaxed);
                return temporary_platform::usage(file.get()).allocated;
            }
            return measured.allocated;
        }

        Stats stats() {
            std::lock_guard gate(admission);
            Stats result;
            result.memoryBacked = memoryBacked;
            if (file) {
                result.allocatedBytes = measureAndReclaim(true);
                result.peakAllocatedBytes = peakAllocation;
            }
            result.readBytes = read.load(std::memory_order_relaxed);
            result.writeBytes = written.load(std::memory_order_relaxed);
            result.verificationReadBytes = verificationRead.load(std::memory_order_relaxed);
            {
                std::lock_guard lock(metadata);
                result.liveBytes = live;
                result.fileBytes = fileEnd.load(std::memory_order_relaxed);
                result.peakFileBytes = std::max(result.fileBytes, peakFileEnd.load(std::memory_order_relaxed));
                result.freeBytes = freeInterior + (result.fileBytes > end ? result.fileBytes - end : 0);
                result.pendingBytes = pendingBytes;
                result.peakPendingBytes = peakPendingBytes;
                result.pendingExtents = pending;
                result.liveExtents = liveExtents;
                result.freeExtents = free.size();
                result.reusedBytes = reused;
                const auto [bytes, peak] = allocation->usage();
                result.metadataBytes = bytes;
                result.peakMetadataBytes = peak;
            }
            return result;
        }
    };

    static std::shared_ptr<State> makeState() {
        const auto allocation = std::make_shared<Metadata>();
        return std::allocate_shared<State>(MetadataAllocator<State>(allocation), allocation);
    }

    const std::shared_ptr<State> state_;
};

inline TemporaryPool::Extent::~Extent() { state_->release(*this); }

} // namespace workspace::detail
