#pragma once

namespace workspace::detail {

struct FrozenNode;
using FrozenNodePtr = std::shared_ptr<const FrozenNode>;

// Ordered immutable directory overlay. A replacement copies only its search
// path, even when the directory has a large flat fanout.
struct DirectoryPage {
    using Ptr = std::shared_ptr<const DirectoryPage>;
    FrozenNodePtr node; // Empty masks an inherited slot.
    std::shared_ptr<const NameKey> key;
    Ptr left, right;
    uint64_t revision;
    unsigned height;
    bool anyLive;

    DirectoryPage(FrozenNodePtr value, std::shared_ptr<const NameKey> name, Ptr low, Ptr high, uint64_t changedAt)
        : node(std::move(value)), key(std::move(name)), left(std::move(low)), right(std::move(high)), revision(changedAt),
          height(1 + std::max(depth(left), depth(right))),
          anyLive(node || (left && left->anyLive) || (right && right->anyLive)) {}

    static unsigned depth(const Ptr& page) { return page ? page->height : 0; }

    static Ptr make(MemoryCounter& memory, const FrozenNodePtr& node, const std::shared_ptr<const NameKey>& key,
                    Ptr left, Ptr right, uint64_t revision) {
        return std::allocate_shared<DirectoryPage>(CountedAllocator<DirectoryPage>(memory), node, key,
                                                    std::move(left), std::move(right), revision);
    }

    static Ptr balance(MemoryCounter& memory, const FrozenNodePtr& node, const std::shared_ptr<const NameKey>& key,
                       const Ptr& left, const Ptr& right, uint64_t revision) {
        if (depth(left) > depth(right) + 1) {
            const auto& a = *left;
            if (depth(a.right) > depth(a.left)) {
                const auto& b = *a.right;
                return make(memory, b.node, b.key, make(memory, a.node, a.key, a.left, b.left, a.revision),
                            make(memory, node, key, b.right, right, revision), b.revision);
            }
            return make(memory, a.node, a.key, a.left, make(memory, node, key, a.right, right, revision), a.revision);
        }
        if (depth(right) > depth(left) + 1) {
            const auto& a = *right;
            if (depth(a.left) > depth(a.right)) {
                const auto& b = *a.left;
                return make(memory, b.node, b.key, make(memory, node, key, left, b.left, revision),
                            make(memory, a.node, a.key, b.right, a.right, a.revision), b.revision);
            }
            return make(memory, a.node, a.key, make(memory, node, key, left, a.left, revision), a.right, a.revision);
        }
        return make(memory, node, key, left, right, revision);
    }

    static Ptr set(MemoryCounter& memory, const Ptr& root, KeyView key, const FrozenNodePtr& node, uint64_t revision) {
        if (!root) {
            struct Key {
                MemoryCharge memory;
                NameKey name;
                Key(MemoryCounter& meter, KeyView key) : memory(meter), name(key) { memory.resize(stringMemory(name)); }
            };
            const auto owner = std::allocate_shared<Key>(CountedAllocator<Key>(memory), memory, key);
            return make(memory, node, std::shared_ptr<const NameKey>(owner, &owner->name), {}, {}, revision);
        }
        if (Names{}(key, *root->key))
            return balance(memory, root->node, root->key, set(memory, root->left, key, node, revision), root->right, root->revision);
        if (Names{}(*root->key, key))
            return balance(memory, root->node, root->key, root->left, set(memory, root->right, key, node, revision), root->revision);
        return make(memory, node, root->key, root->left, root->right, std::max(root->revision, revision));
    }

    static const DirectoryPage* find(const Ptr& root, KeyView key) {
        auto cursor = root.get();
        while (cursor) {
            if (Names{}(key, *cursor->key)) cursor = cursor->left.get();
            else if (Names{}(*cursor->key, key)) cursor = cursor->right.get();
            else return cursor;
        }
        return nullptr;
    }

    class Cursor {
        std::array<const DirectoryPage*, 2 * sizeof(size_t) * 8> parents;
        size_t size = 0;
        bool liveOnly;

        void descend(const DirectoryPage* page, KeyView after = {}) {
            while (page && (!liveOnly || page->anyLive)) {
                if (after.empty() || Names{}(after, *page->key)) {
                    parents[size++] = page;
                    page = page->left.get();
                } else page = page->right.get();
            }
        }
        void skipDeleted() {
            while (liveOnly && get() && !get()->node) descend(parents[--size]->right.get());
        }
    public:
        Cursor(const Ptr& root, KeyView after, bool liveOnly = false) : liveOnly(liveOnly) {
            descend(root.get(), after);
            skipDeleted();
        }
        const DirectoryPage* get() const { return size ? parents[size - 1] : nullptr; }
        void next() {
            descend(parents[--size]->right.get());
            skipDeleted();
        }
    };
};

} // namespace workspace::detail
