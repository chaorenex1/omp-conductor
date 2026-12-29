// Build in a disposable directory with g++ -std=c++17 -O2 -Wall -Wextra -Wpedantic.
// Run as an ordinary user: inotify-discovery-benchmark [--count 20000]. TMPDIR selects the fixture filesystem.
#include <fcntl.h>
#include <sys/inotify.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <unistd.h>
#include <array>
#include <cerrno>
#include <charconv>
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <iostream>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

namespace {
namespace fs = std::filesystem;
using Clock = std::chrono::steady_clock;
using Paths = std::set<std::string>;
constexpr unsigned shardSize = 128;
constexpr timespec seededTime{1690000000, 0};
constexpr char editPath[] = "edit.txt", renameFrom[] = "nested/shard-0/rename.txt", renameTo[] = "nested/renamed.txt";
constexpr char replacePath[] = "replace.txt", stagingPath[] = "stage.txt", deletePath[] = "delete.txt";
constexpr char newPath[] = "nested/shard-0/new.txt";

struct Error { const char* api; int code; };
void check(bool ok, const char* api) { if (!ok) throw Error{api, errno}; }
void require(bool ok, const char* condition) { if (!ok) throw Error{condition, EINVAL}; }
double elapsed(Clock::time_point begin) { return std::chrono::duration<double, std::milli>(Clock::now() - begin).count(); }

struct Fd {
  int value;
  explicit Fd(int fd) : value(fd) {}
  ~Fd() { if (value >= 0) ::close(value); }
  Fd(const Fd&) = delete;
  Fd& operator=(const Fd&) = delete;
  void close() {
    const int fd = value;
    value = -1;  // On Linux, do not retry close even on EINTR.
    check(::close(fd) == 0, "close");
  }
};

struct TempDir {
  fs::path path;
  TempDir() {
    auto name = (fs::temp_directory_path() / "omp-inotify-XXXXXX").native();
    check(::mkdtemp(name.data()) != nullptr, "mkdtemp");
    path = std::move(name);
  }
  void clean() { fs::remove_all(path); path.clear(); }
  ~TempDir() { if (!path.empty()) { std::error_code ignored; fs::remove_all(path, ignored); } }
};

void put(const fs::path& path, std::string_view bytes, int flags) {
  const int fd = ::open(path.c_str(), O_WRONLY | O_CLOEXEC | O_NOFOLLOW | flags, 0600);
  check(fd >= 0, "open_write");
  Fd file(fd);
  const auto written = ::write(fd, bytes.data(), bytes.size());
  check(written >= 0, "write");
  require(static_cast<size_t>(written) == bytes.size(), "short_fixture_write");
  file.close();
}
void stamp(const fs::path& path, timespec time) {
  const timespec times[] = {{0, UTIME_OMIT}, time};
  check(::utimensat(AT_FDCWD, path.c_str(), times, AT_SYMLINK_NOFOLLOW) == 0, "utimensat");
}

struct Entry { ino_t inode; timespec mtime; std::string bytes; };
using Image = std::map<std::string, Entry>;
using Patch = std::map<std::string, std::optional<Entry>>;
struct Reads { size_t files = 0, bytes = 0; };
bool equalTime(timespec a, timespec b) { return a.tv_sec == b.tv_sec && a.tv_nsec == b.tv_nsec; }
bool equal(const Entry& a, const Entry& b) {
  return a.inode == b.inode && equalTime(a.mtime, b.mtime) && a.bytes == b.bytes;
}
std::optional<Entry> readEntry(const fs::path& path, Reads& reads) {
  const int fd = ::open(path.c_str(), O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
  if (fd < 0 && errno == ENOENT) return {};
  check(fd >= 0, "open_read");
  Fd file(fd);
  struct stat meta{};
  check(::fstat(fd, &meta) == 0, "fstat");
  require(S_ISREG(meta.st_mode) && meta.st_size >= 0 && meta.st_size <= 4096, "unexpected_fixture_file");
  std::string content(static_cast<size_t>(meta.st_size), '\0');
  const auto received = ::read(fd, content.data(), content.size());
  check(received >= 0, "read_file");
  require(static_cast<size_t>(received) == content.size(), "short_fixture_read");
  ++reads.files;
  reads.bytes += content.size();
  return Entry{meta.st_ino, meta.st_mtim, std::move(content)};
}
Image scan(const fs::path& root, Reads& reads) {
  Image image;
  for (const auto& item : fs::recursive_directory_iterator(root)) {
    if (item.symlink_status().type() == fs::file_type::directory) continue;
    auto entry = readEntry(item.path(), reads);
    require(entry.has_value(), "missing_during_full_scan");
    image.emplace(item.path().lexically_relative(root).native(), std::move(*entry));
  }
  return image;
}
Paths delta(const Image& before, const Image& after) {
  Paths paths;
  for (const auto& [path, old] : before) {
    const auto next = after.find(path);
    if (next == after.end() || !equal(old, next->second)) paths.insert(path);
  }
  for (const auto& item : after) if (!before.count(item.first)) paths.insert(item.first);
  return paths;
}

struct Watch {
  static constexpr std::uint32_t mask = IN_MODIFY | IN_ATTRIB | IN_CREATE | IN_DELETE | IN_MOVED_FROM | IN_MOVED_TO
    | IN_MOVE_SELF | IN_DELETE_SELF | IN_ONLYDIR | IN_DONT_FOLLOW;
  static constexpr size_t bufferSize = 64 * 1024;
  Fd fd{::inotify_init1(IN_NONBLOCK | IN_CLOEXEC)};
  std::map<int, std::string> prefixes;
  Watch(const fs::path& root, const std::vector<std::string>& directories) {
    check(fd.value >= 0, "inotify_init1");
    for (const auto& dir : directories) {
      const auto path = dir.empty() ? root : root / dir;
      const int wd = ::inotify_add_watch(fd.value, path.c_str(), mask);
      check(wd >= 0, "inotify_add_watch");
      require(prefixes.emplace(wd, dir.empty() ? dir : dir + '/').second, "duplicate_watch_descriptor");
    }
  }
  Paths drain(size_t& records) const {
    std::array<char, bufferSize> buffer;
    Paths paths;
    // Local fixture syscalls enqueue synchronously. The sole writer is already finished; no polling timeout.
    for (;;) {
      const auto count = ::read(fd.value, buffer.data(), buffer.size());
      if (count < 0 && errno == EINTR) continue;
      if (count < 0 && errno == EAGAIN) return paths;
      check(count >= 0, "read_inotify");
      require(count > 0, "inotify_eof");
      const auto size = static_cast<size_t>(count);
      for (size_t offset = 0; offset < size;) {
        inotify_event event{};
        require(size - offset >= sizeof(event), "truncated_inotify_event");
        std::memcpy(&event, buffer.data() + offset, sizeof(event));
        offset += sizeof(event);
        if (event.mask & IN_Q_OVERFLOW) throw Error{"inotify_queue_overflow", EOVERFLOW};
        require(!(event.mask & (IN_IGNORED | IN_UNMOUNT | IN_MOVE_SELF | IN_DELETE_SELF | IN_ISDIR)),
                "inotify_watch_or_topology_changed");
        const auto dir = prefixes.find(event.wd);
        require(dir != prefixes.end() && event.len && event.len <= size - offset, "invalid_inotify_event");
        const char* name = buffer.data() + offset;
        const auto end = static_cast<const char*>(std::memchr(name, '\0', event.len));
        require(end && end != name, "invalid_inotify_name");
        paths.insert(dir->second + std::string(name, end));
        offset += event.len;
        ++records;
      }
    }
  }
};

struct Phase { const char* name; Paths paths; };
const Phase phases[] = {
  {"no-change", {}}, {"same-size-restored-time", {editPath}}, {"rename", {renameFrom, renameTo}},
  {"replacement-delete", {stagingPath, replacePath, deletePath}}, {"new-file", {newPath}},
};
void rewrite(const fs::path& root, timespec time, std::string_view bytes) {
  put(root / editPath, bytes, 0);
  stamp(root / editPath, time);
}
void mutate(size_t phase, const fs::path& root, const Image& before) {
  switch (phase) {
    case 1: rewrite(root, before.at(editPath).mtime, "after!"); break;
    case 2: fs::rename(root / renameFrom, root / renameTo); break;
    case 3:
      fs::rename(root / stagingPath, root / replacePath);
      check(::unlink((root / deletePath).c_str()) == 0, "unlink");
      break;
    case 4: put(root / newPath, "new file", O_CREAT | O_EXCL); break;
  }
}
void verifyRewrite(const Entry& old, const Entry& updated, std::string_view expected) {
  require(old.inode == updated.inode && old.bytes.size() == updated.bytes.size() && old.bytes != updated.bytes
          && updated.bytes == expected && equalTime(old.mtime, updated.mtime), "rewrite_must_preserve_inode_size_and_mtime");
}
void reportFull(const char* phase, const char* source, double ms, const Reads& reads, size_t changes) {
  std::cout << "{\"type\":\"sample\",\"phase\":\"" << phase << "\",\"source\":\"" << source
    << "\",\"status\":\"verified\",\"ms\":" << ms << ",\"filesRead\":" << reads.files
    << ",\"bytesRead\":" << reads.bytes << ",\"changedPaths\":" << changes << "}\n";
}

void run(const fs::path& root, unsigned count) {
  std::vector<std::string> directories{"", "nested", "nested/shard-0"};
  fs::create_directories(root / directories.back());
  const auto create = [&](const auto& path, std::string_view bytes) { put(root / path, bytes, O_CREAT | O_EXCL); };
  create(editPath, "before"); create(renameFrom, "rename"); create(replacePath, "same");
  create(stagingPath, "same"); create(deletePath, "delete");
  for (unsigned i = 0; i < count - 5; ++i) {
    if (i && i % shardSize == 0) {
      directories.push_back("nested/shard-" + std::to_string(i / shardSize));
      fs::create_directory(root / directories.back());
    }
    create(directories.back() + "/fixed-" + std::to_string(i) + ".txt", "fixed payload " + std::to_string(i));
  }
  for (const auto path : {editPath, replacePath, stagingPath}) stamp(root / path, seededTime);
  struct statfs volume{};
  check(::statfs(root.c_str(), &volume) == 0, "statfs");

  auto begin = Clock::now();
  Watch watch(root, directories);
  const double initialArmMs = elapsed(begin);
  std::cout << "{\"type\":\"environment\",\"os\":\"linux\",\"filesystemMagic\":" << volume.f_type
    << ",\"seededFiles\":" << count << ",\"seededDirectories\":" << directories.size()
    << ",\"fillerFilesPerShard\":" << shardSize << ",\"watches\":" << watch.prefixes.size()
    << ",\"armMs\":" << initialArmMs << ",\"readBufferBytes\":" << Watch::bufferSize
    << ",\"samplesPerPhase\":1,\"scope\":\"fixed-directories-single-writer\",\"offlineHistory\":false}\n";
  Reads baseline;
  begin = Clock::now();
  auto before = scan(root, baseline);
  const double baselineMs = elapsed(begin);
  require(before.size() == count, "incorrect_seeded_file_count");
  std::cout << "{\"type\":\"baseline\",\"ms\":" << baselineMs << ",\"filesRead\":" << baseline.files
    << ",\"bytesRead\":" << baseline.bytes << "}\n";

  for (size_t i = 0; i < sizeof(phases) / sizeof(phases[0]); ++i) {
    const auto& phase = phases[i];
    mutate(i, root, before);
    size_t records = 0;
    begin = Clock::now();
    const auto candidates = watch.drain(records);
    const double discoveryMs = elapsed(begin);
    Reads local;
    Patch patch;
    begin = Clock::now();
    for (const auto& path : candidates) patch.emplace(path, readEntry(root / path, local));
    const double resolutionMs = elapsed(begin);

    // Only now measure the independent full comparison; it supplies no candidate paths or bytes.
    Reads full;
    begin = Clock::now();
    const auto after = scan(root, full);
    const auto changed = delta(before, after);
    const double fullMs = elapsed(begin);
    require(changed == phase.paths, "incorrect_full_comparison");
    require(candidates == changed, "inotify_candidates_differ_from_full_comparison");
    for (const auto& [path, entry] : patch) {
      const auto expected = after.find(path);
      require(entry ? expected != after.end() && equal(*entry, expected->second) : expected == after.end(),
              "inotify_patch_differs_from_full_comparison");
    }
    if (i == 1) verifyRewrite(before.at(editPath), after.at(editPath), "after!");
    if (i == 2) require(equal(before.at(renameFrom), after.at(renameTo)), "rename_must_preserve_entry");
    if (i == 3) {
      const auto& old = before.at(replacePath);
      const auto& next = after.at(replacePath);
      require(equal(before.at(stagingPath), next) && old.inode != next.inode && old.bytes == next.bytes
              && equalTime(old.mtime, next.mtime), "replacement_must_change_inode_not_bytes_or_mtime");
    }
    if (i == 4) require(after.at(newPath).bytes == "new file", "incorrect_new_file_bytes");
    std::cout << "{\"type\":\"sample\",\"phase\":\"" << phase.name
      << "\",\"source\":\"inotify\",\"status\":\"verified-patch\",\"ms\":" << discoveryMs + resolutionMs
      << ",\"discoveryMs\":" << discoveryMs << ",\"resolutionMs\":" << resolutionMs
      << ",\"records\":" << records << ",\"candidatePaths\":" << candidates.size() << ",\"changedPaths\":" << patch.size()
      << ",\"filesRead\":" << local.files << ",\"bytesRead\":" << local.bytes << "}\n";
    reportFull(phase.name, "full-comparison", fullMs, full, changed.size());
    for (auto& [path, entry] : patch) {
      if (entry) before.insert_or_assign(path, std::move(*entry));
      else before.erase(path);
    }
  }

  constexpr char offline[] = "offline-same-size-restored-time";
  watch.fd.close();
  rewrite(root, before.at(editPath).mtime, "silent");
  begin = Clock::now();
  Watch rearmed(root, directories);
  const double armMs = elapsed(begin);
  size_t records = 0;
  begin = Clock::now();
  const auto candidates = rearmed.drain(records);
  const double discoveryMs = elapsed(begin);
  require(candidates.empty() && !records, "unexpected_inotify_backlog_after_rearm");
  rearmed.fd.close();
  Reads full;
  begin = Clock::now();
  const auto after = scan(root, full);
  const auto changed = delta(before, after);
  const double fullMs = elapsed(begin);
  require(changed == Paths{editPath}, "offline_change_not_recovered_by_full_scan");
  verifyRewrite(before.at(editPath), after.at(editPath), "silent");
  std::cout << "{\"type\":\"sample\",\"phase\":\"" << offline
    << "\",\"source\":\"inotify-rearm\",\"status\":\"expected-miss\",\"armMs\":" << armMs << ",\"ms\":" << discoveryMs
    << ",\"records\":" << records << ",\"candidatePaths\":" << candidates.size()
    << ",\"filesRead\":0,\"bytesRead\":0,\"missingExpected\":" << changed.size() << "}\n";
  reportFull(offline, "full-scan-fallback", fullMs, full, changed.size());
}
}  // namespace

int main(int argc, char** argv) {
  try {
    unsigned count = 37;
    if (argc != 1) {
      if (argc != 3 || std::string_view(argv[1]) != "--count") throw Error{"usage: --count 5..20000", EINVAL};
      const auto* end = argv[2] + std::strlen(argv[2]);
      const auto parsed = std::from_chars(argv[2], end, count);
      if (parsed.ptr != end || parsed.ec != std::errc{} || count < 5 || count > 20000) {
        throw Error{"usage: --count 5..20000", EINVAL};
      }
    }
    TempDir fixture;
    run(fixture.path, count);
    fixture.clean();
    return 0;
  } catch (const Error& error) {
    std::cout << "{\"type\":\"failure\",\"api\":\"" << error.api << "\",\"error\":" << error.code << "}\n";
  } catch (const fs::filesystem_error& error) {
    std::cout << "{\"type\":\"failure\",\"api\":\"filesystem\",\"error\":" << error.code().value() << "}\n";
  } catch (...) {
    std::cout << "{\"type\":\"failure\",\"api\":\"unexpected_exception\"}\n";
  }
  return 1;
}
