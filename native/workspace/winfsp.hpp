#pragma once

#include "mount.hpp"

namespace workspace::mount {

std::wstring widen(std::string_view text);
std::string narrow(std::wstring_view text);
int runMountManager(int argc, char** argv);

} // namespace workspace::mount
