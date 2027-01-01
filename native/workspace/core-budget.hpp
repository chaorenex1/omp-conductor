#pragma once

#include "core.hpp"
#include <array>
#include <cassert>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <new>

namespace workspace::detail {

inline constexpr size_t defaultBudgetBytes = 80 * 1024 * 1024;
inline constexpr size_t defaultIoHeadroomBytes = 47 * 1024 * 1024;
inline constexpr size_t defaultCompletionBytes = 1024 * 1024;

enum class BudgetClass { clean, privatePayload, reclaimable, io };

struct BudgetUsage {
    size_t usedBytes = 0, reservedBytes = 0, pinnedBytes = 0;
};

struct BudgetPoint : BudgetUsage {
    std::array<BudgetUsage, 4> byClass{};
    size_t completionBytes = 0; // Subset of io used + reserved, not an additional allocation.
    uint64_t sequence = 0;

    size_t bytes() const noexcept { return usedBytes + reservedBytes; }
};

struct BudgetSnapshot {
    size_t limitBytes, ioHeadroomBytes, completionLimitBytes;
    BudgetPoint current, peak, usedPeak, reservedPeak, pinnedPeak;
    size_t queuedRequests, peakQueuedRequests;
    uint64_t waitedRequests, cancelledRequests, admittedRequests; // FIFO only; admission is not I/O completion.
};

template<class T> class BudgetAllocator;

class Budget {
public:
    // Tickets and allocators borrow the provider ledger; destroy them before their Budget.
    class Ticket {
    public:
        Ticket() noexcept = default;
        Ticket(const Ticket&) = delete;
        Ticket& operator=(const Ticket&) = delete;
        Ticket(Ticket&& other) noexcept { take(other); }
        Ticket& operator=(Ticket&& other) noexcept {
            if (this != &other) {
                reset();
                take(other);
            }
            return *this;
        }
        ~Ticket() { reset(); }

        explicit operator bool() const noexcept { return budget_ != nullptr; }
        size_t bytes() const noexcept { return bytes_; }

        // Hold the reservation before allocating. Convert to used only when the bytes exist.
        void commit() noexcept {
            if (!budget_ || committed_) return;
            if (bytes_) budget_->commit(*this);
            committed_ = true;
        }
        // Set on the first pin and clear on the last; the allocation owner serializes pin transitions.
        void setPinned(bool pinned) noexcept {
            assert(!pinned || committed_);
            if (!budget_ || pinned_ == pinned) return;
            if (bytes_) budget_->setPinned(*this, pinned);
            pinned_ = pinned;
        }
        bool tryTransfer(BudgetClass next) {
            return budget_ && (kind_ == next || budget_->tryTransfer(*this, next));
        }

        // Refund surplus reservation, or release used bytes after the backing has been freed.
        void shrinkTo(size_t remaining) noexcept {
            assert(remaining <= bytes_);
            if (remaining == bytes_) return;
            budget_->release(kind_, bytes_ - remaining, committed_, pinned_, completion_);
            bytes_ = remaining;
        }
        void reset() noexcept {
            shrinkTo(0);
            budget_ = nullptr;
        }
        // Aggregate matching allocations without touching the ledger or adding per-allocation storage.
        void absorb(Ticket&& other) noexcept {
            assert(this != &other && budget_ && budget_ == other.budget_ && kind_ == other.kind_ &&
                   committed_ == other.committed_ && pinned_ == other.pinned_ && completion_ == other.completion_);
            bytes_ += other.bytes_;
            other.bytes_ = 0;
            other.budget_ = nullptr;
        }

    private:
        friend class Budget;
        template<class T> friend class BudgetAllocator;

        Budget* budget_ = nullptr;
        size_t bytes_ = 0;
        BudgetClass kind_ = BudgetClass::io;
        bool committed_ = false, pinned_ = false, completion_ = false;

