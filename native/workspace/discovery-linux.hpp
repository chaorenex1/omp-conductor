#pragma once

#include <dirent.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <sys/inotify.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <unistd.h>

#include <cstring>
#include <memory>
#include <unordered_map>
#include <unordered_set>
#include <utility>

namespace discovery {
namespace {
struct InotifyGap { const char* reason; bool unavailable = false; };

class DiscoveryFd {
public:
    explicit DiscoveryFd(int fd = -1) : fd_(fd) {}
    DiscoveryFd(DiscoveryFd&& other) noexcept : fd_(other.release()) {}
    DiscoveryFd& operator=(DiscoveryFd&& other) noexcept {
        if (fd_ >= 0) ::close(fd_);
        fd_ = other.release();
        return *this;
    }
    ~DiscoveryFd() { if (fd_ >= 0) ::close(fd_); }
    int get() const { return fd_; }
    int release() { return std::exchange(fd_, -1); }
    explicit operator bool() const { return fd_ >= 0; }
private:
    int fd_;
};

using NodeId = std::pair<dev_t, ino_t>;
constexpr int openDirectory = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
constexpr int pinDirectory = O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
constexpr uint32_t names = IN_CREATE | IN_DELETE | IN_MOVED_FROM | IN_MOVED_TO;
constexpr uint32_t invalidation = IN_DELETE_SELF | IN_MOVE_SELF | IN_UNMOUNT;
constexpr uint32_t changes = IN_ATTRIB | IN_MODIFY | IN_CLOSE_WRITE;

template <typename Visit>
DiscoveryFd openRoot(std::string_view root, Visit visit) {
    DiscoveryFd fd(::open("/", pinDirectory));
    if (!fd) throw InotifyGap{"inotify-root-open"};
    for (size_t start = 0; start < root.size();) {
        const auto end = root.find('/', start);
        const std::string part(root.substr(start, end == root.npos ? root.npos : end - start));
        start = end == root.npos ? root.size() : end + 1;
        if (part.empty()) continue;
        if (part == "." || part == "..") throw InotifyGap{"inotify-root-path"};
        visit(fd.get(), part);
        fd = DiscoveryFd(::openat(fd.get(), part.c_str(), pinDirectory));
        if (!fd) throw InotifyGap{"inotify-root-open"};
    }
    return fd;
}

NodeId nodeId(int fd) {
    struct stat info{};
    if (::fstat(fd, &info) < 0 || !info.st_ino) throw InotifyGap{"inotify-directory-identity"};
    return {info.st_dev, info.st_ino};
}

std::string basicId(NodeId id) { return std::to_string(id.first) + ':' + std::to_string(id.second); }

std::string exactId(int fd) {
    struct statx info{};
    if (::statx(fd, "", AT_EMPTY_PATH, STATX_INO | STATX_BTIME, &info) < 0 ||
        !info.stx_ino || (info.stx_mask & (STATX_INO | STATX_BTIME)) != (STATX_INO | STATX_BTIME)) return {};
    const auto& birth = info.stx_btime;
    constexpr int64_t scale = 1'000'000'000;
    if (birth.tv_sec <= INT64_MIN / scale || birth.tv_sec >= INT64_MAX / scale) return {};
    return basicId({makedev(info.stx_dev_major, info.stx_dev_minor), info.stx_ino}) + ':' +
        std::to_string(birth.tv_sec * scale + birth.tv_nsec);
}

bool controlName(std::string_view name, std::string_view lower) {
    if (name.size() != lower.size()) return false;
    for (size_t i = 0; i < name.size(); ++i) {
        const char ch = name[i];
        if ((ch >= 'A' && ch <= 'Z' ? ch + ('a' - 'A') : ch) != lower[i]) return false;
    }
    return true;
}

bool excluded(std::string_view parent, std::string_view name) {
    return controlName(name, ".git") || (controlName(parent, ".omp") && controlName(name, "conductor"));
}

bool vanished(int error) { return error == ENOENT || error == ENOTDIR || error == ELOOP; }

std::string descendant(std::string_view parent, std::string_view name) {
    if (parent.empty()) return std::string(name);
    std::string result;
    result.reserve(parent.size() + 1 + name.size());
    result.append(parent).push_back('/');
    result.append(name);
    return result;
}

enum class InotifyWake { timeout, events, fence };

InotifyWake waitForInotify(int fd, int timeout, int command = -1) {
    pollfd descriptors[]{{fd, POLLIN, 0}, {command, POLLIN, 0}};
    int result;
    do { result = ::poll(descriptors, command >= 0 ? 2 : 1, timeout); } while (result < 0 && errno == EINTR);
    constexpr short failed = POLLERR | POLLHUP | POLLNVAL;
    if (result < 0 || (descriptors[0].revents & failed)) throw InotifyGap{"inotify-poll"};
    if (descriptors[1].revents & failed) throw InotifyGap{"inotify-fence-signal"};
    if (descriptors[1].revents & POLLIN) return InotifyWake::fence;
    return result ? InotifyWake::events : InotifyWake::timeout;
}

uint32_t nextFence() {
    const auto id = takeFence();
    if (!id) throw InotifyGap{"inotify-fence-signal"};
    return id;
}

class InotifyTree {
public:
    InotifyTree(std::string_view root, DiscoveryFd verified, NodeId identity)
        : fd_(::inotify_init1(IN_CLOEXEC | IN_NONBLOCK)), root_(std::move(verified)) {
        if (!fd_) throw InotifyGap{errno == EMFILE || errno == ENFILE ? "inotify-instance-limit" : "inotify-init", true};
        {
            const auto guarded = openRoot(root, [this](int fd, const std::string& part) {
                // An ancestor can move even while the project's watch stays alive.
                ancestors_.emplace(watch(fd, names | invalidation, true), part);
            });
            if (nodeId(guarded.get()) != identity) throw InotifyGap{"inotify-root-replaced"};
        }
        DiscoveryFd fd(::openat(root_.get(), ".", openDirectory));
        if (!fd) throw InotifyGap{"inotify-directory-open", true};
        rootWatch_ = enroll(std::move(fd), -1, {}, 0);
    }

