#pragma once

#include <cstdlib>
#ifdef __linux__
#include <sys/sysmacros.h>
#endif
#include "git-batch-process.hpp"

namespace workspace::detail {

struct GitScope {
    std::string_view directory, identity, format, rootIdentity;
};

struct GitBlobSource {
    uint64_t size;
    GitObjectFormat format;
    std::array<char, 64> id{};

    std::string_view oid() const { return {id.data(), format == GitObjectFormat::sha1 ? 40u : 64u}; }
};

class GitSha1 {
#ifdef _WIN32
    BCRYPT_HASH_HANDLE hash_ = nullptr;
#elif defined(__APPLE__)
    CC_SHA1_CTX hash_;
#else
    std::unique_ptr<EVP_MD_CTX, decltype(&EVP_MD_CTX_free)> hash_{EVP_MD_CTX_new(), EVP_MD_CTX_free};
#endif
public:
    GitSha1() {
#ifdef _WIN32
        static const auto algorithm = [] {
            BCRYPT_ALG_HANDLE alg;
            if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA1_ALGORITHM, nullptr, 0) < 0)
                fail(Code::io, "opening Git SHA-1 provider");
            const auto close = [](void* handle) { BCryptCloseAlgorithmProvider(handle, 0); };
            return std::unique_ptr<void, decltype(close)>(alg, close);
        }();
        if (BCryptCreateHash(algorithm.get(), &hash_, nullptr, 0, nullptr, 0, 0) < 0)
            fail(Code::io, "initializing Git SHA-1 context");
#elif defined(__APPLE__)
        if (CC_SHA1_Init(&hash_) != 1) fail(Code::io, "initializing Git SHA-1 context");
#else
        if (!hash_ || EVP_DigestInit_ex(hash_.get(), EVP_sha1(), nullptr) != 1)
            fail(Code::io, "initializing Git SHA-1 context");
#endif
    }
    GitSha1(const GitSha1&) = delete;
    GitSha1& operator=(const GitSha1&) = delete;
    ~GitSha1() {
#ifdef _WIN32
        BCryptDestroyHash(hash_);
#endif
    }
    void add(const void* data, size_t length) {
        // All input is a short canonical header or a bounded stream chunk.
#ifdef _WIN32
        if (BCryptHashData(hash_, static_cast<unsigned char*>(const_cast<void*>(data)), static_cast<ULONG>(length), 0) < 0)
#elif defined(__APPLE__)
        if (CC_SHA1_Update(&hash_, data, static_cast<CC_LONG>(length)) != 1)
#else
        if (EVP_DigestUpdate(hash_.get(), data, length) != 1)
#endif
            fail(Code::io, "updating Git SHA-1 context");
    }
    bool matches(std::string_view expected) {
        std::array<unsigned char, 20> digest;
#ifdef _WIN32
        if (BCryptFinishHash(hash_, digest.data(), static_cast<ULONG>(digest.size()), 0) < 0)
#elif defined(__APPLE__)
        if (CC_SHA1_Final(digest.data(), &hash_) != 1)
#else
        unsigned length = 0;
        if (EVP_DigestFinal_ex(hash_.get(), digest.data(), &length) != 1 || length != digest.size())
#endif
            fail(Code::io, "finalizing Git SHA-1 context");
        for (size_t i = 0; i < digest.size(); ++i)
            if (expected[2 * i] != hex[digest[i] >> 4] || expected[2 * i + 1] != hex[digest[i] & 15]) return false;
        return true;
    }
};

inline std::string gitDirectoryIdentity(const std::filesystem::path& path, bool optional = false, bool version = false) {
#ifdef _WIN32
    const auto handle = CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (handle == INVALID_HANDLE_VALUE) {
        const auto error = GetLastError();
        if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) {
            if (optional) return {};
            fail(Code::corrupt, "Git object source directory is missing: " + path.u8string());
        }
        systemFailure("opening Git object source directory", error);
    }
    const DiskFile file(handle);
    BY_HANDLE_FILE_INFORMATION info{};
    if (!GetFileInformationByHandle(handle, &info)) systemFailure("inspecting Git object source directory");
    const auto inode = (uint64_t(info.nFileIndexHigh) << 32) | info.nFileIndexLow;
    if (!(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) || (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) || !inode)
        fail(Code::corrupt, "Git object source is not an ordinary directory: " + path.u8string());
    auto result = std::to_string(info.dwVolumeSerialNumber) + ':' + std::to_string(inode);
    if (version) {
        FILE_BASIC_INFO times{};
        if (!GetFileInformationByHandleEx(handle, FileBasicInfo, &times, sizeof times))
            systemFailure("checking local Git directory version");
        result += ':' + std::to_string(times.LastWriteTime.QuadPart) + ':' + std::to_string(times.ChangeTime.QuadPart);
    }
    return result;
#else
    struct stat info{};
    if (interrupted([&] { return ::lstat(path.c_str(), &info); }) == -1) {
        if (errno == ENOENT) {
            if (optional) return {};
            fail(Code::corrupt, "Git object source directory is missing: " + path.u8string());
        }
        systemFailure("inspecting Git object source directory");
    }
    if (!S_ISDIR(info.st_mode) || !info.st_ino)
        fail(Code::corrupt, "Git object source is not an ordinary directory: " + path.u8string());
    int64_t seconds = 0, nanos = 0;
#ifdef __APPLE__
    seconds = info.st_birthtimespec.tv_sec;
    nanos = info.st_birthtimespec.tv_nsec;
#elif defined(__linux__)
    struct statx identity{};
    if (interrupted([&] { return ::statx(AT_FDCWD, path.c_str(), AT_SYMLINK_NOFOLLOW, STATX_BASIC_STATS | STATX_BTIME, &identity); }) == 0) {
        if (identity.stx_ino != info.st_ino || !S_ISDIR(identity.stx_mode) ||
            makedev(identity.stx_dev_major, identity.stx_dev_minor) != info.st_dev)
            fail(Code::corrupt, "Git object source directory changed: " + path.u8string());
        if (identity.stx_mask & STATX_BTIME) {
            seconds = identity.stx_btime.tv_sec;
            nanos = identity.stx_btime.tv_nsec;
        }
    } else if (errno != ENOSYS && errno != EINVAL && errno != EOPNOTSUPP) {
        systemFailure("inspecting Git object source birth time");
    }
#endif
    constexpr int64_t scale = 1'000'000'000;
    if (seconds <= INT64_MIN / scale || seconds >= INT64_MAX / scale)
        fail(Code::corrupt, "cannot represent Git object source directory identity: " + path.u8string());
    auto result = std::to_string(static_cast<std::make_unsigned_t<dev_t>>(info.st_dev)) + ':' + std::to_string(info.st_ino) +
        ':' + std::to_string(seconds * scale + nanos);
    if (version) {
#ifdef __APPLE__
        const auto& m = info.st_mtimespec;
        const auto& c = info.st_ctimespec;
#else
        const auto& m = info.st_mtim;
        const auto& c = info.st_ctim;
#endif
        result += ':' + std::to_string(m.tv_sec) + ':' + std::to_string(m.tv_nsec) + ':' +
            std::to_string(c.tv_sec) + ':' + std::to_string(c.tv_nsec);
    }
    return result;
