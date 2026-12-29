#pragma once

#include "core-storage.hpp"
#include "core-names.hpp"

namespace workspace::capture::reader_detail {

constexpr size_t blobLimit = 256 * 1024;
constexpr uint64_t maxSafeSize = 9'007'199'254'740'991;

struct Node {
    uint64_t dev, ino, size, links;
    int64_t birth, modified, changed;
    uint32_t permissions, kind;
};

inline int64_t nanoseconds(int64_t seconds, uint32_t fraction) {
    return static_cast<int64_t>(static_cast<uint64_t>(seconds) * 1'000'000'000 + fraction);
}

inline bool sameNode(const Node& a, const Node& b) {
    return a.dev == b.dev && a.ino == b.ino && a.birth == b.birth && a.kind == b.kind;
}

inline bool sameVersion(const Node& a, const Node& b) {
    return sameNode(a, b) && a.size == b.size && a.links == b.links && a.permissions == b.permissions &&
        a.modified == b.modified && a.changed == b.changed;
}

inline std::string identity(const Node& node) {
    auto id = std::to_string(node.dev) + ':' + std::to_string(node.ino);
#ifndef _WIN32
    id += ':' + std::to_string(node.birth);
#endif
    return id;
}

inline std::string version(const Node& node) {
    return std::to_string(node.modified) + ':' + std::to_string(node.changed);
}

inline Stamp stamp(const Node& node, bool writeExcluded = false) {
    return {identity(node), version(node), node.kind == fileMode || node.kind == executableMode ? node.size : 0,
        node.kind, writeExcluded};
}

inline bool privateName(std::string_view actual, std::string_view lower) {
    if (actual.size() != lower.size()) return false;
    for (size_t i = 0; i < actual.size(); ++i) {
        const auto ch = actual[i];
        if ((ch >= 'A' && ch <= 'Z' ? ch + ('a' - 'A') : ch) != lower[i]) return false;
    }
    return true;
}

inline std::vector<std::string> components(std::string_view path) {
    std::vector<std::string> parts;
    if (path.empty()) return parts;
    bool omp = false;
    for (;;) {
        const auto slash = path.find('/');
        const auto leaf = path.substr(0, slash);
        if (leaf.empty() || leaf == "." || leaf == ".." || leaf.find_first_of("\\<>:\"|?*") != leaf.npos ||
            leaf.back() == ' ' || leaf.back() == '.' ||
            std::any_of(leaf.begin(), leaf.end(), [](unsigned char ch) { return ch < 32; }) ||
            privateName(leaf, ".git") || (omp && privateName(leaf, "conductor")))
            throw CaptureError("CAPTURE_PATH", "Working path is not representable in capture");
        const auto stem = leaf.substr(0, leaf.find('.'));
        if (privateName(stem, "con") || privateName(stem, "prn") || privateName(stem, "aux") ||
            privateName(stem, "nul") || privateName(stem, "conin$") || privateName(stem, "conout$") ||
            (stem.size() > 3 && (privateName(stem.substr(0, 3), "com") || privateName(stem.substr(0, 3), "lpt")) &&
            ((stem.size() == 4 && stem[3] >= '1' && stem[3] <= '9') || stem.substr(3) == "\xc2\xb9" ||
                stem.substr(3) == "\xc2\xb2" || stem.substr(3) == "\xc2\xb3")))
            throw CaptureError("CAPTURE_PATH", "Working path is a reserved device name");
#ifdef _WIN32
        try { parts.push_back(detail::NamePolicy(std::filesystem::path{}).component(leaf).raw); }
        catch (const Error& error) { throw CaptureError("CAPTURE_PATH", error.what()); }
#else
        if (leaf.size() > 255 || !detail::validUtf8(leaf))
            throw CaptureError("CAPTURE_PATH", "Working path component is not valid UTF-8");
        parts.emplace_back(leaf);
#endif
        if (slash == path.npos) return parts;
        omp = privateName(leaf, ".omp");
        path.remove_prefix(slash + 1);
    }
}

inline void expected(const Node& current, const std::string& id, const std::string& stampVersion) {
    if ((!id.empty() && identity(current) != id) || (!stampVersion.empty() && version(current) != stampVersion))
        throw CaptureError("UNSTABLE", "Working path changed since directory enumeration");
}

} // namespace workspace::capture::reader_detail

#ifdef _WIN32
#include "capture-reader-windows.hpp"
#else
#include "capture-reader-posix.hpp"
#endif

namespace workspace::capture {

class Reader {
    using Handle = reader_detail::Handle;
    using Node = reader_detail::Node;
    struct Binding { std::string name; Handle handle; Node node; };
    struct Route {
        const Handle& root;
        Node rootNode;
        std::vector<Binding> parents;
        const Handle& current() const { return parents.empty() ? root : parents.back().handle; }
        const Node& node() const { return parents.empty() ? rootNode : parents.back().node; }
    };