    InotifyWake wait(int timeout, int command = -1) const { return waitForInotify(fd_.get(), timeout, command); }

    bool drain(bool settleTopology = false) {
        std::array<char, 64 * 1024> buffer;
        // Do not treat the syscall's buffer boundary as a rename boundary.
        // Linux may enqueue the second half of a pair on the next read.
        bool waited = false;
        size_t reads = 0;
        for (;;) {
            const ssize_t count = ::read(fd_.get(), buffer.data(), buffer.size());
            if (count < 0 && errno == EINTR) continue;
            if (count < 0 && errno == EAGAIN) {
                if (!moves_.empty() && !waited) {
                    waited = true;
                    if (wait(10) == InotifyWake::events) continue;
                }
                const bool settled = moves_.empty() && arrivals_.empty();
                for (const auto& item : moves_) {
                    if (item.second.visible) widen();
                    if (item.second.watch >= 0) retire(item.second.watch);
                }
                moves_.clear();
                // Resolve pending arrivals against the settled directory
                // mappings and finish coverage before publishing their ranges.
                for (const auto& arrival : arrivals_) cover(arrival);
                arrivals_.clear();
                // A fence needs an empty read after registrations/retirements,
                // not merely the empty read that prompted that work.
                if (!settleTopology || settled) return !widened_;
                continue;
            }
            if (count <= 0) throw InotifyGap{"inotify-read"};
            if (++reads > 32) throw InotifyGap{"inotify-backlog-limit"};
            const auto size = static_cast<size_t>(count);
            for (size_t at = 0; at < size;) {
                inotify_event event{};
                if (size - at < sizeof(event)) throw InotifyGap{"inotify-record"};
                std::memcpy(&event, buffer.data() + at, sizeof(event));
                at += sizeof(event);
                if (event.len > size - at) throw InotifyGap{"inotify-record"};
                const char* name = buffer.data() + at;
                const auto end = event.len ? static_cast<const char*>(std::memchr(name, '\0', event.len)) : name;
                if (!end || (event.len && end == name)) throw InotifyGap{"inotify-record-name"};
                process(event, {name, static_cast<size_t>(end - name)});
                at += event.len;
            }
        }
    }

