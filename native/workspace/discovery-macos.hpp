#pragma once

#include <CoreServices/CoreServices.h>
#include <charconv>
#include <chrono>
#include <cstring>
#include <ctime>
#include <fcntl.h>
#include <limits.h>
#include <map>
#include <memory>
#include <optional>
#include <sys/attr.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <type_traits>
#include <unistd.h>
#include <utility>
#include <uuid/uuid.h>

namespace discovery {
namespace {
using EventId = FSEventStreamEventId;
using Clock = std::chrono::steady_clock;
constexpr auto sinceNow = kFSEventStreamEventIdSinceNow;
constexpr auto historyBudget = std::chrono::seconds(2);
constexpr auto nestedSampleInterval = std::chrono::seconds(5);
constexpr size_t maxHistoryRecords = 100'000;

void releaseCF(const void* ref) { CFRelease(ref); }
template<class T>
using OwnedCF = std::unique_ptr<std::remove_pointer_t<T>, decltype(&releaseCF)>;

struct OpenDirectory {
    const int fd;
    explicit OpenDirectory(const char* path) : fd(open(path, O_EVTONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)) {}
    OpenDirectory(const OpenDirectory&) = delete;
    ~OpenDirectory() { if (fd >= 0) close(fd); }
};

bool sameNode(const struct stat& a, const struct stat& b) {
    return S_ISDIR(b.st_mode) && a.st_dev == b.st_dev && a.st_ino == b.st_ino &&
        a.st_birthtimespec.tv_sec == b.st_birthtimespec.tv_sec && a.st_birthtimespec.tv_nsec == b.st_birthtimespec.tv_nsec;
}

std::string deviceIdentity(dev_t device) {
    return std::to_string(static_cast<std::make_unsigned_t<dev_t>>(device));
}

std::string rootIdentity(const struct stat& node) {
    const auto ns = static_cast<uint64_t>(node.st_birthtimespec.tv_sec) * 1'000'000'000 + node.st_birthtimespec.tv_nsec;
    return deviceIdentity(node.st_dev) + ':' + std::to_string(node.st_ino) + ':' + std::to_string(static_cast<int64_t>(ns));
}

std::string pathOf(int fd, int command) {
    char path[PATH_MAX];
    if (fcntl(fd, command, path) == -1 || path[0] != '/') return {};
    return path;
}

std::string volumeUUID(const char* mount) {
    struct attrlist attrs{};
    attrs.bitmapcount = ATTR_BIT_MAP_COUNT;
    attrs.volattr = ATTR_VOL_INFO | ATTR_VOL_UUID;
    struct { uint32_t size; uuid_t uuid; } result{};
    if (getattrlist(mount, &attrs, &result, sizeof(result), 0) != 0 || result.size != sizeof(result) || uuid_is_null(result.uuid))
        return {};
    char text[37];
    uuid_unparse_upper(result.uuid, text);
    return text;
}

std::string journalUUID(dev_t device) {
    const OwnedCF<CFUUIDRef> uuid(FSEventsCopyUUIDForDevice(device), releaseCF);
    if (!uuid) return {};
    const OwnedCF<CFStringRef> id(CFUUIDCreateString(nullptr, uuid.get()), releaseCF);
    char text[37];
    return id && CFStringGetCString(id.get(), text, sizeof(text), kCFStringEncodingASCII) ? text : "";
}

// Component boundary, not a string prefix: e.g. Root is not an ancestor of Roots.
std::optional<std::string_view> relativeTo(std::string_view path, std::string_view base) {
    if (base.empty() || base == "/") {
        if (!path.empty() && path.front() == '/') path.remove_prefix(1);
        return path;
    }
    if (path == base) return std::string_view{};
    if (path.size() <= base.size() || path.compare(0, base.size(), base) || path[base.size()] != '/') return std::nullopt;
    return path.substr(base.size() + 1);
}

bool asciiName(std::string_view component, std::string_view lower) {
    if (component.size() != lower.size()) return false;
    for (size_t i = 0; i < lower.size(); ++i) {
        const auto c = component[i];
        if ((c >= 'A' && c <= 'Z' ? c + ('a' - 'A') : c) != lower[i]) return false;
    }
    return true;
}

bool privatePath(std::string_view path) {
    bool omp = false;
    while (!path.empty()) {
        const auto slash = path.find('/');
        const auto component = path.substr(0, slash);
        if (asciiName(component, ".git") || (omp && asciiName(component, "conductor"))) return true;
        if (slash == path.npos) break;
        omp = asciiName(component, ".omp");
        path.remove_prefix(slash + 1);
    }
    return false;
}

bool validId(EventId id) { return id != 0 && id != sinceNow; }

EventId storedId(std::string_view text) {
    if (text.empty() || text.front() == '0') return 0;
    EventId id = 0;
    const auto end = text.data() + text.size();
    const auto result = std::from_chars(text.data(), end, id);
    return result.ec == std::errc{} && result.ptr == end && validId(id) ? id : 0;
}

bool validName(std::string_view path) {
    if (!wire::utf8(path)) return false;
    while (!path.empty()) {
        const auto slash = path.find('/');
        const auto component = path.substr(0, slash);
        if (component.empty() || component == "." || component == "..") return false;
        if (slash == path.npos) return true;
        path.remove_prefix(slash + 1);
    }
    return true;
}

struct Batch {
    std::vector<Candidate> candidates;
    size_t bytes = 0;
    bool overflow = false;

