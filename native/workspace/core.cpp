#include "core-storage.hpp"

#include <cstring>
#include <deque>
#include <set>
#include <shared_mutex>

namespace workspace::detail {

struct Names {
    using is_transparent = void;
    bool operator()(std::wstring_view a, std::wstring_view b) const noexcept {
        if (a.empty() || b.empty()) return a.empty() && !b.empty();
        return CompareStringOrdinal(a.data(), static_cast<int>(a.size()), b.data(), static_cast<int>(b.size()), TRUE)
            == CSTR_LESS_THAN;
    }
};

struct Name { std::string raw; std::wstring key; };
using Path = std::vector<Name>;

static Name component(std::string_view raw) {
    if (raw.empty() || raw.size() > 1020 || raw.back() == '.' || raw.back() == ' ' ||
        raw.find_first_of("\\:*?\"<>|/") != std::string_view::npos ||
        std::any_of(raw.begin(), raw.end(), [](unsigned char ch) { return ch < 32; }))
        fail(Code::invalidPath, "unsupported workspace path component: " + std::string(raw));
    wchar_t wide[255];
    const auto size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, raw.data(), static_cast<int>(raw.size()), wide, 255);
    if (!size) fail(Code::invalidPath, "workspace name is not representable on Windows");
    const std::wstring key(wide, size);
    auto stem = std::wstring_view(key).substr(0, key.find(L'.'));
    while (!stem.empty() && stem.back() == L' ') stem.remove_suffix(1);
    const auto equal = [](std::wstring_view a, std::wstring_view b) { return !Names{}(a, b) && !Names{}(b, a); };
    if (equal(stem, L"CON") || equal(stem, L"PRN") || equal(stem, L"AUX") || equal(stem, L"NUL") ||
        equal(stem, L"CONIN$") || equal(stem, L"CONOUT$") ||
        (stem.size() == 4 && (equal(stem.substr(0, 3), L"COM") || equal(stem.substr(0, 3), L"LPT")) &&
         std::wstring_view(L"123456789\u00b9\u00b2\u00b3").find(stem.back()) != std::wstring_view::npos))
        fail(Code::invalidPath, "reserved Windows device name: " + std::string(raw));
    return {std::string(raw), key};
}

static Path parse(std::string_view path) {
    Path parts;
    if (path.empty()) return parts;
    for (;;) {
        const auto slash = path.find('/');
        parts.push_back(component(path.substr(0, slash)));
        if (slash == std::string_view::npos) break;
        path.remove_prefix(slash + 1);
    }
    const auto equal = [](std::wstring_view a, std::wstring_view b) { return !Names{}(a, b) && !Names{}(b, a); };
    for (const auto& part : parts) if (equal(part.key, L".git")) fail(Code::accessDenied, "Git metadata is not in workspace views");
    if (parts.size() >= 2 && equal(parts[0].key, L".omp") && equal(parts[1].key, L"conductor"))
        fail(Code::accessDenied, "control data is not in workspace views");
    return parts;
}

static void entryType(const Entry& entry, bool deletion) {
    if ((entry.mode == directoryMode || (deletion && !entry.mode)) && entry.object.empty() && !entry.size) return;
    if ((entry.mode == fileMode || entry.mode == executableMode) && isHash(entry.object) && entry.size <= maxFileSize) return;
    fail(Code::corrupt, "unsupported workspace entry: " + entry.path);
}

struct Base {
    Name name;
    Entry entry;
    std::map<std::wstring, std::unique_ptr<Base>, Names> children;
};

struct Mutation {
    uint64_t revision, writer, first, last;
    bool structural;
};
using Block = std::array<unsigned char, blockSize>;
struct Node {
    const Base* base;
    Name name;
    const uint64_t id;
    const uint32_t mode;
    std::weak_ptr<Node> parent;
    bool linked = true, deleteDisposition = false;
    uint64_t deleteOnCloseOwner = 0;
    size_t pendingInTree = 0;
    uint64_t size = 0, revision = 0, subtreeRevision = 0;
    std::string object;
    uint64_t objectSize = 0, visible = 0;
    std::map<uint64_t, Block> blocks;
    std::deque<Mutation> history;
    uint64_t truncatedHistory = 0;
    std::map<std::wstring, std::shared_ptr<Node>, Names> children;
    // Entries combine dirty descendants with each slot's last namespace change.
    std::map<std::wstring, uint64_t, Names> changed;
    mutable std::mutex lock;
    std::atomic_size_t& blockCount;

    Node(const Base* source, Name pathName, uint64_t fileId, uint32_t type, std::atomic_size_t& blockCount)
        : base(source), name(std::move(pathName)), id(fileId), mode(type), blockCount(blockCount) {
        if (base) {
            size = visible = objectSize = base->entry.size;
            object = base->entry.object;
            revision = base->entry.revision;
        }
    }
    ~Node() { blockCount -= blocks.size(); }
    bool deleting() const { return deleteDisposition || deleteOnCloseOwner; }
};

struct Tail {
    uint64_t generation = 0, seq = 0;
    std::string id;
    bool dirty = false;
};
struct Record { Entry entry; bool net; };

static void number(std::string& data, uint64_t value) {
    for (unsigned byte = 0; byte < 8; ++byte) data.push_back(static_cast<char>(value >> (8 * byte)));
}
static void text(std::string& data, std::string_view value) {
    number(data, value.size());
    data.append(value);
}
struct Decode {
    std::string_view data;
    std::string_view take(size_t n) {
        if (n > data.size()) fail(Code::corrupt, "incomplete workspace manifest");
        const auto value = data.substr(0, n);
        data.remove_prefix(n);
        return value;
    }
    uint64_t number() {
        uint64_t value = 0;
        const auto bytes = take(8);
        for (unsigned i = 0; i < 8; ++i) value |= uint64_t(static_cast<unsigned char>(bytes[i])) << (8 * i);
        return value;
    }
    std::string text() {
        const auto n = number();
        if (n > data.size()) fail(Code::corrupt, "invalid workspace manifest string length");
        return std::string(take(static_cast<size_t>(n)));
    }
    bool flag() {
        const auto byte = take(1)[0];
        if (byte != 0 && byte != 1) fail(Code::corrupt, "invalid workspace manifest flag");
        return byte != 0;
    }
    void expect(std::string_view value) {
        if (take(value.size()) != value) fail(Code::corrupt, "unexpected workspace manifest identity or format");
    }
    void done() {
        if (!data.empty()) fail(Code::corrupt, "trailing data in workspace manifest");
    }
};

struct Repo {
    Objects objects;
    const std::filesystem::path checkpointDir;
    const std::string baselineId;
    Base root{{}, {"", "", 0, directoryMode, 1, 0}, {}};
    std::vector<const Base*> baselineIds;
    uint64_t nextId = 2;
    static constexpr uint64_t firstDynamicId = uint64_t(1) << 32;
    static constexpr uint64_t identityLimit = uint64_t(1) << identityBits;
    std::mutex identityLock;
    uint64_t nextDynamicId = 0, reservedThrough = 0;

    Repo(std::filesystem::path objectDir, std::filesystem::path checkpointDir, std::string baselineId)
        : objects(std::move(objectDir)), checkpointDir(std::move(checkpointDir)), baselineId(std::move(baselineId)) {}

    void insert(const Entry& entry) {
        entryType(entry, false);
        auto parts = parse(entry.path);
        if (parts.empty()) fail(Code::corrupt, "baseline cannot redefine the root");
        Base* dir = &root;
        for (size_t i = 0; i < parts.size(); ++i) {
            if (dir->entry.mode != directoryMode) fail(Code::corrupt, "baseline file is used as a directory: " + entry.path);
            const auto& name = parts[i];
            const auto child = dir->children.find(name.key);
            const bool last = i + 1 == parts.size();
            if (child == dir->children.end()) {
                Entry value = last ? entry : Entry{"", "", 0, directoryMode};
                value.revision = 0;
                dir = dir->children.emplace(name.key, std::make_unique<Base>(Base{name, std::move(value), {}})).first->second.get();
            } else {
                dir = child->second.get();
                if (name.raw != dir->name.raw) fail(Code::invalidPath, "case-colliding baseline path: " + entry.path);
                if (last) {
                    if (!dir->entry.path.empty() || entry.mode != directoryMode)
                        fail(Code::corrupt, "duplicate or conflicting baseline path: " + entry.path);
                    dir->entry.path = entry.path;
                }
            }
        }
    }

