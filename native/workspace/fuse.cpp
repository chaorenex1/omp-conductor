#include "fuse-platform.hpp"
#include "core-budget.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <map>
#include <mutex>
#include <shared_mutex>
#include <thread>
#include <unordered_map>

#ifndef __APPLE__
#include <poll.h>
#include <sys/eventfd.h>
#endif

namespace workspace::mount {

class BranchHealth {
public:
    void record(IoOperation operation, int status, uint64_t fileId, uint64_t offset = 0, uint32_t length = 0) noexcept {
        std::lock_guard lock(lock_);
        last_ = {last_.seq + 1, operation, static_cast<uint32_t>(status), fileId, offset, length};
    }
    IoFault fault() const noexcept {
        std::lock_guard lock(lock_);
        return last_;
    }
    std::atomic_uint64_t readRefusals{0};
private:
    mutable std::mutex lock_;
    IoFault last_;
};
IoFault Root::fault() const noexcept { return health ? health->fault() : IoFault{}; }
uint64_t Root::readRefusals() const noexcept { return health ? health->readRefusals.load() : 0; }

namespace {

constexpr uint64_t rootFileId = 1;
constexpr uint64_t idMask = (uint64_t(1) << identityBits) - 1;
constexpr size_t maxVnodes = 1 << 20;
constexpr size_t maxHandles = 1 << 16;
constexpr auto releaseGrace = std::chrono::milliseconds(75);
constexpr std::string_view viewPrefix = "view-";

struct RequestError { int status; };
void require(bool condition, int status) { if (!condition) throw RequestError{status}; }

int exceptionStatus() noexcept {
    try { throw; }
    catch (const RequestError& error) { return error.status; }
    catch (const std::bad_alloc&) { return ENOMEM; }
    catch (const Error& error) {
        switch (error.code) {
        case Code::notFound: return ENOENT;
        case Code::exists: return EEXIST;
        case Code::notDirectory: return ENOTDIR;
        case Code::isDirectory: return EISDIR;
        case Code::notEmpty: return ENOTEMPTY;
        case Code::invalidPath: return EINVAL;
        case Code::accessDenied: return EACCES;
        case Code::stale:
        case Code::staleGeneration: return ESTALE;
        case Code::deletePending:
        case Code::ephemeralConflict:
        case Code::writersPending: return EBUSY;
        case Code::readOnly: return EROFS;
        case Code::resource: return ENOMEM;
        case Code::noSpace: return ENOSPC;
        case Code::cancelled: return ECANCELED;
        case Code::corrupt:
        case Code::unconfirmed:
        case Code::temporaryWrite:
        case Code::io: return EIO;
        }
    } catch (...) {}
    return EIO;
}

template<class F> decltype(auto) journal(BranchHealth& health, IoOperation op, uint64_t id, F run,
        uint64_t offset = 0, uint32_t length = 0, bool deferred = false) {
    try { return run(); }
    catch (const Error& error) {
        if (op == IoOperation::flush && error.code == Code::writersPending) throw;
        // Admission refusal is retriable; actual I/O faults and failed kernel
        // writeback (which may never be replayed) remain latched.
        if (op != IoOperation::write && (error.code == Code::resource || error.code == Code::cancelled)) {
            if (op == IoOperation::read) ++health.readRefusals;
            throw;
        }
        if (deferred || error.code == Code::io || error.code == Code::corrupt || error.code == Code::unconfirmed)
            health.record(op, exceptionStatus(), id, offset, length);
        throw;
    } catch (...) {
        const auto error = exceptionStatus();
        if (deferred || error == EIO || error == ENOMEM)
            health.record(op, error, id, offset, length);
        throw;
    }
}

template<class F> decltype(auto) interruptible(fuse_req_t request, F run) {
    std::atomic_bool cancelled{false};
    struct Subscription {
        fuse_req_t request;
        ~Subscription() { fuse_req_interrupt_func(request, nullptr, nullptr); }
    } subscription{request};
    fuse_req_interrupt_func(request, [](fuse_req_t, void* context) {
        static_cast<std::atomic_bool*>(context)->store(true, std::memory_order_relaxed);
    }, &cancelled);
    return run(&cancelled);
}

#ifndef __APPLE__
constexpr int accessTimeFlags = FUSE_SET_ATTR_ATIME | FUSE_SET_ATTR_ATIME_NOW;
constexpr int modifyTimeFlags = FUSE_SET_ATTR_MTIME | FUSE_SET_ATTR_MTIME_NOW;
constexpr int fileTimeFlags = accessTimeFlags | modifyTimeFlags;

timespec currentFileTime() noexcept {
    const auto now = std::chrono::system_clock::now().time_since_epoch();
    const auto seconds = std::chrono::floor<std::chrono::seconds>(now);
    return {static_cast<time_t>(seconds.count()),
        static_cast<long>(std::chrono::duration_cast<std::chrono::nanoseconds>(now - seconds).count())};
}
#endif

struct Epoch {
    uint64_t prefix;
    std::shared_ptr<View> view;

    Epoch(uint64_t prefix, std::shared_ptr<View> view) : prefix(prefix), view(std::move(view)) {}

    fuse_ino_t inode(uint64_t fileId) const {
        require(fileId && fileId <= idMask, EOVERFLOW);
        return prefix | fileId;
    }

#ifndef __APPLE__
    // Live inode attributes: a linked file may outlast its cached FUSE lookup,
    // while a detached inode may still be held open. Neither is version data.
    struct FileTimes {
        std::optional<timespec> access, modify;
        timespec change;
    };
    mutable std::shared_mutex timesLock;
    std::map<uint64_t, FileTimes> times;
    std::atomic_bool hasTimes{false};

    void applyTimes(uint64_t id, struct stat& attributes) const {
        if (!hasTimes.load(std::memory_order_acquire)) return;
        std::shared_lock lock(timesLock);
        const auto found = times.find(id);
        if (found == times.end()) return;
        const auto& value = found->second;
        if (value.access) attributes.st_atim = *value.access;
        if (value.modify) attributes.st_mtim = *value.modify;
        attributes.st_ctim = value.change;
    }

    void setTimes(uint64_t id, const struct stat& attributes, int set) {
        std::unique_lock lock(timesLock);
        auto& value = times[id];
        const auto now = currentFileTime();
        if (set & accessTimeFlags)
            value.access = set & FUSE_SET_ATTR_ATIME_NOW ? now : attributes.st_atim;
        if (set & modifyTimeFlags)
            value.modify = set & FUSE_SET_ATTR_MTIME_NOW ? now : attributes.st_mtim;
        value.change = now;
        hasTimes.store(true, std::memory_order_release);
    }

    void changeTime(uint64_t id, bool dataChanged = false) {
        if (!hasTimes.load(std::memory_order_acquire)) return;
        std::unique_lock lock(timesLock);
        const auto found = times.find(id);
        if (found == times.end()) return;
        auto& value = found->second;
        value.change = currentFileTime();
        if (dataChanged) value.modify = value.change;
    }

    void forgetTimes(uint64_t id) {
        if (!hasTimes.load(std::memory_order_acquire)) return;
        std::unique_lock lock(timesLock);
        times.erase(id);
        if (times.empty()) hasTimes.store(false, std::memory_order_release);
    }
#endif
};

struct Branch {
    const fuse_ino_t inode;
    const std::shared_ptr<BranchHealth> health = std::make_shared<BranchHealth>();
    std::shared_mutex names;
    std::shared_ptr<Epoch> current;