#endif
}

inline bool sameGitPath(const std::filesystem::path& a, const std::filesystem::path& b) {
#ifdef _WIN32
    const auto& left = a.native();
    const auto& right = b.native();
    return CompareStringOrdinal(left.c_str(), -1, right.c_str(), -1, TRUE) == CSTR_EQUAL;
#else
    return a == b;
#endif
}

inline std::string gitObjectStamp(const std::filesystem::path& path, bool alternate) {
#ifdef _WIN32
    const auto handle = CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (handle == INVALID_HANDLE_VALUE) {
        const auto error = GetLastError();
        if (error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND) return {};
        systemFailure("checking local Git object path", error);
    }
    const DiskFile file(handle);
    if (alternate) fail(Code::corrupt, "unscoped Git object path: " + path.u8string());
    const auto info = file.identity();
    FILE_BASIC_INFO times{};
    if (!GetFileInformationByHandleEx(handle, FileBasicInfo, &times, sizeof times))
        systemFailure("checking local Git object version");
    return std::to_string(info.dwVolumeSerialNumber) + ':' + std::to_string(info.nFileIndexHigh) + ':' +
        std::to_string(info.nFileIndexLow) + ':' + std::to_string(dataSize(info)) + ':' +
        std::to_string(times.LastWriteTime.QuadPart) + ':' + std::to_string(times.ChangeTime.QuadPart);
#else
    struct stat info{};
    if (interrupted([&] { return ::lstat(path.c_str(), &info); }) == -1) {
        if (errno == ENOENT) return {};
        systemFailure("checking local Git object path");
    }
    if (alternate || !S_ISREG(info.st_mode)) fail(Code::corrupt, "unscoped Git object path: " + path.u8string());
#ifdef __APPLE__
    const auto& m = info.st_mtimespec;
    const auto& c = info.st_ctimespec;
#else
    const auto& m = info.st_mtim;
    const auto& c = info.st_ctim;
#endif
    return std::to_string(static_cast<std::make_unsigned_t<dev_t>>(info.st_dev)) + ':' +
        std::to_string(info.st_ino) + ':' + std::to_string(info.st_size) + ':' + std::to_string(m.tv_sec) + ':' +
        std::to_string(m.tv_nsec) + ':' + std::to_string(c.tv_sec) + ':' + std::to_string(c.tv_nsec);
#endif
}

inline DiskFile gitTemporaryFile() {
#ifdef _WIN32
    wchar_t temporary[MAX_PATH];
    const auto count = GetTempPathW(MAX_PATH, temporary);
    if (!count || count >= MAX_PATH) systemFailure("resolving temporary Git blob directory");
    const std::filesystem::path dir(std::wstring_view(temporary, count));
    static std::atomic_uint64_t next{0};
    for (;;) {
        const auto leaf = ".omp-git-" + std::to_string(GetCurrentProcessId()) + '-' +
            std::to_string(next.fetch_add(1, std::memory_order_relaxed));
        const auto file = CreateFileW((dir / leaf).c_str(), GENERIC_READ | GENERIC_WRITE | DELETE, 0, nullptr, CREATE_NEW,
            FILE_ATTRIBUTE_TEMPORARY | FILE_FLAG_DELETE_ON_CLOSE | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
        if (file != INVALID_HANDLE_VALUE) return DiskFile(file);
        const auto error = GetLastError();
        if (error != ERROR_FILE_EXISTS && error != ERROR_ALREADY_EXISTS) systemFailure("creating temporary Git blob window", error);
    }
#else
    const auto temporary = std::getenv("TMPDIR");
    const std::filesystem::path dir(temporary && *temporary ? temporary : "/tmp");
#ifdef __linux__
    const auto anonymous = interrupted([&] { return ::open(dir.c_str(), O_RDWR | O_TMPFILE | O_CLOEXEC, 0600); });
    if (anonymous >= 0) return DiskFile(anonymous);
    if (errno != EOPNOTSUPP && errno != EINVAL && errno != EISDIR && errno != ENOENT)
        systemFailure("creating anonymous Git blob window");
#endif
    auto pattern = (dir / ".omp-git-XXXXXX").native();
#ifdef __linux__
    const auto fd = ::mkostemp(pattern.data(), O_CLOEXEC);
#else
    const auto fd = ::mkstemp(pattern.data());
#endif
    if (fd < 0) systemFailure("creating temporary Git blob window");
    DiskFile file(fd);
    if (interrupted([&] { return ::unlink(pattern.c_str()); }) == -1) systemFailure("unlinking temporary Git blob window");
#ifndef __linux__
    if (::fcntl(fd, F_SETFD, FD_CLOEXEC) == -1) systemFailure("restricting temporary Git blob window inheritance");
#endif
    return file;
#endif
}

} // namespace workspace::detail

#include "core-delta.hpp"
#include "git-delta-authority.hpp"
#include "git-delta-tree.hpp"

namespace workspace::detail {

class GitBatchReader {
    static constexpr uint64_t windowLimit = 64 * 1024 * 1024;
    using DigestBytes = std::array<unsigned char, 32>;

    // Receipts come only from a successful whole-body validation. They let a
    // second cat-file cursor authenticate each window before exposing it.
    struct Receipts {
        std::array<char, 64> digest;
        std::array<DigestBytes, 64> first;
        DiskFile spill;
        std::optional<Sha256> partial;
        uint64_t count = 0;

        explicit Receipts(const std::string& expected) { std::copy(expected.begin(), expected.end(), digest.begin()); }

        void add(uint64_t at, const unsigned char* bytes, size_t length, uint64_t size) {
            while (length) {
                const auto boundary = at + std::min(size - at, windowLimit - at % windowLimit);
                const auto take = static_cast<size_t>(std::min<uint64_t>(length, boundary - at));
                if (!partial) partial.emplace();
                partial->add(bytes, take);
                at += take;
                bytes += take;
                length -= take;
                if (at != boundary) continue;
                const auto receipt = partial->finishBytes();
                partial.reset();
                if (count < first.size()) first[static_cast<size_t>(count)] = receipt;
                else {
                    if (!spill) spill = gitTemporaryFile();
                    spill.write(receipt.data(), receipt.size());
                }
                ++count;
            }
        }

        DigestBytes at(uint64_t index) const {
            if (index >= count) fail(Code::corrupt, "missing verified Git window receipt");
            if (index < first.size()) return first[static_cast<size_t>(index)];
            DigestBytes result;
            spill.readAt((index - first.size()) * result.size(), result.data(), result.size());
            return result;
        }
    };

    struct Binding {
        std::array<unsigned char, 32> repository, loose;