    void assignIdentities(Base& dir) {
        for (auto& [_, child] : dir.children) {
            auto& entry = child->entry;
            if (entry.path.empty()) entry.path = dir.entry.path.empty() ? child->name.raw : dir.entry.path + '/' + child->name.raw;
            entry.fileId = nextId++;
            baselineIds.push_back(child.get());
            if (entry.mode == directoryMode) assignIdentities(*child);
        }
    }

    // Reserve disjoint ranges durably before use. A restart must not reuse IDs
    // that another branch may already have imported, even after a discarded tail.
    uint64_t allocateIdentity() {
        std::lock_guard guard(identityLock);
        if (nextDynamicId == reservedThrough) {
            const auto path = checkpointDir / "identities.next";
            const auto lease = lockJournal(path);
            const auto start = readIdentityReservation(path);
            if (start == identityLimit) fail(Code::resource, "workspace file identity space is exhausted");
            if (start < nextDynamicId) fail(Code::corrupt, "workspace file identity reservation moved backward");
            const auto until = std::min(identityLimit, start + 4096);
            std::string data = "OMPI01";
            number(data, until);
            data += hashOf(data);
            persist(path, data, true);
            nextDynamicId = start;
            reservedThrough = until;
        }
        return nextDynamicId++;
    }

    static uint64_t readIdentityReservation(const std::filesystem::path& path) {
        if (GetFileAttributesW(path.c_str()) == INVALID_FILE_ATTRIBUTES && GetLastError() == ERROR_FILE_NOT_FOUND)
            return firstDynamicId;
        const auto data = readManifest(path);
        Decode input{data};
        input.expect("OMPI01");
        const auto next = input.number();
        const auto payload = std::string_view(data).substr(0, data.size() - input.data.size());
        if (next < firstDynamicId || next > identityLimit || hashOf(payload) != input.take(64))
            fail(Code::corrupt, "invalid workspace file identity reservation");
        input.done();
        return next;
    }

    void requireIssuedIdentity(uint64_t id) {
        if (id < firstDynamicId) return;
        std::lock_guard guard(identityLock);
        if (id >= nextDynamicId) fail(Code::corrupt, "workspace delta references an unallocated file identity");
    }

    void persist(const std::filesystem::path& path, std::string_view data, bool replace) const {
        if (data.size() > maxManifest) fail(Code::resource, "workspace manifest exceeds size limit");
        DurableFile output(checkpointDir);
        output.write(data.data(), data.size());
        if (!output.publish(path, replace) && readManifest(path) != data)
            fail(Code::corrupt, "existing immutable workspace checkpoint does not match its identity");
    }

    Tail loadTail(const std::filesystem::path& path) const {
        const auto flags = GetFileAttributesW(path.c_str());
        if (flags == INVALID_FILE_ATTRIBUTES && GetLastError() == ERROR_FILE_NOT_FOUND) return {};
        const auto bytes = readManifest(path);
        if (bytes.size() < 64) fail(Code::corrupt, "incomplete workspace tail journal");
        const auto payload = std::string_view(bytes).substr(0, bytes.size() - 64);
        if (hashOf(payload) != std::string_view(bytes).substr(payload.size())) fail(Code::corrupt, "damaged workspace tail journal");
        Decode input{payload};
        input.expect("OMPT01");
        Tail tail;
        tail.generation = input.number();
        tail.seq = input.number();
        tail.id = input.text();
        tail.dirty = input.flag();
        input.done();
        if (!tail.generation || (!tail.id.empty() && !isHash(tail.id)) || (tail.id.empty() && tail.seq))
            fail(Code::corrupt, "invalid workspace tail journal");
        return tail;
    }

    static void encodeTail(std::string& data, const Tail& tail) {
        number(data, tail.generation);
        number(data, tail.seq);
        text(data, tail.id);
        data.push_back(static_cast<char>(tail.dirty));
    }

    void writeTail(const std::filesystem::path& path, const Tail& tail) const {
        std::string data = "OMPT01";
        encodeTail(data, tail);
        data += hashOf(data);
        persist(path, data, true);
    }

    void recordReceipt(const std::string& id) const {
        persist(checkpointDir / (id + ".receipt"), id, false);
    }

    void requireReceipt(const std::string& id) const {
        const auto path = checkpointDir / (id + ".receipt");
        if (GetFileAttributesW(path.c_str()) == INVALID_FILE_ATTRIBUTES && GetLastError() == ERROR_FILE_NOT_FOUND)
            fail(Code::unconfirmed, "workspace checkpoint was not published for confirmation: " + id);
        if (readManifest(path) != id) fail(Code::corrupt, "invalid workspace checkpoint publication receipt: " + id);
    }

    void archiveTail(const Tail& tail, std::string_view group, uint64_t generation, std::string_view confirmed) const {
        std::string data = "OMPD01";
        text(data, baselineId);
        text(data, group);
        encodeTail(data, tail);
        number(data, generation);
        text(data, confirmed);
        persist(checkpointDir / (hashOf(data) + ".discarded-tail"), data, false);
    }
};

struct Branch {
    const std::shared_ptr<Repo> repo;
    const std::string group;
    const uint64_t generation;
    const std::string restoreId;
    const bool readonly;
    const std::filesystem::path tailPath;
    DiskFile lease{INVALID_HANDLE_VALUE};
    std::atomic_size_t privateBlocks{0};
    const std::shared_ptr<Node> root;
    bool retired = false, sealed = false;
    mutable std::shared_mutex tree;
    std::mutex order;
    std::atomic_uint64_t seq{0};
    std::atomic_uint64_t nextWriter{1};
    std::atomic_size_t writers{0}, pendingDeletes{0};
    std::map<std::string, uint64_t, std::less<>> namespaceRevisions;
    Tail tail;
    std::string publishedReceipt;
    uint64_t nextId;

    Branch(std::shared_ptr<Repo> store, std::string_view group, uint64_t generation, std::string_view restore)
        : repo(std::move(store)), group(group), generation(generation), restoreId(restore), readonly(!generation),
          tailPath(readonly ? std::filesystem::path{} :
              repo->checkpointDir / (hashOf(repo->baselineId + '\0' + this->group) + ".tail")),
          root(std::make_shared<Node>(&repo->root, Name{}, repo->root.entry.fileId, directoryMode, privateBlocks)),
          nextId(repo->nextId) {}

