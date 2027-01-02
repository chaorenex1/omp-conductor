#pragma once

#include "mount.hpp"

namespace workspace::mount {

std::wstring widen(std::string_view text);
std::string narrow(std::wstring_view text);
void attachElevatedHost(char** argv);

} // namespace workspace::mount
