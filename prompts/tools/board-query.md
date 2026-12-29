Use `board({})` for an overview. In Main, include `teamId` for team queries. Coordinator and expert queries default to their own team. Omit unused fields.

- `action:"changes"` shows saved branch operations and, for a selected `groupId`, recorded draft evidence. It does not sample the live mount. `action:"inputs"` shows recorded baseline and mainline versions. `action:"conflicts"` shows current branch conflict evidence, optionally for a `groupId`; use `nextCursor` as `cursor` to page and `limit` up to 50. Supply `groupId` and the stored push operation `key` from `changes` for evidence of a specific push. Expert branch evidence is limited to their own branch.
- `action:"delivery"` shows the latest real-worktree delivery, or the batch with the original operation `key`. Only Main and the team's coordinator can inspect it. `accepted` includes paths already consistent with the team's selected result; `written` records actual writes, and `remaining` and `conflicts` identify unresolved scope. This is not Git evidence.
- `action:"receipt"` takes `attemptId` and the original operation `key`. A receipt shows the operation's recorded outcome; experts may read only authorized receipts for their own attempts.
- `action:"report"` reads the original execution report. Copy its `reportDetail` from the board, or select the exact `executionId` and `attemptId`, or a legacy final handoff `batchId`. `reportAvailable:false` means no original is visible. A preview is not the original. `action:"history"` instead reads archived legacy commitments; it does not establish current obligations or execution results.
- `action:"diagnostics"` shows recorded local launch, job, workspace and cleanup evidence. Use `groupId` to focus on a branch. It never submits an issue. Coordinator-only `action:"roles"` lists host-discovered definitions; listing a definition is not proof of an enabled tool.

For a compact `team_todo` result, pass `continuation.next` as returned to read plans. If detail changed, restart the read rather than repeating a write.

{{detailInstructions}}
