#include "core-budget-test.hpp"
#include "../native/workspace/core-budget.hpp"
#include "../native/workspace/core-storage.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <condition_variable>
#include <fstream>
#include <future>
#include <iostream>
#include <mutex>
#include <optional>
#include <thread>
#include <vector>

using namespace workspace;
using namespace workspace::detail;
using namespace std::chrono_literals;
namespace fs = std::filesystem;

void (*workspace::detail::privateWritePinnedForTest)(std::string_view) = nullptr;

namespace {
constexpr char path[] = "pressure.bin";
constexpr size_t writeWindow = 2 * blockSize;
// Six real write windows fit before resident bytes; the Engine's production limit
// is not used as a threshold in this deterministic, test-only contention fixture.
constexpr size_t normalBytes = 6 * writeWindow;
constexpr size_t completionBytes = 4 * blockSize;
constexpr auto ioIndex = static_cast<size_t>(BudgetClass::io);

void require(bool passed, const char* message) {
    if (!passed) throw std::runtime_error(message);
}

struct Gate {
    std::mutex mutex;
    std::condition_variable changed;
    size_t arrived = 0, permits = 0;

    void enter() {
        std::unique_lock lock(mutex);
        const auto ordinal = ++arrived;
        changed.notify_all();
        require(changed.wait_for(lock, 15s, [&] { return ordinal <= permits; }), "pinned write release timed out");
    }
    void await(size_t count) {
        std::unique_lock lock(mutex);
        require(changed.wait_for(lock, 5s, [&] { return arrived == count; }), "real write did not pin its scratch window");
    }
    void release(size_t count = SIZE_MAX) {
        const std::lock_guard lock(mutex);
        permits = count;
        changed.notify_all();
    }
};

Gate* holderGate = nullptr;
Gate* successorGate = nullptr;

struct Actor {
    std::shared_ptr<View> view;
    Handle file;
    std::atomic_bool cancelled{false};
    Actor(Engine& engine, std::string group) : view(engine.openView(group, 1)), file(view->create(path, fileMode)) {}

    size_t write(unsigned char value, bool cancellable = true) {
        std::array<unsigned char, blockSize> data;
        data.fill(value);
        return view->write(file, 0, data.data(), data.size(), false, false, cancellable ? &cancelled : nullptr);
    }
    void check(unsigned char value) {
        std::array<unsigned char, blockSize> actual;
        auto reader = view->open(path);
        require(view->read(reader, 0, actual.data(), actual.size()) == actual.size(), "readback was short");
        require(std::all_of(actual.begin(), actual.end(), [=](auto byte) { return byte == value; }),
                "acknowledged bytes were changed or partial write was accepted");
        require(view->stat(file).size == actual.size(), "budget pressure changed the confirmed logical size");
    }
};

struct ReleaseOnFailure {
    Gate& holders;
    Gate& successor;
    Budget& budget;
    std::array<std::unique_ptr<Actor>, 3>& actors;
    ~ReleaseOnFailure() {
        for (auto& actor : actors) actor->cancelled.store(true, std::memory_order_release);
        holders.release();
        successor.release();
        budget.notifyCancellation();
    }
};

void sample(std::ofstream& evidence, const char* phase, const BudgetSnapshot& stats,
            std::optional<uint64_t> temporaryWriteBytes = {}) {
    static const auto started = std::chrono::steady_clock::now();
    const auto elapsed = std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now() - started);
    evidence << "{\"phase\":\"" << phase << "\",\"elapsedNs\":" << elapsed.count() << ",\"limitBytes\":" << stats.limitBytes
             << ",\"normalBytes\":" << stats.limitBytes - stats.completionLimitBytes
             << ",\"usedBytes\":" << stats.current.usedBytes << ",\"reservedBytes\":" << stats.current.reservedBytes
             << ",\"pinnedBytes\":" << stats.current.pinnedBytes << ",\"ioPinnedBytes\":" << stats.current.byClass[ioIndex].pinnedBytes
             << ",\"completionBytes\":" << stats.current.completionBytes << ",\"queued\":" << stats.queuedRequests
             << ",\"waited\":" << stats.waitedRequests << ",\"cancelled\":" << stats.cancelledRequests
             << ",\"admitted\":" << stats.admittedRequests
             << ",\"admittedPeakBytes\":" << stats.peak.bytes() << ",\"sequence\":" << stats.current.sequence;
    if (temporaryWriteBytes) evidence << ",\"temporaryWriteBytes\":" << *temporaryWriteBytes;
    evidence << "}\n" << std::flush;
    require(evidence.good(), "could not write budget evidence");
}