    void active() const {
        if (retired) fail(Code::staleGeneration, "workspace view generation has retired");
    }
    void mutableView() const {
        active();
        if (readonly || sealed) fail(Code::readOnly, "this workspace tree version is read-only");
    }
    void markPending() {
        std::lock_guard guard(order);
        if (tail.dirty) return;
        auto pending = tail;
        pending.dirty = true;
        repo->writeTail(tailPath, pending);
        tail.dirty = true;
    }
    static void changedAt(Node& node, uint64_t seq) {
        auto current = &node;
        current->subtreeRevision = seq;
        while (auto parent = current->parent.lock()) {
            parent->changed.try_emplace(current->name.key, 0);
            parent->subtreeRevision = seq;
            current = parent.get();
        }
    }
    uint64_t update(Node& node, uint64_t writer, uint64_t first, uint64_t last, bool structural) {
        std::lock_guard guard(order);
        const auto rev = ++seq;
        node.revision = rev;
        if (node.mode != directoryMode) {
            node.history.push_back({rev, writer, first, last, structural});
            constexpr size_t historyLimit = 256;
            if (node.history.size() > historyLimit) {
                node.truncatedHistory = node.history.front().revision;
                node.history.pop_front();
            }
        }
        changedAt(node, rev);
        return rev;
    }
    void updateDeleteFence(Node& node, bool add) {
        auto current = &node;
        for (;;) {
            if (add) ++current->pendingInTree;
            else --current->pendingInTree;
            auto parent = current->parent.lock();
            if (!parent) break;
            current = parent.get();
        }
        if (add) ++pendingDeletes;
        else --pendingDeletes;
    }
    void discardBlocks(Node& node) {
        privateBlocks -= node.blocks.size();
        node.blocks.clear();
    }
    std::shared_ptr<Node> child(const std::shared_ptr<Node>& dir, const Name& name) {
        if (dir->mode != directoryMode) fail(Code::notDirectory, "workspace parent is not a directory");
        if (const auto it = dir->children.find(name.key); it != dir->children.end()) return it->second;
        if (dir->base) {
            const auto it = dir->base->children.find(name.key);
            if (it != dir->base->children.end()) {
                const auto* base = it->second.get();
                auto node = std::make_shared<Node>(base, base->name, base->entry.fileId, base->entry.mode, privateBlocks);
                node->parent = dir;
                dir->children.emplace(base->name.key, node);
                return node;
            }
        }
        return {};
    }
    std::shared_ptr<Node> lookup(const Path& parts, size_t length) {
        auto node = root;
        for (size_t i = 0; i < length; ++i) {
            node = child(node, parts[i]);
            if (!node) fail(Code::notFound, "workspace path not found: " + parts[i].raw);
        }
        return node;
    }
    std::shared_ptr<Node> renameDestination(const Path& parts, uint64_t observed) {
        auto dir = root;
        for (size_t i = 0; i < parts.size(); ++i) {
            if (dir->mode != directoryMode) fail(Code::notDirectory, "workspace parent is not a directory");
            const auto& name = parts[i];
            const auto slot = dir->changed.find(name.key);
            if (slot != dir->changed.end() && slot->second > observed)
                fail(Code::stale, "workspace rename destination name or ancestor changed since the source was opened");
            if (i + 1 == parts.size()) break;
            dir = child(dir, name);
            if (!dir) fail(Code::notFound, "workspace path not found: " + name.raw);
        }
        return dir;
    }
    void readBase(const Node& node, uint64_t offset, unsigned char* output, size_t length) const {
        const auto count = static_cast<size_t>(offset < node.visible ? std::min<uint64_t>(length, node.visible - offset) : 0);
        repo->objects.read(node.object, node.objectSize, offset, output, count);
        std::memset(output + count, 0, length - count);
    }
    void readFile(const Node& node, uint64_t offset, unsigned char* output, size_t length) const {
        while (length) {
            const auto block = node.blocks.lower_bound(offset / blockSize);
            size_t count;
            if (block != node.blocks.end() && block->first == offset / blockSize) {
                const auto skip = static_cast<size_t>(offset % blockSize);
                count = std::min(length, blockSize - skip);
                std::memcpy(output, block->second.data() + skip, count);
            } else {
                count = block == node.blocks.end() ? length :
                    static_cast<size_t>(std::min<uint64_t>(length, block->first * blockSize - offset));
                readBase(node, offset, output, count);
            }
            output += count;
            offset += count;
            length -= count;
        }
    }
};

struct Views {
    std::mutex lock;
    std::map<std::string, std::shared_ptr<View>, std::less<>> groups;
};

struct OpenFile {
    std::shared_ptr<Branch> branch;
    std::shared_ptr<Node> node;
    uint64_t observed, token, namespaceObserved;
    bool anchored = false;
    std::string preimage;
    std::atomic_bool writer;
    OpenFile(std::shared_ptr<Branch> branch, std::shared_ptr<Node> node, bool writable)
        : branch(std::move(branch)), node(std::move(node)), observed(this->node->revision),
          token(this->branch->nextWriter++), namespaceObserved(this->branch->seq.load()), writer(writable) {
        if (writable) ++this->branch->writers;
    }
    ~OpenFile() { release(); }
    void release() noexcept { if (writer.exchange(false)) --branch->writers; }
};

struct Ref {
    const Base* base = nullptr;
    Node* live = nullptr;
    explicit operator bool() const { return base || live; }
    const Name& name() const { return live ? live->name : base->name; }
    uint32_t mode() const { return live ? live->mode : base->entry.mode; }
    uint64_t size() const { return live ? live->size : base->entry.size; }
    uint64_t id() const { return live ? live->id : base->entry.fileId; }
    uint64_t revision() const { return live ? live->revision : base->entry.revision; }
    Info info() const { return {name().raw, id(), revision(), size(), mode()}; }
};
static Ref ref(Node* node) { return {node ? node->base : nullptr, node}; }

static Ref resolve(Node& root, const Path& path, bool exact = false) {
    auto dir = ref(&root);
    for (const auto& name : path) {
        if (dir.mode() != directoryMode) {
            if (exact) return {};
            fail(Code::notDirectory, "workspace parent is not a directory");
        }
        Ref child;
        bool overlay = false;
        if (dir.live) {
            if (const auto slot = dir.live->children.find(name.key); slot != dir.live->children.end()) {
                overlay = true;
                child = ref(slot->second.get());
            }
        }
        if (!overlay && dir.base) {
            if (const auto base = dir.base->children.find(name.key); base != dir.base->children.end())
                child.base = base->second.get();
        }
        if (!child || (exact && child.name().raw != name.raw)) {
            if (exact) return {};
            fail(Code::notFound, "workspace path not found: " + name.raw);
        }
        dir = child;
    }
    return dir;
}

// The callback can terminate enumeration without looking beyond its requested page.
template<class Visit>
static void children(Ref dir, std::wstring_view marker, Visit visit) {
    static const decltype(Base::children) noBase;
    static const decltype(Node::children) noOverlay;
    const auto& base = dir.base ? dir.base->children : noBase;
    const auto& slots = dir.live ? dir.live->children : noOverlay;
    auto a = marker.empty() ? base.begin() : base.upper_bound(marker);
    auto b = marker.empty() ? slots.begin() : slots.upper_bound(marker);
    while (a != base.end() || b != slots.end()) {
        if (b == slots.end() || (a != base.end() && Names{}(a->first, b->first))) {
            if (!visit(Ref{(a++)->second.get()})) return;
        } else {
            if (a != base.end() && !Names{}(b->first, a->first)) ++a;
            const auto child = ref((b++)->second.get());
            if (child && !visit(child)) return;
        }
    }
}

static std::string livePath(const Branch& branch, const std::shared_ptr<Node>& node) {
    if (node == branch.root) return {};
    size_t length = 0;
    for (auto current = node; current != branch.root; current = current->parent.lock()) {
        if (!current) fail(Code::stale, "workspace entry has no live path");
        length += current->name.raw.size() + 1;
    }
    std::string path(length - 1, '\0');
    auto end = path.size();
    for (auto current = node; current != branch.root; current = current->parent.lock()) {
        const auto& name = current->name.raw;
        end -= name.size();
        std::memcpy(path.data() + end, name.data(), name.size());
        if (end) path[--end] = '/';
    }
    return path;
}

static void recordMove(Branch& branch, Ref node, std::string& previous, std::string& current, uint64_t revision) {
    branch.namespaceRevisions[previous] = revision;
    branch.namespaceRevisions[current] = revision;
    if (node.mode() != directoryMode) return;
    const auto previousSize = previous.size(), currentSize = current.size();
    children(node, {}, [&](Ref child) {
        previous += '/';
        previous += child.name().raw;
        current += '/';
        current += child.name().raw;
        recordMove(branch, child, previous, current, revision);
        previous.resize(previousSize);
        current.resize(currentSize);
        return true;
    });
}

static bool emptyDirectory(Node& dir) {
    bool empty = true;
    children(ref(&dir), {}, [&](Ref) { empty = false; return false; });
    return empty;
}

static std::shared_ptr<Node> require(Branch& branch, const OpenFile* open) {
    if (!open || open->branch.get() != &branch) fail(Code::accessDenied, "handle belongs to another workspace view");
    return open->node;
}

static void named(const std::shared_ptr<Node>& node, const std::shared_ptr<Node>& dir, const Name& name, Branch& branch) {
    if (branch.child(dir, name) != node) fail(Code::stale, "workspace path no longer refers to the opened file");
}

static void currentWriter(const OpenFile& open) {
    if (!open.writer.load()) fail(Code::accessDenied, "workspace handle is not writable");
    if (open.node->mode == directoryMode) fail(Code::isDirectory, "workspace handle refers to a directory");
    if (!open.node->linked) fail(Code::stale, "workspace file was removed or replaced");
    if (open.node->deleteDisposition || (open.node->deleteOnCloseOwner && open.node->deleteOnCloseOwner != open.token))
        fail(Code::deletePending, "workspace entry is pending deletion");
}

static bool isText(std::string_view bytes) {
    if (std::any_of(bytes.begin(), bytes.end(), [](unsigned char c) {
        return c < 32 && c != '\t' && c != '\r' && c != '\n';
    })) return false;
    return bytes.empty() ||
        MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, bytes.data(), static_cast<int>(bytes.size()), nullptr, 0) != 0;
}

