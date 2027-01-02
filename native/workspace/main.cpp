#ifdef _WIN32
#include "winfsp.hpp"
#include "windows-user.hpp"
#include <windows.h>
#include <bcrypt.h>
#else
#include "mount.hpp"
#include "posix-control.hpp"
#endif
#include "core-budget.hpp"
#include "core-storage.hpp"
#include "capture.hpp"
#include "discovery.hpp"
#include <array>
#include <cstdio>
#include <condition_variable>
#include <cstring>
#include <list>
#include <map>
#include <optional>
#include <thread>
#include <algorithm>

namespace {
using namespace workspace;
using namespace workspace::mount;

#ifdef _WIN32
constexpr auto backend = "winfsp";
#elif defined(__APPLE__)
constexpr auto backend = "macfuse";
#else
constexpr auto backend = "fuse3";
#endif

constexpr uint32_t protocol = 18;
constexpr uint32_t maxFrame = 128 * 1024 * 1024;
constexpr size_t envelopeSize = 17;
constexpr uint32_t maxInspectPaths = 256;
constexpr uint64_t maxControlInteger = (uint64_t{1} << 53) - 1;
enum class Command : uint8_t { hello = 1, open, status, checkpoint, snapshot, close, capture, inspect, switchView,
    snapshotStatus, inspectSnapshot, stats, restoreBaseIds, releaseRestore, watchHandles, protectPaths };

struct ProtocolError : Failure {
    explicit ProtocolError(const char* detail) : Failure("WORKSPACE_PROTOCOL", detail) {}
};

struct PipeLost : Failure {
    explicit PipeLost(const char* detail) : Failure("PROVIDER_LOST", detail) {}
};

using detail::Budget;
using detail::BudgetClass;

class ControlWindow {
public:
    class Use {
    public:
        explicit Use(ControlWindow* window) noexcept : window_(window) {
            if (window_) window_->charge_.setPinned(true);
        }
        Use(const Use&) = delete;
        Use& operator=(const Use&) = delete;
        Use(Use&& other) noexcept : window_(std::exchange(other.window_, nullptr)) {}
        ~Use() { reset(); }
        void reset() noexcept {
            if (auto* window = std::exchange(window_, nullptr)) window->charge_.setPinned(false);
        }
    private:
        ControlWindow* window_;
    };

    ControlWindow(Budget& budget, size_t size)
        : size(size), charge_(budget.reserveCompletion(size)), bytes_(new uint8_t[size]) { charge_.commit(); }

    uint8_t* data() const noexcept { return bytes_.get(); }
    const size_t size;

private:
    Budget::Ticket charge_;
    std::unique_ptr<uint8_t[]> bytes_;
};

class Input {
public:
    using Read = void (*)(const void*, uint8_t*, uint32_t);

    explicit Input(const std::vector<uint8_t>& bytes) : bytes_(bytes.data()), remaining_(bytes.size()) {}
    Input(size_t size, Budget& budget, ControlWindow& window, const void* source, Read read)
        : budget_(&budget), decoded_(budget.reserveNow(BudgetClass::io, 0)), use_(&window),
          source_(source), read_(read), remaining_(size), window_(&window) {
        decoded_.commit();
        decoded_.setPinned(true);
    }

    template<class T> T number() {
        uint8_t bytes[sizeof(T)];
        take(bytes, sizeof(T));
        T result = 0;
        for (size_t i = 0; i < sizeof(T); ++i) result |= T(bytes[i]) << (8 * i);
        return result;
    }
    Budget::Ticket scratch() {
        auto ticket = budget_ ? budget_->reserveNow(BudgetClass::io, 0) : Budget::Ticket{};
        if (ticket) {
            ticket.commit();
            ticket.setPinned(true);
        }
        return ticket;
    }
    std::string text(uint32_t limit = maxFrame, Budget::Ticket* owner = nullptr) {
        const auto length = number<uint32_t>();
        if (length > limit) throw ProtocolError("Workspace control text exceeds its limit.");
        require(length);
        const auto inlineCapacity = std::string{}.capacity();
        // The supported stdlibs either allocate the requested length or round
        // a fresh string's allocation up to the next short-string boundary.
        auto charge = reserve(length > inlineCapacity ? length + sizeof(std::string) : 0);
        std::string result(length, '\0');
        settle(charge, result.capacity() > inlineCapacity ? result.capacity() + 1 : 0, owner ? *owner : decoded_);
        take(reinterpret_cast<uint8_t*>(result.data()), length);
        if (result.find('\0') != result.npos) throw ProtocolError("Workspace control text contains NUL.");
        return result;
    }
    std::vector<std::string> paths() { return paths(number<uint32_t>()); }
    std::vector<std::string> paths(uint32_t count) {
        if (count > remaining_ / sizeof(uint32_t)) throw ProtocolError("Workspace path count exceeds its frame.");
        auto paths = list<std::string>(count);
        for (uint32_t i = 0; i < count; ++i) paths.push_back(text());
        return paths;
    }
    std::vector<std::string> gitBlobs(uint32_t width, Budget::Ticket& owner) {
        const auto count = number<uint32_t>();
        if (!count || count > remaining_ / (sizeof(uint32_t) + width))
            throw ProtocolError("Workspace Git blob grant count exceeds its frame.");
        auto blobs = list<std::string>(count, &owner);
        for (uint32_t i = 0; i < count; ++i) {
            auto blob = text(width, &owner);
            if (blob.size() != width || blob.find_first_not_of("0123456789abcdef") != blob.npos ||
                (!blobs.empty() && blobs.back() >= blob))
                throw ProtocolError("Invalid workspace Git blob grant.");
            blobs.push_back(std::move(blob));
        }
        return blobs;
    }
    std::vector<Entry> entries() {
        const auto count = number<uint32_t>();
        if (count > remaining_ / 36) throw ProtocolError("Workspace manifest count exceeds its frame.");
        auto result = list<Entry>(count);
        for (uint32_t n = 0; n < count; ++n)
            result.push_back({text(), text(), number<uint64_t>(), number<uint32_t>(), number<uint64_t>(), number<uint64_t>()});
        return result;
    }

    void startDigest() {
        digest_.emplace();
        if (start_ != end_) digest_->add(window_->data() + start_, end_ - start_);
    }
    std::array<uint8_t, 32> finishDigest() {
        done();
        return digest_->finishBytes();
    }
    void drain() {
        // A rejected request may still have bytes queued on the pipe. Read to
        // the frame boundary before sending its failure or accepting a retry.
        while (remaining_) {
            fill();
            const auto count = end_ - start_;
            remaining_ -= count;
            start_ = end_;
        }
    }
    void discard() {
        digest_.reset();
        drain();
    }
    void done() const {
        if (remaining_) throw ProtocolError("Trailing data in workspace control frame.");
    }
    void releaseDecoded() noexcept { decoded_.reset(); }
    void retire() {
        done();
        releaseDecoded();
        use_.reset();
    }

private:
    Budget::Ticket reserve(size_t size) {
        return budget_ && size ? budget_->reserveNow(BudgetClass::io, size) : Budget::Ticket{};
    }
    static void settle(Budget::Ticket& charge, size_t size, Budget::Ticket& owner) {
        if (!charge) return;
        charge.shrinkTo(size);
        charge.commit();
        charge.setPinned(true);
        owner.absorb(std::move(charge));
    }
    template<class T> std::vector<T> list(uint32_t count, Budget::Ticket* owner = nullptr) {
        auto charge = reserve(size_t(count) * sizeof(T));
        std::vector<T> result;
        result.reserve(count);
        settle(charge, result.capacity() * sizeof(T), owner ? *owner : decoded_);
        return result;
    }
    void require(size_t count) const {
        if (count > remaining_) throw ProtocolError("Incomplete workspace control frame.");
    }
    void fill() {
        if (start_ != end_) return;
        start_ = 0;
        end_ = std::min(window_->size, remaining_);
        read_(source_, window_->data(), static_cast<uint32_t>(end_));
        if (digest_) digest_->add(window_->data(), end_);
    }
    void take(uint8_t* out, size_t count) {
        if (!count) return;
        require(count);
        if (!read_) {
            std::memcpy(out, bytes_, count);
            bytes_ += count;
            remaining_ -= count;
        } else {
            auto* dest = out;
            while (count) {
                if (start_ == end_ && count >= window_->size) {
                    read_(source_, dest, static_cast<uint32_t>(count));
                    remaining_ -= count;
                    if (digest_) digest_->add(dest, count);
                    break;
                }
                fill();
                const auto copied = std::min(count, end_ - start_);
                std::memcpy(dest, window_->data() + start_, copied);
                start_ += copied;
                dest += copied;
                count -= copied;
                remaining_ -= copied;
            }
        }
    }