BudgetSnapshot awaitQueue(Budget& budget, size_t count) {
    const auto deadline = std::chrono::steady_clock::now() + 5s;
    for (;;) {
        const auto stats = budget.snapshot();
        if (stats.queuedRequests == count) return stats;
        require(std::chrono::steady_clock::now() < deadline, "real I/O did not reach the expected queue depth");
        std::this_thread::sleep_for(1ms);
    }
}

void waitCancelled(std::future<size_t>& operation) {
    require(operation.wait_for(5s) == std::future_status::ready, "queued write did not finish on cancellation while still pinned");
    try { (void)operation.get(); }
    catch (const Error& error) {
        require(error.code == Code::cancelled, "queued write did not return explicit cancellation");
        return;
    }
    throw std::runtime_error("cancelled write was acknowledged");
}

void pressure(Engine& engine, Budget& budget, std::ofstream& evidence) {
    std::array<std::unique_ptr<Actor>, 3> waiters;
    for (size_t i = 0; i < waiters.size(); ++i) {
        waiters[i] = std::make_unique<Actor>(engine, "waiter-" + std::to_string(i));
        require(waiters[i]->write(static_cast<unsigned char>(0x41 + i)) == blockSize, "pre-pressure acknowledged write failed");
    }
    const auto baseline = budget.snapshot();
    require(baseline.current.reservedBytes == 0 && baseline.current.pinnedBytes == 0, "pre-pressure work did not drain");
    const auto coldPool = engine.stats().temporaryWriteBytes;
    require(coldPool == 0, "pressure diagnostic incorrectly prewarmed its temporary pool");
    sample(evidence, "baseline", baseline, coldPool);

    Gate held, survivor;
    holderGate = &held;
    successorGate = &survivor;
    privateWritePinnedForTest = [](std::string_view group) {
        if (group.compare(0, 7, "holder-") == 0) holderGate->enter();
        else if (group == "waiter-2") successorGate->enter();
    };
    // Declare threads after their actors and before the guard: on failure the guard
    // releases/cancels before any future joins, while all the handles still exist.
    std::vector<std::unique_ptr<Actor>> holders;
    std::vector<std::future<size_t>> pinned;
    std::array<std::future<size_t>, 3> queued;
    const ReleaseOnFailure cleanup{held, survivor, budget, waiters};
    for (;;) {
        const auto point = budget.snapshot().current;
        require(point.bytes() - point.completionBytes <= normalBytes, "live total exceeded normal budget");
        if (normalBytes - (point.bytes() - point.completionBytes) < writeWindow) break;
        const auto index = holders.size();
        holders.push_back(std::make_unique<Actor>(engine, "holder-" + std::to_string(index)));
        pinned.push_back(std::async(std::launch::async, [actor = holders.back().get(), index] {
            return actor->write(static_cast<unsigned char>(0x61 + index));
        }));
        held.await(index + 1);
    }
    const auto full = budget.snapshot();
    require(!holders.empty() && full.current.byClass[ioIndex].pinnedBytes == holders.size() * writeWindow &&
            full.current.reservedBytes == 0, "fixed pressure is not backed by real committed write scratch");
    sample(evidence, "all-pinned", full);
    for (size_t i = 0; i < waiters.size(); ++i) {
        queued[i] = std::async(std::launch::async, [actor = waiters[i].get(), i] {
            // A successful wait must be woken by a real release, not by token polling.
            return actor->write(static_cast<unsigned char>(0x71 + i), i < 2);
        });
        const auto state = awaitQueue(budget, i + 1);
        require(state.current.pinnedBytes == full.current.pinnedBytes, "pin released before admission queued");
        sample(evidence, i == 0 ? "head-queued" : i == 1 ? "middle-queued" : "successor-queued", state);
    }
    for (const size_t i : {1, 0}) {
        waiters[i]->cancelled.store(true, std::memory_order_release);
        budget.notifyCancellation();
        waitCancelled(queued[i]);
        const auto state = awaitQueue(budget, i + 1);
        require(state.current.pinnedBytes == full.current.pinnedBytes && state.current.reservedBytes == 0,
                "cancelled waiter leaked a reservation or required the holder to release");
        require(state.cancelledRequests == baseline.cancelledRequests + 2 - i, "real queued cancellation was not recorded");
        require(queued[2].wait_for(0s) == std::future_status::timeout, "successor ran before a pinned ticket released");
        sample(evidence, i ? "middle-cancelled" : "head-cancelled", state);
    }
    held.release(1);
    require(pinned.front().wait_for(5s) == std::future_status::ready && pinned.front().get() == blockSize,
            "the first admitted write could not finish a cold spill with a successor queued");
    const auto firstSpillBytes = engine.stats().temporaryWriteBytes;
    require(firstSpillBytes > coldPool, "the first released write did not exercise cold temporary-pool allocation");
    sample(evidence, "cold-spill-completed", budget.snapshot(), firstSpillBytes);
    survivor.await(1);
    const auto woke = budget.snapshot();
    require(woke.queuedRequests == 0 && woke.admittedRequests == baseline.admittedRequests + 1 &&
            woke.current.byClass[ioIndex].pinnedBytes == full.current.byClass[ioIndex].pinnedBytes,
            "first released buffer did not wake the untokened successor while the other writes remained pinned");
    sample(evidence, "successor-admitted", woke);
    survivor.release();
    held.release();
    for (size_t i = 0; i < pinned.size(); ++i) {
        if (i) require(pinned[i].wait_for(5s) == std::future_status::ready && pinned[i].get() == blockSize,
                       "released write did not complete and acknowledge its body");
        holders[i]->check(static_cast<unsigned char>(0x61 + i));
    }
    require(queued[2].wait_for(5s) == std::future_status::ready && queued[2].get() == blockSize,
            "FIFO successor did not progress after a real release");
    waiters[2]->check(0x73);
    sample(evidence, "successor-completed", budget.snapshot());
    for (size_t i = 0; i < 2; ++i) {
        auto& actor = *waiters[i];
        actor.check(static_cast<unsigned char>(0x41 + i));
        actor.cancelled.store(false, std::memory_order_release);
        const auto value = static_cast<unsigned char>(0x71 + i);
        require(actor.write(value) == blockSize, "a cancelled caller could not retry");
        actor.check(value);
    }
    const auto drained = budget.snapshot();
    require(drained.current.reservedBytes == baseline.current.reservedBytes &&
            drained.current.pinnedBytes == baseline.current.pinnedBytes && drained.queuedRequests == 0,
            "native writes left pins, reservations or queue entries");
    require(drained.peak.bytes() <= drained.limitBytes && drained.waitedRequests == baseline.waitedRequests + 3 &&
            drained.admittedRequests == baseline.admittedRequests + 1,
            "pressure accounting overshot or did not observe all real waiters");
    sample(evidence, "all-retried-drained", drained, engine.stats().temporaryWriteBytes);
}

