#pragma once

#ifdef _WIN32
#include <windows.h>
#include <exception>

namespace workspace::windows {

// Set once before starting the mount or any worker. Probes and collectors
// already run as the caller and never duplicate the caller's token.
inline HANDLE userToken = nullptr;

inline void useUserToken() noexcept {
    if (userToken && !ImpersonateLoggedOnUser(userToken)) std::terminate();
}

// Only for the WinFsp mount APIs and assigning a standard token to Git.
struct ProcessAccess {
    ProcessAccess() noexcept {
        if (userToken && !RevertToSelf()) std::terminate();
    }
    ~ProcessAccess() { useUserToken(); }
};

} // namespace workspace::windows
#endif
