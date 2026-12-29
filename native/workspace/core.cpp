#include "core-storage.hpp"
#include "core-names.hpp"

#include <chrono>
#include <cstring>
#include <deque>
#include <set>
#include <shared_mutex>
#include <unordered_map>

namespace workspace::detail {

static void entryType(const Entry& entry, bool deletion) {
    if ((entry.mode == directoryMode || (deletion && !entry.mode)) && entry.object.empty() && !entry.size) return;
    if ((entry.mode == fileMode || entry.mode == executableMode) && isHash(entry.object) && entry.size <= maxFileSize) return;
    fail(Code::corrupt, "unsupported workspace entry: " + entry.path);
}

struct Base;
struct IndexSlot {
    std::unique_ptr<Base> node;
    uint64_t revision = 0;
};
using IndexSlots = std::map<NameKey, IndexSlot, Names, CountedAllocator<std::pair<const NameKey, IndexSlot>>>;

template<class Char>
static size_t stringMemory(const std::basic_string<Char>& value) {
    const auto* start = static_cast<const void*>(&value);
    const auto* end = static_cast<const void*>(reinterpret_cast<const char*>(&value) + sizeof(value));
    const std::less<const void*> before;
    if (!before(value.data(), start) && before(value.data(), end)) return 0;
    return (value.capacity() + 1) * sizeof(Char);
}

struct Base {
    Name name;
    Entry entry;
    IndexSlots children;
    // Only a version index has an inherited directory. It points into the
    // immutable baseline, never into a Branch or another mutable tree.
    const Base* inherited = nullptr;
    bool indexed = false;

    Base(Name name, Entry entry, MemoryCounter& memory, const Base* inherited = nullptr, bool indexed = false)
        : name(std::move(name)), entry(std::move(entry)), children(IndexSlots::allocator_type(memory)),
          inherited(inherited), indexed(indexed) {}

    size_t ownMemory() const {
        return sizeof(Base) + stringMemory(name.raw) + stringMemory(name.key) +
            stringMemory(entry.path) + stringMemory(entry.object);
    }
    // Count owned names/entries, not the inherited baseline a version refers to.
    size_t memory() const {
        auto total = ownMemory();
        for (const auto& [key, slot] : children) {
            total += stringMemory(key);
            if (slot.node) total += slot.node->memory();
        }
        return total;
    }
};

static const IndexSlots& emptySlots() {
    static MemoryCounter memory;
    static const IndexSlots slots{IndexSlots::allocator_type(memory)};
    return slots;
}

static const Base* indexedChild(const Base* dir, KeyView key) {
    if (!dir) return nullptr;
    if (const auto slot = dir->children.find(key); slot != dir->children.end()) return slot->second.node.get();
    if (dir->inherited) {
        const auto slot = dir->inherited->children.find(key);
        if (slot != dir->inherited->children.end()) return slot->second.node.get();
    }
    return nullptr;
}

struct Index {
    MemoryCounter& memory;
    MemoryCharge namesAndNodes;
    Base root;
    uint64_t nextId;
    size_t nodesBuilt = 1;

    Index(const Base& baseline, uint64_t nextId, MemoryCounter& memory)
        : memory(memory), namesAndNodes(memory), root(baseline.name, baseline.entry, memory, &baseline, true), nextId(nextId) {}

    std::unique_ptr<Base> make(const Name& name, const Base* inherited = nullptr, uint64_t id = 0) {
        ++nodesBuilt;
        return std::make_unique<Base>(name, Entry{"", "", 0, directoryMode, id}, memory, inherited, true);
    }

    Base& parent(const Path& path) {
        auto dir = &root;
        for (size_t i = 0; i + 1 < path.size(); ++i) {
            const auto& name = path[i];
            auto it = dir->children.find(name.key);
            if (it == dir->children.end()) {
                const auto base = indexedChild(dir->inherited, name.key);
                if (!base) fail(Code::notFound, "workspace path not found: " + name.raw);
                if (base->entry.mode != directoryMode) fail(Code::notDirectory, "workspace parent is not a directory");
                it = dir->children.emplace(name.key, IndexSlot{make(base->name, base, base->entry.fileId)}).first;
            }
            dir = it->second.node.get();
            if (!dir) fail(Code::notFound, "workspace path not found: " + name.raw);
            if (dir->entry.mode != directoryMode) fail(Code::notDirectory, "workspace parent is not a directory");
        }
        return *dir;
    }
};

struct Mutation {
    uint64_t revision, writer, first, last;
    bool structural, metadata;
};
using Block = std::array<unsigned char, blockSize>;
struct Node {
    const Base* base;
    Name name;
    const uint64_t id;
    uint32_t mode;
    std::weak_ptr<Node> parent;
    bool linked = true, deleteDisposition = false, objectDetached = false;
    uint64_t deleteOnCloseOwner = 0;
    size_t pendingInTree = 0;
    std::atomic_size_t writers{0};
    uint64_t size = 0, revision = 0, subtreeRevision = 0;
    std::string object;
    uint64_t objectSize = 0, visible = 0;
    std::map<uint64_t, Block> blocks;
    std::unique_ptr<std::deque<Mutation>> history;
    uint64_t truncatedHistory = 0;
    std::map<NameKey, std::shared_ptr<Node>, Names> children;
    // Entries combine dirty descendants with each slot's last namespace change.
    std::map<NameKey, uint64_t, Names> changed;
    // Keys borrow stable slots in changed. From left to right, revisions
    // decrease: a later revision at a higher key dominates every lower key.
    using NamespaceFrontier = std::map<KeyView, uint64_t, Names>;
    std::unique_ptr<NamespaceFrontier> namespaceFrontier;
    mutable std::mutex lock;
    std::atomic_size_t& blockCount;
    std::atomic_size_t& nodeCount;
    MemoryCounter& dirty;

    Node(const Base* source, Name pathName, uint64_t fileId, uint32_t type, std::atomic_size_t& blockCount,
         std::atomic_size_t& nodeCount, MemoryCounter& dirty)
        : base(source), name(std::move(pathName)), id(fileId), mode(type), blockCount(blockCount), nodeCount(nodeCount),
          dirty(dirty) {
        if (base) size = visible = objectSize = base->entry.size;
        ++nodeCount;
    }
    ~Node() { removeBlocks(blocks.size()); --nodeCount; }
    void removeBlocks(size_t count) noexcept {
        if (!count) return;
        blockCount -= count;
        dirty.subtract(count * blockSize);
    }
    void addBlock() noexcept { ++blockCount; dirty.add(blockSize); }
    const std::string& objectId() const { return object.empty() && base && !objectDetached ? base->entry.object : object; }
    bool deleting() const { return deleteDisposition || deleteOnCloseOwner; }

    void changeSlot(const NameKey& key, uint64_t at) {
        const auto slot = changed.insert_or_assign(key, at).first;
        const KeyView storedKey = slot->first;
        if (!namespaceFrontier) namespaceFrontier = std::make_unique<NamespaceFrontier>();
        auto& frontier = *namespaceFrontier;
        const auto later = frontier.upper_bound(storedKey);
        frontier.erase(frontier.begin(), later);
        if (later == frontier.end() || later->second < at) frontier.emplace_hint(later, storedKey, at);
    }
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

struct MappingHash {
    Sha256 hash;
    explicit MappingHash(std::string_view domain) { hash.add(domain.data(), domain.size()); }
    void number(uint64_t value) {
        unsigned char bytes[8];
        for (unsigned byte = 0; byte < 8; ++byte) bytes[byte] = static_cast<unsigned char>(value >> (8 * byte));
        hash.add(bytes, sizeof(bytes));
    }
    void text(std::string_view value) {
        number(value.size());
        if (!value.empty()) hash.add(value.data(), value.size());
    }
    void entry(const Entry& value) {
        text(value.path);
        text(value.object);
        number(value.size);
        number(value.mode);
    }
    std::string finish() { return hash.finish(); }
};

struct AllocationHash {
    MappingHash hash{"OMPALLOC01"};
    uint64_t count = 0;

    void add(std::string_view path, uint64_t id) {
        hash.text(path);
        hash.number(id);
        ++count;
    }