    std::string label;
    Branch(std::shared_ptr<Epoch> epoch, std::string label)
        : inode(epoch->inode(rootFileId)), current(std::move(epoch)), label(std::move(label)) {}
};

struct Node {
    std::shared_ptr<Branch> branch;
    std::shared_ptr<Epoch> epoch; // Null only for the stable branch root.
    Handle file;
    uint64_t fileId;
    uint64_t lookups = 0;
    std::atomic_bool linked{true};

    Node(std::shared_ptr<Branch> branch, std::shared_ptr<Epoch> epoch, Handle file, uint64_t fileId)
        : branch(std::move(branch)), epoch(std::move(epoch)), file(std::move(file)), fileId(fileId) {}

    std::shared_ptr<Epoch> tree() const { return epoch ? epoch : branch->current; }
    std::string path() const { return epoch ? epoch->view->canonicalPath(file) : std::string{}; }
};

struct Open {
    std::shared_ptr<Node> node;
    std::shared_ptr<Epoch> epoch;
    Handle file;
    int flags = 0;
    std::mutex cursor;
    off_t next = 0;
    std::string marker;
    uint64_t directoryRevision = std::numeric_limits<uint64_t>::max();

    View& view() const { return *epoch->view; }
    uint64_t fileId() const { return node->fileId; }
};

Open& opened(const fuse_file_info& info) { return *reinterpret_cast<Open*>(info.fh); }

bool writable(int flags) { return (flags & O_ACCMODE) != O_RDONLY; }
uint32_t executable(mode_t mode) { return mode & 0111 ? executableMode : fileMode; }

void validateName(std::string_view name) {
    require(!name.empty() && name != "." && name != ".." && name.find('/') == name.npos, EINVAL);
#ifndef __APPLE__
    require(name.size() <= 255, ENAMETOOLONG);
#endif
}

std::string childPath(const Node& parent, std::string_view name) {
    validateName(name);
    auto path = parent.path();
    if (!path.empty()) path += '/';
    path += name;
    return path;
}

struct Physical {
    dev_t device{};
    fsid_t fsid{};
    bool operator==(const Physical& other) const noexcept {
        return device == other.device && std::memcmp(&fsid, &other.fsid, sizeof fsid) == 0;
    }
};

} // namespace

struct Mount::State {
    const std::string instance;
    const bool caseSensitive;
    const uid_t owner = geteuid();
    const gid_t group = getegid();
    const time_t started = std::chrono::system_clock::to_time_t(std::chrono::system_clock::now());
    const std::string mountToken = posix::secret();
    const std::string source = "omp-workspace-" + mountToken;
    posix::MountPoint point;
    Root mounted;
    Physical volume;
    fuse_session* session = nullptr;
#ifdef __APPLE__
    fuse_chan* channel = nullptr;
#else
    enum class DispatchStatus { running, stopping, failed };
    posix::Fd dispatchWake{-1};
    std::atomic<DispatchStatus> dispatchStatus{DispatchStatus::running};
    std::mutex dispatchWait;
    bool initReceived = false;
#endif
    bool attached = false;
    bool cleanlyDetached = false;
    std::thread dispatcher;
    std::mutex readyLock;
    std::condition_variable readySignal;
    bool initialized = false;
    bool incompatible = false;
    std::atomic_bool stopped{false};

    std::shared_mutex admission;
    bool closing = false;
    std::mutex nodesLock;
    std::unordered_map<fuse_ino_t, std::shared_ptr<Node>> nodes;
    size_t vnodePeak = 0;
    std::map<std::string, std::shared_ptr<Node>, std::less<>> branches;
    uint64_t nextEpoch = 1;
    std::mutex handlesLock;
    std::condition_variable handlesChanged;
    std::function<void()> onIdle;
    std::unordered_map<uint64_t, std::unique_ptr<Open>> handles;
    size_t handlePeak = 0;
    std::unique_ptr<detail::Budget> probeBudget;
    detail::Budget& budget;

    State(std::string id, bool caseSensitive, detail::Budget* budget)
        : instance(std::move(id)), caseSensitive(caseSensitive),
          probeBudget(budget ? nullptr : std::make_unique<detail::Budget>(detail::defaultBudgetBytes)),
          budget(budget ? *budget : *probeBudget) {}
    ~State() { stop(); point.remove(); }
    static const fuse_lowlevel_ops& operations();
    static State& get(fuse_req_t request) { return *static_cast<State*>(fuse_req_userdata(request)); }

    void start();
    void stop() noexcept;
#ifndef __APPLE__
    void dispatchLinux() noexcept;
    bool receiveLinux(fuse_buf& buffer) noexcept;
    void wakeLinux(DispatchStatus status = DispatchStatus::stopping) noexcept;
#endif
    void operational() const {
        if (!attached || stopped.load()
#ifndef __APPLE__
                || dispatchStatus != DispatchStatus::running
#endif
        ) throw Failure("PROVIDER_LOST", "The FUSE dispatcher is not connected; workspace results are unconfirmed.");
    }

    static void init(void* data, fuse_conn_info* conn) noexcept {
        auto& state = *static_cast<State*>(data);
        if (conn->capable & FUSE_CAP_ATOMIC_O_TRUNC) conn->want |= FUSE_CAP_ATOMIC_O_TRUNC;
#ifdef __APPLE__
        std::lock_guard lock(state.readyLock);
        if (!state.caseSensitive) {
            if (!(conn->capable & FUSE_CAP_CASE_INSENSITIVE)) state.incompatible = true;
            else conn->want |= FUSE_CAP_CASE_INSENSITIVE;
        }
        if (conn->capable & FUSE_CAP_RENAME_EXCL) conn->want |= FUSE_CAP_RENAME_EXCL;
        state.initialized = true;
        state.readySignal.notify_one();
#else
        // Write-through I/O still allows mmap. Release (not flush) is the writer fence.
        conn->want &= ~FUSE_CAP_WRITEBACK_CACHE;
#ifdef FUSE_CAP_OVER_IO_URING
        // The wakeable dispatch receives requests from the FUSE device.
        conn->want_ext &= ~FUSE_CAP_OVER_IO_URING;
#endif
        state.initReceived = true;
#endif
    }

    Physical inspect(const char* name, fuse_ino_t inode = FUSE_ROOT_ID) const;
    std::string identity(std::string_view label = {}) const {
        return instance + ":" + mountToken + (label.empty() ? std::string{} : ":" + std::string(label));
    }

    template<class F> static void serve(fuse_req_t request, F run, bool allowClosing = false) noexcept {
        try {
            auto& state = get(request);
            std::shared_lock lock(state.admission);
            require(allowClosing || !state.closing, ENODEV);
            run(state);
        } catch (...) { fuse_reply_err(request, exceptionStatus()); }
    }

    std::shared_ptr<Node> node(fuse_ino_t id) {
        std::lock_guard lock(nodesLock);
        const auto found = nodes.find(id);
        if (found == nodes.end()) throw RequestError{ESTALE};
        return found->second;
    }

    std::shared_ptr<Node> branch(std::string_view label) {
        std::lock_guard lock(nodesLock);
        const auto found = branches.find(label);
        return found == branches.end() ? nullptr : found->second;
    }