    void add(std::string_view path, std::string id, uint32_t flags) {
        // Bound both decoded storage and its hex encoding in the shared wire frame.
        if (overflow) return;
        bytes += path.size() + id.size() + 16;
        if (candidates.size() == maxCandidates || bytes > wire::maxFrame / 3) { overflow = true; return; }
        candidates.push_back({std::string(path), std::move(id), {}, flags});
    }

    bool send(const Source& source) {
        // A bounded input queue can expand to a full-root nomination without
        // killing a subscription whose kernel coverage remains intact.
        if (overflow) {
            candidates.clear();
            candidates.push_back({{}, {}, {}, subtree | directory});
        }
        if (!candidates.empty() && !events(source, {}, {}, candidates)) return false;
        candidates.clear();
        bytes = 0;
        overflow = false;
        return true;
    }
};

// A device journal cannot cover mount contents. Keep those scopes live via
// bounded periodic reconciliation, without broadening each tick to the project.
class NestedCoverage {
public:
    NestedCoverage(std::string_view physical, std::string_view logical) : physical_(physical), logical_(logical) {}

    bool refresh(Batch* dirty = nullptr) {
        struct statfs* table = nullptr;
        const auto count = getmntinfo(&table, MNT_NOWAIT);
        bool unknown = count <= 0;
        if (count > 0) {
            ++epoch_;
            for (int i = 0; i < count; ++i) {
                const auto& fs = table[i];
                auto path = relativeTo(fs.f_mntonname, physical_);
                if (!path && !logical_.empty() && logical_ != physical_) path = relativeTo(fs.f_mntonname, logical_);
                if (!path || path->empty() || privatePath(*path)) continue;
                if (!validName(*path)) { unknown = true; continue; }
                const auto previous = mounts_.find(*path);
                if (previous == mounts_.end()) {
                    mounts_.emplace(std::string(*path), Mount{fs.f_fsid, epoch_});
                    if (dirty) dirty->add(*path, {}, directory | subtree);
                } else if (previous->second.seen != epoch_) {
                    if (dirty && std::memcmp(&previous->second.fsid, &fs.f_fsid, sizeof(fsid_t)) != 0)
                        dirty->add(*path, {}, directory | subtree);
                    previous->second = {fs.f_fsid, epoch_};
                }
            }
            for (auto it = mounts_.begin(); it != mounts_.end();) {
                if (it->second.seen == epoch_) { ++it; continue; }
                if (dirty) dirty->add(it->first, {}, directory | subtree);
                it = mounts_.erase(it);
            }
        }
        if (unknown && !unavailable_ && dirty) dirty->add({}, {}, directory | subtree);
        unavailable_ = unknown;
        return unknown || !mounts_.empty();
    }

