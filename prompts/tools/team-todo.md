Call with no arguments or `op:"view"` for your plan. Use `all:true` for the team, or use `member`, `groupId`, `executionId` or an explicitly linked ticket `id` as filters for current and historical plans. Do not combine `all:true` with filters.

Each plan has two levels: phases and steps. Use `init` with `list:[{phase:"Review",items:["Compare inputs","Check the result"]}]`. Use `append` with `revision`, `phase` and `items` to add steps to an existing or new phase. On resume, continue the current plan or initialize one if none exists.

Work in any order or in parallel across phases. Use the latest `revision` and returned `itemId` to update a specific step. `start` marks a pending step in progress and is optional. `done` completes a pending or in-progress step. `rm` removes a pending step. `abandon` retires a step. No other step changes automatically. On a revision conflict, read the plan again. Do not send owner selectors on writes.

For a compact view or write result, pass `continuation.next` to `board_query`. To see task activity, handoffs, or blockers independently of plans, use `board`. A plan records its author's proposed or chosen approach, not user conditions or evidence of execution. Plan state does not change tool permissions or handoff and delivery requirements.
