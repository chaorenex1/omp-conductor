#include "../native/workspace/core-budget.hpp"
#include <algorithm>
#include <future>
#include <iostream>
#include <thread>

using workspace::Code;
using workspace::Error;
using workspace::detail::Budget;
using workspace::detail::BudgetAllocator;
using workspace::detail::BudgetClass;
using workspace::detail::BudgetPoint;
using workspace::detail::MemoryCounter;
using namespace std::chrono_literals;

static void require(bool condition, const char* message) {
    if (!condition) throw std::runtime_error(message);
}

template<class Fn>
static void requireError(Code expected, Fn fn) {
    try {
        fn();
    } catch (const Error& failure) {
        require(failure.code == expected, "wrong budget error");
        return;
    }
    throw std::runtime_error("missing budget error");
}

static void conserved(const BudgetPoint& point, size_t limit) {
    size_t used = 0, reserved = 0, pinned = 0;
    for (const auto& category : point.byClass) {
        used += category.usedBytes;
        reserved += category.reservedBytes;
        pinned += category.pinnedBytes;
        require(category.pinnedBytes <= category.usedBytes, "pins exceed owned allocations");
    }
    const auto& io = point.byClass[static_cast<size_t>(BudgetClass::io)];
    require(used == point.usedBytes && reserved == point.reservedBytes && pinned == point.pinnedBytes &&
            point.bytes() <= limit && point.completionBytes <= io.usedBytes + io.reservedBytes,
            "instantaneous categories do not conserve the provider budget");
}

static void accountingAndTransfers() {
    Budget budget(100, 25, 10);
    auto clean = budget.reserveNow(BudgetClass::clean, 48);
    auto payload = budget.reserveNow(BudgetClass::privatePayload, 17);
    require(!budget.tryReserve(BudgetClass::reclaimable, 1), "resident allocation consumed I/O headroom");
    clean.commit();
    payload.commit();
    auto io = budget.reserveNow(BudgetClass::io, 25);
    const auto reserved = budget.snapshot();
    io.commit();
    io.setPinned(true);
    require(!io.tryTransfer(BudgetClass::reclaimable), "transfer bypassed resident ceiling");
    auto finish = budget.reserveCompletion(10);
    const auto pinned = budget.snapshot();
    require(pinned.current.usedBytes == 90 && pinned.current.reservedBytes == 10 &&
            pinned.current.pinnedBytes == 25 && pinned.current.completionBytes == 10,
            "completion or pins counted outside their original allocation");
    finish.commit();
    requireError(Code::resource, [&] { budget.reserveCompletion(1); });
    requireError(Code::resource, [&] { budget.reserve(BudgetClass::io, 26); });
    payload.reset();
    io.shrinkTo(17);
    require(io.tryTransfer(BudgetClass::reclaimable), "eligible backing transfer was rejected");
    const auto moved = budget.snapshot();
    require(moved.current.bytes() == 75 && moved.current.pinnedBytes == 17 &&
            moved.current.byClass[2].pinnedBytes == 17 && moved.current.byClass[3].pinnedBytes == 0,
            "transfer lost or double counted the existing pin");
    auto owner = std::move(io);
    require(!io && owner.bytes() == 17, "move did not transfer allocation ownership");
    auto additional = budget.reserveNow(BudgetClass::reclaimable, 0);
    owner.setPinned(false);
    additional.commit();
    additional.absorb(std::move(owner));
    auto growth = budget.reserveNow(BudgetClass::io, 4);
    growth.shrinkTo(3);
    growth.commit();
    require(!growth.tryTransfer(BudgetClass::reclaimable), "aggregate growth exceeded the ceiling");
    auto relinquished = budget.reserveNow(BudgetClass::io, 5);
    relinquished.reset(); // Failure before allocation refunds pending rather than used bytes.
    clean.reset();
    require(growth.tryTransfer(BudgetClass::reclaimable), "release did not make room for transfer");
    additional.absorb(std::move(growth));
    require(additional.bytes() == 20 && budget.snapshot().current.usedBytes == 30, "suballocation accounting leaked");
    additional.reset();
    finish.reset();
    const auto end = budget.snapshot();
    require(end.current.bytes() == 0 && end.current.pinnedBytes == 0, "last backing release leaked accounting");
    require(reserved.current.usedBytes == 65 && reserved.current.reservedBytes == 25,
            "retained snapshot changed after commit");
    require(end.peak.bytes() == 100 && end.peak.usedBytes == 90 && end.peak.reservedBytes == 10 &&
            end.usedPeak.usedBytes == 100 && end.reservedPeak.reservedBytes == 65 &&
            end.pinnedPeak.pinnedBytes == 25 && end.pinnedPeak.byClass[3].pinnedBytes == 25,
            "high-water snapshots mixed times or dropped reservations");
    conserved(end.current, end.limitBytes);
    conserved(end.peak, end.limitBytes);
    conserved(end.usedPeak, end.limitBytes);
    conserved(end.reservedPeak, end.limitBytes);
    conserved(end.pinnedPeak, end.limitBytes);
}