int run(const fs::path& root, const fs::path& eventFile) {
    try {
        const auto objects = root / "objects";
        require(fs::create_directories(objects), "budget driver requires a fresh fixture directory");
        ContentCatalog initialize(root, true);
        std::ofstream evidence(eventFile, std::ios::out | std::ios::binary);
        require(evidence.good(), "could not open budget observation file");
        auto budget = std::make_shared<Budget>(normalBytes + completionBytes, 4 * blockSize, completionBytes);
        {
            Engine engine(objects, root / "checkpoints", hashOf("budget write diagnostic"), {}, {}, defaultCleanBudget, budget);
            pressure(engine, *budget, evidence);
            privateWritePinnedForTest = nullptr;
        }
        const auto ended = budget->snapshot();
        require(ended.current.bytes() == 0 && ended.current.pinnedBytes == 0 && ended.queuedRequests == 0,
                "last native engine reference did not release its controlled allocations");
        sample(evidence, "engine-released", ended);
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
} // namespace

#ifdef _WIN32
int wmain(int argc, wchar_t** argv) {
#else
int main(int argc, char** argv) {
#endif
    if (argc == 3) return run(fs::path(argv[1]), fs::path(argv[2]));
    std::cerr << "vfs-budget-driver CORE_DIRECTORY OBSERVATIONS_JSONL\n";
    return 2;
}