    const std::vector<Candidate>& candidates() const { return candidates_; }
    void clear() { candidates_.clear(); bytes_ = 0; widened_ = false; }

private:
    struct Node {
        int parent;
        std::string name;
        NodeId id;
        std::string identity;
        std::unordered_map<std::string, int> children;
        std::unordered_map<std::string, int> files;
        bool moveSelf = false, dirty = false, ignored = false;
    };
    // Node::files owns the stable hash-map key referenced by each alias.
    struct FileName { int parent; const std::string* name; };
    struct File {
        std::string identity;
        FileName first;
        std::vector<FileName> aliases;
        bool deleted = false;
    };
    struct Move { int watch; bool visible; bool directory; };
    struct Arrival { int parent; std::string name; bool directory; };

    DiscoveryFd fd_, root_;
    int rootWatch_ = -1;
    std::unordered_map<int, Node> nodes_;
    std::unordered_map<int, File> files_;
    std::unordered_map<int, std::string> ancestors_;
    std::unordered_set<int> retired_;
    std::unordered_map<uint32_t, Move> moves_;
    std::vector<Arrival> arrivals_;
    std::vector<Candidate> candidates_;
    size_t bytes_ = 0;
    bool widened_ = false;
    int lookupWatch_ = -1;
    DiscoveryFd lookup_;

    int watch(int pinnedFd, uint32_t mask, bool isDir) {
        // Watch the pinned, no-follow inode, not a user pathname that can be
        // replaced between the open and watch syscalls. Multiple file names
        // may deliberately resolve to the same watch descriptor.
        const auto pinned = "/proc/self/fd/" + std::to_string(pinnedFd);
        const auto options = isDir ? IN_ONLYDIR | IN_MASK_CREATE : IN_MASK_ADD;
        const int wd = ::inotify_add_watch(fd_.get(), pinned.c_str(), mask | options);
        if (wd < 0) {
            if (errno == EEXIST) throw InotifyGap{"inotify-directory-alias", true};
            if (errno == ENOSPC || errno == ENOMEM) throw InotifyGap{"inotify-watch-limit", true};
            throw InotifyGap{"inotify-watch-coverage", true};
        }
        if (retired_.count(wd) || nodes_.count(wd) || ancestors_.count(wd) || (isDir && files_.count(wd)))
            throw InotifyGap{"inotify-watch-reused"};
        return wd;
    }

    int enroll(DiscoveryFd fd, int parent, std::string name, size_t length) {
        if (length >= PATH_MAX) throw InotifyGap{"inotify-path-limit", true};
        const int wd = watch(fd.get(), names | invalidation | IN_ATTRIB, true);
        Node node{parent, std::move(name), nodeId(fd.get()), exactId(fd.get()), {}, {}};
        if (parent >= 0) nodes_.at(parent).children.emplace(node.name, wd);
        const auto& current = nodes_.emplace(wd, std::move(node)).first->second;
        std::unique_ptr<DIR, int (*)(DIR*)> entries(::fdopendir(fd.get()), ::closedir);
        if (!entries) throw InotifyGap{"inotify-directory-open", true};
        fd.release();
        const auto dirFd = ::dirfd(entries.get());
        for (;;) {
            errno = 0;
            const auto* entry = ::readdir(entries.get());
            if (!entry) {
                if (errno) throw InotifyGap{"inotify-directory-list", true};
                break;
            }
            const std::string_view child(entry->d_name);
            if (child == "." || child == ".." || excluded(current.name, child)) continue;
            auto type = entry->d_type;
            if (type == DT_UNKNOWN) {
                struct stat info{};
                if (::fstatat(dirFd, entry->d_name, &info, AT_SYMLINK_NOFOLLOW) < 0) {
                    if (vanished(errno)) continue;
                    throw InotifyGap{"inotify-entry-identity", true};
                }
                if (S_ISDIR(info.st_mode)) type = DT_DIR;
                else if (S_ISREG(info.st_mode)) type = DT_REG;
            }
            if (type == DT_DIR) armChild(dirFd, wd, entry->d_name, length);
            else if (type == DT_REG) armFile(dirFd, wd, entry->d_name);
        }
        return wd;
    }