        Ticket(Budget& budget, BudgetClass kind, size_t bytes, bool completion) noexcept
            : budget_(&budget), bytes_(bytes), kind_(kind), completion_(completion) {}
        void take(Ticket& other) noexcept {
            budget_ = std::exchange(other.budget_, nullptr);
            bytes_ = std::exchange(other.bytes_, 0);
            kind_ = other.kind_;
            committed_ = other.committed_;
            pinned_ = other.pinned_;
            completion_ = other.completion_;
        }
        // The allocator now owns this live charge and will release it on deallocation.
        void detach() noexcept {
            bytes_ = 0;
            budget_ = nullptr;
        }
    };

    explicit Budget(size_t totalBytes, size_t ioHeadroomBytes = 0, size_t completionBytes = 0)
        : limit_(totalBytes), ioHeadroom_(ioHeadroomBytes), completionLimit_(completionBytes) {
        if (completionLimit_ > limit_ || ioHeadroom_ > limit_ - completionLimit_)
            throw std::invalid_argument("Invalid workspace budget headroom");
    }
    Budget(const Budget&) = delete;
    Budget& operator=(const Budget&) = delete;

    Ticket tryReserve(BudgetClass kind, size_t bytes) {
        if (!bytes) return Ticket(*this, kind, 0, false);
        const std::lock_guard lock(mutex_);
        if (first_ || !fits(kind, bytes)) return {};
        return admit(kind, bytes, false);
    }
    Ticket reserveNow(BudgetClass kind, size_t bytes) {
        auto ticket = tryReserve(kind, bytes);
        if (!ticket) throw Error(Code::resource, "Workspace memory budget exhausted");
        return ticket;
    }

    // Only an outermost, lock-free operation may queue, with one plan for all nested scratch.
    // Resident owners may never release (e.g. open files); do not queue behind their bytes.
    Ticket reserve(BudgetClass kind, size_t bytes, const std::atomic_bool* cancelled = nullptr) {
        const auto isCancelled = [cancelled] { return cancelled && cancelled->load(std::memory_order_acquire); };
        if (isCancelled()) throwCancelled();
        if (kind != BudgetClass::io || !bytes) return reserveNow(kind, bytes);

        std::unique_lock lock(mutex_);
        if (!first_ && fits(kind, bytes)) return admit(kind, bytes, false);
        if (bytes > normalLimit() - residentBytes()) {
            lock.unlock();
            throw Error(Code::resource, "Workspace I/O request does not fit beside resident allocations");
        }
        Waiter waiter{last_, nullptr, bytes};
        enqueue(waiter);
        bool withdrawn;
        try {
            for (;;) {
                withdrawn = isCancelled();
                if (withdrawn || (first_ == &waiter && fits(kind, bytes))) break;
                // Some platform tokens can only be sampled, not subscribed to.
                if (cancelled) changed_.wait_for(lock, std::chrono::milliseconds(10));
                else changed_.wait(lock);
            }
        } catch (...) {
            unlink(waiter);
            if (headFits()) changed_.notify_all();
            throw;
        }
        unlink(waiter);
        if (withdrawn) {
            ++cancelledRequests_;
            const bool wake = headFits();
            lock.unlock();
            if (wake) changed_.notify_all();
            throwCancelled();
        }
        auto ticket = admit(kind, bytes, false);
        ++admittedRequests_;
        const bool wake = headFits();
        lock.unlock();
        if (wake) changed_.notify_all();
        return ticket;
    }

    // The protected lane is only for bounded work needed to finish or release existing resources.
    // It never queues or borrows, so completion does not depend on admitting regular I/O.
    Ticket reserveCompletion(size_t bytes) {
        if (!bytes) return Ticket(*this, BudgetClass::io, 0, true);
        {
            const std::lock_guard lock(mutex_);
            if (bytes <= completionLimit_ - current_.completionBytes)
                return admit(BudgetClass::io, bytes, true);
        }
        throw Error(Code::resource, "Workspace completion budget exhausted");
    }

    // Store the caller's cancelled flag first. Taking the mutex prevents a lost wake before wait().
    void notifyCancellation() {
        const std::lock_guard lock(mutex_);
        if (first_) changed_.notify_all();
    }

