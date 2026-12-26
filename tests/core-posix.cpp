#include "../native/workspace/core-storage.hpp"

#include <chrono>
#include <fstream>
#include <future>
#include <iostream>
#include <sys/wait.h>

using namespace workspace;
namespace fs = std::filesystem;

static void check(bool value, const char* reason) {
    if (!value) throw std::runtime_error(reason);
}

template<class F>
static void rejects(Code code, F call) {
    try { call(); }
    catch (const Error& e) {
        if (e.code != code) throw;
        return;
    }
    throw std::runtime_error("expected workspace operation to fail");
}

static void writeDisk(const fs::path& path, std::string_view bytes) {
    std::ofstream file(path, std::ios::binary | std::ios::trunc);
    file.write(bytes.data(), bytes.size());
    file.close();
    check(file.good(), "could not write fixture bytes");
}

struct Fixture {
    const fs::path root = temporaryRoot();
    const fs::path objects = root / "objects", journal = root / "checkpoints";
    const std::string baseline = detail::hashOf("POSIX core test baseline");
    std::vector<Entry> entries;

    Fixture() { fs::create_directory(objects); }
    ~Fixture() { std::error_code error; fs::remove_all(root, error); }
    static fs::path temporaryRoot() {
        auto name = (fs::temp_directory_path() / "conductor-core-XXXXXX").string();
        if (!mkdtemp(name.data())) throw std::runtime_error("could not create a fixture directory");
        return name;
    }
    void add(std::string path, std::string_view bytes, uint32_t mode = fileMode) {
        const auto object = detail::hashOf(bytes);
        writeDisk(objects / object, bytes);
        entries.push_back({std::move(path), object, bytes.size(), mode});
    }
    Engine engine() const { return Engine(objects, journal, baseline, entries, root); }
    fs::path tail(std::string_view group) const {
        return journal / (detail::hashOf(baseline + '\0' + std::string(group)) + ".tail");
    }
};

static std::string read(View& view, Handle& handle, uint64_t offset = 0, size_t length = 128) {
    std::string bytes(length, '\0');
    bytes.resize(view.read(handle, offset, bytes.data(), bytes.size()));
    return bytes;
}

static void names() {
    Fixture f;
    f.add("Alpha", "first");
    f.add(u8"\u00e9", "accent");
    writeDisk(f.root / "CaseProbe", "case");
    writeDisk(f.root / u8"probe-\u00e9", "normalization");
#ifdef __APPLE__
    const bool caseSensitive = !fs::exists(f.root / "caseprobe");
    check(fs::exists(f.root / u8"probe-e\u0301"), "APFS test volume is not normalization insensitive");
    constexpr bool normalizes = true;
#else
    constexpr bool caseSensitive = true, normalizes = false;
#endif
    auto engine = f.engine();
    const auto view = engine.openView("names", 1);
    if (caseSensitive) {
        auto lower = view->create("alpha", fileMode);
        check(view->stat(lower).fileId != view->stat("Alpha").fileId, "distinct case spellings alias");
    } else {
        check(view->stat("alpha").name == "Alpha", "case lookup lost the original spelling");
        rejects(Code::exists, [&] { view->create("alpha", fileMode); });
    }
    const auto composed = u8"\u00e9", decomposed = u8"e\u0301";
    auto accent = view->open(composed);
    if (normalizes) {
        check(view->stat(decomposed).fileId == view->stat(accent).fileId, "canonical Unicode names did not alias");
        rejects(Code::exists, [&] { view->create(decomposed, fileMode); });
        f.add(decomposed, "duplicate");
        rejects(Code::invalidPath, [&] { f.engine(); });
    }
    view->rename(accent, composed, decomposed, false);
    const auto saved = view->checkpoint();
    check(view->canonicalPath(accent) == decomposed && saved.changes.size() >= 2,
          "rename lost the original spelling or its exact-name delta");
    const auto snapshot = engine.openSnapshot("spelling", saved.changes);
    check(snapshot->stat(decomposed).name == decomposed, "snapshot did not retain the requested spelling");
    if (!normalizes) {
        auto secondAccent = view->create(composed, executableMode);
        check(view->stat(secondAccent).fileId != view->stat(accent).fileId, "distinct normalized spellings alias on Linux");
    }
#ifndef __APPLE__
    auto linuxName = view->create("COM1:\\trailing. ", fileMode);
    check(view->canonicalPath(linuxName) == "COM1:\\trailing. ", "Linux rejected or altered a byte-valid filename");
#endif
    rejects(Code::invalidPath, [&] { view->create("../escape", fileMode); });
    rejects(Code::invalidPath, [&] { view->create(std::string_view("bad\0name", 8), fileMode); });
    rejects(Code::invalidPath, [&] { view->create("\xf0\x80\x80\x80", fileMode); });
    rejects(Code::invalidPath, [&] { view->create(std::string(256, 'x'), fileMode); });
    rejects(Code::accessDenied, [&] { view->create("nested/.git", fileMode); });
    rejects(Code::accessDenied, [&] { view->create(".omp/conductor/inside", fileMode); });
}

