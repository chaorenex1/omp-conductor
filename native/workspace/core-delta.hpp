#pragma once

namespace workspace::detail {

inline constexpr uint64_t deltaMaxInteger = 9'007'199'254'740'991;
inline constexpr size_t deltaRecordBytes = 49;
inline constexpr size_t deltaMaxRanges = 4096;
inline constexpr size_t deltaMaxEncodedBytes = deltaRecordBytes * deltaMaxRanges;
inline constexpr size_t deltaMaxStagedBytes = 4 * 1024 * 1024;
static_assert(blobLimit == 262144 && deltaMaxEncodedBytes == 200704);

// Catalog probes do not own a provider ledger. Mounted plans and descriptors
// charge their range vectors (including growth) to the same I/O budget.
template<class T> struct DeltaAllocator {
    using value_type = T;
    Budget* budget = nullptr;
    MemoryCounter* buffers = nullptr;

    DeltaAllocator() = default;
    DeltaAllocator(Budget* budget, MemoryCounter* buffers) : budget(budget), buffers(buffers) {}
    template<class U> DeltaAllocator(const DeltaAllocator<U>& other) : budget(other.budget), buffers(other.buffers) {}
    template<class U> bool operator==(const DeltaAllocator<U>& other) const noexcept {
        return budget == other.budget && buffers == other.buffers;
    }
    template<class U> bool operator!=(const DeltaAllocator<U>& other) const noexcept { return !(*this == other); }
    T* allocate(size_t count) {
        if (budget) return BudgetAllocator<T>(*budget, BudgetClass::io, buffers).allocate(count);
        auto* bytes = std::allocator<T>{}.allocate(count);
        if (buffers) buffers->add(count * sizeof(T));
        return bytes;
    }
    void deallocate(T* bytes, size_t count) noexcept {
        if (budget) return BudgetAllocator<T>(*budget, BudgetClass::io, buffers).deallocate(bytes, count);
        if (buffers) buffers->subtract(count * sizeof(T));
        std::allocator<T>{}.deallocate(bytes, count);
    }
};

template<class T> DeltaAllocator<T> deltaAllocator(Budget* budget, MemoryCounter* buffers) { return {budget, buffers}; }

struct DeltaRange {
    uint64_t start, length;
    bool zero;
    std::array<unsigned char, 32> digest{};
};
using DeltaRanges = std::vector<DeltaRange, DeltaAllocator<DeltaRange>>;
using DeltaBytes = std::vector<unsigned char, DeltaAllocator<unsigned char>>;

struct DeltaBase {
    bool git;
    std::string digest;
    uint64_t size, visible;
    std::string pin, commit, oid;
};

struct DeltaRecord {
    std::string digest;
    uint64_t size;
    DeltaBase base;
    DeltaRanges ranges;
    std::string seal;
};

struct DeltaEdit { uint64_t start, length; bool zero; };
struct DeltaPlanRange { uint64_t start, length; bool zero; const DeltaRange* reuse; };
using DeltaPlanRanges = std::vector<DeltaPlanRange, DeltaAllocator<DeltaPlanRange>>;

inline bool deltaHex(std::string_view value, size_t length) {
    return value.size() == length && value.find_first_not_of("0123456789abcdef") == std::string_view::npos;
}

inline bool deltaPin(std::string_view value) {
    if (value.size() != 36) return false;
    for (size_t i = 0; i < value.size(); ++i) {
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (value[i] != '-') return false;
        } else if (!deltaHex(value.substr(i, 1), 1)) return false;
    }
    return true;
}

[[noreturn]] inline void badDelta(const std::string& digest) {
    fail(Code::corrupt, "invalid workspace content delta: " + digest);
}

inline void validateDeltaHeader(const DeltaRecord& record) {
    const auto& base = record.base;
    if (!isHash(record.digest) || record.size <= blobLimit || record.size > deltaMaxInteger ||
        !isHash(base.digest) || base.digest == record.digest || base.size <= blobLimit || base.size > deltaMaxInteger ||
        !base.visible || base.visible > std::min(record.size, base.size)) badDelta(record.digest);
    if (base.git) {
        const auto oidLength = base.oid.size();
        if (!deltaPin(base.pin) || (oidLength != 40 && oidLength != 64) ||
            !deltaHex(base.oid, oidLength) || !deltaHex(base.commit, oidLength)) badDelta(record.digest);
    } else if (!base.pin.empty() || !base.commit.empty() || !base.oid.empty()) badDelta(record.digest);
}

inline bool validDeltaRange(const DeltaRecord& record, const DeltaRange& range, const DeltaRange* previous) {
    if (!range.length || range.start >= record.size || range.length > record.size - range.start) return false;
    const auto end = range.start + range.length;
    if (previous) {
        const auto lastEnd = previous->start + previous->length;
        if (lastEnd > range.start) return false;
        if (lastEnd == range.start && previous->zero == range.zero &&
            (range.zero || previous->start / blobLimit == range.start / blobLimit)) return false;
    }
    if (range.zero) return end <= record.base.visible && range.digest == std::array<unsigned char, 32>{};
    return range.start / blobLimit == (end - 1) / blobLimit && !digestMatches(range.digest, record.digest);
}

inline uint64_t deltaReadLE(const unsigned char* bytes) {
    uint64_t value = 0;
    for (size_t i = 0; i < 8; ++i) value |= uint64_t(bytes[i]) << (8 * i);
    return value;
}

inline void deltaWriteLE(unsigned char* bytes, uint64_t value) {
    for (size_t i = 0; i < 8; ++i) bytes[i] = static_cast<unsigned char>(value >> (8 * i));
}

