View shared work checkpoints. In native mode, Conductor records these checkpoints from observed events; use `view` only. TODO progress does not replace handoff evidence or independent acceptance.

In local mode, initialize your own plan before doing the assigned work, including investigation and review. Coordinators maintain their own plan for decomposing the goal, staffing, dispatch, tracking, acceptance, and delivery.

Omit unused fields, or pass null when the provider requires all keys. On writes always leave member, group and ticket null.

- `init`: provide either `items: ["Read the brief", "Verify the result"]` or `list: [{"phase":"Investigate","items":["Read the brief"]},{"phase":"Verify","items":["Verify the result"]}]`. Names must be unique; use `append`, `rm`, or `drop` to revise an existing plan.
- `start`: use `task` to select one item, including a blocked item when its impediment is resolved. Otherwise, the first pending item starts automatically when none is active.
- `done`: mark work completed only after actually doing and checking it. Target exact task text, never a position or generated ID. For several items use `task` or `items` as an array; use `phase` alone only when every item in that phase is complete.
- `append`: provide `items` and optionally `phase`. By default, append to the active or first pending item's phase, else the last phase. A named phase can be new.
- `block`: record the affected items and give a concrete `reason`. Report actual blockers through `handoff` when you cannot proceed.
- `drop`: keep an item visible as abandoned, not completed, only when it is no longer required. Explain why in `reason`. `rm` removes incorrect pending or in-progress entries; use `drop` to retain the disposition of real work. Like `done`, `block`, `drop`, and `rm` target `task`, `items`, or `phase`.
- `view`: lists this project's current and historical plans across all groups; optionally filter by `member`, `group`, or `ticket`. Filters apply together. You can change only your own plan; do not supply these filters on a write.

For a manually maintained plan, close all open items before ordinary handoff or project finish. Leave unresolved tasks marked blocked; never report unperformed work as done.