    void armChild(int fd, int parent, const char* name, size_t length) {
        DiscoveryFd child(::openat(fd, name, openDirectory));
        if (!child) {
            if (vanished(errno)) return; // Concurrent replacement is visible on the parent watch.
            throw InotifyGap{"inotify-directory-open", true};
        }
        const auto& entries = nodes_.at(parent).children;
        const auto previous = entries.find(name);
        if (previous != entries.end()) {
            if (nodes_.at(previous->second).id == nodeId(child.get())) return;
            retire(previous->second);
        }
        enroll(std::move(child), parent, name, length + (length != 0) + std::strlen(name));
    }

    void armFile(int fd, int parent, const char* name) {
        // Even a singleton inode can gain an unobserved hard link after
        // subscription. Directory watches cannot see subsequent writes
        // through that link or attribute earlier events to the correct inode.
        DiscoveryFd pinned(::openat(fd, name, O_PATH | O_NOFOLLOW | O_CLOEXEC));
        if (!pinned) {
            if (vanished(errno)) return;
            throw InotifyGap{"inotify-file-open", true};
        }
        struct stat info{};
        if (::fstat(pinned.get(), &info) < 0) throw InotifyGap{"inotify-entry-identity", true};
        if (!S_ISREG(info.st_mode)) return;
        const int wd = watch(pinned.get(), changes | IN_DELETE_SELF | IN_UNMOUNT, false);
        auto& names = nodes_.at(parent).files;
        const auto old = names.find(name);
        if (old != names.end()) {
            if (old->second == wd) return;
            forgetFile(names, old);
        }
        const auto binding = names.emplace(name, wd).first;
        const FileName alias{parent, &binding->first};
        const auto existing = files_.find(wd);
        if (existing == files_.end()) files_.emplace(wd, File{exactId(pinned.get()), alias, {}});
        else existing->second.aliases.push_back(alias);
    }

    void removeWatch(int wd) {
        // The kernel can remove the watch first and queue its own IN_IGNORED.
        if (::inotify_rm_watch(fd_.get(), wd) < 0 && errno != EINVAL) throw InotifyGap{"inotify-watch-remove"};
        retired_.insert(wd);
    }

    void forgetFile(std::unordered_map<std::string, int>& names, std::unordered_map<std::string, int>::iterator binding) {
        const int wd = binding->second;
        auto& file = files_.at(wd);
        if (file.first.name == &binding->first) {
            if (file.aliases.empty()) {
                removeWatch(wd);
                files_.erase(wd);
            } else {
                file.first = file.aliases.back();
                file.aliases.pop_back();
            }
        } else {
            for (auto alias = file.aliases.begin(); alias != file.aliases.end(); ++alias) {
                if (alias->name != &binding->first) continue;
                *alias = file.aliases.back();
                file.aliases.pop_back();
                break;
            }
        }
        names.erase(binding);
    }

    // Return the detached top watch, or -1 for a path still under the root.
    int detached(int wd) const {
        size_t depth = 0;
        while (wd != rootWatch_) {
            const int parent = nodes_.at(wd).parent;
            if (parent < 0) return wd;
            if (++depth >= PATH_MAX) throw InotifyGap{"inotify-tree-topology"};
            wd = parent;
        }
        return -1;
    }

