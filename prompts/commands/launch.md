omp-conductor [--cwd <project-directory>] [--checks-file=<absolute-path>] [OMP options]
Team work requires a Git project and {{driver}}. Source checkouts also require Bun ≥1.4.4.
OMP loads extensions, hooks, settings and prompts normally. --no-tools runs OMP without extensions, including Conductor.
Directory mounts · {{target}} · {{backend}}. Main stays in the real project and can run multiple independent teams. Each team has its own virtual mainline. Experts share a branch within a group; different groups are isolated.
An expert handoff never writes the real project. Coordinators deliver saved changes to the real worktree. Main commits verified work locally by default and chooses when to commit.
/team shows project and team progress; /workspace lists and cleans retained workspaces; /reconcile status inspects interrupted work.
/export-team exports eligible archived Git trees. --checks-file supplies trusted check definitions, not requests to run them.
