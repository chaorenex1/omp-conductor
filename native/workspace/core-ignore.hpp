#pragma once

#include "core-budget.hpp"

#include <algorithm>
#include <bitset>
#include <cstddef>
#include <cstring>
#include <map>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace workspace::detail {

class IgnoreRules {
    using Byte = unsigned char;
    using Class = std::bitset<256>;

    template<class T>
    struct Allocator {
        using value_type = T;
        Budget* budget = nullptr;
        BudgetClass kind = BudgetClass::reclaimable;
        Allocator() = default;
        Allocator(Budget* budget, BudgetClass kind = BudgetClass::reclaimable) : budget(budget), kind(kind) {}
        template<class U> Allocator(const Allocator<U>& other) : budget(other.budget), kind(other.kind) {}
        template<class U> bool operator==(const Allocator<U>& other) const {
            return budget == other.budget && kind == other.kind;
        }
        template<class U> bool operator!=(const Allocator<U>& other) const { return !(*this == other); }
        T* allocate(size_t n) {
            return budget ? BudgetAllocator<T>(*budget, kind).allocate(n) : std::allocator<T>{}.allocate(n);
        }
        void deallocate(T* ptr, size_t n) {
            if (budget) BudgetAllocator<T>(*budget, kind).deallocate(ptr, n);
            else std::allocator<T>{}.deallocate(ptr, n);
        }
    };

    using String = std::basic_string<char, std::char_traits<char>, Allocator<char>>;
    using States = std::vector<Byte, Allocator<Byte>>;
    enum class Op { Literal, Any, Class, Star, GlobStar, GlobStarSlash };
    struct Token {
        Op op;
        std::size_t value = 0;
    };
    struct Rule {
        String prefix;
        std::vector<Token, Allocator<Token>> tokens;
        std::vector<Class, Allocator<Class>> classes;
        bool basename = false;
        bool directory = false;
        bool negative = false;
        Rule(Budget* budget) : prefix(Allocator<char>(budget)), tokens(Allocator<Token>(budget)),
                              classes(Allocator<Class>(budget)) {}
    };
    using Rules = std::vector<Rule, Allocator<Rule>>;

public:
    using Compiled = std::shared_ptr<const Rules>;
private:

    static bool upper(Byte c) { return c >= 'A' && c <= 'Z'; }
    static bool lower(Byte c) { return c >= 'a' && c <= 'z'; }
    static Byte fold(Byte c) { return upper(c) ? static_cast<Byte>(c + ('a' - 'A')) : c; }

    struct DirectoryLess {
        using is_transparent = void;
        bool ignoreCase;
        bool operator()(std::string_view a, std::string_view b) const {
            if (!ignoreCase) return a < b;
            return std::lexicographical_compare(a.begin(), a.end(), b.begin(), b.end(),
                [](Byte x, Byte y) { return fold(x) < fold(y); });
        }
    };

    bool ignoreCase_;
    Budget* budget_;
    Compiled root_;
    using ScopeSlots = std::map<String, Compiled, DirectoryLess, Allocator<std::pair<const String, Compiled>>>;
    ScopeSlots scopes_;

    static bool star(Op op) { return op == Op::Star || op == Op::GlobStar || op == Op::GlobStarSlash; }

    // String-view operations over a caller-owned read window. Parsing can
    // revisit arbitrary offsets in a very long line without retaining it.
    template<class Read>
    class Input {
        Read& read_;
        char* buffer_;
        const std::size_t size_, capacity_;
        std::size_t begin_ = std::string_view::npos, length_ = 0;

        std::string_view chunk(std::size_t at, std::size_t length) {
            if (begin_ == std::string_view::npos || at < begin_ || at - begin_ >= length_) {
                begin_ = at - at % capacity_;
                length_ = std::min(capacity_, size_ - begin_);
                read_(begin_, buffer_, length_);
            }
            const auto offset = at - begin_;
            return {buffer_ + offset, std::min(length, length_ - offset)};
        }

    public:
        Input(Read& read, std::size_t size, char* buffer, std::size_t capacity)
            : read_(read), buffer_(buffer), size_(size), capacity_(capacity) {}

        struct View {
            Input& input;
            std::size_t begin, length;

            std::size_t size() const { return length; }
            bool empty() const { return !length; }
            char operator[](std::size_t at) const { return input.chunk(begin + at, 1)[0]; }
            char front() const { return (*this)[0]; }
            char back() const { return (*this)[length - 1]; }
            void remove_prefix(std::size_t count) { begin += count; length -= count; }
            void remove_suffix(std::size_t count) { length -= count; }
            View substr(std::size_t pos, std::size_t count = std::string_view::npos) const {
                return {input, begin + pos, std::min(count, length - pos)};
            }

