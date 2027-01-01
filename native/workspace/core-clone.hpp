#pragma once

namespace workspace::detail {

inline bool checkpointCancelled(const CheckpointControl& control) {
    return control.cancelled && control.cancelled->load(std::memory_order_relaxed);
}

inline void checkCancelled(const CheckpointControl& control) {
    if (checkpointCancelled(control)) fail(Code::io, "workspace checkpoint was cancelled");
}

inline void observeClone(const CheckpointControl& control, const CloneEvent& event) {
    if (control.observeClone) control.observeClone(control.context, event);
}

#ifdef OMP_WORKSPACE_CLONE_TEST
// Inject errors at the native clone boundary only; never manufacture success.
inline thread_local unsigned cloneErrorForTest = 0;
inline thread_local std::function<void()> unlockedGitCheckpointForTest;
inline thread_local std::function<void(bool committed)> deltaCheckpointFaultForTest;
#endif

} // namespace workspace::detail
