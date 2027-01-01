// Diagnostic executable only. The shipping provider is built from main.cpp directly.
#ifndef OMP_WORKSPACE_TEMPORARY_TEST
#error Build this adapter with OMP_WORKSPACE_TEMPORARY_TEST in every translation unit.
#endif
#include "../native/workspace/core-temporary.hpp"

#define main workspaceProviderMain
#include "../native/workspace/main.cpp"
#undef main

#include <fstream>

int main(int argc, char** argv) try {
    if (argc == 1) {
        std::wstring name(32768, L'\0');
        const auto length = GetModuleFileNameW(nullptr, name.data(), static_cast<DWORD>(name.size()));
        if (!length || length == name.size()) throw std::runtime_error("cannot identify the test provider executable");
        name.resize(length);
        std::ifstream input(std::filesystem::path(name).parent_path() / L"quota-root.txt", std::ios::binary);
        std::string root;
        if (!std::getline(input, root) || root.empty() || root.size() >= 32768)
            throw std::runtime_error("missing isolated test volume");
        workspace::detail::temporaryTestRoot() = std::filesystem::u8path(root);
    }
    return workspaceProviderMain(argc, argv);
} catch (const std::exception& error) {
    std::fprintf(stderr, "WORKSPACE_TEST_SETUP: %s\n", error.what());
    return 2;
}
