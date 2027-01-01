#pragma once

#include "core-storage.hpp"

#include <chrono>
#include <tuple>

namespace workspace::detail {

struct SharedBodyKey {
    uint64_t size;
    std::array<unsigned char, 32> digest;

    bool operator==(const SharedBodyKey& other) const noexcept {
        return size == other.size && digest == other.digest;
    }
};

template<class Body>
class WeakBodyIndex {
    struct EntryKey {
        uint64_t size;
        std::optional<decltype(SharedBodyKey::digest)> digest;
        uint64_t serial;
        bool operator<(const EntryKey& other) const noexcept {
            return std::tie(size, digest, serial) < std::tie(other.size, other.digest, other.serial);
        }
    };
    using Entries = std::map<EntryKey, std::weak_ptr<const Body>, std::less<>,
        CountedAllocator<std::pair<const EntryKey, std::weak_ptr<const Body>>>>;

public:
    // An immutable body owns its registration; its Repo must outlive it.
    class Registration {
        friend class WeakBodyIndex;
        WeakBodyIndex* index_ = nullptr;
        mutable typename Entries::iterator entry_;
    public:
        Registration() = default;
        Registration(const Registration&) = delete;
        Registration& operator=(const Registration&) = delete;
        ~Registration() { if (index_) index_->retire(entry_); }
    };

    struct Stats {
        uint64_t uniqueBytes, uniquePeakBytes;
        size_t uniqueBodies, uniquePeakBodies, indexBytes, indexPeakBytes;
        uint64_t hits, matchedBytes, hashBytes, compareBytes, compareNs;
        uint64_t uniqueBytesHigh, uniquePeakBytesHigh, matchedBytesHigh;
    };

    struct Match {
        std::shared_ptr<const Body> pin;
        bool needsDigest = false;
        uint64_t unkeyedSerial = 0;
        explicit operator bool() const noexcept { return bool(pin); }
    };

    explicit WeakBodyIndex(MemoryCounter& nonEvictable) : indexMemory_(&nonEvictable) {}

    bool tryRegisterUnique(uint64_t size, const std::shared_ptr<const Body>& candidate, Registration& registration) {
        std::lock_guard guard(lock_);
        const auto at = firstOfSize(size);
        if (at != entries_.end() && at->first.size == size) return false;
        insert(at, {size, std::nullopt, ++serial_}, candidate, registration);
        return true;
    }

    // Promote an unkeyed pin or explicitly exclude that incompatible serial
    // before resuming lookup at the same cursor. A keyed pin must be verified
    // outside the lock. No pin means the last miss registered the candidate.
    Match nextOrInsert(const SharedBodyKey& key, uint64_t& after,
            const std::shared_ptr<const Body>& candidate, Registration& registration, uint64_t excludedUnkeyedSerial = 0) {
        std::lock_guard guard(lock_);
        const auto first = firstOfSize(key.size);
        if (first != entries_.end() && first->first.size == key.size && !first->first.digest &&
                first->first.serial != excludedUnkeyedSerial) {
            if (auto pin = first->second.lock()) return {std::move(pin), true, first->first.serial};
        }
        auto at = entries_.upper_bound({key.size, key.digest, after});
        while (at != entries_.end() && at->first.size == key.size && at->first.digest == key.digest) {
            after = at->first.serial;
            if (auto pin = at->second.lock()) return {std::move(pin), false};
            ++at;
        }
        insert(at, {key.size, key.digest, ++serial_}, candidate, registration);
        return {};
    }

    // The caller keeps the immutable incumbent pinned while computing its key
    // and through promotion. Concurrent promotions of that pin are harmless.
    void promote(const Registration& registration, const SharedBodyKey& key) {
        std::lock_guard guard(lock_);
        if (registration.entry_->first.digest) return;
        auto entry = entries_.extract(registration.entry_);
        entry.key().digest = key.digest;
        registration.entry_ = entries_.insert(std::move(entry)).position;
    }

    void recordHit(uint64_t size) noexcept {
        std::lock_guard guard(lock_);
        ++hits_;
        matchedBytes_.add(size);
    }

    Stats stats() const {
        std::lock_guard guard(lock_);
        return {uniqueBytes_.low, uniquePeakBytes_.low, entries_.size(), uniquePeakBodies_,
            indexMemory_.current.load(std::memory_order_relaxed), indexMemory_.peak.load(std::memory_order_relaxed),
            hits_, matchedBytes_.low, hashBytes_.load(std::memory_order_relaxed),
            compareBytes_.load(std::memory_order_relaxed), compareNs_.load(std::memory_order_relaxed),
            uniqueBytes_.high, uniquePeakBytes_.high, matchedBytes_.high};
    }