        bool operator==(const Binding& other) const { return repository == other.repository && loose == other.loose; }
        bool operator!=(const Binding& other) const { return !(*this == other); }
    };
public:
    struct Proof {
        Binding binding;
        std::array<char, 64> oid;
        uint64_t size;
        std::shared_ptr<const Receipts> receipts{};
    };
    struct ProtectionProof {
        GitDeltaAuthority authority;
        std::array<unsigned char, 32> repository, ref;
        std::string commit, oid;
        GitProtectedPath path;
        mutable GitDeltaControl::Revision controlRevision;

        ProtectionProof(GitDeltaAuthority authority, std::array<unsigned char, 32> repository,
                        std::array<unsigned char, 32> ref, std::string commit, std::string oid,
                        GitProtectedPath path, GitDeltaControl::Revision revision)
            : authority(std::move(authority)), repository(repository), ref(ref), commit(std::move(commit)),
              oid(std::move(oid)), path(std::move(path)), controlRevision(revision) {}
    };
    using DeltaProtection = std::shared_ptr<const ProtectionProof>;

private:
    Budget& ledger_;
    const GitLaunch launch_;
    const std::filesystem::path repo_;
    mutable GitDeltaControl control_;
    std::timed_mutex lock_;
    MemoryCounter processMemory_, windowFileBytes_;
    struct ProcessDeleter {
        BudgetAllocator<GitBatchProcess> allocator;
        void operator()(GitBatchProcess* process) noexcept {
            process->~GitBatchProcess();
            allocator.deallocate(process, 1);
        }
    };
    using Process = std::unique_ptr<GitBatchProcess, ProcessDeleter>;
    Process process_;
    std::array<unsigned char, 32> processBinding_{};
    std::atomic_uint64_t launches_{0}, restarts_{0}, requests_{0}, responses_{0}, readBytes_{0}, windowHits_{0};
    bool primaryStarted_ = false;
    struct Window {
        uint64_t start, end;
        DiskFile file;
        MemoryCounter* meter;
        size_t written = 0;

        Window(uint64_t first, uint64_t last, MemoryCounter& counter)
            : start(first), end(last), file(gitTemporaryFile()), meter(&counter) {}
        Window(Window&& other) noexcept : start(other.start), end(other.end), file(std::move(other.file)),
            meter(other.meter), written(std::exchange(other.written, 0)) {}
        Window& operator=(Window&& other) noexcept {
            if (this != &other) {
                file = std::move(other.file);
                meter->subtract(written);
                start = other.start;
                end = other.end;
                meter = other.meter;
                written = std::exchange(other.written, 0);
            }
            return *this;
        }
        ~Window() {
            file.close();
            meter->subtract(written);
        }

        void append(const unsigned char* bytes, size_t count) {
            file.write(bytes, count);
            written += count;
            meter->add(count);
        }

        void appendOverlap(uint64_t offset, const unsigned char* bytes, size_t count) {
            const auto first = std::max(offset, start), last = std::min(offset + count, end);
            if (first < last) append(bytes + static_cast<size_t>(first - offset), static_cast<size_t>(last - first));
        }
    };
    struct Replay {
        std::array<char, 64> digest{};
        Proof proof;
        std::optional<Window> window, terminal;
        Process process;
        uint64_t position = 0;

        Replay(const std::string& expected, const Proof& verified, ProcessDeleter deleter)
            : proof(verified), process(nullptr, deleter) { std::copy(expected.begin(), expected.end(), digest.begin()); }
    };
    // Each of two independent cursors keeps one 64 MiB forward window and
    // less than two 64 KiB chunks of authenticated terminal data.
    std::array<std::optional<Replay>, 2> replay_;
    std::weak_ptr<const ProtectionProof> lastProtection_;
    struct DirectRefProof { DigestBytes key, repository, stamp; };
    std::array<std::optional<DirectRefProof>, 2> directRefs_;

    void startProcess(Process& process) {
        auto& allocator = process.get_deleter().allocator;
        auto* next = allocator.allocate(1);
        try { ::new (static_cast<void*>(next)) GitBatchProcess(launch_.executable, repo_); }
        catch (...) { allocator.deallocate(next, 1); throw; }
        process.reset(next);
        ++launches_;
    }

    void checkSource(const GitBlobSource& source) const {
        if (!launch_.executable.is_absolute() || (source.format == GitObjectFormat::sha1 ? "sha1" : "sha256") != launch_.format)
            fail(Code::corrupt, "Git blob source does not belong to this workspace baseline");
        if (!repo_.is_absolute() || !deltaHex(source.oid(), source.oid().size()))
            fail(Code::corrupt, "invalid Git blob common directory or object ID");
    }

    static void addStamp(Sha256& hash, std::string_view stamp) {
        const auto size = stamp.size();
        hash.add(&size, sizeof size);
        if (size) hash.add(stamp.data(), size);
    }

    std::array<unsigned char, 32> bindRepository() const {
        std::error_code error;
        const auto canonical = std::filesystem::canonical(repo_, error);
        if (error || !sameGitPath(repo_, canonical) || gitDirectoryIdentity(repo_) != launch_.identity)
            fail(Code::corrupt, "Git object source common directory changed: " + launch_.directory);
        const auto objects = repo_ / "objects";
        const auto info = objects / "info", packs = objects / "pack";
        Sha256 repository;
        addStamp(repository, gitDirectoryIdentity(objects));
        const auto infoVersion = gitDirectoryIdentity(info, true, true);
        addStamp(repository, infoVersion);
        addStamp(repository, gitObjectStamp(repo_ / "config", false));
        if (!infoVersion.empty()) {
            gitObjectStamp(info / "alternates", true);
            gitObjectStamp(info / "http-alternates", true);
        }
        const auto packVersion = gitDirectoryIdentity(packs, true, true);
        addStamp(repository, packVersion);
        if (!packVersion.empty()) {
            // Keep a bounded fingerprint, not a copy of the pack inventory per
            // hot object. A different enumeration order safely forces a miss.
            static const std::filesystem::path incremental = "multi-pack-index.d";
            static const auto midx = std::filesystem::path("multi-pack-index-").native();
            const auto stampEntries = [&](const std::filesystem::path& directory, auto accepts) {
                for (std::filesystem::directory_iterator it(directory, error), end; !error && it != end; it.increment(error)) {
                    const auto leaf = it->path().filename();
                    if (!accepts(leaf)) continue;
                    const auto version = gitObjectStamp(it->path(), false);
                    if (version.empty()) fail(Code::corrupt, "local Git pack entry changed: " + it->path().u8string());
                    addStamp(repository, leaf.u8string());
                    addStamp(repository, version);
                }
                if (error) fail(Code::io, "checking local Git pack files: " + error.message());
            };
            stampEntries(packs, [&](const std::filesystem::path& leaf) {
                const auto ext = leaf.extension();
                return ext == ".pack" || ext == ".idx" || ext == ".rev" || ext == ".promisor" ||
                    leaf == "multi-pack-index" || (ext == ".bitmap" && leaf.native().compare(0, midx.size(), midx) == 0);
            });
            addStamp(repository, {});
            const auto chainDirectory = gitDirectoryIdentity(packs / incremental, true, true);
            addStamp(repository, chainDirectory);
            if (!chainDirectory.empty()) {
                stampEntries(packs / incremental, [&](const std::filesystem::path& leaf) {
                    return leaf == "multi-pack-index-chain" ||
                        (leaf.extension() == ".midx" && leaf.native().compare(0, midx.size(), midx) == 0);
                });
            }
        }
        return repository.finishBytes();
    }