    void sample(Batch& batch) {
        auto it = mounts_.upper_bound(lastSample_);
        auto last = mounts_.end();
        for (size_t seen = 0, emitted = 0; seen < mounts_.size() && emitted < 4; ++seen) {
            if (it == mounts_.end()) it = mounts_.begin();
            last = it++;
            std::string_view path(last->first);
            if (coveredByParent(path)) continue;
            // The mount is still at this pathname. A named directory-only
            // candidate without IDs requests a sample; it is not a live event
            // that can invalidate an in-flight scan or require a parent relist.
            batch.add(path, {}, directory);
            ++emitted;
        }
        if (last != mounts_.end()) lastSample_ = last->first;
    }

private:
    bool coveredByParent(std::string_view path) const {
        for (auto slash = path.rfind('/'); slash != path.npos; slash = path.rfind('/')) {
            path = path.substr(0, slash);
            if (mounts_.find(path) != mounts_.end()) return true;
        }
        return false;
    }

    struct Mount { fsid_t fsid; uint64_t seen; };
    const std::string_view physical_, logical_;
    std::map<std::string, Mount, std::less<>> mounts_;
    std::string lastSample_;
    uint64_t epoch_ = 0;
    bool unavailable_ = false;
};

struct Observer {
    const std::string_view root; // volume-relative, with the actual spelling from the root descriptor
    const std::string devicePrefix;
    const EventId from, upper;
    const bool historical;
    const char* failure = nullptr;
    size_t records = 0;
    EventId done = 0, lastLive = 0;
    bool anchored = false, mountChanged = false;
    Batch batch;

    Observer(std::string_view root, dev_t device, EventId from = 0, EventId upper = 0, bool historical = false)
        : root(root), devicePrefix(deviceIdentity(device) + ':'), from(from), upper(upper), historical(historical) {}

    static void callback(ConstFSEventStreamRef, void* context, size_t count, void* raw,
                         const FSEventStreamEventFlags flags[], const EventId ids[]) {
        auto& self = *static_cast<Observer*>(context);
        const auto paths = static_cast<CFArrayRef>(raw);
        for (size_t i = 0; i < count && !self.failure; ++i) self.record(paths, i, flags[i], ids[i]);
    }

