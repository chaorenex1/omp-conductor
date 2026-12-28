Coordinator only. `create` a record with `spec:{name,title,brief}` and optional `status`. The spec can also include `groupId`, `assignee`, `progress`, `depends` and explicit `executionIds`, `attemptIds` or `handoffIds` as references.

For changes, supply `id`, the current `expectedRecordRev`, and exactly one action:
- `revise`: partial `spec` only, including `spec.progress` for an explanation. Omit `status`.
- `status`: `status` only (`pending`, `in_progress`, `blocked`, `completed` or `cancelled`).
- `cancel`: optional nonblank `reason`. No other action accepts `reason`.

To change both progress and status, make separate calls using the updated `recordRev` from the first result. Records do not control native launches, access, dependencies, cancellations, contributions or handoffs.