    std::vector<Binding> absolute_;
    const bool legacyLoose_;
#ifdef _WIN32
    mutable std::timed_mutex anchorListing_;
#endif

    const Binding& rootBinding() const { return absolute_.back(); }

    static void checkLink(const Handle& parent, const Binding& bound, bool checkVersion) {
        using namespace reader_detail;
        const auto current = at(parent, bound.name);
        if (!current || !(checkVersion ? sameVersion(bound.node, *current) : sameNode(bound.node, *current)))
            throw CaptureError("UNSTABLE", "Working directory binding changed: " + bound.name);
    }

    void confirm(const Route& route) const {
        using namespace reader_detail;
        auto child = route.parents.size();
        while (child) {
            --child;
            checkLink(child ? route.parents[child - 1].handle : route.root, route.parents[child], true);
        }
        if (!sameVersion(route.rootNode, metadata(route.root)))
            throw CaptureError("UNSTABLE", "Working root changed during collection");
        verify();
    }

    Route walk(const std::vector<std::string>& parts, size_t count, const std::string& expectedId,
               const std::string& expectedVersion, const Cancel& cancel, bool listing = false) const {
        using namespace reader_detail;
        const auto& root = rootBinding();
        verify();
        Route route{root.handle, metadata(root.handle), {}};
        route.parents.reserve(count);
        for (size_t i = 0; i < count; ++i) {
            cancel();
            const auto& name = parts[i];
            Node opened{};
            auto handle = openDirectory(route.current(), name, opened, listing && i + 1 == count);
            if (!handle) {
                const auto previous = at(route.current(), name);
                const auto current = at(route.current(), name);
                confirm(route);
                if ((current && current->kind == directoryMode) ||
                    (!previous && current) || (previous && (!current || !sameVersion(*previous, *current))) ||
                    !expectedId.empty() || !expectedVersion.empty())
                    throw CaptureError("UNSTABLE", "Working directory changed since enumeration: " + name);
                throw CaptureError(previous ? "NOT_DIRECTORY" : "NOT_FOUND", "No ordinary working directory: " + name);
            }
            route.parents.push_back({name, std::move(handle), opened});
            if (i + 1 < parts.size() && nestedMarker(route.current())) {
                confirm(route);
                throw CaptureError("NOT_DIRECTORY", "Nested Git repository is outside the workspace input: " + name);
            }
        }
        return route;
    }

public:
    explicit Reader(const std::filesystem::path& root, bool legacyLoose = false, const std::string& expectedRootIdentity = {})
        : legacyLoose_(legacyLoose) {
        using namespace reader_detail;
        if (!root.is_absolute()) throw CaptureError("CAPTURE_PATH", "Capture root must be absolute");
        std::vector<std::string> parts;
        auto anchor = openAnchor(root, parts);
        const auto anchorNode = metadata(anchor);
        if (anchorNode.kind != directoryMode) throw CaptureError("NOT_DIRECTORY", "Capture anchor is not an ordinary directory");
        absolute_.reserve(parts.size() + 1);
        absolute_.push_back({{}, std::move(anchor), anchorNode});
        for (auto& name : parts) {
            Node node{};
            auto handle = openDirectory(absolute_.back().handle, name, node);
            if (!handle) throw CaptureError("NOT_DIRECTORY", "Capture root crosses a missing or non-directory path: " + name);
            absolute_.push_back({std::move(name), std::move(handle), node});
        }
        expected(rootBinding().node, expectedRootIdentity, {});
        verify();
    }

    void verify() const {
        using namespace reader_detail;
        for (size_t i = absolute_.size() - 1; i; --i) checkLink(absolute_[i - 1].handle, absolute_[i], false);
        if (absolute_.size() == 1 && !sameNode(rootBinding().node, metadata(rootBinding().handle)))
            throw CaptureError("UNSTABLE", "Capture root identity changed");
    }

