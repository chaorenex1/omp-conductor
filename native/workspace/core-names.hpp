#pragma once

#ifdef __APPLE__
#include <CoreFoundation/CoreFoundation.h>
#include <cstring>
#include <sys/attr.h>
#include <sys/mount.h>
#endif

namespace workspace::detail {

inline bool validUtf8(std::string_view text) noexcept {
    for (size_t i = 0; i < text.size();) {
        const auto first = static_cast<unsigned char>(text[i++]);
        if (first < 0x80) continue;
        if (first < 0xc2 || first > 0xf4) return false;
        const auto count = first < 0xe0 ? 1u : first < 0xf0 ? 2u : 3u;
        if (count > text.size() - i) return false;
        const auto second = static_cast<unsigned char>(text[i]);
        if ((first == 0xe0 && second < 0xa0) || (first == 0xed && second >= 0xa0) ||
            (first == 0xf0 && second < 0x90) || (first == 0xf4 && second >= 0x90)) return false;
        for (unsigned j = 0; j < count; ++j)
            if ((static_cast<unsigned char>(text[i++]) & 0xc0) != 0x80) return false;
    }
    return true;
}

#ifdef _WIN32
using NameKey = std::wstring;
using KeyView = std::wstring_view;
inline constexpr KeyView gitKey = L".git", ompKey = L".omp", conductorKey = L"conductor";

struct Names {
    using is_transparent = void;
    bool operator()(KeyView a, KeyView b) const noexcept {
        if (a.empty() || b.empty()) return a.empty() && !b.empty();
        return CompareStringOrdinal(a.data(), static_cast<int>(a.size()), b.data(), static_cast<int>(b.size()), TRUE)
            == CSTR_LESS_THAN;
    }
};
#else
using NameKey = std::string;
using KeyView = std::string_view;
using Names = std::less<>;
inline constexpr KeyView gitKey = ".git", ompKey = ".omp", conductorKey = "conductor";
#endif

inline bool equivalent(KeyView a, KeyView b) noexcept { return !Names{}(a, b) && !Names{}(b, a); }
struct Name { std::string raw; NameKey key; };
using Path = std::vector<Name>;

class NamePolicy {
#ifdef __APPLE__
    const bool caseSensitive_;

    static bool caseSensitiveOn(const std::filesystem::path& path) {
        struct statfs fs{};
        if (statfs(path.c_str(), &fs) == -1) systemFailure("identifying workspace name volume");
        // HFS+ and network volumes can use different normalization and collation.
        if (std::strcmp(fs.f_fstypename, "apfs") != 0)
            fail(Code::invalidPath, "workspace name semantics require an APFS project volume on macOS");
        struct attrlist attrs{};
        attrs.bitmapcount = ATTR_BIT_MAP_COUNT;
        attrs.volattr = ATTR_VOL_INFO | ATTR_VOL_CAPABILITIES;
        struct {
            uint32_t size;
            vol_capabilities_attr_t capabilities;
        } result{};
        // ATTR_VOL_* queries require the volume root, not the project subdirectory.
        if (getattrlist(fs.f_mntonname, &attrs, &result, sizeof(result), 0) == -1)
            systemFailure("reading APFS name capabilities");
        constexpr auto required = VOL_CAP_FMT_CASE_SENSITIVE | VOL_CAP_FMT_CASE_PRESERVING;
        if (result.size != sizeof(result) || (result.capabilities.valid[VOL_CAPABILITIES_FORMAT] & required) != required ||
            !(result.capabilities.capabilities[VOL_CAPABILITIES_FORMAT] & VOL_CAP_FMT_CASE_PRESERVING))
            fail(Code::invalidPath, "workspace project volume did not report case-preserving name semantics");
        return (result.capabilities.capabilities[VOL_CAPABILITIES_FORMAT] & VOL_CAP_FMT_CASE_SENSITIVE) != 0;
    }