    std::array<unsigned char, 32> bindLoose(std::string_view oid) const {
        const auto loose = repo_ / "objects" / oid.substr(0, 2);
        Sha256 object;
        const auto identity = gitDirectoryIdentity(loose, true);
        addStamp(object, identity);
        if (!identity.empty()) addStamp(object, gitObjectStamp(loose / oid.substr(2), false));
        return object.finishBytes();
    }

    Binding bind(const GitBlobSource& source) const { return {bindRepository(), bindLoose(source.oid())}; }

    std::unique_lock<std::timed_mutex> lock(const std::atomic_bool* cancelled) {
        std::unique_lock guard(lock_, std::defer_lock);
        if (!cancelled) guard.lock();
        else while (!guard.try_lock_for(std::chrono::milliseconds(20))) checkCancelled(cancelled);
        checkCancelled(cancelled);
        return guard;
    }

    static void checkCancelled(const std::atomic_bool* cancelled) {
        if (cancelled && cancelled->load(std::memory_order_relaxed))
            fail(Code::cancelled, "local Git batch read was cancelled");
    }

    void ensureProcess(const std::array<unsigned char, 32>& binding) {
        if (processBinding_ != binding) process_.reset();
        if (!process_) {
            startProcess(process_);
            if (std::exchange(primaryStarted_, true)) ++restarts_;
            processBinding_ = binding;
        }
    }

    static void expect(GitBatchProcess& process, std::string_view text, const char* diagnostic) {
        for (const auto byte : text)
            if (process.character() != byte) fail(Code::corrupt, diagnostic);
    }

    std::array<unsigned char, 32> refStamp(std::string_view ref) const {
        Sha256 hash;
        gitObjectStamp(repo_ / "commondir", true);
        const auto relative = std::filesystem::u8path(ref);
        auto dir = repo_;
        for (const auto& part : relative.parent_path()) {
            dir /= part;
            const auto identity = gitDirectoryIdentity(dir, true);
            addStamp(hash, identity);
            if (identity.empty()) break;
        }
        addStamp(hash, gitObjectStamp(repo_ / relative, false));
        addStamp(hash, gitObjectStamp(repo_ / "packed-refs", false));
        const auto table = repo_ / "reftable";
        const auto tableIdentity = gitDirectoryIdentity(table, true, true);
        addStamp(hash, tableIdentity);
        if (!tableIdentity.empty()) {
            std::error_code error;
            for (std::filesystem::directory_iterator it(table, error), end; !error && it != end; it.increment(error)) {
                const auto name = it->path().filename(), ext = name.extension();
                if (name != "tables.list" && ext != ".ref" && ext != ".log") continue;
                const auto stamp = gitObjectStamp(it->path(), false);
                if (stamp.empty()) fail(Code::stale, "local Git reftable changed during source verification");
                addStamp(hash, name.u8string());
                addStamp(hash, stamp);
            }
            if (error) fail(Code::io, "checking local Git reftable files: " + error.message());
        }
        return hash.finishBytes();
    }

    void verifyRef(const std::string& ref, std::string_view commit, const std::atomic_bool* cancelled) {
        auto reservation = objectScratch(ledger_, sizeof(GitBatchProcess));
        reservation.commit();
        reservation.setPinned(true);
        const MemoryCharge charge(processMemory_, sizeof(GitBatchProcess));
        GitBatchProcess process(launch_.executable, repo_, ref, cancelled);
        ++launches_;
        static constexpr auto diagnostic = "local Git protection is not the expected direct reference";
        expect(process, commit, diagnostic);
        expect(process, " ", diagnostic);
        expect(process, ref, diagnostic);
        expect(process, " ", diagnostic);
        const auto end = process.character();
        if ((end == '\r' ? process.character() : end) != '\n') fail(Code::corrupt, diagnostic);
        process.finishRef();
    }

    void protectRef(const std::string& ref, const std::string& commit, const DigestBytes& repository, const DigestBytes& stamp,
                    const std::atomic_bool* cancelled) {
        Sha256 hash;
        addStamp(hash, ref);
        addStamp(hash, commit);
        const auto key = hash.finishBytes();
        for (size_t i = 0; i < directRefs_.size(); ++i) {
            const auto& prior = directRefs_[i];
            if (prior && prior->key == key && prior->repository == repository && prior->stamp == stamp) {
                if (i) std::swap(directRefs_[0], directRefs_[i]);
                return;
            }
        }
        verifyRef(ref, commit, cancelled);
        if (refStamp(ref) != stamp) fail(Code::stale, "local Git protection ref changed during verification");
        directRefs_[1] = directRefs_[0];
        directRefs_[0] = DirectRefProof{key, repository, stamp};
    }

    template<class Hash, class Match, class Visit>
    void protectedObject(std::string_view oid, std::string_view kind, unsigned char* buffer,
                         const std::atomic_bool* cancelled, Hash& hash, Match matches, Visit visit) {
        auto& process = *process_;
        process.request(oid, cancelled);
        ++requests_;
        static constexpr auto diagnostic = "invalid or missing local Git batch protection object header";
        expect(process, oid, diagnostic);
        expect(process, " ", diagnostic);
        expect(process, kind, diagnostic);
        expect(process, " ", diagnostic);
        char size[20];
        auto* end = size;
        for (auto ch = process.character(); ch != '\n'; ch = process.character()) {
            if (end == size + sizeof size || ch < '0' || ch > '9') fail(Code::corrupt, diagnostic);
            *end++ = ch;
        }
        uint64_t remaining = 0;
        const auto extent = std::from_chars(size, end, remaining);
        if (extent.ec != std::errc{} || (end - size > 1 && size[0] == '0') || remaining > maxFileSize)
            fail(Code::corrupt, diagnostic);
        hash.add(kind.data(), kind.size());
        hash.add(" ", 1);
        hash.add(size, static_cast<size_t>(end - size));
        hash.add("", 1);
        while (remaining) {
            const auto length = static_cast<size_t>(std::min<uint64_t>(ioChunk, remaining));
            process.read(buffer, length);
            readBytes_.fetch_add(length, std::memory_order_relaxed);
            hash.add(buffer, length);
            visit(buffer, length);
            remaining -= length;
        }
        if (process.character() != '\n') fail(Code::corrupt, "invalid local Git batch protection object terminator");
        process.finishResponse();
        if (!matches(hash)) fail(Code::corrupt, "local Git protection " + std::string(kind) + " has incorrect Git OID: " + std::string(oid));
        ++responses_;
    }