static void modes() {
    Fixture f;
    f.add("script", "hello");
    f.add("binary", std::string_view("\0A", 2));
    f.add("new-target", "replacement");
    Checkpoint saved;
    uint64_t identity;
    {
        auto engine = f.engine();
        const auto branch = engine.openView("modes", 1);
        const auto other = engine.openView("other", 1);
        auto previous = branch->open("script"), chmodHandle = branch->open("script");
        const auto baseline = branch->stat(previous);
        identity = baseline.fileId;
        branch->chmod(chmodHandle, executableMode);
        check(branch->stat(previous).mode == executableMode && branch->stat(previous).fileId == identity &&
              branch->stat(previous).revision > baseline.revision, "chmod did not update an existing live file identity");
        check(other->stat("script").mode == fileMode, "chmod leaked across views");
        check(read(*branch, previous) == "hello", "chmod changed baseline bytes");
        const auto sequence = branch->sequence();
        branch->chmod(chmodHandle, executableMode);
        check(branch->sequence() == sequence, "unchanged mode published another revision");

        auto oldWriter = branch->open("binary", true), modeWriter = branch->open("binary");
        branch->chmod(modeWriter, executableMode);
        check(branch->write(oldWriter, 2, "!", 1) == 1, "metadata change blocked an older binary writer");
        oldWriter.releaseWriter();
        saved = branch->checkpoint();
        check(saved.changes.size() == 2, "mode-only file was missing from the checkpoint");
        const auto& change = saved.changes.back();
        check(change.path == "script" && change.mode == executableMode && change.fileId == identity &&
              change.baseFileId == identity && change.object == detail::hashOf("hello"), "mode-only delta lost bytes or identity");

        const auto preview = engine.openSnapshot("preview", saved.changes);
        auto frozen = preview->open("script");
        rejects(Code::readOnly, [&] { preview->chmod(frozen, fileMode); });
        auto target = other->open("new-target");
        auto unlinked = other->open("script");
        other->rename(target, "new-target", "script", true);
        rejects(Code::stale, [&] { other->chmod(unlinked, executableMode); });
        check(other->stat("script").mode == fileMode && read(*other, unlinked) == "hello",
              "old handle was redirected to the replacement");
    }
    auto restarted = f.engine();
    const auto restored = restarted.openView("modes", 2, saved.id);
    auto script = restored->open("script"), binary = restored->open("binary");
    check(restored->stat(script).mode == executableMode && restored->stat(script).fileId == identity &&
          read(*restored, script) == "hello", "restore lost mode-only edit, identity, or content");
    check(restored->stat(binary).mode == executableMode && read(*restored, binary) == std::string_view("\0A!", 3),
          "restore lost a content edit beside a mode edit");
    restored->chmod(script, fileMode);
    const auto reverted = restored->checkpoint();
    check(reverted.changes.size() == 1 && reverted.changes.front().path == "binary",
          "reverting a mode did not remove the net mode-only change");
}

static void concurrentObjects() {
    Fixture f;
    std::string data(3 * detail::ioChunk, '\0');
    for (size_t i = 0; i < data.size(); ++i) data[i] = static_cast<char>((i * 13 + i / 47) % 251);
    f.add("input", data);
    auto engine = f.engine();
    std::vector<std::future<Checkpoint>> tasks;
    for (size_t i = 0; i < 4; ++i) {
        const auto view = engine.openView("io-" + std::to_string(i), 1);
        tasks.push_back(std::async(std::launch::async, [view, i, &data] {
            auto input = view->open("input");
            for (size_t j = 0; j < 24; ++j) {
                const auto offset = (i * 6517 + j * 7651) % (2 * detail::ioChunk);
                const auto length = j % 2 ? detail::ioChunk + 1 : 19;
                check(read(*view, input, offset, length) == std::string_view(data).substr(offset, length),
                      "parallel positional IO read another range");
            }
            auto output = view->create("output", fileMode);
            check(view->write(output, 0, "same output", 11) == 11, "short object write");
            output.releaseWriter();
            return view->checkpoint();
        }));
    }
    for (auto& task : tasks) {
        const auto saved = task.get();
        const auto frozen = engine.openSnapshot(saved.id, saved.changes);
        auto output = frozen->open("output");
        check(read(*frozen, output) == "same output", "racing immutable publishers did not preserve the content");
    }
}

