#ifdef _WIN32
#include "winfsp.hpp"
#include <windows.h>
#include <bcrypt.h>
#ifndef BCRYPT_SHA256_ALG_HANDLE
// Older MinGW headers omit this CNG pseudo-handle.
#define BCRYPT_SHA256_ALG_HANDLE reinterpret_cast<BCRYPT_ALG_HANDLE>(0x41)
#endif
#else
#include "mount.hpp"
#include "posix-control.hpp"
#endif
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

constexpr uint32_t protocol = 12;
constexpr uint32_t maxFrame = 128 * 1024 * 1024;
constexpr size_t envelopeSize = 17;
constexpr uint32_t maxInspectPaths = 256;
constexpr uint64_t maxControlInteger = (uint64_t{1} << 53) - 1;
enum class Command : uint8_t { hello = 1, open, status, checkpoint, snapshot, close, capture, inspect, switchView,
    snapshotStatus, inspectSnapshot, stats, restoreBaseIds, releaseRestore, watchHandles };

struct ProtocolError : Failure {
    explicit ProtocolError(const char* detail) : Failure("WORKSPACE_PROTOCOL", detail) {}
};

class Input {
public:
    explicit Input(const std::vector<uint8_t>& bytes) : bytes_(bytes) {}
    template<class T> T number() {
        require(sizeof(T));
        T result = 0;
        for (size_t i = 0; i < sizeof(T); ++i) result |= T(bytes_[offset_++]) << (8 * i);
        return result;
    }
    std::string text(uint32_t limit = maxFrame) {
        const auto length = number<uint32_t>();
        if (length > limit) throw ProtocolError("Workspace control text exceeds its limit.");
        require(length);
        std::string result(reinterpret_cast<const char*>(bytes_.data() + offset_), length);
        offset_ += length;
        if (result.find('\0') != result.npos) throw ProtocolError("Workspace control text contains NUL.");
        return result;
    }
    std::vector<Entry> entries() {
        const auto length = number<uint32_t>();
        if (length > (bytes_.size() - offset_) / 36) throw ProtocolError("Workspace manifest count exceeds its frame.");
        std::vector<Entry> result;
        result.reserve(length);
        for (uint32_t n = 0; n < length; ++n)
            result.push_back({text(), text(), number<uint64_t>(), number<uint32_t>(), number<uint64_t>(), number<uint64_t>()});
        return result;
    }
    std::array<uint8_t, 32> digestRemaining() const {
        std::array<uint8_t, 32> digest;
#ifdef _WIN32
        if (!BCRYPT_SUCCESS(BCryptHash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0,
                const_cast<PUCHAR>(bytes_.data() + offset_), static_cast<ULONG>(bytes_.size() - offset_),
                digest.data(), static_cast<ULONG>(digest.size()))))
#elif defined(__APPLE__)
        if (!CC_SHA256(bytes_.data() + offset_, static_cast<CC_LONG>(bytes_.size() - offset_), digest.data()))
#else
        if (!SHA256(bytes_.data() + offset_, bytes_.size() - offset_, digest.data()))
#endif
            throw Failure("WORKSPACE_IO", "Cannot identify the immutable candidate manifest.");
        return digest;
    }
    void done() const {
        if (offset_ != bytes_.size()) throw ProtocolError("Trailing data in workspace control frame.");
    }
private:
    void require(size_t count) const {
        if (count > bytes_.size() - offset_) throw ProtocolError("Incomplete workspace control frame.");
    }
    const std::vector<uint8_t>& bytes_;
    size_t offset_ = 0;
};