            template<class Find>
            std::size_t findInChunks(std::size_t pos, Find find) const {
                while (pos < length) {
                    const auto part = input.chunk(begin + pos, length - pos);
                    const auto found = find(part);
                    if (found != std::string_view::npos) return pos + found;
                    pos += part.size();
                }
                return std::string_view::npos;
            }

            std::size_t find(char byte, std::size_t pos = 0) const {
                return findInChunks(pos, [&](std::string_view part) { return part.find(byte); });
            }
            std::size_t find_first_of(std::string_view bytes) const {
                return findInChunks(0, [&](std::string_view part) { return part.find_first_of(bytes); });
            }

            bool operator==(std::string_view bytes) const {
                if (length != bytes.size()) return false;
                for (std::size_t pos = 0; pos < length;) {
                    const auto part = input.chunk(begin + pos, length - pos);
                    if (part != bytes.substr(pos, part.size())) return false;
                    pos += part.size();
                }
                return true;
            }
            bool operator!=(std::string_view bytes) const { return !(*this == bytes); }

            void copyTo(String& output) const {
                output.resize(length);
                for (std::size_t pos = 0; pos < length;) {
                    const auto part = input.chunk(begin + pos, length - pos);
                    std::memcpy(output.data() + pos, part.data(), part.size());
                    pos += part.size();
                }
            }
        };

        View view() { return {*this, 0, size_}; }
    };

    static void copyPrefix(std::string_view bytes, String& output) { output.assign(bytes.data(), bytes.size()); }
    template<class View>
    static void copyPrefix(const View& bytes, String& output) { bytes.copyTo(output); }

    template<class View>
    static bool namedClass(Class& set, View name, bool ignoreCase) {
        constexpr std::string_view names[] = {"alnum", "alpha", "blank", "cntrl", "digit", "graph",
            "lower", "print", "punct", "space", "upper", "xdigit"};
        std::size_t kind = 0;
        while (kind < sizeof(names) / sizeof(names[0]) && name != names[kind]) ++kind;
        if (kind == sizeof(names) / sizeof(names[0])) return false;
        for (unsigned c = 1; c < 128; ++c) {
            const auto byte = static_cast<Byte>(c);
            const bool alpha = lower(byte) || upper(byte);
            const bool digit = c >= '0' && c <= '9';
            const bool graph = c > ' ' && c <= '~';
            const bool space = c == ' ' || c == '\t' || c == '\r' || c == '\n';
            bool match = false;
            switch (kind) {
                case 0: match = alpha || digit; break;
                case 1: match = alpha; break;
                case 2: match = c == ' ' || c == '\t'; break;
                case 3: match = c < ' ' || c == 127; break;
                case 4: match = digit; break;
                case 5: match = graph; break;
                case 6: match = lower(byte); break;
                case 7: match = c == ' ' || graph; break;
                case 8: match = graph && !alpha && !digit; break;
                case 9: match = space; break;
                case 10: match = upper(byte) || (ignoreCase && lower(byte)); break;
                case 11: match = digit || (fold(byte) >= 'a' && fold(byte) <= 'f'); break;
            }
            if (match) set.set(c);
        }
        return true;
    }

    template<class View>
    bool parseClass(View pattern, std::size_t& pos, Class& set) const {
        const bool inverted = pos < pattern.size() && (pattern[pos] == '!' || pattern[pos] == '^');
        if (inverted) ++pos;
        // An initial ']' is data; a later ']' closes the class.
        Byte previous = 0;
        std::size_t nextClose = 0;
        do {
            if (pos == pattern.size()) return false;
            auto c = static_cast<Byte>(pattern[pos++]);
            if (c == '\\') {
                if (pos == pattern.size()) return false;
                c = static_cast<Byte>(pattern[pos++]);
                set.set(c);
            } else if (c == '-' && previous && pos < pattern.size() && pattern[pos] != ']') {
                if (pattern[pos] == '\\' && ++pos == pattern.size()) return false;
                const auto end = static_cast<Byte>(pattern[pos++]);
                for (unsigned i = previous; i <= end; ++i) {
                    set.set(i);
                    if (ignoreCase_ && upper(static_cast<Byte>(i))) set.set(fold(static_cast<Byte>(i)));
                }
                c = 0;
            } else if (c == '[' && pos < pattern.size() && pattern[pos] == ':') {
                if (nextClose <= pos) nextClose = pattern.find(']', pos + 1);
                if (nextClose == std::string_view::npos) return false;
                if (nextClose > pos + 1 && pattern[nextClose - 1] == ':') {
                    if (!namedClass(set, pattern.substr(pos + 1, nextClose - pos - 2), ignoreCase_)) return false;
                    pos = nextClose + 1;
                    c = 0;
                } else {
                    set.set(c);
                }
            } else {
                set.set(c);
            }
            previous = c;
        } while (pos == pattern.size() || pattern[pos] != ']');
        ++pos;
        if (inverted) set.flip();
        set.reset('/');
        return true;
    }

