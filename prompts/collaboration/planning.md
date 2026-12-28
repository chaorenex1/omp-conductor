## Plan and track your own work

Use your own `team_todo` for every task, even a single step. Choose steps from the user's current goal and constraints and your native assignment. An initial `board` lookup for that context is fine. Investigating files, inspecting the Git baseline, setting up the workspace, and dispatching work are project work, not context lookups.

Before your first work call, initialize your plan with `op:"init"` if needed, then use `op:"start"` on the first applicable step. Wait for it to be started before issuing the work call; initialization alone does not start a step. If resuming, continue an applicable in-progress step or start a pending one. Update only your own plan as the work changes, and mark a step done only when its work is finished. Remove or abandon steps you no longer need.

As an expert, choose steps you can finish before sealing your attempt. Plan the work and its verification, not the final `handoff` submission or the final reply.

Use the revision returned by `team_todo` only for `team_todo` writes. The goal revision, group plan revision and ticket record revision are separate values.

Your plan tracks project progress, not OMP's native personal `todo`. Compare it with OMP activity and actual results. Plan state does not change tool permissions, handoff requirements, or delivery requirements.