    std::string finish() {
        hash.number(count);
        return hash.finish();
    }
};

template<class Range, class Identity, class Emit>
static void inPathOrder(const Range& entries, Identity entry, Emit emit) {
    const auto earlier = [&](const auto& a, const auto& b) { return entry(a).path < entry(b).path; };
    if (std::is_sorted(entries.begin(), entries.end(), earlier)) {
        for (const auto& value : entries) emit(entry(value));
        return;
    }
    std::vector<const Entry*> ordered;
    ordered.reserve(entries.size());
    for (const auto& value : entries) ordered.push_back(&entry(value));
    std::sort(ordered.begin(), ordered.end(), [](const Entry* a, const Entry* b) { return a->path < b->path; });
    for (const auto* value : ordered) emit(*value);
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
    const NamePolicy names;
    MemoryCounter indexMemory, dirty;
    MemoryCharge baselineMemory{indexMemory};
    Objects objects;
    const StoreDirectory checkpointDir;
    const std::string baselineId;
    Base root{{}, {"", "", 0, directoryMode, 1, 0}, indexMemory};
    std::vector<const Base*, CountedAllocator<const Base*>> baselineIds{CountedAllocator<const Base*>(indexMemory)};
    uint64_t nextId = 2;
    std::string mappingBaseline; // Guarded by Views::lock.
    // Guarded by Views::lock; the index itself is owned only by its users.
    using IndexKey = std::array<unsigned char, 32>;
    using Indexes = std::map<IndexKey, std::weak_ptr<const Index>, std::less<>,
        CountedAllocator<std::pair<const IndexKey, std::weak_ptr<const Index>>>>;
    Indexes indexes{Indexes::allocator_type(indexMemory)};
    size_t indexInsertions = 0;
    std::atomic_size_t indexedNodesBuilt{0};
    std::atomic_uint64_t mappingAttestationNs{0};
    static constexpr uint64_t firstDynamicId = uint64_t(1) << 32;
    static constexpr uint64_t identityLimit = uint64_t(1) << identityBits;
    std::mutex identityLock;
    uint64_t nextDynamicId = 0, reservedThrough = 0;

    Repo(std::filesystem::path objectDir, const std::filesystem::path& checkpointDir, std::string baselineId,
         const std::filesystem::path& projectDirectory, size_t cleanBudget)
        : names(projectDirectory.empty() ? checkpointDir.parent_path() : projectDirectory),
          objects(objectDir, cleanBudget), checkpointDir(checkpointDir, true), baselineId(std::move(baselineId)) {}

    void insert(const Entry& entry) {
        entryType(entry, false);
        auto parts = names.parse(entry.path);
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
                dir = dir->children.emplace(name.key, IndexSlot{std::make_unique<Base>(name, std::move(value), indexMemory)})
                    .first->second.node.get();
            } else {
                dir = child->second.node.get();
                if (name.raw != dir->name.raw) fail(Code::invalidPath, "equivalent names in baseline path: " + entry.path);
                if (last) {
                    if (!dir->entry.path.empty() || entry.mode != directoryMode)
                        fail(Code::corrupt, "duplicate or conflicting baseline path: " + entry.path);
                    dir->entry.path = entry.path;
                }
            }
        }
    }

    size_t assignIdentities(Base& dir) {
        auto bytes = dir.ownMemory();
        for (auto& [key, slot] : dir.children) {
            const auto& child = slot.node;
            auto& entry = child->entry;
            if (entry.path.empty()) entry.path = dir.entry.path.empty() ? child->name.raw : dir.entry.path + '/' + child->name.raw;
            entry.fileId = nextId++;
            baselineIds.push_back(child.get());
            bytes += stringMemory(key) + (entry.mode == directoryMode ? assignIdentities(*child) : child->ownMemory());
        }
        return bytes;
    }

    const std::string& baselineMapping() {
        if (mappingBaseline.empty()) {
            MappingHash hash("OMPBASE01");
            hash.text(baselineId);
            hash.number(baselineIds.size());
            inPathOrder(baselineIds, [](const Base* value) -> const Entry& { return value->entry; },
                [&](const Entry& value) { hash.entry(value); });
            mappingBaseline = hash.finish();
        }
        return mappingBaseline;
    }

    // Reserve disjoint ranges durably before use. A restart must not reuse IDs
    // that another branch may already have imported, even after a discarded tail.
    uint64_t allocateIdentity() {
        std::lock_guard guard(identityLock);
        if (nextDynamicId == reservedThrough) {
            const auto lease = lockJournal(checkpointDir, "identities.next");
            const auto start = readIdentityReservation();
            if (start == identityLimit) fail(Code::resource, "workspace file identity space is exhausted");
            if (start < nextDynamicId) fail(Code::corrupt, "workspace file identity reservation moved backward");
            const auto until = std::min(identityLimit, start + 4096);
            std::string data = "OMPI01";
            number(data, until);
            data += hashOf(data);
            persist("identities.next", data, true);
            nextDynamicId = start;
            reservedThrough = until;
        }
        return nextDynamicId++;
    }

