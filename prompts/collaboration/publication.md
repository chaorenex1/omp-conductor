## Publication

The engine writes verified production handoffs to the real worktree. A published batch is not a Git commit. Do not manually merge, import, approve or replay a batch. If a write is unresolved, preserve the worktree and report the journal state instead of retrying or undoing it.
