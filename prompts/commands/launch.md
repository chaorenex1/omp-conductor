omp-conductor [--checks-file=<absolute-path>] [--approve-init=<digest>] [OMP options]
Optional inputs: a trusted JSON map of check names to argument arrays, or the exact digest of a reviewed first-commit proposal.
Shared workspace · {{target}} · {{backend}}. Requires Bun ≥1.4.4, Git and {{driver}}.
Both execution modes use shared branch views. Keep the same OMP profile isolation setting when resuming.
Successful file handoffs update the real worktree. The coordinator separately handles local Git through native OMP tools.
/team shows progress, file evidence and reported Git outcomes; /reconcile checks interrupted workspace operations; /export-team exports eligible archived Git trees.