    template<class View>
    bool compile(View pattern, Rule& rule) const {
        rule.negative = pattern.front() == '!';
        if (rule.negative) pattern.remove_prefix(1);
        rule.directory = !pattern.empty() && pattern.back() == '/';
        if (rule.directory) pattern.remove_suffix(1);
        if (pattern.empty()) return false;
        rule.basename = pattern.find('/') == std::string_view::npos;
        if (pattern.front() == '/') pattern.remove_prefix(1);
        const auto first = std::min(pattern.find_first_of("*?[\\"), pattern.size());
        const auto prefix = pattern.substr(0, first);
        pattern.remove_prefix(first);
        // Git hands wildmatch the remainder after the literal anchored prefix. A leading
        // run of stars in that remainder behaves like a component-boundary run.
        for (std::size_t pos = 0; pos < pattern.size();) {
            const auto start = pos;
            auto c = static_cast<Byte>(pattern[pos++]);
            if (c == '*') {
                while (pos < pattern.size() && pattern[pos] == '*') ++pos;
                const bool crosses = !rule.basename && pos - start > 1 &&
                    (start == 0 || pattern[start - 1] == '/') &&
                    (pos == pattern.size() || pattern[pos] == '/' || pattern.substr(pos, 2) == "\\/");
                if (crosses && pos < pattern.size() && pattern[pos] == '/') {
                    ++pos;
                    rule.tokens.push_back({Op::GlobStarSlash});
                } else {
                    rule.tokens.push_back({crosses ? Op::GlobStar : Op::Star});
                }
            } else if (c == '?') {
                rule.tokens.push_back({Op::Any});
            } else if (c == '[') {
                Class set;
                if (!parseClass(pattern, pos, set)) return false;
                rule.tokens.push_back({Op::Class, rule.classes.size()});
                rule.classes.push_back(set);
            } else {
                if (c == '\\') {
                    if (pos == pattern.size()) return false;
                    c = static_cast<Byte>(pattern[pos++]);
                } else if (ignoreCase_) {
                    c = fold(c);
                }
                rule.tokens.push_back({Op::Literal, c});
            }
        }
        if (prefix.empty() && rule.tokens.empty()) return false;
        copyPrefix(prefix, rule.prefix);
        return true;
    }

    template<class View>
    static View patternLine(View line) {
        if (!line.empty() && line.back() == '\r') line.remove_suffix(1);
        const auto nul = line.find('\0');
        if (nul != std::string_view::npos) line.remove_suffix(line.size() - nul);
        std::size_t significant = 0;
        for (std::size_t pos = 0; pos < line.size();) {
            const auto c = line[pos++];
            if (c == '\\' && pos < line.size()) ++pos;
            if (c != ' ') significant = pos;
        }
        return line.substr(0, significant);
    }

    bool matchesByte(const Rule& rule, Token token, Byte byte) const {
        if (ignoreCase_) byte = fold(byte);
        switch (token.op) {
            case Op::Literal: return token.value == byte;
            case Op::Any: return byte != '/';
            case Op::Class: return rule.classes[token.value].test(byte);
            default: return false;
        }
    }

    bool matches(const Rule& rule, std::string_view text, States& states) const {
        if (text.size() < rule.prefix.size()) return false;
        const auto prefix = text.substr(0, rule.prefix.size());
        if (ignoreCase_) {
            if (!std::equal(prefix.begin(), prefix.end(), rule.prefix.begin(),
                    [](Byte a, Byte b) { return fold(a) == fold(b); })) return false;
        } else if (prefix != rule.prefix) {
            return false;
        }
        text.remove_prefix(prefix.size());
        std::size_t begin = 0, end = rule.tokens.size();
        while (begin < end && !star(rule.tokens[begin].op)) {
            if (text.empty() || !matchesByte(rule, rule.tokens[begin++], static_cast<Byte>(text.front()))) return false;
            text.remove_prefix(1);
        }
        while (begin < end && !star(rule.tokens[end - 1].op)) {
            if (text.empty() || !matchesByte(rule, rule.tokens[--end], static_cast<Byte>(text.back()))) return false;
            text.remove_suffix(1);
        }
        if (begin == end) return text.empty();
        if (begin + 1 == end) {
            const auto op = rule.tokens[begin].op;
            if (op == Op::GlobStar) return true;
            if (op == Op::GlobStarSlash) return text.empty() || text.back() == '/';
            return text.find('/') == std::string_view::npos;
        }

        // One row of reachable byte offsets. Unlike recursive backtracking, a rule
        // visits each token/offset at most once even with many adjacent wildcards.
        states.assign(text.size() + 1, 0);
        states[0] = 1;
        for (std::size_t pos = begin; pos < end; ++pos) {
            const auto token = rule.tokens[pos];
            if (token.op == Op::GlobStarSlash) {
                bool reachable = states[0] != 0;
                for (std::size_t i = 1; i < states.size(); ++i) {
                    const bool advance = reachable && text[i - 1] == '/';
                    reachable = reachable || states[i] != 0;
                    states[i] = states[i] || advance;
                }
            } else if (star(token.op)) {
                for (std::size_t i = 1; i < states.size(); ++i)
                    states[i] = states[i] || (states[i - 1] && (token.op == Op::GlobStar || text[i - 1] != '/'));
            } else {
                for (std::size_t i = text.size(); i > 0; --i)
                    states[i] = states[i - 1] && matchesByte(rule, token, static_cast<Byte>(text[i - 1]));
                states[0] = 0;
            }
        }
        return states.back() != 0;
    }