static size_t scalarWidth(unsigned char leading) {
    return leading < 0x80 ? 1 : leading < 0xe0 ? 2 : leading < 0xf0 ? 3 : 4;
}

static bool scalarBoundary(std::string_view text, size_t offset) {
    return offset <= text.size() && (offset == text.size() || (static_cast<unsigned char>(text[offset]) & 0xc0) != 0x80);
}

static bool commutableText(Branch& branch, const OpenFile& open, size_t first, size_t last, std::string_view proposal) {
    const auto& node = *open.node;
    if (node.size > ioChunk || !isText(proposal)) return false;
    std::array<unsigned char, ioChunk> bytes;
    const auto size = static_cast<size_t>(node.size);
    branch.readFile(node, 0, bytes.data(), size);
    const std::string_view head(reinterpret_cast<const char*>(bytes.data()), size);
    if (!isText(head) || !scalarBoundary(head, first) || !scalarBoundary(head, last)) return false;
    if (open.preimage.size() == size)
        return scalarBoundary(open.preimage, first) && scalarBoundary(open.preimage, last);
    // Without a fully observed preimage we cannot infer where its Unicode scalars began.
    return std::all_of(bytes.data(), bytes.data() + size, [](unsigned char c) { return c < 0x80; });
}

// A fixed-length whole-file proposal can use the actual bytes this handle read.
// Only an unchanged coordinate space can prove a stale edit refers to the same bytes.
static bool reconcileWhole(Branch& branch, OpenFile& open, std::string_view proposal, std::string& merged) {
    const auto& node = *open.node;
    if (open.preimage.size() != proposal.size() || node.size != proposal.size() || open.observed < node.truncatedHistory)
        return false;
    for (const auto& edit : node.history)
        if (edit.revision > open.observed && edit.structural) return false;
    if (!isText(open.preimage) || !isText(proposal)) return false;
    merged.resize(proposal.size());
    branch.readFile(node, 0, reinterpret_cast<unsigned char*>(merged.data()), merged.size());
    if (!isText(merged)) return false;
    for (size_t i = 0; i < merged.size();) {
        const auto width = scalarWidth(static_cast<unsigned char>(open.preimage[i]));
        if (scalarWidth(static_cast<unsigned char>(merged[i])) != width ||
            scalarWidth(static_cast<unsigned char>(proposal[i])) != width) return false;
        const std::string_view base(open.preimage.data() + i, width), head(merged.data() + i, width);
        const auto intended = proposal.substr(i, width);
        if (intended != base) {
            if (head != base && head != intended)
                fail(Code::stale, "stale whole-file write changes a Unicode scalar another writer changed");
            std::memcpy(merged.data() + i, intended.data(), width);
        }
        i += width;
    }
    return true;
}

static void reconcileWrite(Branch& branch, OpenFile& open, uint64_t first, uint64_t last, bool structural,
                           std::string_view proposal = {}) {
    const auto& node = *open.node;
    if (open.observed == node.revision) return;
    if (open.observed < node.truncatedHistory) fail(Code::stale, "file write history expired; reread the workspace file");
    bool concurrent = false;
    for (const auto& edit : node.history) {
        if (edit.revision <= open.observed || edit.writer == open.token) continue;
        if (structural || edit.structural || (first < edit.last && edit.first < last))
            fail(Code::stale, "stale workspace write intersects a newer edit or a changed file extent");
        concurrent = true;
    }
    if (concurrent && !commutableText(branch, open, static_cast<size_t>(first), static_cast<size_t>(last), proposal))
        fail(Code::stale, "stale write needs a provably compatible text version and complete character boundaries");
    if (!concurrent) open.observed = node.revision;
}

static void canChangeName(const OpenFile& open, const Node& node) {
    if (open.observed != node.revision || (node.mode == directoryMode && node.subtreeRevision > open.namespaceObserved))
        fail(Code::stale, "workspace entry changed since this handle was opened");
}

static std::string persistFile(Branch& branch, Node& node) {
    if (node.blocks.empty() && node.visible == node.size && node.size == node.objectSize && !node.object.empty())
        return node.object;
    auto object = branch.repo->objects.persist(node.size, [&](uint64_t offset, unsigned char* dst, size_t length) {
        branch.readFile(node, offset, dst, length);
    });
    node.object = object;
    node.objectSize = node.visible = node.size;
    branch.discardBlocks(node);
    return object;
}

static void diff(Branch& branch, const Base* before, Ref after, std::string& path, std::vector<Record>& out,
                 uint64_t removal = 0, bool rebuild = false) {
    if (!before && !after) return;
    if (before && after && before->name.raw != after.name().raw) {
        diff(branch, before, {}, path, out, removal ? removal : after.revision());
        diff(branch, nullptr, after, path, out);
        return;
    }
    const auto saved = path.size();
    const auto& name = after ? after.name() : before->name;
    if (!name.raw.empty()) {
        if (saved) path.push_back('/');
        path += name.raw;
    }
    const auto baseId = before ? before->entry.fileId : 0;
    if (!after) {
        // A case-only rename shares a Windows slot with the live spelling,
        // whose later edits must not advance this exact name's removal.
        if (const auto gone = branch.namespaceRevisions.find(path); gone != branch.namespaceRevisions.end())
            removal = gone->second;
        out.push_back({Entry{path, {}, 0, 0, baseId, removal, baseId}, true});
        for (const auto& item : before->children) diff(branch, item.second.get(), {}, path, out, removal);
    } else {
        const bool dir = after.mode() == directoryMode;
        const bool sameShape = before && after.id() == baseId && after.mode() == before->entry.mode;
        if (!dir) {
            const auto object = after.live ? persistFile(branch, *after.live) : after.base->entry.object;
            const bool net = rebuild || !sameShape || object != before->entry.object || after.size() != before->entry.size;
            if (net || after.revision())
                out.push_back({Entry{path, object, after.size(), after.mode(), after.id(), after.revision(), baseId}, net});
            if (before) for (const auto& item : before->children)
                diff(branch, item.second.get(), {}, path, out, after.revision());
        } else {
            const bool rematerialize = rebuild || !sameShape;
            if (rematerialize || after.revision())
                out.push_back({Entry{path, {}, 0, directoryMode, after.id(), after.revision(), baseId}, rematerialize});
            if (after.base == before && before && !rematerialize) {
                if (after.live) for (const auto& [key, removedAt] : after.live->changed) {
                    const auto found = before->children.find(key);
                    diff(branch, found == before->children.end() ? nullptr : found->second.get(),
                         ref(after.live->children.at(key).get()), path, out, removedAt);
                }
            } else {
                static const decltype(Base::children) empty;
                const auto& old = before ? before->children : empty;
                auto next = old.begin();
                children(after, {}, [&](Ref child) {
                    while (next != old.end() && Names{}(next->first, child.name().key))
                        diff(branch, (next++)->second.get(), {}, path, out, after.revision());
                    const auto* matching = next != old.end() && !Names{}(child.name().key, next->first) ? (next++)->second.get() : nullptr;
                    diff(branch, matching, child, path, out, 0, rematerialize);
                    return true;
                });
                while (next != old.end()) diff(branch, (next++)->second.get(), {}, path, out, after.revision());
            }
        }
    }
    path.resize(saved);
}

static std::string encode(const Branch& branch, uint64_t seq, const std::vector<Record>& records) {
    std::string data = "OMPC02";
    text(data, branch.repo->baselineId);
    text(data, branch.group);
    number(data, branch.generation);
    number(data, seq);
    number(data, branch.nextId);
    number(data, records.size());
    for (const auto& record : records) {
        const auto& entry = record.entry;
        text(data, entry.path);
        text(data, entry.object);
        number(data, entry.size);
        number(data, entry.mode);
        number(data, entry.fileId);
        number(data, entry.revision);
        data.push_back(static_cast<char>(record.net));
        if (data.size() > maxManifest) fail(Code::resource, "workspace checkpoint exceeds manifest limit");
    }
    number(data, branch.namespaceRevisions.size());
    for (const auto& [path, revision] : branch.namespaceRevisions) {
        text(data, path);
        number(data, revision);
        if (data.size() > maxManifest) fail(Code::resource, "workspace checkpoint exceeds manifest limit");
    }
    return data;
}