    uint64_t readIdentityReservation() const {
        const auto data = readManifestIfPresent(checkpointDir, "identities.next");
        if (!data) return firstDynamicId;
        Decode input{*data};
        input.expect("OMPI01");
        const auto next = input.number();
        const auto payload = std::string_view(*data).substr(0, data->size() - input.data.size());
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

    void persist(const std::string& name, std::string_view data, bool replace) const {
        if (data.size() > maxManifest) fail(Code::resource, "workspace manifest exceeds size limit");
        DurableFile output(checkpointDir);
        output.write(data.data(), data.size());
        if (!output.publish(name, replace) && readManifest(checkpointDir, name.c_str()) != data)
            fail(Code::corrupt, "existing immutable workspace checkpoint does not match its identity");
    }

    Tail loadTail(const std::string& name) const {
        const auto bytes = readManifestIfPresent(checkpointDir, name.c_str());
        if (!bytes) return {};
        if (bytes->size() < 64) fail(Code::corrupt, "incomplete workspace tail journal");
        const auto payload = std::string_view(*bytes).substr(0, bytes->size() - 64);
        if (hashOf(payload) != std::string_view(*bytes).substr(payload.size())) fail(Code::corrupt, "damaged workspace tail journal");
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

    void writeTail(const std::string& name, const Tail& tail) const {
        std::string data = "OMPT01";
        encodeTail(data, tail);
        data += hashOf(data);
        persist(name, data, true);
    }

    void recordReceipt(const std::string& id) const {
        persist(id + ".receipt", id, false);
    }

    void requireReceipt(const std::string& id) const {
        const auto receipt = readManifestIfPresent(checkpointDir, (id + ".receipt").c_str());
        if (!receipt) fail(Code::unconfirmed, "workspace checkpoint was not published for confirmation: " + id);
        if (*receipt != id) fail(Code::corrupt, "invalid workspace checkpoint publication receipt: " + id);
    }

    void archiveTail(const Tail& tail, std::string_view group, uint64_t generation, std::string_view confirmed) const {
        std::string data = "OMPD01";
        text(data, baselineId);
        text(data, group);
        encodeTail(data, tail);
        number(data, generation);
        text(data, confirmed);
        persist(hashOf(data) + ".discarded-tail", data, false);
    }
};

struct Branch : std::enable_shared_from_this<Branch> {
    const std::shared_ptr<Repo> repo;
    const std::string group;
    const uint64_t generation;
    const std::string restoreId, restoreToken;
    const bool readonly;
    const std::string tailPath;
    DiskFile lease;
    std::atomic_size_t privateBlocks{0}, privateNodes{0};
    std::shared_ptr<const Index> index;
    const std::shared_ptr<Node> root;
    std::unordered_map<const Base*, uint64_t> indexedRevisions;
    bool retired = false, sealed = false;
    std::atomic_bool journalUncertain{false};
    mutable std::shared_mutex tree;
    std::mutex order;
    std::atomic_uint64_t seq{0};
    std::atomic_uint64_t nextWriter{1};
    std::atomic_size_t writable{0}, pendingDeletes{0};
    std::function<void(Branch&)> writersReleased;
    std::map<std::string, uint64_t, std::less<>> namespaceRevisions;
    Tail tail;
    std::optional<MappingAttestation> attestation;
    struct RestoreSettlement {
        std::string checkpointId;
        uint64_t seq;
        bool abandoned;
    };
    std::optional<RestoreSettlement> restoreSettlement;
    std::string publishedReceipt;
    uint64_t nextId;

    Branch(std::shared_ptr<Repo> store, std::string_view group, uint64_t generation, std::string_view restore,
           std::string_view restoreToken = {})
        : repo(std::move(store)), group(group), generation(generation), restoreId(restore),
          restoreToken(restoreToken), readonly(!generation),
          tailPath(readonly ? std::string{} : hashOf(repo->baselineId + '\0' + this->group) + ".tail"),
          root(std::make_shared<Node>(&repo->root, Name{}, repo->root.entry.fileId, directoryMode, privateBlocks, privateNodes,
                                      repo->dirty)),
          nextId(repo->nextId) {}

    uint64_t indexedRevision(const Base& base) const {
        if (base.indexed && !indexedRevisions.empty()) {
            if (const auto revision = indexedRevisions.find(&base); revision != indexedRevisions.end()) return revision->second;
        }
        return base.entry.revision;
    }

    void useIndex(std::shared_ptr<const Index> next) {
        index = std::move(next);
        if (index) {
            root->base = &index->root;
            nextId = std::max(nextId, index->nextId);
        }
    }

    bool restoreHeld() const { return !restoreToken.empty() && !restoreSettlement; }

    bool currentAttestation() const {
        return restoreHeld() && attestation && !retired && !sealed && !journalUncertain.load() && !tail.dirty &&
            attestation->seq == seq.load() && attestation->seq == tail.seq && attestation->checkpointId == tail.id &&
            !writable.load();
    }

    void active() const {
        if (retired) fail(Code::staleGeneration, "workspace view generation has retired");
        if (journalUncertain.load()) fail(Code::unconfirmed, "workspace journal durability is uncertain; stop the provider and recover");
    }
    void writableTree() const {
        active();
        if (readonly || sealed) fail(Code::readOnly, "this workspace tree version is read-only");
    }
    void mutableView() const {
        writableTree();
        if (restoreHeld()) fail(Code::writersPending, "workspace restore has not been confirmed");
    }
    void publishTail(const Tail& next) {
        try {
            repo->writeTail(tailPath, next);
        } catch (const Error& e) {
            if (e.code == Code::unconfirmed) journalUncertain = true;
            throw;
        }
    }
    void markPending() {
        std::lock_guard guard(order);
        active();
        if (tail.dirty) return;
        auto pending = tail;
        pending.dirty = true;
        publishTail(pending);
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
    uint64_t update(Node& node, uint64_t writer, uint64_t first, uint64_t last, bool structural, bool metadata = false) {
        std::lock_guard guard(order);
        const auto rev = ++seq;
        node.revision = rev;
        if (node.mode != directoryMode) {
            if (!node.history) node.history = std::make_unique<std::deque<Mutation>>();
            auto& history = *node.history;
            history.push_back({rev, writer, first, last, structural, metadata});
            constexpr size_t historyLimit = 256;
            if (history.size() > historyLimit) {
                node.truncatedHistory = history.front().revision;
                history.pop_front();
            }
        }
        changedAt(node, rev);
        return rev;
    }
    void releaseWriteFence() noexcept {
        if (writable.fetch_sub(1) == 1 && writersReleased) writersReleased(*this);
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
        if (add) {
            ++pendingDeletes;
            ++writable;
        } else {
            --pendingDeletes;
            releaseWriteFence();
        }
    }
    void discardBlocks(Node& node) {
        node.removeBlocks(node.blocks.size());
        node.blocks.clear();
    }
    bool hasChild(const Node& dir, KeyView key) const {
        if (const auto it = dir.children.find(key); it != dir.children.end()) return bool(it->second);
        return indexedChild(dir.base, key) != nullptr;
    }
    std::shared_ptr<Node> child(const std::shared_ptr<Node>& dir, const Name& name) {
        if (dir->mode != directoryMode) fail(Code::notDirectory, "workspace parent is not a directory");
        if (const auto it = dir->children.find(name.key); it != dir->children.end()) return it->second;
        if (const auto base = indexedChild(dir->base, name.key)) {
            auto node = std::make_shared<Node>(base, base->name, base->entry.fileId, base->entry.mode, privateBlocks, privateNodes,
                                               repo->dirty);
            node->revision = indexedRevision(*base);
            node->parent = dir;
            dir->children.emplace(base->name.key, node);
            return node;
        }
        return {};
    }
    void pruneNode(std::shared_ptr<Node> node) {
        if (!node) return;
        // An untouched slot is just an open-file identity cache. Keep dirty
        // paths and identities still needed by open descendants or handles.
        while (node != root && node.use_count() == 2 && node->base && node->children.empty() && !node->deleting()) {
            auto parent = node->parent.lock();
            if (!parent || parent->changed.count(node->name.key)) break;
            parent->children.erase(node->name.key);
            node = std::move(parent);
        }
    }

    struct Pristine {
        Branch& branch;
        std::shared_ptr<Node>& node;
        ~Pristine() { branch.pruneNode(std::move(node)); }
    };

    std::shared_ptr<Node> lookup(const Path& parts, size_t length) {
        auto node = root;
        const Pristine release{*this, node};
        for (size_t i = 0; i < length; ++i) {
            auto next = child(node, parts[i]);
            if (!next) fail(Code::notFound, "workspace path not found: " + parts[i].raw);
            node = std::move(next);
        }
        return std::exchange(node, nullptr);
    }
    std::shared_ptr<Node> renameDestination(const Path& parts, uint64_t observed) {
        auto dir = root;
        const Pristine release{*this, dir};
        for (size_t i = 0; i < parts.size(); ++i) {
            if (dir->mode != directoryMode) fail(Code::notDirectory, "workspace parent is not a directory");
            const auto& name = parts[i];
            const auto slot = dir->changed.find(name.key);
            if (slot != dir->changed.end() && slot->second > observed)
                fail(Code::stale, "workspace rename destination name or ancestor changed since the source was opened");
            if (i + 1 == parts.size()) break;
            auto next = child(dir, name);
            if (!next) fail(Code::notFound, "workspace path not found: " + name.raw);
            dir = std::move(next);
        }
        return std::exchange(dir, nullptr);
    }
    void verifyEmpty(const Node& node) const {
        if (node.mode != directoryMode && !node.size && !node.objectSize && !node.objectId().empty())
            repo->objects.verify(node.objectId(), 0);
    }
    void readBase(const Node& node, uint64_t offset, unsigned char* output, size_t length) const {
        const auto count = static_cast<size_t>(offset < node.visible ? std::min<uint64_t>(length, node.visible - offset) : 0);
        if (count) repo->objects.read(node.objectId(), node.objectSize, offset, output, count);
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
    uint64_t preimageRevision = 0;
    bool anchored = false;
    MemoryCharge preimageMemory;
    std::string preimage;
    std::atomic_bool writer;
    OpenFile(std::shared_ptr<Branch> branch, std::shared_ptr<Node> node, bool writable)
        : branch(std::move(branch)), node(std::move(node)), observed(this->node->revision),
          token(this->branch->nextWriter++), namespaceObserved(this->branch->seq.load()),
          preimageMemory(this->branch->repo->objects.buffers()), writer(writable) {
        if (writable) {
            ++this->branch->writable;
            ++this->node->writers;
        }
    }
    ~OpenFile() {
        release();
        if (node == branch->root) return;
        std::unique_lock guard(branch->tree);
        branch->pruneNode(std::move(node));
    }
    void release() noexcept {
        if (!writer.exchange(false)) return;
        --node->writers;
        branch->releaseWriteFence();
    }
};

struct Ref {
    const Base* base = nullptr;
    Node* live = nullptr;
    explicit operator bool() const { return base || live; }
    const Name& name() const { return live ? live->name : base->name; }
    uint32_t mode() const { return live ? live->mode : base->entry.mode; }
    uint64_t size() const { return live ? live->size : base->entry.size; }
    uint64_t id() const { return live ? live->id : base->entry.fileId; }
    uint64_t revision(const Branch& branch) const { return live ? live->revision : branch.indexedRevision(*base); }
    const std::string& object() const { return live ? live->objectId() : base->entry.object; }
    Info info(const Branch& branch) const { return {name().raw, id(), revision(branch), size(), mode()}; }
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
        if (!overlay) child.base = indexedChild(dir.base, name.key);
        if (!child || (exact && child.name().raw != name.raw)) {
            if (exact) return {};
            fail(Code::notFound, "workspace path not found: " + name.raw);
        }
        dir = child;
    }
    return dir;
}

// Merge baseline, immutable version overrides, and private slots on demand.
// An occupied slot with no node wins just like a file: it masks older layers.
template<class Visit>
static void children(Ref dir, KeyView marker, Visit visit) {
    static const decltype(Node::children) noOverlay;
    const auto& inherited = dir.base && dir.base->inherited ? dir.base->inherited->children : emptySlots();
    const auto& index = dir.base ? dir.base->children : emptySlots();
    const auto& overlay = dir.live ? dir.live->children : noOverlay;
    auto a = marker.empty() ? inherited.begin() : inherited.upper_bound(marker);
    auto b = marker.empty() ? index.begin() : index.upper_bound(marker);
    auto c = marker.empty() ? overlay.begin() : overlay.upper_bound(marker);
    while (a != inherited.end() || b != index.end() || c != overlay.end()) {
        const NameKey* key = a == inherited.end() ? nullptr : &a->first;
        if (b != index.end() && (!key || Names{}(b->first, *key))) key = &b->first;
        if (c != overlay.end() && (!key || Names{}(c->first, *key))) key = &c->first;
        Ref child;
        if (a != inherited.end() && (&a->first == key || equivalent(a->first, *key))) child.base = (a++)->second.node.get();
        if (b != index.end() && (&b->first == key || equivalent(b->first, *key))) child.base = (b++)->second.node.get();
        if (c != overlay.end() && (&c->first == key || equivalent(c->first, *key))) child = ref((c++)->second.get());
        if (child && !visit(child)) return;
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
    return validUtf8(bytes);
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
    const MemoryCharge charge(branch.repo->objects.buffers(), ioChunk);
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
static bool reconcileWhole(Branch& branch, OpenFile& open, std::string_view proposal, std::string& merged,
                           MemoryCharge& memory) {
    const auto& node = *open.node;
    if (open.preimage.size() != proposal.size() || node.size != proposal.size() || open.observed < node.truncatedHistory)
        return false;
    if (node.history) for (const auto& edit : *node.history)
        if (edit.revision > open.observed && edit.structural) return false;
    if (!isText(open.preimage) || !isText(proposal)) return false;
    merged.resize(proposal.size());
    memory.resize(stringMemory(merged));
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
    if (node.history) for (const auto& edit : *node.history) {
        if (edit.revision <= open.observed || edit.writer == open.token || edit.metadata) continue;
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

static const std::string& persistFile(Branch& branch, Node& node) {
    if (node.blocks.empty() && node.visible == node.size && node.size == node.objectSize && !node.objectId().empty())
        return node.objectId();
    node.object = branch.repo->objects.persist(node.size, [&](uint64_t offset, unsigned char* dst, size_t length) {
        branch.readFile(node, offset, dst, length);
    });
    node.objectSize = node.visible = node.size;
    branch.discardBlocks(node);
    return node.object;
}

static void diff(Branch& branch, const Base* before, Ref after, std::string& path, std::vector<Record>& out,
                 uint64_t removal = 0, bool rebuild = false) {
    if (!before && !after) return;
    if (before && after && before->name.raw != after.name().raw) {
        diff(branch, before, {}, path, out, removal ? removal : after.revision(branch));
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
        // An equivalent-name rename shares a slot with the live spelling,
        // whose later edits must not advance this exact name's removal.
        if (const auto gone = branch.namespaceRevisions.find(path); gone != branch.namespaceRevisions.end())
            removal = gone->second;
        out.push_back({Entry{path, {}, 0, 0, baseId, removal, baseId}, true});
        for (const auto& item : before->children) diff(branch, item.second.node.get(), {}, path, out, removal);
    } else {
        const bool dir = after.mode() == directoryMode;
        const bool sameShape = before && after.id() == baseId && after.mode() == before->entry.mode;
        const auto revision = after.revision(branch);
        if (!dir) {
            const auto& object = after.live ? persistFile(branch, *after.live) : after.base->entry.object;
            const bool net = rebuild || !sameShape || object != before->entry.object || after.size() != before->entry.size;
            if (net || revision)
                out.push_back({Entry{path, object, after.size(), after.mode(), after.id(), revision, baseId}, net});
            if (before) for (const auto& item : before->children)
                diff(branch, item.second.node.get(), {}, path, out, revision);
        } else {
            const bool rematerialize = rebuild || !sameShape;
            if (rematerialize || revision)
                out.push_back({Entry{path, {}, 0, directoryMode, after.id(), revision, baseId}, rematerialize});
            if (before && after.base && !rematerialize &&
                (after.base == before || after.base->inherited == before)) {
                static const decltype(Node::changed) noChanges;
                const auto& index = after.base == before ? emptySlots() : after.base->children;
                const auto& overlay = after.live ? after.live->changed : noChanges;
                auto a = index.begin();
                auto b = overlay.begin();
                // Keep checkpoint encoding in name-key order, regardless of the
                // layer in which a slot was changed or materialized.
                while (a != index.end() || b != overlay.end()) {
                    if (b == overlay.end() || (a != index.end() && Names{}(a->first, b->first))) {
                        const auto& [key, slot] = *a++;
                        diff(branch, indexedChild(before, key), Ref{slot.node.get()}, path, out, slot.revision);
                    } else {
                        const auto& [key, removedAt] = *b++;
                        uint64_t indexedRemoval = 0;
                        if (a != index.end() && equivalent(a->first, key)) indexedRemoval = (a++)->second.revision;
                        diff(branch, indexedChild(before, key), ref(after.live->children.at(key).get()),
                             path, out, removedAt ? removedAt : indexedRemoval);
                    }
                }
            } else {
                const auto& old = before ? before->children : emptySlots();
                auto next = old.begin();
                children(after, {}, [&](Ref child) {
                    while (next != old.end() && Names{}(next->first, child.name().key))
                        diff(branch, (next++)->second.node.get(), {}, path, out, revision);
                    const auto* matching = next != old.end() && !Names{}(child.name().key, next->first)
                        ? (next++)->second.node.get() : nullptr;
                    diff(branch, matching, child, path, out, 0, rematerialize);
                    return true;
                });
                while (next != old.end()) diff(branch, (next++)->second.node.get(), {}, path, out, revision);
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
        const MemoryCharge charge(branch.repo->objects.buffers(), stringMemory(data));
        id = hashOf(data);
        branch.repo->persist(id + ".checkpoint", data, false);
    }
    const bool deletePending = branch.pendingDeletes.load() != 0;
    if (publishTail && (includeChanges || !deletePending) && branch.publishedReceipt != id) {
        // A clean auto-flush must be reopenable with the same mapping checks as
        // an explicit checkpoint. The immutable marker must precede its tail.
        branch.repo->recordReceipt(id);
        branch.publishedReceipt = id;
    }
    if (publishTail && (id != branch.tail.id || branch.tail.dirty != deletePending)) {
        Tail next{branch.generation, seq, id, deletePending};
        branch.publishTail(next);
        branch.tail = std::move(next);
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

// Use the canonical effective delta produced from the installed tree, not the
// install request or the bytes of its checkpoint. Inherited subtrees are
// committed once by the repository baseline and never walked per group.
static void attestMapping(Branch& branch, const Checkpoint& point, AllocationHash* allocated = nullptr) {
    using Clock = std::chrono::steady_clock;
    const auto start = Clock::now();
    MappingHash hash("OMPMAP01");
    hash.text(branch.repo->baselineMapping());
    hash.number(point.changes.size());
    inPathOrder(point.changes, [](const Entry& value) -> const Entry& { return value; }, [&](const Entry& value) {
        hash.entry(value);
        hash.number(value.fileId);
        // The path binds the origin in the committed baseline. Numeric
        // origins depend on volume collation and are read from that baseline.
        hash.number(value.baseFileId != 0);
    });
    hash.number(point.revisions.size());
    for (const auto& revision : point.revisions) {
        hash.text(revision.path);
        hash.number(revision.revision);
    }
    branch.attestation = MappingAttestation{hash.finish(), point.id, point.seq,
        allocated ? allocated->finish() : AllocationHash{}.finish()};
    const auto elapsed = std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now() - start);
    branch.repo->mappingAttestationNs.fetch_add(static_cast<uint64_t>(elapsed.count()), std::memory_order_relaxed);
}

struct RestoreEntry {
    const Entry* entry;
    Path parts;
};

static const Base* exactIndexPath(const Base& root, const Path& path) {
    auto node = &root;
    for (const auto& name : path) {
        node = indexedChild(node, name.key);
        if (!node || node->name.raw != name.raw) return nullptr;
    }
    return node;
}

static Repo::IndexKey indexKey(const std::vector<Entry>& entries, bool switching) {
    Sha256 hash;
    const char intent = switching;
    hash.add(&intent, 1);
    std::string fields;
    const auto add = [&](const Entry& entry) {
        fields.clear();
        number(fields, entry.path.size());
        number(fields, entry.object.size());
        number(fields, entry.size);
        number(fields, entry.mode);
        number(fields, entry.fileId);
        if (!switching) number(fields, entry.revision);
        hash.add(fields.data(), fields.size());
        hash.add(entry.path.data(), entry.path.size());
        hash.add(entry.object.data(), entry.object.size());
    };
    inPathOrder(entries, [](const Entry& value) -> const Entry& { return value; }, add);
    return hash.finishBytes();
}

static void verifyIndexObjects(Repo& repo, const std::vector<Entry>& entries) {
    std::map<std::string_view, uint64_t> verified;
    for (const auto& entry : entries) if (!entry.object.empty()) {
        const auto [previous, inserted] = verified.try_emplace(entry.object, entry.size);
        if (inserted) repo.objects.verify(entry.object, entry.size);
        else if (previous->second != entry.size) fail(Code::corrupt, "inconsistent workspace object lengths");
    }
}

enum class ObjectCheck { eager, onRead };

static std::shared_ptr<const Index> installIndex(Repo& repo, const std::vector<Entry>& entries,
        bool switching = false, ObjectCheck objects = ObjectCheck::eager, AllocationHash* allocated = nullptr) {
    if (entries.empty()) return {};
    const auto key = indexKey(entries, switching);
    if (const auto found = repo.indexes.find(key); found != repo.indexes.end()) {
        if (auto index = found->second.lock()) {
            if (objects == ObjectCheck::eager) verifyIndexObjects(repo, entries);
            return index;
        }
    }

    auto index = std::allocate_shared<Index>(CountedAllocator<Index>(repo.indexMemory), repo.root, repo.nextId, repo.indexMemory);
    bool reusable = true;
    std::vector<RestoreEntry> steps;
    steps.reserve(entries.size());
    std::set<std::string_view> exact;
    for (const auto& entry : entries) {
        entryType(entry, true);
        auto path = repo.names.parse(entry.path);
        if (path.empty() || !exact.insert(entry.path).second)
            fail(Code::corrupt, "invalid or duplicate workspace delta path: " + entry.path);
        if (entry.mode && (entry.fileId == 1 || entry.fileId >= Repo::identityLimit))
            fail(Code::corrupt, "invalid workspace delta file identity: " + entry.path);
        if (entry.mode && entry.fileId) {
            index->nextId = std::max(index->nextId, entry.fileId + 1);
            if (switching) repo.requireIssuedIdentity(entry.fileId);
        }
        steps.push_back({&entry, std::move(path)});
    }
    std::sort(steps.begin(), steps.end(), [](const RestoreEntry& a, const RestoreEntry& b) {
        if (!a.entry->mode != !b.entry->mode) return !a.entry->mode;
        if (a.parts.size() == b.parts.size()) return a.entry->path < b.entry->path;
        return a.entry->mode ? a.parts.size() < b.parts.size() : a.parts.size() > b.parts.size();
    });
    if (objects == ObjectCheck::eager) verifyIndexObjects(repo, entries);
    std::map<uint64_t, std::string_view> claims;
    for (const auto& step : steps) {
        const auto& entry = *step.entry;
        auto& dir = index->parent(step.parts);
        const auto& name = step.parts.back();
        const auto prev = indexedChild(&dir, name.key);
        if (!entry.mode) {
            if (!prev || prev->name.raw != name.raw) fail(Code::corrupt, "delta deletes an absent workspace path: " + entry.path);
            auto& slot = dir.children[name.key];
            slot.node.reset();
            if (!switching) slot.revision = std::max(slot.revision, entry.revision);
            continue;
        }
        if (prev && prev->name.raw != name.raw) fail(Code::invalidPath, "equivalent names in workspace delta: " + entry.path);
        auto id = entry.fileId;
        if (!id && prev && ((prev->entry.mode == directoryMode) == (entry.mode == directoryMode))) id = prev->entry.fileId;
        if (!id) {
            // A new switch identity belongs to this installation, not to
            // another branch that happens to receive the same input.
            reusable = !switching;
            id = switching ? repo.allocateIdentity() : index->nextId;
            if (allocated) allocated->add(entry.path, id);
        }
        if (id >= Repo::identityLimit) fail(Code::resource, "workspace file identity space is exhausted");
        index->nextId = std::max(index->nextId, id + 1);
        if (switching && !claims.emplace(id, entry.path).second)
            fail(Code::corrupt, "workspace delta repeats file identity: " + entry.path);
        const auto same = prev && prev->entry.fileId == id &&
            ((prev->entry.mode == directoryMode) == (entry.mode == directoryMode));
        auto& slot = dir.children[name.key];
        if (!switching) slot.revision = std::max(slot.revision, entry.revision);
        if (!same || !slot.node)
            slot.node = index->make(name, same && entry.mode == directoryMode ? prev : nullptr);
        slot.node->entry = {"", entry.object, entry.size, entry.mode, id, switching ? 0 : entry.revision};
    }
    if (switching) for (const auto& [id, path] : claims) {
        if (id < 2 || id >= repo.nextId) continue;
        const auto& base = repo.baselineIds[id - 2]->entry;
        const auto moved = exactIndexPath(index->root, repo.names.parse(path));
        if (!moved || (moved->entry.mode == directoryMode) != (base.mode == directoryMode))
            fail(Code::corrupt, "workspace delta changes the type of a baseline identity: " + std::string(path));
        if (path == base.path) continue;
        const auto original = exactIndexPath(index->root, repo.names.parse(base.path));
        if (original && original->entry.fileId == id)
            fail(Code::corrupt, "workspace delta aliases a baseline file identity: " + std::string(path));
    }

    index->namesAndNodes.resize(index->root.memory() - sizeof(Base));
    repo.indexedNodesBuilt += index->nodesBuilt;
    if (reusable) {
        if (++repo.indexInsertions % 64 == 0) {
            for (auto it = repo.indexes.begin(); it != repo.indexes.end();) {
                if (it->second.expired()) it = repo.indexes.erase(it);
                else ++it;
            }
        }
        repo.indexes[std::move(key)] = index;
    }
    return index;
}

static void setRevision(Branch& branch, const Path& parts, Ref target, uint64_t revision, uint64_t seq) {
    // Every indexed edge is already examined by diff. Only revisions on
    // otherwise unchanged baseline paths need to enter the private walk.
    if (!target.live && target.base->indexed) {
        branch.indexedRevisions[target.base] = revision;
    } else {
        const auto node = branch.lookup(parts, parts.size());
        node->revision = revision;
        Branch::changedAt(*node, seq);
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
        auto parts = target.repo->names.parse(name);
        const auto before = resolve(*previous.root, parts, true);
        const auto after = resolve(*target.root, parts, true);
        if (!before && !after) continue;
        const auto same = before && after && before.id() == after.id() && before.mode() == after.mode() &&
            before.size() == after.size() && before.object() == after.object();
        if (!same) target.namespaceRevisions[std::string(name)] = seq;
        if (after) {
            const auto revision = same ? before.revision(previous) : seq;
            if (revision) setRevision(target, parts, after, revision, seq);
        }
        if (!before || !after || before.id() != after.id() ||
            ((before.mode() == directoryMode) != (after.mode() == directoryMode))) {
            parts.pop_back();
            const auto parent = resolve(*target.root, parts, true);
            if (parent && parent.mode() == directoryMode && parent.revision(target) != seq)
                setRevision(target, parts, parent, seq, seq);
        }
    }
}

static uint64_t restore(Branch& branch, const Tail& tail, std::string_view id, bool exact, ObjectCheck objects) {
    const std::string receipt(id);
    const auto data = readManifest(branch.repo->checkpointDir, (receipt + ".checkpoint").c_str());
    const MemoryCharge charge(branch.repo->objects.buffers(), stringMemory(data));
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
    if (objects == ObjectCheck::onRead || id != tail.id) branch.repo->requireReceipt(receipt);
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
        if (branch.repo->names.parse(path).empty() || !revision || revision > seq ||
            !branch.namespaceRevisions.emplace(std::move(path), revision).second)
            fail(Code::corrupt, "invalid workspace namespace revision");
    }
    input.done();
    branch.seq = seq;
    branch.nextId = nextId;
    branch.useIndex(installIndex(*branch.repo, entries, false, objects));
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
    const auto parts = branch_->repo->names.parse(path);
    std::shared_lock guard(branch_->tree);
    branch_->active();
    const auto found = resolve(*branch_->root, parts);
    if (found.live) {
        std::lock_guard file(found.live->lock);
        return found.info(*branch_);
    }
    return found.info(*branch_);
}

Info View::stat(const Handle& handle) const {
    std::shared_lock guard(branch_->tree);
    branch_->active();
    const auto node = require(*branch_, handle.file_.get());
    std::lock_guard file(node->lock);
    return ref(node.get()).info(*branch_);
}

Info View::parent(const Handle& handle) const {
    std::shared_lock guard(branch_->tree);
    branch_->active();
    const auto node = require(*branch_, handle.file_.get());
    const auto parent = node == branch_->root ? node : node->parent.lock();
    if (!parent) fail(Code::stale, "workspace entry has no live parent");
    std::lock_guard file(parent->lock);
    return ref(parent.get()).info(*branch_);
}

std::string View::canonicalPath(const Handle& handle) const {
    std::shared_lock guard(branch_->tree);
    branch_->active();
    return livePath(*branch_, require(*branch_, handle.file_.get()));
}

void View::enumerate(const Handle& handle, std::string_view marker, uint64_t revision,
                     const std::function<bool(std::string_view, const Info&)>& emit, size_t limit) const {
    const auto key = marker.empty() ? NameKey{} : branch_->repo->names.component(marker).key;
    std::shared_lock guard(branch_->tree);
    branch_->active();
    const auto dir = require(*branch_, handle.file_.get());
    if (dir->mode != directoryMode) fail(Code::notDirectory, "workspace handle is not a directory");
    if (revision != std::numeric_limits<uint64_t>::max() && dir->revision != revision && dir->namespaceFrontier) {
        // Recursive tools can delete entries they already consumed. A
        // continuation still represents the original suffix if it is untouched.
        const auto& frontier = *dir->namespaceFrontier;
        const auto newest = key.empty() ? frontier.begin() : frontier.upper_bound(KeyView(key));
        if (newest != frontier.end() && newest->second > revision)
            fail(Code::stale, "workspace directory changed beyond the marker; restart enumeration");
    }
    if (limit) children(ref(dir.get()), key, [&](Ref child) {
        Info info;
        {
            std::unique_lock<std::mutex> file;
            if (child.live) file = std::unique_lock(child.live->lock);
            info = {{}, child.id(), child.revision(*branch_), child.size(), child.mode()};
        }
        return emit(child.name().raw, info) && --limit != 0;
    });
}

std::vector<Info> View::list(const Handle& handle, std::string_view marker, size_t limit, uint64_t revision) const {
    std::vector<Info> result;
    const auto append = [&](std::string_view name, const Info& info) {
        result.push_back({std::string(name), info.fileId, info.revision, info.size, info.mode});
        return true;
    };
    enumerate(handle, marker, revision, std::cref(append), limit);
    return result;
}

Handle View::open(std::string_view path, bool writable) const {
    const auto parts = branch_->repo->names.parse(path);
    std::unique_lock guard(branch_->tree);
    if (writable) branch_->mutableView(); else branch_->active();
    auto node = branch_->lookup(parts, parts.size());
    const Branch::Pristine release{*branch_, node};
    if (node->deleting()) fail(Code::deletePending, "workspace entry is pending deletion");
    Handle handle;
    handle.file_ = std::make_unique<OpenFile>(branch_, std::move(node), writable);
    return handle;
}

Handle View::create(std::string_view path, uint32_t mode, uint64_t allocationSize) {
    const auto parts = branch_->repo->names.parse(path);
    if (parts.empty()) fail(Code::exists, "workspace root already exists");
    if ((mode != directoryMode && mode != fileMode && mode != executableMode) || allocationSize > maxFileSize)
        fail(Code::invalidPath, "unsupported workspace create parameters");
    std::unique_lock guard(branch_->tree);
    branch_->mutableView();
    auto parent = branch_->lookup(parts, parts.size() - 1);
    const Branch::Pristine release{*branch_, parent};
    if (parent->mode != directoryMode) fail(Code::notDirectory, "workspace parent is not a directory");
    if (parent->deleting()) fail(Code::deletePending, "workspace parent is pending deletion");
    const auto& name = parts.back();
    if (branch_->hasChild(*parent, name.key)) fail(Code::exists, "workspace path already exists: " + std::string(path));
    const auto id = branch_->repo->allocateIdentity();
    auto node = std::make_shared<Node>(nullptr, name, id, mode, branch_->privateBlocks, branch_->privateNodes, branch_->repo->dirty);
    node->parent = parent;
    branch_->markPending();
    parent->children[name.key] = node;
    branch_->nextId = std::max(branch_->nextId, id + 1);
    parent->revision = branch_->update(*node, 0, 0, 0, true);
    parent->changeSlot(name.key, parent->revision);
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
        if (open.writer.load() && offset == 0 && count == node->size && count <= ioChunk) {
            open.preimage.assign(static_cast<const char*>(data), count);
            open.preimageRevision = node->revision;
            open.preimageMemory.resize(stringMemory(open.preimage));
        }
        open.anchored = true;
    } else if (length && !offset) {
        branch_->verifyEmpty(*node);
    }
    return count;
}

void View::verifyEmpty(const Handle& handle) const {
    std::shared_lock guard(branch_->tree);
    branch_->active();
    const auto node = require(*branch_, handle.file_.get());
    std::lock_guard file(node->lock);
    branch_->verifyEmpty(*node);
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
    auto& buffers = branch_->repo->objects.buffers();
    MemoryCharge mergedMemory(buffers);
    std::string merged;
    const bool reconciled = open.observed != node->revision && !append && !offset && end == node->size &&
        reconcileWhole(*branch_, open, proposal, merged, mergedMemory);
    if (!reconciled) reconcileWrite(*branch_, open, offset, end, growing || append, proposal);
    const bool wasCurrent = open.observed == node->revision;

    // Stage just the touched blocks. If an immutable source read fails, nothing has been changed.
    const auto* input = reconciled ? reinterpret_cast<const unsigned char*>(merged.data()) : static_cast<const unsigned char*>(data);
    const auto* observed = !growing && open.preimageRevision == node->revision && open.preimage.size() == node->size
        ? reinterpret_cast<const unsigned char*>(open.preimage.data()) : nullptr;
    MemoryCharge staged(buffers), removals(buffers), scratch(buffers, 2 * blockSize);
    std::map<uint64_t, Block> blocks;
    std::vector<uint64_t> remove;
    uint64_t changedFirst = end, changedLast = 0;
    static constexpr Block zeros{};
    for (auto pos = offset; pos < end;) {
        const auto index = pos / blockSize;
        const auto start = index * blockSize;
        const auto skip = static_cast<size_t>(pos % blockSize);
        const auto count = static_cast<size_t>(std::min<uint64_t>(end - pos, blockSize - skip));
        const auto visible = static_cast<size_t>(start < node->visible ? std::min<uint64_t>(blockSize, node->visible - start) : 0);
        const auto old = node->blocks.find(index);
        const bool hadBlock = old != node->blocks.end();
        Block base, copy;
        const bool needBase = !hadBlock && visible && (skip || count < visible);
        if (needBase) branch_->readBase(*node, start, base.data(), base.size());
        const auto* current = hadBlock ? old->second.data() + skip : needBase ? base.data() + skip :
            !visible ? zeros.data() + skip : nullptr;
        // An observed preimage proves which bytes changed, not that the backing
        // object can replace caller bytes without accessing its source again.
        const auto* prior = current ? current : observed ? observed + pos : nullptr;
        if (prior) {
            const auto* begin = std::mismatch(input, input + count, prior).first;
            if (begin != input + count) {
                const auto reverse = std::make_reverse_iterator(input + count);
                const auto finish = std::mismatch(reverse, std::make_reverse_iterator(begin),
                    std::make_reverse_iterator(prior + count)).first.base();
                changedFirst = std::min(changedFirst, pos + static_cast<uint64_t>(begin - input));
                changedLast = pos + static_cast<uint64_t>(finish - input);
            } else if (current) {
                pos += count;
                input += count;
                continue;
            }
        } else {
            changedFirst = std::min(changedFirst, pos);
            changedLast = pos + count;
        }
        if (count != blockSize) {
            if (hadBlock) copy = old->second;
            else if (needBase) copy = base;
            else {
                std::fill_n(copy.begin(), skip, 0);
                std::fill(copy.begin() + skip + count, copy.end(), 0);
            }
        }
        std::memcpy(copy.data() + skip, input, count);
        // A private block can be compacted against already resident, verified
        // bytes, but compaction must never make its edit read the old object.
        const bool restored = needBase ? copy == base : hadBlock &&
            std::equal(copy.begin() + visible, copy.end(), zeros.begin()) &&
            (!visible || branch_->repo->objects.cachedEquals(node->objectId(), node->objectSize, start, copy.data(), visible));
        if (restored) {
            if (hadBlock) {
                remove.push_back(index);
                removals.resize(remove.capacity() * sizeof(uint64_t));
            }
        } else {
            blocks.emplace(index, std::move(copy));
            staged.resize(blocks.size() * blockSize);
        }
        pos += count;
        input += count;
    }
    scratch.resize(0);
    open.anchored = true;
    if (blocks.empty() && remove.empty() && !growing) return length;
    branch_->markPending();
    for (const auto index : remove) node->removeBlocks(node->blocks.erase(index));
    while (!blocks.empty()) {
        auto block = blocks.extract(blocks.begin());
        const auto replaced = node->blocks.erase(block.key());
        node->blocks.insert(std::move(block));
        staged.resize(blocks.size() * blockSize);
        if (!replaced) node->addBlock();
    }
    if (growing) node->size = end;
    open.preimage.clear();
    const bool unchanged = changedFirst == end;
    const auto revision = branch_->update(*node, open.token, unchanged ? 0 : changedFirst, changedLast,
                                          growing, unchanged && !growing);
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
            node->removeBlocks(1);
        }
        node->visible = std::min(size, node->visible);
        if (!size) {
            node->object.clear();
            node->objectSize = 0;
            node->objectDetached = true;
        }
    }
    const auto old = node->size;
    node->size = size;
    open.anchored = true;
    open.preimage.clear();
    open.observed = branch_->update(*node, open.token, std::min(old, size), std::max(old, size), true);
}

void View::chmod(Handle& handle, uint32_t mode) {
    if (mode != fileMode && mode != executableMode)
        fail(Code::invalidPath, "workspace mode must be a regular or executable file");
    std::unique_lock guard(branch_->tree);
    branch_->mutableView();
    const auto node = require(*branch_, handle.file_.get());
    if (node->mode == directoryMode) fail(Code::isDirectory, "workspace handle refers to a directory");
    if (!node->linked) fail(Code::stale, "workspace file was removed or replaced");
    if (node->deleting()) fail(Code::deletePending, "workspace entry is pending deletion");
    if (node->mode == mode) return;
    auto& open = *handle.file_;
    canChangeName(open, *node);
    branch_->markPending();
    node->mode = mode;
    open.observed = branch_->update(*node, open.token, 0, 0, false, true);
    // fchmod can use a read-only descriptor; its metadata mutation is already stable.
    if (!branch_->writable.load() && branch_->writersReleased) branch_->writersReleased(*branch_);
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
    parent.revision = revision;
    parent.changeSlot(node->name.key, revision);
    parent.children.at(node->name.key).reset();
    node->linked = false;
    node->parent.reset();
}

void View::remove(const Handle& handle, std::string_view path) {
    const auto parts = branch_->repo->names.parse(path);
    if (parts.empty()) fail(Code::accessDenied, "workspace root cannot be removed");
    std::unique_lock guard(branch_->tree);
    branch_->mutableView();
    const auto node = require(*branch_, handle.file_.get());
    auto dir = branch_->lookup(parts, parts.size() - 1);
    const Branch::Pristine release{*branch_, dir};
    named(node, dir, parts.back(), *branch_);
    if (node->pendingInTree) fail(Code::deletePending, "workspace entry is pending deletion");
    validateDeletion(*handle.file_, *node);
    branch_->markPending();
    unlink(*branch_, node, *dir, handle.file_->token);
}

void View::prepareDelete(const Handle& handle, std::string_view path, bool deleteOnClose) {
    const auto parts = branch_->repo->names.parse(path);
    if (parts.empty()) fail(Code::accessDenied, "workspace root cannot be removed");
    std::unique_lock guard(branch_->tree);
    branch_->mutableView();
    const auto node = require(*branch_, handle.file_.get());
    auto dir = branch_->lookup(parts, parts.size() - 1);
    const Branch::Pristine release{*branch_, dir};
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
    const auto parts = branch_->repo->names.parse(path);
    if (parts.empty()) fail(Code::accessDenied, "workspace root cannot be removed");
    std::unique_lock guard(branch_->tree);
    branch_->mutableView();
    const auto node = require(*branch_, handle.file_.get());
    if (!node->deleting()) fail(Code::stale, "workspace deletion was not reserved");
    auto dir = branch_->lookup(parts, parts.size() - 1);
    const Branch::Pristine release{*branch_, dir};
    named(node, dir, parts.back(), *branch_);
    unlink(*branch_, node, *dir, handle.file_->token);
}

void View::rename(const Handle& handle, std::string_view from, std::string_view to, bool replace) {
    const auto& names = branch_->repo->names;
    const auto source = names.parse(from), destination = names.parse(to);
    if (source.empty() || destination.empty()) fail(Code::accessDenied, "workspace root cannot be moved or replaced");
    std::unique_lock guard(branch_->tree);
    branch_->mutableView();
    const auto node = require(*branch_, handle.file_.get());
    auto parent = branch_->lookup(source, source.size() - 1);
    const Branch::Pristine releaseParent{*branch_, parent};
    auto dest = branch_->renameDestination(destination, handle.file_->namespaceObserved);
    const Branch::Pristine releaseDestination{*branch_, dest};
    if (node->pendingInTree || dest->deleting()) fail(Code::deletePending, "workspace rename intersects a pending deletion");
    auto name = destination.back();
    if (node->mode == directoryMode && destination.size() == 1 &&
        equivalent(name.key, ompKey) && branch_->hasChild(*node, names.component("conductor").key))
        fail(Code::accessDenied, "workspace directory would move into the control-data namespace");
    named(node, parent, source.back(), *branch_);
    canChangeName(*handle.file_, *node);
    for (auto ancestor = dest; ancestor; ancestor = ancestor->parent.lock())
        if (ancestor == node) fail(Code::invalidPath, "cannot move a workspace directory into itself");
    auto existing = branch_->child(dest, name);
    const Branch::Pristine releaseExisting{*branch_, existing};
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
    parent->changeSlot(oldKey, revision);
    dest->changeSlot(node->name.key, revision);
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

static std::shared_ptr<Node> firstWriteFence(const std::shared_ptr<Node>& node) {
    if (node->writers.load() || node->deleting()) return node;
    for (const auto& [_, child] : node->children) {
        if (!child) continue;
        if (auto blocked = firstWriteFence(child)) return blocked;
    }
    return {};
}

static std::shared_ptr<Node> intersectingWriteFence(const Branch& branch, std::string_view path) {
    const auto parts = branch.repo->names.parse(path);
    auto* node = &branch.root;
    for (const auto& name : parts) {
        const auto& current = **node;
        if (current.writers.load() || current.deleting()) return *node;
        const auto child = current.children.find(name.key);
        if (child == current.children.end() || !child->second) return {};
        node = &child->second;
    }
    return firstWriteFence(*node);
}

[[noreturn]] static void rejectWriteFence(const Branch& branch, const std::shared_ptr<Node>& blocked) {
    if (!blocked) fail(Code::writersPending, "workspace has writable handles or pending deletions without a live path");
    const auto path = livePath(branch, blocked);
    fail(Code::writersPending, "workspace has writable handles or pending deletions at " + (path.empty() ? "." : path));
}

static void requireNoWriters(const Branch& branch) {
    if (!branch.writable.load()) return;
    const auto blocked = firstWriteFence(branch.root);
    if (blocked || branch.writable.load()) rejectWriteFence(branch, blocked);
}

static Checkpoint stableCapture(Branch& branch, bool publishTail, const std::vector<std::string>* paths) {
    std::unique_lock guard(branch.tree);
    branch.writableTree();
    if (!paths) requireNoWriters(branch);
    else if (branch.writable.load()) {
        for (const auto& path : *paths)
            if (auto blocked = intersectingWriteFence(branch, path)) rejectWriteFence(branch, blocked);
    }
    return fixed(branch, true, publishTail);
}

Checkpoint View::checkpoint(const std::vector<std::string>* paths) { return stableCapture(*branch_, true, paths); }
Checkpoint View::capture(const std::vector<std::string>* paths) { return stableCapture(*branch_, false, paths); }

std::optional<MappingAttestation> View::mappingAttestation() const {
    std::shared_lock tree(branch_->tree);
    std::lock_guard order(branch_->order);
    if (!branch_->currentAttestation()) return {};
    return branch_->attestation;
}

std::vector<uint64_t> View::baselineFileIds(std::string_view checkpointId, std::string_view mapping, uint64_t seq,
                                           const std::vector<std::string>& paths) const {
    std::shared_lock tree(branch_->tree);
    std::lock_guard order(branch_->order);
    if (!branch_->currentAttestation() || branch_->attestation->seq != seq ||
        branch_->attestation->checkpointId != checkpointId || branch_->attestation->mapping != mapping)
        fail(Code::stale, "workspace mapping is no longer current");
    const auto& repo = *branch_->repo;
    std::vector<uint64_t> result;
    result.reserve(paths.size());
    for (const auto& path : paths) {
        const auto* entry = exactIndexPath(repo.root, repo.names.parse(path));
        result.push_back(entry ? entry->entry.fileId : 0);
    }
    return result;
}

void View::finishRestore(std::string_view token, uint64_t generation, uint64_t seq, std::string_view checkpointId, bool abandon) {
    std::unique_lock guard(branch_->tree);
    if (token.empty() || token != branch_->restoreToken || generation != branch_->generation)
        fail(Code::staleGeneration, "workspace restore intent or generation changed");
    const auto& settlement = branch_->restoreSettlement;
    if (settlement) {
        if (settlement->seq != seq || settlement->checkpointId != checkpointId || settlement->abandoned != abandon)
            fail(Code::stale, "workspace restore was settled at a different checkpoint");
        return;
    }
    branch_->writableTree();
    if (seq != branch_->seq.load() || seq != branch_->tail.seq || checkpointId != branch_->tail.id ||
        (!abandon && (branch_->tail.dirty || !isHash(checkpointId))) ||
        branch_->writable.load())
        fail(Code::stale, "workspace restore does not match its durable, quiescent installation");
    branch_->restoreSettlement.emplace(detail::Branch::RestoreSettlement{std::string(checkpointId), seq, abandon});
    branch_->sealed = abandon;
    branch_->attestation.reset();
}

uint64_t View::sequence() const noexcept { return branch_->seq.load(); }
bool View::readOnly() const noexcept { return branch_->readonly; }
size_t View::writableHandles() const noexcept { return branch_->writable.load(); }

void View::onWritersReleased(std::function<void(View)> listener) {
    branch_->writersReleased = [listener = std::move(listener)](Branch& branch) {
        listener(View(branch.shared_from_this()));
    };
}

void View::flushReleasedWriters() noexcept {
    std::unique_lock guard(branch_->tree);
    if (branch_->retired || branch_->sealed || branch_->readonly || branch_->journalUncertain.load() ||
        branch_->writable.load() || !branch_->tail.dirty) return;
    try { fixed(*branch_, false, true); }
    catch (...) { branch_->journalUncertain = true; }
}
Usage View::usage() const {
    return {branch_->privateBlocks.load(), branch_->repo->objects.bytes(), writableHandles(),
        branch_->privateNodes.load(), branch_->repo->indexedNodesBuilt.load()};
}

Engine::Engine(std::filesystem::path objectDir, std::filesystem::path checkpointDir,
               std::string baselineId, const std::vector<Entry>& entries,
               const std::filesystem::path& projectDirectory, size_t cleanBudget)
    : views_(std::make_unique<Views>()) {
    if (!isHash(baselineId)) fail(Code::invalidPath, "invalid workspace baseline identity");
    repo_ = std::make_shared<Repo>(std::move(objectDir), checkpointDir, std::move(baselineId), projectDirectory, cleanBudget);
    for (const auto& entry : entries) repo_->insert(entry);
    repo_->baselineMemory.resize(repo_->assignIdentities(repo_->root));
    repo_->nextDynamicId = repo_->reservedThrough = repo_->readIdentityReservation();
}

bool Engine::caseSensitiveNames() const noexcept { return repo_->names.caseSensitive(); }
MemoryCounter& Engine::buffers() const noexcept { return repo_->objects.buffers(); }

CacheStats Engine::stats() const {
    auto result = repo_->objects.stats();
    result.indexBytes = repo_->indexMemory.current.load();
    result.indexPeakBytes = std::max(result.indexBytes, repo_->indexMemory.peak.load());
    result.dirtyBytes = repo_->dirty.current.load();
    result.dirtyPeakBytes = std::max(result.dirtyBytes, repo_->dirty.peak.load());
    result.mappingAttestationNs = repo_->mappingAttestationNs.load(std::memory_order_relaxed);
    return result;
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
                                       bool discardUnconfirmed, std::string_view restoreToken) {
    if (groupId.empty() || groupId.size() > 1024 || !generation || (!restoreId.empty() && !isHash(restoreId)))
        fail(Code::invalidPath, "invalid workspace view identity");
    std::lock_guard guard(views_->lock);
    auto& slot = views_->groups[std::string(groupId)];
    const auto old = slot;
    std::unique_lock<std::shared_mutex> oldTree;
    if (old) {
        if (discardUnconfirmed) fail(Code::staleGeneration, "workspace provider must close before discarding an uncertain tail");
        oldTree = std::unique_lock(old->branch_->tree);
        old->branch_->active();
        if (old->branch_->restoreHeld() && generation != old->branch_->generation)
            fail(Code::staleGeneration, "workspace restore must be settled before replacing its generation");
        if (generation == old->branch_->generation &&
            (restoreId.empty() || restoreId == old->branch_->restoreId ||
             (!old->branch_->tail.dirty && restoreId == old->branch_->tail.id))) {
            if (!restoreToken.empty() && restoreToken != old->branch_->restoreToken)
                fail(Code::staleGeneration, "workspace restore intent changed");
            return old;
        }
    }
    auto branch = std::make_shared<Branch>(repo_, groupId, generation, restoreId, restoreToken);
    if (!old) branch->lease = lockJournal(repo_->checkpointDir, branch->tailPath);
    const auto tail = repo_->loadTail(branch->tailPath);
    if (generation <= tail.generation) fail(Code::staleGeneration, "workspace view requires a new generation");
    if (!tail.generation && !restoreId.empty())
        fail(Code::corrupt, "checkpoint lacks its workspace tail journal: " + std::string(restoreId));
    const bool uncertain = tail.dirty || tail.id != restoreId;
    if (uncertain && !discardUnconfirmed)
        fail(Code::unconfirmed, "workspace group " + std::string(groupId) + " has an " +
            (tail.dirty ? "unflushed tail after " : "unconfirmed or mismatched durable checkpoint ") +
            (tail.id.empty() ? "the baseline" : tail.id) + " at sequence " + std::to_string(tail.seq));
    const auto certified = !restoreToken.empty() && !discardUnconfirmed && !uncertain && (!tail.generation || !restoreId.empty());
    const auto objects = certified ? ObjectCheck::onRead : ObjectCheck::eager;
    const auto seq = restoreId.empty() ? 0 : restore(*branch, tail, restoreId, !uncertain, objects);
    if (uncertain) repo_->archiveTail(tail, groupId, generation, restoreId);
    branch->tail = Tail{generation, seq, std::string(restoreId), false};
    if (certified) {
        auto point = fixed(*branch, true, false);
        attestMapping(*branch, point);
        if (restoreId.empty()) {
            repo_->recordReceipt(point.id);
            branch->publishedReceipt = point.id;
            branch->tail.id = std::move(point.id);
        }
    }
    auto view = std::shared_ptr<View>(new View(branch));
    if (old) old->branch_->publishTail(branch->tail);
    else branch->publishTail(branch->tail);
    if (old) {
        view->branch_->lease = std::move(old->branch_->lease);
        old->branch_->retired = true;
    }
    slot = view;
    return view;
}

std::pair<std::shared_ptr<View>, Checkpoint> Engine::switchView(std::string_view groupId, uint64_t generation,
        uint64_t expectedSeq, const std::vector<Entry>& changes, std::string_view restoreToken) {
    std::lock_guard guard(views_->lock);
    const auto slot = views_->groups.find(groupId);
    if (slot == views_->groups.end()) fail(Code::notFound, "no mounted workspace matches this group");
    const auto previous = slot->second->branch_;
    if (previous->generation != generation) fail(Code::staleGeneration, "workspace generation changed");
    if (expectedSeq >= (uint64_t(1) << 53) - 1) fail(Code::resource, "workspace sequence space is exhausted");

    const auto check = [&] {
        previous->writableTree();
        if ((!restoreToken.empty() || previous->restoreHeld()) &&
            (!previous->restoreHeld() || previous->restoreToken != restoreToken))
            fail(Code::staleGeneration, "workspace restore intent changed before the switch");
        if (previous->seq.load() != expectedSeq) fail(Code::stale, "workspace sequence advanced before the switch");
        requireNoWriters(*previous);
    };
    bool certified = false;
    {
        std::shared_lock checkTree(previous->tree);
        check();
        if (!restoreToken.empty()) {
            std::lock_guard order(previous->order);
            certified = previous->currentAttestation();
        }
    }
    std::optional<AllocationHash> allocated;
    if (certified) allocated.emplace();
    auto next = std::make_shared<Branch>(repo_, groupId, generation, previous->restoreId, restoreToken);
    next->writersReleased = previous->writersReleased;
    next->seq = expectedSeq + 1;
    next->useIndex(installIndex(*repo_, changes, true, certified ? ObjectCheck::onRead : ObjectCheck::eager,
        allocated ? &*allocated : nullptr));
    auto view = std::shared_ptr<View>(new View(next));

    std::unique_lock fence(previous->tree);
    check();
    if (certified && !previous->currentAttestation())
        fail(Code::stale, "workspace mapping is no longer current before the switch");
    next->nextId = std::max(next->nextId, previous->nextId);
    inheritRevisions(*next, *previous, changes);
    auto receipt = fixed(*next, true, false);
    if (certified) attestMapping(*next, receipt, &*allocated);
    next->tail = Tail{generation, receipt.seq, receipt.id, false};
    next->publishedReceipt = receipt.id;
    repo_->recordReceipt(receipt.id);
    previous->publishTail(next->tail);
    // No fallible work between publishing the journal and the new live view.
    next->lease = std::move(previous->lease);
    previous->sealed = true;
    slot->second = view;
    return {std::move(view), std::move(receipt)};
}

std::shared_ptr<View> Engine::openSnapshot(std::string_view id, const std::vector<Entry>& changes) {
    if (id.empty()) fail(Code::invalidPath, "snapshot identity cannot be empty");
    std::lock_guard guard(views_->lock);
    auto branch = std::make_shared<Branch>(repo_, id, 0, std::string_view{});
    branch->useIndex(installIndex(*repo_, changes));
    return std::shared_ptr<View>(new View(std::move(branch)));
}

} // namespace workspace