    std::string pathOf(int wd) const {
        size_t size = 0;
        for (int current = wd; current != rootWatch_; current = nodes_.at(current).parent) {
            size += nodes_.at(current).name.size() + (current != wd);
            if (size >= PATH_MAX) throw InotifyGap{"inotify-path-limit"};
        }
        std::string path(size, '\0');
        for (int current = wd; current != rootWatch_; current = nodes_.at(current).parent) {
            const auto& name = nodes_.at(current).name;
            size -= name.size();
            path.replace(size, name.size(), name);
            if (size) path[--size] = '/';
        }
        return path;
    }

    int directoryFd(int wd, std::string_view relative) {
        if (wd == rootWatch_) return root_.get();
        if (wd == lookupWatch_ && lookup_) return lookup_.get();
        lookup_ = DiscoveryFd();
        lookupWatch_ = -1;
        std::string path(relative);
        int parent = root_.get();
        for (size_t start = 0; start < path.size();) {
            const auto end = path.find('/', start);
            if (end != path.npos) path[end] = '\0';
            DiscoveryFd child(::openat(parent, path.c_str() + start, pinDirectory));
            if (!child) return -1;
            lookup_ = std::move(child);
            parent = lookup_.get();
            start = end == path.npos ? path.size() : end + 1;
        }
        if (nodeId(parent) != nodes_.at(wd).id) return -1;
        lookupWatch_ = wd;
        return parent;
    }

    void cover(const Arrival& arrival) {
        const auto& [wd, name, isDir] = arrival;
        const auto parent = nodes_.find(wd);
        if (parent == nodes_.end() || detached(wd) >= 0 || excluded(parent->second.name, name)) return;
        const auto path = pathOf(wd);
        const int fd = directoryFd(wd, path);
        if (fd < 0) throw InotifyGap{"inotify-parent-rebound"};
        if (isDir) armChild(fd, wd, name.c_str(), path.size());
        else armFile(fd, wd, name.c_str());
    }

    void unlinkWatch(int wd) {
        auto& node = nodes_.at(wd);
        if (node.parent >= 0) nodes_.at(node.parent).children.erase(node.name);
        node.parent = -1;
    }

    void retire(int wd) {
        auto& node = nodes_.at(wd);
        while (!node.children.empty()) retire(node.children.begin()->second);
        while (!node.files.empty()) forgetFile(node.files, node.files.begin());
        unlinkWatch(wd);
        if (lookupWatch_ == wd) { lookup_ = DiscoveryFd(); lookupWatch_ = -1; }
        if (!node.ignored) removeWatch(wd);
        nodes_.erase(wd);
    }

    void widen() {
        clear();
        widened_ = true;
        candidates_.push_back({{}, {}, {}, subtree | uncertainMembership});
    }

    void add(std::string path, std::string_view fileId, std::string_view parentId, uint32_t flags) {
        if (widened_) return;
        if (!wire::utf8(path)) throw InotifyGap{"inotify-path-encoding"};
        if (!candidates_.empty()) {
            auto& last = candidates_.back();
            if (last.path == path && last.fileId == fileId && last.parentId == parentId) {
                last.flags |= flags;
                return;
            }
        }
        bytes_ += 16 + 2 * (path.size() + fileId.size() + parentId.size());
        if (candidates_.size() == maxCandidates || bytes_ > wire::maxFrame - 512) throw InotifyGap{"inotify-candidate-limit"};
        candidates_.push_back({std::move(path), std::string(fileId), std::string(parentId), flags});
    }

    void processFile(std::unordered_map<int, File>::iterator watched, uint32_t mask) {
        auto& file = watched->second;
        if (mask & IN_IGNORED) {
            if (!file.deleted) throw InotifyGap{"inotify-watch-invalidated"};
            nodes_.at(file.first.parent).files.erase(*file.first.name);
            for (const auto& alias : file.aliases) nodes_.at(alias.parent).files.erase(*alias.name);
            files_.erase(watched);
            return;
        }
        if (mask & IN_UNMOUNT) throw InotifyGap{"inotify-watch-invalidated"};
        if (mask & IN_DELETE_SELF) file.deleted = true;
        // Keep names for newly created files not yet present in the index,
        // but attach the identity from the inode watch, never a fresh stat
        // of an event name that could now refer to a different inode.
        const auto emit = [&](const FileName& binding) {
            if (const int moving = detached(binding.parent); moving >= 0) {
                nodes_.at(moving).dirty = true;
            } else {
                const auto& parent = nodes_.at(binding.parent);
                add(descendant(pathOf(binding.parent), *binding.name), file.identity, parent.identity, 0);
            }
        };
        emit(file.first);
        for (const auto& alias : file.aliases) emit(alias);
    }