static void allocatorExceptionSafety() {
    Budget budget(512, 64, 32);
    MemoryCounter submeter;
    BudgetAllocator<unsigned char> allocator(budget, BudgetClass::reclaimable, &submeter);
    {
        std::vector<unsigned char, decltype(allocator)> bytes(allocator);
        bytes.resize(64, 42);
        const auto before = budget.snapshot();
        require(before.current.usedBytes == bytes.capacity() && submeter.current == bytes.capacity(),
                "allocator measured length instead of owned capacity");
        // The new backing alone fits, but the vector must keep the old bytes until copying succeeds.
        requireError(Code::resource, [&] { bytes.reserve(417 - bytes.capacity()); });
        const auto after = budget.snapshot();
        require(after.current.bytes() == before.current.bytes() && after.current.reservedBytes == 0 &&
                bytes.size() == 64 && std::all_of(bytes.begin(), bytes.end(), [](auto b) { return b == 42; }),
                "failed replacement changed existing bytes or retained a reservation");
    }
    std::weak_ptr<unsigned char> weak;
    {
        auto item = std::allocate_shared<unsigned char>(allocator, static_cast<unsigned char>(9));
        weak = item;
        require(*item == 9 && budget.snapshot().current.usedBytes > sizeof(unsigned char),
                "allocator did not charge the rebound shared ownership block");
    }
    require(weak.expired() && budget.snapshot().current.usedBytes != 0, "weak control backing was released too early");
    weak.reset();
    struct ConstructionFailure {};
    struct CannotConstruct { CannotConstruct() { throw ConstructionFailure{}; } };
    bool threw = false;
    try {
        static_cast<void>(std::allocate_shared<CannotConstruct>(allocator));
    } catch (const ConstructionFailure&) {
        threw = true;
    }
    require(threw && submeter.current == 0 && budget.snapshot().current.bytes() == 0,
            "failed construction or last weak release leaked actual backing");
}

class Request {
public:
    Request(Budget& budget, size_t bytes, bool hold = false, bool cancellable = true)
        : budget_(budget), result_(done_.get_future()), release_(releaseSignal_.get_future()),
          thread_([this, bytes, hold, cancellable] {
              try {
                  auto ticket = budget_.reserve(BudgetClass::io, bytes, cancellable ? &cancelled_ : nullptr);
                  ticket.commit();
                  ticket.setPinned(true);
                  done_.set_value(std::nullopt);
                  if (hold) release_.wait();
              } catch (const Error& failure) {
                  done_.set_value(failure.code);
              } catch (...) {
                  done_.set_exception(std::current_exception());
              }
          }) {}
    ~Request() {
        cancel();
        if (!released_) release();
        thread_.join();
    }
    void cancel(bool wake = true) {
        cancelled_.store(true, std::memory_order_release);
        if (wake) budget_.notifyCancellation();
    }
    void release() {
        releaseSignal_.set_value();
        released_ = true;
    }
    std::optional<Code> result() {
        require(result_.wait_for(3s) == std::future_status::ready, "queued operation never completed");
        return result_.get();
    }

private:
    Budget& budget_;
    std::atomic_bool cancelled_{false};
    std::promise<std::optional<Code>> done_;
    std::future<std::optional<Code>> result_;
    std::promise<void> releaseSignal_;
    std::future<void> release_;
    bool released_ = false;
    std::thread thread_;
};