static Checkpoint fixed(Branch& branch, bool includeChanges, bool publishTail) {
    std::vector<Record> records;
    std::string path;
    diff(branch, &branch.repo->root, ref(branch.root.get()), path, records);
    const auto seq = branch.seq.load();
    auto id = branch.tail.id;
    if (id.empty() || branch.tail.seq != seq) {
        const auto data = encode(branch, seq, records);
        id = hashOf(data);
        branch.repo->persist(branch.repo->checkpointDir / (id + ".checkpoint"), data, false);
    }
    const bool deletePending = branch.pendingDeletes.load() != 0;
    if (publishTail && (id != branch.tail.id || branch.tail.dirty != deletePending)) {
        Tail next{branch.generation, seq, id, deletePending};
        branch.repo->writeTail(branch.tailPath, next);
        branch.tail = std::move(next);
    }
    if (includeChanges && publishTail && branch.publishedReceipt != id) {
        branch.repo->recordReceipt(id);
        branch.publishedReceipt = id;
    }
    Checkpoint result{std::move(id), seq, {}, {}};
    if (includeChanges) {
        std::map<std::string_view, uint64_t> revisions;
        for (const auto& [name, revision] : branch.namespaceRevisions) revisions.emplace(name, revision);
        for (const auto& record : records) if (!record.entry.path.empty() && record.entry.revision) {
            auto& seen = revisions[record.entry.path];
            seen = std::max(seen, record.entry.revision);
        }
        result.revisions.reserve(revisions.size());
        for (const auto& [name, revision] : revisions) result.revisions.push_back({std::string(name), revision});
        for (auto& record : records) if (record.net) {
            auto& entry = record.entry;
            if (const auto found = revisions.find(entry.path); found != revisions.end()) entry.revision = found->second;
            result.changes.push_back(std::move(entry));
        }
    }
    return result;
}

struct RestoreEntry {
    const Entry* entry;
    Path parts;
};

static void applyEntries(Branch& branch, const std::vector<Entry>& entries, bool switching = false) {
    std::vector<RestoreEntry> steps;
    steps.reserve(entries.size());
    std::set<std::string_view> exact;
    for (const auto& entry : entries) {
        entryType(entry, true);
        auto path = parse(entry.path);
        if (path.empty() || !exact.insert(entry.path).second)
            fail(Code::corrupt, "invalid or duplicate workspace delta path: " + entry.path);
        if (entry.mode && (entry.fileId == 1 || entry.fileId >= Repo::identityLimit))
            fail(Code::corrupt, "invalid workspace delta file identity: " + entry.path);
        if (entry.mode && entry.fileId) {
            branch.nextId = std::max(branch.nextId, entry.fileId + 1);
            if (switching) branch.repo->requireIssuedIdentity(entry.fileId);
        }
        steps.push_back({&entry, std::move(path)});
    }
    std::sort(steps.begin(), steps.end(), [](const RestoreEntry& a, const RestoreEntry& b) {
        if (!a.entry->mode != !b.entry->mode) return !a.entry->mode;
        if (a.parts.size() == b.parts.size()) return a.entry->path < b.entry->path;
        return a.entry->mode ? a.parts.size() < b.parts.size() : a.parts.size() > b.parts.size();
    });
    std::map<std::string_view, uint64_t> verified;
    std::map<uint64_t, std::string_view> claims;
    for (const auto& step : steps) {
        const auto& entry = *step.entry;
        const auto dir = branch.lookup(step.parts, step.parts.size() - 1);
        const auto& name = step.parts.back();
        const auto prev = branch.child(dir, name);
        auto& slot = dir->changed[name.key];
        if (!switching) slot = std::max(slot, entry.revision);
        Branch::changedAt(*dir, branch.seq.load());
        if (!entry.mode) {
            if (!prev || prev->name.raw != name.raw) fail(Code::corrupt, "delta deletes an absent workspace path: " + entry.path);
            dir->children[name.key].reset();
            continue;
        }
        if (!entry.object.empty()) {
            const auto [previous, inserted] = verified.try_emplace(entry.object, entry.size);
            if (inserted) branch.repo->objects.verify(entry.object, entry.size);
            else if (previous->second != entry.size) fail(Code::corrupt, "inconsistent workspace object lengths");
        }
        if (prev && prev->name.raw != name.raw) fail(Code::invalidPath, "case-colliding workspace delta: " + entry.path);
        auto id = entry.fileId;
        if (!id && prev && ((prev->mode == directoryMode) == (entry.mode == directoryMode))) id = prev->id;
        if (!id) id = switching ? branch.repo->allocateIdentity() : branch.nextId;
        if (id >= Repo::identityLimit) fail(Code::resource, "workspace file identity space is exhausted");
        branch.nextId = std::max(branch.nextId, id + 1);
        if (switching && !claims.emplace(id, entry.path).second)
            fail(Code::corrupt, "workspace delta repeats file identity: " + entry.path);
        const auto same = prev && prev->mode == entry.mode && prev->id == id;
        auto node = same ? prev : std::make_shared<Node>(nullptr, name, id, entry.mode, branch.privateBlocks);
        node->parent = dir;
        node->size = node->visible = node->objectSize = entry.size;
        node->object = entry.object;
        node->revision = switching ? 0 : entry.revision;
        dir->children[name.key] = std::move(node);
    }
    if (switching) for (const auto& [id, path] : claims) {
        if (id < 2 || id >= branch.repo->nextId) continue;
        const auto& base = branch.repo->baselineIds[id - 2]->entry;
        const auto moved = resolve(*branch.root, parse(path), true);
        if ((moved.mode() == directoryMode) != (base.mode == directoryMode))
            fail(Code::corrupt, "workspace delta changes the type of a baseline identity: " + std::string(path));
        if (path == base.path) continue;
        const auto original = resolve(*branch.root, parse(base.path), true);
        if (original && original.id() == id)
            fail(Code::corrupt, "workspace delta aliases a baseline file identity: " + std::string(path));
    }
}

static void inheritRevisions(Branch& target, Branch& previous, const std::vector<Entry>& changes) {
    std::vector<Record> old;
    std::string path;
    diff(previous, &previous.repo->root, ref(previous.root.get()), path, old);
    target.namespaceRevisions = previous.namespaceRevisions;
    target.root->revision = previous.root->revision;
    const auto seq = target.seq.load();
    std::set<std::string_view> paths;
    for (const auto& item : old) if (!item.entry.path.empty()) paths.insert(item.entry.path);
    for (const auto& entry : changes) paths.insert(entry.path);
    for (const auto name : paths) {
        auto parts = parse(name);
        const auto before = resolve(*previous.root, parts, true);
        const auto after = resolve(*target.root, parts, true);
        if (!before && !after) continue;
        const auto same = before && after && before.id() == after.id() && before.mode() == after.mode() &&
            before.size() == after.size() && (before.live ? before.live->object : before.base->entry.object) ==
                                           (after.live ? after.live->object : after.base->entry.object);
        if (!same) target.namespaceRevisions[std::string(name)] = seq;
        if (after) {
            const auto revision = same ? before.revision() : seq;
            if (revision) {
                const auto node = target.lookup(parts, parts.size());
                node->revision = revision;
                Branch::changedAt(*node, seq);
            }
        }
        if (!before || !after || before.id() != after.id() ||
            ((before.mode() == directoryMode) != (after.mode() == directoryMode))) {
            parts.pop_back();
            const auto parent = resolve(*target.root, parts, true);
            if (parent && parent.mode() == directoryMode && parent.revision() != seq) {
                const auto dir = target.lookup(parts, parts.size());
                dir->revision = seq;
                Branch::changedAt(*dir, seq);
            }
        }
    }
}