    void markUnlinked(Epoch& epoch, uint64_t id) {
        std::lock_guard lock(nodesLock);
        const auto existing = nodes.find(epoch.inode(id));
        if (existing != nodes.end()) existing->second->linked = false;
#ifndef __APPLE__
        // For an open inode the kernel sends FORGET only after RELEASE.
        if (existing == nodes.end()) epoch.forgetTimes(id);
        else epoch.changeTime(id);
#endif
    }

    void forgetNode(fuse_ino_t inode, uint64_t count) noexcept {
        std::lock_guard lock(nodesLock);
        const auto it = nodes.find(inode);
        if (it != nodes.end() && it->second->epoch) {
            const auto& node = it->second;
            if (count >= node->lookups) {
#ifndef __APPLE__
                if (!node->linked.load()) node->epoch->forgetTimes(node->fileId);
#endif
                nodes.erase(it);
            } else node->lookups -= count;
        }
    }

    bool retain(fuse_ino_t ino) {
        std::lock_guard lock(nodesLock);
        const auto existing = nodes.find(ino);
        if (existing == nodes.end()) return false;
        ++existing->second->lookups;
        return true;
    }

    std::shared_ptr<Node> remember(const std::shared_ptr<Branch>& branch, const std::shared_ptr<Epoch>& epoch,
            const Info& info, Handle file) {
        const auto ino = epoch->inode(info.fileId);
        std::lock_guard lock(nodesLock);
        auto it = nodes.find(ino);
        if (it == nodes.end()) {
            require(nodes.size() < maxVnodes, ENFILE);
            it = nodes.emplace(ino, std::make_shared<Node>(branch, epoch, std::move(file), info.fileId)).first;
            vnodePeak = std::max(vnodePeak, nodes.size());
        }
        ++it->second->lookups;
        return it->second;
    }

    std::string watchHandles(std::function<void()> wake) {
        if (handles.empty()) return {};
        onIdle = std::move(wake);
        BusyHandles busy;
        for (const auto& [_, h] : handles) {
            if (!busy.sample(h->node ? std::string_view(h->node->branch->label) : std::string_view{},
                    h->epoch ? h->epoch->view.get() : nullptr, h->file)) break;
        }
        return busy.describe(handles.size());
    }

    void roomForHandle() {
        std::lock_guard lock(handlesLock);
        require(handles.size() < maxHandles, ENFILE);
    }

    uint64_t remember(std::unique_ptr<Open> handle, fuse_file_info& fi) {
        const auto id = reinterpret_cast<uint64_t>(handle.get());
        std::lock_guard lock(handlesLock);
        require(handles.size() < maxHandles, ENFILE);
        handles.emplace(id, std::move(handle));
        handlePeak = std::max(handlePeak, handles.size());
        fi.fh = id;
        return id;
    }

    void releaseHandle(uint64_t id) noexcept {
        std::unordered_map<uint64_t, std::unique_ptr<Open>>::node_type handle;
        {
            std::lock_guard lock(handlesLock);
            handle = handles.extract(id);
            if (!handle) return;
            handle.mapped()->file.releaseWriter();
            if (handles.empty() && onIdle) std::exchange(onIdle, {})();
        }
        handlesChanged.notify_all();
    }

    struct stat attributes(fuse_ino_t inode, const Info& info, bool readonly, bool linked = true,
            [[maybe_unused]] const Epoch* epoch = nullptr) const {
        require(info.size <= static_cast<uint64_t>(std::numeric_limits<off_t>::max()), EOVERFLOW);
        struct stat out{};
        out.st_ino = inode;
        const bool directory = info.mode == directoryMode;
        out.st_mode = (directory ? directoryMode | 0700 : info.mode) & ~(readonly ? 0222 : 0);
        out.st_nlink = linked ? (directory ? 2 : 1) : 0;
        out.st_uid = owner;
        out.st_gid = group;
        out.st_size = static_cast<off_t>(info.size);
        out.st_blksize = blockSize;
        out.st_blocks = static_cast<blkcnt_t>((info.size + 511) / 512);
        out.st_atime = started;
        out.st_mtime = out.st_ctime = started + static_cast<time_t>(info.revision / 1000000000);
#ifdef __APPLE__
        out.st_mtimespec.tv_nsec = out.st_ctimespec.tv_nsec = static_cast<long>(info.revision % 1000000000);
#else
        out.st_mtim.tv_nsec = out.st_ctim.tv_nsec = static_cast<long>(info.revision % 1000000000);
        if (epoch && !directory) epoch->applyTimes(info.fileId, out);
#endif
        return out;
    }

    static Info synthetic() { return {"", FUSE_ROOT_ID, 0, 0, directoryMode}; }

    fuse_entry_param entry(fuse_ino_t inode, const Info& info, bool readonly, const Epoch* epoch = nullptr) const {
        fuse_entry_param out{};
        out.ino = inode;
        out.generation = 1; // Node IDs, not just the generation field, never alias another tree.
        out.attr = attributes(inode, info, readonly, true, epoch);
        // Zero TTL for all names, including negative lookups, and all attributes.
        return out;
    }

    static void lookup(fuse_req_t request, fuse_ino_t parent, const char* name) noexcept {
        serve(request, [&](State& state) {
            if (parent == FUSE_ROOT_ID) {
                const auto node = state.branch(name);
                require(bool(node), ENOENT);
                std::shared_lock lock(node->branch->names);
                const auto& view = *node->branch->current->view;
                const auto reply = state.entry(node->branch->inode, view.stat(""), view.readOnly());
                fuse_reply_entry(request, &reply);
                return;
            }
            const auto dir = state.node(parent);
            std::shared_lock lock(dir->branch->names);
            const auto tree = dir->tree();
            auto& view = *tree->view;
            const auto path = childPath(*dir, name);
            const auto info = view.stat(path);
            const auto reply = state.entry(tree->inode(info.fileId), info, view.readOnly(), tree.get());
            if (!state.retain(reply.ino)) state.remember(dir->branch, tree, info, view.open(path));
            if (fuse_reply_entry(request, &reply) != 0) state.forgetNode(reply.ino, 1);
        }, true);
    }

#ifdef __APPLE__
    using ForgetCount = unsigned long;
#else
    using ForgetCount = uint64_t;
#endif
    static void forget(fuse_req_t request, fuse_ino_t ino, ForgetCount count) noexcept {
        get(request).forgetNode(ino, count);
        fuse_reply_none(request);
    }

    static void forgetMany(fuse_req_t request, size_t count, fuse_forget_data* entries) noexcept {
        auto& state = get(request);
        for (size_t i = 0; i < count; ++i) state.forgetNode(entries[i].ino, entries[i].nlookup);
        fuse_reply_none(request);
    }

    static void getattr(fuse_req_t request, fuse_ino_t ino, fuse_file_info* fi) noexcept {
        serve(request, [&](State& state) {
            struct stat out;
            if (ino == FUSE_ROOT_ID) out = state.attributes(ino, synthetic(), true);
            else if (fi && fi->fh) {
                auto& open = opened(*fi);
                out = state.attributes(ino, open.view().stat(open.file), open.view().readOnly(),
                    open.node->linked.load(), open.epoch.get());
            } else {
                const auto node = state.node(ino);
                std::shared_lock lock(node->branch->names);
                const auto tree = node->tree();
                auto& view = *tree->view;
                out = state.attributes(ino, node->epoch ? view.stat(node->file) : view.stat(""),
                    view.readOnly(), node->linked.load(), tree.get());
            }
            fuse_reply_attr(request, &out, 0);
        }, true);
    }

