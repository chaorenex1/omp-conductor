#pragma once

#include <array>
#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <cstdint>
#include <filesystem>
#include <string>
#include <string_view>
#include <thread>
#include <vector>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#else
#include <cerrno>
#include <unistd.h>
#ifdef __linux__
#include <sys/eventfd.h>
#endif
#endif

namespace discovery {
struct Request { std::string root, rootIdentity, volume, journal, cursor; };
struct Source { std::string rootIdentity, volume, journal; };
struct Candidate {
    std::string path, fileId, parentId;
    uint32_t flags = 0;
};

inline constexpr uint32_t subtree = 1, directory = 2, unclosed = 4, uncertainMembership = 8;
inline constexpr size_t maxCandidates = 4096;
int observe(const Request& request);

namespace wire {
constexpr size_t maxFrame = 1024 * 1024;
std::string instance;
#if defined(_WIN32) || defined(__linux__)
std::atomic<uint32_t> fenceId{0};
#ifdef _WIN32
HANDLE fenceWake;
#else
int fenceWake;
#endif
#endif

// Use the pipe directly: an idle lifetime reader must not hold a stdio lock
// across normal observer shutdown.
int read(char* data, int capacity) {
#ifdef _WIN32
    DWORD received = 0;
    if (ReadFile(GetStdHandle(STD_INPUT_HANDLE), data, static_cast<DWORD>(capacity), &received, nullptr))
        return static_cast<int>(received);
    const auto error = GetLastError();
    return (error == ERROR_BROKEN_PIPE || error == ERROR_HANDLE_EOF) ? 0 : -1;
#else
    ssize_t received;
    do { received = ::read(STDIN_FILENO, data, static_cast<size_t>(capacity)); } while (received < 0 && errno == EINTR);
    return static_cast<int>(received);
#endif
}

[[noreturn]] void stop(int status) {
#ifdef _WIN32
    TerminateProcess(GetCurrentProcess(), static_cast<UINT>(status));
#endif
    std::_Exit(status);
}

void commands() {
#if defined(_WIN32) || defined(__linux__)
    for (;;) {
        std::array<uint8_t, 5> bytes;
        auto* data = reinterpret_cast<char*>(bytes.data());
        auto count = read(data, static_cast<int>(bytes.size()));
        if (count <= 0) stop(count == 0 ? 0 : 2);
        if (bytes[0] != 'F') stop(2);
        while (count < static_cast<int>(bytes.size())) {
            const auto more = read(data + count, static_cast<int>(bytes.size()) - count);
            if (more <= 0) stop(more == 0 ? 0 : 2);
            count += more;
        }
        const auto id = uint32_t(bytes[1]) | (uint32_t(bytes[2]) << 8) |
            (uint32_t(bytes[3]) << 16) | (uint32_t(bytes[4]) << 24);
        uint32_t empty = 0;
        if (!id || !fenceId.compare_exchange_strong(empty, id)) stop(2);
#ifdef _WIN32
        if (!SetEvent(fenceWake)) stop(2);
#else
        const uint64_t signal = 1;
        ssize_t written;
        do { written = ::write(fenceWake, &signal, sizeof signal); } while (written < 0 && errno == EINTR);
        if (written != static_cast<ssize_t>(sizeof signal)) stop(2);
#endif
    }
#else
    char unexpected;
    stop(read(&unexpected, 1) == 0 ? 0 : 2);
#endif
}

// Hex fields keep raw path spelling and every delimiter (including newlines) unambiguous.
bool utf8(std::string_view value) {
    for (size_t i = 0; i < value.size();) {
        const auto a = static_cast<unsigned char>(value[i++]);
        if (!a) return false;
        if (a < 0x80) continue;
        if (a < 0xc2 || a > 0xf4) return false;
        const size_t size = a < 0xe0 ? 1 : a < 0xf0 ? 2 : 3;
        if (size > value.size() - i) return false;
        const auto b = static_cast<unsigned char>(value[i]);
        if ((a == 0xe0 && b < 0xa0) || (a == 0xed && b >= 0xa0) ||
            (a == 0xf0 && b < 0x90) || (a == 0xf4 && b >= 0x90)) return false;
        for (const auto next = i + size; i < next; ++i)
            if ((static_cast<unsigned char>(value[i]) & 0xc0) != 0x80) return false;
    }
    return true;
}

int digit(char ch) {
    if ('0' <= ch && ch <= '9') return ch - '0';
    if ('a' <= ch && ch <= 'f') return ch - 'a' + 10;
    return -1;
}

bool decode(std::string_view field, std::string& value) {
    if (field.size() % 2) return false;
    value.reserve(field.size() / 2);
    for (size_t i = 0; i < field.size(); i += 2) {
        const auto hi = digit(field[i]), lo = digit(field[i + 1]);
        if (hi < 0 || lo < 0) return false;
        value.push_back(static_cast<char>((hi << 4) | lo));
    }
    return utf8(value);
}

class Frame {
public:
    explicit Frame(const char* type) : bytes_(type) {}
    bool text(std::string_view field) {
        if (bytes_.size() >= maxFrame - 1 || field.size() > (maxFrame - bytes_.size() - 2) / 2 || !utf8(field)) return false;
        constexpr auto hex = "0123456789abcdef";
        bytes_.push_back('\t');
        for (const auto byte : field) {
            const auto ch = static_cast<unsigned char>(byte);
            bytes_.push_back(hex[ch >> 4]);
            bytes_.push_back(hex[ch & 15]);
        }
        return true;
    }
    bool number(uint32_t value) {
        const auto field = std::to_string(value);
        if (field.size() >= maxFrame - bytes_.size() - 1) return false;
        bytes_.push_back('\t');
        bytes_ += field;
        return true;
    }
    bool source(const Source& value) {
        return text(instance) && number(1) && text(value.rootIdentity) && text(value.volume) && text(value.journal);
    }
    bool candidates(const std::vector<Candidate>& entries) {
        if (entries.size() > maxCandidates || !number(static_cast<uint32_t>(entries.size()))) return false;
        for (const auto& entry : entries)
            if ((entry.flags & ~(subtree | directory | unclosed | uncertainMembership)) ||
                !text(entry.path) || !text(entry.fileId) || !text(entry.parentId) || !number(entry.flags)) return false;
        return true;
    }
    bool send() {
        bytes_.push_back('\n');
        return std::fwrite(bytes_.data(), 1, bytes_.size(), stdout) == bytes_.size() && std::fflush(stdout) == 0;
    }
private:
    std::string bytes_;
};
} // namespace wire

bool ready(const Source& source, std::string_view from, std::string_view cursor, std::string_view gap,
           const std::vector<Candidate>& candidates = {}) {
    wire::Frame frame("ready");
    return frame.source(source) && frame.text(from) && frame.text(cursor) && frame.text(gap) &&
        frame.candidates(candidates) && frame.send();
}

bool events(const Source& source, std::string_view from, std::string_view cursor, const std::vector<Candidate>& candidates) {
    wire::Frame frame("events");
    return frame.source(source) && frame.text(from) && frame.text(cursor) && frame.candidates(candidates) && frame.send();
}

bool loss(const Source& source, std::string_view reason) {
    wire::Frame frame("loss");
    return frame.source(source) && frame.text(reason) && frame.send();
}

#if defined(_WIN32) || defined(__linux__)
#ifdef _WIN32
HANDLE fenceSignal() { return wire::fenceWake; }
#else
int fenceSignal() { return wire::fenceWake; }
#endif

// Only the observer consumes the wake, then emits its covered events and reply
// in order. The command reader independently keeps listening for EOF.
uint32_t takeFence() {
#ifdef _WIN32
    if (!ResetEvent(wire::fenceWake)) return 0;
#else
    uint64_t signal;
    ssize_t count;
    do { count = ::read(wire::fenceWake, &signal, sizeof signal); } while (count < 0 && errno == EINTR);
    if (count != static_cast<ssize_t>(sizeof signal)) return 0;
#endif
    return wire::fenceId.load();
}

bool fenced(const Source& source, uint32_t id, std::string_view gap) {
    wire::Frame frame("fence");
    return id && frame.source(source) && frame.number(id) && frame.text(gap) &&
        wire::fenceId.compare_exchange_strong(id, 0) && frame.send();
}
#endif

int run() {
#ifdef _WIN32
    if (_setmode(_fileno(stdout), _O_BINARY) == -1) return 2;
#endif
    Request request;
    {
        std::string line;
        std::array<char, 4096> input;
        for (;;) {
            const auto count = wire::read(input.data(), static_cast<int>(input.size()));
            if (count <= 0) return count == 0 && line.empty() ? 0 : 2;
            const std::string_view chunk(input.data(), static_cast<size_t>(count));
            if (chunk.size() > wire::maxFrame - line.size()) return 2;
            const auto at = chunk.find('\n');
            if (at == chunk.npos) {
                if (chunk.size() == wire::maxFrame - line.size()) return 2;
                line.append(chunk);
                continue;
            }
            if (at + 1 != chunk.size()) return 2;
            line.append(chunk.substr(0, at));
            break;
        }
        std::array<std::string_view, 8> fields;
        std::string_view rest(line);
        for (size_t i = 0; i < fields.size(); ++i) {
            const auto separator = rest.find('\t');
            if ((separator == rest.npos) != (i + 1 == fields.size())) return 2;
            fields[i] = rest.substr(0, separator);
            if (separator != rest.npos) rest.remove_prefix(separator + 1);
        }
        if (fields[0] != "OMP-DISCOVERY" || fields[1] != "1" ||
            !wire::decode(fields[2], wire::instance) || wire::instance.empty() || wire::instance.size() > 64 ||
            !wire::decode(fields[3], request.root) || !std::filesystem::u8path(request.root).is_absolute() ||
            !wire::decode(fields[4], request.rootIdentity) || !wire::decode(fields[5], request.volume) ||
            !wire::decode(fields[6], request.journal) || !wire::decode(fields[7], request.cursor)) return 2;
        if ((!request.volume.empty() || !request.journal.empty() || !request.cursor.empty()) &&
            (request.rootIdentity.empty() || request.volume.empty() || request.journal.empty() || request.cursor.empty())) return 2;
    }
#ifdef _WIN32
    wire::fenceWake = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!wire::fenceWake) return 2;
#elif defined(__linux__)
    wire::fenceWake = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
    if (wire::fenceWake < 0) return 2;
#endif
    // The wake handle lives until process exit: the detached reader must still
    // act on EOF if the observer cannot read a fence or write its reply.
    std::thread(wire::commands).detach();
    return observe(request);
}
} // namespace discovery

#ifdef _WIN32
#include "discovery-windows.hpp"
#elif defined(__APPLE__)
#include "discovery-macos.hpp"
#else
#include "discovery-linux.hpp"
#endif