    void record(CFArrayRef paths, size_t i, FSEventStreamEventFlags flags, EventId id) {
        if (flags & kFSEventStreamEventFlagEventIdsWrapped) { failure = "fsevents-id-wrap"; return; }
        if (flags & (kFSEventStreamEventFlagUserDropped | kFSEventStreamEventFlagKernelDropped)) {
            failure = "fsevents-events-dropped";
            return;
        }
        if (flags & kFSEventStreamEventFlagRootChanged) { failure = "fsevents-root-changed"; return; }
        if (flags & kFSEventStreamEventFlagHistoryDone) {
            if (!historical || !validId(id)) { failure = "fsevents-invalid-history-end"; return; }
            done = id;
            return; // A sentinel path has no meaning and cannot witness a retained record.
        }
        if (historical) {
            if (done) return; // The separately registered live stream owns contemporary callbacks.
            if (++records > maxHistoryRecords) { failure = "fsevents-history-limit"; return; }
            if (id > upper) return;
        }

        const auto entry = static_cast<CFDictionaryRef>(CFArrayGetValueAtIndex(paths, static_cast<CFIndex>(i)));
        const auto name = static_cast<CFStringRef>(CFDictionaryGetValue(entry, kFSEventStreamEventExtendedDataPathKey));
        char buffer[PATH_MAX * 4];
        if (!name || !CFStringGetCString(name, buffer, sizeof(buffer), kCFStringEncodingUTF8)) {
            failure = "fsevents-unreadable-path";
            return;
        }
        std::string_view path(buffer);
        if (!path.empty() && path.front() == '/') path.remove_prefix(1);
        if (!path.empty() && path.back() == '/') path.remove_suffix(1);
        if (!validName(path) || (!path.empty() && path.back() == '/')) { failure = "fsevents-invalid-path"; return; }
        const auto relative = relativeTo(path, root);
        const bool ancestor = !relative && relativeTo(root, path).has_value();
        if (flags & (kFSEventStreamEventFlagMount | kFSEventStreamEventFlagUnmount)) {
            if (relative && privatePath(*relative)) return;
            if (relative || ancestor || !historical) {
                mountChanged = true;
                if (historical) failure = "fsevents-history-mount-changed";
                else if (relative && !relative->empty()) batch.add(*relative, {}, subtree | directory);
            }
            return;
        }
        if (!validId(id) || (!historical && id < lastLive)) { failure = "fsevents-id-regression"; return; }
        if (!historical) lastLive = id;
        const bool recursive = flags & kFSEventStreamEventFlagMustScanSubDirs;
        if (historical && id == from && !recursive) anchored = true;
        if (!relative) {
            // The history stream watches the volume to witness the cursor even
            // for a quiet root. The live stream already filters by our root;
            // an unexpected spelling or coalesced ancestor must not be ignored.
            if (!historical || ancestor) batch.add({}, {}, subtree | directory);
            return;
        }
        constexpr auto nameChange = kFSEventStreamEventFlagItemCreated | kFSEventStreamEventFlagItemRemoved |
            kFSEventStreamEventFlagItemRenamed;
        if (relative->empty()) {
            if (flags & nameChange) failure = "fsevents-root-changed";
            else batch.add({}, {}, subtree | directory);
            return;
        }
        const bool dir = (flags & kFSEventStreamEventFlagItemIsDir) || recursive;
        const bool typed = flags & (kFSEventStreamEventFlagItemIsFile | kFSEventStreamEventFlagItemIsSymlink);
        const bool hardlink = flags & (kFSEventStreamEventFlagItemIsHardlink | kFSEventStreamEventFlagItemIsLastHardlink);
        const auto number = static_cast<CFNumberRef>(CFDictionaryGetValue(entry, kFSEventStreamEventExtendedFileIDKey));
        int64_t inode = 0;
        // Historical extended data gives only the file inode, not the parent.
        if (number && !CFNumberGetValue(number, kCFNumberSInt64Type, &inode)) inode = 0;
        if (hardlink && !inode) batch.add({}, {}, subtree | directory);
        // Use device + inode to nominate all indexed births and aliases; the
        // event does not identify the birth or prove that the alias still exists.
        auto fileId = inode && (hardlink || !privatePath(*relative)) ?
            devicePrefix + std::to_string(static_cast<uint64_t>(inode)) : std::string{};
        batch.add(*relative, std::move(fileId), (dir ? directory : 0) |
            (recursive || dir || !typed || (flags & nameChange) ? subtree : 0));
    }
};

class Stream {
public:
    Stream() = default;
    Stream(const Stream&) = delete;
    ~Stream() {
        if (!stream_) return;
        if (started_) FSEventStreamStop(stream_);
        FSEventStreamInvalidate(stream_);
        FSEventStreamRelease(stream_);
    }