    static void setattr(fuse_req_t request, fuse_ino_t ino, struct stat* attr, int set, fuse_file_info* fi) noexcept {
        serve(request, [&](State& state) {
            require(ino != FUSE_ROOT_ID, EROFS);
            const auto node = state.node(ino);
            std::shared_lock lock(node->branch->names);
            Open* open = fi && fi->fh ? &opened(*fi) : nullptr;
            const auto tree = open ? open->epoch : node->tree();
            auto& view = *tree->view;
            require(!view.readOnly() && tree == node->branch->current, EROFS);
            const bool resize = (set & FUSE_SET_ATTR_SIZE) != 0;
            const bool mode = (set & FUSE_SET_ATTR_MODE) != 0;
            int supported = FUSE_SET_ATTR_MODE | FUSE_SET_ATTR_SIZE;
#ifndef __APPLE__
            supported |= FUSE_SET_ATTR_CTIME;
#if defined(FUSE_SET_ATTR_KILL_SUID) && defined(FUSE_SET_ATTR_KILL_SGID)
            supported |= FUSE_SET_ATTR_KILL_SUID | FUSE_SET_ATTR_KILL_SGID;
#endif
            // Path-based truncate can carry a kernel-generated mtime update.
            if (resize && (set & FUSE_SET_ATTR_MTIME_NOW)) supported |= modifyTimeFlags;
            if (!resize && !mode) supported |= fileTimeFlags;
#endif
            require(!(set & ~supported), EOPNOTSUPP);
            require(!resize || (attr->st_size >= 0 && !mode), EINVAL);
            const auto stat = [&] {
                if (open) return view.stat(open->file);
                return node->epoch ? view.stat(node->file) : view.stat("");
            };
            const auto info = stat();
            if (mode) {
                // The workspace records only the two Git file modes, not arbitrary permission changes.
                const auto wanted = info.mode == directoryMode ? 0700u : executable(attr->st_mode) & 0777u;
                require((attr->st_mode & 07777u) == wanted, EOPNOTSUPP);
            }
#ifndef __APPLE__
            const bool setTimes = !resize && (set & fileTimeFlags);
            if (setTimes) {
                require(info.mode != directoryMode, EOPNOTSUPP);
                tree->setTimes(info.fileId, *attr, set);
            }
#endif
            if (info.mode == directoryMode) require(!resize, EISDIR);
            else if (resize || mode) {
                auto local = open ? Handle{} : view.open(node->path(), true);
                auto& handle = open ? open->file : local;
                journal(*node->branch->health, IoOperation::write, info.fileId, [&] {
                    if (resize) interruptible(request, [&](const std::atomic_bool* cancelled) {
                        view.truncate(handle, static_cast<uint64_t>(attr->st_size), cancelled);
                    });
                    else view.chmod(handle, executable(attr->st_mode));
                });
#ifndef __APPLE__
                if (resize || info.mode != executable(attr->st_mode)) tree->changeTime(info.fileId, resize);
#endif
            }
            const auto out = state.attributes(ino, stat(), false, node->linked.load(), tree.get());
            fuse_reply_attr(request, &out, 0);
        });
    }

    static void openEntry(fuse_req_t request, fuse_ino_t ino, fuse_file_info* fi, bool directory) noexcept {
        serve(request, [&](State& state) {
            state.roomForHandle();
            auto open = std::make_unique<Open>();
            open->flags = fi->flags;
            if (ino != FUSE_ROOT_ID) {
                open->node = state.node(ino);
                auto& node = *open->node;
                std::shared_lock lock(node.branch->names);
                open->epoch = node.tree();
                auto& view = open->view();
                const auto info = node.epoch ? view.stat(node.file) : view.stat("");
                require((info.mode == directoryMode) == directory, directory ? ENOTDIR : EISDIR);
                const bool writer = !directory && (writable(fi->flags) || (fi->flags & O_TRUNC));
                require(!writer || open->epoch == node.branch->current, EROFS);
                open->file = view.open(node.path(), writer);
                if (fi->flags & O_TRUNC) {
                    require(!directory, EISDIR);
                    journal(*node.branch->health, IoOperation::write, node.fileId, [&] {
                        interruptible(request, [&](const std::atomic_bool* cancelled) { view.truncate(open->file, 0, cancelled); });
                    });
#ifndef __APPLE__
                    open->epoch->changeTime(node.fileId, true);
#endif
                    if (!writable(fi->flags)) open->file.releaseWriter();
                } else if (!directory && !info.size && (fi->flags & O_ACCMODE) != O_WRONLY) {
                    // Buffered reads can return EOF without a FUSE read request.
                    journal(*node.branch->health, IoOperation::read, node.fileId, [&] { view.verifyEmpty(open->file); });
                }
            } else require(directory, EISDIR);
            // Cached data belongs to an inode in this tree, never to a path in another epoch.
            fi->keep_cache = 1;
            const auto id = state.remember(std::move(open), *fi);
            if (fuse_reply_open(request, fi) != 0) state.releaseHandle(id);
        });
    }

    static void open(fuse_req_t request, fuse_ino_t ino, fuse_file_info* fi) noexcept { openEntry(request, ino, fi, false); }
    static void opendir(fuse_req_t request, fuse_ino_t ino, fuse_file_info* fi) noexcept { openEntry(request, ino, fi, true); }

    static void createEntry(fuse_req_t request, fuse_ino_t parent, const char* name, uint32_t mode, fuse_file_info* fi) noexcept {
        serve(request, [&](State& state) {
            require(parent != FUSE_ROOT_ID, EACCES);
            std::unique_ptr<Open> open;
            if (fi) {
                state.roomForHandle();
                open = std::make_unique<Open>();
            }
            const auto dir = state.node(parent);
            std::unique_lock lock(dir->branch->names);
            const auto tree = dir->tree();
            require(tree == dir->branch->current, EROFS);
            auto& view = *tree->view;
            const auto path = childPath(*dir, name);
            auto file = journal(*dir->branch->health, IoOperation::write, dir->fileId, [&] { return view.create(path, mode); });
            const auto info = view.stat(file);
            const auto reply = state.entry(tree->inode(info.fileId), info, view.readOnly());
            const auto node = state.remember(dir->branch, tree, info, view.open(path));
            if (!fi) {
                file.releaseWriter();
                if (fuse_reply_entry(request, &reply) != 0) state.forgetNode(reply.ino, 1);
                return;
            }
            if (!writable(fi->flags)) file.releaseWriter();
            open->node = node;
            open->epoch = tree;
            open->file = std::move(file);
            open->flags = fi->flags;
            fi->keep_cache = 1;
            try { state.remember(std::move(open), *fi); }
            catch (...) { state.forgetNode(reply.ino, 1); throw; }
            if (fuse_reply_create(request, &reply, fi) != 0) {
                state.releaseHandle(fi->fh);
                state.forgetNode(reply.ino, 1);
            }
        });
    }