    void process(const inotify_event& event, std::string_view name) {
        const int wd = event.wd;
        const auto mask = event.mask;
        if (mask & IN_Q_OVERFLOW) throw InotifyGap{"inotify-queue-overflow"};
        const auto ancestor = ancestors_.find(wd);
        if (ancestor != ancestors_.end()) {
            if (mask & (invalidation | IN_IGNORED) || ((mask & names) && name == ancestor->second))
                throw InotifyGap{"inotify-root-replaced"};
            return;
        }
        if (retired_.count(wd)) {
            if (mask & IN_IGNORED) retired_.erase(wd);
            return;
        }
        const auto file = files_.find(wd);
        if (file != files_.end()) {
            processFile(file, mask);
            return;
        }
        const auto found = nodes_.find(wd);
        if (found == nodes_.end()) throw InotifyGap{"inotify-unknown-watch"};
        auto& node = found->second;
        if (wd == rootWatch_ && (mask & (invalidation | IN_IGNORED))) throw InotifyGap{"inotify-root-invalidated"};
        if ((mask & IN_MOVE_SELF) && std::exchange(node.moveSelf, false)) return;
        if (const int moving = detached(wd); moving >= 0) {
            nodes_.at(moving).dirty = true;
            if (mask & IN_IGNORED) node.ignored = true;
            return;
        }
        if (mask & (IN_UNMOUNT | IN_IGNORED | IN_MOVE_SELF)) throw InotifyGap{"inotify-watch-invalidated"};
        const auto parentPath = pathOf(wd);
        if (name.empty()) {
            if (mask & (IN_DELETE_SELF | IN_ATTRIB)) {
                add(parentPath, node.identity, node.parent < 0 ? std::string_view{} : nodes_.at(node.parent).identity,
                    directory | (wd == rootWatch_ ? subtree : 0));
                if (mask & IN_DELETE_SELF) retire(wd);
            }
            return;
        }
        if (name == "." || name == ".." || name.find('/') != name.npos) throw InotifyGap{"inotify-record-name"};
        const bool isDir = (mask & IN_ISDIR) != 0;
        const bool visible = !excluded(node.name, name);
        const std::string leaf(name);
        const auto child = node.children.find(leaf);
        const int childWd = child == node.children.end() ? -1 : child->second;
        const auto binding = node.files.find(leaf);
        if (visible && !widened_) {
            // Mutations on regular files are reported by their inode watches.
            // The directory record adds the name, especially for a deletion
            // or move whose former binding was not yet in the catalog.
            const auto flags = isDir ? directory | ((mask & (IN_MOVED_FROM | IN_MOVED_TO)) ? subtree : 0) : 0;
            if ((mask & names) || binding == node.files.end()) {
                const std::string_view identity = (mask & (IN_CREATE | IN_MOVED_TO)) ? std::string_view{} :
                    childWd >= 0 ? nodes_.at(childWd).identity :
                    binding != node.files.end() ? files_.at(binding->second).identity : std::string_view{};
                add(descendant(parentPath, name), identity, node.identity, flags);
            }
        } else if (!parentPath.empty() && controlName(name, ".git") && (mask & names)) {
            // A nested Git marker changes whether the parent can be sampled;
            // edits inside the private tree do not affect this boundary.
            add(descendant(parentPath, name), {}, {}, 0);
        }
        if (!isDir && visible && binding != node.files.end() && (mask & names)) forgetFile(node.files, binding);
        if (mask & IN_MOVED_FROM) {
            if (moves_.size() == maxCandidates) throw InotifyGap{"inotify-move-limit"};
            if (childWd >= 0) {
                unlinkWatch(childWd);
                nodes_.at(childWd).moveSelf = true;
            }
            if (!event.cookie || !moves_.emplace(event.cookie, Move{childWd, visible, isDir}).second)
                throw InotifyGap{"inotify-move-cookie"};
        } else if (mask & IN_MOVED_TO) {
            const auto move = moves_.find(event.cookie);
            int moved = -1;
            if (move == moves_.end()) {
                if (visible) widen();
            } else {
                if (isDir != move->second.directory) throw InotifyGap{"inotify-move-type"};
                moved = move->second.watch;
                moves_.erase(move);
            }
            if (moved >= 0) {
                if (childWd >= 0) throw InotifyGap{"inotify-directory-replaced"};
                auto& old = nodes_.at(moved);
                if (old.dirty) widen();
                if (!visible || old.dirty || controlName(old.name, ".omp") != controlName(name, ".omp")) {
                    retire(moved);
                    moved = -1;
                } else {
                    old.parent = wd;
                    old.name = leaf;
                    node.children.emplace(old.name, moved);
                }
            }
            if (visible && moved < 0) arriving(wd, leaf, isDir);
        } else if (visible) {
            if (mask & IN_CREATE) arriving(wd, leaf, isDir);
            if (isDir && (mask & IN_DELETE) && childWd >= 0) retire(childWd);
        }
    }