    bool start(Observer& observer, dev_t device, const char* watch, EventId since, FSEventStreamCreateFlags flags) {
        const OwnedCF<CFStringRef> path(CFStringCreateWithFileSystemRepresentation(nullptr, watch), releaseCF);
        if (!path) return false;
        const void* value = path.get();
        const OwnedCF<CFArrayRef> paths(CFArrayCreate(nullptr, &value, 1, &kCFTypeArrayCallBacks), releaseCF);
        if (!paths) return false;
        FSEventStreamContext context{0, &observer, nullptr, nullptr, nullptr};
        stream_ = FSEventStreamCreateRelativeToDevice(nullptr, Observer::callback, &context, device, paths.get(), since,
            0.05, flags | kFSEventStreamCreateFlagFileEvents | kFSEventStreamCreateFlagNoDefer |
            kFSEventStreamCreateFlagUseCFTypes | kFSEventStreamCreateFlagUseExtendedData);
        if (!stream_) return false;
        // All callbacks and lifecycle operations use this thread, including teardown.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        FSEventStreamScheduleWithRunLoop(stream_, CFRunLoopGetCurrent(), kCFRunLoopDefaultMode);
#pragma clang diagnostic pop
        started_ = FSEventStreamGetDeviceBeingWatched(stream_) == device && FSEventStreamStart(stream_);
        return started_;
    }
private:
    FSEventStreamRef stream_ = nullptr;
    bool started_ = false;
};
} // namespace

int observe(const Request& request) {
    Source source;
    const auto stop = [&](const char* reason) { loss(source, reason); return 2; };
    const OpenDirectory handle(request.root.c_str());
    struct stat root{};
    struct statfs fs{};
    if (handle.fd < 0 || fstat(handle.fd, &root) != 0 || !S_ISDIR(root.st_mode) || !root.st_dev || !root.st_ino ||
        fstatfs(handle.fd, &fs) != 0) return stop("fsevents-root-unavailable");
    source.rootIdentity = rootIdentity(root);
    if (!request.rootIdentity.empty() && source.rootIdentity != request.rootIdentity) return stop("fsevents-root-changed");
    if (!(fs.f_flags & MNT_LOCAL) || std::strcmp(fs.f_fstypename, "apfs") != 0) return stop("fsevents-volume-unsupported");
    struct stat mountNode{};
    std::string physicalMount;
    {
        const OpenDirectory mount(fs.f_mntonname);
        if (mount.fd < 0 || fstat(mount.fd, &mountNode) != 0 || mountNode.st_dev != root.st_dev)
            return stop("fsevents-volume-unavailable");
        physicalMount = pathOf(mount.fd, F_GETPATH_NOFIRMLINK);
    }
    const auto physicalRoot = pathOf(handle.fd, F_GETPATH_NOFIRMLINK);
    if (physicalRoot.empty() || physicalMount.empty()) return stop("fsevents-volume-path-unavailable");
    const auto relative = relativeTo(physicalRoot, physicalMount);
    if (!relative || !validName(*relative)) return stop("fsevents-volume-path-unavailable");
    const auto logicalRoot = pathOf(handle.fd, F_GETPATH);
    NestedCoverage nested(physicalRoot, logicalRoot);
    const bool nestedAtStart = nested.refresh();
    source.volume = volumeUUID(fs.f_mntonname);
    if (source.volume.empty()) return stop("fsevents-volume-uuid-unavailable");
    source.journal = journalUUID(root.st_dev);
    const auto namedRoot = [&] {
        struct stat named{};
        return lstat(request.root.c_str(), &named) == 0 && sameNode(root, named);
    };
    const auto markersMatch = [&] {
        struct stat named{};
        return lstat(fs.f_mntonname, &named) == 0 && sameNode(mountNode, named) &&
            source.volume == volumeUUID(fs.f_mntonname) && source.journal == journalUUID(root.st_dev);
    };

    Observer live{*relative, root.st_dev};
    Stream liveStream;
    const std::string watchPath(*relative);
    if (!liveStream.start(live, root.st_dev, watchPath.c_str(), sinceNow, kFSEventStreamCreateFlagWatchRoot))
        return stop("fsevents-subscribe-failed");
    if (!namedRoot()) return stop("fsevents-root-changed");

    // This is the volume's pre-scan bound, not the host-wide current ID or a
    // callback ID that may include changes made while the worktree is being scanned.
    // The device-time API takes Unix (not Core Foundation) epoch seconds.
    const auto now = std::time(nullptr);
    auto upper = source.journal.empty() || now == std::time_t(-1) ? 0 :
        FSEventsGetLastEventIdForDeviceBeforeTime(root.st_dev, static_cast<CFAbsoluteTime>(now));
    if (!validId(upper) || nestedAtStart) upper = 0;
    const auto saved = storedId(request.cursor);
    const bool sameSource = !source.journal.empty() && request.volume == source.volume && request.journal == source.journal;
    const char* gap = "fsevents-no-checkpoint";
    if (nestedAtStart) gap = "fsevents-nested-volume";
    else if (source.journal.empty() || !upper) gap = "fsevents-history-unavailable";
    else if (!request.cursor.empty() && !sameSource) gap = "fsevents-source-changed";
    else if (!request.cursor.empty() && (!saved || saved > upper)) gap = "fsevents-invalid-checkpoint";
    else if (saved == 1) gap = "fsevents-retained-start-unknown"; // sinceWhen=0 would replay the whole journal.

    {
        Observer history{*relative, root.st_dev, saved, upper, true};
        bool replayed = false;
        if (sameSource && saved > 1 && saved <= upper) {
            Stream historyStream;
            const auto deadline = Clock::now() + historyBudget;
            if (!historyStream.start(history, root.st_dev, "", saved - 1, kFSEventStreamCreateFlagFullHistory))
                gap = "fsevents-history-start-failed";
            else {
                while (!live.failure && !history.failure && !history.done && !history.batch.overflow) {
                    const auto remaining = std::chrono::duration<double>(deadline - Clock::now()).count();
                    if (remaining <= 0 || CFRunLoopRunInMode(kCFRunLoopDefaultMode, remaining, true) == kCFRunLoopRunFinished) break;
                }
                if (history.failure) {
                    gap = history.failure;
                    if (std::string_view(gap) == "fsevents-id-wrap") upper = 0;
                } else if (history.batch.overflow) gap = "fsevents-history-limit";
                else if (!history.done) gap = "fsevents-history-incomplete";
                else if (history.done < upper) {
                    gap = "fsevents-history-bound-not-reached";
                    upper = 0;
                } else if (!history.anchored) gap = "fsevents-retained-start-unknown";
                else {
                    replayed = true;
                    // A retained record and HistoryDone are not a content guarantee:
                    // writable descriptors or mappings can hide changes until close/unmap.
                    gap = "fsevents-open-writers-unverifiable";
                }
            }
        }
        if (live.failure) return stop(live.failure);
        if (!namedRoot() || !markersMatch()) return stop("fsevents-source-changed");
        const bool nestedNow = nested.refresh(&live.batch);
        if (nestedNow || history.mountChanged) {
            if (nestedNow) gap = "fsevents-nested-volume";
            upper = 0;
            replayed = false;
        }
        live.mountChanged = false;
        if (!history.done || history.failure || history.batch.overflow || !upper) history.batch.candidates.clear();
        if (!ready(source, replayed ? request.cursor : std::string{}, upper ? std::to_string(upper) : std::string{}, gap,
                   history.batch.candidates) || !live.batch.send(source)) return 2;
    }

    auto time = Clock::now();
    auto checkMarkersAt = time + historyBudget;
    auto sampleNestedAt = time + nestedSampleInterval;
    Batch nestedBatch;
    for (;;) {
        const auto result = CFRunLoopRunInMode(kCFRunLoopDefaultMode, 1.0, true);
        if (live.failure) return stop(live.failure);
        if (result == kCFRunLoopRunFinished || result == kCFRunLoopRunStopped) return stop("fsevents-subscription-ended");
        if (!namedRoot()) return stop("fsevents-root-changed");
        time = Clock::now();
        if (time >= checkMarkersAt || live.mountChanged) {
            if (!markersMatch()) return stop("fsevents-source-changed");
            nested.refresh(&live.batch);
            live.mountChanged = false;
            checkMarkersAt = time + historyBudget;
        }
        if (!live.batch.send(source)) return 2;
        if (time >= sampleNestedAt) {
            nested.sample(nestedBatch);
            if (!nestedBatch.send(source)) return 2;
            sampleNestedAt = time + nestedSampleInterval;
        }
    }
}
} // namespace discovery
