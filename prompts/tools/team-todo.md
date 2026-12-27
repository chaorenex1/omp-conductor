Manage only your own project plan. Call with no arguments or `op:"view"` for your plan. Use `all:true` for the team, or use `member`, `groupId`, `executionId` or an explicitly linked ticket `id` as filters for current and historical plans. Do not combine `all:true` with filters.

Use `init` with `list:[{phase,items:["step"]}]` to create your plan once, and `append` with `revision`, `phase`, and `items` to extend it. Use `start`, `done`, `rm`, or `abandon` with the returned `revision` and `itemId`: start a pending step, complete a started step, remove a pending step, or abandon a step without explanation or replacement. A revision conflict requires a fresh view. Do not send owner selectors on writes.

For a compact view or write result, pass `continuation.next` to `board_query`. To see task activity, handoffs, or blockers independently of plans, use `board`. Plans are not evidence of execution. Plan state does not change tool permissions or handoff and delivery requirements.
