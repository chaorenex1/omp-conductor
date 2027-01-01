#include "../native/workspace/core-ignore.hpp"

#include <iostream>

static std::string fromHex(std::string_view hex) {
    auto digit = [](char c) { return c >= 'a' ? c - 'a' + 10 : c - '0'; };
    std::string bytes;
    bytes.reserve(hex.size() / 2);
    for (std::size_t i = 0; i < hex.size(); i += 2)
        bytes.push_back(static_cast<char>(digit(hex[i]) * 16 + digit(hex[i + 1])));
    return bytes;
}

int main(int argc, char** argv) {
    if (argc != 2) return 2;
    workspace::detail::IgnoreRules rules(std::string_view(argv[1]) == "true");
    std::string line;
    while (std::getline(std::cin, line)) {
        const std::string_view request(line);
        if (request.front() == '+') {
            const auto separator = request.find(' ');
            rules.add(fromHex(request.substr(1, separator - 1)), fromHex(request.substr(separator + 1)));
        } else {
            const bool ignored = rules.ignored(fromHex(request.substr(1)), request.front() == 'd');
            std::cout.put(ignored ? '1' : '0');
        }
    }
}
