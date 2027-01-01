// MSVC x64: cl /std:c++17 /EHsc /utf-8 /DNOMINMAX workspace-sharing-bucket.cpp
#include "../native/workspace/core-sharing.hpp"

#include <condition_variable>
#include <future>
#include <iostream>

using namespace workspace::detail;

static void check(bool value, const char* reason) {
    if (!value) throw std::runtime_error(reason);
}

struct Body {
    const std::string bytes;
    WeakBodyIndex<Body>::Registration registration;

    explicit Body(std::string bytes) : bytes(std::move(bytes)) {}

    auto reader() const {
        return [this](uint64_t offset, unsigned char* buffer, size_t count) {
            if (offset > bytes.size() || count > bytes.size() - offset)
                throw std::runtime_error("bucket compared outside the body");
            std::memcpy(buffer, bytes.data() + offset, count);
        };
    }
};

using Index = WeakBodyIndex<Body>;

static std::shared_ptr<const Body> intern(Index& index, const SharedBodyKey& key, const std::string& bytes) {
    const auto candidate = std::make_shared<Body>(bytes);
    if (index.tryRegisterUnique(key.size, candidate, candidate->registration)) return candidate;
    uint64_t after = 0;
    std::array<unsigned char, ioChunk> left, right;
    const auto dense = [](uint64_t offset) { return offset; };
    while (auto match = index.nextOrInsert(key, after, candidate, candidate->registration)) {
        const auto& other = match.pin;
        if (match.needsDigest) {
            index.promote(other->registration, key);
            continue;
        }
        if (index.equal(key.size, left.data(), right.data(), candidate->reader(), other->reader(), dense, dense, [] {}))
            return other;
    }
    return candidate;
}

int main() {
    try {
        MemoryCounter accounted;
        Index index(accounted);
        const auto base = index.stats();
        // An artificial key deliberately groups two same-size bodies that differ in the final window.
        // No digest is computed or searched for, and production has no way to inject this key.
        const std::string first(2 * ioChunk + 37, 'a');
        auto second = first;
        second.back() = 'b';
        const SharedBodyKey key{first.size(), {0x9a}};
        auto a = intern(index, key, first);
        auto b = intern(index, key, second);
        check(a != b && a->bytes == first && b->bytes == second && index.stats().uniqueBodies == 2,
              "an equal candidate key aliased unequal contents");
        auto survivingReader = intern(index, key, second);
        check(intern(index, key, first) == a && survivingReader == b,
              "bucket did not continue past an unequal first candidate to find the right body");
        a.reset();
        b.reset();
        const auto pinned = index.stats();
        check(pinned.uniqueBodies == 1 && pinned.uniqueBytes == second.size() &&
              pinned.indexBytes > base.indexBytes && intern(index, key, second) == survivingReader,
              "retiring the first candidate erased its same-key neighbor or lost its last reader");
        survivingReader.reset();
        const auto retired = index.stats();
        check(retired.uniqueBodies == 0 && retired.uniqueBytes == 0 && retired.indexBytes == base.indexBytes &&
              accounted.current.load() == base.indexBytes,
              "last pin did not release the weak entry and its accounted storage before another lookup");

        std::mutex lock;
        std::condition_variable ready;
        unsigned arrived = 0;
        const auto race = [&] {
            {
                std::unique_lock guard(lock);
                ++arrived;
                ready.notify_all();
                check(ready.wait_for(guard, std::chrono::seconds(5), [&] { return arrived == 2; }),
                      "parallel bucket fixture could not start both callers");
            }
            return intern(index, key, first);
        };
        auto firstJob = std::async(std::launch::async, race);
        auto secondJob = std::async(std::launch::async, race);
        auto firstPin = firstJob.get(), secondPin = secondJob.get();
        check(firstPin == secondPin && firstPin->bytes == first && index.stats().uniqueBodies == 1,
              "parallel first registrations retained two candidates for one body");
        firstPin.reset();
        secondPin.reset();
        check(index.stats().uniqueBodies == 0 && index.stats().indexBytes == base.indexBytes,
              "the last of two concurrent pins did not retire the body");
        std::cout << "PASS temporary-sharing-bucket equal-key distinct bodies, retirement and parallel first registration\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "FAIL: " << error.what() << '\n';
        return 1;
    }
}
