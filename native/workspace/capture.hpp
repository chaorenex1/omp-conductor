#pragma once

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <exception>
#include <functional>
#include <map>
#include <mutex>
#include <thread>
#include <utility>

namespace workspace::capture {
using Clock = std::chrono::steady_clock;
using Milliseconds = std::chrono::milliseconds;
using Cancel = std::function<void()>;

inline constexpr size_t maxItems = 256;
inline constexpr size_t payloadBudget = 8 * 1024 * 1024;
inline constexpr size_t writerScratch = detail::ioChunk;
inline constexpr size_t batchBytes = 4 * 1024 * 1024;
inline constexpr size_t batchRows = 4096;
inline constexpr auto batchAge = std::chrono::milliseconds(16);

struct CaptureError : std::runtime_error {
    const std::string code;
    CaptureError(std::string code, std::string message) : std::runtime_error(std::move(message)), code(std::move(code)) {}
};

class Budget;
class Permit {
public:
    Permit() = default;
    Permit(Permit&& other) noexcept : owner_(std::exchange(other.owner_, nullptr)), bytes_(other.bytes_), large_(other.large_) {}
    Permit& operator=(Permit&& other) noexcept;
    ~Permit();
    Permit(const Permit&) = delete;
    Permit& operator=(const Permit&) = delete;
private:
    friend class Budget;
    Permit(Budget* owner, size_t bytes, bool large) : owner_(owner), bytes_(bytes), large_(large) {}
    Budget* owner_ = nullptr;
    size_t bytes_ = 0;
    bool large_ = false;
};

class Budget {
public:
    explicit Budget(const std::atomic_bool& stopped) : stopped_(stopped) {}
    template<class Deadline>
    Permit acquire(size_t bytes, bool large, const Deadline& deadline) {
        constexpr auto capacity = payloadBudget - writerScratch;
        if (bytes > capacity) throw CaptureError("WORKSPACE_RESOURCE", "A capture buffer exceeds the in-flight byte budget.");
        std::unique_lock lock(mutex_);
        for (;;) {
            if (stopped_) throw CaptureError("CANCELLED", "Native collection stopped.");
            const auto until = deadline();
            if (Clock::now() >= until) throw CaptureError("DEADLINE", "Native collection made no progress waiting for its byte permit.");
            if (bytes <= capacity - bytes_ && (!large || !stream_)) break;
            cv_.wait_until(lock, until);
        }
        bytes_ += bytes;
        peakBytes_ = std::max(peakBytes_, bytes_);
        stream_ = stream_ || large;
        streamed_ = streamed_ || large;
        return Permit(this, bytes, large);
    }
    // Read after the reader and writer threads have joined.
    size_t peakBytes() const { return peakBytes_; }
    bool streamed() const { return streamed_; }
    void wake() {
        std::lock_guard lock(mutex_);
        cv_.notify_all();
    }
private:
    friend class Permit;
    void release(size_t bytes, bool large) {
        std::lock_guard lock(mutex_);
        bytes_ -= bytes;
        if (large) stream_ = false;
        cv_.notify_all();
    }
    const std::atomic_bool& stopped_;
    std::mutex mutex_;
    std::condition_variable cv_;
    size_t bytes_ = 0, peakBytes_ = 0;
    bool stream_ = false, streamed_ = false;
};

inline Permit& Permit::operator=(Permit&& other) noexcept {
    if (this == &other) return *this;
    if (owner_) owner_->release(bytes_, large_);
    owner_ = std::exchange(other.owner_, nullptr);
    bytes_ = other.bytes_;
    large_ = other.large_;
    return *this;
}
inline Permit::~Permit() { if (owner_) owner_->release(bytes_, large_); }

struct Stamp {
    std::string identity, version;
    uint64_t size = 0;
    uint32_t mode = 0;
    bool writeExcluded = false;
};
struct DirEntry { std::string name; Stamp stamp; };
struct Directory { Stamp stamp; bool nested = false; };
class CaptureTemp;
struct Payload {
    Stamp stamp;
    std::string object;
    Permit permit;
    std::unique_ptr<unsigned char[]> bytes;
    std::unique_ptr<CaptureTemp> temp;
};
using Reserve = std::function<Permit(size_t, bool)>;
using MakeLoose = std::function<std::unique_ptr<CaptureTemp>()>;
using ListEntry = std::function<void(DirEntry)>;
using ReadProgress = std::function<void(size_t)>;
} // namespace workspace::capture