static void corruptStorage() {
    Fixture f;
    f.add("bytes", "good");
    f.add("target", "valid destination");
    const auto object = f.objects / f.entries[0].object;
    const auto target = f.objects / f.entries[1].object;
    writeDisk(f.root / "matched-bytes", "linked");
    fs::create_symlink(f.root / "matched-bytes", f.objects / detail::hashOf("linked"));
    check(mkfifo((f.objects / detail::hashOf("fifo")).c_str(), 0600) == 0, "could not create fixture FIFO");
    f.entries.push_back({"symlink", detail::hashOf("linked"), 6, fileMode});
    f.entries.push_back({"fifo", detail::hashOf("fifo"), 4, fileMode});
    Checkpoint checkpoint;
    {
        auto engine = f.engine();
        const auto branch = engine.openView("integrity", 1);
        auto input = branch->open("bytes"), linked = branch->open("symlink"), fifo = branch->open("fifo");
        check(read(*branch, input) == "good", "could not cache a valid object");
        const auto stamp = fs::last_write_time(object);
        writeDisk(object, "evil");
        fs::last_write_time(object, stamp - std::chrono::seconds(2));
        rejects(Code::corrupt, [&] { read(*branch, input); });
        rejects(Code::corrupt, [&] { read(*branch, linked); });
        rejects(Code::corrupt, [&] { read(*branch, fifo); });
        auto targetHandle = branch->open("target");
        check(read(*branch, targetHandle) == "valid destination", "could not pin an object before replacement");
        writeDisk(f.root / "replacement-object", "valid destination");
        fs::rename(f.root / "replacement-object", target);
        rejects(Code::corrupt, [&] { read(*branch, targetHandle); });

        const auto bad = engine.openView("bad-publish", 1);
        auto conflicting = bad->create("conflict", fileMode);
        check(bad->write(conflicting, 0, "good", 4) == 4, "short competing object write");
        conflicting.releaseWriter();
        rejects(Code::corrupt, [&] { bad->checkpoint(); });
        check(detail::readManifest(object) == "evil", "publish overwrote existing immutable data");

        auto output = branch->create("isolated", fileMode);
        check(branch->write(output, 0, "distinct", 8) == 8, "short checkpoint write");
        output.releaseWriter();
        checkpoint = branch->checkpoint();
    }
    const auto manifest = f.journal / (checkpoint.id + ".checkpoint");
    fs::rename(manifest, f.root / "good-manifest");
    fs::create_symlink(f.root / "good-manifest", manifest);
    auto engine = f.engine();
    rejects(Code::corrupt, [&] { engine.openView("integrity", 2, checkpoint.id); });
    fs::remove(manifest);
    writeDisk(manifest, "tampered manifest");
    rejects(Code::corrupt, [&] { engine.openView("integrity", 2, checkpoint.id); });
    writeDisk(f.tail("integrity"), "tampered tail");
    rejects(Code::corrupt, [&] { engine.openView("integrity", 2, checkpoint.id); });
    auto lease = f.tail("symlink-lease");
    lease.replace_extension(".lease");
    fs::create_symlink(target, lease);
    rejects(Code::corrupt, [&] { engine.openView("symlink-lease", 1); });
    check(detail::readManifest(target) == "valid destination", "opening a symlink lease touched its target");
}

static void abruptWriter() {
    Fixture f;
    f.add("file", "base");
    std::string confirmed;
    {
        auto engine = f.engine();
        const auto branch = engine.openView("crash", 1);
        confirmed = branch->checkpoint().id;
        auto competing = f.engine();
        rejects(Code::staleGeneration, [&] { competing.openView("crash", 2, confirmed); });
    }
    const auto child = fork();
    check(child != -1, "could not fork a writer");
    if (!child) {
        try {
            auto engine = f.engine();
            const auto branch = engine.openView("crash", 2, confirmed);
            auto output = branch->open("file", true);
            if (branch->write(output, 0, "new!", 4) != 4) _exit(1);
            _exit(42);
        } catch (...) { _exit(1); }
    }
    int status = 0;
    check(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 42,
          "writer did not reach the pending-tail boundary");
    auto engine = f.engine();
    rejects(Code::unconfirmed, [&] { engine.openView("crash", 3, confirmed); });
    const auto recovered = engine.openView("crash", 3, confirmed, true);
    auto input = recovered->open("file");
    check(read(*recovered, input) == "base", "restart did not recover the confirmed bytes");
}

int main() {
    try {
        check(detail::hashOf("abc") == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "SHA-256 digest mismatch");
        names();
        modes();
        concurrentObjects();
        corruptStorage();
        abruptWriter();
        std::cout << "POSIX core: names, mode persistence, concurrent IO, integrity, and abrupt recovery passed\n";
    } catch (const std::exception& e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