    const Rule* matching(const Rules& rules, std::string_view path, std::string_view basename,
            bool directory, States& states) const {
        for (auto it = rules.rbegin(); it != rules.rend(); ++it) {
            if ((!it->directory || directory) && matches(*it, it->basename ? basename : path, states)) return &*it;
        }
        return nullptr;
    }

    template<class View>
    Compiled parse(View bytes) const {
        Rules rules{Allocator<Rule>(budget_)};
        // Git's file loader counts its appended newline toward this limit.
        if (bytes.size() < 100 * 1024 * 1024) {
            if (bytes.substr(0, 3) == "\xef\xbb\xbf") bytes.remove_prefix(3);
            while (!bytes.empty()) {
                const bool comment = bytes.front() == '#';
                const auto newline = bytes.find('\n');
                if (newline != 0 && !comment) {
                    const auto line = patternLine(bytes.substr(0, newline));
                    Rule rule(budget_);
                    if (!line.empty() && compile(line, rule)) rules.push_back(std::move(rule));
                }
                if (newline == std::string_view::npos) break;
                bytes.remove_prefix(newline + 1);
            }
        }
        return rules.empty() ? Compiled{} : std::allocate_shared<Rules>(Allocator<Rules>(budget_), std::move(rules));
    }

public:
    explicit IgnoreRules(bool ignoreCase, Budget* budget = nullptr)
        : ignoreCase_(ignoreCase), budget_(budget),
          scopes_(DirectoryLess{ignoreCase}, ScopeSlots::allocator_type(budget, BudgetClass::io)) {}

    void use(std::string_view directory, Compiled rules) {
        if (directory.empty()) {
            root_ = std::move(rules);
        } else if (rules) {
            auto found = scopes_.lower_bound(directory);
            if (found != scopes_.end() && !scopes_.key_comp()(directory, found->first)) found->second = std::move(rules);
            else scopes_.emplace_hint(found, String(directory, Allocator<char>(budget_, BudgetClass::io)), std::move(rules));
        } else if (const auto found = scopes_.find(directory); found != scopes_.end()) {
            scopes_.erase(found);
        }
    }

    void add(std::string_view directory, std::string_view bytes) { use(directory, parse(bytes)); }

    template<class Visit>
    void scopesBelow(std::string_view directory, Visit visit) const {
        for (const auto& [path, rules] : scopes_)
            if (path.size() > directory.size() && path[directory.size()] == '/' &&
                std::string_view(path).substr(0, directory.size()) == directory)
                visit(std::string_view(path), rules);
    }

    template<class Read>
    Compiled compile(std::size_t size, char* buffer, std::size_t capacity, Read read) const {
        Input<Read> input(read, size, buffer, capacity);
        return parse(input.view());
    }

    bool ignored(std::string_view projectRelativePath, bool directory) const {
        if (projectRelativePath.empty() || (!root_ && scopes_.empty())) return false;
        struct Scope { const Rules* rules; std::size_t offset; };
        std::vector<Scope, Allocator<Scope>> active{Allocator<Scope>(budget_, BudgetClass::io)};
        States states{Allocator<Byte>(budget_, BudgetClass::io)};
        std::size_t offset = 0;
        while (true) {
            const auto slash = projectRelativePath.find('/', offset);
            const auto path = projectRelativePath.substr(0, slash);
            const auto basename = path.substr(offset);
            const bool parent = slash != std::string_view::npos;
            const Rule* found = nullptr;
            for (auto it = active.rbegin(); it != active.rend() && !found; ++it)
                found = matching(*it->rules, path.substr(it->offset), basename, parent || directory, states);
            if (!found && root_) found = matching(*root_, path, basename, parent || directory, states);
            if (found && !found->negative) return true;
            if (!parent) return false;
            offset = slash + 1;
            // A directory's own file can only affect its descendants, not itself.
            if (const auto scope = scopes_.find(path); scope != scopes_.end()) active.push_back({scope->second.get(), offset});
        }
    }
};

} // namespace workspace::detail