#include "capture-writer.hpp"
#include "capture-reader.hpp"

namespace workspace::capture {
struct Target {
    std::string path, identity, version, prior;
    uint64_t priorSize = 0;
};
struct Ticket { uint32_t request, index; };
struct FileResult { Ticket ticket; Stamp stamp; std::string object; bool reusedPrior; std::string deltaSeal; };
struct Stats {
    CaptureWriterStats writer;
    uint64_t peakPayloadBytes, peakPendingEntries, peakStreams, priorObjects, priorBytes;
};
struct Sink {
    std::function<void(Ticket, uint32_t, const std::vector<DirEntry>&)> page;
    std::function<void(Ticket, uint32_t, uint64_t, const Directory&)> directory;
    std::function<void(const FileResult*, size_t)> files;
    std::function<void(Ticket, const std::string&, const std::string&)> error;
    std::function<void(uint32_t)> flush;
    std::function<void(const std::string&)> lost;
    std::function<void(Ticket, uint64_t)> progress;
    std::function<void()> heartbeat;
};

class Pipeline {
public:
    Pipeline(const std::filesystem::path& root, const std::string& rootIdentity, const std::filesystem::path& catalogDirectory,
        const std::string& databaseIdentity, const std::string& operation, const std::string& ownershipIdentity, unsigned readers,
        bool legacyLoose, bool reportProgress, Sink sink)
        : store_(root, catalogDirectory, operation, legacyLoose, ownershipIdentity), reader_(root, legacyLoose, rootIdentity),
          sink_(std::move(sink)),
          writer_(store_, stopped_, databaseIdentity), reportProgress_(reportProgress),
          allowPrior_(catalogDirectory == root / ".omp" / "conductor") {
        readers_.reserve(readers);
        try {
            writerThread_ = std::thread([this] { guarded([this] { write(); }); });
            heartbeatThread_ = std::thread([this] { guarded([this] { sendHeartbeats(); }); });
            for (unsigned n = 0; n < readers; ++n) readers_.emplace_back([this] { guarded([this] { read(); }); });
        } catch (...) {
            cancel();
            join();
            throw;
        }
    }
    ~Pipeline() { cancel(); join(); }
    Pipeline(const Pipeline&) = delete;
    Pipeline& operator=(const Pipeline&) = delete;