static uint64_t restore(Branch& branch, const Tail& tail, std::string_view id, bool exact) {
    const std::string receipt(id);
    const auto data = readManifest(branch.repo->checkpointDir / (receipt + ".checkpoint"));
    if (hashOf(data) != id) fail(Code::corrupt, "workspace checkpoint checksum mismatch: " + receipt);
    Decode input{data};
    input.expect("OMPC02");
    if (input.text() != branch.repo->baselineId || input.text() != branch.group)
        fail(Code::corrupt, "workspace checkpoint has a different input tree or group");
    const auto generation = input.number();
    const auto seq = input.number();
    if (!generation || generation > tail.generation || (exact && seq != tail.seq))
        fail(Code::corrupt, "workspace checkpoint does not match its durable sequence and generation");
    if (seq > tail.seq) fail(Code::unconfirmed, "workspace checkpoint was captured but not published to the native journal: " + receipt);
    if (id != tail.id) branch.repo->requireReceipt(receipt);
    const auto nextId = input.number();
    if (nextId < branch.nextId) fail(Code::corrupt, "checkpoint file identity watermark precedes baseline");
    const auto count = input.number();
    if (count > input.data.size() / 49) fail(Code::corrupt, "workspace checkpoint entry count is invalid");
    std::vector<Entry> entries;
    entries.reserve(static_cast<size_t>(count));
    for (uint64_t i = 0; i < count; ++i) {
        Entry entry{input.text(), input.text(), input.number()};
        const auto mode = input.number();
        if (mode > UINT32_MAX) fail(Code::corrupt, "workspace checkpoint mode is invalid");
        entry.mode = static_cast<uint32_t>(mode);
        entry.fileId = input.number();
        entry.revision = input.number();
        const auto net = input.flag();
        if (!entry.fileId || entry.fileId >= nextId || entry.revision > seq)
            fail(Code::corrupt, "workspace checkpoint file version is invalid");
        if (entry.path.empty()) {
            if (i || net || entry.mode != directoryMode || entry.fileId != branch.root->id || !entry.revision)
                fail(Code::corrupt, "invalid root metadata in workspace checkpoint");
            entryType(entry, false);
            branch.root->revision = entry.revision;
        } else {
            entries.push_back(std::move(entry));
        }
    }
    const auto namespaceCount = input.number();
    if (namespaceCount > input.data.size() / 17) fail(Code::corrupt, "invalid workspace namespace revision count");
    for (uint64_t i = 0; i < namespaceCount; ++i) {
        auto path = input.text();
        const auto revision = input.number();
        if (parse(path).empty() || !revision || revision > seq ||
            !branch.namespaceRevisions.emplace(std::move(path), revision).second)
            fail(Code::corrupt, "invalid workspace namespace revision");
    }
    input.done();
    branch.seq = seq;
    branch.nextId = nextId;
    applyEntries(branch, entries);
    return seq;
}

} // namespace workspace::detail