    static void create(fuse_req_t request, fuse_ino_t parent, const char* name, mode_t mode, fuse_file_info* fi) noexcept {
        createEntry(request, parent, name, executable(mode), fi);
    }
    static void mkdir(fuse_req_t request, fuse_ino_t parent, const char* name, mode_t) noexcept {
        createEntry(request, parent, name, directoryMode, nullptr);
    }
    static void mknod(fuse_req_t request, fuse_ino_t parent, const char* name, mode_t mode, dev_t) noexcept {
        if (!S_ISREG(mode)) { fuse_reply_err(request, EOPNOTSUPP); return; }
        createEntry(request, parent, name, executable(mode), nullptr);
    }

    static void removeEntry(fuse_req_t request, fuse_ino_t parent, const char* name, bool directory) noexcept {
        serve(request, [&](State& state) {
            require(parent != FUSE_ROOT_ID, EACCES);
            const auto dir = state.node(parent);
            std::unique_lock lock(dir->branch->names);
            const auto tree = dir->tree();
            require(tree == dir->branch->current, EROFS);
            auto& view = *tree->view;
            const auto path = childPath(*dir, name);
            auto file = view.open(path, true);
            const auto info = view.stat(file);
            require((info.mode == directoryMode) == directory, directory ? ENOTDIR : EISDIR);
            journal(*dir->branch->health, IoOperation::remove, info.fileId, [&] { view.remove(file, path); });
            state.markUnlinked(*tree, info.fileId);
            file.releaseWriter();
            fuse_reply_err(request, 0);
        });
    }
    static void unlink(fuse_req_t request, fuse_ino_t parent, const char* name) noexcept { removeEntry(request, parent, name, false); }
    static void rmdir(fuse_req_t request, fuse_ino_t parent, const char* name) noexcept { removeEntry(request, parent, name, true); }

    static void renameEntry(fuse_req_t request, fuse_ino_t parent, const char* name,
            fuse_ino_t newParent, const char* newName, bool replace) noexcept {
        serve(request, [&](State& state) {
            require(parent != FUSE_ROOT_ID && newParent != FUSE_ROOT_ID, EXDEV);
            const auto from = state.node(parent);
            const auto to = state.node(newParent);
            require(from->branch == to->branch, EXDEV);
            std::unique_lock lock(from->branch->names);
            const auto tree = from->tree();
            require(tree == to->tree(), EXDEV);
            require(tree == from->branch->current, EROFS);
            auto& view = *tree->view;
            const auto before = childPath(*from, name);
            const auto after = childPath(*to, newName);
            auto file = view.open(before, true);
            const auto info = view.stat(file);
            uint64_t replaced = 0;
            try {
                const auto target = view.stat(after);
                require(replace, EEXIST);
                const bool directory = info.mode == directoryMode;
                require((target.mode == directoryMode) == directory, directory ? ENOTDIR : EISDIR);
                if (target.fileId != info.fileId) replaced = target.fileId;
            } catch (const Error& error) { if (error.code != Code::notFound) throw; }
            journal(*from->branch->health, IoOperation::write, info.fileId, [&] { view.rename(file, before, after, replace); });
            if (replaced) state.markUnlinked(*tree, replaced);
#ifndef __APPLE__
            if (before != after) tree->changeTime(info.fileId);
#endif
            file.releaseWriter();
            fuse_reply_err(request, 0);
        });
    }
#ifdef __APPLE__
    static void rename(fuse_req_t request, fuse_ino_t parent, const char* name, fuse_ino_t newParent, const char* newName) noexcept {
        renameEntry(request, parent, name, newParent, newName, true);
    }
    static void renamex(fuse_req_t request, fuse_ino_t parent, const char* name,
            fuse_ino_t newParent, const char* newName, unsigned flags) noexcept {
        if (flags & ~RENAME_EXCL) { fuse_reply_err(request, EOPNOTSUPP); return; }
        renameEntry(request, parent, name, newParent, newName, !(flags & RENAME_EXCL));
    }
#else
    static void rename(fuse_req_t request, fuse_ino_t parent, const char* name,
            fuse_ino_t newParent, const char* newName, unsigned flags) noexcept {
        if (flags & ~RENAME_NOREPLACE) { fuse_reply_err(request, EOPNOTSUPP); return; }
        renameEntry(request, parent, name, newParent, newName, !(flags & RENAME_NOREPLACE));
    }
#endif

    static void link(fuse_req_t request, fuse_ino_t ino, fuse_ino_t parent, const char*) noexcept {
        serve(request, [&](State& state) {
            const auto error = ino == FUSE_ROOT_ID || parent == FUSE_ROOT_ID || state.node(ino)->branch != state.node(parent)->branch
                ? EXDEV : EOPNOTSUPP;
            fuse_reply_err(request, error);
        });
    }

    static void symlink(fuse_req_t request, const char*, fuse_ino_t, const char*) noexcept { fuse_reply_err(request, EOPNOTSUPP); }

    static detail::Budget::Ticket reserveReply(fuse_req_t request, State& state, size_t size) {
        // No mount admission, file or cursor lock may be held while queued.
        return interruptible(request, [&](const std::atomic_bool* cancelled) {
            return state.budget.reserve(detail::BudgetClass::io, size, cancelled);
        });
    }

    static void read(fuse_req_t request, fuse_ino_t, size_t size, off_t offset, fuse_file_info* fi) noexcept {
        try {
            require(offset >= 0 && size <= UINT32_MAX, EINVAL);
            auto& state = get(request);
            auto& open = opened(*fi);
            journal(*open.node->branch->health, IoOperation::read, open.fileId(), [&] {
                auto charge = reserveReply(request, state, size);
                std::unique_ptr<char[]> buffer(size ? new char[size] : nullptr);
                charge.commit();
                charge.setPinned(true);
                const auto bytes = open.view().read(open.file, static_cast<uint64_t>(offset), buffer.get(), size);
                fuse_reply_buf(request, buffer.get(), bytes);
            }, static_cast<uint64_t>(offset), static_cast<uint32_t>(size));
        } catch (...) { fuse_reply_err(request, exceptionStatus()); }
    }

    static void write(fuse_req_t request, fuse_ino_t, const char* data, size_t size, off_t offset, fuse_file_info* fi) noexcept {
        // The registered Open fences unmount; do not hold admission while
        // View::write waits for a budget ticket.
        try {
            require(offset >= 0 && size <= UINT32_MAX, EINVAL);
            auto& open = opened(*fi);
            const auto bytes = journal(*open.node->branch->health, IoOperation::write, open.fileId(), [&] {
                return interruptible(request, [&](const std::atomic_bool* cancelled) {
                    return open.view().write(open.file, static_cast<uint64_t>(offset), data, size,
                        !fi->writepage && (open.flags & O_APPEND), fi->writepage, cancelled);
                });
            }, static_cast<uint64_t>(offset), static_cast<uint32_t>(size), fi->writepage);
#ifndef __APPLE__
            if (bytes) open.epoch->changeTime(open.fileId(), true);
#endif
            fuse_reply_write(request, bytes);
        } catch (...) { fuse_reply_err(request, exceptionStatus()); }
    }

    static void flush(fuse_req_t request, fuse_ino_t, fuse_file_info* fi) noexcept {
        serve(request, [&](State&) {
            auto& open = opened(*fi);
            if (open.node) journal(*open.node->branch->health, IoOperation::flush, open.fileId(),
                [&] { open.view().flush(); }, 0, 0, true);
            fuse_reply_err(request, 0);
        });
    }
    static void fsync(fuse_req_t request, fuse_ino_t ino, int, fuse_file_info* fi) noexcept { flush(request, ino, fi); }
    static void release(fuse_req_t request, fuse_ino_t, fuse_file_info* fi) noexcept {
        get(request).releaseHandle(fi->fh);
        fuse_reply_err(request, 0);
    }