    Directory list(const std::string& path, const std::string& expectedId, const std::string& expectedVersion,
                   const Cancel& cancel, const ListEntry& emit) const {
        using namespace reader_detail;
        cancel();
        const auto parts = components(path);
        const auto route = walk(parts, parts.size(), expectedId, expectedVersion, cancel, true);
        expected(route.node(), expectedId, expectedVersion);
        const bool nested = !parts.empty() && nestedMarker(route.current());
        if (!nested) {
#ifdef _WIN32
            if (parts.empty() && absolute_.size() > 1) {
                // Acquire list access on the exact leaf via its pinned parent
                // rather than upgrading an attributes-only handle with ReOpenFile.
                Node opened{};
                const auto scan = openDirectory(absolute_[absolute_.size() - 2].handle, rootBinding().name, opened, true);
                if (!scan || !sameVersion(route.node(), opened))
                    throw CaptureError("UNSTABLE", "Capture root changed while opening its directory stream");
                enumerate(scan, cancel, emit);
            } else if (parts.empty()) {
                // The volume/share root has no parent to open through. Its
                // pinned handle has list access; only one query owns its cursor.
                std::unique_lock<std::timed_mutex> lock(anchorListing_, std::defer_lock);
                while (!lock.try_lock_for(std::chrono::milliseconds(16))) cancel();
                cancel();
                enumerate(route.current(), cancel, emit);
            } else
#endif
                enumerate(route.current(), cancel, emit);
        }
        cancel();
        if ((!parts.empty() && nested != nestedMarker(route.current())) ||
            !sameVersion(route.node(), metadata(route.current())))
            throw CaptureError("UNSTABLE", "Working directory changed while listing: " + path);
        confirm(route);
        return {stamp(route.node()), nested};
    }

    Payload read(const std::string& path, const std::string& expectedId, const std::string& expectedVersion,
                 const Cancel& cancel, const Reserve& reserve, const MakeLoose& makeLoose, const ReadProgress& progress) const {
        using namespace reader_detail;
        cancel();
        const auto parts = components(path);
        if (parts.empty()) throw CaptureError("NOT_FILE", "Capture root is not a file");
        const auto route = walk(parts, parts.size() - 1, expectedId, expectedVersion, cancel);
        const auto& parent = route.current();
        const auto& leaf = parts.back();
        const auto previous = at(parent, leaf);
        if (!previous || (previous->kind != fileMode && previous->kind != executableMode)) {
            const auto current = at(parent, leaf);
            confirm(route);
            if ((!previous && current) || (previous && (!current || !sameVersion(*previous, *current))) ||
                !expectedId.empty() || !expectedVersion.empty())
                throw CaptureError("UNSTABLE", "Working file changed since enumeration: " + path);
            throw CaptureError(previous ? "NOT_FILE" : "NOT_FOUND", "No ordinary working file: " + path);
        }
        expected(*previous, expectedId, expectedVersion);
        if (previous->size > maxSafeSize) throw CaptureError("IO", "Working file size is outside the supported range: " + path);
        const bool loose = legacyLoose_ || previous->size > blobLimit;
        const auto bufferSize = static_cast<size_t>(std::min<uint64_t>(previous->size, blobLimit));
        Payload result;
        result.permit = reserve(bufferSize, loose);
        cancel();
        bool writeExcluded = false;
        const auto file = openFile(parent, leaf, *previous, writeExcluded);
        if (!sameVersion(*previous, metadata(file))) throw CaptureError("UNSTABLE", "Working file changed while opening: " + path);
        if (loose) result.temp = makeLoose();
        std::unique_ptr<unsigned char[]> buffer(bufferSize ? new unsigned char[bufferSize] : nullptr);
        detail::Sha256 hash;
        for (uint64_t offset = 0; offset < previous->size;) {
            const auto length = static_cast<size_t>(std::min<uint64_t>(bufferSize, previous->size - offset));
            size_t done = 0;
            while (done < length) {
                cancel();
                const auto received = readSome(file, buffer.get() + done, length - done, offset + done);
                if (!received) throw CaptureError("UNSTABLE", "Working file was truncated while reading: " + path);
                done += received;
                if (progress) progress(received);
            }
            hash.add(buffer.get(), length);
            if (loose) result.temp->write(buffer.get(), length);
            offset += length;
        }
        cancel();
        const auto current = at(parent, leaf);
        if (!current || !sameVersion(*previous, *current) || !sameVersion(*previous, metadata(file)))
            throw CaptureError("UNSTABLE", "Working file changed while reading: " + path);
        confirm(route);
        cancel();
        result.object = hash.finish();
#ifdef _WIN32
        if (writeExcluded) writeExcluded = ntfsIdentity(file, *previous);
#endif
        result.stamp = stamp(*previous, writeExcluded);
        if (!loose) result.bytes = std::move(buffer);
        return result;
    }
};

} // namespace workspace::capture
