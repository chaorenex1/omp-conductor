#pragma once

#include <string_view>

namespace workspace::detail {
// Test builds only. A callback may hold the real write at its pinned window;
// it must not be installed by the provider or by a production build.
extern void (*privateWritePinnedForTest)(std::string_view group);
}