    static void readdir(fuse_req_t request, fuse_ino_t ino, size_t size, off_t offset, fuse_file_info* fi) noexcept {
        try {
            require(offset >= 0 && size <= UINT32_MAX, EINVAL);
            if (!size) { fuse_reply_buf(request, nullptr, 0); return; }
            auto& open = opened(*fi);
            const auto run = [&] { readDirectory(request, ino, size, offset, open); };
            if (open.node)
                journal(*open.node->branch->health, IoOperation::read, open.fileId(), run,
                    static_cast<uint64_t>(offset), static_cast<uint32_t>(size));
            else run();
        } catch (...) { fuse_reply_err(request, exceptionStatus()); }
    }

    static void readDirectory(fuse_req_t request, fuse_ino_t ino, size_t size, off_t offset, Open& open) {
        auto& state = get(request);
        auto charge = reserveReply(request, state, size);
        std::unique_ptr<char[]> buffer(new char[size]);
        charge.commit();
        charge.setPinned(true);
        const auto used = fillDirectoryPage(state, request, ino, buffer.get(), size, offset, open);
        // The reply can immediately let RELEASEDIR destroy Open. Drop the
        // cursor and branch guards before handing the page to the kernel.
        fuse_reply_buf(request, used ? buffer.get() : nullptr, used);
    }

    static size_t fillDirectoryPage(State& state, fuse_req_t request, fuse_ino_t ino, char* buffer,
            size_t size, off_t offset, Open& open) {
        std::lock_guard cursor(open.cursor);
        size_t used = 0;
        const auto emit = [&](const char* name, fuse_ino_t child, const Info& info, bool readonly, off_t next) {
            const auto attr = state.attributes(child, info, readonly);
            const auto count = fuse_add_direntry(request, buffer + used, size - used, name, &attr, next);
            if (count > size - used) return false;
            used += count;
            return true;
        };
        const auto node = open.node.get();
        std::shared_lock<std::shared_mutex> names;
        if (node) names = std::shared_lock(node->branch->names);
        const bool readonly = !node || open.view().readOnly();
        if (offset == 0) {
            const auto self = node ? open.view().stat(open.file) : synthetic();
            open.directoryRevision = self.revision;
            open.next = 0;
            open.marker.clear();
            if (!emit(".", ino, self, readonly, ++offset)) return 0;
        } else if (node && open.directoryRevision == std::numeric_limits<uint64_t>::max()) {
            open.directoryRevision = open.view().stat(open.file).revision;
        }
        if (offset == 1) {
            const bool volumeParent = !node || !node->epoch;
            const auto ancestor = volumeParent ? synthetic() : node->linked.load() ? open.view().parent(open.file) : open.view().stat(open.file);
            const auto number = volumeParent ? FUSE_ROOT_ID : ancestor.fileId == rootFileId ? node->branch->inode : open.epoch->inode(ancestor.fileId);
            if (!emit("..", number, ancestor, readonly, ++offset)) return used;
        }
        if (node) {
            // Leave the previous cursor intact if this page cannot be read.
            const bool resume = offset == open.next;
            const auto marker = resume ? std::string_view(open.marker) : std::string_view{};
            std::string last;
            off_t position = resume ? offset : 2;
            const auto emitChild = [&](std::string_view name, const Info& info) {
                if (position >= offset && !emit(name.data(), open.epoch->inode(info.fileId), info, readonly, position + 1))
                    return false;
                ++position;
                last.assign(name);
                return true;
            };
            open.view().enumerate(open.file, marker, open.directoryRevision, std::cref(emitChild));
            open.next = position;
            if (!resume || !last.empty()) open.marker = std::move(last);
        }
        // Capability names are only available through exact lookup, never parent enumeration.
        return used;
    }