    BudgetSnapshot snapshot() const {
        const std::lock_guard lock(mutex_);
        return {limit_, ioHeadroom_, completionLimit_, current_, peak_, usedPeak_, reservedPeak_, pinnedPeak_,
                queuedRequests_, peakQueuedRequests_, waitedRequests_, cancelledRequests_, admittedRequests_};
    }

private:
    template<class T> friend class BudgetAllocator;

    struct Waiter {
        Waiter* prev;
        Waiter* next;
        size_t bytes;
    };

    const size_t limit_, ioHeadroom_, completionLimit_;
    mutable std::mutex mutex_;
    std::condition_variable changed_;
    BudgetPoint current_, peak_, usedPeak_, reservedPeak_, pinnedPeak_;
    Waiter* first_ = nullptr;
    Waiter* last_ = nullptr;
    size_t queuedRequests_ = 0, peakQueuedRequests_ = 0;
    uint64_t waitedRequests_ = 0, cancelledRequests_ = 0, admittedRequests_ = 0;

    static constexpr size_t index(BudgetClass kind) noexcept { return static_cast<size_t>(kind); }
    [[noreturn]] static void throwCancelled() { throw Error(Code::cancelled, "Workspace memory reservation cancelled"); }

    size_t normalLimit() const noexcept { return limit_ - completionLimit_; }
    size_t residentBytes() const noexcept {
        const auto& io = current_.byClass[index(BudgetClass::io)];
        return current_.bytes() - (io.usedBytes + io.reservedBytes);
    }
    bool fits(BudgetClass kind, size_t bytes) const noexcept {
        const auto normalBytes = current_.bytes() - current_.completionBytes;
        if (bytes > normalLimit() - normalBytes) return false;
        return kind == BudgetClass::io || bytes <= normalLimit() - ioHeadroom_ - residentBytes();
    }
    bool headFits() const noexcept { return first_ && fits(BudgetClass::io, first_->bytes); }

    void enqueue(Waiter& waiter) noexcept {
        if (last_) last_->next = &waiter;
        else first_ = &waiter;
        last_ = &waiter;
        ++waitedRequests_;
        if (++queuedRequests_ > peakQueuedRequests_) peakQueuedRequests_ = queuedRequests_;
    }
    void unlink(const Waiter& waiter) noexcept {
        if (waiter.prev) waiter.prev->next = waiter.next;
        else first_ = waiter.next;
        if (waiter.next) waiter.next->prev = waiter.prev;
        else last_ = waiter.prev;
        --queuedRequests_;
    }

