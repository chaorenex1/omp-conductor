#pragma once

#include <winfsp/winfsp.h>

#include "core.hpp"

namespace workspace::winfsp {

class Failure : public std::runtime_error {
public:
    const char* const code;
    Failure(const char* code, const std::string& message) : std::runtime_error(message), code(code) {}
};

std::wstring widen(std::string_view text);
std::string narrow(std::wstring_view text);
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

class Mount {
public:
    explicit Mount(std::string instance);
    ~Mount();
    Mount(const Mount&) = delete;
    Mount& operator=(const Mount&) = delete;

    const Root& root() const;
    void verify(const Root& root) const;
    Root add(std::shared_ptr<View> view);
    std::pair<std::shared_ptr<View>, Checkpoint> switchView(const Root& root, Engine& engine, std::string_view group,
        uint64_t generation, uint64_t expectedSeq, const std::vector<Entry>& changes);
    void close();

private:
    struct State;
    std::unique_ptr<State> state_;
};

} // namespace workspace::winfsp
