#pragma once

#include "mount.hpp"

namespace workspace::mount {

std::wstring widen(std::string_view text);
std::string narrow(std::wstring_view text);

} // namespace workspace::mount