    Ticket admit(BudgetClass kind, size_t bytes, bool completion) noexcept {
        current_.reservedBytes += bytes;
        current_.byClass[index(kind)].reservedBytes += bytes;
        if (completion) current_.completionBytes += bytes;
        ++current_.sequence;
        if (current_.bytes() > peak_.bytes()) peak_ = current_;
        if (current_.reservedBytes > reservedPeak_.reservedBytes) reservedPeak_ = current_;
        return Ticket(*this, kind, bytes, completion);
    }
    void commit(const Ticket& ticket) noexcept {
        const std::lock_guard lock(mutex_);
        auto& category = current_.byClass[index(ticket.kind_)];
        current_.reservedBytes -= ticket.bytes_;
        category.reservedBytes -= ticket.bytes_;
        current_.usedBytes += ticket.bytes_;
        category.usedBytes += ticket.bytes_;
        ++current_.sequence;
        if (current_.usedBytes > usedPeak_.usedBytes) usedPeak_ = current_;
    }
    void setPinned(const Ticket& ticket, bool pinned) noexcept {
        const std::lock_guard lock(mutex_);
        auto& category = current_.byClass[index(ticket.kind_)];
        ++current_.sequence;
        if (pinned) {
            current_.pinnedBytes += ticket.bytes_;
            category.pinnedBytes += ticket.bytes_;
            if (current_.pinnedBytes > pinnedPeak_.pinnedBytes) pinnedPeak_ = current_;
        } else {
            current_.pinnedBytes -= ticket.bytes_;
            category.pinnedBytes -= ticket.bytes_;
        }
    }
    bool tryTransfer(Ticket& ticket, BudgetClass next) {
        if (ticket.completion_) return false;
        const std::lock_guard lock(mutex_);
        if (ticket.bytes_ && ticket.kind_ == BudgetClass::io && next != BudgetClass::io &&
            (first_ || ticket.bytes_ > normalLimit() - ioHeadroom_ - residentBytes())) return false;
        auto& from = current_.byClass[index(ticket.kind_)];
        auto& to = current_.byClass[index(next)];
        if (ticket.committed_) {
            from.usedBytes -= ticket.bytes_;
            to.usedBytes += ticket.bytes_;
        } else {
            from.reservedBytes -= ticket.bytes_;
            to.reservedBytes += ticket.bytes_;
        }
        if (ticket.pinned_) {
            from.pinnedBytes -= ticket.bytes_;
            to.pinnedBytes += ticket.bytes_;
        }
        ticket.kind_ = next;
        if (ticket.bytes_) ++current_.sequence;
        return true;
    }
    void release(BudgetClass kind, size_t bytes, bool committed, bool pinned, bool completion) noexcept {
        if (!bytes) return;
        bool wake;
        {
            const std::lock_guard lock(mutex_);
            auto& category = current_.byClass[index(kind)];
            if (committed) {
                current_.usedBytes -= bytes;
                category.usedBytes -= bytes;
            } else {
                current_.reservedBytes -= bytes;
                category.reservedBytes -= bytes;
            }
            if (pinned) {
                current_.pinnedBytes -= bytes;
                category.pinnedBytes -= bytes;
            }
            if (completion) current_.completionBytes -= bytes;
            ++current_.sequence;
            wake = !completion && headFits();
        }
        if (wake) changed_.notify_all();
    }
};

// Charge allocator-rebound types (including container nodes and shared control blocks) before allocation.
template<class T>
class BudgetAllocator {
public:
    using value_type = T;

    BudgetAllocator(Budget& budget, BudgetClass kind, MemoryCounter* submeter = nullptr, bool completion = false) noexcept
        : budget_(&budget), kind_(completion ? BudgetClass::io : kind), submeter_(submeter), completion_(completion) {
        assert(!completion || kind == BudgetClass::io);
    }
    template<class U>
    BudgetAllocator(const BudgetAllocator<U>& other) noexcept
        : budget_(other.budget_), kind_(other.kind_), submeter_(other.submeter_), completion_(other.completion_) {}

    T* allocate(size_t count) {
        if (count > std::numeric_limits<size_t>::max() / sizeof(T)) throw std::bad_array_new_length();
        const size_t bytes = count * sizeof(T);
        auto ticket = completion_ ? budget_->reserveCompletion(bytes) : budget_->reserveNow(kind_, bytes);
        auto* memory = std::allocator<T>{}.allocate(count);
        ticket.commit();
        if (submeter_) submeter_->add(bytes);
        ticket.detach();
        return memory;
    }
    void deallocate(T* memory, size_t count) noexcept {
        std::allocator<T>{}.deallocate(memory, count);
        const size_t bytes = count * sizeof(T);
        if (submeter_) submeter_->subtract(bytes);
        budget_->release(kind_, bytes, true, false, completion_);
    }
    template<class U> bool operator==(const BudgetAllocator<U>& other) const noexcept {
        return budget_ == other.budget_ && kind_ == other.kind_ && submeter_ == other.submeter_ &&
               completion_ == other.completion_;
    }
    template<class U> bool operator!=(const BudgetAllocator<U>& other) const noexcept { return !(*this == other); }

private:
    template<class U> friend class BudgetAllocator;
    Budget* budget_;
    BudgetClass kind_;
    MemoryCounter* submeter_;
    bool completion_;
};

} // namespace workspace::detail
