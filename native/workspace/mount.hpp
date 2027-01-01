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
    uint64_t readRefusals() const noexcept;
};

struct HandleStats {
    size_t open = 0, openPeak = 0;
    size_t vnodes = 0, vnodePeak = 0;
};

// Resolve names only on refusal, using the tree held by each descriptor.
class BusyHandles {
    std::vector<std::string> paths_;
    size_t inspected_ = 0;
public:
    bool sample(std::string_view group, const View* view, const Handle& file) {
        std::string path = view ? std::string(group) + ":/" : "<mount root>";
        if (view) {
            try { path += view->canonicalPath(file); }
            catch (const Error&) { path += "<unlinked or stale>"; }
        }
        if (path.size() > 256) {
            size_t end = 256;
            while ((static_cast<unsigned char>(path[end]) & 0xc0) == 0x80) --end;
            path.resize(end);
            path += "...";
        }
        for (auto& c : path) if (static_cast<unsigned char>(c) < 32 || c == 127) c = '?';
        ++inspected_;
        for (const auto& prior : paths_) if (prior == path) return inspected_ < 32;
        paths_.push_back(std::move(path));
        return paths_.size() < 6 && inspected_ < 32;
    }
    std::string describe(size_t count) const {
        auto message = "Workspace still has " + std::to_string(count) + " open handles or active mappings. Sample:";
        for (const auto& path : paths_) message += " " + path;
        return message;
    }
};

class Mount {
public:
#ifdef _WIN32
    Mount(std::string instance, const std::filesystem::path& parent, detail::Budget* budget = nullptr);
#else
    Mount(std::string instance, bool caseSensitiveNames, detail::Budget* budget = nullptr);
#endif
    void drainWriters(const View& view) const;
    ~Mount();
    Mount(const Mount&) = delete;
    Mount& operator=(const Mount&) = delete;

    const Root& root() const;
    HandleStats handles() const;
    void verify(const Root& root) const;
    Root add(std::shared_ptr<View> view, std::string label);
    std::pair<std::shared_ptr<View>, Checkpoint> switchView(const Root& root, Engine& engine, std::string_view group,
        uint64_t generation, uint64_t expectedSeq, const std::vector<Entry>& changes, std::string_view restoreToken = {});
    std::string watchHandles(std::function<void()> onIdle);
    void close(std::function<void()> onIdle = {});

private:
#ifdef _WIN32
    friend uint32_t probe();
#endif
    struct State;
    std::unique_ptr<State> state_;
};

} // namespace workspace::mount