class Output {
public:
    Output(uint32_t request, uint64_t epoch, bool ok, uint32_t version = protocol) {
        number(version);
        number(request);
        number(epoch);
        number<uint8_t>(ok ? 0 : 1);
    }
    template<class T> void number(T number) {
        bound(sizeof(T));
        for (size_t i = 0; i < sizeof(T); ++i) bytes_.push_back(static_cast<uint8_t>(number >> (8 * i)));
    }
    void text(std::string_view text) {
        bound(text.size() + 4);
        number(static_cast<uint32_t>(text.size()));
        bytes_.insert(bytes_.end(), text.begin(), text.end());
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
    const std::vector<uint8_t>& bytes() const { return bytes_; }
private:
    void bound(size_t count) const {
        if (count > maxFrame - bytes_.size()) throw Failure("WORKSPACE_RESOURCE", "Workspace response exceeds the control frame budget.");
    }
    std::vector<uint8_t> bytes_;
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
    bool receive(std::vector<uint8_t>& frame, uint32_t limit = maxFrame) const {
        uint32_t bytes;
        if (!read(&bytes, sizeof bytes, true)) return false;
        if (bytes < envelopeSize || bytes > limit) throw ProtocolError("Invalid workspace control frame length.");
        frame.resize(bytes);
        read(frame.data(), bytes, false);
        return true;
    }
    void send(const Output& message) const {
        std::lock_guard guard(writeLock_);
        const auto length = static_cast<uint32_t>(message.bytes().size());
        write(&length, sizeof length);
        write(message.bytes().data(), length);
    }
private:
    mutable std::mutex writeLock_;
};

void checkCredential(Input& input) {
#ifdef _WIN32
    std::array<wchar_t, 80> credential{};
    const auto length = GetEnvironmentVariableW(L"OMP_WORKSPACE_PIPE_KEY", credential.data(), static_cast<DWORD>(credential.size()));
    SetEnvironmentVariableW(L"OMP_WORKSPACE_PIPE_KEY", nullptr);
    if (length != 36 || input.text() != narrow({credential.data(), length}))
#else
    const char* env = std::getenv("OMP_WORKSPACE_PIPE_KEY");
    const std::string credential = env ? env : "";
    if (unsetenv("OMP_WORKSPACE_PIPE_KEY") || credential.size() != 36 || input.text() != credential)
#endif
        throw ProtocolError("Workspace control credential does not match.");
}

constexpr uint32_t collectProtocol = 2, collectMaxFrame = 1024 * 1024;
constexpr uint64_t collectEpoch = 1;
enum class CollectCommand : uint8_t { hello = 1, list, read, flush, close, cancel };
enum class CollectReply : uint8_t { ack, page, directory, files, itemError, closed, progress, heartbeat };

#ifdef __APPLE__
constexpr auto componentCapability = "content-objects+collect-v2+discovery-fence-v0+mapping-attestation-v2+retained-sources-v1+directory-mount-v1+writer-release-v1+mount-idle-v1";
#else
constexpr auto componentCapability = "content-objects+collect-v2+discovery-fence-v1+mapping-attestation-v2+retained-sources-v1+directory-mount-v1+writer-release-v1+mount-idle-v1";
#endif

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

std::string readRestoreToken(Input& input) {
    auto token = input.text(36);
    if (token.empty()) return token;
    if (token.size() != 36) throw ProtocolError("Invalid workspace restore token.");
    for (size_t i = 0; i < token.size(); ++i) {
        const auto c = token[i];
        if ((i == 8 || i == 13 || i == 18 || i == 23) ? c != '-' :
                !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')))
            throw ProtocolError("Invalid workspace restore token.");
    }
    return token;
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
    MountNotifications(const Pipe& pipe, uint64_t epoch) : emitter_([this, &pipe, epoch] {
        try {
            std::unique_lock lock(mutex_);
            while (!stopped_) {
                ready_.wait(lock, [this] { return stopped_ || pending_ || idle_; });
                if (stopped_) break;
                if (std::exchange(idle_, false)) {
                    lock.unlock();
                    Output response(0, epoch, true);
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
                Output response(0, epoch, true);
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
             std::string instance, std::string team, const Pipe& pipe, uint64_t epoch)
        : instance_(std::move(instance)), team_(std::move(team)), notifications_(pipe, epoch) {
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
        engine_ = std::make_unique<Engine>(objects, checkpoints, std::move(baseline), entries, project);
#ifdef _WIN32
        mount_ = std::make_unique<Mount>(instance_, std::filesystem::temp_directory_path(), &engine_->buffers());
#else
        mount_ = std::make_unique<Mount>(instance_, engine_->caseSensitiveNames(), &engine_->buffers());
#endif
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
            const auto seq = view.view->sequence();
            const auto writers = view.view->writableHandles();
            const auto fault = view.root.fault();
            response.text(id);
            response.root(view.root);
            response.number(view.generation);
            response.number(seq);
            response.number(static_cast<uint64_t>(writers));
            response.fault(fault);
            writeAttestation(response, id, view, seq, !writers && !fault.seq, false);
            response.text(view.token);
            if (!view.token.empty()) {
                response.number<uint8_t>(view.released.has_value());
                if (view.released) {
                    response.number(view.released->seq);
                    response.text(view.released->checkpointId);
                }
            }
        }
    }
    void stats(Output& response) const {
        mount_->verify(mount_->root());
        const auto cache = engine_->stats();
        const auto handles = mount_->handles();
        const uint64_t fields[] = {
            cache.cleanBudgetBytes, cache.cleanBytes, cache.cleanPeakBytes, cache.wholeBytes, cache.rangeBytes,
            cache.directoryBytes, cache.negativeBytes, cache.cleanHits, cache.cleanMisses, cache.cleanEvictions,
            cache.directReads, cache.indexBytes, cache.indexPeakBytes, cache.dirtyBytes, cache.dirtyPeakBytes,
            cache.bufferBytes, cache.bufferPeakBytes, cache.objectHandles, cache.objectHandlesPeak,
            handles.open, handles.openPeak, cache.sqliteBytes, cache.sqlitePeakBytes, handles.vnodes, handles.vnodePeak,
            cache.validatedObjectBytes, cache.validatedObjects, cache.mappingAttestationNs,
            cache.sharedObjectWaits, cache.retainedObjectLoads
        };
        for (const auto value : fields) response.number(value);
    }
    void open(Input& input, Output& response) {
        const auto group = input.text();
        const auto generation = input.number<uint64_t>();
        const auto restore = input.text();
        const auto discard = input.number<uint8_t>();
        auto token = readRestoreToken(input);
        if (discard > 1) throw ProtocolError("Invalid workspace recovery flag.");
        if (!generation || generation > maxControlInteger) throw Error(Code::invalidPath, "Invalid workspace generation.");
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
            writeOpened(response, existing->first, view, !token.empty());
            return;
        }
        auto view = engine_->openView(nativeGroup(group), generation, restore, discard != 0, token);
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
        if (scoped) {
            const auto count = input.number<uint32_t>();
            if (count > maxFrame / sizeof(uint32_t)) throw ProtocolError("Invalid workspace checkpoint path count.");
            paths.emplace();
            for (uint32_t i = 0; i < count; ++i) paths->push_back(input.text());
        }
        input.done();
        auto& view = mountedView(group);
        if (!paths) {
            // Driver close callbacks can arrive after the final process has exited.
            // The core still checks writer count under its tree lock.
            mount_->drainWriters(view);
            requireHealthy(groups_.at(group).root);
        }
        const auto* scope = paths ? &*paths : nullptr;
        writeCheckpoint(response, durable ? view.checkpoint(scope) : view.capture(scope));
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
            seed = input.digestRemaining();
            if (live.seed) {
                if (live.seed != seed || live.view->sequence() != sequence + 1)
                    throw Error(Code::stale, "The original installation intent or its effect has changed.");
                if (!proofOnly) throw Error(Code::stale, "This restore was already installed; capture its current effect.");
                writeOpened(response, found->first, live, true);
                return;
            }
        }
        const auto changes = input.entries();
        input.done();
        auto switched = mount_->switchView(live.root, *engine_, nativeGroup(group), generation, sequence, changes, token);
        live.view = std::move(switched.first);
        live.seed = seed;
        if (!proofOnly) {
            writeCheckpoint(response, switched.second);
        } else {
            requireHealthy(live.root);
            writeOpened(response, found->first, live, true);
        }
    }
    void inspect(Input& input, Output& response, bool frozen) const {
        const auto id = input.text();
        const auto count = input.number<uint32_t>();
        if (count > maxInspectPaths) throw Error(Code::resource, "Too many paths requested for workspace metadata inspection.");
        const auto& view = frozen ? *frozenView(id).view : mountedView(id);
        response.number(count);
        for (uint32_t i = 0; i < count; ++i) {
            const auto path = input.text();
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
        std::vector<std::string> paths;
        paths.reserve(count);
        for (uint32_t i = 0; i < count; ++i) paths.push_back(input.text());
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
        const auto digest = input.digestRemaining();
        const auto existing = snapshots_.find(id);
        if (existing != snapshots_.end()) {
            if (existing->second.manifest != digest)
                throw Failure("SNAPSHOT_ID_REUSED", "Snapshot identifier already belongs to a different immutable manifest.");
            requireHealthy(existing->second.root);
            response.root(existing->second.root);
            return;
        }
        const auto changes = input.entries();
        input.done();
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
    static void writeCheckpoint(Output& response, const Checkpoint& checkpoint) {
        response.text(checkpoint.id);
        response.number(checkpoint.seq);
        response.entries(checkpoint.changes);
        response.revisions(checkpoint.revisions);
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
    case Code::io: return "WORKSPACE_IO";
    case Code::resource: return "WORKSPACE_RESOURCE";
    case Code::staleGeneration: return "STALE_GENERATION";
    case Code::writersPending: return "WRITERS_PENDING";
    case Code::unconfirmed: return "UNCONFIRMED";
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
        const auto base = std::filesystem::temp_directory_path();
#ifdef _WIN32
        for (;;) {
            std::array<unsigned char, 32> token;
            if (BCryptGenRandom(nullptr, token.data(), static_cast<ULONG>(token.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0)
                detail::fail(Code::io, "could not generate a private workspace probe name");
            const auto path = base / ("omp-workspace-probe-" + detail::hexDigest(token));
            if (CreateDirectoryW(path.c_str(), nullptr)) return path;
            if (GetLastError() != ERROR_ALREADY_EXISTS) detail::systemFailure("creating workspace probe directory");
        }
#else
        auto path = (base / "omp-workspace-probe-XXXXXX").string();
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
        detail::Objects objects(directory);
        const auto id = objects.persist(3, [](uint64_t, unsigned char* out, size_t count) {
            std::memcpy(out, "omp", count);
        });
        char byte = 0;
        objects.read(id, 3, 1, &byte, 1);
        if (byte != 'm') detail::fail(Code::corrupt, "workspace catalog probe returned the wrong bytes");
    } catch (const std::exception& error) {
        throw Failure("WORKSPACE_OBJECT_STORE", error.what());
    }
}

int run() {
    const Pipe pipe;
    std::unique_ptr<Provider> provider;
    std::vector<uint8_t> message;
    uint64_t epoch = 0;
    uint32_t last = 0;
    while (pipe.receive(message)) {
        Input input(message);
        const auto version = input.number<uint32_t>();
        const auto id = input.number<uint32_t>();
        const auto requestEpoch = input.number<uint64_t>();
        const auto command = static_cast<Command>(input.number<uint8_t>());
        auto error = [&](const char* code, const char* detail) {
            Output response(id, requestEpoch, false);
            response.text(code);
            response.text(detail);
            pipe.send(response);
        };
        try {
            if (version != protocol || !id || id != last + 1 || !requestEpoch || (epoch && epoch != requestEpoch))
                throw ProtocolError("Workspace control protocol, sequence or run epoch does not match.");
            last = id;
            if (!provider && command != Command::hello) throw ProtocolError("Workspace control is not authenticated.");
            Output response(id, requestEpoch, true);
            if (provider && command != Command::close) provider->verifyControl();
            switch (command) {
            case Command::hello: {
                if (provider) throw ProtocolError("Workspace control already initialized.");
                checkCredential(input);
                const auto instance = input.text();
                if (instance.size() != 36) throw ProtocolError("Invalid workspace instance identifier.");
                const auto project = std::filesystem::u8path(input.text());
                const auto baseline = input.text();
                auto team = readRestoreToken(input);
                const auto entries = input.entries();
                input.done();
                // Keep malformed protocol/CLI errors ahead of OS dependency checks.
                detail::sqlite();
                epoch = requestEpoch;
                provider = std::make_unique<Provider>(project, baseline, entries, instance, std::move(team), pipe, epoch);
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
            case Command::stats: input.done(); provider->stats(response); break;
            case Command::watchHandles: input.done(); provider->watchHandles(response); break;
            case Command::restoreBaseIds: provider->restoreBaseIds(input, response); break;
            case Command::releaseRestore: provider->releaseRestore(input); break;
            case Command::close:
                input.done();
                provider->close();
                provider.reset();
                pipe.send(response);
                return 0;
            default: throw ProtocolError("Unsupported workspace control command.");
            }
            provider->verifyControl();
            pipe.send(response);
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