    // Readers fill their entire requested window or throw. nextData supplies
    // the first byte at or after the offset not proven zero (size at EOF).
    // The caller owns budgeted scratch windows, each min(size, ioChunk) bytes.
    template<class Read, class NextData, class Check>
    SharedBodyKey digest(uint64_t size, unsigned char* buffer, Read&& read, NextData&& nextData, Check&& check) {
        check();
        Sha256 hash;
        Bytes observed{hashBytes_};
        // Keep the ordinary full-content digest. For large logical lengths,
        // all representations use a private key over fixed, nonzero windows.
        // Explicit zeros and holes contribute identically to that key.
        const bool sparse = size > 64 * 1024 * 1024;
        for (uint64_t offset = 0; offset < size;) {
            if (sparse) {
                offset = windowStart(nextData(offset), size);
                if (offset == size) break;
            }
            const auto count = windowBytes(offset, size);
            read(offset, buffer, count);
            observed.count += count;
            if (!sparse) hash.add(buffer, count);
            else if (std::any_of(buffer, buffer + count, [](unsigned char byte) { return byte != 0; })) {
                std::array<unsigned char, 8> position;
                for (size_t i = 0; i < position.size(); ++i)
                    position[i] = static_cast<unsigned char>(offset >> (8 * i));
                hash.add(position.data(), position.size());
                hash.add(buffer, count);
            }
            offset += count;
            check();
        }
        return {size, hash.finishBytes()};
    }

    template<class ReadLeft, class ReadRight, class NextLeft, class NextRight, class Check>
    bool equal(uint64_t size, unsigned char* left, unsigned char* right, ReadLeft&& readLeft, ReadRight&& readRight,
               NextLeft&& nextLeft, NextRight&& nextRight, Check&& check) {
        CompareTime time{compareNs_};
        Bytes observed{compareBytes_};
        check();
        for (uint64_t offset = 0; offset < size;) {
            offset = windowStart(std::min(nextLeft(offset), nextRight(offset)), size);
            if (offset == size) break;
            const auto count = windowBytes(offset, size);
            readLeft(offset, left, count);
            observed.count += count;
            readRight(offset, right, count);
            observed.count += count;
            check();
            if (std::memcmp(left, right, count) != 0) return false;
            offset += count;
        }
        return true;
    }

private:
    struct Bytes {
        std::atomic<uint64_t>& total;
        uint64_t count = 0;
        ~Bytes() { total.fetch_add(count, std::memory_order_relaxed); }
    };
    struct CompareTime {
        std::atomic<uint64_t>& total;
        using Clock = std::chrono::steady_clock;
        Clock::time_point start = Clock::now();
        ~CompareTime() {
            const auto elapsed = std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now() - start);
            total.fetch_add(static_cast<uint64_t>(elapsed.count()), std::memory_order_relaxed);
        }
    };

    struct ByteTotal {
        uint64_t high = 0, low = 0;
        void add(uint64_t bytes) noexcept {
            if (low > UINT64_MAX - bytes) ++high;
            low += bytes;
        }
        void subtract(uint64_t bytes) noexcept {
            if (low < bytes) --high;
            low -= bytes;
        }
        bool operator<(const ByteTotal& other) const noexcept {
            return std::tie(high, low) < std::tie(other.high, other.low);
        }
    };

    mutable std::mutex lock_;
    MemoryCounter indexMemory_;
    Entries entries_{typename Entries::allocator_type(indexMemory_)};
    uint64_t serial_ = 0, hits_ = 0;
    ByteTotal uniqueBytes_, uniquePeakBytes_, matchedBytes_;
    size_t uniquePeakBodies_ = 0;
    std::atomic<uint64_t> hashBytes_{0}, compareBytes_{0}, compareNs_{0};

    typename Entries::const_iterator firstOfSize(uint64_t size) const {
        return entries_.lower_bound({size, std::nullopt, 0});
    }

    void insert(typename Entries::const_iterator at, EntryKey key,
                const std::shared_ptr<const Body>& candidate, Registration& registration) {
        registration.entry_ = entries_.emplace_hint(at, std::move(key), candidate);
        registration.index_ = this;
        uniqueBytes_.add(key.size);
        uniquePeakBytes_ = std::max(uniquePeakBytes_, uniqueBytes_);
        uniquePeakBodies_ = std::max(uniquePeakBodies_, entries_.size());
    }

    void retire(typename Entries::iterator entry) noexcept {
        std::lock_guard guard(lock_);
        uniqueBytes_.subtract(entry->first.size);
        entries_.erase(entry);
    }

    static uint64_t windowStart(uint64_t next, uint64_t size) noexcept {
        return next >= size ? size : next - next % ioChunk;
    }
    static size_t windowBytes(uint64_t offset, uint64_t size) noexcept {
        return static_cast<size_t>(std::min<uint64_t>(ioChunk, size - offset));
    }
};

} // namespace workspace::detail
