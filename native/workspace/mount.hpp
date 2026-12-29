#pragma once

#include "core.hpp"

namespace workspace::mount {

class Failure : public std::runtime_error {
public:
    const char* const code;
    Failure(const char* code, const std::string& message) : std::runtime_error(message), code(code) {}
};

uint32_t probe();

enum class IoOperation : uint8_t { read = 1, write, flush, remove };
struct IoFault {
    uint64_t seq = 0;
    IoOperation operation = IoOperation::read;
    uint32_t status = 0;
    uint64_t fileId = 0;
    uint64_t offset = 0;
    uint32_t length = 0;
};

class BranchHealth;
struct Root {
    std::string cwd;
    std::string identity;
    std::shared_ptr<BranchHealth> health;

    IoFault fault() const noexcept;
};

struct HandleStats {
    size_t open = 0, openPeak = 0;
    size_t vnodes = 0, vnodePeak = 0;
};

class Mount {
public:
#ifdef _WIN32
    explicit Mount(std::string instance, detail::MemoryCounter* buffers = nullptr);
#else
    Mount(std::string instance, bool caseSensitiveNames, detail::MemoryCounter* buffers = nullptr);
    void drainWriters(const View& view) const;
#endif
    ~Mount();
    Mount(const Mount&) = delete;
    Mount& operator=(const Mount&) = delete;

    const Root& root() const;
    HandleStats handles() const;
    void verify(const Root& root) const;
    Root add(std::shared_ptr<View> view);
    std::pair<std::shared_ptr<View>, Checkpoint> switchView(const Root& root, Engine& engine, std::string_view group,
        uint64_t generation, uint64_t expectedSeq, const std::vector<Entry>& changes, std::string_view restoreToken = {});
    void close();

private:
#ifdef _WIN32
    friend uint32_t probe();
    Mount(std::string instance, bool probing, detail::MemoryCounter* buffers);
#endif
    struct State;
    std::unique_ptr<State> state_;
};

} // namespace workspace::mount