    Budget* budget_ = nullptr;
    Budget::Ticket decoded_;
    ControlWindow::Use use_{nullptr};
    const uint8_t* bytes_ = nullptr;
    const void* source_ = nullptr;
    Read read_ = nullptr;
    size_t remaining_, start_ = 0, end_ = 0;
    std::optional<detail::Sha256> digest_;
    ControlWindow* window_ = nullptr;
};

class Output {
public:
    Output(uint32_t request, uint64_t epoch, bool ok, uint32_t version = protocol, Budget* budget = nullptr,
           ControlWindow* window = nullptr)
        : budget_(budget), use_(window), window_(window), capacity_(window ? window->size : 0) {
        number(version);
        number(request);
        number(epoch);
        number<uint8_t>(ok ? 0 : 1);
    }
    template<class T> void number(T number) {
        uint8_t bytes[sizeof(T)];
        for (size_t i = 0; i < sizeof(T); ++i) bytes[i] = static_cast<uint8_t>(number >> (8 * i));
        append(bytes, sizeof(T));
    }
    void text(std::string_view text) {
        bound(text.size() + 4);
        number(static_cast<uint32_t>(text.size()));
        append(text.data(), text.size());
    }
    void checkpoint(Checkpoint checkpoint) {
        text(checkpoint.id);
        number(checkpoint.seq);
        auto bytes = size_;
        auto add = [&](size_t count) {
            if (count > maxFrame - bytes) throw Failure("WORKSPACE_RESOURCE", "Workspace response exceeds the control frame budget.");
            bytes += count;
        };
        add(2 * sizeof(uint32_t));
        for (const auto& entry : checkpoint.changes)
            add(3 * sizeof(uint32_t) + 4 * sizeof(uint64_t) + entry.path.size() + entry.object.size());
        for (const auto& revision : checkpoint.revisions)
            add(sizeof(uint32_t) + sizeof(uint64_t) + revision.path.size());
        length_ = static_cast<uint32_t>(bytes);
        checkpoint_.emplace(std::move(checkpoint));
    }
    void entries(const std::vector<Entry>& entries) {
        number(static_cast<uint32_t>(entries.size()));
        for (const auto& entry : entries) {
            text(entry.path);
            text(entry.object);
            number(entry.size);
            number(entry.mode);
            number(entry.fileId);
            number(entry.revision);
            number(entry.baseFileId);
        }
    }
    void revisions(const std::vector<PathRevision>& revisions) {
        number(static_cast<uint32_t>(revisions.size()));
        for (const auto& revision : revisions) {
            text(revision.path);
            number(revision.revision);
        }
    }
    void root(const Root& root) { text(root.cwd); text(root.identity); }
    void fault(const IoFault& fault) {
        number(fault.seq);
        if (!fault.seq) return;
        number(static_cast<uint8_t>(fault.operation));
        number(fault.status);
        number(fault.fileId);
        number(fault.offset);
        number(fault.length);
    }
private:
    friend class Pipe;
    using Write = void (*)(const void*, const void*, uint32_t);
    void bound(size_t count) const {
        if (!write_ && count > maxFrame - size_)
            throw Failure("WORKSPACE_RESOURCE", "Workspace response exceeds the control frame budget.");
    }
    void append(const void* data, size_t count) {
        if (!count) return;
        bound(count);
        if (write_) {
            if (count > window_->size - size_) flush();
            if (count >= window_->size) {
                write_(sink_, data, static_cast<uint32_t>(count));
                return;
            }
        } else if (count > capacity_ - size_) {
            const auto capacity = std::max({size_ + count, std::min(2 * capacity_, size_t(maxFrame)), size_t(256)});
            auto charge = budget_ ? budget_->reserveNow(BudgetClass::io, capacity) : Budget::Ticket{};
            auto buffer = std::unique_ptr<uint8_t[]>(new uint8_t[capacity]);
            if (charge) {
                charge.commit();
                charge.setPinned(true);
            }
            if (size_) std::memcpy(buffer.get(), bytes(), size_);
            heap_ = std::move(buffer);
            heapCharge_ = std::move(charge);
            capacity_ = capacity;
        }
        std::memcpy(bytes() + size_, data, count);
        size_ += count;
    }
    void flush() {
        if (size_) write_(sink_, bytes(), static_cast<uint32_t>(size_));
        size_ = 0;
    }
    uint8_t* bytes() { return heap_ ? heap_.get() : window_->data(); }
    Budget* budget_;
    ControlWindow::Use use_;
    ControlWindow* window_;
    Budget::Ticket heapCharge_;
    std::unique_ptr<uint8_t[]> heap_;
    size_t size_ = 0, capacity_;
    uint32_t length_ = 0;
    std::optional<Checkpoint> checkpoint_;
    const void* sink_ = nullptr;
    Write write_ = nullptr;
};

#ifdef _WIN32
class ControlPipe {
public:
    ControlPipe() : input_(GetStdHandle(STD_INPUT_HANDLE)), output_(GetStdHandle(STD_OUTPUT_HANDLE)) {
        if (GetFileType(input_) != FILE_TYPE_PIPE || GetFileType(output_) != FILE_TYPE_PIPE)
            throw ProtocolError("Workspace control requires private inherited pipes.");
    }
protected:
    bool read(void* data, DWORD size, bool allowEnd) const {
        auto* bytes = static_cast<uint8_t*>(data);
        for (DWORD read = 0; size; size -= read, bytes += read) {
            if (!ReadFile(input_, bytes, size, &read, nullptr) || !read) {
                const auto error = GetLastError();
                if (allowEnd && (error == ERROR_BROKEN_PIPE || error == ERROR_HANDLE_EOF || !error)) return false;
                throw Failure("PROVIDER_LOST", "Workspace control input was disconnected.");
            }
            allowEnd = false;
        }
        return true;
    }
    void write(const void* data, DWORD size) const {
        auto* bytes = static_cast<const uint8_t*>(data);
        for (DWORD written = 0; size; size -= written, bytes += written)
            if (!WriteFile(output_, bytes, size, &written, nullptr) || !written)
                throw Failure("PROVIDER_LOST", "Workspace control output was disconnected.");
    }
    HANDLE input_, output_;
};

class File {
public:
    explicit File(HANDLE handle) : handle_(handle) {}
    ~File() { if (handle_ != INVALID_HANDLE_VALUE) CloseHandle(handle_); }
    File(const File&) = delete;
    File& operator=(const File&) = delete;
    File(File&& other) noexcept : handle_(other.handle_) { other.handle_ = INVALID_HANDLE_VALUE; }
    HANDLE get() const { return handle_; }
private:
    HANDLE handle_;
};

File pinDirectory(const std::filesystem::path& path) {
    File file(CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
        OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    FILE_ATTRIBUTE_TAG_INFO type;
    if (file.get() == INVALID_HANDLE_VALUE || !GetFileInformationByHandleEx(file.get(), FileAttributeTagInfo, &type, sizeof type) ||
        !(type.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) || (type.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT))
        throw Failure("WORKSPACE_ROOT", "Workspace control and input paths must be existing ordinary directories.");
    return file;
}

File acquireLease(const std::filesystem::path& path) {
    File file(CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_ALWAYS,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    if (file.get() == INVALID_HANDLE_VALUE) {
        if (GetLastError() == ERROR_SHARING_VIOLATION)
            throw Failure("WORKSPACE_ALREADY_MOUNTED", "This project already has a workspace provider; close it before mounting again.");
        throw Failure("WORKSPACE_ROOT", "Cannot acquire the project's workspace provider lease.");
    }
    FILE_ATTRIBUTE_TAG_INFO type;
    if (!GetFileInformationByHandleEx(file.get(), FileAttributeTagInfo, &type, sizeof type) ||
        (type.FileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)))
        throw Failure("WORKSPACE_ROOT", "The workspace provider lease must be a regular file.");
    return file;
}

#endif

class Pipe : private ControlPipe {
public:
    uint32_t receiveSize(uint32_t limit = maxFrame) const {
        uint32_t bytes;
        if (!read(&bytes, sizeof bytes, true)) return 0;
        if (bytes < envelopeSize || bytes > limit) throw ProtocolError("Invalid workspace control frame length.");
        return bytes;
    }
    bool receive(std::vector<uint8_t>& frame, uint32_t limit) const {
        const auto bytes = receiveSize(limit);
        if (!bytes) return false;
        frame.resize(bytes);
        read(frame.data(), bytes, false);
        return true;
    }
    Input receive(uint32_t bytes, Budget& budget, ControlWindow& window) const {
        return Input(bytes, budget, window, this, [](const void* pipe, uint8_t* data, uint32_t size) {
            static_cast<const Pipe*>(pipe)->read(data, size, false);
        });
    }
    void send(Output& message) const {
        std::lock_guard guard(writeLock_);
        const auto length = message.checkpoint_ ? message.length_ : static_cast<uint32_t>(message.size_);
        write(&length, sizeof length);
        write(message.bytes(), static_cast<uint32_t>(message.size_));
        if (!message.checkpoint_) return;
        // The core owns the immutable result until this send completes. Reuse
        // the header's small window; do not copy the manifest into a frame.
        message.sink_ = this;
        message.write_ = [](const void* pipe, const void* data, uint32_t bytes) {
            static_cast<const Pipe*>(pipe)->write(data, bytes);
        };
        message.size_ = 0;
        message.entries(message.checkpoint_->changes);
        message.revisions(message.checkpoint_->revisions);
        message.flush();
    }
    void send(Output&& message) const { send(message); }
private:
    bool read(void* data, uint32_t size, bool allowEnd) const {
        try { return ControlPipe::read(data, size, allowEnd); }
        catch (const Failure& error) { throw PipeLost(error.what()); }
    }
    void write(const void* data, uint32_t size) const {
        try { ControlPipe::write(data, size); }
        catch (const Failure& error) { throw PipeLost(error.what()); }
    }
    mutable std::mutex writeLock_;
};

void checkCredential(Input& input) {
#ifdef _WIN32
    std::array<wchar_t, 80> credential{};
    const auto length = GetEnvironmentVariableW(L"OMP_WORKSPACE_PIPE_KEY", credential.data(), static_cast<DWORD>(credential.size()));
    SetEnvironmentVariableW(L"OMP_WORKSPACE_PIPE_KEY", nullptr);
    if (length != 36 || input.text(36) != narrow({credential.data(), length}))
#else
    const char* env = std::getenv("OMP_WORKSPACE_PIPE_KEY");
    const std::string credential = env ? env : "";
    if (unsetenv("OMP_WORKSPACE_PIPE_KEY") || credential.size() != 36 || input.text(36) != credential)
#endif
        throw ProtocolError("Workspace control credential does not match.");
}

constexpr uint32_t collectProtocol = 3, collectMaxFrame = 1024 * 1024;
constexpr uint64_t collectEpoch = 1;
enum class CollectCommand : uint8_t { hello = 1, list, read, flush, close, cancel };
enum class CollectReply : uint8_t { ack, page, directory, files, itemError, closed, progress, heartbeat };

constexpr auto componentCapability = "content-objects+collect-v3"
#ifdef __APPLE__
    "+discovery-fence-v0"
#else
    "+discovery-fence-v1"
#endif
    "+mapping-attestation-v2+retained-sources-v1+directory-mount-v1"
#ifdef _WIN32
    "+elevated-workspace-v1"
#endif
    "+writer-release-v1+mount-idle-v1"
    "+git-baseline-v1+ephemeral-ignore-v1+temporary-pool-v1+unified-budget-v1+live-checkpoint-status-v1"
    "+temporary-sharing-v1+content-delta-v1";

Output collectReply(uint32_t request, CollectReply kind) {
    Output response(request, collectEpoch, true, collectProtocol);
    response.number(static_cast<uint8_t>(kind));
    return response;
}

std::string_view collectDiagnostic(std::string_view message) {
    size_t end = 4096;
    if (message.size() <= end) return message;
    while ((static_cast<unsigned char>(message[end]) & 0xc0) == 0x80) --end;
    return message.substr(0, end);
}

void collectFailure(const Pipe& pipe, uint32_t request, std::string_view code, std::string_view message) {
    Output response(request, collectEpoch, false, collectProtocol);
    response.text(code);
    response.text(collectDiagnostic(message));
    pipe.send(response);
}

void collectStamp(Output& response, const capture::Stamp& stamp) {
    response.text(stamp.identity);
    response.text(stamp.version);
    response.number(stamp.size);
    response.number(stamp.mode);
    response.number<uint8_t>(stamp.writeExcluded);
}

int runCollect() {
    using capture::Ticket;
    const Pipe pipe;
    const capture::Sink sink{
        [&](Ticket ticket, uint32_t sequence, const std::vector<capture::DirEntry>& entries) {
            auto reply = collectReply(ticket.request, CollectReply::page);
            reply.number(ticket.index);
            reply.number(sequence);
            reply.number(static_cast<uint32_t>(entries.size()));
            for (const auto& entry : entries) { reply.text(entry.name); collectStamp(reply, entry.stamp); }
            pipe.send(reply);
        },
        [&](Ticket ticket, uint32_t pages, uint64_t total, const capture::Directory& directory) {
            auto reply = collectReply(ticket.request, CollectReply::directory);
            reply.number(ticket.index);
            reply.number(pages);
            reply.number(total);
            collectStamp(reply, directory.stamp);
            reply.number<uint8_t>(directory.nested);
            pipe.send(reply);
        },
        [&](const capture::FileResult* files, size_t count) {
            // Readers may finish out of order. Group adjacent results for the same request.
            for (size_t first = 0; first < count;) {
                const auto request = files[first].ticket.request;
                auto last = first + 1;
                while (last < count && files[last].ticket.request == request) ++last;
                auto reply = collectReply(request, CollectReply::files);
                reply.number(static_cast<uint32_t>(last - first));
                for (; first < last; ++first) {
                    const auto& file = files[first];
                    reply.number(file.ticket.index);
                    collectStamp(reply, file.stamp);
                    reply.text(file.object);
                    reply.number<uint8_t>(file.reusedPrior);
                    reply.text(file.deltaSeal);
                }
                pipe.send(reply);
            }
        },
        [&](Ticket ticket, const std::string& code, const std::string& message) {
            auto reply = collectReply(ticket.request, CollectReply::itemError);
            reply.number(ticket.index);
            reply.text(code);
            reply.text(collectDiagnostic(message));
            pipe.send(reply);
        },
        [&](uint32_t request) { pipe.send(collectReply(request, CollectReply::ack)); },
        [&](const std::string& message) { collectFailure(pipe, 0, "PROVIDER_LOST", message); },
        [&](Ticket ticket, uint64_t bytes) {
            auto reply = collectReply(ticket.request, CollectReply::progress);
            reply.number(ticket.index);
            reply.number(bytes);
            pipe.send(reply);
        },
        [&] { pipe.send(collectReply(0, CollectReply::heartbeat)); },
    };
    std::unique_ptr<capture::Pipeline> collector;
    uint32_t last = 0;
    std::vector<uint8_t> frame;
    try {
        while (pipe.receive(frame, collectMaxFrame)) {
            Input input(frame);
            const auto version = input.number<uint32_t>();
            const auto id = input.number<uint32_t>();
            const auto epoch = input.number<uint64_t>();
            const auto command = static_cast<CollectCommand>(input.number<uint8_t>());
            if (version != collectProtocol || id == 0 || id != last + 1 || epoch != collectEpoch ||
                (!collector && command != CollectCommand::hello))
                throw ProtocolError("Native collection protocol or sequence does not match.");
            last = id;
            switch (command) {
            case CollectCommand::hello: {
                if (collector) throw ProtocolError("Native collection already initialized.");
                checkCredential(input);
                const auto root = std::filesystem::u8path(input.text());
                const auto rootIdentity = input.text();
                const auto database = std::filesystem::u8path(input.text());
                const auto databaseIdentity = input.text();
                const auto operation = input.text();
                const auto ownershipIdentity = input.text();
                const auto readers = input.number<uint8_t>();
                const auto flags = input.number<uint8_t>();
                input.done();
                if (!root.is_absolute() || rootIdentity.empty() || !database.is_absolute() || database.filename() != "objects.db" ||
                    ownershipIdentity.empty() ||
                    (readers != 1 && readers != 2 && readers != 4 && readers != 8) || flags > 3)
                    throw ProtocolError("Invalid native collection options.");
                collector = std::make_unique<capture::Pipeline>(root, rootIdentity, database.parent_path(), databaseIdentity,
                    operation, ownershipIdentity, readers, (flags & 1) != 0, (flags & 2) != 0, sink);
                pipe.send(collectReply(id, CollectReply::ack));
                break;
            }
            case CollectCommand::list:
            case CollectCommand::read: {
                const auto milliseconds = input.number<uint32_t>();
                const auto count = input.number<uint32_t>();
                if (!milliseconds || milliseconds > 300000 || !count || count > capture::maxItems)
                    throw ProtocolError("Invalid native collection batch.");
                std::vector<capture::Target> targets;
                targets.reserve(count);
                for (uint32_t i = 0; i < count; ++i) {
                    capture::Target target{input.text(), input.text(), input.text(), {}, 0};
                    if (command == CollectCommand::read) {
                        target.prior = input.text();
                        target.priorSize = input.number<uint64_t>();
                    }
                    targets.push_back(std::move(target));
                }
                input.done();
                collector->submit(id, command == CollectCommand::list, std::move(targets), capture::Milliseconds(milliseconds));
                break;
            }
            case CollectCommand::flush:
                input.done();
                collector->flush(id);
                break;
            case CollectCommand::close: {
                input.done();
                const auto stats = collector->close();
                collector.reset();
                auto reply = collectReply(id, CollectReply::closed);
                reply.number(stats.writer.busyRetries);
                reply.number(stats.writer.blockedFrames);
                reply.number(stats.writer.walPeakBytes);
                reply.number(stats.writer.batches);
                reply.number(static_cast<uint64_t>(stats.writer.checkpointMs * 1000));
                reply.number(static_cast<uint64_t>(stats.writer.drainMs * 1000));
                reply.number(static_cast<uint64_t>(stats.writer.writeMs * 1000));
                reply.number(stats.peakPayloadBytes);
                reply.number(stats.peakPendingEntries);
                reply.number(stats.peakStreams);
                reply.number(stats.priorObjects + stats.writer.objectsReused);
                reply.number(stats.priorBytes + stats.writer.bytesReused);
                reply.number(stats.writer.objectsWritten);
                reply.number(stats.writer.bytesWritten);
                reply.number(stats.writer.bytesVerifiedInCas);
                pipe.send(reply);
                return 0;
            }
            case CollectCommand::cancel:
                input.done();
                collector.reset();
                return 0;
            default: throw ProtocolError("Unsupported native collection command.");
            }
        }
        return 0;
    } catch (const capture::CaptureError& error) {
        collector.reset();
        collectFailure(pipe, last, error.code, error.what());
    } catch (const Failure& error) {
        collector.reset();
        collectFailure(pipe, last, error.code, error.what());
    } catch (const std::exception& error) {
        collector.reset();
        collectFailure(pipe, last, "WORKSPACE_OBJECT_STORE", error.what());
    }
    return 2;
}

std::string readOptionalId(Input& input, const char* error, Budget::Ticket* owner = nullptr) {
    auto id = input.text(36, owner);
    if (id.empty()) return id;
    if (id.size() != 36) throw ProtocolError(error);
    for (size_t i = 0; i < id.size(); ++i) {
        const auto c = id[i];
        if ((i == 8 || i == 13 || i == 18 || i == 23) ? c != '-' :
                !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')))
            throw ProtocolError(error);
    }
    return id;
}

std::string readRestoreToken(Input& input) {
    return readOptionalId(input, "Invalid workspace restore token.");
}

GitDeltaGrant readGitDeltaGrant(Input& input, Budget::Ticket& owner) {
    auto pin = readOptionalId(input, "Invalid workspace Git protection identifier.", &owner);
    if (pin.empty()) return {};
    auto commit = input.text(64, &owner);
    if ((commit.size() != 40 && commit.size() != 64) || commit.find_first_not_of("0123456789abcdef") != commit.npos)
        throw ProtocolError("Invalid workspace Git protection commit.");
    auto blobs = input.gitBlobs(static_cast<uint32_t>(commit.size()), owner);
    return {std::move(pin), std::move(commit), std::move(blobs)};
}

struct RestoreRelease {
    uint64_t seq;
    std::string checkpointId;
};
struct MountedView {
    uint64_t generation;
    std::string restore;
    bool discardUnconfirmed;
    std::shared_ptr<View> view;
    Root root;
    std::string token;
    uint64_t openSeq;
    std::optional<std::array<uint8_t, 32>> seed;
    std::optional<RestoreRelease> released;

    bool held() const { return !token.empty() && !released; }
};
struct FrozenView {
    std::array<uint8_t, 32> manifest;
    std::shared_ptr<View> view;
    Root root;
};

class MountNotifications {
public:
    MountNotifications(const Pipe& pipe, uint64_t epoch, Budget& budget, ControlWindow& window)
        : emitter_([this, &pipe, &budget, &window, epoch] {
#ifdef _WIN32
        workspace::windows::useUserToken();
#endif
        try {
            std::unique_lock lock(mutex_);
            while (!stopped_) {
                ready_.wait(lock, [this] { return stopped_ || pending_ || idle_; });
                if (stopped_) break;
                if (std::exchange(idle_, false)) {
                    lock.unlock();
                    Output response(0, epoch, true, protocol, &budget, &window);
                    response.number<uint8_t>(2);
                    pipe.send(response);
                    lock.lock();
                    continue;
                }
                auto* notice = pending_;
                pending_ = notice->next;
                auto view = std::exchange(notice->view, std::nullopt);
                lock.unlock();
                view->flushReleasedWriters();
                Output response(0, epoch, true, protocol, &budget, &window);
                response.number<uint8_t>(1);
                response.text(notice->group);
                response.number(notice->generation);
                pipe.send(response);
                lock.lock();
            }
        } catch (...) {
            // A broken owner pipe cannot deliver events; the control loop
            // still owns teardown and will observe the disconnected pipe.
            std::lock_guard lock(mutex_);
            stopped_ = true;
        }
    }) {}
    ~MountNotifications() {
        {
            std::lock_guard lock(mutex_);
            stopped_ = true;
        }
        ready_.notify_one();
        emitter_.join();
    }

    void idle() noexcept {
        {
            std::lock_guard lock(mutex_);
            idle_ = true;
        }
        ready_.notify_one();
    }

    void watch(View& view, const std::string& group, uint64_t generation) {
        auto& notice = notices_.emplace_back(Notice{group, generation, std::nullopt});
        view.onWritersReleased([this, &notice](View released) {
            {
                std::lock_guard lock(mutex_);
                if (stopped_) return;
                if (notice.view) {
                    notice.view = std::move(released);
                    return;
                }
                notice.view.emplace(std::move(released));
                notice.next = pending_;
                pending_ = &notice;
            }
            ready_.notify_one();
        });
    }

private:
    struct Notice {
        std::string group;
        uint64_t generation;
        std::optional<View> view;
        Notice* next = nullptr;
    };
    std::list<Notice> notices_;
    Notice* pending_ = nullptr;
    bool idle_ = false;
    bool stopped_ = false;
    std::mutex mutex_;
    std::condition_variable ready_;
    std::thread emitter_;
};

class Provider {
public:
    Provider(std::filesystem::path project, std::string baseline, const std::vector<Entry>& entries,
             std::string instance, std::string team, GitDeltaGrant gitDeltaGrant, detail::GitDeltaGrantCharge& decodedGrantCharge,
             const Pipe& pipe, uint64_t epoch, const std::shared_ptr<Budget>& budget, ControlWindow& eventWindow)
        : instance_(std::move(instance)), team_(std::move(team)), notifications_(pipe, epoch, *budget, eventWindow) {
        if (!project.is_absolute()) throw Failure("WORKSPACE_ROOT", "Workspace project path must be absolute.");
        dirs_.push_back(pinDirectory(project));
        dirs_.push_back(pinDirectory(project / ".omp"));
        const auto control = project / ".omp" / "conductor";
        dirs_.push_back(pinDirectory(control));
        dirs_.push_back(acquireLease(control / (team_.empty() ? "workspace.lock" : "workspace-" + team_ + ".lock")));
        const auto objects = control / "objects";
        const auto checkpoints = control / "checkpoints";
        dirs_.push_back(pinDirectory(objects));
#ifdef _WIN32
        if (!CreateDirectoryW(checkpoints.c_str(), nullptr) && GetLastError() != ERROR_ALREADY_EXISTS)
#else
        if (mkdir(checkpoints.c_str(), 0700) && errno != EEXIST)
#endif
            throw Failure("WORKSPACE_ROOT", "Cannot create the workspace checkpoint directory.");
        dirs_.push_back(pinDirectory(checkpoints));
        verifyControl();
        engine_ = std::make_unique<Engine>(objects, checkpoints, std::move(baseline), entries, project, defaultCleanBudget, budget,
            std::move(gitDeltaGrant), &decodedGrantCharge);
#ifdef _WIN32
        mount_ = std::make_unique<Mount>(instance_, std::filesystem::temp_directory_path(), budget.get());
#else
        mount_ = std::make_unique<Mount>(instance_, engine_->caseSensitiveNames(), budget.get());
#endif
        engine_->bindTemporaryMount(std::filesystem::u8path(mount_->root().cwd));
    }
    void verifyControl() const {
#ifndef _WIN32
        for (const auto& file : dirs_) file.verify();
#endif
    }
    void status(Output& response) const {
        mount_->verify(mount_->root());
        response.text(instance_);
        response.text(backend);
        response.root(mount_->root());
        response.number(static_cast<uint32_t>(groups_.size()));
        for (const auto& [id, view] : groups_) {
            mount_->verify(view.root);
            const auto checkpoint = view.view->checkpointStatus();
            const auto seq = checkpoint.liveSeq;
            const auto writers = view.view->writableHandles();
            const auto fault = view.root.fault();
            response.text(id);
            response.root(view.root);
            response.number(view.generation);
            response.number(seq);
            response.number(static_cast<uint64_t>(writers));
            response.fault(fault);
            response.number(view.root.readRefusals());
            writeAttestation(response, id, view, seq, !writers && !fault.seq, false);
            response.text(view.token);
            if (!view.token.empty()) {
                response.number<uint8_t>(view.released.has_value());
                if (view.released) {
                    response.number(view.released->seq);
                    response.text(view.released->checkpointId);
                }
            }
            response.number(checkpoint.durableSeq);
            response.text(checkpoint.checkpointId);
            response.number<uint8_t>(checkpoint.dirty);
            response.number<uint8_t>(checkpoint.uncertain);
        }
    }
    void stats(Output& response, const detail::BudgetSnapshot& ledger) const {
        mount_->verify(mount_->root());
        const auto cache = engine_->stats();
        const auto handles = mount_->handles();
        const uint64_t fields[] = {
            cache.cleanBudgetBytes, cache.cleanBytes, cache.cleanPeakBytes, cache.wholeBytes, cache.rangeBytes,
            cache.cleanHits, cache.cleanMisses, cache.cleanEvictions, cache.directReads, cache.indexBytes, cache.indexPeakBytes,
            cache.objectHandles, cache.objectHandlesPeak, handles.open, handles.openPeak,
            cache.sqliteBytes, cache.sqlitePeakBytes, handles.vnodes, handles.vnodePeak,
            cache.validatedObjectBytes, cache.validatedObjects, cache.mappingAttestationNs,
            cache.sharedObjectWaits, cache.retainedObjectLoads,
            cache.privateResidentBudgetBytes, cache.privateResidentBytes, cache.privateResidentPeakBytes,
            cache.privateBufferBudgetBytes, cache.privateBufferBytes, cache.privateBufferPeakBytes,
            cache.privateRangeBytes, cache.privateRangePeakBytes, cache.nonEvictableBytes, cache.nonEvictablePeakBytes,
            cache.gitProcessLaunches, cache.gitProcessRestarts, cache.gitRequests, cache.gitResponses, cache.gitReadBytes,
            cache.gitHotHits, cache.gitHotHitBytes, cache.gitHotMisses, cache.gitHotEvictions, cache.gitSharedWaits, cache.gitWindowHits,
            cache.gitHotBytes, cache.gitHotPeakBytes, cache.gitReaderBytes, cache.gitReaderPeakBytes,
            cache.directoryScanVisits, cache.directoryCollectVisits, cache.directoryDiffVisits, cache.directoryNamespaceVisits,
            cache.directoryMoveVisits, cache.directoryCollisionVisits, cache.directoryCarryVisits, cache.directoryNodesBuilt,
            cache.directoryNodeBytes,
            cache.temporaryFileBytes, cache.temporaryFileHighWaterBytes, cache.temporaryUsedBytes, cache.temporaryFreeBytes,
            cache.temporaryPendingBytes, cache.temporaryPendingPeakBytes, cache.temporaryPendingExtents, cache.temporaryLiveExtents,
            cache.temporaryFreeExtents, cache.temporaryMetadataBytes, cache.temporaryMetadataPeakBytes, cache.temporaryReadBytes,
            cache.temporaryVerificationReadBytes, cache.temporaryWriteBytes, cache.temporaryReusedBytes,
            cache.privatePayloadBytes, cache.privatePayloadPeakBytes, cache.dedupUniqueBodies, cache.dedupUniquePeakBodies,
            cache.dedupIndexEntries, cache.dedupIndexPeakEntries, cache.dedupIndexBytes, cache.dedupIndexPeakBytes,
            cache.dedupPending, cache.dedupPendingPeak, cache.dedupInFlight, cache.dedupInFlightPeak,
            cache.dedupHits, cache.dedupHashBytes, cache.dedupCompareBytes, cache.dedupCompareNs,
            cache.dedupUniqueBytes, cache.dedupUniqueBytesHigh,
            cache.dedupUniquePeakBytes, cache.dedupUniquePeakBytesHigh,
            cache.dedupMatchedBytes, cache.dedupMatchedBytesHigh
        };
        for (const auto value : fields) response.number(value);
        constexpr auto unknown = std::numeric_limits<uint64_t>::max();
        response.number(cache.temporaryAllocatedBytes.value_or(unknown));
        response.number(cache.temporaryAllocatedHighWaterBytes.value_or(unknown));
        response.number(cache.gitWindowFileBytes);
        response.number(cache.gitWindowFilePeakBytes);
        response.number<uint8_t>(cache.temporaryMemoryBacked ? (*cache.temporaryMemoryBacked ? 2 : 1) : 0);
        for (size_t pass = 0; pass < cache.directoryVisitSamples.size(); ++pass) {
            response.number(cache.directoryVisitSampleSeq[pass]);
            response.text(cache.directoryVisitSamples[pass]);
        }

        const uint64_t limitsAndQueue[] = {ledger.limitBytes, ledger.ioHeadroomBytes, ledger.completionLimitBytes,
            ledger.queuedRequests, ledger.peakQueuedRequests, ledger.waitedRequests, ledger.cancelledRequests, ledger.admittedRequests};
        for (const auto value : limitsAndQueue) response.number(value);
        const auto writeUsage = [&](const detail::BudgetUsage& usage) {
            response.number(static_cast<uint64_t>(usage.usedBytes));
            response.number(static_cast<uint64_t>(usage.reservedBytes));
            response.number(static_cast<uint64_t>(usage.pinnedBytes));
        };
        for (const auto* point : {&ledger.current, &ledger.peak, &ledger.usedPeak, &ledger.reservedPeak, &ledger.pinnedPeak}) {
            writeUsage(*point);
            response.number(static_cast<uint64_t>(point->completionBytes));
            response.number(point->sequence);
            for (const auto& usage : point->byClass) writeUsage(usage);
        }
    }
    void open(Input& input, Output& response) {
        const auto group = input.text();
        const auto generation = input.number<uint64_t>();
        const auto restore = input.text();
        const auto discard = input.number<uint8_t>();
        auto token = readRestoreToken(input);
        if (discard > 1) throw ProtocolError("Invalid workspace recovery flag.");
        if (!generation || generation > maxControlInteger) throw Error(Code::invalidPath, "Invalid workspace generation.");
        const auto protectedPaths = input.paths();
        const auto moveOrigins = input.entries();
        if (!moveOrigins.empty() && (token.empty() || restore.empty()))
            throw ProtocolError("Saved move origins require a reserved checkpoint restore.");
        input.done();
        const auto existing = groups_.find(group);
        if (existing != groups_.end()) {
            const auto& view = existing->second;
            if (view.generation != generation || (discard && !view.discardUnconfirmed) ||
                (!token.empty() && (view.token != token || view.restore != restore || view.discardUnconfirmed != (discard != 0))))
                throw Error(Code::staleGeneration, "Mounted branch generation or restore intent does not match; close the old provider before recovery.");
            if (!token.empty() && (!view.held() || view.seed || view.view->sequence() != view.openSeq))
                throw Error(Code::stale, "The opened restore intent was superseded.");
            requireHealthy(view.root);
            if (token.empty() && !restore.empty() && view.restore != restore)
                engine_->openView(nativeGroup(group), generation, restore);
            if (!protectedPaths.empty()) view.view->protectPaths(protectedPaths);
            if (!moveOrigins.empty()) view.view->restoreMoveOrigins(moveOrigins);
            writeOpened(response, existing->first, view, !token.empty());
            return;
        }
        auto view = engine_->openView(nativeGroup(group), generation, restore, discard != 0, token);
        if (!protectedPaths.empty()) view->protectPaths(protectedPaths);
        if (!moveOrigins.empty()) view->restoreMoveOrigins(moveOrigins);
        notifications_.watch(*view, group, generation);
        const auto seq = view->sequence();
        auto root = mount_->add(view, group);
        const auto attested = !token.empty();
        const auto result = groups_.emplace(group, MountedView{generation, restore, discard != 0, std::move(view),
            std::move(root), std::move(token), seq, {}, {}});
        if (attested) requireHealthy(result.first->second.root);
        writeOpened(response, result.first->first, result.first->second, attested);
    }
    void checkpoint(Input& input, Output& response, bool durable) {
        const auto group = input.text();
        std::optional<std::vector<std::string>> paths;
        const auto scoped = input.number<uint8_t>();
        if (scoped > 1) throw ProtocolError("Invalid workspace checkpoint scope.");
        if (scoped) paths = input.paths();
        input.done();
        auto& view = mountedView(group);
        if (!paths) {
            // Driver close callbacks can arrive after the final process has exited.
            // The core still checks writer count under its tree lock.
            mount_->drainWriters(view);
            requireHealthy(groups_.at(group).root);
        }
        const auto* scope = paths ? &*paths : nullptr;
        response.checkpoint(durable ? view.checkpoint(scope) : view.capture(scope));
    }
    void switchView(Input& input, Output& response) {
        const auto group = input.text();
        const auto generation = input.number<uint64_t>();
        const auto sequence = input.number<uint64_t>();
        const auto token = readRestoreToken(input);
        const auto proofOnly = input.number<uint8_t>();
        if (proofOnly > 1 || (proofOnly && token.empty())) throw ProtocolError("Invalid workspace installation reply mode.");
        const auto found = groups_.find(group);
        if (found == groups_.end()) throw Error(Code::notFound, "No mounted workspace matches this group.");
        auto& live = found->second;
        if (generation != live.generation || (live.held() ? token != live.token : !token.empty()))
            throw Error(Code::staleGeneration, "Workspace generation or restore intent changed before installation.");
        if (sequence >= maxControlInteger) throw Error(Code::resource, "Workspace sequence space is exhausted.");
        requireHealthy(live.root);
        std::optional<std::array<uint8_t, 32>> seed;
        if (!token.empty()) {
            if (sequence != live.openSeq)
                throw Error(Code::stale, "Native installation does not start at the opened restore sequence.");
            input.startDigest();
            if (live.seed) {
                input.drain();
                if (live.seed != input.finishDigest() || live.view->sequence() != sequence + 1)
                    throw Error(Code::stale, "The original installation intent or its effect has changed.");
                if (!proofOnly) throw Error(Code::stale, "This restore was already installed; capture its current effect.");
                writeOpened(response, found->first, live, true);
                return;
            }
        }
        auto protectedPaths = input.paths();
        if (!token.empty() && !protectedPaths.empty()) throw ProtocolError("Restore protection must be installed when opening the view.");
        auto changes = input.entries();
        input.done();
        if (!token.empty()) seed = input.finishDigest();
        if (!protectedPaths.empty()) {
            std::sort(protectedPaths.begin(), protectedPaths.end());
            for (auto& entry : changes)
                entry.protectPath = entry.mode && std::binary_search(protectedPaths.begin(), protectedPaths.end(), entry.path);
        }
        auto switched = mount_->switchView(live.root, *engine_, nativeGroup(group), generation, sequence, changes, token);
        live.view = std::move(switched.first);
        live.seed = seed;
        if (!proofOnly) {
            response.checkpoint(std::move(switched.second));
        } else {
            requireHealthy(live.root);
            writeOpened(response, found->first, live, true);
        }
    }
    void protectPaths(Input& input) const {
        const auto group = input.text(1024);
        const auto generation = input.number<uint64_t>();
        const auto identity = input.text(128);
        const auto paths = input.paths();
        const auto moveOrigins = input.entries();
        input.done();
        const auto found = groups_.find(group);
        if (found == groups_.end() || generation != found->second.generation || identity != found->second.root.identity)
            throw Error(Code::staleGeneration, "Path protection is not bound to the mounted branch.");
        requireHealthy(found->second.root);
        found->second.view->protectPaths(paths);
        if (!moveOrigins.empty()) found->second.view->restoreMoveOrigins(moveOrigins);
    }
    void inspect(Input& input, Output& response, bool frozen) const {
        const auto id = input.text();
        const auto count = input.number<uint32_t>();
        if (count > maxInspectPaths) throw Error(Code::resource, "Too many paths requested for workspace metadata inspection.");
        const auto& view = frozen ? *frozenView(id).view : mountedView(id);
        response.number(count);
        for (uint32_t i = 0; i < count; ++i) {
            auto scratch = input.scratch();
            const auto path = input.text(maxFrame, &scratch);
            try {
                const auto info = view.stat(path);
                response.number<uint8_t>(1);
                response.number(info.fileId);
                response.number(info.revision);
                response.number(info.size);
                response.number(info.mode);
                response.text(info.name);
            } catch (const Error& failure) {
                if (failure.code != Code::notFound) throw;
                response.number<uint8_t>(0);
            }
        }
        input.done();
    }
    void restoreBaseIds(Input& input, Output& response) const {
        const auto group = input.text(1024);
        const auto generation = input.number<uint64_t>();
        const auto seq = input.number<uint64_t>();
        const auto token = readRestoreToken(input);
        const auto checkpointId = input.text(64);
        const auto mapping = input.text(64);
        const auto rootIdentity = input.text(128);
        const auto count = input.number<uint32_t>();
        if (count > maxInspectPaths) throw Error(Code::resource, "Too many paths requested for workspace restore origins.");
        const auto found = groups_.find(group);
        if (found == groups_.end() || token.empty() || generation != found->second.generation ||
            token != found->second.token || rootIdentity != found->second.root.identity || seq > maxControlInteger)
            throw Error(Code::stale, "Workspace restore origin lookup is not bound to the current view.");
        const auto& live = found->second;
        mount_->verify(mount_->root());
        requireHealthy(live.root);
        const auto paths = input.paths(count);
        input.done();
        const auto ids = live.view->baselineFileIds(checkpointId, mapping, seq, paths);
        if (live.root.fault().seq)
            throw Failure("WORKSPACE_IO_FAULT", "The mounted branch reported an I/O fault during restore origin lookup.");
        response.number(static_cast<uint32_t>(ids.size()));
        for (const auto id : ids) response.number(id);
    }
    void releaseRestore(Input& input) {
        const auto group = input.text(1024);
        const auto generation = input.number<uint64_t>();
        const auto seq = input.number<uint64_t>();
        const auto token = readRestoreToken(input);
        auto checkpointId = input.text(64);
        const auto rootIdentity = input.text(128);
        input.done();
        const auto found = groups_.find(group);
        if (found == groups_.end() || token.empty() || token != found->second.token ||
            generation != found->second.generation || rootIdentity != found->second.root.identity || seq > maxControlInteger)
            throw Error(Code::stale, "Workspace restore release is not bound to the mounted installation.");
        auto& live = found->second;
        mount_->verify(mount_->root());
        if (live.released) {
            mount_->verify(live.root);
            if (live.released->seq != seq || live.released->checkpointId != checkpointId)
                throw Error(Code::stale, "Workspace restore release does not match the settled installation.");
            return;
        }
        requireHealthy(live.root);
        live.view->finishRestore(token, generation, seq, checkpointId);
        live.released = RestoreRelease{seq, std::move(checkpointId)};
    }
    void snapshot(Input& input, Output& response) {
        const auto id = input.text();
        input.startDigest();
        const auto existing = snapshots_.find(id);
        if (existing != snapshots_.end()) {
            input.drain();
            if (existing->second.manifest != input.finishDigest())
                throw Failure("SNAPSHOT_ID_REUSED", "Snapshot identifier already belongs to a different immutable manifest.");
            requireHealthy(existing->second.root);
            response.root(existing->second.root);
            return;
        }
        const auto changes = input.entries();
        const auto digest = input.finishDigest();
        auto view = engine_->openSnapshot(id, changes);
        auto root = mount_->add(view, "snapshot");
        response.root(snapshots_.emplace(id, FrozenView{digest, std::move(view), std::move(root)}).first->second.root);
    }
    void snapshotStatus(Input& input, Output& response) const {
        const auto id = input.text();
        input.done();
        response.root(frozenView(id).root);
    }
    void watchHandles(Output& response) { response.text(mount_->watchHandles([this] { notifications_.idle(); })); }
    void close() { mount_->close([this] { notifications_.idle(); }); }
private:
    std::string nativeGroup(const std::string& group) const {
        if (group.empty()) throw Error(Code::invalidPath, "Workspace group must not be empty.");
        return team_.empty() ? group : team_ + ':' + group;
    }

    void writeOpened(Output& response, const std::string& group, const MountedView& view, bool attested) const {
        response.root(view.root);
        writeAttestation(response, group, view, view.view->sequence(),
            attested && !view.view->writableHandles(), true);
    }
    void writeAttestation(Output& response, const std::string& group, const MountedView& view,
                          uint64_t seq, bool eligible, bool standalone) const {
        const auto proof = eligible && !view.token.empty() ? view.view->mappingAttestation() : std::nullopt;
        if (!proof || seq != proof->seq) {
            response.number<uint8_t>(0);
            return;
        }
        response.number<uint8_t>(1);
        if (standalone) {
            // Status already carries this context. Open/install replies bind it
            // explicitly using the registered mount and view, not the request.
            mount_->verify(mount_->root());
            response.text(instance_);
            response.root(mount_->root());
            response.text(group);
            response.number(view.generation);
            response.number(proof->seq);
        }
        response.text(view.token);
        response.text(proof->checkpointId);
        response.text(proof->mapping);
        response.text(proof->allocations);
    }
    const FrozenView& frozenView(const std::string& id) const {
        const auto found = snapshots_.find(id);
        if (found == snapshots_.end()) throw Error(Code::notFound, "No mounted workspace matches this snapshot.");
        requireHealthy(found->second.root);
        return found->second;
    }
    void requireHealthy(const Root& root) const {
        mount_->verify(root);
        if (root.fault().seq) throw Failure("WORKSPACE_IO_FAULT", "The mounted branch reported an I/O fault; its results are unverified.");
    }

    View& mountedView(const std::string& group) const {
        const auto existing = groups_.find(group);
        if (existing == groups_.end()) throw Error(Code::notFound, "No mounted workspace matches this group.");
        requireHealthy(existing->second.root);
        return *existing->second.view;
    }

    std::string instance_, team_;
    std::vector<File> dirs_;
    std::unique_ptr<Engine> engine_;
    std::map<std::string, MountedView> groups_;
    std::map<std::string, FrozenView> snapshots_;
    MountNotifications notifications_;
    std::unique_ptr<Mount> mount_;
};

const char* coreCode(Code code) {
    switch (code) {
    case Code::notFound: return "NOT_FOUND";
    case Code::exists: return "EXISTS";
    case Code::notDirectory: return "NOT_DIRECTORY";
    case Code::isDirectory: return "IS_DIRECTORY";
    case Code::notEmpty: return "NOT_EMPTY";
    case Code::invalidPath: return "INVALID_PATH";
    case Code::accessDenied: return "ACCESS_DENIED";
    case Code::stale: return "STALE";
    case Code::deletePending: return "DELETE_PENDING";
    case Code::readOnly: return "READ_ONLY";
    case Code::corrupt: return "CHECKPOINT_CORRUPT";
    case Code::temporaryWrite:
    case Code::io: return "WORKSPACE_IO";
    case Code::resource: return "WORKSPACE_RESOURCE";
    case Code::noSpace: return "ENOSPC";
    case Code::cancelled: return "CANCELLED";
    case Code::staleGeneration: return "STALE_GENERATION";
    case Code::writersPending: return "WRITERS_PENDING";
    case Code::unconfirmed: return "UNCONFIRMED";
    case Code::ephemeralConflict: return "EPHEMERAL_CONFLICT";
    }
    return "WORKSPACE_ERROR";
}

struct ProbeDirectory {
    const std::filesystem::path path;

    ProbeDirectory() : path(create()) {}
    ~ProbeDirectory() {
        std::error_code ignored;
        std::filesystem::remove_all(path, ignored);
    }
private:
    static std::filesystem::path create() {
#ifdef _WIN32
        // Keep the extended spelling through catalog, journal and cleanup I/O.
        const auto base = std::filesystem::path(discovery::widePath(
            std::filesystem::absolute(std::filesystem::temp_directory_path()).lexically_normal().u8string()));
        if (base.empty()) detail::fail(Code::io, "invalid workspace probe temporary directory");
        for (;;) {
            std::array<unsigned char, 32> token;
            if (BCryptGenRandom(nullptr, token.data(), static_cast<ULONG>(token.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0)
                detail::fail(Code::io, "could not generate a private workspace probe name");
            const auto path = base / ("omp-workspace-probe-" + detail::hexDigest(token));
            if (CreateDirectoryW(path.c_str(), nullptr)) return path;
            if (GetLastError() != ERROR_ALREADY_EXISTS) detail::systemFailure("creating workspace probe directory");
        }
#else
        auto path = (std::filesystem::temp_directory_path() / "omp-workspace-probe-XXXXXX").string();
        if (!mkdtemp(path.data())) detail::systemFailure("creating workspace probe directory");
        return path;
#endif
    }
};

void probeCatalog() {
    try {
        detail::captureSqlite();
        const ProbeDirectory probe;
        const auto directory = probe.path / "objects";
        std::filesystem::create_directory(directory);
        { detail::ContentCatalog initialize(probe.path, true); }
        std::string body(2 * detail::blobLimit + 17, 'm');
        const auto base = detail::Objects(directory).persist(body.size(), [&](uint64_t offset, unsigned char* out, size_t count) {
            std::memcpy(out, body.data() + static_cast<size_t>(offset), count);
        });
        constexpr size_t offset = detail::blobLimit - 1;
        constexpr std::string_view patch = "delta";
        body.replace(offset, patch.size(), patch);
        const auto target = detail::hashOf(body);
        {
            Engine engine(directory, probe.path / "checkpoints", detail::hashOf("workspace probe"),
                {{"probe.bin", base, body.size(), fileMode}});
            auto view = engine.openView("probe", 1);
            {
                auto file = view->open("probe.bin", true);
                if (view->write(file, offset, patch.data(), patch.size()) != patch.size())
                    detail::fail(Code::io, "workspace delta probe could not write its patch");
            }
            const auto saved = view->checkpoint();
            if (saved.changes.size() != 1 || saved.changes.front().object != target || saved.changes.front().size != body.size())
                detail::fail(Code::corrupt, "workspace delta probe saved the wrong content identity");
        }
        if (!detail::ContentCatalog(probe.path).lookupDelta(target, body.size()) || std::filesystem::exists(directory / target))
            detail::fail(Code::corrupt, "workspace delta probe did not persist an active delta");
        detail::Objects reopened(directory);
        std::array<char, patch.size() + 2> observed{};
        reopened.read(target, body.size(), offset - 1, observed.data(), observed.size());
        if (std::string_view(observed.data(), observed.size()) != std::string_view(body).substr(offset - 1, observed.size()))
            detail::fail(Code::corrupt, "workspace delta probe returned the wrong bytes after reopening");
    } catch (const std::exception& error) {
        throw Failure("WORKSPACE_OBJECT_STORE", error.what());
    }
}

int run() {
    const Pipe pipe;
#ifdef _WIN32
    if (workspace::windows::userToken) {
        // ShellExecute cannot pass a private environment. Only accept these
        // settings over the connected host handles, never via argv or a file.
        std::vector<uint8_t> settings;
        if (!pipe.receive(settings, 1024 * 1024)) return 2;
        Input input(settings);
        for (const auto name : {L"OMP_WORKSPACE_PIPE_KEY", L"TEMP", L"TMP", L"OMP_WORKSPACE_GIT_EXE",
            L"OMP_WORKSPACE_GIT_COMMON_DIR", L"OMP_WORKSPACE_GIT_COMMON_IDENTITY",
            L"OMP_WORKSPACE_GIT_OBJECT_FORMAT", L"OMP_WORKSPACE_GIT_ROOT_IDENTITY"}) {
            const auto value = widen(input.text());
            if (value.empty() || !SetEnvironmentVariableW(name, value.c_str()))
                throw ProtocolError("Invalid Windows workspace launch setting.");
        }
        input.done();
    }
#endif
    const auto budget = std::make_shared<Budget>(detail::defaultBudgetBytes, detail::defaultIoHeadroomBytes, detail::defaultCompletionBytes);
    // Keep enough protected space to consume, reject and reply to control
    // requests and send lifecycle notifications even if file I/O is saturated.
    ControlWindow requestWindow(*budget, 16 * 1024), replyWindow(*budget, 8 * 1024), eventWindow(*budget, 8 * 1024);
    std::unique_ptr<Provider> provider;
    uint64_t epoch = 0;
    uint32_t last = 0;
    while (const auto size = pipe.receiveSize()) {
        auto input = pipe.receive(size, *budget, requestWindow);
        const auto version = input.number<uint32_t>();
        const auto id = input.number<uint32_t>();
        const auto requestEpoch = input.number<uint64_t>();
        const auto command = static_cast<Command>(input.number<uint8_t>());
        auto error = [&](const char* code, const char* message) {
            input.releaseDecoded();
            input.discard();
            Output response(id, requestEpoch, false, protocol, budget.get(), &replyWindow);
            response.text(code);
            response.text(collectDiagnostic(message));
            pipe.send(response);
        };
        try {
            if (version != protocol || !id || id != last + 1 || !requestEpoch || (epoch && epoch != requestEpoch))
                throw ProtocolError("Workspace control protocol, sequence or run epoch does not match.");
            last = id;
            if (!provider && command != Command::hello) throw ProtocolError("Workspace control is not authenticated.");
            if (provider && command != Command::close) provider->verifyControl();
            if (command == Command::stats) {
                // Observe the ledger before pinning the diagnostic reply itself.
                input.retire();
                const auto ledger = budget->snapshot();
                Output response(id, requestEpoch, true, protocol, budget.get(), &replyWindow);
                provider->stats(response, ledger);
                provider->verifyControl();
                pipe.send(response);
                continue;
            }
            Output response(id, requestEpoch, true, protocol, budget.get(), &replyWindow);
            switch (command) {
            case Command::hello: {
                if (provider) throw ProtocolError("Workspace control already initialized.");
                checkCredential(input);
                const auto instance = input.text();
                if (instance.size() != 36) throw ProtocolError("Invalid workspace instance identifier.");
                const auto project = std::filesystem::u8path(input.text());
                const auto baseline = input.text();
                auto team = readOptionalId(input, "Invalid workspace team identifier.");
                const auto entries = input.entries();
                detail::GitDeltaGrantCharge decodedGrantCharge{input.scratch()};
                auto gitDeltaGrant = readGitDeltaGrant(input, decodedGrantCharge.ticket);
                input.done();
                if (!gitDeltaGrant.pin.empty() && team.empty())
                    throw ProtocolError("Workspace Git protection requires an owned team.");
                // Keep malformed protocol/CLI errors ahead of OS dependency checks.
                detail::sqlite();
                epoch = requestEpoch;
                provider = std::make_unique<Provider>(project, baseline, entries, instance, std::move(team),
                    std::move(gitDeltaGrant), decodedGrantCharge, pipe, epoch, budget, eventWindow);
                provider->status(response);
                break;
            }
            case Command::open: provider->open(input, response); break;
            case Command::status: input.done(); provider->status(response); break;
            case Command::checkpoint: provider->checkpoint(input, response, true); break;
            case Command::capture: provider->checkpoint(input, response, false); break;
            case Command::snapshot: provider->snapshot(input, response); break;
            case Command::inspect: provider->inspect(input, response, false); break;
            case Command::switchView: provider->switchView(input, response); break;
            case Command::snapshotStatus: provider->snapshotStatus(input, response); break;
            case Command::inspectSnapshot: provider->inspect(input, response, true); break;
            case Command::watchHandles: input.done(); provider->watchHandles(response); break;
            case Command::restoreBaseIds: provider->restoreBaseIds(input, response); break;
            case Command::releaseRestore: provider->releaseRestore(input); break;
            case Command::protectPaths: provider->protectPaths(input); break;
            case Command::close:
                input.done();
                provider->close();
                provider.reset();
                pipe.send(response);
                return 0;
            default: throw ProtocolError("Unsupported workspace control command.");
            }
            provider->verifyControl();
            input.releaseDecoded();
            pipe.send(response);
        } catch (const PipeLost&) {
            return 2;
        } catch (const Failure& failure) {
            error(failure.code, failure.what());
            if (!provider || std::strcmp(failure.code, "WORKSPACE_PROTOCOL") == 0 || std::strcmp(failure.code, "PROVIDER_LOST") == 0) return 2;
        } catch (const Error& failure) {
            error(coreCode(failure.code), failure.what());
            if (!provider) return 2;
        } catch (const std::bad_alloc&) {
            error("WORKSPACE_RESOURCE", "Workspace provider ran out of memory.");
            return 2;
        }
    }
    return 0;
}
} // namespace

int main(int argc, char** argv) {
    try {
#ifdef _WIN32
        if (argc == 6 && std::strcmp(argv[1], "--workspace") == 0) {
            if (!SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32))
                throw Failure("WINFSP_ELEVATION_FAILED", "Cannot restrict workspace DLL search.");
            workspace::mount::attachElevatedHost(argv);
            return run();
        }
#endif
        if (argc == 2 && std::strcmp(argv[1], "--discover") == 0) return discovery::run();
        if (argc == 2 && std::strcmp(argv[1], "--collect") == 0) return runCollect();
        if (argc == 2 && std::strcmp(argv[1], "--probe") == 0) {
            probeCatalog();
            const auto version = probe();
            std::printf("OMP-WORKSPACE %u %s %u %s\n", protocol, backend, version, componentCapability);
            return 0;
        }
        if (argc != 1) throw ProtocolError("Unknown workspace provider argument.");
        return run();
    } catch (const Failure& error) {
        std::fprintf(stderr, "%s: %s\n", error.code, error.what());
    } catch (const std::exception& error) {
        std::fprintf(stderr, "WORKSPACE_ERROR: %s\n", error.what());
    }
    return 2;
}
