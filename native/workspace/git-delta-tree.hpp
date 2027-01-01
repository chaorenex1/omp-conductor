#pragma once

namespace workspace::detail {

struct GitProtectedObject {
    std::array<char, 64> oid{};
    std::array<unsigned char, 32> stamp{};
};

using GitProtectedPath = std::vector<GitProtectedObject, BudgetAllocator<GitProtectedObject>>;

inline std::string_view gitTreePart(std::string_view path, uint32_t depth) {
    while (depth--) {
        const auto slash = path.find('/');
        if (slash == std::string_view::npos) return {};
        path.remove_prefix(slash + 1);
    }
    return path.substr(0, path.find('/'));
}

inline bool gitInternalName(std::string_view value, std::string_view lower) {
    return value.size() == lower.size() && std::equal(value.begin(), value.end(), lower.begin(), [](char byte, char expected) {
        return (byte >= 'A' && byte <= 'Z' ? byte + 'a' - 'A' : byte) == expected;
    });
}

inline bool gitMemberName(std::string_view left, std::string_view right) {
    if (left == right) return true;
#ifdef _WIN32
    wchar_t a[255], b[255];
    const auto n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, left.data(), static_cast<int>(left.size()), a, 255);
    const auto m = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, right.data(), static_cast<int>(right.size()), b, 255);
    return n && m && CompareStringOrdinal(a, n, b, m, TRUE) == CSTR_EQUAL;
#else
    return false;
#endif
}

// The callback sees complete records only after their byte boundaries are
// parsed; none become a proof until the enclosing tree OID is verified.
class GitTreeEntries {
    enum class Field { mode, name, oid } field_ = Field::mode;
    std::array<char, 6> mode_;
    std::array<char, 64> oid_{};
#ifdef _WIN32
    std::array<char, 1020> name_; // Up to 255 UTF-16 units in a mounted component.
#else
    std::array<char, 255> name_;
#endif
    size_t used_ = 0, modeLength_ = 0, nameLength_ = 0;
    const size_t oidLength_;

    [[noreturn]] static void invalid() { fail(Code::corrupt, "invalid protected Git tree entry"); }
public:
    explicit GitTreeEntries(size_t oidLength) : oidLength_(oidLength) {}

    template<class Entry>
    void add(const unsigned char* data, size_t count, Entry entry) {
        while (count) {
            if (field_ == Field::name) {
                const auto* terminator = static_cast<const unsigned char*>(std::memchr(data, 0, count));
                const auto length = terminator ? static_cast<size_t>(terminator - data) : count;
                if (nameLength_ <= name_.size() && length <= name_.size() - nameLength_) {
                    std::memcpy(name_.data() + nameLength_, data, length);
                    nameLength_ += length;
                } else nameLength_ = name_.size() + 1; // Cannot name an admissible project member.
                if (!terminator) return;
                if (!nameLength_) invalid();
                if (nameLength_ <= name_.size()) {
                    const std::string_view name(name_.data(), nameLength_);
                    if (name == "." || name == ".." || name.find('/') != std::string_view::npos) invalid();
                }
                data += length + 1;
                count -= length + 1;
                field_ = Field::oid;
                used_ = 0;
                continue;
            }
            const auto value = *data++;
            --count;
            if (field_ == Field::mode) {
                if (value == ' ') {
                    modeLength_ = used_;
                    field_ = Field::name;
                } else {
                    if (used_ == mode_.size() || value < '0' || value > '7') invalid();
                    mode_[used_++] = static_cast<char>(value);
                }
            } else {
                oid_[used_++] = hex[value >> 4];
                oid_[used_++] = hex[value & 15];
                if (used_ != oidLength_) continue;
                if (nameLength_ <= name_.size()) entry({mode_.data(), modeLength_}, {name_.data(), nameLength_}, oid_);
                field_ = Field::mode;
                used_ = nameLength_ = 0;
            }
        }
    }

    void finish() const { if (field_ != Field::mode || used_) invalid(); }
};

// Keep small trees in memory. A broad tree spills only OIDs and ancestry, not
// Git object bodies or paths. Reconstruct just the matching chain for replay.
class GitMembershipQueue {
public:
    struct Node {
        GitProtectedObject object;
        uint64_t parent;
        uint32_t depth;
        uint8_t hidden;
        bool omp;
    };
    static constexpr uint64_t root = UINT64_MAX;
private:
    std::array<Node, 64> first_;
    DiskFile spill_;
    uint64_t size_ = 0;
public:
    uint64_t size() const { return size_; }
    void add(const Node& next) {
        if (size_ >= maxFileSize / sizeof(Node)) fail(Code::resource, "protected Git tree exceeds the traversal extent");
        if (size_ < first_.size()) first_[static_cast<size_t>(size_)] = next;
        else {
            if (!spill_) spill_ = gitTemporaryFile();
            spill_.writeAt((size_ - first_.size()) * sizeof(Node), &next, sizeof next);
        }
        ++size_;
    }
    Node get(uint64_t at) const {
        if (at < first_.size()) return first_[static_cast<size_t>(at)];
        Node result;
        spill_.readAt((at - first_.size()) * sizeof(Node), &result, sizeof result);
        return result;
    }
    void stamp(uint64_t at, const std::array<unsigned char, 32>& version) {
        if (at < first_.size()) first_[static_cast<size_t>(at)].object.stamp = version;
        else spill_.writeAt((at - first_.size()) * sizeof(Node) + offsetof(Node, object) + offsetof(GitProtectedObject, stamp),
            version.data(), version.size());
    }
};

} // namespace workspace::detail
