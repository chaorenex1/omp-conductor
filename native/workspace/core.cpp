 #include "core-storage.hpp"
 #include "core-budget.hpp"
 #include "core-names.hpp"
 #include "core-ignore.hpp"
 #include "core-temporary.hpp"
 #include "core-sharing.hpp"

 #ifdef OMP_WORKSPACE_BUDGET_TEST
 #include "../../tests/core-budget-test.hpp"
 #endif

#include <chrono>
#include <cstring>
#include <deque>
#include <set>
#include <shared_mutex>
#include <thread>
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

} // namespace workspace::detail

#include "core-dir-page.hpp"

namespace workspace::detail {

template<class T>
static size_t ownedText(const T&) { return 0; }
template<class Char>
static size_t ownedText(const std::basic_string<Char>& value) { return stringMemory(value); }
static size_t ownedText(const Entry& entry) { return stringMemory(entry.path) + stringMemory(entry.object); }

struct DurableEntry : Entry {
    uint64_t observed = 0;
    explicit DurableEntry(Entry entry) : Entry(std::move(entry)) {}
};
static size_t ownedText(const DurableEntry& entry) { return ownedText(static_cast<const Entry&>(entry)); }

struct DurableRevision {
    uint64_t revision = 0, observed = 0;
    DurableRevision() = default;
    DurableRevision(uint64_t revision) : revision(revision) {}
};

// Preserve native map ordering while counting both allocator-requested nodes
// and the variable-length storage behind their actual retained keys/entries.
template<class K, class V, class Less>
class ResidentMap {
    using Map = std::map<K, V, Less, CountedAllocator<std::pair<const K, V>>>;
    MemoryCounter& memory;
    size_t strings = 0;
    Map values;

    template<class Item>
    static size_t text(const Item& item) { return ownedText(item.first) + ownedText(item.second); }
public:
    using iterator = typename Map::iterator;
    using const_iterator = typename Map::const_iterator;
    using mapped_type = V;

    explicit ResidentMap(MemoryCounter& memory) : memory(memory), values(typename Map::allocator_type(memory)) {}
    ResidentMap(const ResidentMap&) = delete;
    ResidentMap& operator=(const ResidentMap&) = delete;
    ~ResidentMap() { values.clear(); memory.subtract(strings); }
    iterator begin() { return values.begin(); }
    iterator end() { return values.end(); }
    const_iterator begin() const { return values.begin(); }
    const_iterator end() const { return values.end(); }
    bool empty() const { return values.empty(); }
    size_t size() const { return values.size(); }

    template<class Key> auto find(const Key& key) { return values.find(key); }
    template<class Key> auto find(const Key& key) const { return values.find(key); }
    template<class Key> auto count(const Key& key) const { return values.count(key); }
    template<class Key> auto lower_bound(const Key& key) { return values.lower_bound(key); }
    template<class Key> auto lower_bound(const Key& key) const { return values.lower_bound(key); }
    template<class Key> auto upper_bound(const Key& key) const { return values.upper_bound(key); }
    V& at(const K& key) { return values.at(key); }
    const V& at(const K& key) const { return values.at(key); }

    template<class Key, class... Args>
    auto try_emplace(Key&& key, Args&&... args) {
        const auto result = values.try_emplace(std::forward<Key>(key), std::forward<Args>(args)...);
        if (result.second) {
            const auto bytes = text(*result.first);
            strings += bytes;
            memory.add(bytes);
        }
        return result;
    }
    template<class Key, class... Args> auto emplace(Key&& key, Args&&... args) {
        return try_emplace(std::forward<Key>(key), std::forward<Args>(args)...);
    }
    template<class Key> V& operator[](Key&& key) { return try_emplace(std::forward<Key>(key)).first->second; }
    template<class Value> auto insert_or_assign(const K& key, Value&& value) {
        const auto result = try_emplace(key, std::forward<Value>(value));
        if (!result.second) {
            auto& stored = result.first->second;
            const auto before = ownedText(stored);
            stored = std::forward<Value>(value);
            const auto after = ownedText(stored);
            strings = strings - before + after;
            if (after > before) memory.add(after - before);
            else memory.subtract(before - after);
        }
        return result;
    }
    iterator erase(iterator at) {
        const auto bytes = text(*at);
        const auto next = values.erase(at);
        strings -= bytes;
        memory.subtract(bytes);
        return next;
    }
    iterator erase(iterator first, iterator last) {
        size_t bytes = 0;
        while (first != last) {
            bytes += text(*first);
            first = values.erase(first);
        }
        strings -= bytes;
        memory.subtract(bytes);
        return last;
    }
    void erase(const K& key) {
        const auto at = values.find(key);
        if (at != values.end()) erase(at);
    }
    void merge(ResidentMap& other) {
        values.merge(other.values);
        assert(other.values.empty());
        strings += std::exchange(other.strings, 0);
    }
};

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

struct IndexLineage {
    using Revisions = std::unordered_map<const Base*, uint64_t, std::hash<const Base*>, std::equal_to<const Base*>,
        CountedAllocator<std::pair<const Base* const, uint64_t>>>;
    std::shared_ptr<const Index> index;
    Revisions revisions;

    explicit IndexLineage(MemoryCounter& memory) : revisions(Revisions::allocator_type(memory)) {}
    uint64_t revision(const Base& node) const {
        if (const auto at = revisions.find(&node); at != revisions.end()) return at->second;
        return node.entry.revision;
    }
};

struct Mutation {
    uint64_t revision, writer, first, last;
    bool structural, metadata;
};
using Block = std::array<unsigned char, blockSize>;
struct TemporaryReadError : Error { using Error::Error; };
struct ScratchBusy : Error {
    ScratchBusy() : Error(Code::resource, "workspace private I/O buffers are busy; retry the operation") {}
};

static void checkWriteCancelled(const std::atomic_bool* cancelled) {
    if (cancelled && cancelled->load(std::memory_order_relaxed)) fail(Code::cancelled, "workspace write was cancelled");
}

static bool reserveBytes(MemoryCounter& counter, size_t limit, size_t bytes) {
    auto used = counter.current.load(std::memory_order_relaxed);
    while (bytes <= limit - used) {
        if (counter.current.compare_exchange_weak(used, used + bytes, std::memory_order_relaxed)) {
            auto peak = counter.peak.load(std::memory_order_relaxed);
            while (peak < used + bytes && !counter.peak.compare_exchange_weak(peak, used + bytes, std::memory_order_relaxed)) {}
            return true;
        }
    }
    return false;
}

struct PrivateStorage {
    static constexpr size_t residentBudget = 8 * 1024 * 1024;
    static constexpr size_t bufferBudget = 1024 * 1024;
    static constexpr size_t extentLimit = 256 * 1024;
    Budget& budget;
    MemoryCounter resident, buffers, ordinaryBuffers, metadata, payloadBytes;
    TemporaryPool pool;

    struct Scratch {
        PrivateStorage& storage;
        const size_t size;
        const bool ordinary;
        Budget::Ticket held;
        bool active = false;
        Scratch(PrivateStorage& storage, Budget::Ticket ticket, bool ordinary = true)
            : storage(storage), size(ticket.bytes()), ordinary(ordinary), held(std::move(ticket)) {
            if (ordinary && !reserveBytes(storage.ordinaryBuffers, bufferBudget, size)) throw ScratchBusy{};
        }
        static Budget::Ticket reserve(PrivateStorage& storage, size_t size, bool completion) {
            auto ticket = completion ? storage.budget.reserveCompletion(size) : storage.budget.tryReserve(BudgetClass::io, size);
            if (!ticket) throw ScratchBusy{};
            return ticket;
        }
        Scratch(PrivateStorage& storage, size_t size, bool completion = false)
            : Scratch(storage, reserve(storage, size, completion), !completion) {}
        void pin() noexcept {
            held.commit();
            held.setPinned(true);
            storage.buffers.add(size);
            active = true;
        }
        ~Scratch() {
            if (active) storage.buffers.subtract(size);
            if (ordinary) storage.ordinaryBuffers.subtract(size);
        }
    };

    struct Payload;
    using Range = std::shared_ptr<const Payload>;
    using Lru = std::list<std::weak_ptr<Payload>, CountedAllocator<std::weak_ptr<Payload>>>;
    struct Payload {
        PrivateStorage& owner;
        const size_t size;
        Budget::Ticket held;
        std::unique_ptr<unsigned char[]> bytes;
        TemporaryPool::Range disk;
        Lru::iterator position;
        bool reserved = false, listed = false, accounted = false;

        Payload(PrivateStorage& owner, size_t size) : owner(owner), size(size) {}
        ~Payload() {
            if (listed) {
                std::lock_guard guard(owner.lock);
                owner.cold.erase(position);
            }
            if (reserved) {
                bytes.reset();
                owner.resident.subtract(size);
            }
            if (accounted) {
                disk.reset();
                owner.payloadBytes.subtract(size);
            }
        }
    };

    PrivateStorage(Budget& budget, MemoryCounter& aggregate, std::initializer_list<std::filesystem::path> excluded)
        : budget(budget), metadata(&aggregate), pool(excluded) {}

    Range store(const void* data, size_t size, const std::atomic_bool* cancelled) {
        checkWriteCancelled(cancelled);
        auto payload = std::allocate_shared<Payload>(CountedAllocator<Payload>(metadata), *this, size);
        const auto reserve = [&] {
            auto ticket = budget.tryReserve(BudgetClass::privatePayload, size);
            if (!ticket || !reserveBytes(resident, residentBudget, size)) return false;
            payload->held = std::move(ticket);
            payload->reserved = true;
            return true;
        };
        // Large writes bypass the hot set. Do not churn it while a queued
        // operation has priority to the shared ledger.
        if (reserve() || (size < ioChunk && resident.current.load(std::memory_order_relaxed) > residentBudget - size &&
                          spillOne(cancelled) && reserve())) {
            payload->bytes.reset(new unsigned char[size]);
            payloadBytes.add(size);
            payload->accounted = true;
            payload->held.commit();
            std::memcpy(payload->bytes.get(), data, size);
            std::lock_guard guard(lock);
            payload->position = cold.emplace(cold.end(), payload);
            payload->listed = true;
        } else {
            payload->disk = storeDisk(data, size, cancelled);
            payloadBytes.add(size);
            payload->accounted = true;
        }
        return payload;
    }

    bool readResident(const Range& range, size_t offset, void* data, size_t length) {
        std::lock_guard guard(lock);
        if (!range->bytes) return false;
        std::memcpy(data, range->bytes.get() + offset, length);
        if (range->listed) cold.splice(cold.end(), cold, range->position);
        return true;
    }

    void read(const Range& range, size_t offset, void* data, size_t length, const std::atomic_bool* cancelled = nullptr) {
        if (readResident(range, offset, data, length)) return;
        try {
            pool.read(range->disk, offset, data, length, cancelled);
        } catch (const Error& error) {
            if (error.code == Code::io || error.code == Code::corrupt) throw TemporaryReadError(error.code, error.what());
            throw;
        }
    }

private:
    std::mutex lock;
    Lru cold{Lru::allocator_type(metadata)};

    TemporaryPool::Range storeDisk(const void* data, size_t size, const std::atomic_bool* cancelled) {
        Scratch scratch(*this, sizeof(TemporaryPool::VerificationBuffer), true);
        TemporaryPool::VerificationBuffer verify;
        scratch.pin();
        return pool.store(data, size, verify, cancelled);
    }

    bool spillOne(const std::atomic_bool* cancelled) {
        std::shared_ptr<Payload> victim;
        Lru detached{Lru::allocator_type(metadata)};
        {
            std::lock_guard guard(lock);
            for (auto at = cold.begin(); at != cold.end(); ++at) {
                victim = at->lock();
                if (!victim) continue;
                detached.splice(detached.end(), cold, at);
                victim->listed = false;
                break;
            }
        }
        if (!victim) return false;
        try {
            auto disk = storeDisk(victim->bytes.get(), victim->size, cancelled);
            std::lock_guard guard(lock);
            victim->disk = std::move(disk);
            victim->bytes.reset();
            victim->held.reset();
            victim->reserved = false;
            resident.subtract(victim->size);
        } catch (...) {
            std::lock_guard guard(lock);
            cold.splice(cold.begin(), detached, victim->position);
            victim->listed = true;
            throw;
        }
        return true;
    }
};

struct Slice {
    uint64_t end;
    size_t skip;
    PrivateStorage::Range backing;
};
using Ranges = std::map<uint64_t, Slice, std::less<>, CountedAllocator<std::pair<const uint64_t, Slice>>>;

static Ranges::const_iterator firstRange(const Ranges& ranges, uint64_t offset) {
    auto at = ranges.upper_bound(offset);
    if (at != ranges.begin()) {
        const auto before = std::prev(at);
        if (before->second.end > offset) return before;
    }
    return at;
}

static size_t coveredBlocks(uint64_t start, uint64_t end) {
    return static_cast<size_t>((end - start + blockSize - 1) / blockSize);
}

template<class T>
struct FrozenAllocator {
    using value_type = T;
    MemoryCounter* metadata;
    Budget* budget;
    FrozenAllocator(MemoryCounter& metadata, Budget* budget) noexcept : metadata(&metadata), budget(budget) {}
    template<class U> FrozenAllocator(const FrozenAllocator<U>& other) noexcept : metadata(other.metadata), budget(other.budget) {}
    template<class U> bool operator==(const FrozenAllocator<U>& other) const noexcept {
        return metadata == other.metadata && budget == other.budget;
    }
    template<class U> bool operator!=(const FrozenAllocator<U>& other) const noexcept { return !(*this == other); }
    T* allocate(size_t count) {
        if (!budget) return CountedAllocator<T>(*metadata).allocate(count);
        return BudgetAllocator<T>(*budget, BudgetClass::io, nullptr, complete(count)).allocate(count);
    }
    void deallocate(T* data, size_t count) {
        if (budget) BudgetAllocator<T>(*budget, BudgetClass::io, nullptr, complete(count)).deallocate(data, count);
        else CountedAllocator<T>(*metadata).deallocate(data, count);
    }
    // Read and repair operations can finish their small working windows
    // even with a blocked bulk admission. Larger snapshots use normal I/O.
    bool complete(size_t count) const noexcept { return count <= 1024 / sizeof(T); }
};

struct FrozenFile {
    Budget* budget;
    Budget::Ticket objectMemory;
    std::string object;
    uint64_t size = 0, objectSize = 0, visible = 0;
    struct Range {
        uint64_t start;
        Slice slice;
    };
    class Slices {
        Range single_{};
        bool hasSingle_ = false;
        using Vector = std::vector<Range, FrozenAllocator<Range>>;
        Vector many_;
    public:
        explicit Slices(MemoryCounter& metadata, Budget* budget) : many_(Vector::allocator_type(metadata, budget)) {}
        bool empty() const { return !hasSingle_ && many_.empty(); }
        const Range* begin() const { return many_.empty() ? &single_ : many_.data(); }
        const Range* end() const { return begin() + (many_.empty() ? size_t(hasSingle_) : many_.size()); }
        void reserve(size_t count) { if (count > 1) many_.reserve(count); }
        void push_back(Range range) {
            if (empty()) {
                single_ = std::move(range);
                hasSingle_ = true;
                return;
            }
            if (hasSingle_) {
                many_.reserve(2);
                many_.push_back(std::move(single_));
                hasSingle_ = false;
            }
            many_.push_back(std::move(range));
        }
    };
    Slices ranges;
    explicit FrozenFile(MemoryCounter& metadata, Budget* budget = nullptr) : budget(budget), ranges(metadata, budget) {}

    void setObject(std::string_view digest) {
        if (budget && digest.size() > object.capacity()) {
            const auto allocation = 2 * (digest.size() + 1) + 32;
            auto held = budget->tryReserve(BudgetClass::io, allocation);
            if (!held) held = budget->reserveCompletion(allocation);
            object.assign(digest);
            held.shrinkTo(stringMemory(object));
            held.commit();
            objectMemory = std::move(held);
        } else object.assign(digest);
    }
 };

static auto firstSlice(const FrozenFile::Slices& ranges, uint64_t offset) {
    return std::lower_bound(ranges.begin(), ranges.end(), offset,
        [](const auto& item, uint64_t pos) { return item.slice.end <= pos; });
}

static bool needsSource(const FrozenFile& file) {
    uint64_t covered = 0;
    for (const auto& range : file.ranges) {
        if (covered >= file.visible || range.start > covered) break;
        covered = range.slice.end;
    }
    return covered < file.visible;
}

struct SharedBody {
    FrozenFile file;
    const size_t blocks;
    MemoryCharge sourceMemory;
    mutable WeakBodyIndex<SharedBody>::Registration registration;

    SharedBody(FrozenFile file, size_t blocks, MemoryCounter& memory)
        : file(std::move(file)), blocks(blocks), sourceMemory(memory, stringMemory(this->file.object)) {}

    // Gaps beyond the immutable source contain zeros, even at enormous offsets.
    uint64_t nextData(uint64_t offset) const {
        if (offset < file.visible) return offset;
        const auto at = firstSlice(file.ranges, offset);
        return at == file.ranges.end() ? file.size : std::max(offset, at->start);
    }
};

// A live file and its already frozen pages refer to the same version slot.
// Only its byte-identical backing may be replaced; an edit detaches instead.
// Slots that can be sealed belong to one tree; carried slots are already sealed.
struct BodyVersion {
    std::shared_ptr<const SharedBody> backing;
    explicit BodyVersion(std::shared_ptr<const SharedBody> body) : backing(std::move(body)) {}
};

struct FrozenNode : std::enable_shared_from_this<FrozenNode> {
    const Base* base;
    const std::shared_ptr<const IndexLineage> lineage;
    const Name name;
    const uint64_t id, revision, subtreeRevision, eligibilityRevision;
    const uint32_t mode;
    const bool readOnlyAttribute;
    MemoryCharge strings;
    FrozenFile file;
    const DirectoryPage::Ptr children;
    const std::shared_ptr<BodyVersion> body;

    FrozenNode(const Base* base, std::shared_ptr<const IndexLineage> lineage, const Name& name, uint64_t id, uint64_t revision,
               uint64_t subtreeRevision, uint64_t eligibilityRevision, uint32_t mode, FrozenFile file,
               DirectoryPage::Ptr children, MemoryCounter& memory, std::shared_ptr<BodyVersion> body = {},
               bool readOnlyAttribute = false)
        : base(base), lineage(std::move(lineage)), name(name), id(id), revision(revision), subtreeRevision(subtreeRevision),
          eligibilityRevision(eligibilityRevision), mode(mode), readOnlyAttribute(readOnlyAttribute),
          strings(memory, stringMemory(this->name.raw) + stringMemory(this->name.key) + stringMemory(file.object)),
          file(std::move(file)), children(std::move(children)), body(std::move(body)) {}

    const FrozenFile& backing() const { return body ? body->backing->file : file; }
 };

struct Node : std::enable_shared_from_this<Node> {
    const Base* base;
    std::shared_ptr<const IndexLineage> lineage;
    bool materializedFromPage = false;
    Name name;
    const uint64_t id;
    uint32_t mode;
    std::weak_ptr<Node> parent;
    bool linked = true, deleteDisposition = false, objectDetached = false, readOnlyAttribute = false;
    uint64_t deleteOnCloseOwner = 0;
    size_t pendingInTree = 0;
    std::atomic_size_t writers{0};
    uint64_t size = 0, revision = 0, subtreeRevision = 0, eligibilityRevision = 0;
    std::string object;
    uint64_t objectSize = 0, visible = 0;
    Ranges ranges;
    std::shared_ptr<BodyVersion> body;
    size_t rangeBlocks = 0;
    // Intrusive pending list: a linked, pending node cannot be pruned.
    Node** pendingLink = nullptr;
    Node* pendingNext = nullptr;
    uint64_t representation = 0;
    using History = std::deque<Mutation, CountedAllocator<Mutation>>;
    std::optional<History> history;
    uint64_t truncatedHistory = 0;
    using Children = ResidentMap<NameKey, std::shared_ptr<Node>, Names>;
    Children children;
    // Entries combine dirty descendants with each slot's last namespace change.
    using Changes = ResidentMap<NameKey, uint64_t, Names>;
    Changes changed;
     // Attached pages are immutable; live descendants are only materialized
     // on open. The cached image additionally contains this view's edits.
     FrozenNodePtr attached, image;
     std::set<KeyView, Names, CountedAllocator<KeyView>> imageChanges;
     // Keys borrow stable slots in changed. From left to right, revisions
    // decrease: a later revision at a higher key dominates every lower key.
    using NamespaceFrontier = std::map<KeyView, uint64_t, Names, CountedAllocator<std::pair<const KeyView, uint64_t>>>;
    std::optional<NamespaceFrontier> namespaceFrontier;
    mutable std::mutex lock;
    MemoryCounter& nodeMemory;
    MemoryCharge strings;
    std::atomic_size_t& blockCount;
    std::atomic_size_t& nodeCount;

    Node(const Base* source, Name pathName, uint64_t fileId, uint32_t type, std::atomic_size_t& blockCount,
         std::atomic_size_t& nodeCount, MemoryCounter& rangeMemory, MemoryCounter& nodeMemory)
        : base(source), name(std::move(pathName)), id(fileId), mode(type), ranges(Ranges::allocator_type(rangeMemory)),
          children(nodeMemory), changed(nodeMemory),
          imageChanges(CountedAllocator<KeyView>(nodeMemory)), nodeMemory(nodeMemory),
          strings(nodeMemory, stringMemory(name.raw) + stringMemory(name.key)),
          blockCount(blockCount), nodeCount(nodeCount) {
        if (base) size = visible = objectSize = base->entry.size;
        ++nodeCount;
    }
    ~Node() { blockCount -= rangeBlocks; --nodeCount; }
    void countRanges(size_t count) noexcept {
        if (count > rangeBlocks) blockCount += count - rangeBlocks;
        else if (count < rangeBlocks) blockCount -= rangeBlocks - count;
        rangeBlocks = count;
    }
    void clearRanges() noexcept {
        countRanges(0);
        ranges.clear();
        body.reset();
    }
    FrozenFile freeze(uint64_t first, uint64_t last, Budget* budget = nullptr) const {
        FrozenFile frozen(*ranges.get_allocator().counter, budget);
        frozen.size = size;
        if (body) {
            const auto& source = body->backing->file;
            frozen.objectSize = source.objectSize;
            frozen.visible = source.visible;
            if (first < source.visible || (!size && !source.objectSize)) frozen.setObject(source.object);
            for (auto at = firstSlice(source.ranges, first); at != source.ranges.end() && at->start < last; ++at)
                frozen.ranges.push_back(*at);
        } else {
            frozen.objectSize = objectSize;
            frozen.visible = visible;
            if (first < visible || (!size && !objectSize)) frozen.setObject(objectId());
            if (!budget && first == 0 && last == size) frozen.ranges.reserve(ranges.size());
            for (auto at = firstRange(ranges, first); at != ranges.end() && at->first < last; ++at)
                frozen.ranges.push_back({at->first, at->second});
        }
        return frozen;
    }
    void freezeBody() {
        if (body || ranges.empty()) return;
        auto frozen = freeze(0, size);
        if (!needsSource(frozen)) {
            // Coverage, not the old object's identity, supplies these bytes.
            frozen.visible = frozen.objectSize = 0;
            std::string{}.swap(frozen.object);
        }
        auto& memory = *ranges.get_allocator().counter;
        auto backing = std::allocate_shared<SharedBody>(CountedAllocator<SharedBody>(memory), std::move(frozen),
            rangeBlocks, memory);
        body = std::allocate_shared<BodyVersion>(CountedAllocator<BodyVersion>(memory), std::move(backing));
        ranges.clear();
        ++representation;
    }
    const std::string& objectId() const {
        return body ? body->backing->file.object : object.empty() && base && !objectDetached ? base->entry.object : object;
    }
    bool deleting() const { return deleteDisposition || deleteOnCloseOwner; }

     void prepareSlot(const NameKey& key) {
         const auto slot = changed.try_emplace(key, 0).first;
         if (image) imageChanges.emplace(slot->first);
     }