    template<class Visit>
    void protectedObject(std::string_view oid, std::string_view kind, unsigned char* buffer,
                         const std::atomic_bool* cancelled, Visit visit) {
        if (launch_.format == "sha1") {
            GitSha1 hash;
            protectedObject(oid, kind, buffer, cancelled, hash, [&](auto& bytes) { return bytes.matches(oid); }, visit);
        } else {
            Sha256 hash;
            protectedObject(oid, kind, buffer, cancelled, hash,
                [&](auto& bytes) { return digestMatches(bytes.finishBytes(), oid); }, visit);
        }
    }

    GitProtectedPath verifyMembership(const GitDeltaAuthority& authority, const DeltaBase& base,
                                       const std::atomic_bool* cancelled) {
        constexpr auto scratch = ioChunk + sizeof(GitMembershipQueue) + sizeof(GitTreeEntries);
        auto reservation = objectScratch(ledger_, scratch);
        reservation.commit();
        reservation.setPinned(true);
        const MemoryCharge charge(processMemory_, scratch);
        std::array<unsigned char, ioChunk> buffer;
        const auto width = base.commit.size();
        std::array<char, 70> treeLine;
        size_t headerSize = 0;
        GitProtectedObject commit{{}, bindLoose(base.commit)};
        std::copy(base.commit.begin(), base.commit.end(), commit.oid.begin());
        protectedObject(base.commit, "commit", buffer.data(), cancelled, [&](const unsigned char* bytes, size_t count) {
            const auto take = std::min(width + 6 - headerSize, count);
            std::memcpy(treeLine.data() + headerSize, bytes, take);
            headerSize += take;
        });
        if (headerSize != width + 6 || std::string_view(treeLine.data(), 5) != "tree " ||
            !deltaHex({treeLine.data() + 5, width}, width) || treeLine[headerSize - 1] != '\n')
            fail(Code::corrupt, "invalid Git tree for protected commit " + base.commit);

        GitMembershipQueue pending;
        GitMembershipQueue::Node initial{{}, GitMembershipQueue::root, 0, 7, false};
        std::copy_n(treeLine.data() + 5, width, initial.object.oid.data());
        pending.add(initial);
        const auto scopeDepth = authority.scope.empty() ? 0 : std::count(authority.scope.begin(), authority.scope.end(), '/') + 1;
        GitTreeEntries entries(width);
        for (uint64_t i = 0; i < pending.size(); ++i) {
            checkCancelled(cancelled);
            const auto node = pending.get(i);
            const std::string_view oid(node.object.oid.data(), width);
            const auto version = bindLoose(oid);
            const auto scopePart = gitTreePart(authority.scope, node.depth);
            bool member = false, scopeDirectory = false;
            protectedObject(oid, "tree", buffer.data(), cancelled, [&](const unsigned char* bytes, size_t count) {
                entries.add(bytes, count, [&](std::string_view mode, std::string_view name, const std::array<char, 64>& id) {
                    const auto tree = mode == "40000" || mode == "040000";
                    if (gitInternalName(name, ".git") || (node.omp && gitInternalName(name, "conductor"))) return;
                    if (node.depth < scopeDepth) {
                        if (!tree || !gitMemberName(name, scopePart)) return;
                        if (scopeDirectory) fail(Code::corrupt, "ambiguous Git delta project scope");
                        scopeDirectory = true;
                    }
                    auto hidden = node.hidden;
                    if (node.depth >= scopeDepth) {
                        const auto depth = node.depth - static_cast<uint32_t>(scopeDepth);
                        for (unsigned bit = 0; bit < authority.hidden.size(); ++bit) {
                            if (!(hidden & (1u << bit))) continue;
                            const auto part = gitTreePart(authority.hidden[bit], depth);
                            if (part.empty() || !gitMemberName(name, part)) hidden &= static_cast<uint8_t>(~(1u << bit));
                            else if (gitTreePart(authority.hidden[bit], depth + 1).empty()) return;
                        }
                    }
                    if (!tree && (mode == "100644" || mode == "100755") && std::string_view(id.data(), width) == base.oid)
                        member = true;
                    else if (tree && !member) {
                        if (node.depth == UINT32_MAX) fail(Code::resource, "protected Git tree exceeds the traversal depth");
                        pending.add({{id, {}}, i, node.depth + 1, hidden, gitInternalName(name, ".omp")});
                    }
                });
            });
            entries.finish();
            pending.stamp(i, version);
            if (member) {
                GitProtectedPath path{GitProtectedPath::allocator_type(ledger_, BudgetClass::io, &processMemory_)};
                for (auto at = i; at != GitMembershipQueue::root;) {
                    const auto parent = pending.get(at);
                    path.push_back(parent.object);
                    at = parent.parent;
                }
                path.push_back(commit);
                return path;
            }
        }
        fail(Code::corrupt, "Git delta blob " + base.oid + " is outside protected commit " + base.commit);
    }

    struct IndexProtection {
        uint64_t count;
        sqlite3_int64 owner;
    };
    using IndexChainBuffer = std::array<char, 16 * 64>;

    static size_t indexEntries(uint64_t count, uint64_t cursor, size_t width) {
        if (count < 2 || cursor > maxFileSize || count > (maxFileSize - cursor) / width)
            fail(Code::corrupt, "invalid Git protection proof spool extent");
        return static_cast<size_t>(IndexChainBuffer{}.size() / width);
    }

    static void appendProtectionBinding(Sha256& aggregate, const GitDeltaAuthority& authority,
                                        std::string_view commit, std::string_view oid, const DigestBytes& repository,
                                        const DigestBytes& ref, uint64_t count) {
        addStamp(aggregate, authority.ref);
        addStamp(aggregate, authority.scope);
        for (const auto& path : authority.hidden) addStamp(aggregate, path);
        aggregate.add(&authority.control.first, sizeof authority.control.first);
        aggregate.add(&authority.control.second, sizeof authority.control.second);
        aggregate.add(&authority.owner, sizeof authority.owner);
        addStamp(aggregate, commit);
        addStamp(aggregate, oid);
        aggregate.add(repository.data(), repository.size());
        aggregate.add(ref.data(), ref.size());
        aggregate.add(&count, sizeof count);
    }

    bool currentProtection(const ProtectionProof& proof) const {
        if (bindRepository() != proof.repository || refStamp(proof.authority.ref) != proof.ref) return false;
        for (const auto& item : proof.path) {
            if (bindLoose({item.oid.data(), proof.commit.size()}) != item.stamp) return false;
        }
        return true;
    }

    static bool sameSource(const Proof& proof, const GitBlobSource& source) {
        return proof.size == source.size && proof.oid == source.id;
    }

    void beginBlob(GitBatchProcess& process, const GitBlobSource& source, std::string_view sizeText,
                   const std::atomic_bool* cancelled) {
        // The batch header must name this exact object, type and canonical size.
        process.request(source.oid(), cancelled);
        ++requests_;
        static constexpr auto header = "invalid or missing local Git batch blob header";
        expect(process, source.oid(), header);
        expect(process, " blob ", header);
        expect(process, sizeText, header);
        expect(process, "\n", header);
    }

