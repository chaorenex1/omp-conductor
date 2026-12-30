Main: `board({})` returns the project goal and persisted summaries for all teams. Use `board({teamName})` to inspect a team's recorded details. If `owned:false`, inspection does not take over the team; `liveJobEvidence:"unverified"` means native activity was not independently checked. Control, supervision feedback and receipt authority are separate from inspection. Follow any returned launch or recovery guidance without duplicating a pending launch.

All roles: `board({action:"directory"})` lists project teams, goals, coordinators and experts. Add `teamName` to narrow the directory. Match `task` and `role`, check `status` and use only a returned `address` for native IRC. Historical or unreachable members may have no address. The directory does not grant management or branch access.

Coordinator and expert: `board({})` shows your team's role-scoped detail. `members.experts` lists only your team's experts. The coordinator's `board_query({action:"roles"})` lists definitions, not active people.

Optional `groupId`, ticket `id` or `executionId` filters team detail. Inspect `goalPlan`, user conditions, member addresses, executions, plans and retained reports. An attempt's revision, role source and stale status are distinct from its native job and results. `jobActivity` distinguishes preparation, admission, cancellation and cleanup; it is not handoff evidence. `waitMs` is a recorded monotonic duration, not a wall-clock calculation.

For a handoff key, use `board_query({action:"receipt",attemptId,key})`. For a branch, use `board_query({action:"changes",groupId})` and read `operations`. Use `action:"conflicts"` for branch conflicts and `action:"delivery"` for real-worktree results. In Main include the exact `teamName`. A saved or merged virtual result is not a real delivery. `reportedGit` is the coordinator's report, not an independent Git result.

In JavaScript `eval`, a successful tool call returns a wrapper. For example, Main reads `const {details} = await tool.board({i:"Listing teams"})` and then `details.teams`, not `teams` on the wrapper. If the result is compact, use `details.continuation.next` with `board_query`.

Copy a visible attempt or final handoff's `reportDetail` intact into `board_query` to read the recorded original. Old handoff records may describe past verified worktree publication under the old protocol; they do not prove the current file contents. If the original is absent, a preview is not a substitute.
