#pragma once

// Included inside workspace::detail after PrivateStorage, ChargedText and
// the platform file primitives have been declared.

template<class Write>
class ManifestOutput {
    PrivateStorage::Scratch held_;
    std::array<char, blockSize> window_;
    size_t used_ = 0, size_ = 0;
    Write write_;

public:
    ManifestOutput(PrivateStorage& storage, Write write)
        : held_(storage, blockSize, true), write_(std::move(write)) { held_.pin(); }
    size_t size() const { return size_; }

    void flush() {
        if (used_) write_(window_.data(), std::exchange(used_, 0));
    }

    void bytes(std::string_view bytes) {
        if (bytes.size() > maxManifest - size_) fail(Code::resource, "workspace checkpoint exceeds manifest limit");
        size_ += bytes.size();
        while (!bytes.empty()) {
            const auto count = std::min(window_.size() - used_, bytes.size());
            std::memcpy(window_.data() + used_, bytes.data(), count);
            used_ += count;
            bytes.remove_prefix(count);
            if (used_ == window_.size()) flush();
        }
    }
    void number(uint64_t number) {
        char value[8];
        for (unsigned i = 0; i < sizeof(value); ++i) value[i] = static_cast<char>(number >> (8 * i));
        bytes({value, sizeof(value)});
    }
    void text(std::string_view value) { number(value.size()); bytes(value); }
    void flag(bool value) { const auto byte = static_cast<char>(value); bytes({&byte, 1}); }
};

class ManifestInput {
    DiskFile file_;
    const size_t total_;
    PrivateStorage::Scratch held_;
    std::array<char, blockSize> window_;
    size_t offset_ = 0, begin_ = 0, end_ = 0;
    Sha256 hash_;

public:
    ManifestInput(PrivateStorage& storage, DiskFile file)
        : file_(std::move(file)), total_(checkedSize(file_)), held_(storage, blockSize, true) { held_.pin(); }

    static size_t checkedSize(const DiskFile& file) {
        const auto size = dataSize(file.identity());
        if (size > maxManifest) fail(Code::resource, "workspace manifest exceeds size limit");
        return static_cast<size_t>(size);
    }
    size_t remaining() const { return total_ - offset_; }

    void bytes(char* output, size_t size) {
        if (size > remaining()) fail(Code::corrupt, "incomplete workspace manifest");
        while (size) {
            if (begin_ == end_) {
                end_ = std::min(window_.size(), remaining());
                file_.readAt(offset_, window_.data(), end_);
                hash_.add(window_.data(), end_);
                begin_ = 0;
            }
            const auto count = std::min(size, end_ - begin_);
            std::memcpy(output, window_.data() + begin_, count);
            output += count;
            offset_ += count;
            begin_ += count;
            size -= count;
        }
    }
    uint64_t number() {
        char encoded[8];
        bytes(encoded, sizeof(encoded));
        uint64_t value = 0;
        for (unsigned i = 0; i < sizeof(encoded); ++i)
            value |= uint64_t(static_cast<unsigned char>(encoded[i])) << (8 * i);
        return value;
    }
    std::string text(ChargedText& storage) {
        const auto size = number();
        if (size > remaining()) fail(Code::corrupt, "invalid workspace manifest string length");
        return storage.make(static_cast<size_t>(size), [&](char* output, size_t n) { bytes(output, n); });
    }
    void expect(std::string_view expected) {
        for (const auto item : expected) {
            char byte;
            bytes(&byte, 1);
            if (byte != item) fail(Code::corrupt, "unexpected workspace manifest format");
        }
    }
    bool flag() {
        char byte;
        bytes(&byte, 1);
        if (byte != 0 && byte != 1) fail(Code::corrupt, "invalid workspace manifest flag");
        return byte != 0;
    }
    void done(std::string_view id) {
        if (remaining()) fail(Code::corrupt, "trailing data in workspace manifest");
        if (hash_.finish() != id) fail(Code::corrupt, "workspace checkpoint checksum mismatch: " + std::string(id));
    }
};