inline std::array<unsigned char, 32> deltaSeal(const DeltaRecord& record, const void* ranges, size_t bytes) {
    Sha256 hash;
    const auto field = [&](std::string_view value) {
        hash.add(value.data(), value.size());
        hash.add("\n", 1);
    };
    field("D1");
    field(record.digest);
    field(std::to_string(record.size));
    field(record.base.git ? "1" : "0");
    field(record.base.digest);
    field(std::to_string(record.base.size));
    field(std::to_string(record.base.visible));
    field(record.base.pin);
    field(record.base.commit);
    field(record.base.oid);
    hash.add(ranges, bytes);
    return hash.finishBytes();
}

inline void decodeDeltaRanges(DeltaRecord& record, const void* encoded, size_t bytes) {
    validateDeltaHeader(record);
    if (bytes > deltaMaxEncodedBytes || bytes % deltaRecordBytes || (bytes && !encoded) || !isHash(record.seal) ||
        !digestMatches(deltaSeal(record, encoded, bytes), record.seal)) badDelta(record.digest);
    record.ranges.clear();
    record.ranges.reserve(bytes / deltaRecordBytes);
    auto* p = static_cast<const unsigned char*>(encoded);
    for (size_t i = 0; i < bytes; i += deltaRecordBytes, p += deltaRecordBytes) {
        if (p[0] > 1) badDelta(record.digest);
        DeltaRange range{deltaReadLE(p + 1), deltaReadLE(p + 9), p[0] == 0};
        std::copy_n(p + 17, range.digest.size(), range.digest.begin());
        if (!validDeltaRange(record, range, record.ranges.empty() ? nullptr : &record.ranges.back())) badDelta(record.digest);
        record.ranges.push_back(range);
    }
}

inline DeltaBytes encodeDeltaRanges(DeltaRecord& record) {
    validateDeltaHeader(record);
    if (record.ranges.size() > deltaMaxRanges) badDelta(record.digest);
    DeltaBytes encoded(record.ranges.size() * deltaRecordBytes, record.ranges.get_allocator());
    auto* p = encoded.data();
    const DeltaRange* previous = nullptr;
    for (const auto& range : record.ranges) {
        if (!validDeltaRange(record, range, previous)) badDelta(record.digest);
        p[0] = range.zero ? 0 : 1;
        deltaWriteLE(p + 1, range.start);
        deltaWriteLE(p + 9, range.length);
        std::copy(range.digest.begin(), range.digest.end(), p + 17);
        previous = &range;
        p += deltaRecordBytes;
    }
    record.seal = hexDigest(deltaSeal(record, encoded.data(), encoded.size()));
    return encoded;
}

// Merge two ordered interval streams. Clip the old replacements using the
// frozen node's visible length, not the original base's visible length: an old
// replacement can legitimately lie in a previously grown, otherwise zero tail.
// An old fragment is reusable only if the final record is exactly its old range.
template<class NextEdit>
std::optional<DeltaPlanRanges> composeDeltaRanges(const DeltaRecord* prior, uint64_t frozenVisible,
    uint64_t size, NextEdit next, Budget* budget = nullptr, MemoryCounter* buffers = nullptr) {
    if (size > deltaMaxInteger) fail(Code::corrupt, "invalid workspace delta plan length");
    const auto oldCut = std::min(frozenVisible, size);
    const auto visible = prior ? std::min(prior->base.visible, oldCut) : oldCut;
    DeltaPlanRanges plan(deltaAllocator<DeltaPlanRange>(budget, buffers));
    const auto append = [&](uint64_t start, uint64_t end, bool zero, const DeltaRange* reuse = nullptr) {
        if (zero) end = std::min(end, visible);
        while (start < end) {
            const auto cellEnd = zero ? end : std::min<uint64_t>(end, start + (blobLimit - start % blobLimit));
            if (!plan.empty() && plan.back().zero == zero && plan.back().start + plan.back().length == start &&
                (zero || plan.back().start / blobLimit == start / blobLimit)) {
                plan.back().length = cellEnd - plan.back().start;
                plan.back().reuse = nullptr;
            } else {
                if (plan.size() == deltaMaxRanges) return false;
                if (plan.size() == plan.capacity())
                    plan.reserve(std::min(deltaMaxRanges, std::max<size_t>(1, plan.capacity() * 2)));
                plan.push_back({start, cellEnd - start, zero, !zero && reuse && reuse->start == start &&
                    reuse->length == cellEnd - start ? reuse : nullptr});
            }
            start = cellEnd;
        }
        return true;
    };
    size_t old = 0;
    // Cursor for the first unconsumed byte of the current old replacement.
    uint64_t cursor = 0;
    const auto oldUntil = [&](uint64_t limit, bool keep) {
        if (!prior) return true;
        while (old < prior->ranges.size()) {
            const auto& range = prior->ranges[old];
            const auto start = std::max(range.start, cursor);
            const auto end = std::min(range.start + range.length, oldCut);
            if (start >= limit || start >= oldCut) break;
            const auto stop = std::min(end, limit);
            if (keep && !append(start, stop, range.zero, &range)) return false;
            if (stop < end) { cursor = stop; break; }
            ++old;
            cursor = 0;
        }
        return true;
    };
    uint64_t end = 0;
    while (const auto edit = next()) {
        if (!edit->length || edit->start < end || edit->start >= size || edit->length > size - edit->start)
            fail(Code::corrupt, "invalid frozen range for workspace delta");
        end = edit->start + edit->length;
        if (!oldUntil(edit->start, true) || !oldUntil(end, false) || !append(edit->start, end, edit->zero))
            return std::nullopt;
    }
    if (!oldUntil(size, true)) return std::nullopt;
    return plan;
}

} // namespace workspace::detail
