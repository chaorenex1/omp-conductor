For an overview, use `board({})` instead. Omit unused fields. Look up a receipt with `board_query({action:"receipt",attemptId,key})` using the original attempt and operation key. Experts can read receipts only for their own attempts; knowing another attempt's ID or key does not grant access. Main and the current coordinator can inspect receipts within their authority. For another expert's handoff, use the shared `handoffs` on `board`, not a receipt lookup.

Read a collaboration page with `action:"changes"`, `"inputs"` or `"conflicts"`, optional `groupId` and `limit` (at most 50). Use `nextCursor` as `cursor` on the next page. Input pages show observed synchronization; conflict pages show technical evidence, not approval or decision state. On a current handoff receipt, `worktreeApplied:true` identifies verified physical writes on the listed paths. Historical virtual sharing alone does not prove a real worktree change. The board can show a coordinator's Git report, but cannot inspect or verify Git delivery.

Read the current goal's archived commitments with `board_query({action:"history",limit:12})`. The result includes the archive ID, format, commitments, total, and next cursor. Use `nextCursor` as `cursor` until it is `null`; keep the same action, cursor and limit for detail continuations. This history is read-only and never establishes a current obligation, input, or completion.

For a compact `team_todo` result, `continuation.next` selects `action:"plans"` for a view or `action:"plan"` for your current plan after a write. Keep its action and filters on each page. If the version changes, use `team_todo({op:"view"})` or repeat the original filtered view; do not repeat a write to read another page.

{{detailInstructions}}