    NameKey darwinKey(std::string_view raw) const {
        if (std::all_of(raw.begin(), raw.end(), [](unsigned char c) { return c < 0x80; })) {
            NameKey key(raw);
            if (!caseSensitive_) for (auto& c : key) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
            return key;
        }
        const auto release = [](const void* ref) { CFRelease(ref); };
        const std::unique_ptr<const __CFString, decltype(release)> original(CFStringCreateWithBytes(kCFAllocatorDefault,
            reinterpret_cast<const UInt8*>(raw.data()), static_cast<CFIndex>(raw.size()), kCFStringEncodingUTF8, false), release);
        if (!original) fail(Code::resource, "allocating a workspace name");
        const std::unique_ptr<__CFString, decltype(release)> normalized(CFStringCreateMutableCopy(kCFAllocatorDefault, 0,
            original.get()), release);
        if (!normalized) fail(Code::resource, "allocating a workspace name key");
        const auto key = normalized.get();
        CFStringNormalize(key, kCFStringNormalizationFormD);
        if (!caseSensitive_) {
            CFStringFold(key, kCFCompareCaseInsensitive, nullptr);
            CFStringNormalize(key, kCFStringNormalizationFormD);
        }
        const CFRange range{0, CFStringGetLength(key)};
        CFIndex length = 0;
        CFStringGetBytes(key, range, kCFStringEncodingUTF8, 0, false, nullptr, 0, &length);
        std::string result(static_cast<size_t>(length), '\0');
        if (CFStringGetBytes(key, range, kCFStringEncodingUTF8, 0, false,
                             reinterpret_cast<UInt8*>(result.data()), length, nullptr) != range.length)
            fail(Code::invalidPath, "workspace name cannot be normalized");
        return result;
    }
#endif
public:
#ifdef __APPLE__
    explicit NamePolicy(const std::filesystem::path& path) : caseSensitive_(caseSensitiveOn(path)) {}
    bool caseSensitive() const noexcept { return caseSensitive_; }
#else
    explicit NamePolicy(const std::filesystem::path&) {}
    bool caseSensitive() const noexcept {
#ifdef _WIN32
        return false;
#else
        return true;
#endif
    }
#endif

    Name component(std::string_view raw) const {
#ifdef _WIN32
        if (raw.empty() || raw.size() > 1020 || raw.back() == '.' || raw.back() == ' ' ||
            raw.find_first_of("\\:*?\"<>|/") != std::string_view::npos ||
            std::any_of(raw.begin(), raw.end(), [](unsigned char ch) { return ch < 32; }))
            fail(Code::invalidPath, "unsupported workspace path component: " + std::string(raw));
        wchar_t wide[255];
        const auto size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, raw.data(), static_cast<int>(raw.size()), wide, 255);
        if (!size) fail(Code::invalidPath, "workspace name is not representable on Windows");
        NameKey key(wide, size);
        auto stem = KeyView(key).substr(0, key.find(L'.'));
        while (!stem.empty() && stem.back() == L' ') stem.remove_suffix(1);
        if (equivalent(stem, L"CON") || equivalent(stem, L"PRN") || equivalent(stem, L"AUX") || equivalent(stem, L"NUL") ||
            equivalent(stem, L"CONIN$") || equivalent(stem, L"CONOUT$") ||
            (stem.size() == 4 && (equivalent(stem.substr(0, 3), L"COM") || equivalent(stem.substr(0, 3), L"LPT")) &&
             std::wstring_view(L"123456789\u00b9\u00b2\u00b3").find(stem.back()) != std::wstring_view::npos))
            fail(Code::invalidPath, "reserved Windows device name: " + std::string(raw));
#elif defined(__APPLE__)
        validatePosix(raw);
        auto key = darwinKey(raw);
#else
        validatePosix(raw);
        NameKey key(raw);
#endif
        return {std::string(raw), std::move(key)};
    }

    Path parse(std::string_view path) const {
        Path parts;
        if (path.empty()) return parts;
        for (;;) {
            const auto slash = path.find('/');
            auto part = component(path.substr(0, slash));
            if (equivalent(part.key, gitKey)) fail(Code::accessDenied, "Git metadata is not in workspace views");
            if (parts.size() == 1 && equivalent(parts.front().key, ompKey) && equivalent(part.key, conductorKey))
                fail(Code::accessDenied, "control data is not in workspace views");
            parts.push_back(std::move(part));
            if (slash == std::string_view::npos) break;
            path.remove_prefix(slash + 1);
        }
        return parts;
    }

#ifndef _WIN32
private:
    static void validatePosix(std::string_view raw) {
        if (raw.empty() || raw.size() > 255 || raw == "." || raw == ".." || raw.find('/') != std::string_view::npos ||
            raw.find('\0') != std::string_view::npos || !validUtf8(raw))
            fail(Code::invalidPath, "unsupported workspace path component: " + std::string(raw));
    }
#endif
};

} // namespace workspace::detail
