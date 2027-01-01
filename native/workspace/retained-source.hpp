#pragma once

#include <charconv>

#include "retained-inflate.hpp"

namespace workspace::detail {

inline constexpr size_t blobLimit = 256 * 1024;

enum class GitObjectFormat { sha1, sha256 };

inline Budget::Ticket objectScratch(Budget& budget, size_t bytes) {
    auto ticket = budget.tryReserve(BudgetClass::io, bytes);
    if (!ticket) ticket = budget.reserveCompletion(bytes);
    return ticket;
}

class ObjectBuffer {
    bool completion_ = false;
    Budget::Ticket charge_;
    std::unique_ptr<unsigned char[]> bytes_;
    MemoryCounter* meter_ = nullptr;
    size_t size_ = 0;

    Budget::Ticket reserve(size_t size, Budget* budget, BudgetClass kind, bool completion) {
        if (!budget || !size) return {};
        if (kind != BudgetClass::io || !completion) return budget->reserveNow(kind, size);
        auto ticket = budget->tryReserve(kind, size);
        if (ticket) return ticket;
        completion_ = true;
        return budget->reserveCompletion(size);
    }
public:
    ObjectBuffer() = default;
    explicit ObjectBuffer(size_t size, Budget* budget = nullptr, MemoryCounter* meter = nullptr,
                          BudgetClass kind = BudgetClass::io, bool completion = true)
        : charge_(reserve(size, budget, kind, completion)),
          bytes_(size ? new unsigned char[size] : nullptr), meter_(meter), size_(size) {
        if (charge_) {
            charge_.commit();
            if (kind == BudgetClass::io) charge_.setPinned(true);
        }
        if (meter_) meter_->add(size_);
    }
    ObjectBuffer(ObjectBuffer&& other) noexcept
        : completion_(other.completion_), charge_(std::move(other.charge_)), bytes_(std::move(other.bytes_)),
          meter_(std::exchange(other.meter_, nullptr)), size_(std::exchange(other.size_, 0)) {}
    ObjectBuffer& operator=(ObjectBuffer&& other) noexcept {
        if (this != &other) {
            bytes_.reset();
            if (meter_) meter_->subtract(size_);
            completion_ = other.completion_;
            charge_ = std::move(other.charge_);
            bytes_ = std::move(other.bytes_);
            meter_ = std::exchange(other.meter_, nullptr);
            size_ = std::exchange(other.size_, 0);
        }
        return *this;
    }
    ~ObjectBuffer() {
        bytes_.reset();
        if (meter_) meter_->subtract(size_);
    }
    unsigned char* get() const { return bytes_.get(); }
    bool cacheable() const { return !completion_; }
    bool promote(MemoryCounter& clean) {
        if (charge_ && !charge_.tryTransfer(BudgetClass::clean)) return false;
        if (meter_) meter_->subtract(size_);
        meter_ = &clean;
        meter_->add(size_);
        return true;
    }
    void pin(bool value) { if (charge_) charge_.setPinned(value); }
};

struct RetainedSource {
    size_t size;
    size_t compressedSize;
    GitObjectFormat format;
    std::array<char, 64> snapshotId, objectId;
    ObjectBuffer compressed;

    std::string_view snapshot() const { return {snapshotId.data(), snapshotId.size()}; }
    std::string_view oid() const { return {objectId.data(), format == GitObjectFormat::sha1 ? 40u : 64u}; }
};

struct RetainedBytes {
    ObjectBuffer bytes;
    size_t offset;
    const unsigned char* data() const { return bytes.get() + offset; }
};

inline bool retainedSha1Matches(const unsigned char* bytes, size_t size, std::string_view expected) {
    std::array<unsigned char, 20> digest;
#ifdef _WIN32
    static const auto algorithm = [] {
        BCRYPT_ALG_HANDLE alg;
        if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA1_ALGORITHM, nullptr, 0) < 0)
            fail(Code::io, "opening Git SHA-1 provider");
        auto close = [](void* handle) { BCryptCloseAlgorithmProvider(handle, 0); };
        return std::unique_ptr<void, decltype(close)>(alg, close);
    }();
    BCRYPT_HASH_HANDLE handle = nullptr;
    if (BCryptCreateHash(algorithm.get(), &handle, nullptr, 0, nullptr, 0, 0) < 0)
        fail(Code::io, "creating Git SHA-1 context");
    const std::unique_ptr<void, decltype(&BCryptDestroyHash)> hash(handle, BCryptDestroyHash);
    if (BCryptHashData(handle, const_cast<unsigned char*>(bytes), static_cast<ULONG>(size), 0) < 0 ||
        BCryptFinishHash(handle, digest.data(), static_cast<ULONG>(digest.size()), 0) < 0)
        fail(Code::io, "hashing retained Git object ID");
#elif defined(__APPLE__)
    if (!CC_SHA1(bytes, static_cast<CC_LONG>(size), digest.data()))
        fail(Code::io, "hashing retained Git object ID");
#else
    unsigned length = 0;
    if (EVP_Digest(bytes, size, digest.data(), &length, EVP_sha1(), nullptr) != 1 || length != digest.size())
        fail(Code::io, "hashing retained Git object ID");
#endif
    for (size_t i = 0; i < digest.size(); ++i) {
        if (expected[2 * i] != hex[digest[i] >> 4] || expected[2 * i + 1] != hex[digest[i] & 15]) return false;
    }
    return true;
}

// The owning SQLite transaction proved and copied a bounded compressed row.
// Decode outside that connection's lock; leave the canonical header in the
// allocation so admission can take ownership without copying the body.
template<class Count>
RetainedBytes verifyRetained(const std::string& digest, const RetainedSource& source, Count count,
                             Budget* budget = nullptr, MemoryCounter* buffers = nullptr) {
    Sha256 snapshot;
    snapshot.add(source.compressed.get(), source.compressedSize);
    if (!digestMatches(snapshot.finishBytes(), source.snapshot()))
        fail(Code::corrupt, "retained Git snapshot has incorrect identity: " + digest);

    char header[16] = "blob ";
    const auto offset = static_cast<size_t>(std::to_chars(header + 5, header + sizeof(header) - 1, source.size).ptr - header) + 1;
    const auto total = offset + source.size;
    RetainedBytes result{ObjectBuffer(total, budget, buffers), offset};
    RetainedInflate::zlib(source.compressed.get(), source.compressedSize, result.bytes.get(), total, digest);
    if (std::memcmp(result.bytes.get(), header, offset) != 0)
        fail(Code::corrupt, "retained Git object is not a canonical raw blob of the expected length: " + digest);

    bool oidMatches;
    if (source.format == GitObjectFormat::sha1) {
        oidMatches = retainedSha1Matches(result.bytes.get(), total, source.oid());
    } else {
        Sha256 oid;
        oid.add(result.bytes.get(), total);
        oidMatches = digestMatches(oid.finishBytes(), source.oid());
    }
    if (!oidMatches) fail(Code::corrupt, "retained Git object has incorrect Git OID: " + digest);

    Sha256 body;
    body.add(result.data(), source.size);
    const auto actual = body.finishBytes();
    count(source.size);
    if (!digestMatches(actual, digest)) fail(Code::corrupt, "retained Git object has incorrect content digest: " + digest);
    return result;
}

} // namespace workspace::detail