    void arriving(int wd, const std::string& name, bool isDir) {
        if (arrivals_.size() == maxCandidates) throw InotifyGap{"inotify-arrival-limit"};
        arrivals_.push_back({wd, name, isDir});
    }
};

int observeDegraded(const Source& source, int command, std::string_view reason) {
    const auto gap = std::string("inotify-degraded:") + std::string(reason);
    if (!ready(source, {}, {}, gap)) return 2;
    try {
        for (;;) {
            waitForInotify(-1, -1, command);
            if (!fenced(source, nextFence(), gap)) return 2;
        }
    } catch (const InotifyGap& failure) {
        return loss(source, failure.reason) ? 0 : 2;
    }
}
} // namespace

int observe(const Request& request) {
    Source source;
    const int command = fenceSignal();
    if (command < 0) return loss(source, "inotify-fence-signal") ? 0 : 2;
    bool armed = false;
    try {
        auto root = openRoot(request.root, [](int, const std::string&) {});
        const auto id = nodeId(root.get());
        const auto basic = basicId(id);
        const auto exact = exactId(root.get());
        source.rootIdentity = exact.empty() ? basic : exact;
        source.volume = std::to_string(id.first);
        if (!request.rootIdentity.empty() && request.rootIdentity != source.rootIdentity &&
            (!exact.empty() || request.rootIdentity.compare(0, basic.size() + 1, basic + ':') != 0))
            throw InotifyGap{"inotify-root-replaced"};
        InotifyTree observer(request.root, std::move(root), id);
        observer.drain(true);
        armed = true;
        // Inotify provides no history across processes, even when its newly
        // armed queue is empty. Leave both the journal and cursor absent.
        if (!ready(source, {}, {}, "inotify-no-history")) return 2;
        observer.clear();
        for (;;) {
            const uint32_t id = observer.wait(-1, command) == InotifyWake::fence ? nextFence() : 0;
            const bool covered = observer.drain(id != 0);
            if (!observer.candidates().empty() && !events(source, {}, {}, observer.candidates())) return 2;
            // Only this thread writes stdout, so the host receives all
            // candidates included in the drained queue before the response.
            if (id && !fenced(source, id, covered ? "" : "inotify-uncertain-membership")) return 2;
            observer.clear();
        }
    } catch (const InotifyGap& failure) {
        if (!armed && failure.unavailable && !source.rootIdentity.empty())
            return observeDegraded(source, command, failure.reason);
        return loss(source, failure.reason) ? 0 : 2;
    }
}
} // namespace discovery