static void observeQueue(const Budget& budget, size_t expected) {
    const auto deadline = std::chrono::steady_clock::now() + 3s;
    while (budget.snapshot().queuedRequests != expected) {
        require(std::chrono::steady_clock::now() < deadline, "queue never reached expected depth");
        std::this_thread::yield();
    }
}

static void allHeldCancellationAndProgress() {
    Budget budget(64, 0, 8);
    auto large = budget.reserve(BudgetClass::io, 40);
    auto small = budget.reserve(BudgetClass::io, 16);
    large.commit();
    small.commit();
    large.setPinned(true);
    small.setPinned(true);
    {
        Request head(budget, 32);
        observeQueue(budget, 1);
        Request survivor(budget, 56, true);
        observeQueue(budget, 2);
        Request middle(budget, 1);
        observeQueue(budget, 3);
        Request follower(budget, 8);
        observeQueue(budget, 4);
        middle.cancel(false); // Exercise platform tokens without an explicit wake callback.
        require(middle.result() == Code::cancelled, "middle cancellation did not detach its reservation request");
        head.cancel();
        require(head.result() == Code::cancelled, "head cancellation depended on releasing I/O");
        observeQueue(budget, 2);
        {
            BudgetAllocator<unsigned char> allocator(budget, BudgetClass::io, nullptr, true);
            auto* completion = allocator.allocate(8);
            const auto held = budget.snapshot();
            allocator.deallocate(completion, 8);
            require(held.current.pinnedBytes == 56 && held.current.completionBytes == 8 && held.current.bytes() == 64,
                    "pinned I/O prevented bounded completion");
            require(held.current.reservedBytes == 0 && held.cancelledRequests == 2,
                    "cancelled request retained credit or was not observed");
        }
        small.reset();
        require(!budget.tryReserve(BudgetClass::io, 1), "new allocation barged ahead of the queued head");
        observeQueue(budget, 2);
        large.reset();
        require(!survivor.result(), "surviving queue head failed after release");
        observeQueue(budget, 1);
        const auto admitted = budget.snapshot();
        require(admitted.current.pinnedBytes == 56 && admitted.admittedRequests == 1,
                "follower bypassed the surviving head");
        survivor.release();
        require(!follower.result(), "follower did not progress after the head released");
    }
    const auto end = budget.snapshot();
    require(end.current.bytes() == 0 && end.current.pinnedBytes == 0 && end.queuedRequests == 0 &&
            end.waitedRequests == 4 && end.peakQueuedRequests == 4 &&
            end.cancelledRequests == 2 && end.admittedRequests == 2 && end.pinnedPeak.pinnedBytes == 56,
            "queue or ledger failed to return to baseline");
    conserved(end.peak, end.limitBytes);
}

static void releaseWakesWaiterWithoutToken() {
    Budget budget(8);
    auto held = budget.reserve(BudgetClass::io, 8);
    held.commit();
    held.setPinned(true);
    Request waiter(budget, 8, /*hold=*/false, /*cancellable=*/false);
    // On failure, release capacity before the waiter's destructor sends its rescue wake and joins.
    auto outstanding = std::move(held);
    observeQueue(budget, 1);
    outstanding.reset();
    require(!waiter.result(), "untokened request failed after capacity release");
}

int main() {
    try {
        accountingAndTransfers();
        allocatorExceptionSafety();
        allHeldCancellationAndProgress();
        releaseWakesWaiterWithoutToken();
        std::cout << "workspace budget accounting, cancellation and FIFO progress passed\n";
        return 0;
    } catch (const std::exception& failure) {
        std::cerr << failure.what() << '\n';
        return 1;
    }
}
