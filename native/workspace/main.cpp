#ifdef _WIN32
#include "winfsp.hpp"
#include <windows.h>
#include <bcrypt.h>
#else
#include "mount.hpp"
#include "posix-control.hpp"
#endif
#include <array>
#include <cstdio>
#include <cstring>
#include <map>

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

constexpr uint32_t protocol = 5;
constexpr uint32_t maxFrame = 128 * 1024 * 1024;
constexpr size_t envelopeSize = 17;
constexpr uint32_t maxInspectPaths = 256;
enum class Command : uint8_t { hello = 1, open, status, checkpoint, snapshot, close, capture, inspect, switchView,
    snapshotStatus, inspectSnapshot };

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
    std::string text() {
        const auto length = number<uint32_t>();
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
    Output(uint32_t request, uint64_t epoch, bool ok) {
        number<uint32_t>(protocol);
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
    bool receive(std::vector<uint8_t>& frame) const {
        uint32_t bytes;
        if (!read(&bytes, sizeof bytes, true)) return false;
        if (bytes < envelopeSize || bytes > maxFrame) throw ProtocolError("Invalid workspace control frame length.");
        frame.resize(bytes);
        read(frame.data(), bytes, false);
        return true;
    }
    void send(const Output& message) const {
        const auto length = static_cast<uint32_t>(message.bytes().size());
        write(&length, sizeof length);
        write(message.bytes().data(), length);
    }
};

struct MountedView {
    uint64_t generation;
    std::string restore;
    bool discardUnconfirmed;
    std::shared_ptr<View> view;
    Root root;
};
struct FrozenView {
    std::array<uint8_t, 32> manifest;
    std::shared_ptr<View> view;
    Root root;
};

class Provider {
public:
    Provider(std::filesystem::path project, std::string baseline, const std::vector<Entry>& entries,
             std::string instance)
        : instance_(std::move(instance)) {
        if (!project.is_absolute()) throw Failure("WORKSPACE_ROOT", "Workspace project path must be absolute.");
        dirs_.push_back(pinDirectory(project));
        dirs_.push_back(pinDirectory(project / ".omp"));
        const auto control = project / ".omp" / "conductor";
        dirs_.push_back(pinDirectory(control));
        dirs_.push_back(acquireLease(control / "workspace.lock"));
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
        mount_ = std::make_unique<Mount>(instance_);
#else
        mount_ = std::make_unique<Mount>(instance_, engine_->caseSensitiveNames());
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
            response.text(id);
            response.root(view.root);
            response.number(view.generation);
            response.number(view.view->sequence());
            response.number(static_cast<uint64_t>(view.view->usage().writableHandles));
            response.fault(view.root.fault());
        }
    }
    void open(Input& input, Output& response) {
        const auto group = input.text();
        const auto generation = input.number<uint64_t>();
        const auto restore = input.text();
        const auto discard = input.number<uint8_t>();
        if (discard > 1) throw ProtocolError("Invalid workspace recovery flag.");
        input.done();
        const auto existing = groups_.find(group);
        if (existing != groups_.end()) {
            const auto& view = existing->second;
            if (view.generation != generation || (discard && !view.discardUnconfirmed))
                throw Error(Code::staleGeneration, "Mounted branch generation or restore checkpoint does not match; close the old provider before recovery.");
            requireHealthy(view.root);
            if (!restore.empty() && view.restore != restore)
                engine_->openView(group, generation, restore);
            response.root(view.root);
            return;
        }
        auto view = engine_->openView(group, generation, restore, discard != 0);
        const auto root = mount_->add(view);
        auto result = groups_.emplace(group, MountedView{generation, restore, discard != 0, std::move(view), root});
        response.root(result.first->second.root);
    }
    void checkpoint(Input& input, Output& response, bool durable) {
        const auto group = input.text();
        input.done();
        auto& view = mountedView(group);
#ifndef _WIN32
        // RELEASE is asynchronous, even after the final process has exited.
        // The core still checks writer count under its tree lock.
        mount_->drainWriters(view);
        requireHealthy(groups_.at(group).root);
#endif
        writeCheckpoint(response, durable ? view.checkpoint() : view.capture());
    }
    void switchView(Input& input, Output& response) {
        const auto group = input.text();
        const auto generation = input.number<uint64_t>();
        const auto sequence = input.number<uint64_t>();
        const auto changes = input.entries();
        input.done();
        const auto found = groups_.find(group);
        if (found == groups_.end()) throw Error(Code::notFound, "No mounted workspace matches this group.");
        auto& live = found->second;
        requireHealthy(live.root);
        auto switched = mount_->switchView(live.root, *engine_, group, generation, sequence, changes);
        live.view = std::move(switched.first);
        writeCheckpoint(response, switched.second);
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
        auto root = mount_->add(view);
        response.root(snapshots_.emplace(id, FrozenView{digest, std::move(view), std::move(root)}).first->second.root);
    }
    void snapshotStatus(Input& input, Output& response) const {
        const auto id = input.text();
        input.done();
        response.root(frozenView(id).root);
    }
    void close() { mount_->close(); }
private:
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

    std::string instance_;
    std::vector<File> dirs_;
    std::unique_ptr<Engine> engine_;
    std::map<std::string, MountedView> groups_;
    std::map<std::string, FrozenView> snapshots_;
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
                const auto instance = input.text();
                if (instance.size() != 36) throw ProtocolError("Invalid workspace instance identifier.");
                const auto project = std::filesystem::u8path(input.text());
                const auto baseline = input.text();
                const auto entries = input.entries();
                input.done();
                epoch = requestEpoch;
                provider = std::make_unique<Provider>(project, baseline, entries, instance);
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
        if (argc == 2 && std::strcmp(argv[1], "--probe") == 0) {
            const auto version = probe();
            std::printf("OMP-WORKSPACE %u %s %u\n", protocol, backend, version);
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