namespace workspace {
using namespace detail;

Handle::Handle() = default;
Handle::~Handle() = default;
Handle::Handle(Handle&&) noexcept = default;
Handle& Handle::operator=(Handle&&) noexcept = default;
void Handle::releaseWriter() noexcept { if (file_) file_->release(); }

View::View(std::shared_ptr<Branch> branch) : branch_(std::move(branch)) {}

Info View::stat(std::string_view path) const {
    const auto parts = parse(path);
    std::shared_lock guard(branch_->tree);
    branch_->active();
    const auto found = resolve(*branch_->root, parts);
    if (found.live) {
        std::lock_guard file(found.live->lock);
        return found.info();
    }
    return found.info();
}

Info View::stat(const Handle& handle) const {
    std::shared_lock guard(branch_->tree);
    branch_->active();
    const auto node = require(*branch_, handle.file_.get());
    std::lock_guard file(node->lock);
    return ref(node.get()).info();
}

Info View::parent(const Handle& handle) const {
    std::shared_lock guard(branch_->tree);
    branch_->active();
    const auto node = require(*branch_, handle.file_.get());
    const auto parent = node == branch_->root ? node : node->parent.lock();
    if (!parent) fail(Code::stale, "workspace entry has no live parent");
    std::lock_guard file(parent->lock);
    return ref(parent.get()).info();
}

std::string View::canonicalPath(const Handle& handle) const {
    std::shared_lock guard(branch_->tree);
    branch_->active();
    return livePath(*branch_, require(*branch_, handle.file_.get()));
}

std::vector<Info> View::list(const Handle& handle, std::string_view marker, size_t limit) const {
    const auto key = marker.empty() ? std::wstring{} : component(marker).key;
    std::shared_lock guard(branch_->tree);
    branch_->active();
    const auto dir = require(*branch_, handle.file_.get());
    if (dir->mode != directoryMode) fail(Code::notDirectory, "workspace handle is not a directory");
    std::vector<Info> result;
    if (limit) children(ref(dir.get()), key, [&](Ref child) {
        if (child.live) {
            std::lock_guard file(child.live->lock);
            result.push_back(child.info());
        } else {
            result.push_back(child.info());
        }
        return result.size() < limit;
    });
    return result;
}

Handle View::open(std::string_view path, bool writable) const {
    const auto parts = parse(path);
    std::unique_lock guard(branch_->tree);
    if (writable) branch_->mutableView(); else branch_->active();
    auto node = branch_->lookup(parts, parts.size());
    if (node->deleting()) fail(Code::deletePending, "workspace entry is pending deletion");
    Handle handle;
    handle.file_ = std::make_unique<OpenFile>(branch_, std::move(node), writable);
    return handle;
}

Handle View::create(std::string_view path, uint32_t mode, uint64_t allocationSize) {
    const auto parts = parse(path);
    if (parts.empty()) fail(Code::exists, "workspace root already exists");
    if ((mode != directoryMode && mode != fileMode && mode != executableMode) || allocationSize > maxFileSize)
        fail(Code::invalidPath, "unsupported workspace create parameters");
    std::unique_lock guard(branch_->tree);
    branch_->mutableView();
    const auto parent = branch_->lookup(parts, parts.size() - 1);
    if (parent->deleting()) fail(Code::deletePending, "workspace parent is pending deletion");
    const auto& name = parts.back();
    if (branch_->child(parent, name)) fail(Code::exists, "workspace path already exists: " + std::string(path));
    const auto id = branch_->repo->allocateIdentity();
    auto node = std::make_shared<Node>(nullptr, name, id, mode, branch_->privateBlocks);
    node->parent = parent;
    branch_->markPending();
    parent->children[name.key] = node;
    branch_->nextId = std::max(branch_->nextId, id + 1);
    parent->revision = branch_->update(*node, 0, 0, 0, true);
    parent->changed.at(name.key) = parent->revision;
    Handle handle;
    handle.file_ = std::make_unique<OpenFile>(branch_, std::move(node), true);
    return handle;
}

size_t View::read(Handle& handle, uint64_t offset, void* data, size_t length) const {
    std::shared_lock guard(branch_->tree);
    branch_->active();
    const auto node = require(*branch_, handle.file_.get());
    if (node->mode == directoryMode) fail(Code::isDirectory, "workspace handle refers to a directory");
    std::lock_guard file(node->lock);
    const auto count = static_cast<size_t>(offset < node->size ? std::min<uint64_t>(length, node->size - offset) : 0);
    if (count) {
        branch_->readFile(*node, offset, static_cast<unsigned char*>(data), count);
        auto& open = *handle.file_;
        if (!open.anchored || (offset == 0 && count == node->size)) open.observed = node->revision;
        if (open.writer.load() && offset == 0 && count == node->size && count <= ioChunk)
            open.preimage.assign(static_cast<const char*>(data), count);
        open.anchored = true;
    }
    return count;
}

size_t View::write(Handle& handle, uint64_t offset, const void* data, size_t length, bool append, bool constrained) {
    std::shared_lock guard(branch_->tree);
    branch_->mutableView();
    const auto node = require(*branch_, handle.file_.get());
    std::lock_guard file(node->lock);
    auto& open = *handle.file_;
    currentWriter(open);
    if (append) offset = node->size;
    if (constrained) length = static_cast<size_t>(offset < node->size ? std::min<uint64_t>(length, node->size - offset) : 0);
    if (!length) return 0;
    if (offset > maxFileSize || length > maxFileSize - offset) fail(Code::resource, "workspace file extent is too large");
    const auto end = offset + length;
    const bool growing = end > node->size;
    const std::string_view proposal(static_cast<const char*>(data), length);
    std::string merged;
    const bool reconciled = open.observed != node->revision && !append && !offset && end == node->size &&
        reconcileWhole(*branch_, open, proposal, merged);
    if (!reconciled) reconcileWrite(*branch_, open, offset, end, growing || append, proposal);
    const bool wasCurrent = open.observed == node->revision;

    // Stage just the touched blocks. If an immutable source read fails, nothing has been changed.
    const auto* input = reconciled ? reinterpret_cast<const unsigned char*>(merged.data()) : static_cast<const unsigned char*>(data);
    std::map<uint64_t, Block> blocks;
    std::vector<uint64_t> remove;
    uint64_t changedFirst = end, changedLast = offset;
    for (auto pos = offset; pos < end;) {
        const auto index = pos / blockSize;
        const auto skip = static_cast<size_t>(pos % blockSize);
        const auto count = static_cast<size_t>(std::min<uint64_t>(end - pos, blockSize - skip));
        const auto old = node->blocks.find(index);
        const bool full = count == blockSize;
        Block base, copy;
        const bool needBase = !full || pos >= node->visible || reconciled;
        if (needBase) branch_->readBase(*node, index * blockSize, base.data(), base.size());
        const auto* prior = old != node->blocks.end() ? old->second.data() + skip : needBase ? base.data() + skip : nullptr;
        if (prior) {
            const auto* begin = std::mismatch(input, input + count, prior).first;
            if (begin == input + count) {
                pos += count;
                input += count;
                continue;
            }
            const auto reverse = std::make_reverse_iterator(input + count);
            const auto finish = std::mismatch(reverse, std::make_reverse_iterator(begin),
                std::make_reverse_iterator(prior + count)).first.base();
            changedFirst = std::min(changedFirst, pos + static_cast<uint64_t>(begin - input));
            changedLast = pos + static_cast<uint64_t>(finish - input);
        } else {
            changedFirst = std::min(changedFirst, pos);
            changedLast = pos + count;
        }
        if (!full) copy = old != node->blocks.end() ? old->second : base;
        std::memcpy(copy.data() + skip, input, count);
        if (needBase && copy == base) {
            if (old != node->blocks.end()) remove.push_back(index);
        } else {
            blocks.emplace(index, std::move(copy));
        }
        pos += count;
        input += count;
    }
    open.anchored = true;
    if (blocks.empty() && remove.empty() && !growing) return length;
    branch_->markPending();
    for (const auto index : remove) branch_->privateBlocks -= node->blocks.erase(index);
    while (!blocks.empty()) {
        auto block = blocks.extract(blocks.begin());
        branch_->privateBlocks -= node->blocks.erase(block.key());
        node->blocks.insert(std::move(block));
        ++branch_->privateBlocks;
    }
    if (growing) node->size = end;
    open.preimage.clear();
    const auto revision = branch_->update(*node, open.token, changedFirst, changedLast, growing);
    if (wasCurrent) open.observed = revision;
    return length;
}

void View::truncate(Handle& handle, uint64_t size) {
    if (size > maxFileSize) fail(Code::resource, "workspace file extent is too large");
    std::shared_lock guard(branch_->tree);
    branch_->mutableView();
    const auto node = require(*branch_, handle.file_.get());
    std::lock_guard file(node->lock);
    auto& open = *handle.file_;
    currentWriter(open);
    reconcileWrite(*branch_, open, 0, 0, true);
    if (size == node->size) return;
    branch_->markPending();
    if (size < node->size) {
        const auto index = size / blockSize;
        const auto kept = static_cast<size_t>(size % blockSize);
        if (kept) {
            if (const auto at = node->blocks.find(index); at != node->blocks.end())
                std::fill(at->second.begin() + kept, at->second.end(), static_cast<unsigned char>(0));
        }
        auto erase = node->blocks.lower_bound(index + (kept != 0));
        while (erase != node->blocks.end()) {
            erase = node->blocks.erase(erase);
            --branch_->privateBlocks;
        }
        node->visible = std::min(size, node->visible);
    }
    const auto old = node->size;
    node->size = size;
    open.anchored = true;
    open.preimage.clear();
    open.observed = branch_->update(*node, open.token, std::min(old, size), std::max(old, size), true);
}

static void validateDeletion(const OpenFile& open, Node& node) {
    canChangeName(open, node);
    if (node.mode == directoryMode && !emptyDirectory(node)) fail(Code::notEmpty, "workspace directory is not empty");
}

static void unlink(Branch& branch, const std::shared_ptr<Node>& node, Node& parent, uint64_t token) {
    auto path = livePath(branch, node);
    const auto revision = branch.update(*node, token, 0, 0, true);
    branch.namespaceRevisions[std::move(path)] = revision;
    if (node->deleting()) {
        branch.updateDeleteFence(*node, false);
        node->deleteDisposition = false;
        node->deleteOnCloseOwner = 0;
    }
    parent.revision = parent.changed.at(node->name.key) = revision;
    parent.children.at(node->name.key).reset();
    node->linked = false;
    node->parent.reset();
}

void View::remove(const Handle& handle, std::string_view path) {
    const auto parts = parse(path);
    if (parts.empty()) fail(Code::accessDenied, "workspace root cannot be removed");
    std::unique_lock guard(branch_->tree);
    branch_->mutableView();
    const auto node = require(*branch_, handle.file_.get());
    const auto dir = branch_->lookup(parts, parts.size() - 1);
    named(node, dir, parts.back(), *branch_);
    if (node->pendingInTree) fail(Code::deletePending, "workspace entry is pending deletion");
    validateDeletion(*handle.file_, *node);
    branch_->markPending();
    unlink(*branch_, node, *dir, handle.file_->token);
}

void View::prepareDelete(const Handle& handle, std::string_view path, bool deleteOnClose) {
    const auto parts = parse(path);
    if (parts.empty()) fail(Code::accessDenied, "workspace root cannot be removed");
    std::unique_lock guard(branch_->tree);
    branch_->mutableView();
    const auto node = require(*branch_, handle.file_.get());
    const auto dir = branch_->lookup(parts, parts.size() - 1);
    named(node, dir, parts.back(), *branch_);
    validateDeletion(*handle.file_, *node);
    if (deleteOnClose && node->deleteOnCloseOwner && node->deleteOnCloseOwner != handle.file_->token)
        fail(Code::deletePending, "workspace entry already has a delete-on-close owner");
    if (!node->deleting()) {
        branch_->markPending();
        branch_->updateDeleteFence(*node, true);
    }
    if (deleteOnClose) node->deleteOnCloseOwner = handle.file_->token;
    else node->deleteDisposition = true;
}

void View::cancelDelete(const Handle& handle) {
    std::unique_lock guard(branch_->tree);
    branch_->mutableView();
    const auto node = require(*branch_, handle.file_.get());
    if (node->deleteDisposition && !node->deleteOnCloseOwner) branch_->updateDeleteFence(*node, false);
    node->deleteDisposition = false;
}

void View::finishDelete(const Handle& handle, std::string_view path) {
    const auto parts = parse(path);
    if (parts.empty()) fail(Code::accessDenied, "workspace root cannot be removed");
    std::unique_lock guard(branch_->tree);
    branch_->mutableView();
    const auto node = require(*branch_, handle.file_.get());
    if (!node->deleting()) fail(Code::stale, "workspace deletion was not reserved");
    const auto dir = branch_->lookup(parts, parts.size() - 1);
    named(node, dir, parts.back(), *branch_);
    unlink(*branch_, node, *dir, handle.file_->token);
}

void View::rename(const Handle& handle, std::string_view from, std::string_view to, bool replace) {
    const auto source = parse(from), destination = parse(to);
    if (source.empty() || destination.empty()) fail(Code::accessDenied, "workspace root cannot be moved or replaced");
    std::unique_lock guard(branch_->tree);
    branch_->mutableView();
    const auto node = require(*branch_, handle.file_.get());
    const auto parent = branch_->lookup(source, source.size() - 1);
    const auto dest = branch_->renameDestination(destination, handle.file_->namespaceObserved);
    if (node->pendingInTree || dest->deleting()) fail(Code::deletePending, "workspace rename intersects a pending deletion");
    auto name = destination.back();
    if (node->mode == directoryMode && destination.size() == 1 &&
        !Names{}(name.key, L".omp") && !Names{}(L".omp", name.key) && branch_->child(node, {"conductor", L"conductor"}))
        fail(Code::accessDenied, "workspace directory would move into the control-data namespace");
    named(node, parent, source.back(), *branch_);
    canChangeName(*handle.file_, *node);
    for (auto ancestor = dest; ancestor; ancestor = ancestor->parent.lock())
        if (ancestor == node) fail(Code::invalidPath, "cannot move a workspace directory into itself");
    const auto existing = branch_->child(dest, name);
    if (existing == node && node->name.raw == name.raw) return;
    if (existing && existing != node) {
        if (existing->pendingInTree) fail(Code::deletePending, "workspace rename destination is pending deletion");
        if (!replace) fail(Code::exists, "workspace rename destination exists");
        if (existing->subtreeRevision > handle.file_->namespaceObserved || existing->revision > handle.file_->namespaceObserved)
            fail(Code::stale, "workspace rename destination changed since the source was opened");
        if ((existing->mode == directoryMode) != (node->mode == directoryMode))
            fail(Code::accessDenied, "workspace rename cannot replace a different entry type");
        if (existing->mode == directoryMode && !emptyDirectory(*existing))
            fail(Code::notEmpty, "workspace rename destination is not empty");
    }
    auto previous = livePath(*branch_, node);
    branch_->markPending();
    dest->children[name.key] = node;
    if (existing != node) parent->children.at(node->name.key).reset();
    const auto oldKey = std::move(node->name.key);
    node->name = std::move(name);
    node->parent = dest;
    if (existing && existing != node) {
        existing->linked = false;
        existing->parent.reset();
    }
    const auto revision = branch_->update(*node, handle.file_->token, 0, 0, true);
    parent->revision = dest->revision = revision;
    parent->changed[oldKey] = revision;
    dest->changed[node->name.key] = revision;
    Branch::changedAt(*parent, revision);
    auto current = livePath(*branch_, node);
    recordMove(*branch_, ref(node.get()), previous, current, revision);
    handle.file_->observed = handle.file_->namespaceObserved = revision;
}

void View::flush() {
    std::unique_lock guard(branch_->tree);
    branch_->active();
    if (!branch_->readonly && !branch_->sealed && branch_->tail.dirty) fixed(*branch_, false, true);
}

static Checkpoint stableCapture(Branch& branch, bool publishTail) {
    std::unique_lock guard(branch.tree);
    branch.mutableView();
    if (branch.writers.load() || branch.pendingDeletes.load())
        fail(Code::writersPending, "workspace has writable handles or pending deletions");
    return fixed(branch, true, publishTail);
}

Checkpoint View::checkpoint() { return stableCapture(*branch_, true); }
Checkpoint View::capture() { return stableCapture(*branch_, false); }

uint64_t View::sequence() const noexcept { return branch_->seq.load(); }
bool View::readOnly() const noexcept { return branch_->readonly; }
Usage View::usage() const {
    return {branch_->privateBlocks.load(), branch_->repo->objects.bytes(), branch_->writers.load() + branch_->pendingDeletes.load()};
}

Engine::Engine(std::filesystem::path objectDir, std::filesystem::path checkpointDir,
               std::string baselineId, const std::vector<Entry>& entries)
    : repo_(std::make_shared<Repo>(std::move(objectDir), std::move(checkpointDir), std::move(baselineId))),
      views_(std::make_unique<Views>()) {
    if (!isHash(repo_->baselineId)) fail(Code::invalidPath, "invalid workspace baseline identity");
    std::error_code error;
    std::filesystem::create_directories(repo_->checkpointDir, error);
    if (error) fail(Code::io, "creating workspace checkpoint directory: " + error.message());
    for (const auto& entry : entries) repo_->insert(entry);
    repo_->assignIdentities(repo_->root);
    repo_->nextDynamicId = repo_->reservedThrough = Repo::readIdentityReservation(repo_->checkpointDir / "identities.next");
}

Engine::~Engine() {
    for (const auto& item : views_->groups) {
        const auto& view = item.second;
        if (!view) continue;
        std::unique_lock guard(view->branch_->tree);
        view->branch_->retired = true;
        view->branch_->lease.close();
    }
}

std::shared_ptr<View> Engine::openView(std::string_view groupId, uint64_t generation, std::string_view restoreId,
                                       bool discardUnconfirmed) {
    if (groupId.empty() || groupId.size() > 1024 || !generation || (!restoreId.empty() && !isHash(restoreId)))
        fail(Code::invalidPath, "invalid workspace view identity");
    std::lock_guard guard(views_->lock);
    auto& slot = views_->groups[std::string(groupId)];
    const auto old = slot;
    std::unique_lock<std::shared_mutex> oldTree;
    if (old) {
        if (discardUnconfirmed) fail(Code::staleGeneration, "workspace provider must close before discarding an uncertain tail");
        oldTree = std::unique_lock(old->branch_->tree);
        if (generation == old->branch_->generation &&
            (restoreId.empty() || restoreId == old->branch_->restoreId ||
             (!old->branch_->tail.dirty && restoreId == old->branch_->tail.id))) return old;
    }
    auto branch = std::make_shared<Branch>(repo_, groupId, generation, restoreId);
    if (!old) branch->lease = lockJournal(branch->tailPath);
    const auto tail = repo_->loadTail(branch->tailPath);
    if (generation <= tail.generation) fail(Code::staleGeneration, "workspace view requires a new generation");
    if (!tail.generation && !restoreId.empty())
        fail(Code::corrupt, "checkpoint lacks its workspace tail journal: " + std::string(restoreId));
    const bool uncertain = tail.dirty || tail.id != restoreId;
    if (uncertain && !discardUnconfirmed)
        fail(Code::unconfirmed, "workspace group " + std::string(groupId) + " has an " +
            (tail.dirty ? "unflushed tail after " : "unconfirmed or mismatched durable checkpoint ") +
            (tail.id.empty() ? "the baseline" : tail.id) + " at sequence " + std::to_string(tail.seq));
    const auto seq = restoreId.empty() ? 0 : restore(*branch, tail, restoreId, !uncertain);
    if (uncertain) repo_->archiveTail(tail, groupId, generation, restoreId);
    branch->tail = Tail{generation, seq, std::string(restoreId), false};
    repo_->writeTail(branch->tailPath, branch->tail);
    auto view = std::shared_ptr<View>(new View(std::move(branch)));
    if (old) {
        view->branch_->lease = std::move(old->branch_->lease);
        old->branch_->retired = true;
    }
    slot = view;
    return view;
}

std::pair<std::shared_ptr<View>, Checkpoint> Engine::switchView(std::string_view groupId, uint64_t generation,
        uint64_t expectedSeq, const std::vector<Entry>& changes) {
    std::lock_guard guard(views_->lock);
    const auto slot = views_->groups.find(groupId);
    if (slot == views_->groups.end()) fail(Code::notFound, "no mounted workspace matches this group");
    const auto previous = slot->second->branch_;
    if (previous->generation != generation) fail(Code::staleGeneration, "workspace generation changed");
    if (expectedSeq >= (uint64_t(1) << 53) - 1) fail(Code::resource, "workspace sequence space is exhausted");

    const auto check = [&] {
        previous->mutableView();
        if (previous->seq.load() != expectedSeq) fail(Code::stale, "workspace sequence advanced before the switch");
        if (previous->writers.load() || previous->pendingDeletes.load())
            fail(Code::writersPending, "workspace has writable handles or pending deletions");
    };
    {
        std::shared_lock checkTree(previous->tree);
        check();
    }
    auto next = std::make_shared<Branch>(repo_, groupId, generation, previous->restoreId);
    next->seq = expectedSeq + 1;
    applyEntries(*next, changes, true);
    auto view = std::shared_ptr<View>(new View(next));

    std::unique_lock fence(previous->tree);
    check();
    next->nextId = std::max(next->nextId, previous->nextId);
    inheritRevisions(*next, *previous, changes);
    auto receipt = fixed(*next, true, false);
    next->tail = Tail{generation, receipt.seq, receipt.id, false};
    next->publishedReceipt = receipt.id;
    repo_->recordReceipt(receipt.id);
    repo_->writeTail(next->tailPath, next->tail);
    // No fallible work between publishing the journal and the new live view.
    next->lease = std::move(previous->lease);
    previous->sealed = true;
    slot->second = view;
    return {std::move(view), std::move(receipt)};
}

std::shared_ptr<View> Engine::openSnapshot(std::string_view id, const std::vector<Entry>& changes) {
    if (id.empty()) fail(Code::invalidPath, "snapshot identity cannot be empty");
    auto branch = std::make_shared<Branch>(repo_, id, 0, std::string_view{});
    applyEntries(*branch, changes);
    return std::shared_ptr<View>(new View(std::move(branch)));
}

} // namespace workspace