    static void finishBlob(GitBatchProcess& process) {
        if (process.character() != '\n') fail(Code::corrupt, "invalid local Git batch blob terminator");
        process.finishResponse();
    }

    template<class Hash, class Match, class Validation, class Visit>
    void readBlob(GitBatchProcess& process, const GitBlobSource& source, const std::string& digest,
                  uint64_t offset, unsigned char* out, size_t count, unsigned char* scratch,
                  Hash& oid, Match matches, Validation& raw, Visit& visit, Window* window, Window* terminal, Receipts* receipts,
                  const std::atomic_bool* cancelled) {
        char size[21];
        const auto sizeEnd = std::to_chars(size, size + sizeof size, source.size).ptr;
        const std::string_view sizeText(size, static_cast<size_t>(sizeEnd - size));
        beginBlob(process, source, sizeText, cancelled);
        oid.add("blob ", 5);
        oid.add(size, sizeText.size());
        oid.add("", 1);
        for (uint64_t at = 0; at < source.size;) {
            const bool returning = at >= offset && at < offset + count;
            const auto end = at < offset ? offset : returning ? offset + count : source.size;
            const auto length = static_cast<size_t>(std::min<uint64_t>(end - at, ioChunk));
            const auto dst = returning ? out + static_cast<size_t>(at - offset) : scratch;
            process.read(dst, length);
            readBytes_.fetch_add(length, std::memory_order_relaxed);
            raw.add(dst, length);
            oid.add(dst, length);
            if (receipts) receipts->add(at, dst, length, source.size);
            if (window) window->appendOverlap(at, dst, length);
            if (terminal) terminal->appendOverlap(at, dst, length);
            visit(at, dst, length);
            at += length;
        }
        finishBlob(process);
        if (!matches(oid)) fail(Code::corrupt, "local Git blob has incorrect Git OID");
        if (!raw.matches(digest)) fail(Code::corrupt, "local Git blob has incorrect content digest");
    }

    void clearReplay() {
        for (auto& slot : replay_) slot.reset();
    }

    Replay* findReplay(const GitBlobSource& source, const std::string& digest, const Proof& current) {
        for (size_t i = 0; i < replay_.size(); ++i) {
            auto& slot = replay_[i];
            if (!slot) continue;
            const auto same = sameSource(slot->proof, source);
            if (slot->proof.binding.repository != current.binding.repository ||
                (same && slot->proof.binding.loose != current.binding.loose)) {
                if (same) process_.reset();
                slot.reset();
                continue;
            }
            if (same && std::equal(digest.begin(), digest.end(), slot->digest.begin())) {
                if (i) std::swap(replay_[0], replay_[i]);
                return &*replay_[0];
            }
        }
        if (!replay_[0]) std::swap(replay_[0], replay_[1]);
        return nullptr;
    }

    Replay& installReplay(const std::string& digest, const Proof& proof) {
        Process idle(nullptr, process_.get_deleter());
        if (replay_[1] && replay_[1]->position == replay_[1]->proof.size &&
            replay_[1]->proof.binding.repository == proof.binding.repository)
            idle = std::move(replay_[1]->process);
        replay_[1] = std::move(replay_[0]);
        auto& slot = replay_[0].emplace(digest, proof, process_.get_deleter());
        if (idle) {
            slot.process = std::move(idle);
            slot.position = proof.size;
        }
        return slot;
    }

    static Window* windowAt(Replay& slot, uint64_t offset) {
        if (slot.window && offset >= slot.window->start && offset < slot.window->end) return &*slot.window;
        if (slot.terminal && offset >= slot.terminal->start && offset < slot.terminal->end) return &*slot.terminal;
        return nullptr;
    }

    void replayWindow(Replay& slot, const GitBlobSource& source, uint64_t offset,
                      MemoryCounter& buffers, const std::atomic_bool* cancelled) {
        const auto start = offset - offset % windowLimit;
        const auto end = start + std::min(windowLimit, source.size - start);
        slot.window.reset();
        auto reservation = objectScratch(ledger_, ioChunk);
        reservation.commit();
        reservation.setPinned(true);
        const MemoryCharge charge(buffers, ioChunk);
        std::array<unsigned char, ioChunk> buffer;
        Window pending{start, slot.terminal ? std::min(end, slot.terminal->start) : end, windowFileBytes_};
        if (!slot.process || slot.position > start) {
            // An incomplete batch response must never be reused as a command
            // stream. A fully drained child can start from zero again.
            const bool restarting = slot.process && slot.position != source.size;
            if (restarting) slot.process.reset();
            if (!slot.process) startProcess(slot.process);
            if (restarting) ++restarts_;
            char size[21];
            const auto last = std::to_chars(size, size + sizeof size, source.size).ptr;
            beginBlob(*slot.process, source, {size, static_cast<size_t>(last - size)}, cancelled);
            slot.position = 0;
        } else slot.process->resumeResponse(cancelled);

        while (slot.position < end) {
            const auto index = slot.position / windowLimit;
            const auto boundary = slot.position + std::min(windowLimit, source.size - slot.position);
            Sha256 hash;
            do {
                const auto count = static_cast<size_t>(std::min<uint64_t>(buffer.size(), boundary - slot.position));
                slot.process->read(buffer.data(), count);
                readBytes_.fetch_add(count, std::memory_order_relaxed);
                hash.add(buffer.data(), count);
                pending.appendOverlap(slot.position, buffer.data(), count);
                slot.position += count;
            } while (slot.position < boundary);
            if (hash.finishBytes() != slot.proof.receipts->at(index))
                fail(Code::corrupt, "local Git replay window differs from the verified blob");
        }
        if (slot.position == source.size) {
            finishBlob(*slot.process);
            ++responses_;
        } else slot.process->pauseResponse();
        slot.window = std::move(pending);
    }

public:
    explicit GitBatchReader(Budget& ledger, GitLaunch launch = GitLaunch::fromProvider())
        : ledger_(ledger), launch_(std::move(launch)), repo_(std::filesystem::u8path(launch_.directory)),
          process_(nullptr, ProcessDeleter{BudgetAllocator<GitBatchProcess>(ledger_, BudgetClass::reclaimable, &processMemory_)}) {}
    bool bound() const { return !launch_.directory.empty(); }
    GitScope scope() const { return {launch_.directory, launch_.identity, launch_.format, launch_.rootIdentity}; }

    void stats(CacheStats& result) const {
        result.gitProcessLaunches = launches_.load(std::memory_order_relaxed);
        result.gitProcessRestarts = restarts_.load(std::memory_order_relaxed);
        result.gitRequests = requests_.load(std::memory_order_relaxed);
        result.gitResponses = responses_.load(std::memory_order_relaxed);
        result.gitReadBytes = readBytes_.load(std::memory_order_relaxed);
        result.gitWindowHits = windowHits_.load(std::memory_order_relaxed);
        result.gitReaderBytes = processMemory_.current.load(std::memory_order_relaxed);
        result.gitReaderPeakBytes = processMemory_.peak.load(std::memory_order_relaxed);
        result.gitWindowFileBytes = windowFileBytes_.current.load(std::memory_order_relaxed);
        result.gitWindowFilePeakBytes = std::max(result.gitWindowFileBytes,
            static_cast<uint64_t>(windowFileBytes_.peak.load(std::memory_order_relaxed)));
    }