    static void statfs(fuse_req_t request, fuse_ino_t) noexcept {
        struct statvfs out{};
        out.f_bsize = out.f_frsize = blockSize;
        out.f_blocks = out.f_bfree = out.f_bavail = (uint64_t(1) << 40) / blockSize;
        out.f_files = out.f_ffree = out.f_favail = idMask;
        out.f_namemax = 255;
        fuse_reply_statfs(request, &out);
    }
};

const fuse_lowlevel_ops& Mount::State::operations() {
    static const auto table = [] {
        fuse_lowlevel_ops ops{};
        ops.init = init;
        ops.lookup = lookup;
        ops.forget = forget;
        ops.forget_multi = forgetMany;
        ops.getattr = getattr;
        ops.setattr = setattr;
        ops.open = open;
        ops.opendir = opendir;
        ops.create = create;
        ops.mkdir = mkdir;
        ops.mknod = mknod;
        ops.unlink = unlink;
        ops.rmdir = rmdir;
        ops.rename = rename;
#ifdef __APPLE__
        ops.renamex = renamex;
#endif
        ops.symlink = symlink;
        ops.link = link;
        ops.read = read;
        ops.write = write;
        ops.flush = flush;
        ops.fsync = fsync;
        ops.fsyncdir = fsync;
        ops.release = release;
        ops.releasedir = release;
        ops.readdir = readdir;
        ops.statfs = statfs;
        return ops;
    }();
    return table;
}

#ifndef __APPLE__
void Mount::State::wakeLinux(DispatchStatus status) noexcept {
    auto previous = DispatchStatus::running;
    if (!dispatchStatus.compare_exchange_strong(previous, status)) return;
    while (::eventfd_write(dispatchWake.value, 1) != 0 && errno == EINTR) {}
}

bool Mount::State::receiveLinux(fuse_buf& buffer) noexcept {
    while (dispatchStatus == DispatchStatus::running) {
        const auto result = fuse_session_receive_buf(session, &buffer);
        if (result > 0) return true;
        if (result == -EINTR) continue;
        if (result != -EAGAIN) {
            wakeLinux(result < 0 ? DispatchStatus::failed : DispatchStatus::stopping);
            break;
        }
        // One idle reader waits for queue readiness; callbacks and reads of
        // queued requests still run in parallel. Leave the wake fd readable.
        std::lock_guard lock(dispatchWait);
        if (dispatchStatus != DispatchStatus::running) break;
        pollfd fds[] = {{dispatchWake.value, POLLIN, 0}, {fuse_session_fd(session), POLLIN, 0}};
        if (::poll(fds, 2, -1) < 0 && errno != EINTR) {
            wakeLinux(DispatchStatus::failed);
            break;
        }
    }
    return false;
}

void Mount::State::dispatchLinux() noexcept {
    struct ReceiveBuffer {
        fuse_buf value{};
        ~ReceiveBuffer() { std::free(value.mem); }
    };
    {
        // Finish INIT before parallel receives allocate their negotiated buffers.
        ReceiveBuffer initBuffer;
        while (!initReceived) {
            if (!receiveLinux(initBuffer.value)) return;
            fuse_session_process_buf(session, &initBuffer.value);
        }
    }
    if (fuse_session_exited(session)) return;
    const auto serveRequests = [this] {
        ReceiveBuffer buffer;
        while (receiveLinux(buffer.value)) fuse_session_process_buf(session, &buffer.value);
    };
    // Match libfuse3's ten-worker pool, with this dispatcher as one worker.
    std::array<std::thread, 9> workers;
    try {
        for (auto& worker : workers) worker = std::thread(serveRequests);
        {
            std::lock_guard lock(readyLock);
            initialized = dispatchStatus == DispatchStatus::running;
        }
        readySignal.notify_one();
    } catch (const std::system_error& error) {
        std::fprintf(stderr, "%s: Cannot start FUSE workers: %s\n", posix::driverFailure, error.what());
        wakeLinux(DispatchStatus::failed);
    }
    serveRequests();
    for (auto& worker : workers) if (worker.joinable()) worker.join();
}
#endif

void Mount::State::start() {
    posix::driverVersion();
#ifndef __APPLE__
    if (!caseSensitive) throw Failure("FUSE3_NAMES", "The Linux workspace requires case-sensitive names.");
#endif
    point.create();
#ifdef __APPLE__
    posix::Args args("-odefault_permissions,nosuid,nodev,nobrowse,novncache,noattrcache,noappledouble,noapplexattr,noalerts,init_timeout=5,fsname=" + source);
    channel = fuse_mount(point.path.c_str(), &args.value);
    if (!channel) throw Failure(posix::driverFailure, posix::mountHelp);
    session = fuse_lowlevel_new(&args.value, &operations(), sizeof(fuse_lowlevel_ops), this);
    if (!session) throw Failure("MACFUSE_ABI", "Cannot create a macFUSE session with the required mount options.");
    fuse_session_add_chan(session, channel);
#else
    dispatchWake.value = ::eventfd(0, EFD_CLOEXEC);
    if (dispatchWake.value < 0)
        throw Failure(posix::driverFailure, "Cannot create the FUSE dispatcher wake fd: " + posix::systemError(errno));
    posix::Args args("-odefault_permissions,nosuid,nodev,auto_unmount,subtype=omp-workspace,fsname=" + source);
    session = fuse_session_new(&args.value, &operations(), sizeof(fuse_lowlevel_ops), this);
    if (!session) throw Failure("FUSE3_ABI", "Cannot create a FUSE3 session with the required mount options.");
    if (fuse_session_mount(session, point.path.c_str()) != 0) throw Failure(posix::driverFailure, posix::mountHelp);
#endif
    attached = true;
#ifndef __APPLE__
    const auto fd = fuse_session_fd(session);
    const auto flags = ::fcntl(fd, F_GETFL);
    if (flags < 0 || ::fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0)
        throw Failure(posix::driverFailure, "Cannot configure the FUSE device fd: " + posix::systemError(errno));
#endif
    dispatcher = std::thread([this] {
#ifdef __APPLE__
        fuse_session_loop_mt(session);
#else
        dispatchLinux();
        if (dispatchStatus == DispatchStatus::failed) {
            bool unmount;
            {
                std::unique_lock lock(admission);
                unmount = !closing;
                closing = true;
            }
            // A failed receiver can leave statfs and other kernel requests
            // blocked. Retire the transport after the last worker, not after
            // the control thread returns from those requests. If close owns
            // detach already, only close the device and let it finish.
            if (unmount) fuse_session_unmount(session);
            fuse_session_destroy(session);
            session = nullptr;
        }
#endif
        {
            std::scoped_lock lock(readyLock, handlesLock);
            stopped = true;
        }
        readySignal.notify_one();
        handlesChanged.notify_all();
    });
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(8);
    {
        std::unique_lock lock(readyLock);
        if (!readySignal.wait_until(lock, deadline, [&] { return initialized || stopped; }) || !initialized || stopped
#ifndef __APPLE__
                || dispatchStatus != DispatchStatus::running
#endif
        ) throw Failure(posix::driverFailure, posix::mountHelp);
    }
#ifdef __APPLE__
    // INIT negotiates the connection, not the asynchronous mount helper's outcome.
    while (!posix::mountedAt(point.path, source) && !stopped && std::chrono::steady_clock::now() < deadline)
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    if (incompatible) throw Failure("MACFUSE_NAMES", "The macFUSE driver cannot expose this project's case-insensitive workspace names.");
#endif
    try { volume = inspect(nullptr); }
    catch (const Failure& error) {
        throw Failure(posix::driverFailure, std::string(posix::mountHelp) + " " + error.what());
    }
    mounted = {point.path, identity(), nullptr};
}

Physical Mount::State::inspect(const char* name, fuse_ino_t inode) const {
    operational();
#ifdef __APPLE__
    constexpr int flags = O_EVTONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
#else
    constexpr int flags = O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
#endif
    posix::Fd root(::open(point.path.c_str(), flags));
    posix::Fd child(name && root.value >= 0 ? ::openat(root.value, name, flags) : -1);
    const auto fd = name ? child.value : root.value;
    struct stat info{};
    struct statfs filesystem{};
    if (fd < 0 || ::fstat(fd, &info) != 0 || ::fstatfs(fd, &filesystem) != 0)
        throw Failure("PROVIDER_LOST", "Cannot verify the mounted workspace directory: " + posix::systemError(errno));
#ifdef __APPLE__
    const bool provider = std::string_view(filesystem.f_fstypename) == "macfuse" &&
        filesystem.f_mntfromname == source && filesystem.f_mntonname == point.path;
#else
    const bool provider = filesystem.f_type == FUSE_SUPER_MAGIC;
#endif
    if (!provider || !S_ISDIR(info.st_mode) || info.st_uid != owner || info.st_ino != inode || info.st_dev == point.original.st_dev)
        throw Failure("PROVIDER_LOST", "Workspace path no longer identifies the expected directory on its native FUSE mount.");
    return {info.st_dev, filesystem.f_fsid};
}

void Mount::State::stop() noexcept {
#ifdef __APPLE__
    if (!dispatcher.joinable() && channel && !cleanlyDetached) {
        // Startup never served this channel. Close it rather than resolving a volume by path.
        fuse_chan_destroy(channel);
        channel = nullptr;
    } else if (attached && !cleanlyDetached) {
        const auto fsid = posix::mountedAt(point.path, source);
        if (fsid && (mounted.cwd.empty() || std::memcmp(&*fsid, &volume.fsid, sizeof *fsid) == 0)) {
            // Address the owned filesystem, not any volume that takes over its path.
            if (const auto error = posix::unmountById(*fsid, MNT_FORCE))
                std::fprintf(stderr, "%s: Forced macFUSE cleanup failed: %s\n", posix::driverFailure, std::strerror(error));
        }
    }
#else
    // Normal unmount only detaches this namespace. Other namespaces can
    // retain the superblock, so never wait for ENODEV to stop our readers.
    if (dispatcher.joinable()) wakeLinux();
#endif
    if (dispatcher.joinable()) dispatcher.join();
#ifndef __APPLE__
    if (session && attached) {
        // libfuse unmount also releases its bookkeeping, but it lazily
        // unmounts by path if the device is still connected. After a clean
        // detach only use it when the device is already disconnected.
        bool releaseMountpoint = !cleanlyDetached;
        if (cleanlyDetached) {
            pollfd device{fuse_session_fd(session), 0, 0};
            int result;
            do { result = ::poll(&device, 1, 0); } while (result < 0 && errno == EINTR);
            releaseMountpoint = result > 0 && (device.revents & POLLERR);
        }
        if (releaseMountpoint) fuse_session_unmount(session);
    }
#endif
    if (session) fuse_session_destroy(session);
    session = nullptr;
    attached = false;
}

Mount::Mount(std::string instance, bool caseSensitiveNames, detail::Budget* budget)
    : state_(std::make_unique<State>(std::move(instance), caseSensitiveNames, budget)) { state_->start(); }

Mount::~Mount() = default;
const Root& Mount::root() const { return state_->mounted; }

HandleStats Mount::handles() const {
    auto& state = *state_;
    std::scoped_lock lock(state.handlesLock, state.nodesLock);
    return {state.handles.size(), state.handlePeak, state.nodes.size(), state.vnodePeak};
}

void Mount::drainWriters(const View& view) const {
    auto& state = *state_;
    state.operational();
    std::unique_lock lock(state.handlesLock);
    state.handlesChanged.wait_for(lock, releaseGrace, [&] { return state.stopped || !view.writableHandles(); });
    state.operational();
}

void Mount::verify(const Root& root) const {
    auto& state = *state_;
    const std::string_view cwd(root.cwd);
    std::string_view label;
    fuse_ino_t ino = FUSE_ROOT_ID;
    if (cwd != state.mounted.cwd) {
        const std::string_view prefix(state.mounted.cwd);
        if (cwd.size() <= prefix.size() || cwd.substr(0, prefix.size()) != prefix || cwd[prefix.size()] != '/')
            throw Failure("PROVIDER_LOST", "Workspace root is not under its original mount.");
        label = cwd.substr(prefix.size() + 1);
        const auto node = state.branch(label);
        if (!node || node->branch->health != root.health)
            throw Failure("PROVIDER_LOST", "Workspace root is not an issued branch capability.");
        ino = node->branch->inode;
    }
    if (root.identity != state.identity(label) || !(state.inspect(label.empty() ? nullptr : label.data(), ino) == state.volume))
        throw Failure("PROVIDER_LOST", "Mounted workspace identity changed; do not reuse this root.");
}

Root Mount::add(std::shared_ptr<View> view, std::string group) {
    auto& state = *state_;
    verify(state.mounted);
    if (state.nextEpoch > UINT16_MAX) throw Failure("WORKSPACE_RESOURCE", "The mount's inode generation space is exhausted.");
    auto epoch = std::make_shared<Epoch>(state.nextEpoch << identityBits, std::move(view));
    auto branch = std::make_shared<Branch>(std::move(epoch), std::move(group));
    auto node = std::make_shared<Node>(branch, nullptr, Handle{}, rootFileId);
    const auto label = std::string(viewPrefix) + posix::secret();
    Root root{state.point.path + '/' + label, state.identity(label), branch->health};
    {
        std::lock_guard lock(state.nodesLock);
        if (state.nodes.size() >= maxVnodes || !state.branches.emplace(label, node).second)
            throw Failure("WORKSPACE_RESOURCE", "Cannot assign a unique workspace root.");
        try {
            state.nodes.emplace(branch->inode, node);
            state.vnodePeak = std::max(state.vnodePeak, state.nodes.size());
        }
        catch (...) { state.branches.erase(label); throw; }
    }
    ++state.nextEpoch;
    try { verify(root); }
    catch (...) {
        std::lock_guard lock(state.nodesLock);
        state.branches.erase(label);
        state.nodes.erase(branch->inode);
        throw;
    }
    return root;
}

std::pair<std::shared_ptr<View>, Checkpoint> Mount::switchView(const Root& root, Engine& engine, std::string_view group,
        uint64_t generation, uint64_t expectedSeq, const std::vector<Entry>& changes, std::string_view restoreToken) {
    auto& state = *state_;
    verify(root);
    if (!root.health) throw Failure("PROVIDER_LOST", "The mount root is not a branch capability.");
    const auto node = state.branch(std::string_view(root.cwd).substr(state.point.path.size() + 1));
    if (!node) throw Failure("PROVIDER_LOST", "The mounted branch no longer exists.");
    if (state.nextEpoch > UINT16_MAX) throw Failure("WORKSPACE_RESOURCE", "The mount's inode generation space is exhausted.");
    std::shared_ptr<View> previous;
    {
        std::shared_lock lock(node->branch->names);
        previous = node->branch->current->view;
    }
    if (previous->readOnly()) throw Error(Code::readOnly, "Cannot switch an immutable workspace snapshot.");
    drainWriters(*previous);
    auto next = std::make_shared<Epoch>(state.nextEpoch << identityBits, nullptr);
    std::unique_lock<std::shared_mutex> publication;
    auto result = engine.switchView(group, generation, expectedSeq, changes, restoreToken, [&] {
        publication = std::unique_lock(node->branch->names);
        if (node->branch->current->view != previous) throw Error(Code::stale, "The mounted branch changed before the switch.");
    });
    next->view = result.first;
    // Publish only after durability. New lookups get a new inode/cache domain;
    // the existing root/cwd and read descriptors into the sealed tree remain valid.
    node->branch->current = std::move(next);
    ++state.nextEpoch;
    return result;
}

std::string Mount::watchHandles(std::function<void()> onIdle) {
    std::lock_guard guard(state_->handlesLock);
    return state_->watchHandles(std::move(onIdle));
}

void Mount::close(std::function<void()> onIdle) {
    auto& state = *state_;
    verify(state.mounted);
    {
        std::unique_lock lock(state.admission);
        const auto deadline = std::chrono::steady_clock::now() + releaseGrace;
        for (;;) {
            state.operational();
            std::unique_lock handles(state.handlesLock);
            if (state.handles.empty()) break;
            // A last close or munmap can queue RELEASE after the client has returned.
            // Leave admission open so preceding flush and writeback requests can finish.
            lock.unlock();
            if (!state.handlesChanged.wait_until(handles, deadline, [&] { return state.stopped || state.handles.empty(); })) {
                throw Failure("VIEWS_BUSY", state.watchHandles(std::move(onIdle)));
            }
            handles.unlock();
            lock.lock();
        }
        for (const auto& [_, node] : state.branches) {
            try {
                journal(*node->branch->health, IoOperation::flush, 0, [&] { node->branch->current->view->flush(); }, 0, 0, true);
            } catch (const Error& error) {
                if (error.code == Code::resource || error.code == Code::cancelled) throw;
                throw Failure("WORKSPACE_IO_FAULT", "Cannot flush workspace before unmounting: " + posix::systemError(exceptionStatus()));
            } catch (...) {
                throw Failure("WORKSPACE_IO_FAULT", "Cannot flush workspace before unmounting: " + posix::systemError(exceptionStatus()));
            }
            if (node->branch->health->fault().seq)
                throw Failure("WORKSPACE_IO_FAULT", "A workspace I/O fault is unresolved; normal unmount was refused.");
        }
        state.closing = true;
    }
    const auto error = posix::unmountClean(state.point.path);
    if (error) {
        std::unique_lock lock(state.admission);
        state.closing = false;
        throw Failure(error == EBUSY ? "VIEWS_BUSY" : posix::driverFailure,
            std::string(posix::detachHelp) + " (" + posix::systemError(error) + ").");
    }
    state.cleanlyDetached = true;
    state.stop();
    if (!state.point.remove())
        throw Failure("PROVIDER_LOST", "The FUSE volume detached but its original private mount directory could not be removed.");
}

uint32_t probe() {
    Mount mount("probe", true);
    mount.close();
    return static_cast<uint32_t>(fuse_version());
}

} // namespace workspace::mount
