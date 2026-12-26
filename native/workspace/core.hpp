#pragma once

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <limits>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace workspace {

inline constexpr uint32_t directoryMode = 0040000;
inline constexpr uint32_t fileMode = 0100644;
inline constexpr uint32_t executableMode = 0100755;
inline constexpr size_t blockSize = 4096;
inline constexpr size_t identityBits = 48;

enum class Code {
    notFound, exists, notDirectory, isDirectory, notEmpty, invalidPath, accessDenied,
    stale, readOnly, corrupt, io, resource, staleGeneration, writersPending, unconfirmed, deletePending,
};

class Error : public std::runtime_error {
public:
    const Code code;
    Error(Code code, const std::string& detail) : std::runtime_error(detail), code(code) {}
};

struct Entry {
    std::string path;
    std::string object;
    uint64_t size = 0;
    uint32_t mode = 0;
    uint64_t fileId = 0;
    uint64_t revision = 0;
    uint64_t baseFileId = 0; // Output only; 0 if this exact path was absent in the baseline.
};

struct Info {
    std::string name;
    uint64_t fileId;
    uint64_t revision;
    uint64_t size;
    uint32_t mode;
};

struct PathRevision {
    std::string path;
    uint64_t revision;
};

struct Checkpoint {
    std::string id;
    uint64_t seq;
    std::vector<Entry> changes;
    std::vector<PathRevision> revisions;
};

struct Usage {
    size_t privateBlocks;
    size_t cachedBytes;
    size_t writableHandles;
};

namespace detail { struct Branch; struct OpenFile; struct Repo; struct Views; }

class Handle {
public:
    Handle();
    ~Handle();
    Handle(Handle&&) noexcept;
    Handle& operator=(Handle&&) noexcept;
    void releaseWriter() noexcept;
private:
    friend class View;
    std::unique_ptr<detail::OpenFile> file_;
};

class View {
public:
    Info stat(std::string_view path) const;
    Info stat(const Handle& handle) const;
    Info parent(const Handle& handle) const;
    std::string canonicalPath(const Handle& handle) const;
    std::vector<Info> list(const Handle& directory, std::string_view marker = {},
                           size_t limit = std::numeric_limits<size_t>::max()) const;
    Handle open(std::string_view path, bool writable = false) const;
    Handle create(std::string_view path, uint32_t mode, uint64_t allocationSize = 0);
    size_t read(Handle& handle, uint64_t offset, void* data, size_t length) const;
    size_t write(Handle& handle, uint64_t offset, const void* data, size_t length,
                 bool append = false, bool constrained = false);
    void truncate(Handle& handle, uint64_t size);
    // Metadata changes do not require a writable data handle.
    void chmod(Handle& handle, uint32_t mode);
    void remove(const Handle& handle, std::string_view path);
    void prepareDelete(const Handle& handle, std::string_view path, bool deleteOnClose = false);
    void cancelDelete(const Handle& handle);
    void finishDelete(const Handle& handle, std::string_view path);
    void rename(const Handle& handle, std::string_view from, std::string_view to, bool replace);

    void flush();
    Checkpoint checkpoint();
    // Persist an immutable preflight tree without publishing it to the journal.
    Checkpoint capture();
    uint64_t sequence() const noexcept;
    bool readOnly() const noexcept;
    Usage usage() const;
private:
    friend class Engine;
    explicit View(std::shared_ptr<detail::Branch> branch);
    std::shared_ptr<detail::Branch> branch_;
};

class Engine {
public:
    Engine(std::filesystem::path objectDir, std::filesystem::path checkpointDir,
           std::string baselineId, const std::vector<Entry>& entries,
           const std::filesystem::path& projectDirectory = {});
    ~Engine();
    bool caseSensitiveNames() const noexcept;
    std::shared_ptr<View> openView(std::string_view groupId, uint64_t generation,
                                   std::string_view restore = {}, bool discardUnconfirmed = false);
    std::pair<std::shared_ptr<View>, Checkpoint> switchView(std::string_view groupId, uint64_t generation,
        uint64_t expectedSeq, const std::vector<Entry>& changes);
    std::shared_ptr<View> openSnapshot(std::string_view id, const std::vector<Entry>& changes);
private:
    std::shared_ptr<detail::Repo> repo_;
    std::unique_ptr<detail::Views> views_;
};

} // namespace workspace