    bool current(const GitBlobSource& source, const Proof& proof) const {
        checkSource(source);
        return sameSource(proof, source) && bind(source) == proof.binding;
    }

    Proof inspect(const GitBlobSource& source) const {
        checkSource(source);
        return {bind(source), source.id, source.size};
    }

    static void appendProof(Sha256& aggregate, std::string_view digest, const Proof& proof) {
        aggregate.add(digest.data(), digest.size());
        aggregate.add(proof.oid.data(), proof.oid.size());
        aggregate.add(&proof.size, sizeof proof.size);
        aggregate.add(proof.binding.repository.data(), proof.binding.repository.size());
        aggregate.add(proof.binding.loose.data(), proof.binding.loose.size());
    }

private:
    template<bool Streaming, class Validation, class Visit>
    Proof transfer(const GitBlobSource& source, const std::string& digest, uint64_t offset, unsigned char* out, size_t count,
                   MemoryCounter& buffers, Validation& raw, Visit visit, const std::atomic_bool* cancelled,
                   const Proof* previous, uint64_t warmOffset, size_t warmLength) {
        if (!isHash(digest) || offset > source.size || count > source.size - offset ||
            warmOffset > source.size || warmLength > source.size - warmOffset)
            fail(Code::corrupt, "invalid workspace Git blob extent or digest");
        const auto guard = lock(cancelled);
        bool exchangeStarted = false;
        try {
            auto proof = inspect(source);
            auto* slot = findReplay(source, digest, proof);
            if constexpr (!Streaming) {
                if (!slot && previous && sameSource(*previous, source) && previous->binding == proof.binding &&
                    previous->receipts && std::equal(digest.begin(), digest.end(), previous->receipts->digest.begin()))
                    slot = &installReplay(digest, *previous);
                const auto* cached = slot ? windowAt(*slot, offset) : nullptr;
                if (slot && (!count || slot->proof.receipts || (cached && count <= cached->end - offset))) {
                    for (size_t copied = 0; copied < count;) {
                        const auto at = offset + copied;
                        auto* window = windowAt(*slot, at);
                        if (window) ++windowHits_;
                        else {
                            exchangeStarted = true;
                            replayWindow(*slot, source, at, buffers, cancelled);
                            window = &*slot->window;
                        }
                        const auto length = static_cast<size_t>(std::min<uint64_t>(count - copied, window->end - at));
                        window->file.readAt(at - window->start, out + copied, length);
                        copied += length;
                    }
                    if (bind(source) != proof.binding) fail(Code::corrupt, "Git blob source changed during read");
                    checkCancelled(cancelled);
                    return slot->proof;
                }
            }
            if (previous && sameSource(*previous, source) && previous->binding != proof.binding) process_.reset();
            ensureProcess(proof.binding.repository);
            if (slot) proof.receipts = slot->proof.receipts;
            std::shared_ptr<Receipts> receipts;
            if (!proof.receipts && source.size > windowLimit && (Streaming || (count && count < source.size)))
                receipts = std::allocate_shared<Receipts>(
                    BudgetAllocator<Receipts>(ledger_, BudgetClass::io, &processMemory_), digest);
            // A tail probe during open must not advance the forward cursor.
            // Capture the terminal I/O chunk (rounded down for unaligned EOF)
            // during the same whole-body verification as the primary window.
            const bool captureTerminal = source.size > windowLimit && (Streaming || (count && count < source.size));
            const auto terminalStart = captureTerminal ? (source.size - ioChunk) / ioChunk * ioChunk : source.size;
            const bool newTerminal = captureTerminal && !(slot && slot->terminal);
            const bool warm = source.size > blobLimit && warmLength && warmLength < source.size &&
                warmOffset < terminalStart && !(slot && windowAt(*slot, warmOffset));
            if (!slot && (warm || newTerminal) && replay_[1]) {
                replay_[1]->window.reset();
                replay_[1]->terminal.reset();
            }
            std::optional<Window> pending, terminal;
            if (warm) {
                const auto start = warmOffset - warmOffset % windowLimit;
                if (slot) slot->window.reset();
                pending.emplace(start, start + std::min(windowLimit, terminalStart - start), windowFileBytes_);
            }
            if (newTerminal) terminal.emplace(terminalStart, source.size, windowFileBytes_);
            const auto decode = [&](unsigned char* scratch) {
                if (source.format == GitObjectFormat::sha1) {
                    GitSha1 oid;
                    exchangeStarted = true;
                    readBlob(*process_, source, digest, offset, out, count, scratch, oid,
                        [&](auto& hash) { return hash.matches(source.oid()); }, raw, visit, pending ? &*pending : nullptr,
                        terminal ? &*terminal : nullptr, receipts.get(), cancelled);
                } else {
                    Sha256 oid;
                    exchangeStarted = true;
                    readBlob(*process_, source, digest, offset, out, count, scratch, oid,
                        [&](auto& hash) { return digestMatches(hash.finishBytes(), source.oid()); }, raw, visit,
                        pending ? &*pending : nullptr, terminal ? &*terminal : nullptr, receipts.get(), cancelled);
                }
            };
            if (offset || count != source.size) {
                auto reservation = objectScratch(ledger_, ioChunk);
                reservation.commit();
                reservation.setPinned(true);
                const MemoryCharge charge(buffers, ioChunk);
                std::array<unsigned char, ioChunk> scratch;
                decode(scratch.data());
            } else decode(nullptr);
            if (bind(source) != proof.binding) fail(Code::corrupt, "Git blob source changed during read");
            checkCancelled(cancelled);
            ++responses_;
            if (receipts) proof.receipts = std::move(receipts);
            if (!slot && (proof.receipts || pending || terminal)) slot = &installReplay(digest, proof);
            if (slot) {
                slot->proof = proof;
                if (pending) slot->window = std::move(pending);
                if (terminal) slot->terminal = std::move(terminal);
            }
            return proof;
        } catch (const Error& error) {
            if (exchangeStarted || error.code != Code::resource) {
                clearReplay();
                process_.reset();
            }
            const auto code = cancelled && cancelled->load(std::memory_order_relaxed) ? Code::cancelled : error.code;
            fail(code, "workspace Git object " + digest + " (" + std::string(source.oid()) + " at " + launch_.directory + "): " + error.what());
        } catch (...) {
            clearReplay();
            process_.reset();
            throw;
        }
    }

public:
    template<class Validation>
    Proof read(const GitBlobSource& source, const std::string& digest, uint64_t offset, unsigned char* out, size_t count,
               MemoryCounter& buffers, Validation& raw, const std::atomic_bool* cancelled = nullptr,
               const Proof* previous = nullptr) {
        return transfer<false>(source, digest, offset, out, count, buffers, raw,
            [](uint64_t, const unsigned char*, size_t) {}, cancelled, previous, offset, count);
    }

