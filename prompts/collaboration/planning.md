## Manage every assignment with `team_todo`

The coordinator and each expert must maintain their own `team_todo` plan. A single outcome needs only one item. A private checklist, ticket, message or another member's plan cannot substitute for it.

- Coordinator: track outcomes, owners, dependencies and integration checks. For example, `team_todo({op:"init",list:[{phase:"Pagination",items:["Agree tie-break with Search and Paging","Verify merged pages have no gaps or duplicates"]}]})`. Check jobs and handoffs against the plans before marking integration complete.
- Expert: track your contribution and the checks you own. For example, `team_todo({op:"init",list:[{phase:"Paging",items:["Cover page boundaries with equal scores"]}]})`. Leave verification of the merged result to its owner.

Initialize once. On resume, read `team_todo({})` and continue your current plan. If there is none, initialize one for the remaining work. Historical plans are read-only.

Keeping a plan current is mandatory; following the initial plan is not. As evidence, priorities or dependencies change, revise your own plan within the agreed scope. Start pending items in the order that now makes sense. Use `append` to add work to a new or existing phase, `rm` to remove an obsolete pending item, and `abandon` to record a discontinued approach. To split or replace an item, retire the old item and append its successors. Keep valid completed results. Tell affected peers when a dependency changes.

Call `team_todo({op:"start",itemId,revision})` when an item begins and `team_todo({op:"done",itemId,revision})` when its outcome is verified. Use the returned `itemId` and latest `revision` for each update. Report temporary blockers directly and leave the affected work open. Do not reconstruct progress at the end.
