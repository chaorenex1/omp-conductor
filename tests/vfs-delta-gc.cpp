// T-A15 only. Ordinary mounted writes use the production provider; this
// executable runs the same native checkpoint writer at three exact crash cuts.
#ifndef OMP_WORKSPACE_CLONE_TEST
#error Build this probe and core.cpp with OMP_WORKSPACE_CLONE_TEST.
#endif
#include "../native/workspace/core-storage.hpp"

#include <array>
#include <cstdio>
#include <cstdlib>
#include <iostream>
#include <string_view>

namespace fs = std::filesystem;
using namespace workspace;

static constexpr auto group = "vfs-delta-fault";
static constexpr auto path = "loose.bin";
static constexpr auto marker = "confirmed.txt";
static constexpr std::string_view text = "confirmed before uncommitted native bytes\n";
static constexpr uint64_t offset = 3 * 1024 * 1024;
static constexpr size_t patchBytes = 4096;

[[noreturn]] static void crash(const char* phase, int code) {
    std::fprintf(stderr, "D1 CRASH %s\n", phase);
    std::fflush(stderr);
    std::_Exit(code);
}

static void check(bool value, const char* reason) {
    if (!value) throw std::runtime_error(reason);
}

static void put(View& view, Handle& handle, uint64_t at, std::string_view data) {
    check(view.write(handle, at, data.data(), data.size()) == data.size(), "short native checkpoint fixture write");
}

int main(int argc, char** argv) try {
    check(argc == 7, "expected phase, object directory, private journal, digest, size and prior checkpoint");
    const std::string_view phase(argv[1]), prior(argv[6]);
    const auto size = std::stoull(argv[5]);
    check(size >= offset + patchBytes, "loose checkpoint input is too short");
    Engine engine(fs::u8path(argv[2]), fs::u8path(argv[3]), detail::hashOf("T-A15 fault baseline"),
        {{path, argv[4], size, fileMode}});
    if (phase == "seed") {
        auto view = engine.openView(group, 1);
        {
            auto output = view->create(marker, fileMode);
            put(*view, output, 0, text);
        }
        const auto point = view->checkpoint();
        check(!point.id.empty() && !view->checkpointStatus().dirty, "seed checkpoint was not confirmed");
        std::cout << "CONFIRMED " << point.id << ' ' << point.seq << '\n';
        return 0;
    }
    if (phase == "recover") {
        bool refused = false;
        try { engine.openView(group, 3, prior); }
        catch (const Error& error) {
            if (error.code != Code::unconfirmed) throw;
            refused = true;
        }
        check(refused, "dirty fault tail was accepted without explicit discard");
        auto view = engine.openView(group, 3, prior, true);
        auto confirmed = view->open(marker);
        std::array<char, text.size()> content{};
        check(view->read(confirmed, 0, content.data(), content.size()) == content.size() &&
            std::string_view(content.data(), content.size()) == text, "confirmed marker lost after recovery");
        auto restored = view->open(path);
        std::array<unsigned char, 256 * 1024> buffer{};
        detail::Sha256 sha;
        for (uint64_t at = 0; at != size;) {
            const auto bytes = static_cast<size_t>(std::min<uint64_t>(size - at, buffer.size()));
            check(view->read(restored, at, buffer.data(), bytes) == bytes, "short recovered native checkpoint read");
            sha.add(buffer.data(), bytes);
            at += bytes;
        }
        const auto id = sha.finish();
        check(id == argv[4], "recovery adopted an unconfirmed edit or changed the prior durable bytes");
        const auto state = view->checkpointStatus();
        check(!state.dirty && state.checkpointId == prior, "explicit recovery did not restore the prior checkpoint");
        std::cout << "RECOVERED " << state.checkpointId << ' ' << id << '\n';
        return 0;
    }
    auto view = engine.openView(group, 2, prior);
    const auto value = phase == "after-fragment" ? 0x91 : phase == "before-registration" ? 0x92 : 0x93;
    {
        auto target = view->open(path, true);
        std::array<char, patchBytes> body;
        body.fill(static_cast<char>(value));
        put(*view, target, offset, {body.data(), body.size()});
    }
    check(view->checkpointStatus().dirty, "checkpoint crash probe did not acquire real dirty work");
    if (phase == "after-fragment") detail::deltaFragmentInsertedForTest = [] { crash("after-fragment", 41); };
    else if (phase == "before-registration") detail::deltaCheckpointFaultForTest = [](bool committed) {
        if (!committed) crash("before-registration", 42);
    };
    else if (phase == "after-registration") detail::deltaCheckpointFaultForTest = [](bool committed) {
        if (committed) crash("after-registration", 43);
    };
    else throw std::runtime_error("unrecognized D1 crash cut");
    view->checkpoint();
    throw std::runtime_error("native checkpoint did not reach the requested D1 crash cut");
} catch (const std::exception& error) {
    std::cerr << "D1 CRASH PROBE: " << error.what() << '\n';
    return 2;
}
