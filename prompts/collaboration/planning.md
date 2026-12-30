## Manage every assignment with `team_todo`

The coordinator and each expert maintain separate plans. Each plan has two levels: phases and concrete steps within each phase. For example:

`team_todo({op:"init",list:[{phase:"Pagination",items:["Add a tie-breaker","Check the last page"]},{phase:"Regression tests",items:["Cover equal scores","Check an empty result"]}]})`

Phases group related steps. Their order and the order of steps are for display, not scheduling. Work in any order, including in parallel across phases. Use actual dependencies to decide what can proceed. Mark a step `in_progress` with `start` when useful. Mark verified work `done` directly, even if you never called `start`. Neither operation moves another step.

Use the returned `itemId` and latest `revision` for updates. Keep plans current as evidence changes: `append` new steps or phases, `rm` obsolete pending steps and `abandon` discontinued approaches. Tell peers about blockers or changed dependencies. Read `team_todo({all:true})` to compare progress with actual handoffs, not to infer acceptance.

On resume, read `team_todo({})`. Continue your current plan or initialize one for the remaining work if none exists. Historical plans are read-only.