    void submit(uint32_t request, bool listing, std::vector<Target> targets, Milliseconds idle) {
        std::lock_guard lock(mutex_);
        check();
        if (targets.empty() || targets.size() > maxItems - pending_)
            throw CaptureError("WORKSPACE_PROTOCOL", "Native collection exceeded its in-flight request window.");
        for (const auto& target : targets) if (!target.prior.empty() && (!allowPrior_ || listing ||
            !detail::isHash(target.prior) || target.priorSize > 9'007'199'254'740'991ULL))
            throw CaptureError("WORKSPACE_PROTOCOL", "Invalid admitted-content hint for native collection.");
        remaining_.emplace(request, targets.size());
        pending_ += targets.size();
        peakPending_ = std::max(peakPending_, pending_);
        const auto queued = Clock::now();
        for (uint32_t i = 0; i < targets.size(); ++i) tasks_.push_back({{request, i}, listing, queued, idle, std::move(targets[i])});
        ready_.notify_all();
    }
    void flush(uint32_t request) {
        std::lock_guard send(output_);
        {
            std::lock_guard lock(mutex_);
            check();
            flushes_.push_back(request);
            ready_.notify_all();
        }
        flushed();
    }
    Stats close() {
        {
            std::lock_guard lock(mutex_);
            closing_ = true;
            ready_.notify_all();
        }
        for (auto& reader : readers_) reader.join();
        {
            std::lock_guard lock(mutex_);
            readersDone_ = true;
            ready_.notify_all();
        }
        writerThread_.join();
        {
            std::lock_guard lock(mutex_);
            heartbeatsDone_ = true;
            ready_.notify_all();
        }
        heartbeatThread_.join();
        if (failure_) std::rethrow_exception(failure_);
        reader_.verify();
        return {writer_.stats(), budget_.peakBytes(), peakPending_, budget_.streamed() ? uint64_t{1} : uint64_t{0},
            priorObjects_, priorBytes_};
    }
    void cancel() {
        {
            std::lock_guard lock(mutex_);
            stopped_ = true;
            ready_.notify_all();
        }
        budget_.wake();
    }
private:
    struct Task { Ticket ticket; bool listing; Clock::time_point queued; Milliseconds idle; Target target; };
    struct Ready { Ticket ticket; Clock::time_point since; Milliseconds idle; size_t weight; Payload data; };
    Clock::time_point waitingDeadline(Clock::time_point since, Milliseconds idle) const {
        return std::max(since, Clock::time_point(Clock::duration(progressAt_.load(std::memory_order_relaxed)))) + idle;
    }
    void progressed(Clock::time_point now) {
        const auto at = now.time_since_epoch().count();
        auto previous = progressAt_.load(std::memory_order_relaxed);
        while (previous < at && !progressAt_.compare_exchange_weak(previous, at, std::memory_order_relaxed)) {}
    }
    static Milliseconds heartbeatEvery(Milliseconds idle) { return std::clamp(idle / 3, Milliseconds(1), Milliseconds(1000)); }
    void check() const {
        if (stopped_) throw CaptureError("CANCELLED", "Native collection stopped.");
    }
    void check(Clock::time_point deadline) const {
        check();
        if (Clock::now() >= deadline) throw CaptureError("DEADLINE", "Native collection stopped making progress on this path.");
    }
    void join() {
        for (auto& reader : readers_) if (reader.joinable()) reader.join();
        if (writerThread_.joinable()) writerThread_.join();
        if (heartbeatThread_.joinable()) heartbeatThread_.join();
    }
    template<class Work> void guarded(Work work) {
        try { work(); }
        catch (...) {
            const auto failure = std::current_exception();
            bool report;
            {
                std::lock_guard lock(mutex_);
                report = !stopped_;
                if (!failure_) failure_ = failure;
                stopped_ = true;
                ready_.notify_all();
            }
            budget_.wake();
            if (report) {
                try {
                    std::lock_guard send(output_);
                    try { std::rethrow_exception(failure); }
                    catch (const std::exception& error) { sink_.lost(error.what()); }
                    catch (...) { sink_.lost("Native collection thread failed."); }
                } catch (...) { /* The control pipe may already be gone. */ }
            }
        }
    }
    void completed(Ticket ticket, bool advance = true) {
        if (advance) progressed(Clock::now());
        std::lock_guard lock(mutex_);
        const auto found = remaining_.find(ticket.request);
        if (!--found->second) remaining_.erase(found);
        --pending_;
        ready_.notify_all();
    }
    // output_ gives a barrier a position after every result it covers.
    void flushed() {
        for (;;) {
            uint32_t request;
            {
                std::lock_guard lock(mutex_);
                if (flushes_.empty() || (!remaining_.empty() && remaining_.begin()->first < flushes_.front())) return;
                request = flushes_.front();
                flushes_.pop_front();
            }
            sink_.flush(request);
        }
    }
    void fail(Ticket ticket, const std::string& code, const std::string& message) {
        std::lock_guard send(output_);
        completed(ticket, code != "DEADLINE");
        sink_.error(ticket, code, message);
        flushed();
    }
    template<class Advance>
    void list(const Task& task, const Cancel& cancel, const Advance& advance) {
        std::vector<DirEntry> page;
        size_t bytes = 0;
        uint32_t sequence = 0;
        uint64_t total = 0;
        auto sent = Clock::now();
        const auto flushPage = [&] {
            if (page.empty()) return;
            cancel();
            std::lock_guard send(output_);
            sink_.page(task.ticket, sequence++, page);
            page.clear();
            bytes = 0;
            sent = Clock::now();
        };
        const auto& target = task.target;
        const auto result = reader_.list(target.path, target.identity, target.version, cancel, [&](DirEntry entry) {
            const auto now = advance();
            const auto weight = entry.name.size() + entry.stamp.identity.size() + entry.stamp.version.size() + 25;
            if (page.size() == 128 || bytes + weight > 64 * 1024) flushPage();
            bytes += weight;
            ++total;
            page.push_back(std::move(entry));
            if (now - sent >= heartbeatEvery(task.idle)) flushPage();
        });
        flushPage();
        std::lock_guard send(output_);
        completed(task.ticket);
        sink_.directory(task.ticket, sequence, total, result);
        flushed();
    }
    void read() {
        for (;;) {
            Task task;
            {
                std::unique_lock lock(mutex_);
                ready_.wait(lock, [&] { return stopped_ || closing_ || !tasks_.empty(); });
                if (stopped_ || tasks_.empty()) return;
                task = std::move(tasks_.front());
                tasks_.pop_front();
            }
            auto last = Clock::now();
            const Cancel cancel = [&] { check(last + task.idle); };
            const auto advance = [&] {
                cancel();
                last = Clock::now();
                progressed(last);
                return last;
            };
            try {
                check(waitingDeadline(task.queued, task.idle));
                if (task.listing) { list(task, cancel, advance); continue; }
                const auto& target = task.target;
                uint64_t sampled = 0;
                auto sent = last;
                const ReadProgress progress = [&](size_t count) {
                    const auto now = advance();
                    sampled += count;
                    if ((!reportProgress_ || sampled < 1024 * 1024) && now - sent < heartbeatEvery(task.idle)) return;
                    std::lock_guard send(output_);
                    cancel();
                    sink_.progress(task.ticket, std::exchange(sampled, uint64_t{0}));
                    sent = now;
                };
                auto data = reader_.read(target.path, target.identity, target.version, cancel,
                    [&](size_t bytes, bool large) {
                        auto permit = budget_.acquire(bytes, large, [&] { return waitingDeadline(last, task.idle); });
                        last = Clock::now();
                        return permit;
                    },
                    [&] { return std::make_unique<CaptureTemp>(store_); }, progress);
                cancel();
                if (target.priorSize == data.stamp.size && target.prior == data.object) {
                    // The caller already pinned these bytes by image or source.
                    // Only an exact stable sample can reuse that receipt.
                    data.temp.reset();
                    data.bytes.reset();
                    data.permit = Permit();
                    std::lock_guard send(output_);
                    cancel();
                    const FileResult prior{task.ticket, std::move(data.stamp), std::move(data.object), true, {}};
                    completed(task.ticket);
                    ++priorObjects_;
                    priorBytes_ += prior.stamp.size;
                    sink_.files(&prior, 1);
                    flushed();
                    continue;
                }
                if (data.temp) data.temp->finish(data.stamp.size);
                const auto since = advance();
                const auto weight = size_t{128} + (data.temp ? size_t{0} : static_cast<size_t>(data.stamp.size));
                std::lock_guard lock(mutex_);
                readyBytes_ += weight;
                streamReady_ = streamReady_ || bool(data.temp);
                writes_.push_back({task.ticket, since, task.idle, weight, std::move(data)});
                ready_.notify_all();
            } catch (const CaptureError& error) {
                if (stopped_) return;
                fail(task.ticket, error.code, error.what());
            } catch (const CaptureSpoolError& error) {
                if (stopped_) return;
                fail(task.ticket, "WORKSPACE_OBJECT_STORE", error.what());
            } catch (const workspace::Error& error) {
                if (stopped_) return;
                fail(task.ticket, "WORKSPACE_IO", error.what());
            }
        }
    }
    void sendHeartbeats() {
        for (;;) {
            {
                std::unique_lock lock(mutex_);
                ready_.wait(lock, [&] { return stopped_ || heartbeatsDone_ || heartbeatPending_; });
                if (stopped_ || heartbeatsDone_) return;
                heartbeatPending_ = false;
            }
            std::lock_guard send(output_);
            sink_.heartbeat();
        }
    }
    void write() {
        std::vector<Ready> batch;
        std::vector<CapturePayload> objects;
        std::vector<FileResult> results;
        for (;;) {
            {
                std::unique_lock lock(mutex_);
                ready_.wait(lock, [&] { return stopped_ || readersDone_ || !writes_.empty(); });
                if (stopped_) return;
                if (writes_.empty()) break;
                const auto& first = writes_.front();
                const auto oldest = std::min(first.since + batchAge, waitingDeadline(first.since, first.idle));
                ready_.wait_until(lock, oldest, [&] {
                    // A sealed stream keeps the only large-file slot. Commit
                    // the ready rows rather than block subsequent stream reads.
                    return stopped_ || closing_ || streamReady_ || !flushes_.empty() ||
                        readyBytes_ >= batchBytes || writes_.size() >= batchRows;
                });
                if (stopped_) return;
                size_t weight = 0;
                while (!writes_.empty() && batch.size() < batchRows && (batch.empty() || weight + writes_.front().weight <= batchBytes)) {
                    weight += writes_.front().weight;
                    if (writes_.front().data.temp) streamReady_ = false;
                    batch.push_back(std::move(writes_.front()));
                    writes_.pop_front();
                }
                readyBytes_ -= weight;
            }
            auto idle = Milliseconds::max();
            for (auto& item : batch) {
                if (Clock::now() >= waitingDeadline(item.since, item.idle)) {
                    item.data.temp.reset();
                    item.data.bytes.reset();
                    item.data.permit = Permit();
                    fail(item.ticket, "DEADLINE", "Native collection made no progress waiting for persistence.");
                    continue;
                }
                idle = std::min(idle, item.idle);
                auto& data = item.data;
                objects.push_back({std::move(data.object), data.stamp.size, std::move(data.bytes), std::move(data.temp), {}});
                results.push_back({item.ticket, std::move(data.stamp), {}, false, {}});
            }
            std::exception_ptr error;
            const char* code = "WORKSPACE_OBJECT_STORE";
            try {
                if (!objects.empty()) {
                    auto last = Clock::now(), sent = last;
                    writer_.persist(objects, [&] {
                        check(last + idle);
                        last = Clock::now();
                        progressed(last);
                        if (last - sent < heartbeatEvery(idle)) return;
                        // The SQLite caller may own a transaction: packet
                        // backpressure must not hold it open.
                        std::lock_guard lock(mutex_);
                        heartbeatPending_ = true;
                        ready_.notify_all();
                        sent = last;
                    });
                    check(last + idle);
                }
            } catch (const CaptureError& failure) {
                if (failure.code == "DEADLINE") code = "DEADLINE";
                error = std::current_exception();
            } catch (const std::exception&) { error = std::current_exception(); }
            if (!error) for (size_t i = 0; i < results.size(); ++i) {
                results[i].object = std::move(objects[i].digest);
                results[i].deltaSeal = std::move(objects[i].deltaSeal);
            }
            // Finalize/destroy borrowed bindings and the stream before returning their permits.
            objects.clear();
            batch.clear();
            if (stopped_) return;
            if (!results.empty()) {
                std::lock_guard send(output_);
                for (const auto& result : results) completed(result.ticket);
                if (!error) sink_.files(results.data(), results.size());
                else {
                    try { std::rethrow_exception(error); }
                    catch (const std::exception& failure) {
                        for (const auto& result : results) sink_.error(result.ticket, code, failure.what());
                    }
                }
                flushed();
                results.clear();
            }
        }
        writer_.close();
    }
    std::atomic_bool stopped_{false};
    std::atomic<Clock::duration::rep> progressAt_{Clock::now().time_since_epoch().count()};
    Budget budget_{stopped_};
    CaptureStore store_;
    Reader reader_;
    Sink sink_;
    CaptureWriter writer_;
    const bool reportProgress_, allowPrior_;
    std::mutex mutex_, output_;
    std::condition_variable ready_;
    std::deque<Task> tasks_;
    std::deque<Ready> writes_;
    std::map<uint32_t, size_t> remaining_;
    std::deque<uint32_t> flushes_;
    size_t pending_ = 0, peakPending_ = 0, readyBytes_ = 0;
    uint64_t priorObjects_ = 0, priorBytes_ = 0;
    bool closing_ = false, readersDone_ = false, streamReady_ = false;
    bool heartbeatsDone_ = false, heartbeatPending_ = false;
    std::exception_ptr failure_;
    std::vector<std::thread> readers_;
    std::thread writerThread_, heartbeatThread_;
};
} // namespace workspace::capture
