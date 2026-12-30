Use `board({})` to find the team and attempt. Main adds `teamName` to team queries; coordinators and experts default to their own team. Use only the selectors for the question at hand.

Use `board_query({action:"directory"})` to find project members across teams, optionally filtered by `teamName`. For a compact result, select `detailPath:["teams",0,"experts"]` for the first team's experts or use the returned continuation.

- Did a handoff merge? `board_query({action:"receipt",attemptId,key})` uses the original handoff `opKey` as `key`. Check `receipt.result.disposition`, not just `receipt.state`. For a recorded file push, `detailPath:["receipt","result","push","state"]` selects the push outcome. A pending or save-only receipt may have no push.
- What changed on a branch? `board_query({action:"changes",groupId})` takes **no `key`**. Read `operations` (not `changes`); each row has `kind`, `key`, `state`, `head` and `paths`. Select `detailPath:["operations"]` for the page. A selected branch's first page also includes `draft` from its checkpoint, not the live mount. A push belongs to the submitting branch; use its receipt to verify integration, not just the `main` operation list.
- What conflicts remain? `board_query({action:"conflicts",groupId})` returns `conflicts`. For one recorded push, add `key` from its `kind:"push"` row in `operations` and read `operation`. This is a branch operation key, not the handoff key.
- For changes and current conflicts, pass `nextCursor` as `cursor` for the next page (`limit` up to 50). Experts see only their own branch evidence. `action:"inputs"` shows recorded baseline and mainline versions.
- `action:"delivery"` shows the latest real-worktree delivery, or the batch with the original operation `key`. Only Main and the team's coordinator can inspect it. `accepted` includes paths already consistent with the team's selected result; `written` records actual writes, and `remaining` and `conflicts` identify unresolved scope. This is not Git evidence.
- `action:"report"` reads the original execution report. Copy its `reportDetail` from the board, or select the exact `executionId` and `attemptId`, or a legacy final handoff `batchId`. `reportAvailable:false` means no original is visible. A preview is not the original. `action:"history"` instead reads archived legacy commitments; it does not establish current obligations or execution results.
- `action:"diagnostics"` shows recorded local launch, job, workspace and cleanup evidence. Use `groupId` to focus on a branch. It never submits an issue. Coordinator-only `action:"roles"` lists host-discovered definitions; listing a definition is not proof of an enabled tool.

For a compact `team_todo` result, pass `continuation.next` as returned to read plans. If detail changed, restart the read rather than repeating a write.

{{detailInstructions}}