    DeltaProtection protectDelta(const std::filesystem::path& storage, const DeltaBase& base,
                                 const std::atomic_bool* cancelled = nullptr, bool issuance = false) {
        const auto width = launch_.format == "sha1" ? 40u : 64u;
        if (!base.git || !launch_.executable.is_absolute() || !repo_.is_absolute() ||
            (launch_.format != "sha1" && launch_.format != "sha256") ||
            !deltaPin(base.pin) || !deltaHex(base.commit, width) || !deltaHex(base.oid, width))
            fail(Code::corrupt, "invalid workspace Git delta protection binding");
        const auto guard = lock(cancelled);
        try {
            if (auto previous = lastProtection_.lock()) {
                if (currentDeltaProtection(storage, base, previous, issuance)) {
                    checkCancelled(cancelled);
                    return previous;
                }
            }
            auto [authority, controlRevision] = control_.read(storage, scope(), base.pin, base.commit, issuance);
            const auto repository = bindRepository();
            const auto ref = refStamp(authority.ref);
            protectRef(authority.ref, base.commit, repository, ref, cancelled);
            ensureProcess(repository);
            auto path = verifyMembership(authority, base, cancelled);
            auto proof = std::allocate_shared<ProtectionProof>(BudgetAllocator<ProtectionProof>(ledger_, BudgetClass::io, &processMemory_),
                std::move(authority), repository, ref, base.commit, base.oid, std::move(path), controlRevision);
            if (!currentDeltaProtection(storage, base, proof, issuance))
                fail(Code::stale, "Git delta protection changed during source verification");
            checkCancelled(cancelled);
            lastProtection_ = proof;
            return proof;
        } catch (const Error& error) {
            clearReplay();
            process_.reset();
            const auto code = cancelled && cancelled->load(std::memory_order_relaxed) ? Code::cancelled : error.code;
            fail(code, "workspace Git delta protection " + base.pin + " (" + base.commit + " at " + launch_.directory + "): " + error.what());
        } catch (...) {
            clearReplay();
            process_.reset();
            throw;
        }
    }

    // No Git process is consulted here: this also runs under paused namespace replay.
    bool currentDeltaProtection(const std::filesystem::path& storage, const DeltaBase& base,
                                const DeltaProtection& proof, bool issuance = false) const {
        return proof && proof->commit == base.commit && proof->oid == base.oid &&
            std::string_view(proof->authority.ref).substr(proof->authority.ref.rfind('/') + 1) == base.pin &&
            control_.current(storage, scope(), base.pin, base.commit, issuance, proof->authority, proof->controlRevision) &&
            currentProtection(*proof);
    }

    // Eager verification may cover more paths than fit in memory. Spool only
    // the causal OIDs and owner row needed for a process-free admission check.
    void appendIndexProtection(Sha256& aggregate, const DeltaProtection& proof, DiskFile& spool, uint64_t& cursor) {
        const IndexProtection header{proof->path.size(), proof->authority.owner};
        const auto width = proof->commit.size();
        if (cursor > maxFileSize - sizeof header) fail(Code::corrupt, "invalid Git protection proof spool offset");
        const auto perWindow = indexEntries(header.count, cursor + sizeof header, width);
        if (!spool) spool = gitTemporaryFile();
        spool.writeAt(cursor, &header, sizeof header);
        cursor += sizeof header;
        appendProtectionBinding(aggregate, proof->authority, proof->commit, proof->oid, proof->repository, proof->ref, header.count);

        auto reservation = objectScratch(ledger_, sizeof(IndexChainBuffer));
        reservation.commit();
        const MemoryCharge charge(processMemory_, sizeof(IndexChainBuffer));
        IndexChainBuffer bytes;
        for (size_t first = 0; first < proof->path.size();) {
            const auto take = std::min(perWindow, proof->path.size() - first);
            for (size_t i = 0; i < take; ++i) {
                const auto& entry = proof->path[first + i];
                std::memcpy(bytes.data() + i * width, entry.oid.data(), width);
                aggregate.add(entry.oid.data(), width);
                aggregate.add(entry.stamp.data(), entry.stamp.size());
            }
            spool.writeAt(cursor, bytes.data(), take * width);
            cursor += take * width;
            first += take;
        }
    }

    void appendIndexProtection(Sha256& aggregate, const std::filesystem::path& storage, const DeltaBase& base,
                               const DiskFile& spool, uint64_t& cursor) {
        const auto width = launch_.format == "sha1" ? 40u : 64u;
        if (!spool || cursor > maxFileSize - sizeof(IndexProtection) || !base.git || !deltaPin(base.pin) ||
            !deltaHex(base.commit, width) || !deltaHex(base.oid, width))
            fail(Code::corrupt, "invalid Git protection proof spool binding");
        IndexProtection header;
        spool.readAt(cursor, &header, sizeof header);
        cursor += sizeof header;
        if (header.owner <= 0) fail(Code::corrupt, "invalid Git protection owner row");
        const auto perWindow = indexEntries(header.count, cursor, width);
        auto [authority, revision] = control_.read(storage, scope(), base.pin, base.commit, false, header.owner);
        appendProtectionBinding(aggregate, authority, base.commit, base.oid,
            bindRepository(), refStamp(authority.ref), header.count);

        auto reservation = objectScratch(ledger_, sizeof(IndexChainBuffer));
        reservation.commit();
        const MemoryCharge charge(processMemory_, sizeof(IndexChainBuffer));
        IndexChainBuffer bytes;
        for (uint64_t at = 0; at < header.count;) {
            const auto take = static_cast<size_t>(std::min<uint64_t>(perWindow, header.count - at));
            spool.readAt(cursor, bytes.data(), take * width);
            for (size_t i = 0; i < take; ++i) {
                const std::string_view oid(bytes.data() + i * width, width);
                if (!deltaHex(oid, width) || (at + i == header.count - 1 && oid != base.commit))
                    fail(Code::corrupt, "invalid Git protection proof spool object ID");
                const auto stamp = bindLoose(oid);
                aggregate.add(oid.data(), oid.size());
                aggregate.add(stamp.data(), stamp.size());
            }
            cursor += take * width;
            at += take;
        }
        if (!control_.current(storage, scope(), base.pin, base.commit, false, authority, revision))
            fail(Code::stale, "Git delta protection changed while checking the index");
    }

    // A consumer may only stage bytes during the callback. The returned proof
    // means the entire blob, including bytes the consumer replaced, was checked.
    template<class Validation, class Visit>
    Proof stream(const GitBlobSource& source, const std::string& digest, MemoryCounter& buffers, Validation& raw,
                 Visit visit, const std::atomic_bool* cancelled = nullptr, uint64_t warmOffset = 0, size_t warmLength = 0) {
        return transfer<true>(source, digest, 0, nullptr, 0, buffers, raw, visit, cancelled, nullptr, warmOffset, warmLength);
    }
};

} // namespace workspace::detail