     void changeSlot(const NameKey& key, uint64_t at) {
         const auto slot = changed.insert_or_assign(key, at).first;
         const KeyView storedKey = slot->first;
         if (image) imageChanges.emplace(storedKey);
        if (!namespaceFrontier) namespaceFrontier.emplace(NamespaceFrontier::allocator_type(nodeMemory));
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
class ChargedText {
    Budget& budget_;
    Budget::Ticket held_;
public:
    explicit ChargedText(Budget& budget)
        : budget_(budget), held_(budget.reserveNow(BudgetClass::io, 0)) { held_.commit(); }

    template<class Fill>
    std::string make(size_t size, Fill fill) {
        const auto inlineCapacity = std::string{}.capacity();
        // std::string constructors may round capacity (e.g. MSVC's size
        // masks). Charge before allocation, then keep only the actual heap.
        auto ticket = budget_.reserveNow(BudgetClass::io, size > inlineCapacity ? 2 * (size + 1) + 32 : 0);
        std::string text(size, '\0');
        if (size) fill(text.data(), size);
        ticket.shrinkTo(stringMemory(text));
        ticket.commit();
        held_.absorb(std::move(ticket));
        return text;
    }

    std::string copy(std::string_view source) {
        return make(source.size(), [&](char* output, size_t n) { std::memcpy(output, source.data(), n); });
    }

    Budget::Ticket take() { return std::move(held_); }
};

struct NamespaceMove {
    MemoryCharge strings;
    const std::string from, to;
    NamespaceMove(MemoryCounter& memory, std::string_view from, std::string_view to)
        : strings(memory), from(from), to(to) { strings.resize(stringMemory(this->from) + stringMemory(this->to)); }
};
struct NamespaceChange {
    uint64_t revision;
    uint32_t mode;
    bool suppressed;
    std::shared_ptr<const NamespaceMove> relocation;

    NamespaceChange(uint64_t revision = 0, uint32_t mode = 0, bool suppressed = false,
                    std::shared_ptr<const NamespaceMove> relocation = {})
        : revision(revision), mode(mode), suppressed(suppressed), relocation(std::move(relocation)) {}
};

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
static void inPathOrder(Budget& budget, const Range& entries, Identity entry, Emit emit) {
    const auto earlier = [&](const auto& a, const auto& b) { return entry(a).path < entry(b).path; };
    if (std::is_sorted(entries.begin(), entries.end(), earlier)) {
        for (const auto& value : entries) emit(value);
        return;
    }
    using Slot = const typename Range::value_type*;
    std::vector<Slot, BudgetAllocator<Slot>> ordered{BudgetAllocator<Slot>(budget, BudgetClass::io)};
    ordered.reserve(entries.size());
    for (const auto& value : entries) ordered.push_back(&value);
    std::sort(ordered.begin(), ordered.end(), [&](Slot a, Slot b) { return earlier(*a, *b); });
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
    const std::shared_ptr<Budget> budget;
    MemoryCounter nonEvictable;
    MemoryCounter indexMemory{&nonEvictable};
    MemoryCharge baselineMemory{indexMemory};
    Objects objects;
    PrivateStorage temporary;
    MemoryCounter pendingBodies, sealingBodies;
    WeakBodyIndex<SharedBody> sharedBodies{nonEvictable};
    using ShareClock = std::chrono::steady_clock;
    using ShareDelay = std::chrono::milliseconds;
    struct ShareTask {
        std::weak_ptr<Branch> branch;
        ShareDelay delay;
    };
    using ShareQueue = std::multimap<ShareClock::time_point, ShareTask, std::less<>,
        CountedAllocator<std::pair<const ShareClock::time_point, ShareTask>>>;
    std::mutex sharingLock;
    std::condition_variable sharingReady;
    ShareQueue sharingQueue{ShareQueue::allocator_type(nonEvictable)};
    std::atomic_bool sharingStopped{false};
    std::thread sharingThread;

    void scheduleSharing(const std::shared_ptr<Branch>& branch, ShareDelay delay = {});
    void runSharing();
    void stopSharing();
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
    MemoryCounter liveMemory{&nonEvictable};
     enum Pass { scan, collect, diff, namespacePass, move, collision, carry, passCount };
     std::array<std::atomic_uint64_t, passCount> directoryVisits{};
     std::atomic_uint64_t directoryNodesBuilt{0}, directoryNodeBytes{0};
     mutable std::mutex sampleLock;
     std::array<std::string, passCount> visitSamples;
     std::array<uint64_t, passCount> visitSampleSeq{};
 
     void visit(Pass pass) { directoryVisits[pass].fetch_add(1, std::memory_order_relaxed); }
     void pruned(Pass pass, std::string_view path) {
         std::lock_guard guard(sampleLock);
         if (path.size() > 512) return;
        visitSamples[pass].assign(path);
         ++visitSampleSeq[pass];
     }
    static constexpr uint64_t firstDynamicId = uint64_t(1) << 32;
    static constexpr uint64_t identityLimit = uint64_t(1) << identityBits;
    std::mutex identityLock;
    uint64_t nextDynamicId = 0, reservedThrough = 0;

    Repo(std::filesystem::path objectDir, const std::filesystem::path& checkpointDir, std::string baselineId,
         const std::filesystem::path& projectDirectory, size_t cleanBudget, std::shared_ptr<Budget> shared,
         GitDeltaGrant grant, GitDeltaGrantCharge* decodedGrantCharge)
        : names(projectDirectory.empty() ? checkpointDir.parent_path() : projectDirectory), budget(std::move(shared)),
          objects(objectDir, cleanBudget, budget.get(), std::move(grant), decodedGrantCharge),
          temporary(*budget, nonEvictable, {projectDirectory, objectDir, checkpointDir, checkpointDir.parent_path()}),
          checkpointDir(checkpointDir, true), baselineId(std::move(baselineId)) {}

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
            inPathOrder(*budget, baselineIds, [](const Base* value) -> const Entry& { return value->entry; },
                [&](const Base* value) { hash.entry(value->entry); });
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
        const auto file = openData(checkpointDir, "identities.next", true);
        if (!file) return firstDynamicId;
        const auto data = smallManifest(file, 6 + 8 + 64);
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

    static std::string smallManifest(const DiskFile& file, size_t limit) {
        const auto length = dataSize(file.identity());
        if (length > limit) fail(Code::corrupt, "workspace journal record exceeds its format limit");
        std::string bytes(static_cast<size_t>(length), '\0');
        if (!bytes.empty()) file.readAt(0, bytes.data(), bytes.size());
        if (dataSize(file.identity()) != length) fail(Code::corrupt, "workspace journal record changed while reading");
        return bytes;
    }

    template<class BeforePublish = void(*)()>
    void persist(const std::string& name, std::string_view data, bool replace, BeforePublish beforePublish = [] {}) const {
        DurableFile output(checkpointDir);
        output.write(data.data(), data.size());
        if (!output.publish(name, replace, beforePublish) &&
            smallManifest(openData(checkpointDir, name.c_str()), data.size()) != data)
            fail(Code::corrupt, "existing immutable workspace checkpoint does not match its identity");
    }

    Tail loadTail(const std::string& name) const {
        const auto file = openData(checkpointDir, name.c_str(), true);
        if (!file) return {};
        const auto bytes = smallManifest(file, 6 + 3 * 8 + 64 + 1 + 64);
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

    template<class BeforePublish>
    void writeTail(const std::string& name, const Tail& tail, BeforePublish beforePublish) const {
        std::string data = "OMPT01";
        encodeTail(data, tail);
        data += hashOf(data);
        persist(name, data, true, beforePublish);
    }

    void recordReceipt(const std::string& id, const CheckpointControl& control = {}) const {
        persist(id + ".receipt", id, false, [&] { checkCancelled(control); });
    }

    void requireReceipt(const std::string& id) const {
        const auto receipt = openData(checkpointDir, (id + ".receipt").c_str(), true);
        if (!receipt) fail(Code::unconfirmed, "workspace checkpoint was not published for confirmation: " + id);
        if (smallManifest(receipt, 64) != id) fail(Code::corrupt, "invalid workspace checkpoint publication receipt: " + id);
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

template<class Char>
using BudgetString = std::basic_string<Char, std::char_traits<Char>, BudgetAllocator<Char>>;
using BudgetPath = BudgetString<char>;
struct RawPathOrder {
    using is_transparent = void;
    bool operator()(std::string_view left, std::string_view right) const { return left < right; }
};

static BudgetPath budgetPath(std::string_view path, Budget& budget, BudgetClass kind = BudgetClass::reclaimable) {
    return BudgetPath(path, BudgetAllocator<char>(budget, kind));
}

struct SelectedName {
    BudgetPath raw;
    BudgetString<NameKey::value_type> key;
    SelectedName(const Name& name, Budget& budget)
        : raw(budgetPath(name.raw, budget)), key(KeyView(name.key), BudgetAllocator<NameKey::value_type>(budget, BudgetClass::reclaimable)) {}
};

struct DirectorySelection {
    using NamesList = std::vector<SelectedName, BudgetAllocator<SelectedName>>;
    NamesList eligible;
    size_t hiddenChildren = 0;
    bool hiddenBelow = false, incremental = false;
    explicit DirectorySelection(Budget& budget) : eligible(NamesList::allocator_type(budget, BudgetClass::reclaimable)) {}
};

struct RuleImage {
    uint64_t id, revision, stamp;
    IgnoreRules::Compiled compiled;
};

struct SelectionProof {
    using Descendant = std::pair<BudgetPath, std::shared_ptr<const DirectorySelection>>;
    using Descendants = std::vector<Descendant, BudgetAllocator<Descendant>>;
    using Context = std::vector<uint64_t, BudgetAllocator<uint64_t>>;
    uint64_t id, selectionRevision, protection;
    bool keep;
    Context context;
    std::shared_ptr<const DirectorySelection> selected;
    Descendants descendants;
    using RuleScope = std::pair<BudgetPath, IgnoreRules::Compiled>;
    std::vector<RuleScope, BudgetAllocator<RuleScope>> scopes;
    std::shared_ptr<const std::vector<uint64_t, BudgetAllocator<uint64_t>>> ruleNodes;

    SelectionProof(Budget& budget, uint64_t id, uint64_t revision, uint64_t protection, bool keep)
        : id(id), selectionRevision(revision), protection(protection), keep(keep),
          context(Context::allocator_type(budget, BudgetClass::reclaimable)),
          descendants(Descendants::allocator_type(budget, BudgetClass::reclaimable)),
          scopes(BudgetAllocator<RuleScope>(budget, BudgetClass::reclaimable)) {}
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
    const std::shared_ptr<IndexLineage> lineage;
    const std::shared_ptr<Node> root;
    bool retired = false, sealed = false;
    std::atomic_bool journalUncertain{false};
    mutable std::shared_mutex tree;
    std::mutex captureLock;
    std::timed_mutex sealLock;
    std::mutex order;
    Node* pendingBodies = nullptr; // Exclusive tree, or shared tree plus order.
    size_t pendingBodyCount = 0;
    std::optional<std::pair<uint64_t, uint64_t>> sharingProof; // Tree fence.
    bool sharingQueued = false; // Repo sharingLock.
    std::atomic_uint64_t seq{0};
    std::atomic_uint64_t nextWriter{1};
    std::atomic_size_t writable{0}, pendingDeletes{0};
    mutable std::mutex writerLock;
    using WriterNodes = std::set<Node*, std::less<>, CountedAllocator<Node*>>;
    WriterNodes writerNodes, deleteNodes;
    std::function<void(Branch&)> writersReleased;
    ResidentMap<std::string, NamespaceChange, std::less<>> namespaceRevisions;
    ResidentMap<std::string, uint64_t, std::less<>> suppressedNamespaces;
    ResidentMap<std::string, uint64_t, std::less<>> moveTargets;
    ResidentMap<uint64_t, Entry, std::less<>> moveOrigins;
    struct EndedMove {
        std::string target;
        uint32_t mode;
        bool ignored;
        friend size_t ownedText(const EndedMove& move) { return stringMemory(move.target); }
    };
    ResidentMap<uint64_t, EndedMove, std::less<>> endedMoves;
    using IgnoredMoves = std::set<uint64_t, std::less<>, CountedAllocator<uint64_t>>;
    IgnoredMoves ignoredMoves;
    ResidentMap<std::string, Entry, std::less<>> originScaffolds;
    using Protected = std::set<NameKey, Names, CountedAllocator<NameKey>>;
    Protected protectedPaths;
    size_t protectedNameBytes = 0;
    MemoryCharge protectedNames;
    uint64_t protectionVersion = 0;
    ResidentMap<NameKey, uint64_t, Names> protectionStamps;
    using RulesCache = std::map<BudgetPath, RuleImage, RawPathOrder, BudgetAllocator<std::pair<const BudgetPath, RuleImage>>>;
    using FiltersCache = std::map<BudgetPath, SelectionProof, RawPathOrder, BudgetAllocator<std::pair<const BudgetPath, SelectionProof>>>;
    RulesCache ruleCache;
    FiltersCache filterCache;
    uint64_t nextRuleStamp = 0;

    void protect(const Path& parts) {
        auto key = pathKeyForProtection(parts);
        const auto [at, added] = protectedPaths.insert(key);
        if (!added) return;
        protectedNameBytes += stringMemory(*at);
        protectedNames.resize(protectedNameBytes);
        ++protectionVersion;
        unprojected = true;
        while (!key.empty()) {
            protectionStamps[key] = protectionVersion;
            const auto slash = key.rfind('/');
            if (slash == NameKey::npos) break;
            key.resize(slash);
        }
    }

    static NameKey pathKeyForProtection(const Path& path) {
        NameKey key;
        for (const auto& part : path) {
            if (!key.empty()) key.push_back('/');
            key += part.key;
        }
        return key;
    }
    // The last published sparse image supplies preimages for rejected moves.
    ResidentMap<std::string, DurableEntry, std::less<>> durable;
    ResidentMap<std::string, DurableRevision, std::less<>> durablePathRevisions;
    uint64_t captureScan = 0;
    bool unprojected = false;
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
          lineage(std::allocate_shared<IndexLineage>(CountedAllocator<IndexLineage>(repo->indexMemory), repo->indexMemory)),
          root(std::allocate_shared<Node>(CountedAllocator<Node>(repo->liveMemory), &repo->root, Name{}, repo->root.entry.fileId,
              directoryMode, privateBlocks, privateNodes, repo->temporary.metadata, repo->liveMemory)),
          writerNodes(WriterNodes::allocator_type(repo->liveMemory)),
          deleteNodes(WriterNodes::allocator_type(repo->liveMemory)),
          namespaceRevisions(repo->liveMemory), suppressedNamespaces(repo->liveMemory), moveTargets(repo->liveMemory),
          moveOrigins(repo->liveMemory), endedMoves(repo->liveMemory),
          ignoredMoves(IgnoredMoves::allocator_type(repo->liveMemory)), originScaffolds(repo->liveMemory),
          protectedPaths(Protected::allocator_type(repo->liveMemory)), protectedNames(repo->liveMemory),
          protectionStamps(repo->liveMemory),
          ruleCache(RulesCache::allocator_type(*repo->budget, BudgetClass::reclaimable)),
          filterCache(FiltersCache::allocator_type(*repo->budget, BudgetClass::reclaimable)),
          durable(repo->liveMemory), durablePathRevisions(repo->liveMemory), nextId(repo->nextId) {}

    ~Branch() { repo->pendingBodies.subtract(pendingBodyCount); }

    void forgetBody(Node& node) noexcept {
        if (!node.pendingLink) return;
        *node.pendingLink = node.pendingNext;
        if (node.pendingNext) node.pendingNext->pendingLink = node.pendingLink;
        node.pendingLink = nullptr;
        node.pendingNext = nullptr;
        --pendingBodyCount;
        repo->pendingBodies.subtract(1);
    }

    void noteBodyEdit(Node& node) {
        std::lock_guard guard(order);
        if (!node.linked || node.ranges.empty()) {
            forgetBody(node);
        } else if (!node.pendingLink) {
            node.pendingLink = &pendingBodies;
            node.pendingNext = pendingBodies;
            if (pendingBodies) pendingBodies->pendingLink = &node.pendingNext;
            pendingBodies = &node;
            ++pendingBodyCount;
            repo->pendingBodies.add(1);
        }
    }

    uint64_t indexedRevision(const Base& base) const { return lineage->revision(base); }

    void useIndex(std::shared_ptr<const Index> next) {
        lineage->index = std::move(next);
        if (lineage->index) {
            root->base = &lineage->index->root;
            root->lineage = lineage;
            nextId = std::max(nextId, lineage->index->nextId);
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
    void publishTail(const Tail& next, const CheckpointControl& control = {}) {
        try {
            repo->writeTail(tailPath, next, [&] {
                checkCancelled(control);
                if (lease) verifyJournalLease(repo->checkpointDir, tailPath, lease);
            });
        } catch (const Error& e) {
            if (e.code == Code::unconfirmed) journalUncertain = true;
            throw;
        }
    }
    void markPending(const std::atomic_bool* cancelled = nullptr) {
        std::lock_guard guard(order);
        active();
        checkWriteCancelled(cancelled);
        if (tail.dirty) return;
        auto pending = tail;
        pending.dirty = true;
        publishTail(pending);
        tail.dirty = true;
    }
    static void prepareChangedPath(Node& node) {
        auto current = &node;
        while (auto parent = current->parent.lock()) {
            parent->prepareSlot(current->name.key);
            current = parent.get();
        }
    }
    static void setSubtreeRevision(Node& node, uint64_t seq, bool eligibility) noexcept {
        auto current = &node;
        for (;;) {
            current->subtreeRevision = seq;
            if (eligibility) current->eligibilityRevision = seq;
            auto parent = current->parent.lock();
            if (!parent) break;
            current = parent.get();
        }
    }
    static void changedAt(Node& node, uint64_t seq) {
        prepareChangedPath(node);
        setSubtreeRevision(node, seq, true);
    }
    uint64_t update(Node& node, uint64_t writer, uint64_t first, uint64_t last, bool structural, bool metadata = false,
                    bool namespaceEdit = false) {
        std::lock_guard guard(order);
        const auto rev = seq.load() + 1;
        prepareChangedPath(node);
        if (node.mode != directoryMode) {
            if (!node.history) node.history.emplace(Node::History::allocator_type(node.nodeMemory));
            auto& history = *node.history;
            history.push_back({rev, writer, first, last, structural, metadata});
            constexpr size_t historyLimit = 256;
            if (history.size() > historyLimit) {
                node.truncatedHistory = history.front().revision;
                history.pop_front();
            }
        }
        node.revision = rev;
#ifdef _WIN32
        constexpr KeyView ignoreKey = L".gitignore";
#else
        constexpr KeyView ignoreKey = ".gitignore";
#endif
        setSubtreeRevision(node, rev, namespaceEdit || equivalent(node.name.key, ignoreKey));
        seq = rev;
        return rev;
    }
    void releaseWriteFence() noexcept {
        if (writable.fetch_sub(1) == 1 && writersReleased) writersReleased(*this);
    }

    void updateDeleteFence(Node& node, bool add) {
        if (add) deleteNodes.emplace(&node);
        else deleteNodes.erase(&node);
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
    template<class Match>
    std::shared_ptr<Node> writeFence(Match matches) const {
        // The caller holds the tree, so pending nodes and parent links are
        // stable. Descriptor close removes writers under the shorter lock.
        std::lock_guard guard(writerLock);
        for (auto* writer : writerNodes) if (writer->linked && matches(*writer)) return writer->shared_from_this();
        for (auto* pending : deleteNodes) if (pending->linked && matches(*pending)) return pending->shared_from_this();
        return {};
    }

    bool hasChild(const Node& dir, KeyView key) const {
        if (const auto it = dir.children.find(key); it != dir.children.end()) return bool(it->second);
        if (dir.attached) if (const auto slot = DirectoryPage::find(dir.attached->children, key)) return bool(slot->node);
        return indexedChild(dir.base, key) != nullptr;
    }

    std::shared_ptr<Node> materialize(const FrozenNodePtr& page, const std::shared_ptr<Node>& parent) {
        auto node = std::allocate_shared<Node>(CountedAllocator<Node>(repo->liveMemory), page->base, page->name,
            page->id, page->mode, privateBlocks, privateNodes, repo->temporary.metadata, repo->liveMemory);
        node->parent = parent;
        node->materializedFromPage = true;
        node->lineage = page->lineage;
        node->readOnlyAttribute = page->readOnlyAttribute;
        if (page->mode == directoryMode) node->attached = node->image = page;
        node->revision = page->revision;
        node->subtreeRevision = page->subtreeRevision;
        node->eligibilityRevision = page->eligibilityRevision;
        node->size = page->file.size;
        node->body = page->body;
        if (node->body) node->countRanges(node->body->backing->blocks);
        else {
            node->objectSize = page->file.objectSize;
            node->visible = page->file.visible;
            node->object = page->file.object;
            node->strings.resize(stringMemory(node->name.raw) + stringMemory(node->name.key) + stringMemory(node->object));
            node->objectDetached = node->object.empty();
        }
        if (node->mode == directoryMode) {
            repo->directoryNodesBuilt.fetch_add(1, std::memory_order_relaxed);
            repo->directoryNodeBytes.fetch_add(sizeof(Node) + stringMemory(node->name.raw) + stringMemory(node->name.key),
                std::memory_order_relaxed);
        }
        return node;
    }
    std::shared_ptr<Node> child(const std::shared_ptr<Node>& dir, const Name& name) {
        if (dir->mode != directoryMode) fail(Code::notDirectory, "workspace parent is not a directory");
        if (const auto it = dir->children.find(name.key); it != dir->children.end()) return it->second;
        if (dir->attached) if (const auto slot = DirectoryPage::find(dir->attached->children, name.key)) {
            if (!slot->node) return {};
            auto node = materialize(slot->node, dir);
            dir->children.emplace(*slot->key, node);
            return node;
        }
        if (const auto base = indexedChild(dir->base, name.key)) {
            auto node = std::allocate_shared<Node>(CountedAllocator<Node>(repo->liveMemory), base, base->name,
                base->entry.fileId, base->entry.mode, privateBlocks, privateNodes, repo->temporary.metadata, repo->liveMemory);
            if (base->indexed) node->lineage = dir->lineage ? dir->lineage : lineage;
            node->revision = node->lineage ? node->lineage->revision(*base) : base->entry.revision;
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
        while (node != root && node.use_count() == 2 && node->children.empty() && !node->deleting() && !node->pendingLink) {
            auto parent = node->parent.lock();
            if (!parent) break;
            if (parent->changed.count(node->name.key)) {
                if (!parent->attached || parent->imageChanges.count(node->name.key)) break;
            } else if (!node->base && !node->materializedFromPage) break;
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
            const auto frozen = dir->attached ? DirectoryPage::find(dir->attached->children, name.key) : nullptr;
            if ((slot != dir->changed.end() && slot->second > observed) || (frozen && frozen->revision > observed))
                fail(Code::stale, "workspace rename destination name or ancestor changed since the source was opened");
            if (i + 1 == parts.size()) break;
            auto next = child(dir, name);
            if (!next) fail(Code::notFound, "workspace path not found: " + name.raw);
            dir = std::move(next);
        }
        return std::exchange(dir, nullptr);
    }
    void verifyEmpty(const FrozenFile& file) const {
        if (!file.size && !file.objectSize && !file.object.empty()) repo->objects.verify(file.object, 0);
    }
    void readBase(const FrozenFile& file, uint64_t offset, unsigned char* output, size_t length) const {
        const auto count = static_cast<size_t>(offset < file.visible ? std::min<uint64_t>(length, file.visible - offset) : 0);
        if (count) repo->objects.read(file.object, file.objectSize, offset, output, count);
        if (count < length) std::memset(output + count, 0, length - count);
    }
    void readFile(const FrozenFile& file, uint64_t offset, unsigned char* output, size_t length,
                  const std::atomic_bool* cancelled = nullptr) const {
        auto at = firstSlice(file.ranges, offset);
        while (length) {
            checkWriteCancelled(cancelled);
            size_t count;
            if (at != file.ranges.end() && at->start <= offset) {
                const auto& slice = at->slice;
                count = static_cast<size_t>(std::min<uint64_t>(length, slice.end - offset));
                repo->temporary.read(slice.backing, slice.skip + static_cast<size_t>(offset - at->start), output, count, cancelled);
                if (offset + count == slice.end) ++at;
            } else {
                count = at == file.ranges.end() ? length : static_cast<size_t>(std::min<uint64_t>(length, at->start - offset));
                readBase(file, offset, output, count);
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
    PrivateStorage::Range preimage;
    std::atomic_bool writer;
    // Serialize a descriptor's observed preimage without holding the tree
    // or the node while its snapshot is being read or staged.
    std::mutex operation;
    MemoryCharge identityMemory;
    OpenFile(std::shared_ptr<Branch> branch, std::shared_ptr<Node> node, bool writable)
        : branch(std::move(branch)), node(std::move(node)), observed(this->node->revision),
          token(this->branch->nextWriter++), namespaceObserved(this->branch->seq.load()),
          writer(writable), identityMemory(this->branch->repo->liveMemory, sizeof(OpenFile)) {
        if (writable) {
            std::lock_guard guard(this->branch->writerLock);
            this->branch->writerNodes.emplace(this->node.get());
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
        {
            std::lock_guard guard(branch->writerLock);
            if (--node->writers == 0) branch->writerNodes.erase(node.get());
        }
        branch->releaseWriteFence();
    }
};

struct Ref {
    const Base* base = nullptr;
    Node* live = nullptr;
    const FrozenNode* frozen = nullptr;
    std::shared_ptr<const IndexLineage> lineage;
    explicit operator bool() const { return base || live || frozen; }
    const Name& name() const { return live ? live->name : frozen ? frozen->name : base->name; }
    uint64_t eligibilityRevision(const Branch& branch) const {
        return live ? live->eligibilityRevision : frozen ? frozen->eligibilityRevision : revision(branch);
    }
    uint32_t mode() const { return live ? live->mode : frozen ? frozen->mode : base->entry.mode; }
    bool readOnlyAttribute() const { return live ? live->readOnlyAttribute : frozen && frozen->readOnlyAttribute; }
    uint64_t size() const { return live ? live->size : frozen ? frozen->file.size : base->entry.size; }
    uint64_t id() const { return live ? live->id : frozen ? frozen->id : base->entry.fileId; }
    uint64_t revision(const Branch& branch) const {
        return live ? live->revision : frozen ? frozen->revision : lineage ? lineage->revision(*base) : branch.indexedRevision(*base);
    }
    const std::string& object() const { return live ? live->objectId() : frozen ? frozen->backing().object : base->entry.object; }
    const DirectoryPage::Ptr& page() const {
        static const DirectoryPage::Ptr empty;
        const auto node = live && live->attached ? live->attached.get() : frozen;
        return node ? node->children : empty;
    }
    Info info(const Branch& branch) const { return {name().raw, id(), revision(branch), size(), mode(), readOnlyAttribute()}; }
};
static Ref ref(Node* node) { return {node ? node->base : nullptr, node, nullptr, node ? node->lineage : nullptr}; }
static Ref ref(const FrozenNode* node) { return {node ? node->base : nullptr, nullptr, node, node ? node->lineage : nullptr}; }

static Ref childRef(Ref parent, KeyView key) {
    if (parent.live) {
        if (const auto slot = parent.live->children.find(key); slot != parent.live->children.end())
            return ref(slot->second.get());
    }
    if (const auto slot = DirectoryPage::find(parent.page(), key)) return ref(slot->node.get());
    return {indexedChild(parent.base, key), nullptr, nullptr, parent.lineage};
}

static Ref resolve(Node& root, const Path& path, bool exact = false) {
    auto dir = ref(&root);
    for (const auto& name : path) {
        if (dir.mode() != directoryMode) {
            if (exact) return {};
            fail(Code::notDirectory, "workspace parent is not a directory");
        }
        const auto child = childRef(dir, name.key);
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
template<class Overlay, class Visit>
static void childSlots(Ref dir, KeyView marker, const Overlay& overlay, Visit visit) {
    const auto& inherited = dir.base && dir.base->inherited ? dir.base->inherited->children : emptySlots();
    const auto& index = dir.base ? dir.base->children : emptySlots();
    auto a = marker.empty() ? inherited.begin() : inherited.upper_bound(marker);
    auto b = marker.empty() ? index.begin() : index.upper_bound(marker);
    auto c = marker.empty() ? overlay.begin() : overlay.upper_bound(marker);
    // A page tombstone is relevant only when an immutable index can supply
    // an older child. Without one, skip entire all-deleted runs.
    const bool hasIndexChildren = dir.base && (!index.empty() || !inherited.empty());
    DirectoryPage::Cursor page(dir.page(), marker, !hasIndexChildren);
    while (a != inherited.end() || b != index.end() || c != overlay.end() || page.get()) {
        const NameKey* key = a == inherited.end() ? nullptr : &a->first;
        if (b != index.end() && (!key || Names{}(b->first, *key))) key = &b->first;
        if (c != overlay.end() && (!key || Names{}(c->first, *key))) key = &c->first;
        if (page.get() && (!key || Names{}(*page.get()->key, *key))) key = page.get()->key.get();
        Ref child{nullptr, nullptr, nullptr, dir.lineage};
        if (a != inherited.end() && (&a->first == key || equivalent(a->first, *key))) child.base = (a++)->second.node.get();
        if (b != index.end() && (&b->first == key || equivalent(b->first, *key))) child.base = (b++)->second.node.get();
        if (page.get() && equivalent(*page.get()->key, *key)) {
            child = ref(page.get()->node.get());
            page.next();
        }
        const typename Overlay::mapped_type* slot = nullptr;
        if (c != overlay.end() && (&c->first == key || equivalent(c->first, *key))) slot = &(c++)->second;
        if (!visit(*key, child, slot)) return;
    }
}

template<class Visit>
static void children(Ref dir, KeyView marker, Visit visit) {
    static MemoryCounter noOverlayMemory;
    static const Node::Children noOverlay{noOverlayMemory};
    childSlots(dir, marker, dir.live ? dir.live->children : noOverlay, [&](KeyView, Ref child, const auto* slot) {
        if (slot) child = ref(slot->get());
        return !child || visit(child);
    });
}

// Freeze a dirty frontier into immutable pages while the tree is fenced.
// Unchanged attached descendants have no dependency on the previous Branch.
static FrozenNodePtr freezeNode(Branch& branch, Ref source, bool subtree, const CheckpointControl& control,
                                std::string& path) {
    if (source.frozen && subtree) return source.frozen->shared_from_this();
    auto* live = source.live;
    if (subtree && live && live->image && live->imageChanges.empty() &&
        live->image->revision == live->revision && live->image->subtreeRevision == live->subtreeRevision &&
        live->image->name.raw == live->name.raw && live->image->file.object == live->objectId())
        return live->image;

    auto& repo = *branch.repo;
    checkCancelled(control);
    repo.visit(Repo::carry);
    FrozenFile file(repo.temporary.metadata);
    if (live) {
        live->freezeBody();
        if (live->body) file.size = live->size;
        else file = live->freeze(0, live->size);
    } else {
        file.setObject(source.object());
        file.size = file.objectSize = file.visible = source.size();
    }
    auto children = subtree ? source.page() : DirectoryPage::Ptr{};
    if (subtree && live && live->mode == directoryMode) {
        const auto apply = [&](const NameKey& key) {
            const auto at = live->children.find(key);
            // An unchanged materialized identity can be pruned. Its existing
            // page already represents that name.
            if (at == live->children.end()) return;
            const auto child = ref(at->second.get());
            const auto mark = path.size();
            if (child) {
                if (mark) path += '/';
                path += child.name().raw;
            }
            auto image = child ? freezeNode(branch, child, true, control, path) : FrozenNodePtr{};
            path.resize(mark);
            children = DirectoryPage::set(repo.liveMemory, children, key, image, live->changed.find(key)->second);
        };
        if (!live->image) for (const auto& [key, _] : live->changed) apply(key);
        else for (const auto key : live->imageChanges) apply(live->changed.find(key)->first);
    }
    // A shell is used only for a missing ancestor of a carried entry.
    // It must not resurrect that ancestor's unrelated inherited children.
    const auto* base = subtree ? source.base : nullptr;
    const auto owner = base && base->indexed ? (source.lineage ? source.lineage : branch.lineage) : nullptr;
    auto result = std::allocate_shared<FrozenNode>(CountedAllocator<FrozenNode>(repo.liveMemory),
        base, owner, source.name(), source.id(), source.revision(branch),
        live ? live->subtreeRevision : source.frozen ? source.frozen->subtreeRevision : source.revision(branch),
        source.eligibilityRevision(branch), source.mode(), std::move(file), std::move(children), repo.liveMemory,
        live ? live->body : nullptr, source.readOnlyAttribute());
    repo.directoryNodesBuilt.fetch_add(1, std::memory_order_relaxed);
    repo.directoryNodeBytes.fetch_add(sizeof(FrozenNode) + stringMemory(result->name.raw) +
        stringMemory(result->name.key) + stringMemory(result->file.object), std::memory_order_relaxed);
    if (subtree && live && live->mode == directoryMode) {
        const auto canPrune = [](const auto& child) {
            return !child || (child.use_count() == 1 && child->children.empty() && !child->deleting() && !child->pendingLink);
        };
        if (live->image) {
            for (const auto key : live->imageChanges) {
                const auto at = live->children.find(key);
                if (at != live->children.end() && canPrune(at->second)) live->children.erase(at);
            }
        } else {
            for (auto at = live->children.begin(); at != live->children.end();)
                if (canPrune(at->second)) at = live->children.erase(at);
                else ++at;
        }
        live->attached = live->image = result;
        live->imageChanges.clear();
    }
    return result;
}

// Only changed live or attached slots can contain unpublished body ranges.
template<class Visit>
static void privateChildren(const Node& dir, Visit visit) {
    static const DirectoryPage::Ptr empty;
    DirectoryPage::Cursor cursor(dir.attached ? dir.attached->children : empty, {}, true);
    auto changed = dir.changed.begin();
    while (cursor.get() || changed != dir.changed.end()) {
        const auto* page = cursor.get();
        if (!page || (changed != dir.changed.end() && Names{}(changed->first, *page->key))) {
            const auto& key = (changed++)->first;
            if (const auto at = dir.children.find(key); at != dir.children.end() && at->second) visit(ref(at->second.get()));
        } else {
            const auto key = KeyView(*page->key);
            if (changed != dir.changed.end() && equivalent(changed->first, key)) ++changed;
            if (const auto at = dir.children.find(key); at != dir.children.end()) {
                if (at->second) visit(ref(at->second.get()));
            } else if (page->node) visit(ref(page->node.get()));
            cursor.next();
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

static void recordMove(Branch& branch, Ref node, std::string& previous, std::string& current, uint64_t revision,
                       const std::shared_ptr<const NamespaceMove>& relocation) {
    branch.repo->visit(Repo::move);
    branch.namespaceRevisions[previous] = {revision, node.mode(), false, relocation};
    branch.namespaceRevisions[current] = {revision, node.mode()};
    branch.moveTargets.erase(previous);
    branch.moveTargets.erase(current);
    const auto id = node.id();
    branch.ignoredMoves.erase(id);
    auto origin = branch.moveOrigins.find(id);
    if (origin == branch.moveOrigins.end()) {
        const auto saved = branch.durable.find(previous);
        if (saved != branch.durable.end() && saved->second.mode && saved->second.fileId == id) {
            origin = branch.moveOrigins.emplace(id, saved->second).first;
        } else if (saved == branch.durable.end() && id >= 2 && id < branch.repo->nextId) {
            const auto& base = branch.repo->baselineIds[id - 2]->entry;
            if (base.path == previous) origin = branch.moveOrigins.emplace(id, base).first;
        }
    }
    if (origin != branch.moveOrigins.end()) {
        if (origin->second.path == current) branch.moveOrigins.erase(origin);
        else {
            branch.moveTargets[current] = id;
            auto ancestor = std::string_view(origin->second.path);
            for (auto slash = ancestor.rfind('/'); slash != std::string_view::npos; slash = ancestor.rfind('/')) {
                ancestor = ancestor.substr(0, slash);
                const auto saved = branch.durable.find(ancestor);
                if (saved != branch.durable.end() && saved->second.mode == directoryMode)
                    branch.originScaffolds.try_emplace(saved->first, saved->second);
            }
        }
    }
    if (node.mode() != directoryMode) return;
    const auto previousSize = previous.size(), currentSize = current.size();
    children(node, {}, [&](Ref child) {
        previous += '/';
        previous += child.name().raw;
        current += '/';
        current += child.name().raw;
        recordMove(branch, child, previous, current, revision, relocation);
        previous.resize(previousSize);
        current.resize(currentSize);
        return true;
    });
}

static void finishMove(Branch& branch, const Node& node, std::string_view path) {
    const auto active = branch.moveTargets.find(path);
    if (active == branch.moveTargets.end() || active->second != node.id) return;
    branch.endedMoves.emplace(node.id, Branch::EndedMove{std::string(path), node.mode, branch.ignoredMoves.erase(node.id) != 0});
    branch.moveTargets.erase(active);
}

static NameKey pathKey(const Path& path) { return Branch::pathKeyForProtection(path); }

template<class Map, class Visit>
static void pathsIn(const Map& paths, std::string_view path, Visit visit) {
    if (const auto exact = paths.find(path); exact != paths.end()) visit(*exact);
    const auto prefix = std::string(path) + '/';
    for (auto at = paths.lower_bound(prefix); at != paths.end() && at->first.compare(0, prefix.size(), prefix) == 0; ++at)
        visit(*at);
}

struct Reselect {};

struct Projection {
    Branch& branch;
    const Name ruleName;
#ifdef _WIN32
    IgnoreRules rules{true, branch.repo->budget.get()};
#else
    IgnoreRules rules{false, branch.repo->budget.get()};
#endif
    const CheckpointControl control;
    const bool fenceRules;
    bool hasRules = false;
    using Hidden = std::set<BudgetPath, RawPathOrder, BudgetAllocator<BudgetPath>>;
    Hidden hidden{Hidden::allocator_type(*branch.repo->budget, BudgetClass::io)};
    using Selection = std::shared_ptr<const DirectorySelection>;
    using SelectedDirectories = std::map<BudgetPath, Selection, RawPathOrder, BudgetAllocator<std::pair<const BudgetPath, Selection>>>;
    SelectedDirectories restricted{SelectedDirectories::allocator_type(*branch.repo->budget, BudgetClass::io)};

    void hide(std::string_view path) { hidden.emplace(budgetPath(path, *branch.repo->budget, BudgetClass::io)); }
    void select(std::string_view path, Selection page) {
        restricted.emplace(budgetPath(path, *branch.repo->budget, BudgetClass::io), std::move(page));
    }
    std::vector<uint64_t, BudgetAllocator<uint64_t>> ruleContext{
        BudgetAllocator<uint64_t>(*branch.repo->budget, BudgetClass::io)};
    using RestoreSlots = std::map<std::string_view, const Entry*, std::less<>,
        BudgetAllocator<std::pair<const std::string_view, const Entry*>>>;
    RestoreSlots restored{RestoreSlots::allocator_type(*branch.repo->budget, BudgetClass::io)};
    using FilteredMoves = std::set<uint64_t, std::less<>, BudgetAllocator<uint64_t>>;
    FilteredMoves ignoredMoves{FilteredMoves::allocator_type(*branch.repo->budget, BudgetClass::io)};
    using MoveNames = std::set<std::string_view, std::less<>, BudgetAllocator<std::string_view>>;
    MoveNames ignoredEndedTargets{MoveNames::allocator_type(*branch.repo->budget, BudgetClass::io)};
    std::vector<uint64_t, BudgetAllocator<uint64_t>> ruleNodes{
        BudgetAllocator<uint64_t>(*branch.repo->budget, BudgetClass::io)};
    using RuleNodes = std::vector<uint64_t, BudgetAllocator<uint64_t>>;
    std::vector<std::shared_ptr<const RuleNodes>, BudgetAllocator<std::shared_ptr<const RuleNodes>>> cachedRuleNodes{
        BudgetAllocator<std::shared_ptr<const RuleNodes>>(*branch.repo->budget, BudgetClass::io)};
    const uint64_t seq = branch.seq.load(), protection = branch.protectionVersion;

    Projection(Branch& branch, std::unique_lock<std::shared_mutex>& tree, const CheckpointControl& control, bool fenceRules)
        : branch(branch), ruleName(branch.repo->names.component(".gitignore")), control(control), fenceRules(fenceRules) {
        if (!branch.restoreHeld()) {
            std::string path;
            scan(&branch.repo->root, ref(branch.root.get()), path, tree);
            preserveMovedSources();
        }
    }

    bool current() const { return seq == branch.seq.load() && protection == branch.protectionVersion; }

    void requireRuleIdle(Ref source, std::string_view path) const {
        if (source.live && (source.live->writers.load() || source.live->deleting()))
            fail(Code::writersPending, "workspace has writable handles or pending deletions at " +
                (path.empty() ? ruleName.raw : std::string(path) + '/' + ruleName.raw));
    }

    void requireRulesIdle() const {
        if (!fenceRules || !branch.writable.load()) return;
        const auto blocked = branch.writeFence([&](const Node& writer) {
            if (!equivalent(writer.name.key, ruleName.key)) return false;
            if (std::find(ruleNodes.begin(), ruleNodes.end(), writer.id) != ruleNodes.end()) return true;
            return std::any_of(cachedRuleNodes.begin(), cachedRuleNodes.end(), [&](const auto& ids) {
                return std::binary_search(ids->begin(), ids->end(), writer.id);
            });
        });
        if (blocked) fail(Code::writersPending, "workspace has writable handles or pending deletions at " + livePath(branch, blocked));
    }

    const BudgetPath* hiddenRoot(std::string_view path) const {
        if (hidden.empty()) return nullptr;
        const BudgetPath* root = nullptr;
        for (;;) {
            if (const auto at = hidden.find(path); at != hidden.end()) root = &*at;
            const auto slash = path.rfind('/');
            if (slash == std::string_view::npos) return root;
            path = path.substr(0, slash);
        }
    }

    const DirectorySelection* restrictedDir(std::string_view path) const {
        const auto at = restricted.find(path);
        return at == restricted.end() ? nullptr : at->second.get();
    }

    // Only exact eligible routes can reach a durable child. Namespace
    // removals are classified separately, rather than skipped by raw prefix.
    bool restrictedExcludes(std::string_view path) const {
        if (restricted.empty()) return false;
        auto directory = path;
        for (auto slash = directory.rfind('/'); slash != std::string_view::npos; slash = directory.rfind('/')) {
            directory = directory.substr(0, slash);
            const auto* selection = restrictedDir(directory);
            if (!selection) continue;
            auto component = path.substr(slash + 1);
            component = component.substr(0, component.find('/'));
            if (std::none_of(selection->eligible.begin(), selection->eligible.end(),
                    [&](const SelectedName& item) { return std::string_view(item.raw) == component; })) return true;
        }
        return false;
    }

    bool skipped(std::string_view path) const {
        return hiddenRoot(path) || restored.count(path) || restrictedExcludes(path);
    }

    template<class Visit>
    void projectChildren(Ref dir, std::string_view path, Visit visit) const {
        if (const auto* selection = restrictedDir(path)) {
            for (const auto& name : selection->eligible) {
                if (const auto child = childRef(dir, name.key)) visit(child);
            }
        } else {
            children(dir, {}, [&](Ref child) { visit(child); return true; });
        }
    }

    bool protectedPath(std::string_view path, bool descendants = false) const {
        if (branch.protectedPaths.empty() && descendants) return false;
        const auto parts = branch.repo->names.parse(path);
        if (!descendants) {
            const auto* baseline = &branch.repo->root;
            for (const auto& part : parts) baseline = indexedChild(baseline, part.key);
            if (baseline) return true;
        }
        if (branch.protectedPaths.empty()) return false;
        auto key = pathKey(parts);
        if (!descendants) return branch.protectedPaths.count(key) != 0;
        key.push_back('/');
        const auto at = branch.protectedPaths.lower_bound(key);
        return at != branch.protectedPaths.end() && at->size() >= key.size() &&
            equivalent(KeyView(*at).substr(0, key.size()), key);
    }

    bool scanRestricted(Ref dir, std::string& path, std::unique_lock<std::shared_mutex>& tree, bool protectSelf) {
        if (const auto cached = reuseSelection(dir, path)) return *cached;
        const auto nestedRules = ruleNodes.size(), nestedCached = cachedRuleNodes.size();
        auto page = std::allocate_shared<DirectorySelection>(
            BudgetAllocator<DirectorySelection>(*branch.repo->budget, BudgetClass::reclaimable), *branch.repo->budget);
        auto& selection = *page;
        auto prefix = pathKey(branch.repo->names.parse(path));
        prefix += '/';
        const auto end = path.size();
        KeyView previous;
        const auto& paths = branch.protectedPaths;
        for (auto at = paths.lower_bound(prefix); at != paths.end() && at->size() >= prefix.size() &&
             equivalent(KeyView(*at).substr(0, prefix.size()), prefix); ++at) {
            const auto suffix = KeyView(*at).substr(prefix.size());
            const auto childKey = suffix.substr(0, suffix.find('/'));
            if (!previous.empty() && equivalent(childKey, previous)) continue;
            previous = childKey;
            const auto child = childRef(dir, childKey);
            if (!child) continue;
            std::shared_ptr<Node> pin;
            if (dir.live && child.live) pin = dir.live->children.find(childKey)->second;
            const auto identity = child.name();
            if (scan(nullptr, child, path, tree)) {
                path += '/';
                path += identity.raw;
                if (const auto* nested = restrictedDir(path); nested && nested->hiddenBelow) selection.hiddenBelow = true;
                path.resize(end);
                selection.eligible.emplace_back(identity, *branch.repo->budget);
            }
            branch.pruneNode(std::move(pin));
        }
        // Inspect no more than the protected fanout plus one. Discovering an
        // unselected slot is sufficient to prove that a carry page is needed.
        bool any = false;
        static MemoryCounter noOverlayMemory;
        static const Node::Children noOverlay{noOverlayMemory};
        childSlots(dir, {}, dir.live ? dir.live->children : noOverlay, [&](KeyView, Ref child, const auto* slot) {
            branch.repo->visit(Repo::scan);
            if (slot) child = ref(slot->get());
            if (!child) return true;
            any = true;
            if (std::none_of(selection.eligible.begin(), selection.eligible.end(),
                    [&](const SelectedName& item) { return equivalent(item.key, child.name().key); })) {
                selection.hiddenBelow = true;
                return false;
            }
            return true;
        });
        if (any && selection.eligible.empty() && !protectSelf) {
            rememberSelection(dir, path, false, {}, nestedRules, nestedCached);
            return false;
        }
        std::sort(selection.eligible.begin(), selection.eligible.end(),
            [](const SelectedName& a, const SelectedName& b) { return Names{}(a.key, b.key); });
        if (selection.hiddenBelow) {
            branch.repo->pruned(Repo::scan, path);
            freezeNode(branch, dir, true, control, path);
        }
        select(path, page);
        rememberSelection(dir, path, true, std::move(page), nestedRules, nestedCached);
        return true;
    }

    void readRule(Ref dir, std::string_view path, std::unique_lock<std::shared_mutex>& tree) {
        const auto source = childRef(dir, ruleName.key);
        if (source) {
            if (fenceRules) requireRuleIdle(source, path);
            ruleNodes.push_back(source.id());
        }
        const auto cached = branch.ruleCache.find(path);
        if (!source || source.mode() == directoryMode || !source.size() || source.size() >= 100 * 1024 * 1024) {
            if (cached != branch.ruleCache.end()) branch.ruleCache.erase(cached);
            return;
        }
        auto& repo = *branch.repo;
        const auto id = source.id(), revision = source.revision(branch);
        const auto invalidate = [&](std::string_view scope) {
            const auto covers = [](std::string_view parent, std::string_view child) {
                return parent.empty() || child == parent || (child.size() > parent.size() &&
                    child[parent.size()] == '/' && child.substr(0, parent.size()) == parent);
            };
            for (auto proof = branch.filterCache.begin(); proof != branch.filterCache.end();)
                if (covers(scope, proof->first) || covers(proof->first, scope)) proof = branch.filterCache.erase(proof);
                else ++proof;
        };
        if (cached != branch.ruleCache.end()) {
            if (cached->second.id == id && cached->second.revision == revision) {
                ruleContext.push_back(cached->second.stamp);
                rules.use(path, cached->second.compiled);
                hasRules |= bool(cached->second.compiled);
                return;
            }
            branch.ruleCache.erase(cached);
            invalidate(path);
        }
        for (auto at = branch.ruleCache.begin(); at != branch.ruleCache.end(); ++at) if (at->second.id == id) {
            invalidate(at->first);
            auto old = branch.ruleCache.extract(at);
            if (old.mapped().revision == revision) {
                old.key() = path;
                ruleContext.push_back(old.mapped().stamp);
                rules.use(path, old.mapped().compiled);
                hasRules |= bool(old.mapped().compiled);
                branch.ruleCache.insert(std::move(old));
                return;
            }
            break;
        }
        const auto size = static_cast<size_t>(source.size());
        const auto pin = source.frozen ? source.frozen->shared_from_this() : FrozenNodePtr{};
        auto staged = source.live ? source.live->freeze(0, size, repo.budget.get())
                                  : FrozenFile(repo.temporary.metadata, repo.budget.get());
        if (!source.live && !pin) {
            staged.setObject(source.object());
            staged.size = staged.visible = staged.objectSize = size;
        }
        const auto backing = pin && pin->body ? pin->body->backing : nullptr;
        const auto& frozen = backing ? backing->file : pin ? pin->file : staged;
        tree.unlock();
        auto compiled = [&] {
            PrivateStorage::Scratch scratch(repo.temporary, ioChunk);
            std::array<char, ioChunk> window;
            scratch.pin();
            return repo.objects.immediateGit([&] {
                return rules.compile(size, window.data(), window.size(), [&](size_t offset, char* dst, size_t count) {
                    if (branch.seq.load() != seq) throw Reselect{};
                    branch.readFile(frozen, offset, reinterpret_cast<unsigned char*>(dst), count, control.cancelled);
                });
            }, control.cancelled);
        }();
        tree.lock();
        branch.writableTree();
        if (!current()) throw Reselect{};
        const auto stamp = ++branch.nextRuleStamp;
        rules.use(path, compiled);
        ruleContext.push_back(stamp);
        hasRules |= bool(compiled);
        if (branch.ruleCache.size() >= 128) branch.ruleCache.erase(branch.ruleCache.begin());
        branch.ruleCache.insert_or_assign(budgetPath(path, *repo.budget), RuleImage{id, revision, stamp, std::move(compiled)});
    }

    uint64_t protectionAt(std::string_view path) const {
        const auto key = pathKey(branch.repo->names.parse(path));
        const auto stamp = branch.protectionStamps.find(key);
        return stamp == branch.protectionStamps.end() ? 0 : stamp->second;
    }

    bool sameSelectionContext(const SelectionProof& proof, Ref after, std::string_view path) const {
        return proof.id == after.id() && proof.protection == protectionAt(path) &&
            proof.context.size() == ruleContext.size() && std::equal(proof.context.begin(), proof.context.end(), ruleContext.begin());
    }

    std::optional<bool> reuseSelection(Ref after, std::string_view path) {
        const auto at = branch.filterCache.find(path);
        if (at != branch.filterCache.end()) {
            const auto& proof = at->second;
            const bool same = sameSelectionContext(proof, after, path);
            if (same && proof.selectionRevision == after.eligibilityRevision(branch)) {
                if (proof.keep && proof.selected) select(path, proof.selected);
                for (const auto& [nested, page] : proof.descendants) select(nested, page);
                for (const auto& [nested, compiled] : proof.scopes) rules.use(nested, compiled);
                hasRules |= !proof.scopes.empty();
                if (proof.ruleNodes) cachedRuleNodes.push_back(proof.ruleNodes);
                requireRulesIdle();
                branch.repo->pruned(Repo::scan, path);
                return proof.keep;
            }
            if (!same) branch.filterCache.erase(at);
        }
        return {};
    }

    bool scanNewDirectory(Ref after, std::string& path, std::unique_lock<std::shared_mutex>& tree) {
        if (const auto cached = reuseSelection(after, path)) return *cached;
        auto& repo = *branch.repo;
        auto page = std::allocate_shared<DirectorySelection>(
            BudgetAllocator<DirectorySelection>(*repo.budget, BudgetClass::reclaimable), *repo.budget);
        static MemoryCounter noChangesMemory;
        static const Node::Changes noChanges{noChangesMemory};
        page->incremental = true;
        const auto length = path.size();
        const auto nestedRules = ruleNodes.size(), nestedCached = cachedRuleNodes.size();
        const auto classify = [&](KeyView name, Ref child) {
            std::shared_ptr<Node> pin;
            if (after.live) {
                const auto live = after.live->children.find(name);
                if (live != after.live->children.end()) {
                    pin = live->second;
                    child = ref(pin.get());
                }
            }
            if (child) {
                if (!scan(nullptr, child, path, tree, false)) ++page->hiddenChildren;
                else {
                    auto at = std::lower_bound(page->eligible.begin(), page->eligible.end(), child.name().key,
                        [](const SelectedName& item, KeyView key) { return Names{}(item.key, key); });
                    page->eligible.emplace(at, child.name(), *repo.budget);
                }
            } else branch.repo->visit(Repo::scan);
            branch.pruneNode(std::move(pin));
        };
        const auto old = branch.filterCache.find(path);
        const bool patch = old != branch.filterCache.end() && old->second.selected && old->second.selected->incremental &&
            sameSelectionContext(old->second, after, path) && after.live && after.live->image &&
            after.live->image->eligibilityRevision == old->second.selectionRevision;
        if (patch) {
            // A renamed scope can invalidate a cached proof while nested
            // rule I/O is in progress. Own the previous selection locally.
            const auto held = branch.filterCache.extract(old);
            const auto& previous = held.mapped();
            page->eligible = previous.selected->eligible;
            page->hiddenChildren = previous.selected->hiddenChildren;
            const auto affected = [&](std::string_view child) {
                child.remove_prefix(length + 1);
                const auto name = repo.names.component(child.substr(0, child.find('/')));
                return after.live->imageChanges.count(name.key) != 0;
            };
            for (const auto& [nested, choice] : previous.descendants) if (!affected(nested)) select(nested, choice);
            for (const auto& [nested, compiled] : previous.scopes) if (!affected(nested)) {
                rules.use(nested, compiled);
                hasRules = true;
            }
            if (previous.ruleNodes) cachedRuleNodes.push_back(previous.ruleNodes);
            const auto former = ref(after.live->image.get());
            for (const auto name : after.live->imageChanges) {
                const auto at = std::lower_bound(page->eligible.begin(), page->eligible.end(), name,
                    [](const SelectedName& item, KeyView key) { return Names{}(item.key, key); });
                if (at != page->eligible.end() && equivalent(at->key, name)) page->eligible.erase(at);
                else if (childRef(former, name)) --page->hiddenChildren;
                classify(name, childRef(after, name));
            }
        } else {
            // Live identities may be pruned while nested rule I/O drops the
            // tree lock. Only immutable and changed keys drive this walk.
            childSlots(after, {}, after.live ? after.live->changed : noChanges, [&](KeyView name, Ref child, const auto*) {
                classify(name, std::move(child));
                return true;
            });
        }
        page->hiddenBelow = page->hiddenChildren != 0;
        if (!page->hiddenBelow) for (const auto& name : page->eligible) {
            path += '/';
            path.append(name.raw.data(), name.raw.size());
            const auto* nested = restrictedDir(path);
            path.resize(length);
            if (nested && nested->hiddenBelow) { page->hiddenBelow = true; break; }
        }
        if (!page->hiddenBelow) return true;

        const bool keep = !page->eligible.empty() || protectedPath(path);
        const auto prefix = path + '/';
        auto hiddenChild = hidden.lower_bound(prefix);
        while (hiddenChild != hidden.end() && std::string_view(*hiddenChild).substr(0, prefix.size()) == prefix)
            hiddenChild = hidden.erase(hiddenChild);
        if (keep) {
            select(path, page);
            freezeNode(branch, after, true, control, path);
        }
        rememberSelection(after, path, keep, std::move(page), nestedRules, nestedCached);
        return keep;
    }

    void rememberSelection(Ref after, const std::string& path, bool keep, Selection page,
                           size_t nestedRules, size_t nestedCached) {
        auto& repo = *branch.repo;
        SelectionProof proof(*repo.budget, after.id(), after.eligibilityRevision(branch), protectionAt(path), keep);
        proof.context.assign(ruleContext.begin(), ruleContext.end());
        if (ruleNodes.size() != nestedRules || cachedRuleNodes.size() != nestedCached) {
            auto ids = std::allocate_shared<RuleNodes>(BudgetAllocator<RuleNodes>(*repo.budget, BudgetClass::reclaimable),
                BudgetAllocator<uint64_t>(*repo.budget, BudgetClass::reclaimable));
            ids->assign(ruleNodes.begin() + nestedRules, ruleNodes.end());
            for (auto i = nestedCached; i < cachedRuleNodes.size(); ++i) {
                const auto& child = *cachedRuleNodes[i];
                ids->insert(ids->end(), child.begin(), child.end());
            }
            std::sort(ids->begin(), ids->end());
            ids->erase(std::unique(ids->begin(), ids->end()), ids->end());
            proof.ruleNodes = std::move(ids);
        }
        proof.selected = std::move(page);
        if (keep) {
            const auto prefix = path + '/';
            for (auto nested = restricted.lower_bound(prefix); nested != restricted.end() &&
                 std::string_view(nested->first).substr(0, prefix.size()) == prefix; ++nested)
                proof.descendants.emplace_back(budgetPath(nested->first, *repo.budget), nested->second);
            rules.scopesBelow(path, [&](std::string_view nested, const auto& compiled) {
                if (!skipped(nested)) proof.scopes.emplace_back(budgetPath(nested, *repo.budget), compiled);
            });
        }
        if (branch.filterCache.size() >= 256) branch.filterCache.erase(branch.filterCache.begin());
        branch.filterCache.insert_or_assign(budgetPath(path, *repo.budget), std::move(proof));
    }

    bool scan(const Base* before, Ref after, std::string& path, std::unique_lock<std::shared_mutex>& tree, bool recordHidden = true) {
        checkCancelled(control);
        const auto saved = path.size();
        const auto rulesInScope = ruleContext.size();
        if (!after.name().raw.empty()) {
            if (saved) path.push_back('/');
            path += after.name().raw;
        }
        branch.repo->visit(Repo::scan);
        const bool dir = after.mode() == directoryMode;
        bool keep = true;
        if (!before && hasRules && rules.ignored(path, dir)) {
            const bool protectedHere = protectedPath(path);
            if (dir && (protectedHere || protectedPath(path, true))) {
                // Git's excluded ancestor cannot be reopened by nested
                // negations. Read its rule for the existing writer fence,
                // but only protected routes can reach the durable image.
                readRule(after, path, tree);
                keep = scanRestricted(after, path, tree, protectedHere);
            } else keep = protectedHere;
        } else if (dir) {
            const bool aligned = before && after.id() == before->entry.fileId && after.base && !after.page() &&
                (after.base == before || after.base->inherited == before) && after.name().raw == before->name.raw;
            const auto& index = aligned && after.base != before ? after.base->children : emptySlots();
            if (!aligned || !index.empty() || (after.live && !after.live->changed.empty())) {
                readRule(after, path, tree);
                if (!before) {
                    keep = scanNewDirectory(after, path, tree);
                } else if (!aligned) {
                    bool any = false, eligible = false;
                    static MemoryCounter noOverlayMemory;
                    static const Node::Changes noOverlay{noOverlayMemory};
                    // Pristine identities can be opened or pruned without a
                    // revision change. Iterate stable keys and pin the one
                    // live child we are using while a rule is read.
                    childSlots(after, {}, after.live ? after.live->changed : noOverlay, [&](KeyView key, Ref child, const auto*) {
                        std::shared_ptr<Node> pinned;
                        if (after.live) {
                            const auto live = after.live->children.find(key);
                            if (live != after.live->children.end()) {
                                pinned = live->second;
                                child = ref(pinned.get());
                            }
                        }
                        if (child) {
                            any = true;
                            eligible |= scan(indexedChild(before, key), child, path, tree);
                        }
                        branch.pruneNode(std::move(pinned));
                        return true;
                    });
                    if (!before && any && !eligible && !protectedPath(path)) {
                        const auto prefix = path + '/';
                        auto at = hidden.lower_bound(prefix);
                        while (at != hidden.end() && at->compare(0, prefix.size(), prefix) == 0) at = hidden.erase(at);
                        keep = false;
                    }
                } else {
                    for (const auto& [key, slot] : index) {
                        if (after.live && after.live->changed.count(key)) continue;
                        if (slot.node) scan(indexedChild(before, key), Ref{slot.node.get()}, path, tree);
                    }
                    if (after.live) for (const auto& [key, _] : after.live->changed) {
                        std::shared_ptr<Node> pinned;
                        if (const auto at = after.live->children.find(key); at != after.live->children.end()) pinned = at->second;
                        if (const auto child = childRef(after, key)) scan(indexedChild(before, key), child, path, tree);
                        branch.pruneNode(std::move(pinned));
                    }
                }
            }
        }
        if (!keep) {
            if (recordHidden) hide(path);
            if (dir) {
                branch.repo->pruned(Repo::scan, path);
                freezeNode(branch, after, true, control, path);
            }
        }
        if (keep && after.live && after.live->image && !after.live->imageChanges.empty())
            freezeNode(branch, after, true, control, path);
        ruleContext.resize(rulesInScope);
        path.resize(saved);
        return keep;
    }

    void preserveMovedSources() {
        if (branch.moveTargets.empty() && branch.endedMoves.empty()) return;
        for (const auto& [target, _] : branch.moveTargets) {
            branch.repo->visit(Repo::move);
            if (restrictedExcludes(target)) {
                hide(target);
                continue;
            }
            const auto* exact = restrictedDir(target);
            const auto prefix = target + '/';
            const auto inside = restricted.lower_bound(prefix);
            if ((exact && exact->hiddenBelow) || (inside != restricted.end() &&
                std::string_view(inside->first).substr(0, prefix.size()) == prefix && inside->second->hiddenBelow))
                hide(target);
        }
        // Reject a partial relocation of a directory identity. A child that
        // has escaped this destination is independent and is not restored.
        Hidden expanded{hidden.get_allocator()};
        for (const auto& path : hidden) {
            auto ancestor = std::string_view(path);
            for (;;) {
                const auto slash = ancestor.rfind('/');
                if (slash == std::string_view::npos) break;
                ancestor = ancestor.substr(0, slash);
                if (branch.moveTargets.count(ancestor))
                    expanded.emplace(budgetPath(ancestor, *branch.repo->budget, BudgetClass::io));
            }
        }
        hidden.merge(expanded);
        const auto restoreIdentity = [&](uint64_t id) {
            if (!ignoredMoves.insert(id).second) return;
            const auto& origin = branch.moveOrigins.at(id);
            const auto parts = branch.repo->names.parse(origin.path);
            auto live = ref(branch.root.get());
            const auto* base = &branch.repo->root;
            size_t length = 0;
            for (size_t i = 0; i < parts.size(); ++i) {
                if (live && live.mode() != directoryMode) return; // A live replacement owns the ancestor.
                live = childRef(live, parts[i].key);
                if (base) base = indexedChild(base, parts[i].key);
                length += parts[i].raw.size() + (i != 0);
                const auto ancestor = std::string_view(origin.path).substr(0, length);
                if (i + 1 == parts.size()) {
                    if (!live) restored.emplace(origin.path, &origin);
                    return;
                }
                if (!live && !restored.count(ancestor)) {
                    const auto saved = branch.originScaffolds.find(ancestor);
                    const auto source = saved != branch.originScaffolds.end()
                        ? &saved->second : base && base->entry.mode == directoryMode ? &base->entry : nullptr;
                    if (source) restored.emplace(ancestor, source);
                }
            }
        };
        for (const auto& path : hidden)
            pathsIn(branch.moveTargets, path, [&](const auto& moved) { restoreIdentity(moved.second); });
        for (const auto& [id, move] : branch.endedMoves) {
            if (move.ignored || (hasRules && rules.ignored(move.target, move.mode == directoryMode) &&
                                !protectedPath(move.target))) {
                ignoredEndedTargets.emplace(move.target);
                restoreIdentity(id);
            }
        }
    }

    bool namespaceEligible(std::string_view path, const NamespaceChange& change) const {
        if (change.suppressed || hiddenRoot(path) || restored.count(path) || ignoredEndedTargets.count(path)) return false;
        if (restrictedExcludes(path) && resolve(*branch.root, branch.repo->names.parse(path), true)) return false;
        if (change.relocation && !protectedPath(path) && !branch.durable.count(path) &&
            !resolve(*branch.root, branch.repo->names.parse(path), true)) {
            const auto& move = *change.relocation;
            const auto target = move.to + std::string(path.substr(move.from.size()));
            if (skipped(target)) return false;
        }
        // Unknown mode is from a legacy manifest, not a new ignored tombstone.
        return !change.mode || !hasRules || !rules.ignored(path, change.mode == directoryMode) || protectedPath(path);
    }

};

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

static bool commutableText(std::string_view preimage, size_t first, size_t last, std::string_view proposal, std::string_view head) {
    if (!isText(proposal) || !isText(head) || !scalarBoundary(head, first) || !scalarBoundary(head, last)) return false;
    if (preimage.size() == head.size())
        return scalarBoundary(preimage, first) && scalarBoundary(preimage, last);
    // Without a fully observed preimage we cannot infer where its Unicode scalars began.
    return std::all_of(head.begin(), head.end(), [](unsigned char c) { return c < 0x80; });
}

static bool canReconcileWhole(const OpenFile& open, std::string_view proposal) {
    const auto& node = *open.node;
    if (!open.preimage || open.preimage->size != proposal.size() ||
        node.size != proposal.size() || open.observed < node.truncatedHistory)
        return false;
    if (node.history) for (const auto& edit : *node.history)
        if (edit.revision > open.observed && edit.structural) return false;
    return isText(proposal);
}

// A stale whole-file proposal can change only complete scalars that still
// match its observed preimage. Validate before changing the detached buffer.
static bool reconcileWhole(std::string_view preimage, std::string_view proposal, std::string_view headView, char* head,
                           size_t& first, size_t& last) {
    if (!isText(headView) || !isText(preimage)) return false;
    for (size_t i = 0; i < headView.size();) {
        const auto width = scalarWidth(static_cast<unsigned char>(preimage[i]));
        if (scalarWidth(static_cast<unsigned char>(head[i])) != width ||
            scalarWidth(static_cast<unsigned char>(proposal[i])) != width) return false;
        const auto base = preimage.substr(i, width), latest = headView.substr(i, width);
        const auto intended = proposal.substr(i, width);
        if (intended != base && latest != base && latest != intended)
            fail(Code::stale, "stale whole-file write changes a Unicode scalar another writer changed");
        i += width;
    }
    for (size_t i = 0; i < headView.size();) {
        const auto width = scalarWidth(static_cast<unsigned char>(preimage[i]));
        const auto intended = proposal.substr(i, width);
        if (intended != preimage.substr(i, width)) {
            for (size_t j = 0; j < width; ++j) {
                if (head[i + j] == intended[j]) continue;
                first = std::min(first, i + j);
                last = i + j + 1;
                head[i + j] = intended[j];
            }
        }
        i += width;
    }
    return true;
}

static bool hasConcurrentEdit(const OpenFile& open, uint64_t first, uint64_t last, bool structural) {
    const auto& node = *open.node;
    if (open.observed == node.revision) return false;
    if (open.observed < node.truncatedHistory) fail(Code::stale, "file write history expired; reread the workspace file");
    bool concurrent = false;
    if (node.history) for (const auto& edit : *node.history) {
        if (edit.revision <= open.observed || edit.writer == open.token || edit.metadata) continue;
        if (structural || edit.structural || (first < edit.last && edit.first < last))
            fail(Code::stale, "stale workspace write intersects a newer edit or a changed file extent");
        concurrent = true;
    }
    return concurrent;
}

struct StagedWrite {
    Ranges ranges;
    uint64_t changedFirst, changedLast = 0;
    bool edited = false;

    StagedWrite(MemoryCounter& metadata, uint64_t end) : ranges(Ranges::allocator_type(metadata)), changedFirst(end) {}

    void append(uint64_t start, uint64_t end, size_t skip, PrivateStorage::Range backing) {
        if (!ranges.empty()) {
            auto before = std::prev(ranges.end());
            auto& slice = before->second;
            if (slice.end == start && slice.backing == backing && slice.skip + start - before->first == skip) {
                slice.end = end;
                return;
            }
        }
        ranges.emplace_hint(ranges.end(), start, Slice{end, skip, std::move(backing)});
    }
};

static void stageWrite(Branch& branch, const FrozenFile& file, uint64_t offset, std::string_view proposal,
                       const unsigned char* observed, StagedWrite& stage, Block& base, Block& copy,
                       const std::atomic_bool* cancelled) {
    auto& temporary = branch.repo->temporary;
    const auto first = offset - offset % blockSize, end = offset + proposal.size();
    const auto limit = (end + blockSize - 1) / blockSize * blockSize;
    const auto size = std::max(file.size, end);
    const auto* data = reinterpret_cast<const unsigned char*>(proposal.data());
    auto at = file.ranges.begin();
    while (at != file.ranges.end() && at->slice.end <= first) ++at;
    if (at != file.ranges.end() && at->start < first)
        stage.append(at->start, first, at->slice.skip, at->slice.backing);

    uint64_t run = 0;
    size_t runSize = 0;
    const auto flush = [&] {
        if (!runSize) return;
        stage.append(run, run + runSize, 0, temporary.store(data + (run - offset), runSize, cancelled));
        runSize = 0;
    };

    static constexpr Block zeros{};
    for (auto pos = offset; pos < end;) {
        checkWriteCancelled(cancelled);
        const auto start = pos - pos % blockSize;
        const auto skip = static_cast<size_t>(pos - start);
        const auto count = static_cast<size_t>(std::min<uint64_t>(end - pos, blockSize - skip));
        const auto* input = data + (pos - offset);
        while (at != file.ranges.end() && at->slice.end <= start) ++at;
        const auto hasOld = at != file.ranges.end() && at->start <= start;
        const auto visible = static_cast<size_t>(start < file.visible ? std::min<uint64_t>(blockSize, file.visible - start) : 0);
        const bool needBase = !hasOld && visible && (skip || count < visible);
        const unsigned char* current = nullptr;
        if (hasOld) {
            const auto keep = static_cast<size_t>(std::min<uint64_t>(blockSize, at->slice.end - start));
            const auto sourceOffset = at->slice.skip + static_cast<size_t>(start - at->start);
            bool loaded = false;
            if (count != blockSize && (skip || count < keep)) {
                temporary.read(at->slice.backing, sourceOffset, copy.data(), keep, cancelled);
                loaded = true;
            } else {
                // A complete overwrite can repair damaged or missing old
                // bytes. It only compares the old overlay when still resident.
                loaded = temporary.readResident(at->slice.backing, sourceOffset, copy.data(), keep);
            }
            if (loaded) {
                std::fill(copy.begin() + keep, copy.end(), static_cast<unsigned char>(0));
                current = copy.data() + skip;
            } else if (count != blockSize) {
                copy.fill(0);
            }
        } else if (needBase) {
            branch.readBase(file, start, base.data(), base.size());
            current = base.data() + skip;
        } else if (!visible) {
            current = zeros.data() + skip;
        }

        const auto* prior = current ? current : observed ? observed + pos : nullptr;
        if (prior) {
            const auto* begin = std::mismatch(input, input + count, prior).first;
            if (begin != input + count) {
                const auto reverse = std::make_reverse_iterator(input + count);
                const auto finish = std::mismatch(reverse, std::make_reverse_iterator(begin),
                    std::make_reverse_iterator(prior + count)).first.base();
                stage.changedFirst = std::min(stage.changedFirst, pos + static_cast<uint64_t>(begin - input));
                stage.changedLast = pos + static_cast<uint64_t>(finish - input);
            } else if (current) {
                flush();
                if (hasOld) stage.append(start, std::min(start + blockSize, at->slice.end),
                                         at->slice.skip + static_cast<size_t>(start - at->start), at->slice.backing);
                pos += count;
                continue;
            }
        } else {
            stage.changedFirst = std::min(stage.changedFirst, pos);
            stage.changedLast = pos + count;
        }

        const auto* complete = input;
        if (count != blockSize) {
            if (needBase) copy = base;
            else if (!hasOld) copy.fill(0);
            std::memcpy(copy.data() + skip, input, count);
            complete = copy.data();
        }
        // Compaction is opportunistic: never fetch a different immutable
        // source merely to decide whether a changed range can be discarded.
        const bool restored = hasOld &&
            std::equal(complete + visible, complete + blockSize, zeros.data()) &&
            (!visible || branch.repo->objects.cachedEquals(file.object, file.objectSize, start, complete, visible));
        if (restored || count != blockSize) {
            flush();
            if (!restored) {
                const auto last = std::min(start + blockSize, size);
                stage.append(start, last, 0, temporary.store(complete, static_cast<size_t>(last - start), cancelled));
            }
        } else {
            if (!runSize) run = start;
            runSize += blockSize;
            if (runSize == PrivateStorage::extentLimit) flush();
        }
        stage.edited = true;
        pos += count;
    }
    flush();
    const auto next = std::lower_bound(file.ranges.begin(), file.ranges.end(), limit,
        [](const auto& item, auto offset) { return item.start < offset; });
    if (next != file.ranges.begin()) {
        const auto& final = *std::prev(next);
        if (final.slice.end > limit)
            stage.append(limit, final.slice.end, final.slice.skip + static_cast<size_t>(limit - final.start), final.slice.backing);
    }
}

// An edit detaches the current layout, never the shared payload bytes.
// Prepare the map before publishing a revision; installation then cannot fail.
struct BodyEdit {
    Ranges ranges;
    std::string object;
    const uint64_t objectSize, visible;
    size_t blocks = 0;

    template<class Keep>
    BodyEdit(const SharedBody& backing, MemoryCounter& memory, Keep keep)
        : ranges(Ranges::allocator_type(memory)), object(backing.file.object),
          objectSize(backing.file.objectSize), visible(backing.file.visible) {
        for (const auto& [start, slice] : backing.file.ranges) if (keep(start, slice.end)) {
            ranges.emplace_hint(ranges.end(), start, slice);
            blocks += coveredBlocks(start, slice.end);
        }
    }

    void install(Node& node) noexcept {
        node.ranges.swap(ranges);
        node.countRanges(blocks);
        node.object = std::move(object);
        node.objectSize = objectSize;
        node.visible = visible;
        node.objectDetached = node.object.empty();
        node.strings.resize(stringMemory(node.name.raw) + stringMemory(node.name.key) + stringMemory(node.object));
        node.body.reset();
    }
};

static void replaceRanges(Node& node, uint64_t first, uint64_t last, Ranges& staged) {
    size_t removed = 0, added = 0;
    const auto begin = firstRange(node.ranges, first);
    const auto end = node.ranges.lower_bound(last);
    for (auto at = begin; at != end; ++at) removed += coveredBlocks(at->first, at->second.end);
    for (const auto& [offset, slice] : staged) added += coveredBlocks(offset, slice.end);
    node.ranges.erase(begin, end);
    node.ranges.merge(staged);
    node.countRanges(node.rangeBlocks - removed + added);
}

static void canChangeName(const OpenFile& open, const Node& node) {
    if (open.observed != node.revision || (node.mode == directoryMode && node.subtreeRevision > open.namespaceObserved))
        fail(Code::stale, "workspace entry changed since this handle was opened");
}

static void verifySaveOwner(const Branch& branch) {
    branch.active();
    if (branch.lease) verifyJournalLease(branch.repo->checkpointDir, branch.tailPath, branch.lease);
}

static bool reuseObject(const Node& node) {
    return !node.body && node.ranges.empty() && node.visible == node.size &&
        node.size == node.objectSize && !node.objectId().empty();
}

static void adoptObject(Branch& branch, Node& node, std::string object) noexcept {
    node.object = std::move(object);
    node.strings.resize(stringMemory(node.name.raw) + stringMemory(node.name.key) + stringMemory(node.object));
    node.objectSize = node.visible = node.size;
    branch.forgetBody(node);
    node.clearRanges();
    ++node.representation;
}

template<class Fence>
static void prepareCheckpoint(Branch& branch, std::unique_lock<std::shared_mutex>& tree,
                              const Projection& projection, const CheckpointControl& control, Fence fence) {
    auto& objects = branch.repo->objects;
    using Work = std::vector<std::shared_ptr<Node>, BudgetAllocator<std::shared_ptr<Node>>>;
    Work work{Work::allocator_type(*branch.repo->budget, BudgetClass::io)};
    std::string path;
    const auto collect = [&](auto& visit, const std::shared_ptr<Node>& parent, Ref item) -> void {
        const auto saved = path.size();
        if (saved) path += '/';
        path += item.name().raw;
        branch.repo->visit(Repo::collect);
        if (projection.skipped(path)) {
            if (item.mode() == directoryMode) branch.repo->pruned(Repo::collect, path);
        } else if (item.mode() == directoryMode) {
            if (item.live || item.page()) {
                const auto node = parent ? branch.child(parent, item.name()) : branch.root;
                if (projection.restrictedDir(path)) {
                    branch.repo->pruned(Repo::collect, path);
                    projection.projectChildren(ref(node.get()), path, [&](Ref child) { visit(visit, node, child); });
                } else privateChildren(*node, [&](Ref child) { visit(visit, node, child); });
            }
        } else if (item.live ? !reuseObject(*item.live) : item.frozen &&
                   (!item.frozen->backing().ranges.empty() || item.object().empty() ||
                    item.frozen->backing().visible != item.size() || item.frozen->backing().objectSize != item.size())) {
            auto node = branch.child(parent, item.name());
            branch.prepareChangedPath(*node);
            work.push_back(std::move(node));
        }
        path.resize(saved);
    };
    collect(collect, {}, ref(branch.root.get()));
    for (const auto& pointer : work) {
        checkCancelled(control);
        verifySaveOwner(branch);
        auto& node = *pointer;
        const auto revision = node.revision;
        const auto frozen = node.freeze(0, node.size, branch.repo->budget.get());
        const bool sources = needsSource(frozen);
        auto seen = branch.seq.load();
        tree.unlock();
        const auto requireFrozen = [&] {
            if (branch.seq.load(std::memory_order_relaxed) == seen) return;
            // Abort a superseded long copy without waiting to hash its
            // remaining bytes. Unrelated edits still permit this file.
            std::shared_lock namespaceLock(branch.tree);
            std::lock_guard file(node.lock);
            branch.writableTree();
            if (!node.linked || node.revision != revision) throw Reselect{};
            seen = branch.seq.load();
        };
        const Objects::FrozenInput input{frozen.object, frozen.objectSize, sources ? frozen.visible : 0};
        auto object = objects.immediateGit([&] {
            return objects.persistFrozen(frozen.size, input, [&, at = frozen.ranges.begin()]() mutable -> std::optional<DeltaEdit> {
                if (at == frozen.ranges.end()) return {};
                const auto& edit = *at++;
                return DeltaEdit{edit.start, std::min(edit.slice.end, frozen.size) - edit.start, false};
            }, [&](uint64_t offset, unsigned char* dst, size_t length) {
                requireFrozen();
                const auto at = firstSlice(frozen.ranges, offset);
                branch.repo->temporary.read(at->slice.backing, at->slice.skip + static_cast<size_t>(offset - at->start),
                                            dst, length, control.cancelled);
            }, requireFrozen, control, [&](bool git) {
                if (!tree.owns_lock()) {
#ifdef OMP_WORKSPACE_CLONE_TEST
                    if (git && unlockedGitCheckpointForTest) unlockedGitCheckpointForTest();
#endif
                    tree.lock();
                    branch.writableTree();
                    if (!node.linked || node.revision != revision) throw Reselect{};
                    if (!projection.current()) {
                        const Projection latest(branch, tree, control, projection.fenceRules);
                        if (!node.linked || node.revision != revision || latest.skipped(livePath(branch, pointer)))
                            throw Reselect{};
                        latest.requireRulesIdle();
                    } else {
                        projection.requireRulesIdle();
                    }
                    fence();
                }
                verifySaveOwner(branch);
            }, [&] { if (tree.owns_lock()) tree.unlock(); });
        }, control.cancelled);
        branch.prepareChangedPath(node);
        adoptObject(branch, node, std::move(object));
        std::shared_ptr<Node> imageRoot;
        for (auto parent = node.parent.lock(); parent; parent = parent->parent.lock())
            if (parent->image) imageRoot = parent;
        if (imageRoot) {
            auto imagePath = livePath(branch, imageRoot);
            freezeNode(branch, ref(imageRoot.get()), true, control, imagePath);
        }
        if (!projection.current()) throw Reselect{};
    }
}

static std::unique_lock<std::timed_mutex> lockSharing(Branch& branch, const CheckpointControl& control) {
    if (!control.cancelled) return std::unique_lock(branch.sealLock);
    std::unique_lock lock(branch.sealLock, std::defer_lock);
    while (!lock.try_lock_for(std::chrono::milliseconds(10))) checkCancelled(control);
    checkCancelled(control);
    return lock;
}

static bool canUseBody(const SharedBody& current, const SharedBody& winner) {
    if (!winner.file.visible) return true;
    if (winner.file.object != current.file.object || winner.file.objectSize != current.file.objectSize) return false;

    // Every source-dependent byte in the winner must already depend on this
    // source in the candidate. In particular, retain independently readable
    // regions explicitly written over an otherwise still-visible prefix.
    auto at = winner.file.ranges.begin();
    const auto last = winner.file.ranges.end();
    const auto covered = [&](uint64_t first, uint64_t end) {
        if (first >= end) return true;
        while (at != last && at->slice.end <= first) ++at;
        while (at != last && at->start <= first) {
            if (at->slice.end >= end) return true;
            first = at->slice.end;
            ++at;
        }
        return false;
    };
    const auto limit = std::min(current.file.visible, winner.file.visible);
    for (const auto& [start, slice] : current.file.ranges) {
        if (start >= limit) break;
        if (!covered(start, std::min(slice.end, limit))) return false;
    }
    return covered(limit, winner.file.visible);
}

struct UnreadablePeer { std::exception_ptr retry; };

template<class Fence>
static std::exception_ptr sealPending(Branch& branch, std::unique_lock<std::shared_mutex>& tree,
                                     const CheckpointControl& control, Fence fence) {
    auto& repo = *branch.repo;
    std::exception_ptr deferred;
    for (auto* node = branch.pendingBodies; node;) {
        checkCancelled(control);
        fence();
        auto* next = node->pendingNext;
        if (node->writers.load() || node->deleting()) {
            node = next;
            continue;
        }

        struct Flight {
            MemoryCounter& counter;
            explicit Flight(MemoryCounter& counter) : counter(counter) { counter.add(1); }
            ~Flight() {
                // A zero in-flight sample must include the pin releases.
                std::atomic_thread_fence(std::memory_order_release);
                counter.subtract(1);
            }
        } inFlight(repo.sealingBodies);
        auto file = node->shared_from_this();
        node->freezeBody();
        const auto revision = node->revision, representation = node->representation, seq = branch.seq.load();
        auto candidate = node->body->backing;
        const auto size = candidate->file.size;
        const auto check = [&] {
            checkCancelled(control);
            // Tree-less streaming only touches immutable storage and atomics.
            if (branch.seq.load(std::memory_order_relaxed) != seq || node->writers.load()) throw Reselect{};
        };
        const auto revalidate = [&] {
            check();
            branch.mutableView();
            if (!node->linked || node->deleting() || node->revision != revision ||
                node->representation != representation || node->size != size || !node->pendingLink)
                throw Reselect{};
            fence();
        };
        const auto finish = [&] {
            branch.forgetBody(*node);
            branch.pruneNode(std::move(file));
        };

        revalidate();
        if (repo.sharedBodies.tryRegisterUnique(size, candidate, candidate->registration)) {
            finish();
        } else {
            tree.unlock();
            const auto window = static_cast<size_t>(std::min<uint64_t>(size, ioChunk));
            PrivateStorage::Scratch scratch(repo.temporary, 2 * window);
            std::unique_ptr<unsigned char[]> buffers(new unsigned char[2 * window]);
            scratch.pin();
            const auto read = [&](const SharedBody& body, bool peer = false) {
                return [&, image = &body.file, peer](uint64_t offset, unsigned char* bytes, size_t count) {
                    try {
                        repo.objects.immediateGit([&] { branch.readFile(*image, offset, bytes, count, control.cancelled); },
                                                  control.cancelled);
                    } catch (const Error& error) {
                        if (peer && (error.code == Code::io || error.code == Code::corrupt || error.code == Code::notFound))
                            throw UnreadablePeer{error.code == Code::io ? std::current_exception() : std::exception_ptr{}};
                        throw;
                    }
                };
            };
            const auto nextData = [](const SharedBody& body) {
                return [pointer = &body](uint64_t offset) { return pointer->nextData(offset); };
            };
            const auto digest = [&](const SharedBody& body, bool peer = false) {
                return repo.sharedBodies.digest(size, buffers.get(), read(body, peer), nextData(body), check);
            };
            const auto key = digest(*candidate);
            uint64_t after = 0, excludedUnkeyed = 0;
            for (;;) {
                tree.lock();
                revalidate();
                auto match = repo.sharedBodies.nextOrInsert(key, after, candidate, candidate->registration, excludedUnkeyed);
                if (!match.pin) {
                    finish();
                    break;
                }
                tree.unlock();
                if (!canUseBody(*candidate, *match.pin)) {
                    if (match.needsDigest) excludedUnkeyed = match.unkeyedSerial;
                    continue;
                }
                try {
                    if (match.needsDigest) {
                        repo.sharedBodies.promote(match.pin->registration, digest(*match.pin, true));
                        continue;
                    }
                    if (!repo.sharedBodies.equal(size, buffers.get(), buffers.get() + window, read(*candidate),
                                                 read(*match.pin, true), nextData(*candidate), nextData(*match.pin), check))
                        continue;
                } catch (const UnreadablePeer& peer) {
                    if (peer.retry) {
                        // An interrupted read is not a definitive miss. Keep
                        // this version eligible for later verification.
                        tree.lock();
                        revalidate();
                        if (!deferred) deferred = peer.retry;
                        break;
                    }
                    // A damaged or absent incumbent cannot verify equality
                    // and must not prevent a healthy file from sealing.
                    if (match.needsDigest) excludedUnkeyed = match.unkeyedSerial;
                    continue;
                }

                tree.lock();
                revalidate();
                node->countRanges(match.pin->blocks);
                node->body->backing = std::move(match.pin);
                ++node->representation;
                repo.sharedBodies.recordHit(size);
                finish();
                // Retire duplicate extents without making tree readers await
                // storage reclamation. Recheck the pending frontier on return.
                tree.unlock();
                candidate.reset();
                tree.lock();
                checkCancelled(control);
                branch.mutableView();
                if (branch.seq.load() != seq) throw Reselect{};
                fence();
                break;
            }
        }
        node = next;
    }
    return deferred;
}

void Repo::scheduleSharing(const std::shared_ptr<Branch>& branch, ShareDelay delay) {
    std::lock_guard guard(sharingLock);
    if (sharingStopped.load() || branch->sharingQueued) return;
    if (!sharingThread.joinable()) sharingThread = std::thread([this] {
#ifdef _WIN32
        windows::useUserToken();
#endif
        runSharing();
    });
    sharingQueue.emplace(ShareClock::now() + delay, ShareTask{branch, delay});
    branch->sharingQueued = true;
    sharingReady.notify_one();
}

void Repo::stopSharing() {
    {
        std::lock_guard guard(sharingLock);
        sharingStopped = true;
        sharingQueue.clear();
        sharingReady.notify_one();
    }
    if (sharingThread.joinable()) sharingThread.join();
}

template<class Output>
static void diff(Branch& branch, const Base* before, Ref after, std::string& path, Output& out,
                 const CheckpointControl& control, const Projection* projection = nullptr,
                 uint64_t removal = 0, bool rebuild = false) {
    checkCancelled(control);
    if (!before && !after) return;
    branch.repo->visit(Repo::diff);
    if (before && after && before->name.raw != after.name().raw) {
        diff(branch, before, {}, path, out, control, projection, removal ? removal : after.revision(branch));
        diff(branch, nullptr, after, path, out, control, projection);
        return;
    }
    const auto saved = path.size();
    const auto& name = after ? after.name() : before->name;
    if (!name.raw.empty()) {
        if (saved) path.push_back('/');
        path += name.raw;
    }
    if (projection && projection->skipped(path)) {
        if (after && after.mode() == directoryMode) branch.repo->pruned(Repo::diff, path);
        if (before && projection->restored.count(path)) {
            // Project the original directory slot, not its original subtree.
            // Children moved elsewhere still get their own source tombstones.
            for (const auto& item : before->children)
                diff(branch, item.second.node.get(), {}, path, out, control, projection, removal);
        }
        path.resize(saved);
        return;
    }
    const auto baseId = before ? before->entry.fileId : 0;
    if (!after) {
        // An equivalent-name rename shares a slot with the live spelling,
        // whose later edits must not advance this exact name's removal.
        if (const auto gone = branch.namespaceRevisions.find(path); gone != branch.namespaceRevisions.end())
            removal = gone->second.revision;
        out.add(path, {}, 0, 0, baseId, removal, baseId, true);
        for (const auto& item : before->children) diff(branch, item.second.node.get(), {}, path, out, control, projection, removal);
    } else {
        const bool dir = after.mode() == directoryMode;
        const bool sameShape = before && after.id() == baseId && after.mode() == before->entry.mode;
        const auto revision = after.revision(branch);
        if (!dir) {
            if (after.live && !reuseObject(*after.live))
                fail(Code::stale, "workspace checkpoint selected an unprepared live file");
            const auto& object = after.object();
            const bool net = rebuild || !sameShape || object != before->entry.object || after.size() != before->entry.size;
            if (net || revision)
                out.add(path, object, after.size(), after.mode(), after.id(), revision, baseId, net);
            if (before) for (const auto& item : before->children)
                diff(branch, item.second.node.get(), {}, path, out, control, projection, revision);
        } else {
            const bool rematerialize = rebuild || !sameShape;
            if (rematerialize || revision)
                out.add(path, {}, 0, directoryMode, after.id(), revision, baseId, rematerialize);
            if (before && after.base && !rematerialize && !after.page() &&
                (after.base == before || after.base->inherited == before)) {
                static MemoryCounter noChangesMemory;
                static const Node::Changes noChanges{noChangesMemory};
                const auto& index = after.base == before ? emptySlots() : after.base->children;
                const auto& overlay = after.live ? after.live->changed : noChanges;
                auto a = index.begin();
                auto b = overlay.begin();
                // Keep checkpoint encoding in name-key order, regardless of the
                // layer in which a slot was changed or materialized.
                while (a != index.end() || b != overlay.end()) {
                    if (b == overlay.end() || (a != index.end() && Names{}(a->first, b->first))) {
                        const auto& [key, slot] = *a++;
                        diff(branch, indexedChild(before, key), Ref{slot.node.get()}, path, out, control, projection, slot.revision);
                    } else {
                        const auto& [key, removedAt] = *b++;
                        uint64_t indexedRemoval = 0;
                        if (a != index.end() && equivalent(a->first, key)) indexedRemoval = (a++)->second.revision;
                        diff(branch, indexedChild(before, key), childRef(after, key),
                             path, out, control, projection, removedAt ? removedAt : indexedRemoval);
                    }
                }
            } else if (projection && projection->restrictedDir(path)) {
                branch.repo->pruned(Repo::diff, path);
                projection->projectChildren(after, path, [&](Ref child) {
                    diff(branch, nullptr, child, path, out, control, projection, 0, rematerialize);
                });
            } else {
                const auto& old = before ? before->children : emptySlots();
                auto next = old.begin();
                children(after, {}, [&](Ref child) {
                    while (next != old.end() && Names{}(next->first, child.name().key))
                        diff(branch, (next++)->second.node.get(), {}, path, out, control, projection, revision);
                    const auto* matching = next != old.end() && !Names{}(child.name().key, next->first)
                        ? (next++)->second.node.get() : nullptr;
                    diff(branch, matching, child, path, out, control, projection, 0, rematerialize);
                    return true;
                });
                while (next != old.end()) diff(branch, (next++)->second.node.get(), {}, path, out, control, projection, revision);
            }
        }
    }
    path.resize(saved);
}

struct ProjectedRevision { uint64_t maximum, namespaceOnly; };
using Revisions = std::map<std::string_view, ProjectedRevision, std::less<>,
    BudgetAllocator<std::pair<const std::string_view, ProjectedRevision>>>;

struct IndexEntryRef { const Entry* entry; uint64_t revision; };
static const Entry& indexEntry(const Entry& entry) { return entry; }
static const Entry& indexEntry(IndexEntryRef item) { return *item.entry; }
static uint64_t indexRevision(const Entry& entry) { return entry.revision; }
static uint64_t indexRevision(IndexEntryRef item) { return item.revision; }

static bool namespaceSuppressed(const Branch& branch, std::string_view path, uint64_t revision) {
    if (branch.suppressedNamespaces.empty()) return false;
    for (;;) {
        const auto at = branch.suppressedNamespaces.find(path);
        if (at != branch.suppressedNamespaces.end() && at->second >= revision) return true;
        const auto slash = path.rfind('/');
        if (slash == std::string_view::npos) return false;
        path = path.substr(0, slash);
    }
}

template<class Emit>
static void projectNamespaces(Branch& branch, const Projection* projection, bool suppress, Emit emit) {
    auto& names = branch.namespaceRevisions;
    for (auto at = names.begin(); at != names.end();) {
        auto& [path, change] = *at;
        branch.repo->visit(Repo::namespacePass);
        if (const auto* root = projection ? projection->hiddenRoot(path) : nullptr) {
            if (path != std::string_view(*root)) {
                // Jump to the end of this lexical subtree, not to the next
                // apparent name: e.g. deps-next is outside deps/.
                auto end = std::string(*root) + '/';
                const auto restored = projection->restored.lower_bound(end);
                const bool containsRestored = restored != projection->restored.end() &&
                    restored->first.substr(0, end.size()) == end;
                if (!suppress || !containsRestored) {
                    branch.repo->pruned(Repo::namespacePass, *root);
                    end.back() = '0';
                    const auto next = names.lower_bound(end);
                    if (suppress) {
                        const auto* base = &branch.repo->root;
                        for (const auto& part : branch.repo->names.parse(*root)) base = indexedChild(base, part.key);
                        if (base) branch.suppressedNamespaces[std::string(*root)] = branch.seq.load();
                        else { at = names.erase(at, next); continue; }
                    }
                    at = next;
                    continue;
                }
            }
        }
        if (!projection || (!namespaceSuppressed(branch, path, change.revision) && projection->namespaceEligible(path, change))) {
            emit(path, change);
        } else if (suppress && !projection->restored.count(path)) {
            // An excluded live route of a non-baseline directory has no
            // baseline tombstone to preserve. Classify absent and protected
            // names independently before dropping their observations.
            if (projection->restrictedExcludes(path) && !projection->protectedPath(path)) {
                at = names.erase(at);
                continue;
            }
            change.suppressed = true;
        }
        ++at;
    }
}

static Revisions durableRevisions(Branch& branch, const Projection* projection) {
    Revisions revisions{Revisions::allocator_type(*branch.repo->budget, BudgetClass::io)};
    projectNamespaces(branch, projection, true, [&](const auto& path, const auto& change) {
        revisions.emplace(path, ProjectedRevision{change.revision, change.revision});
    });
    return revisions;
}

#include "core-checkpoint.hpp"

static bool earlierNativePath(const Repo& repo, std::string_view a, std::string_view b) {
    const auto* base = &repo.root;
    while (!a.empty() && !b.empty()) {
        const auto x = a.find('/'), y = b.find('/');
        const auto l = a.substr(0, x), r = b.substr(0, y);
        if (l != r) {
            const auto left = repo.names.component(l);
            const auto right = repo.names.component(r);
            if (!equivalent(left.key, right.key)) return Names{}(left.key, right.key);
            if (base) {
                base = indexedChild(base, left.key);
                if (base && (base->name.raw == l || base->name.raw == r)) return base->name.raw == l;
            }
            return l < r;
        }
        if (base) {
            base = indexedChild(base, repo.names.component(l).key);
            if (base && base->name.raw != l) base = nullptr;
        }
        a = x == std::string_view::npos ? std::string_view{} : a.substr(x + 1);
        b = y == std::string_view::npos ? std::string_view{} : b.substr(y + 1);
    }
    return a.empty() && !b.empty();
}

class ProjectedRecords {
    struct Restored {
        const Entry* source;
        uint64_t baseId;
        bool net;
    };
    Branch& branch_;
    const Projection* projection_;
    const CheckpointControl& control_;
    std::vector<Restored, BudgetAllocator<Restored>> sources_;

public:
    ProjectedRecords(Branch& branch, const Projection* projection, const CheckpointControl& control)
        : branch_(branch), projection_(projection), control_(control),
          sources_(BudgetAllocator<Restored>(*branch.repo->budget, BudgetClass::io)) {
        if (!projection_) return;
        sources_.reserve(projection_->restored.size());
        for (const auto& [path, source] : projection_->restored) {
            const auto* base = &branch_.repo->root;
            for (const auto& part : branch_.repo->names.parse(path)) {
                base = indexedChild(base, part.key);
                if (!base || base->name.raw != part.raw) { base = nullptr; break; }
            }
            const bool net = !base || base->entry.fileId != source->fileId || base->entry.mode != source->mode ||
                base->entry.object != source->object || base->entry.size != source->size;
            if (net || source->revision) sources_.push_back({source, base ? base->entry.fileId : 0, net});
        }
        std::sort(sources_.begin(), sources_.end(), [&](const auto& a, const auto& b) {
            return earlierNativePath(*branch_.repo, a.source->path, b.source->path);
        });
    }

    template<class Emit>
    void each(Emit& emit) const {
        std::string path;
        if (sources_.empty()) {
            diff(branch_, &branch_.repo->root, ref(branch_.root.get()), path, emit, control_, projection_);
            return;
        }
        struct Merge {
            const Repo& repo;
            const std::vector<Restored, BudgetAllocator<Restored>>& sources;
            Emit& output;
            size_t next = 0;

            void restored() {
                const auto& value = sources[next++];
                const auto& entry = *value.source;
                output.add(entry.path, entry.object, entry.size, entry.mode, entry.fileId, entry.revision, value.baseId, value.net);
            }
            void add(std::string_view path, std::string_view object, uint64_t size, uint32_t mode,
                     uint64_t id, uint64_t revision, uint64_t baseId, bool net) {
                while (next < sources.size() && earlierNativePath(repo, sources[next].source->path, path)) restored();
                output.add(path, object, size, mode, id, revision, baseId, net);
            }
        } merge{*branch_.repo, sources_, emit};
        diff(branch_, &branch_.repo->root, ref(branch_.root.get()), path, merge, control_, projection_);
        while (merge.next < sources_.size()) merge.restored();
    }
};

template<class Write>
static void encode(ManifestOutput<Write>& out, const Branch& branch, uint64_t seq, const ProjectedRecords& records,
                   size_t count, const Revisions& revisions, const CheckpointControl& control) {
    out.bytes("OMPC02");
    out.text(branch.repo->baselineId);
    out.text(branch.group);
    out.number(branch.generation);
    out.number(seq);
    out.number(branch.nextId);
    out.number(count);
    struct Append {
        ManifestOutput<Write>& out;
        void add(std::string_view path, std::string_view object, uint64_t size, uint32_t mode,
                 uint64_t id, uint64_t revision, uint64_t, bool net) {
            out.text(path);
            out.text(object);
            out.number(size);
            out.number(mode);
            out.number(id);
            out.number(revision);
            out.flag(net);
        }
    } append{out};
    records.each(append);
    size_t namespaceCount = 0;
    for (const auto& [_, revision] : revisions) namespaceCount += revision.namespaceOnly != 0;
    out.number(namespaceCount);
    for (const auto& [path, revision] : revisions) if (revision.namespaceOnly) {
        checkCancelled(control);
        out.text(path);
        out.number(revision.namespaceOnly);
    }
    out.flush();
}

static std::string storeCheckpoint(Branch& branch, uint64_t seq, const ProjectedRecords& records, size_t count,
                                   const Revisions& revisions, const CheckpointControl& control) {
    auto& repo = *branch.repo;
    DurableFile file(repo.checkpointDir);
    Sha256 digest;
    ManifestOutput writer(repo.temporary, [&](const void* data, size_t bytes) {
        digest.add(data, bytes);
        file.write(data, bytes);
    });
    encode(writer, branch, seq, records, count, revisions, control);
    auto id = digest.finish();
    const auto name = id + ".checkpoint";
    if (!file.publish(name, false, [&] { checkCancelled(control); })) {
        const auto existing = openData(repo.checkpointDir, name.c_str());
        const auto invalid = [] { fail(Code::corrupt, "existing immutable workspace checkpoint does not match its identity"); };
        if (dataSize(existing.identity()) != writer.size()) invalid();
        PrivateStorage::Scratch held(repo.temporary, blockSize, true);
        std::array<char, blockSize> buffer;
        held.pin();
        size_t offset = 0;
        ManifestOutput compare(repo.temporary, [&](const void* data, size_t bytes) {
            existing.readAt(offset, buffer.data(), bytes);
            if (std::memcmp(buffer.data(), data, bytes)) invalid();
            offset += bytes;
        });
        encode(compare, branch, seq, records, count, revisions, control);
    }
    return id;
}

struct CheckpointMemory {
    std::shared_ptr<Budget> budget;
    Budget::Ticket vectors, entryStrings, revisionStrings;
    explicit CheckpointMemory(std::shared_ptr<Budget> budget) : budget(std::move(budget)) {}
};

struct CapturePlan {
    Branch& branch;
    Revisions& namespaces;
    const bool stage;
    const uint64_t scan;
    decltype(Branch::durable) changedEntries;
    decltype(Branch::durablePathRevisions) changedRevisions;
    size_t records = 0, net = 0, standaloneRevisions = 0, matchedEntries = 0, matchedRevisions = 0;

    CapturePlan(Branch& branch, Revisions& namespaces, bool stage)
        : branch(branch), namespaces(namespaces), stage(stage), scan(++branch.captureScan),
          changedEntries(branch.repo->liveMemory), changedRevisions(branch.repo->liveMemory) {}

    void observe(std::string_view path, uint64_t revision) {
        const auto previous = branch.durablePathRevisions.find(path);
        if (previous != branch.durablePathRevisions.end() && previous->second.revision == revision) {
            previous->second.observed = scan;
            ++matchedRevisions;
        } else if (stage) changedRevisions.emplace(std::string(path), revision);
    }

    void add(std::string_view path, std::string_view object, uint64_t size, uint32_t mode,
             uint64_t id, uint64_t revision, uint64_t baseId, bool included) {
        ++records;
        if (!path.empty() && revision) {
            const auto ns = namespaces.find(path);
            if (ns == namespaces.end()) {
                ++standaloneRevisions;
                observe(path, revision);
            } else ns->second.maximum = std::max(ns->second.maximum, revision);
        }
        if (!included) return;
        ++net;
        const auto previous = branch.durable.find(path);
        if (previous != branch.durable.end()) {
            auto& entry = previous->second;
            if (entry.object == object && entry.size == size && entry.mode == mode &&
                entry.fileId == id && entry.baseFileId == baseId) {
                ++matchedEntries;
                if (entry.revision == revision) {
                    entry.observed = scan;
                    return;
                }
            }
        }
        if (stage) changedEntries.emplace(std::string(path), Entry{
            std::string(path), std::string(object), size, mode, id, revision, baseId});
    }

    size_t revisionCount() const { return standaloneRevisions + namespaces.size(); }

    bool differs() const {
        return matchedEntries != net || matchedEntries != branch.durable.size() ||
               matchedRevisions != revisionCount() || matchedRevisions != branch.durablePathRevisions.size();
    }

    void adopt() {
        for (auto at = branch.durable.begin(); at != branch.durable.end();)
            if (at->second.observed != scan) at = branch.durable.erase(at);
            else ++at;
        for (auto at = branch.durablePathRevisions.begin(); at != branch.durablePathRevisions.end();)
            if (at->second.observed != scan) at = branch.durablePathRevisions.erase(at);
            else ++at;
        branch.durable.merge(changedEntries);
        branch.durablePathRevisions.merge(changedRevisions);
    }
};

static void captureResult(Branch& branch, const ProjectedRecords& records, CapturePlan& plan, Checkpoint& result) {
    auto pending = branch.repo->budget->reserveNow(BudgetClass::io, sizeof(CheckpointMemory) +
        plan.net * sizeof(Entry) + plan.revisionCount() * sizeof(PathRevision));
    auto storage = std::make_shared<CheckpointMemory>(branch.repo->budget);
    result.storage = storage;
    result.changes.reserve(plan.net);
    result.revisions.reserve(plan.revisionCount());
    pending.commit();
    storage->vectors = std::move(pending);
    ChargedText entryStrings(*branch.repo->budget), revisionStrings(*branch.repo->budget);
    struct Collect {
        Checkpoint& out;
        const Revisions& namespaces;
        ChargedText& entryStrings;
        ChargedText& revisionStrings;
        void add(std::string_view path, std::string_view object, uint64_t size, uint32_t mode,
                 uint64_t id, uint64_t revision, uint64_t baseId, bool net) {
            const auto ns = namespaces.find(path);
            if (!path.empty() && revision && ns == namespaces.end())
                out.revisions.push_back({revisionStrings.copy(path), revision});
            if (net) out.changes.push_back({entryStrings.copy(path), entryStrings.copy(object), size, mode, id,
                ns == namespaces.end() ? revision : ns->second.maximum, baseId});
        }
    } collect{result, plan.namespaces, entryStrings, revisionStrings};
    records.each(collect);
    for (const auto& [path, revision] : plan.namespaces)
        result.revisions.push_back({revisionStrings.copy(path), revision.maximum});
    std::sort(result.revisions.begin(), result.revisions.end(),
        [](const auto& a, const auto& b) { return a.path < b.path; });
    storage->entryStrings = entryStrings.take();
    storage->revisionStrings = revisionStrings.take();
}

static Checkpoint fixed(Branch& branch, bool includeChanges, bool publishTail, const CheckpointControl& control = {},
                        const Projection* projection = nullptr) {
    const ProjectedRecords records(branch, projection, control);
    auto namespaces = durableRevisions(branch, projection);
    CapturePlan plan(branch, namespaces, publishTail);
    records.each(plan);
    for (const auto& [path, revision] : namespaces) plan.observe(path, revision.maximum);
    checkCancelled(control);
    if (publishTail) verifySaveOwner(branch);
    if (projection && branch.unprojected && branch.tail.seq == branch.seq.load() && plan.differs()) {
        if (branch.seq >= (uint64_t(1) << 53) - 1) fail(Code::resource, "workspace sequence space is exhausted");
        ++branch.seq;
    }

    Checkpoint result;
    result.seq = branch.seq.load();
    if (includeChanges) captureResult(branch, records, plan, result);
    result.id = branch.tail.id;
    if (result.id.empty() || branch.tail.seq != result.seq)
        result.id = storeCheckpoint(branch, result.seq, records, plan.records, namespaces, control);
    checkCancelled(control);

    const bool deletePending = branch.pendingDeletes.load() != 0;
    const auto& id = result.id;
    Branch::IgnoredMoves ignoredMoves(branch.ignoredMoves.get_allocator());
    if (projection) ignoredMoves.insert(projection->ignoredMoves.begin(), projection->ignoredMoves.end());
    if (publishTail && (includeChanges || !deletePending) && branch.publishedReceipt != id) {
        // The immutable receipt precedes a clean mount-owned tail.
        branch.repo->recordReceipt(id, control);
        branch.publishedReceipt = id;
    }
    if (publishTail && (id != branch.tail.id || branch.tail.dirty != deletePending)) {
        checkCancelled(control);
        verifySaveOwner(branch);
        Tail next{branch.generation, result.seq, id, deletePending};
        branch.publishTail(next, control);
        branch.tail = std::move(next);
        plan.adopt();
        if (projection) for (auto at = branch.endedMoves.begin(); at != branch.endedMoves.end();) {
            if (projection->ignoredMoves.count(at->first)) {
                at->second.ignored = true;
                ++at;
            } else {
                branch.moveOrigins.erase(at->first);
                at = branch.endedMoves.erase(at);
            }
        }
    }
    if (projection) {
        branch.ignoredMoves.swap(ignoredMoves);
        branch.unprojected = false;
    }
    return result;
}

// Use the canonical effective delta produced from the installed tree, not the
// install request or the bytes of its checkpoint. Inherited subtrees are
// committed once by the repository baseline and never walked per group.
static void attestRestored(Branch& branch) {
    using Clock = std::chrono::steady_clock;
    const auto start = Clock::now();
    const auto invalid = [] { fail(Code::corrupt, "restored workspace mapping does not match its confirmed checkpoint"); };
    struct Verify {
        Branch& branch;
        size_t netCount = 0, observationCount = 0;
        void add(std::string_view path, std::string_view object, uint64_t size, uint32_t mode,
                 uint64_t id, uint64_t revision, uint64_t baseId, bool net) {
            if (net) {
                const auto found = branch.durable.find(path);
                if (found == branch.durable.end() || found->second.object != object || found->second.size != size ||
                    found->second.mode != mode || found->second.fileId != id || found->second.baseFileId != baseId)
                    fail(Code::corrupt, "restored workspace entry does not match its confirmed checkpoint: " + std::string(path));
                ++netCount;
            }
            if (path.empty() || !revision) return;
            const auto name = branch.namespaceRevisions.find(path);
            if (name == branch.namespaceRevisions.end()) ++observationCount;
            else revision = std::max(revision, name->second.revision);
            const auto found = branch.durablePathRevisions.find(path);
            if (found == branch.durablePathRevisions.end() || found->second.revision != revision)
                fail(Code::corrupt, "restored workspace path revision does not match its confirmed checkpoint: " + std::string(path));
        }
    } verify{branch};
    std::string path;
    diff(branch, &branch.repo->root, ref(branch.root.get()), path, verify, {});
    if (verify.netCount != branch.durable.size() ||
        verify.observationCount + branch.namespaceRevisions.size() != branch.durablePathRevisions.size()) invalid();

    MappingHash hash("OMPMAP01");
    hash.text(branch.repo->baselineMapping());
    hash.number(branch.durable.size());
    for (const auto& [_, entry] : branch.durable) {
        hash.entry(entry);
        hash.number(entry.fileId);
        hash.number(entry.baseFileId != 0);
    }
    hash.number(branch.durablePathRevisions.size());
    for (const auto& [name, revision] : branch.durablePathRevisions) {
        hash.text(name);
        hash.number(revision.revision);
    }
    branch.attestation = MappingAttestation{hash.finish(), branch.tail.id, branch.tail.seq, AllocationHash{}.finish()};
    const auto elapsed = std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now() - start);
    branch.repo->mappingAttestationNs.fetch_add(static_cast<uint64_t>(elapsed.count()), std::memory_order_relaxed);
}

static void attestMapping(Branch& branch, const Checkpoint& point, AllocationHash* allocated = nullptr) {
    using Clock = std::chrono::steady_clock;
    const auto start = Clock::now();
    MappingHash hash("OMPMAP01");
    hash.text(branch.repo->baselineMapping());
    hash.number(point.changes.size());
    inPathOrder(*branch.repo->budget, point.changes, [](const Entry& value) -> const Entry& { return value; }, [&](const Entry& value) {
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

struct RestoreEntry { const Entry* entry; size_t depth; uint64_t revision; };

static const Base* exactIndexPath(const Base& root, const Path& path) {
    auto node = &root;
    for (const auto& name : path) {
        node = indexedChild(node, name.key);
        if (!node || node->name.raw != name.raw) return nullptr;
    }
    return node;
}


template<class Entries>
static Repo::IndexKey indexKey(Repo& repo, const Entries& entries, bool switching) {
    Sha256 hash;
    const char intent = switching;
    hash.add(&intent, 1);
    std::string fields;
    const Entry* previous = nullptr;
    const auto add = [&](const auto& value) {
        const auto& entry = indexEntry(value);
        if (previous && previous->path == entry.path) fail(Code::corrupt, "duplicate workspace delta path: " + entry.path);
        previous = &entry;
        fields.clear();
        number(fields, entry.path.size());
        number(fields, entry.object.size());
        number(fields, entry.size);
        number(fields, entry.mode);
        number(fields, entry.fileId);
        if (!switching) number(fields, indexRevision(value));
        hash.add(fields.data(), fields.size());
        hash.add(entry.path.data(), entry.path.size());
        hash.add(entry.object.data(), entry.object.size());
    };
    inPathOrder(*repo.budget, entries, [](const auto& value) -> const Entry& { return indexEntry(value); }, add);
    return hash.finishBytes();
}

using IndexObjects = std::map<std::string_view, const Entry*, std::less<std::string_view>,
    BudgetAllocator<std::pair<const std::string_view, const Entry*>>>;

struct VerifiedIndex {
    IndexObjects objects;
    Objects::IndexProof proof;

    void requireCurrent(Repo& repo) const { repo.objects.requireIndexProof(objects, proof); }
};

template<class Entries>
static VerifiedIndex verifyIndexObjects(Repo& repo, const Entries& entries) {
    IndexObjects objects{IndexObjects::allocator_type(*repo.budget, BudgetClass::io)};
    for (const auto& value : entries) {
        const auto& entry = indexEntry(value);
        if (entry.object.empty()) continue;
        const auto [previous, inserted] = objects.try_emplace(entry.object, &entry);
        if (!inserted && previous->second->size != entry.size) fail(Code::corrupt, "inconsistent workspace object lengths");
    }
    auto proof = repo.objects.immediateGit([&] { return repo.objects.verifyIndex(objects); });
    return {std::move(objects), std::move(proof)};
}

template<class Entries>
static std::shared_ptr<const Index> installIndex(Repo& repo, const Entries& entries,
        bool switching = false, AllocationHash* allocated = nullptr) {
    if (entries.empty()) return {};
    const auto key = indexKey(repo, entries, switching);
    if (const auto found = repo.indexes.find(key); found != repo.indexes.end())
        if (auto index = found->second.lock()) return index;

    auto index = std::allocate_shared<Index>(CountedAllocator<Index>(repo.indexMemory), repo.root, repo.nextId, repo.indexMemory);
    bool reusable = true;
    std::vector<RestoreEntry, BudgetAllocator<RestoreEntry>> steps{BudgetAllocator<RestoreEntry>(*repo.budget, BudgetClass::io)};
    steps.reserve(entries.size());
    for (const auto& value : entries) {
        const auto& entry = indexEntry(value);
        entryType(entry, true);
        if (entry.path.empty()) fail(Code::corrupt, "workspace delta cannot redefine the root");
        if (entry.mode && (entry.fileId == 1 || entry.fileId >= Repo::identityLimit))
            fail(Code::corrupt, "invalid workspace delta file identity: " + entry.path);
        if (entry.mode && entry.fileId) {
            index->nextId = std::max(index->nextId, entry.fileId + 1);
            if (switching) repo.requireIssuedIdentity(entry.fileId);
        }
        const auto depth = 1 + static_cast<size_t>(std::count(entry.path.begin(), entry.path.end(), '/'));
        steps.push_back({&entry, depth, indexRevision(value)});
    }
    std::sort(steps.begin(), steps.end(), [](const RestoreEntry& a, const RestoreEntry& b) {
        if (!a.entry->mode != !b.entry->mode) return !a.entry->mode;
        if (a.depth == b.depth) return a.entry->path < b.entry->path;
        return a.entry->mode ? a.depth < b.depth : a.depth > b.depth;
    });
    using Claims = std::map<uint64_t, std::string_view, std::less<>,
        BudgetAllocator<std::pair<const uint64_t, std::string_view>>>;
    Claims claims{Claims::allocator_type(*repo.budget, BudgetClass::io)};
    for (const auto& step : steps) {
        const auto& entry = *step.entry;
        const auto path = repo.names.parse(entry.path);
        if (path.empty()) fail(Code::corrupt, "workspace delta cannot redefine the root");
        auto& dir = index->parent(path);
        const auto& name = path.back();
        const auto prev = indexedChild(&dir, name.key);
        if (!entry.mode) {
            if (!prev || prev->name.raw != name.raw) fail(Code::corrupt, "delta deletes an absent workspace path: " + entry.path);
            auto& slot = dir.children[name.key];
            slot.node.reset();
            if (!switching) slot.revision = std::max(slot.revision, step.revision);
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
        if (!switching) slot.revision = std::max(slot.revision, step.revision);
        if (!same || !slot.node)
            slot.node = index->make(name, same && entry.mode == directoryMode ? prev : nullptr);
        slot.node->entry = {"", entry.object, entry.size, entry.mode, id, switching ? 0 : step.revision};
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
        branch.lineage->revisions[target.base] = revision;
    } else {
        const auto node = branch.lookup(parts, parts.size());
        node->revision = revision;
        Branch::changedAt(*node, seq);
    }
}

static void inheritRevisions(Branch& target, Branch& previous, const std::vector<Entry>& changes,
                             const Projection& projection) {
    projectNamespaces(previous, &projection, false, [&](const auto& name, const auto& change) {
        target.namespaceRevisions.emplace(name, change);
    });
    target.root->revision = previous.root->revision;
    const auto seq = target.seq.load();
    const auto inherit = [&](std::string_view name) {
        if (name.empty()) return;
        auto parts = target.repo->names.parse(name);
        const auto before = projection.skipped(name) ? Ref{} : resolve(*previous.root, parts, true);
        const auto origin = projection.restored.find(name);
        const Entry* restored = origin != projection.restored.end() ? origin->second : nullptr;
        const auto after = resolve(*target.root, parts, true);
        const auto beforeMode = before ? before.mode() : restored ? restored->mode : 0;
        if (!beforeMode && !after) return;
        const auto beforeId = before ? before.id() : restored ? restored->fileId : 0;
        const auto same = beforeMode && after && beforeId == after.id() && beforeMode == after.mode() &&
            (before ? before.size() : restored->size) == after.size() &&
            (before ? before.object() : restored->object) == after.object();
        if (!same) target.namespaceRevisions[std::string(name)] = {seq, after ? after.mode() : beforeMode};
        if (after) {
            const auto revision = same ? (before ? before.revision(previous) : restored->revision) : seq;
            if (revision && after.revision(target) != seq) setRevision(target, parts, after, revision, seq);
        }
        if (!beforeMode || !after || beforeId != after.id() || ((beforeMode == directoryMode) != (after.mode() == directoryMode))) {
            parts.pop_back();
            const auto parent = resolve(*target.root, parts, true);
            if (parent && parent.mode() == directoryMode && parent.revision(target) != seq)
                setRevision(target, parts, parent, seq, seq);
        }
    };
    struct Visit {
        const decltype(inherit)& apply;
        void add(std::string_view path, std::string_view, uint64_t, uint32_t, uint64_t, uint64_t, uint64_t, bool) {
            apply(path);
        }
    } visit{inherit};
    const CheckpointControl control;
    const ProjectedRecords old(previous, &projection, control);
    old.each(visit);
    // Repeated paths are idempotent; no extra whole-tree name set is needed.
    for (const auto& entry : changes) inherit(entry.path);
}

static std::shared_ptr<Node> carryNode(Branch& target, Branch& previous, Ref source,
                                       const std::shared_ptr<Node>& parent, bool subtree, std::string_view path) {
    std::string name(path);
    return target.materialize(freezeNode(previous, source, subtree, {}, name), parent);
}

using HiddenRoots = std::set<std::string_view, std::less<>, BudgetAllocator<std::string_view>>;

static HiddenRoots carryRoots(const Projection& projection) {
    HiddenRoots roots{HiddenRoots::allocator_type(*projection.branch.repo->budget, BudgetClass::io)};
    for (const auto& path : projection.hidden) roots.emplace(path);
    for (const auto& [path, selected] : projection.restricted)
        if (selected->hiddenBelow) roots.emplace(path);
    for (auto at = roots.begin(); at != roots.end();) {
        auto path = *at;
        bool covered = false;
        for (auto slash = path.rfind('/'); slash != std::string_view::npos; slash = path.rfind('/')) {
            path = path.substr(0, slash);
            if (roots.count(path)) { covered = true; break; }
        }
        if (covered) at = roots.erase(at);
        else ++at;
    }
    return roots;
}

static void checkHiddenCollision(Branch& next, Branch& previous, const Projection& projection) {
    const auto conflict = [] {
        fail(Code::ephemeralConflict, "The switch intersects a live ignored entry. Move or remove the ignored entry and retry.");
    };
    const auto overlap = [&](const auto& self, Ref old, Ref incoming, std::string& path) -> void {
        if (!old || !incoming) return;
        const auto* selected = projection.hiddenRoot(path) ? nullptr : projection.restrictedDir(path);
        if (selected && !selected->hiddenBelow) return;
        next.repo->visit(Repo::collision);
        if (old.mode() != directoryMode || incoming.mode() != directoryMode ||
            old.id() != incoming.id() || old.name().raw != incoming.name().raw) conflict();
        const auto size = path.size();
        children(incoming, {}, [&](Ref child) {
            path += '/';
            path += child.name().raw;
            if (projection.skipped(path) || !selected ||
                (projection.restrictedDir(path) && projection.restrictedDir(path)->hiddenBelow))
                self(self, childRef(old, child.name().key), child, path);
            path.resize(size);
            return true;
        });
    };
    for (const auto name : carryRoots(projection)) {
        const auto parts = next.repo->names.parse(name);
        auto old = ref(previous.root.get()), incoming = ref(next.root.get());
        for (size_t i = 0; i < parts.size() && incoming; ++i) {
            old = childRef(old, parts[i].key);
            incoming = childRef(incoming, parts[i].key);
            next.repo->visit(Repo::collision);
            if (!incoming) next.repo->pruned(Repo::collision, name);
            if (i + 1 == parts.size()) {
                auto path = std::string(name);
                overlap(overlap, old, incoming, path);
            }
            else if (incoming && (incoming.mode() != directoryMode || old.id() != incoming.id() ||
                                 old.name().raw != incoming.name().raw)) conflict();
        }
    }
}

static void carryHidden(Branch& next, Branch& previous, const Projection& projection) {
    const auto seq = next.seq.load();
    std::set<uint64_t, std::less<>, BudgetAllocator<uint64_t>> retainedMoves{
        BudgetAllocator<uint64_t>(*next.repo->budget, BudgetClass::io)};
    const auto merge = [&](const auto& self, Ref from, Ref incoming, std::string& path) -> FrozenNodePtr {
        next.repo->visit(Repo::carry);
        const auto* selection = projection.hiddenRoot(path) ? nullptr : projection.restrictedDir(path);
        if (!from || (selection && !selection->hiddenBelow))
            return incoming ? freezeNode(next, incoming, true, {}, path) : FrozenNodePtr{};
        const auto old = freezeNode(previous, from, true, {}, path);
        if (!incoming && !selection) return old;
        if (incoming && selection) {
            bool changed = false;
            pathsIn(next.namespaceRevisions, path, [&](const auto& at) { changed |= at.second.revision == seq; });
            if (!changed) return old;
        }
        auto page = old->children;
        const auto length = path.size();
        const auto add = [&](const auto& name, Ref child, bool protectedRoute) {
            path += '/';
            path.append(name.raw.data(), name.raw.size());
            const auto former = childRef(ref(old.get()), name.key);
            const auto* nested = protectedRoute ? projection.restrictedDir(path) : nullptr;
            // Eligible slots belong entirely to the incoming image. Only
            // directories with remaining hidden slots need to be joined.
            const auto retained = !protectedRoute || (nested && nested->hiddenBelow)
                ? self(self, former, child, path)
                : child ? freezeNode(next, child, true, {}, path) : FrozenNodePtr{};
            page = DirectoryPage::set(next.repo->liveMemory, page, name.key, retained, seq);
            path.resize(length);
        };
        if (selection) for (const auto& name : selection->eligible) {
            const auto child = childRef(incoming, name.key);
            if (!child) add(name, {}, true);
        }
        if (incoming) children(incoming, {}, [&](Ref child) {
            const bool allowed = selection && std::any_of(selection->eligible.begin(), selection->eligible.end(),
                [&](const SelectedName& name) { return std::string_view(name.raw) == child.name().raw; });
            add(child.name(), child, allowed);
            return true;
        });
        auto frozen = std::allocate_shared<FrozenNode>(CountedAllocator<FrozenNode>(next.repo->liveMemory),
            old->base, old->lineage, old->name, old->id, incoming ? incoming.revision(next) : old->revision,
            seq, seq, directoryMode, FrozenFile(next.repo->temporary.metadata), std::move(page), next.repo->liveMemory);
        next.repo->directoryNodesBuilt.fetch_add(1, std::memory_order_relaxed);
        next.repo->directoryNodeBytes.fetch_add(sizeof(FrozenNode) + stringMemory(frozen->name.raw) +
            stringMemory(frozen->name.key), std::memory_order_relaxed);
        return frozen;
    };
    for (const auto name : carryRoots(projection)) {
        const auto parts = next.repo->names.parse(name);
        const auto source = resolve(*previous.root, parts, true);
        if (!source) continue;
        auto parent = next.root;
        bool conflict = false;
        Path prefix;
        for (size_t i = 0; i + 1 < parts.size(); ++i) {
            prefix.push_back(parts[i]);
            auto dir = next.child(parent, parts[i]);
            if (dir && (dir->mode != directoryMode || dir->name.raw != parts[i].raw)) {
                conflict = true;
                break;
            }
            if (!dir) {
                const auto from = resolve(*previous.root, prefix, true);
                dir = carryNode(next, previous, from, parent, false, name);
                parent->children[parts[i].key] = dir;
                parent->changeSlot(parts[i].key, seq);
                Branch::changedAt(*parent, seq);
            }
            parent = std::move(dir);
        }
        if (conflict) continue;
        auto path = std::string(name);
        auto page = merge(merge, source, childRef(ref(parent.get()), parts.back().key), path);
        parent->children[parts.back().key] = next.materialize(page, parent);
        parent->changeSlot(parts.back().key, seq);
        Branch::changedAt(*parent, seq);
        if (source.mode() == directoryMode) next.repo->pruned(Repo::carry, path);
        next.unprojected = true;
        pathsIn(previous.moveTargets, name, [&](const auto& entry) {
            next.repo->visit(Repo::move);
            const auto at = resolve(*next.root, next.repo->names.parse(entry.first), true);
            if (projection.skipped(entry.first) && at && at.id() == entry.second) retainedMoves.insert(entry.second);
        });
    }
    // Do not create a second live name for the restored durable source.
    // The projected checkpoint can restore it without linking it in the mount.
    for (const auto& [source, _] : projection.restored) {
        const auto parts = next.repo->names.parse(source);
        const auto installed = resolve(*next.root, parts, true);
        const auto old = resolve(*previous.root, parts, true);
        if (!installed || !retainedMoves.count(installed.id()) || (old && old.id() == installed.id())) continue;
        const auto parent = next.lookup(parts, parts.size() - 1);
        parent->children[parts.back().key] = old ? carryNode(next, previous, old, parent, true, source) : nullptr;
        parent->changeSlot(parts.back().key, seq);
        Branch::changedAt(*parent, seq);
    }
}

static void inheritMoves(Branch& next, const Branch& previous, const std::vector<Entry>& changes) {
    if (previous.moveTargets.empty()) return;
    std::set<std::string_view, std::less<>, BudgetAllocator<std::string_view>> accepted{
        BudgetAllocator<std::string_view>(*next.repo->budget, BudgetClass::io)};
    for (const auto& entry : changes) if (entry.mode && entry.protectPath) accepted.emplace(entry.path);
    for (const auto& [path, id] : previous.moveTargets) {
        next.repo->visit(Repo::move);
        if (accepted.count(path)) continue;
        const auto at = resolve(*next.root, next.repo->names.parse(path), true);
        if (at && at.id() == id) {
            next.moveTargets.emplace(path, id);
            next.moveOrigins.emplace(id, previous.moveOrigins.at(id));
        }
    }
    if (!next.moveOrigins.empty()) for (const auto& [path, entry] : previous.originScaffolds)
        next.originScaffolds.emplace(path, entry);
}

template<class Verify>
static uint64_t restore(Branch& branch, const Tail& tail, std::string_view id, bool exact, bool certified, Verify verify) {
    const std::string receipt(id);
    auto& repo = *branch.repo;
    ManifestInput input(repo.temporary, openData(repo.checkpointDir, (receipt + ".checkpoint").c_str()));
    input.expect("OMPC02");
    {
        ChargedText header(*repo.budget);
        if (input.text(header) != repo.baselineId || input.text(header) != branch.group)
            fail(Code::corrupt, "workspace checkpoint has a different input tree or group");
    }
    const auto generation = input.number();
    const auto seq = input.number();
    if (!generation || generation > tail.generation || (exact && seq != tail.seq))
        fail(Code::corrupt, "workspace checkpoint does not match its durable sequence and generation");
    if (seq > tail.seq) fail(Code::unconfirmed, "workspace checkpoint was captured but not published to the native journal: " + receipt);
    if (certified || id != tail.id) branch.repo->requireReceipt(receipt);
    const auto nextId = input.number();
    if (nextId < branch.nextId) fail(Code::corrupt, "checkpoint file identity watermark precedes baseline");
    const auto count = input.number();
    if (count > input.remaining() / 49) fail(Code::corrupt, "workspace checkpoint entry count is invalid");
    using EntryRefs = std::vector<IndexEntryRef, BudgetAllocator<IndexEntryRef>>;
    EntryRefs entries{EntryRefs::allocator_type(*repo.budget, BudgetClass::io)};
    entries.reserve(static_cast<size_t>(count));
    for (uint64_t i = 0; i < count; ++i) {
        ChargedText names(*repo.budget);
        Entry entry{input.text(names), input.text(names), input.number()};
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
            entryType(entry, true);
            if (branch.durable.count(entry.path) || branch.durablePathRevisions.count(entry.path))
                fail(Code::corrupt, "duplicate workspace checkpoint path: " + entry.path);
            if (entry.revision) branch.durablePathRevisions.emplace(entry.path, entry.revision);
            const auto parts = repo.names.parse(entry.path);
            const auto* base = exactIndexPath(repo.root, parts);
            if (!net) {
                if (!entry.revision || !base || entry.fileId != base->entry.fileId || entry.mode != base->entry.mode ||
                    entry.size != base->entry.size || entry.object != base->entry.object)
                    fail(Code::corrupt, "invalid baseline observation in workspace checkpoint: " + entry.path);
                entries.push_back({&base->entry, entry.revision});
                continue;
            }
            entry.baseFileId = base ? base->entry.fileId : 0;
            if (entry.mode && entry.fileId >= 2 && entry.fileId < repo.nextId) {
                const auto& original = repo.baselineIds[entry.fileId - 2]->entry;
                if (original.path != entry.path) {
                    branch.moveOrigins.emplace(entry.fileId, original);
                    branch.moveTargets.emplace(entry.path, entry.fileId);
                }
            }
            // The restored sparse image already owns the identity and
            // object strings. Index installation borrows them instead of
            // materializing another full vector of Entry values.
            auto key = entry.path;
            const auto at = branch.durable.emplace(std::move(key), std::move(entry)).first;
            entries.push_back({&at->second, at->second.revision});
        }
    }
    const auto namespaceCount = input.number();
    if (namespaceCount > input.remaining() / 17) fail(Code::corrupt, "invalid workspace namespace revision count");
    for (uint64_t i = 0; i < namespaceCount; ++i) {
        ChargedText pathStorage(*repo.budget);
        auto path = input.text(pathStorage);
        const auto revision = input.number();
        if (branch.repo->names.parse(path).empty() || !revision || revision > seq ||
            !branch.namespaceRevisions.emplace(path, NamespaceChange{revision}).second)
            fail(Code::corrupt, "invalid workspace namespace revision");
        auto& seen = branch.durablePathRevisions[path].revision;
        seen = std::max(seen, revision);
    }
    input.done(id);
    branch.seq = seq;
    branch.nextId = nextId;
    if (!certified && !entries.empty()) verify(entries);
    branch.useIndex(installIndex(repo, entries));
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
            info = {{}, child.id(), child.revision(*branch_), child.size(), child.mode(), child.readOnlyAttribute()};
        }
        return emit(child.name().raw, info) && --limit != 0;
    });
}

std::vector<Info> View::list(const Handle& handle, std::string_view marker, size_t limit, uint64_t revision) const {
    std::vector<Info> result;
    const auto append = [&](std::string_view name, const Info& info) {
        result.push_back({std::string(name), info.fileId, info.revision, info.size, info.mode, info.readOnlyAttribute});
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
    auto& memory = branch_->repo->liveMemory;
    auto node = std::allocate_shared<Node>(CountedAllocator<Node>(memory), nullptr, name, id, mode,
        branch_->privateBlocks, branch_->privateNodes, branch_->repo->temporary.metadata, memory);
    node->parent = parent;
    branch_->markPending();
    parent->children[name.key] = node;
    branch_->nextId = std::max(branch_->nextId, id + 1);
    parent->revision = branch_->update(*node, 0, 0, 0, true, false, true);
    parent->changeSlot(name.key, parent->revision);
    Handle handle;
    handle.file_ = std::make_unique<OpenFile>(branch_, std::move(node), true);
    return handle;
}

size_t View::read(Handle& handle, uint64_t offset, void* data, size_t length) const {
    const auto node = require(*branch_, handle.file_.get());
    auto& open = *handle.file_;
    std::lock_guard operation(open.operation);
    std::shared_lock tree(branch_->tree);
    branch_->active();
    std::unique_lock file(node->lock);
    if (node->mode == directoryMode) fail(Code::isDirectory, "workspace handle refers to a directory");
    const auto count = static_cast<size_t>(offset < node->size ? std::min<uint64_t>(length, node->size - offset) : 0);
    if (!count && (!length || offset || node->size)) return 0;
    const auto frozen = node->freeze(offset, offset + count, branch_->repo->budget.get());
    const auto revision = node->revision, observation = open.observed;
    file.unlock();
    tree.unlock();
    branch_->repo->objects.immediateGit([&] {
        if (count) branch_->readFile(frozen, offset, static_cast<unsigned char*>(data), count);
        else branch_->verifyEmpty(frozen);
    });
    // A whole preimage belongs to the live handle, not an unbounded
    // per-handle heap string. It follows the same resident/anonymous pool policy.
    PrivateStorage::Range preimage;
    if (open.writer.load() && !offset && count && count == frozen.size && count <= ioChunk)
        preimage = branch_->repo->temporary.store(data, count, nullptr);
    tree.lock();
    branch_->active();
    if (count) {
        file.lock();
        if (open.observed == observation) {
            if (!open.anchored || (!offset && count == frozen.size)) open.observed = revision;
            if (preimage && open.writer.load()) {
                open.preimage = std::move(preimage);
                open.preimageRevision = revision;
            }
            open.anchored = true;
        }
    }
    return count;
}

void View::verifyEmpty(const Handle& handle) const {
    std::shared_lock tree(branch_->tree);
    branch_->active();
    const auto node = require(*branch_, handle.file_.get());
    std::unique_lock file(node->lock);
    if (node->mode == directoryMode || node->size || node->objectSize) return;
    const auto frozen = node->freeze(0, 0, branch_->repo->budget.get());
    file.unlock();
    tree.unlock();
    branch_->repo->objects.immediateGit([&] { branch_->verifyEmpty(frozen); });
    tree.lock();
    branch_->active();
}

size_t View::write(Handle& handle, uint64_t requestedOffset, const void* data, size_t requestedLength, bool append,
                   bool constrained, const std::atomic_bool* cancelled) {
    const auto node = require(*branch_, handle.file_.get());
    auto& open = *handle.file_;
    auto& repo = *branch_->repo;
    auto grant = repo.budget->reserve(BudgetClass::io, requestedLength ? 2 * blockSize : 0, cancelled);
    std::lock_guard operation(open.operation);
    PrivateStorage::Scratch writeWindow(repo.temporary, std::move(grant));
    Block base, copy;
    writeWindow.pin();
    for (unsigned attempt = 0; attempt < 3; ++attempt) {
        std::shared_lock tree(branch_->tree);
        branch_->mutableView();
        std::unique_lock file(node->lock);
        currentWriter(open);
        checkWriteCancelled(cancelled);
        const auto offset = append ? node->size : requestedOffset;
        const auto length = constrained
            ? static_cast<size_t>(offset < node->size ? std::min<uint64_t>(requestedLength, node->size - offset) : 0)
            : requestedLength;
        if (!length) return 0;
        if (offset > maxFileSize || length > maxFileSize - offset) fail(Code::resource, "workspace file extent is too large");
        const auto end = offset + length;
        const auto first = offset - offset % blockSize;
        const auto limit = (end + blockSize - 1) / blockSize * blockSize;
        const bool growing = end > node->size;
        const auto revision = node->revision, representation = node->representation;
        const auto backing = node->body ? node->body->backing : nullptr;
        const std::string_view proposal(static_cast<const char*>(data), length);
        const bool whole = open.observed != revision && !append && !offset && canReconcileWhole(open, proposal);
        const bool concurrent = !whole && hasConcurrentEdit(open, offset, end, growing || append);
        if (concurrent && node->size > ioChunk)
            fail(Code::stale, "stale write needs a provably compatible text version and complete character boundaries");
        const bool reconcile = whole || concurrent;
        const auto frozen = node->freeze(reconcile ? 0 : first, reconcile ? std::max(limit, node->size) : limit, repo.budget.get());
        const auto preimage = open.preimage;
        const bool havePreimage = preimage && preimage->size == frozen.size;
        const bool observedCurrent = havePreimage && !growing && open.preimageRevision == revision;

        // The named tree and file lock are not needed while reading the
        // detached input, evicting a payload, or writing private extents.
        file.unlock();
        tree.unlock();
#ifdef OMP_WORKSPACE_BUDGET_TEST
        if (!attempt && privateWritePinnedForTest) privateWritePinnedForTest(branch_->group);
#endif
        const auto inputSize = static_cast<size_t>(frozen.size);
        const auto headBytes = reconcile ? inputSize : 0;
        const auto preimageBytes = (reconcile || observedCurrent) && havePreimage ? inputSize : 0;
        PrivateStorage::Scratch extra(repo.temporary, headBytes + preimageBytes, true);
        std::unique_ptr<char[]> head(headBytes ? new char[headBytes] : nullptr);
        std::unique_ptr<unsigned char[]> observedData(preimageBytes ? new unsigned char[preimageBytes] : nullptr);
        extra.pin();
        const unsigned char* observed = nullptr;
        std::string_view observedText;
        const auto headView = headBytes ? std::string_view(head.get(), headBytes) : std::string_view{};
        if (observedData) {
            if (reconcile) {
                repo.temporary.read(preimage, 0, observedData.get(), preimageBytes, cancelled);
                observedText = {reinterpret_cast<const char*>(observedData.get()), preimageBytes};
                if (observedCurrent) observed = observedData.get();
            } else {
                try {
                    repo.temporary.read(preimage, 0, observedData.get(), preimageBytes, cancelled);
                    observed = observedData.get();
                } catch (const TemporaryReadError&) {
                    // This auxiliary image is not needed to overwrite current
                    // bytes; only a stale merge requires it to be readable.
                }
            }
        }
        bool wasCurrent = !reconcile;
        auto replaceFirst = first, replaceLimit = limit;
        StagedWrite stage(repo.temporary.metadata, end);
        const auto current = [&] {
            branch_->mutableView();
            currentWriter(open);
            checkWriteCancelled(cancelled);
            return node->revision == revision && node->representation == representation;
        };
        const bool prepared = repo.objects.immediateGit([&] {
            if (reconcile) {
                branch_->readFile(frozen, 0, reinterpret_cast<unsigned char*>(head.get()), headBytes, cancelled);
            }
            if (whole) {
                size_t mergedFirst = headBytes, mergedLast = 0;
                if (reconcileWhole(observedText, proposal, headView, head.get(), mergedFirst, mergedLast)) {
                    if (mergedLast) {
                        replaceFirst = mergedFirst - mergedFirst % blockSize;
                        replaceLimit = (mergedLast + blockSize - 1) / blockSize * blockSize;
                        const auto count = static_cast<size_t>(std::min(replaceLimit, frozen.size) - replaceFirst);
                        stageWrite(*branch_, frozen, replaceFirst, headView.substr(
                            static_cast<size_t>(replaceFirst), count), observed, stage, base, copy, cancelled);
                        stage.changedFirst = mergedFirst;
                        stage.changedLast = mergedLast;
                    }
                    return true;
                }
                tree.lock();
                file.lock();
                if (!current()) return false;
                wasCurrent = !hasConcurrentEdit(open, offset, end, growing || append);
                file.unlock();
                tree.unlock();
            }
            if ((concurrent || !wasCurrent) &&
                !commutableText(observedText, static_cast<size_t>(offset), static_cast<size_t>(end), proposal, headView))
                fail(Code::stale, "stale write needs a provably compatible text version and complete character boundaries");
            stageWrite(*branch_, frozen, offset, proposal, observed, stage, base, copy, cancelled);
            return true;
        }, cancelled);
        if (!prepared) continue;
        std::optional<BodyEdit> detached;
        if (backing && (stage.edited || growing)) detached.emplace(*backing, repo.temporary.metadata,
            [&](uint64_t start, uint64_t end) { return end <= replaceFirst || start >= replaceLimit; });
        tree.lock();
        file.lock();
        // Only detached bytes have been written, so a fresh attempt can
        // apply the original stale-writer rules to the superseding edit.
        if (!current()) continue;
        if (!stage.edited && !growing) {
            if (wasCurrent) open.observed = revision;
            open.anchored = true;
            return length;
        }
        branch_->markPending(cancelled);
        const bool unchanged = stage.changedFirst == end;
        const auto published = branch_->update(*node, open.token, unchanged ? 0 : stage.changedFirst, stage.changedLast,
                                               growing, unchanged && !growing);
        if (detached) detached->install(*node);
        replaceRanges(*node, replaceFirst, replaceLimit, stage.ranges);
        if (growing) node->size = end;
        branch_->noteBodyEdit(*node);
        open.anchored = true;
        open.preimage.reset();
        if (wasCurrent) open.observed = published;
        return length;
    }
    fail(Code::stale, "workspace file kept changing while staging a write");
}

void View::truncate(Handle& handle, uint64_t size, const std::atomic_bool* cancelled) {
    if (size > maxFileSize) fail(Code::resource, "workspace file extent is too large");
    const auto node = require(*branch_, handle.file_.get());
    auto& open = *handle.file_;
    std::lock_guard operation(open.operation);
    std::shared_lock tree(branch_->tree);
    branch_->mutableView();
    std::lock_guard file(node->lock);
    currentWriter(open);
    checkWriteCancelled(cancelled);
    hasConcurrentEdit(open, 0, 0, true);
    const auto old = node->size;
    if (size == old) {
        open.observed = node->revision;
        return;
    }
    std::optional<BodyEdit> detached;
    if (node->body) detached.emplace(*node->body->backing, branch_->repo->temporary.metadata,
        [size](uint64_t start, uint64_t) { return start < size; });
    branch_->markPending(cancelled);
    open.observed = branch_->update(*node, open.token, std::min(old, size), std::max(old, size), true);
    if (detached) detached->install(*node);
    if (size < old) {
        const auto first = node->ranges.lower_bound(size);
        size_t removed = 0;
        for (auto at = first; at != node->ranges.end(); ++at) removed += coveredBlocks(at->first, at->second.end);
        node->ranges.erase(first, node->ranges.end());
        if (!node->ranges.empty()) {
            const auto at = std::prev(node->ranges.end());
            if (at->second.end > size) {
                removed += coveredBlocks(at->first, at->second.end) - coveredBlocks(at->first, size);
                at->second.end = size;
            }
        }
        node->countRanges(node->rangeBlocks - removed);
        node->visible = std::min(size, node->visible);
        if (!size) {
            node->object.clear();
            node->objectSize = 0;
            node->objectDetached = true;
        }
    }
    node->size = size;
    branch_->noteBodyEdit(*node);
    open.anchored = true;
    open.preimage.reset();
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

#ifdef _WIN32
void View::setReadOnlyAttribute(const Handle& handle, bool readOnly) {
    std::unique_lock guard(branch_->tree);
    branch_->mutableView();
    const auto node = require(*branch_, handle.file_.get());
    if (node->mode == directoryMode) fail(Code::isDirectory, "workspace handle refers to a directory");
    if (!node->linked) fail(Code::stale, "workspace file was removed or replaced");
    if (node->deleting()) fail(Code::deletePending, "workspace entry is pending deletion");
    if (node->readOnlyAttribute == readOnly) return;

    if (readOnly) {
        if (node->base || branch_->moveOrigins.count(node->id))
            fail(Code::accessDenied, "cannot change the Windows attribute of a workspace source");
        const auto path = livePath(*branch_, node);
        if (branch_->durable.count(path) || (!branch_->protectedPaths.empty() &&
            branch_->protectedPaths.count(pathKey(branch_->repo->names.parse(path)))))
            fail(Code::accessDenied, "cannot change the Windows attribute of a protected workspace path");
    }

    // Rebuild affected carry pages without changing a saved mode or revision.
    Branch::prepareChangedPath(*node);
    node->readOnlyAttribute = readOnly;
}
#endif

static void validateDeletion(const OpenFile& open, Node& node) {
    canChangeName(open, node);
    if (node.mode == directoryMode && !emptyDirectory(node)) fail(Code::notEmpty, "workspace directory is not empty");
}

static void unlink(Branch& branch, const std::shared_ptr<Node>& node, Node& parent, uint64_t token) {
    auto path = livePath(branch, node);
    const auto revision = branch.update(*node, token, 0, 0, true, false, true);
    finishMove(branch, *node, path);
    branch.namespaceRevisions[std::move(path)] = {revision, node->mode};
    if (node->deleting()) {
        branch.updateDeleteFence(*node, false);
        node->deleteDisposition = false;
        node->deleteOnCloseOwner = 0;
    }
    parent.revision = revision;
    parent.changeSlot(node->name.key, revision);
    parent.children.at(node->name.key).reset();
    branch.forgetBody(*node);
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
    node->strings.resize(stringMemory(node->name.raw) + stringMemory(node->name.key) + stringMemory(node->object));
    node->parent = dest;
    if (existing && existing != node) {
        finishMove(*branch_, *existing, livePath(*branch_, existing));
        branch_->forgetBody(*existing);
        existing->linked = false;
        existing->parent.reset();
    }
    const auto revision = branch_->update(*node, handle.file_->token, 0, 0, true, false, true);
    parent->revision = dest->revision = revision;
    parent->changeSlot(oldKey, revision);
    dest->changeSlot(node->name.key, revision);
    Branch::changedAt(*parent, revision);
    auto current = livePath(*branch_, node);
    auto& memory = branch_->repo->liveMemory;
    const auto relocation = std::allocate_shared<const NamespaceMove>(CountedAllocator<NamespaceMove>(memory),
        memory, previous, current);
    recordMove(*branch_, ref(node.get()), previous, current, revision, relocation);
    handle.file_->observed = handle.file_->namespaceObserved = revision;
}

static void scheduleIdle(const std::shared_ptr<Branch>& branch) noexcept {
    try {
        branch->repo->scheduleSharing(branch);
    } catch (const std::system_error&) {
        // Thread creation failure cannot undo a published tail or protection.
    } catch (const std::bad_alloc&) {
        // The pending frontier remains available to a later flush or capture.
    }
}

void View::protectPaths(const std::vector<std::string>& paths) {
    if (paths.empty()) return;
    std::unique_lock guard(branch_->tree);
    branch_->writableTree();
    const auto version = branch_->protectionVersion;
    for (const auto& path : paths) {
        const auto parts = branch_->repo->names.parse(path);
        if (parts.empty()) fail(Code::invalidPath, "workspace root cannot be a protected path");
        branch_->protect(parts);
    }
    const bool pending = version != branch_->protectionVersion && branch_->pendingBodies &&
        !branch_->writable.load() && !branch_->restoreHeld();
    guard.unlock();
    if (pending) scheduleIdle(branch_);
}

void View::restoreMoveOrigins(const std::vector<Entry>& sources) {
    if (sources.empty()) return;
    std::unique_lock guard(branch_->tree);
    branch_->writableTree();
    using Moves = std::unordered_map<uint64_t, const Entry*, std::hash<uint64_t>, std::equal_to<uint64_t>,
        BudgetAllocator<std::pair<const uint64_t, const Entry*>>>;
    Moves moved{Moves::allocator_type(*branch_->repo->budget, BudgetClass::io)};
    for (const auto& source : sources) {
        entryType(source, false);
        if (!source.fileId || branch_->repo->names.parse(source.path).empty())
            fail(Code::invalidPath, "invalid workspace move preimage");
        moved.emplace(source.fileId, &source);
    }
    std::set<std::string_view, std::less<>, BudgetAllocator<std::string_view>> scaffolds{
        BudgetAllocator<std::string_view>(*branch_->repo->budget, BudgetClass::io)};
    const auto install = [&](const Entry& source, uint32_t mode) {
        if ((source.mode == directoryMode) != (mode == directoryMode))
            fail(Code::corrupt, "workspace move preimage changed entry type");
        branch_->moveOrigins.insert_or_assign(source.fileId, source);
        auto ancestor = std::string_view(source.path);
        for (auto slash = ancestor.rfind('/'); slash != std::string_view::npos; slash = ancestor.rfind('/')) {
            ancestor = ancestor.substr(0, slash);
            scaffolds.emplace(ancestor);
        }
    };
    const auto confirm = [&](uint64_t id, std::string_view path) {
        const auto match = moved.find(id);
        if (match == moved.end()) return false;
        const auto& source = *match->second;
        moved.erase(match);
        if (source.path != path) {
            install(source, branch_->moveOrigins.at(id).mode);
            return false;
        }
        // Only evidence of this exact saved identity settles the move. A
        // historic path protection can refer to a wholly different file.
        branch_->moveOrigins.erase(id);
        branch_->ignoredMoves.erase(id);
        return true;
    };
    for (auto at = branch_->moveTargets.begin(); at != branch_->moveTargets.end();) {
        if (confirm(at->second, at->first)) at = branch_->moveTargets.erase(at);
        else ++at;
    }
    for (auto at = branch_->endedMoves.begin(); at != branch_->endedMoves.end();) {
        if (confirm(at->first, at->second.target)) at = branch_->endedMoves.erase(at);
        else ++at;
    }
    for (const auto& [path, entry] : branch_->durable) if (entry.mode) {
        const auto match = moved.find(entry.fileId);
        if (match == moved.end() || match->second->path == path) continue;
        const auto at = resolve(*branch_->root, branch_->repo->names.parse(path), true);
        if (!at || at.id() != entry.fileId) continue;
        install(*match->second, entry.mode);
        branch_->moveTargets[path] = entry.fileId;
    }
    for (const auto& source : sources) if (source.mode == directoryMode && scaffolds.count(source.path))
        branch_->originScaffolds.insert_or_assign(source.path, source);
    ++branch_->protectionVersion;
    branch_->unprojected = true;
    const bool pending = branch_->pendingBodies && !branch_->writable.load() && !branch_->restoreHeld();
    guard.unlock();
    if (pending) scheduleIdle(branch_);
}

enum class FlushOutcome { done, sharing, retry };

static FlushOutcome flushCurrent(Branch& branch, bool whenIdle, const CheckpointControl& control) {
    for (unsigned attempt = 0; attempt < 3; ++attempt) {
        checkCancelled(control);
        std::unique_lock capture(branch.captureLock, std::defer_lock);
        if (!whenIdle) capture.lock();
        else if (!capture.try_lock()) return FlushOutcome::retry;
        std::unique_lock tree(branch.tree);
        if (!whenIdle) branch.active();
        if (branch.retired || branch.sealed || branch.readonly || branch.restoreHeld() ||
            (whenIdle && branch.writable.load())) return FlushOutcome::done;
        branch.active();
        const bool clean = !branch.tail.dirty && !branch.unprojected && branch.seq.load() == branch.tail.seq;
        if (clean) {
            if (!branch.pendingBodies || branch.writable.load()) return FlushOutcome::done;
            if (branch.sharingProof == std::make_pair(branch.seq.load(), branch.protectionVersion)) return FlushOutcome::sharing;
        }
        try {
            const Projection projection(branch, tree, control, false);
            prepareCheckpoint(branch, tree, projection, control, [&] {
                if (whenIdle && branch.writable.load()) throw Reselect{};
            });
            if (!whenIdle || !branch.writable.load()) fixed(branch, false, true, control, &projection);
            if (!branch.pendingBodies || branch.writable.load()) return FlushOutcome::done;
            // All eligible bodies were adopted into ordinary objects above.
            // Remaining pending bodies are only temporary at this exact proof.
            branch.sharingProof.emplace(branch.seq.load(), branch.protectionVersion);
            return FlushOutcome::sharing;
        } catch (const Reselect&) {
            // Release the capture fence before trying a newer edit. A hot
            // writer must not indefinitely block other flushes and captures.
        } catch (const ScratchBusy& error) {
            if (whenIdle) return FlushOutcome::retry;
            fail(Code::writersPending, error.what());
        } catch (const Error& error) {
            if (whenIdle && error.code == Code::resource) return FlushOutcome::retry;
            // A content catalog can change while the unlocked checkpoint
            // producer verifies a winner. Retry selection, not the journal.
            if (error.code != Code::stale) throw;
        }
    }
    if (!whenIdle) fail(Code::writersPending, "workspace changed during flush; retry after the writers are idle");
    return FlushOutcome::retry;
}

static FlushOutcome flushProjected(Branch& branch, bool whenIdle, const CheckpointControl& control = {}) {
    auto& objects = branch.repo->objects;
    const auto save = [&] { return flushCurrent(branch, whenIdle, control); };
    return objects.deferNamespaceGit() ? objects.outsideNamespaceGit(save) : save();
}

static FlushOutcome flushIdle(Branch& branch, const CheckpointControl& control = {}) noexcept {
    if (branch.journalUncertain.load()) return FlushOutcome::done;
    try {
        return flushProjected(branch, true, control);
    } catch (const TemporaryReadError&) {
        // A failed live read never published a tail; explicit or idle flush can retry.
    } catch (const Error& error) {
        if (error.code == Code::resource || error.code == Code::stale) return FlushOutcome::retry;
        if (error.code != Code::staleGeneration && error.code != Code::readOnly &&
            error.code != Code::cancelled && error.code != Code::writersPending) branch.journalUncertain = true;
    } catch (...) { branch.journalUncertain = true; }
    return FlushOutcome::done;
}

void detail::Repo::runSharing() {
    const CheckpointControl control{&sharingStopped};
    for (;;) {
        std::shared_ptr<Branch> branch;
        ShareDelay delay{};
        {
            std::unique_lock queue(sharingLock);
            sharingReady.wait(queue, [&] { return sharingStopped.load() || !sharingQueue.empty(); });
            if (sharingStopped.load()) return;
            const auto at = sharingQueue.begin();
            const auto due = at->first;
            if (due > ShareClock::now()) {
                sharingReady.wait_until(queue, due);
                continue;
            }
            branch = at->second.branch.lock();
            delay = at->second.delay;
            sharingQueue.erase(at);
            if (branch) branch->sharingQueued = false;
        }
        if (!branch) continue;
        bool retry = false;
        try {
            const auto outcome = flushIdle(*branch, control);
            if (outcome == FlushOutcome::retry) retry = true;
            else if (outcome == FlushOutcome::sharing) {
                std::unique_lock seal(branch->sealLock, std::try_to_lock);
                if (!seal.owns_lock()) retry = true;
                else {
                    std::unique_lock tree(branch->tree);
                    const auto proof = branch->sharingProof;
                    const auto fence = [&] {
                        if (proof != std::make_pair(branch->seq.load(), branch->protectionVersion) ||
                            branch->retired || branch->sealed || branch->journalUncertain.load() || branch->writable.load())
                            throw Reselect{};
                    };
                    retry = sealPending(*branch, tree, control, fence) && delay < ShareDelay(250);
                }
            }
        } catch (const Reselect&) {
            // Re-run selection against the latest namespace; an active
            // writer stops the job until its normal release notification.
            retry = true;
        } catch (const Error& error) {
            retry = error.code == Code::resource;
        } catch (const std::bad_alloc&) {
            // Nothing was installed by the failed allocation.
        }
        if (retry) {
            // Transient budget/reservation pressure clears without a writer
            // event. Keep other ready groups ahead of these delayed retries.
            try {
                scheduleSharing(branch, std::clamp(2 * delay, ShareDelay(10), ShareDelay(250)));
            } catch (const std::bad_alloc&) {
                // A later flush or capture can consume the pending frontier.
            }
        }
    }
}

void View::flush() {
    if (flushProjected(*branch_, false) != FlushOutcome::done) scheduleIdle(branch_);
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
    return branch.writeFence([&](const Node& owner) {
        if (&owner == node->get()) return true;
        for (auto parent = owner.parent.lock(); parent; parent = parent->parent.lock())
            if (parent == *node) return true;
        return false;
    });
}

[[noreturn]] static void rejectWriteFence(const Branch& branch, const std::shared_ptr<Node>& blocked) {
    if (!blocked) fail(Code::writersPending, "workspace has writable handles or pending deletions without a live path");
    const auto path = livePath(branch, blocked);
    fail(Code::writersPending, "workspace has writable handles or pending deletions at " + (path.empty() ? "." : path));
}

static void requireNoWriters(const Branch& branch) {
    if (!branch.writable.load()) return;
    const auto blocked = branch.writeFence([](const Node&) { return true; });
    if (blocked || branch.writable.load()) rejectWriteFence(branch, blocked);
}

static Checkpoint stableCapture(Branch& branch, bool publishTail, const std::vector<std::string>* paths,
                                const CheckpointControl& control = {}) {
    auto& objects = branch.repo->objects;
    if (objects.deferNamespaceGit())
        return objects.outsideNamespaceGit([&] { return stableCapture(branch, publishTail, paths, control); });
    const auto seal = lockSharing(branch, control);
    std::lock_guard capture(branch.captureLock);
    std::unique_lock guard(branch.tree);
    branch.writableTree();
    const auto requireScope = [&] {
        if (!paths) requireNoWriters(branch);
        else if (branch.writable.load()) {
            for (const auto& path : *paths)
                if (auto blocked = intersectingWriteFence(branch, path)) rejectWriteFence(branch, blocked);
        }
    };
    requireScope();
    checkCancelled(control);
    if (branch.restoreHeld()) return fixed(branch, true, publishTail, control);
    try {
        const Projection projection(branch, guard, control, paths != nullptr);
        prepareCheckpoint(branch, guard, projection, control, requireScope);
        const auto fence = [&] {
            if (!projection.current()) throw Reselect{};
            requireScope();
            projection.requireRulesIdle();
        };
        if (auto interrupted = sealPending(branch, guard, control, fence)) std::rethrow_exception(interrupted);
        fence();
        return fixed(branch, true, publishTail, control, &projection);
    } catch (const Reselect&) {
        fail(Code::stale, "workspace changed while saving live content");
    }
}

Checkpoint View::checkpoint(const std::vector<std::string>* paths, const CheckpointControl& control) {
    return stableCapture(*branch_, true, paths, control);
}
Checkpoint View::capture(const std::vector<std::string>* paths) { return stableCapture(*branch_, false, paths); }

ViewCheckpointStatus View::checkpointStatus() const {
    std::shared_lock tree(branch_->tree);
    std::lock_guard order(branch_->order);
    const auto& tail = branch_->tail;
    return {branch_->seq.load(), tail.seq, tail.id, tail.dirty, branch_->journalUncertain.load()};
}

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
    branch_->unprojected = !abandon;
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
    if (flushIdle(*branch_) != FlushOutcome::done) scheduleIdle(branch_);
}
Usage View::usage() const {
    return {branch_->privateBlocks.load(), branch_->repo->objects.bytes(), writableHandles(),
        branch_->privateNodes.load(), branch_->repo->indexedNodesBuilt.load()};
}

Engine::Engine(std::filesystem::path objectDir, std::filesystem::path checkpointDir,
               std::string baselineId, const std::vector<Entry>& entries,
               const std::filesystem::path& projectDirectory, size_t cleanBudget, std::shared_ptr<Budget> budget,
               GitDeltaGrant grant, GitDeltaGrantCharge* decodedGrantCharge)
    : views_(std::make_unique<Views>()) {
    if (!isHash(baselineId)) fail(Code::invalidPath, "invalid workspace baseline identity");
    if (!budget) {
        const auto extra = cleanBudget - std::min(cleanBudget, defaultCleanBudget);
        if (extra > SIZE_MAX - defaultBudgetBytes) fail(Code::resource, "workspace clean budget exceeds limit");
        budget = std::make_shared<Budget>(defaultBudgetBytes + extra, defaultIoHeadroomBytes, defaultCompletionBytes);
    }
    repo_ = std::make_shared<Repo>(std::move(objectDir), checkpointDir, std::move(baselineId), projectDirectory, cleanBudget,
        std::move(budget), std::move(grant), decodedGrantCharge);
    for (const auto& entry : entries) repo_->insert(entry);
    repo_->baselineMemory.resize(repo_->assignIdentities(repo_->root));
    repo_->nextDynamicId = repo_->reservedThrough = repo_->readIdentityReservation();
}

void Engine::bindTemporaryMount(const std::filesystem::path& path) { repo_->temporary.pool.exclude(path); }

bool Engine::caseSensitiveNames() const noexcept { return repo_->names.caseSensitive(); }

CacheStats Engine::stats() const {
    const auto pending = repo_->pendingBodies.current.load(std::memory_order_relaxed);
    const auto sealing = repo_->sealingBodies.current.load(std::memory_order_acquire);
    auto result = repo_->objects.stats();
    result.indexBytes = repo_->indexMemory.current.load();
    result.indexPeakBytes = std::max(result.indexBytes, repo_->indexMemory.peak.load());
    const auto& temporary = repo_->temporary;
    const auto pool = temporary.pool.stats();
    result.privateResidentBytes = temporary.resident.current.load();
    result.privateResidentPeakBytes = std::max(result.privateResidentBytes, temporary.resident.peak.load());
    result.privateResidentBudgetBytes = PrivateStorage::residentBudget;
    result.privateBufferBudgetBytes = PrivateStorage::bufferBudget + repo_->budget->snapshot().completionLimitBytes;
    result.privateBufferBytes = temporary.buffers.current.load();
    result.privateBufferPeakBytes = std::max(result.privateBufferBytes, temporary.buffers.peak.load());
    result.privateRangeBytes = temporary.metadata.current.load();
    result.privateRangePeakBytes = std::max(result.privateRangeBytes, temporary.metadata.peak.load());
    result.nonEvictableBytes = repo_->nonEvictable.current.load(std::memory_order_relaxed);
    result.nonEvictablePeakBytes = std::max(result.nonEvictableBytes, repo_->nonEvictable.peak.load(std::memory_order_relaxed));
    result.temporaryFileBytes = pool.fileBytes;
    result.temporaryFileHighWaterBytes = pool.peakFileBytes;
    result.temporaryAllocatedBytes = pool.allocatedBytes;
    result.temporaryAllocatedHighWaterBytes = pool.peakAllocatedBytes;
    result.temporaryUsedBytes = pool.liveBytes;
    result.temporaryFreeBytes = pool.freeBytes;
    result.temporaryReadBytes = pool.readBytes;
    result.temporaryWriteBytes = pool.writeBytes;
    result.temporaryReusedBytes = pool.reusedBytes;
    result.privatePayloadBytes = temporary.payloadBytes.current.load(std::memory_order_relaxed);
    result.privatePayloadPeakBytes = std::max(result.privatePayloadBytes, temporary.payloadBytes.peak.load(std::memory_order_relaxed));
    const auto sharing = repo_->sharedBodies.stats();
    result.dedupUniqueBytes = sharing.uniqueBytes;
    result.dedupUniqueBytesHigh = sharing.uniqueBytesHigh;
    result.dedupUniquePeakBytes = sharing.uniquePeakBytes;
    result.dedupUniquePeakBytesHigh = sharing.uniquePeakBytesHigh;
    result.dedupUniqueBodies = result.dedupIndexEntries = sharing.uniqueBodies;
    result.dedupUniquePeakBodies = result.dedupIndexPeakEntries = sharing.uniquePeakBodies;
    result.dedupIndexBytes = sharing.indexBytes;
    result.dedupIndexPeakBytes = sharing.indexPeakBytes;
    result.dedupPending = pending;
    result.dedupPendingPeak = std::max(result.dedupPending, repo_->pendingBodies.peak.load(std::memory_order_relaxed));
    result.dedupInFlight = sealing;
    result.dedupInFlightPeak = std::max(result.dedupInFlight, repo_->sealingBodies.peak.load(std::memory_order_relaxed));
    result.dedupHits = sharing.hits;
    result.dedupMatchedBytes = sharing.matchedBytes;
    result.dedupMatchedBytesHigh = sharing.matchedBytesHigh;
    result.dedupHashBytes = sharing.hashBytes;
    result.dedupCompareBytes = sharing.compareBytes;
    result.dedupCompareNs = sharing.compareNs;
    result.temporaryMemoryBacked = pool.memoryBacked;
    result.temporaryPendingBytes = pool.pendingBytes;
    result.temporaryPendingPeakBytes = pool.peakPendingBytes;
    result.temporaryPendingExtents = pool.pendingExtents;
    result.temporaryLiveExtents = pool.liveExtents;
    result.temporaryFreeExtents = pool.freeExtents;
    result.temporaryMetadataBytes = pool.metadataBytes;
    result.temporaryMetadataPeakBytes = pool.peakMetadataBytes;
    result.temporaryVerificationReadBytes = pool.verificationReadBytes;
    result.mappingAttestationNs = repo_->mappingAttestationNs.load(std::memory_order_relaxed);
    result.directoryScanVisits = repo_->directoryVisits[Repo::scan].load(std::memory_order_relaxed);
    result.directoryCollectVisits = repo_->directoryVisits[Repo::collect].load(std::memory_order_relaxed);
    result.directoryDiffVisits = repo_->directoryVisits[Repo::diff].load(std::memory_order_relaxed);
    result.directoryNamespaceVisits = repo_->directoryVisits[Repo::namespacePass].load(std::memory_order_relaxed);
    result.directoryMoveVisits = repo_->directoryVisits[Repo::move].load(std::memory_order_relaxed);
    result.directoryCollisionVisits = repo_->directoryVisits[Repo::collision].load(std::memory_order_relaxed);
    result.directoryCarryVisits = repo_->directoryVisits[Repo::carry].load(std::memory_order_relaxed);
    result.directoryNodesBuilt = repo_->directoryNodesBuilt.load(std::memory_order_relaxed);
    result.directoryNodeBytes = repo_->directoryNodeBytes.load(std::memory_order_relaxed);
    {
        std::lock_guard guard(repo_->sampleLock);
        result.directoryVisitSamples = repo_->visitSamples;
        result.directoryVisitSampleSeq = repo_->visitSampleSeq;
    }
    return result;
}

Engine::~Engine() {
    repo_->stopSharing();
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
    if (repo_->objects.deferNamespaceGit())
        return repo_->objects.outsideNamespaceGit([&] {
            return openView(groupId, generation, restoreId, discardUnconfirmed, restoreToken);
        });
    if (groupId.empty() || groupId.size() > 1024 || !generation || (!restoreId.empty() && !isHash(restoreId)))
        fail(Code::invalidPath, "invalid workspace view identity");
    std::unique_lock guard(views_->lock);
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
    const auto seq = restoreId.empty() ? 0 : restore(*branch, tail, restoreId, !uncertain, certified, [&](const auto& entries) {
        if (old) oldTree.unlock();
        guard.unlock();
        const auto verified = verifyIndexObjects(*repo_, entries);
        guard.lock();
        if (slot != old) fail(Code::staleGeneration, "workspace view changed during checkpoint verification");
        if (old) {
            oldTree.lock();
            old->branch_->active();
        }
        verifyJournalLease(repo_->checkpointDir, branch->tailPath, old ? old->branch_->lease : branch->lease);
        const auto current = repo_->loadTail(branch->tailPath);
        if (current.generation != tail.generation || current.seq != tail.seq || current.id != tail.id || current.dirty != tail.dirty)
            fail(Code::stale, "workspace journal changed during checkpoint verification");
        verified.requireCurrent(*repo_);
    });
    if (uncertain) repo_->archiveTail(tail, groupId, generation, restoreId);
    branch->tail = Tail{generation, seq, std::string(restoreId), false};
    branch->unprojected = !restoreId.empty();
    if (certified) {
        if (restoreId.empty()) {
            auto point = fixed(*branch, true, false);
            attestMapping(*branch, point);
            repo_->recordReceipt(point.id);
            branch->publishedReceipt = point.id;
            branch->tail.id = std::move(point.id);
        } else attestRestored(*branch);
    }
    auto view = std::shared_ptr<View>(new View(branch));
    if (old) old->branch_->publishTail(branch->tail);
    else branch->publishTail(branch->tail);
    if (old) {
        view->branch_->lease = std::move(old->branch_->lease);
        old->branch_->retired = true;
        while (old->branch_->pendingBodies) old->branch_->forgetBody(*old->branch_->pendingBodies);
    }
    slot = view;
    return view;
}

std::pair<std::shared_ptr<View>, Checkpoint> Engine::switchView(std::string_view groupId, uint64_t generation,
        uint64_t expectedSeq, const std::vector<Entry>& changes, std::string_view restoreToken,
        const std::function<void()>& lockPublication) {
    if (repo_->objects.deferNamespaceGit())
        return repo_->objects.outsideNamespaceGit([&] {
            return switchView(groupId, generation, expectedSeq, changes, restoreToken, lockPublication);
        });
    std::unique_lock guard(views_->lock);
    auto slot = views_->groups.find(groupId);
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
    std::optional<VerifiedIndex> verified;
    if (!certified && !changes.empty()) {
        guard.unlock();
        verified = verifyIndexObjects(*repo_, changes);
        guard.lock();
        slot = views_->groups.find(groupId);
        if (slot == views_->groups.end() || slot->second->branch_ != previous)
            fail(Code::staleGeneration, "workspace group changed during switch verification");
        std::shared_lock checkTree(previous->tree);
        check();
        verified->requireCurrent(*repo_);
    }
    std::optional<AllocationHash> allocated;
    if (certified) allocated.emplace();
    auto next = std::make_shared<Branch>(repo_, groupId, generation, previous->restoreId, restoreToken);
    next->writersReleased = previous->writersReleased;
    next->seq = expectedSeq + 1;
    next->useIndex(installIndex(*repo_, changes, true, allocated ? &*allocated : nullptr));
    auto view = std::shared_ptr<View>(new View(next));

    guard.unlock();
    const auto seal = lockSharing(*previous, {});
    std::lock_guard capture(previous->captureLock);
    std::unique_lock fence(previous->tree);
    check();
    const auto projection = [&] {
        try {
            Projection selected(*previous, fence, {}, false);
            checkHiddenCollision(*next, *previous, selected);
            prepareCheckpoint(*previous, fence, selected, {}, check);
            if (auto interrupted = sealPending(*previous, fence, {}, [&] {
                    check();
                    if (!selected.current()) throw Reselect{};
                })) std::rethrow_exception(interrupted);
            return selected;
        } catch (const Reselect&) {
            fail(Code::stale, "workspace changed while preparing the switch");
        }
    }();
    fence.unlock();
    // Acquire the mount's name fence after source I/O, but before the
    // engine lock, so publication keeps the namespace-to-tree lock order.
    if (lockPublication) lockPublication();
    guard.lock();
    slot = views_->groups.find(groupId);
    if (slot == views_->groups.end() || slot->second->branch_ != previous)
        fail(Code::stale, "workspace group changed before the switch");
    fence.lock();
    check();
    if (verified) verified->requireCurrent(*repo_);
    if (certified && !previous->currentAttestation())
        fail(Code::stale, "workspace mapping is no longer current before the switch");
    if (!projection.current())
        fail(Code::stale, "workspace protection changed before the switch");
    next->nextId = std::max(next->nextId, previous->nextId);
    next->protectedPaths = previous->protectedPaths;
    next->protectedNameBytes = previous->protectedNameBytes;
    next->protectedNames.resize(next->protectedNameBytes);
    for (const auto& [path, stamp] : previous->protectionStamps) next->protectionStamps.emplace(path, stamp);
    next->protectionVersion = previous->protectionVersion;
    for (const auto& entry : changes)
        if (entry.mode && entry.protectPath) next->protect(repo_->names.parse(entry.path));
    inheritRevisions(*next, *previous, changes, projection);
    auto receipt = fixed(*next, true, false);
    if (certified) attestMapping(*next, receipt, &*allocated);
    for (const auto& entry : receipt.changes) next->durable.emplace(entry.path, entry);
    for (const auto& revision : receipt.revisions) next->durablePathRevisions.emplace(revision.path, revision.revision);
    if (!certified) {
        next->unprojected = true;
        carryHidden(*next, *previous, projection);
        inheritMoves(*next, *previous, changes);
    }
    next->tail = Tail{generation, receipt.seq, receipt.id, false};
    next->publishedReceipt = receipt.id;
    repo_->recordReceipt(receipt.id);
    previous->publishTail(next->tail);
    // No fallible work between publishing the journal and the new live view.
    next->lease = std::move(previous->lease);
    previous->sealed = true;
    next->ruleCache.swap(previous->ruleCache);
    next->filterCache.swap(previous->filterCache);
    next->nextRuleStamp = previous->nextRuleStamp;
    slot->second = view;
    return {std::move(view), std::move(receipt)};
}

std::shared_ptr<View> Engine::openSnapshot(std::string_view id, const std::vector<Entry>& changes) {
    if (id.empty()) fail(Code::invalidPath, "snapshot identity cannot be empty");
    std::optional<VerifiedIndex> verified;
    if (!changes.empty()) verified = verifyIndexObjects(*repo_, changes);
    std::lock_guard guard(views_->lock);
    if (verified) verified->requireCurrent(*repo_);
    auto branch = std::make_shared<Branch>(repo_, id, 0, std::string_view{});
    branch->useIndex(installIndex(*repo_, changes));
    return std::shared_ptr<View>(new View(std::move(branch)));
}

} // namespace workspace
