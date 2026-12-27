Coordinator only. `create` a record with `spec:{name,title,brief}` and optional `status`. The spec can also include `groupId`, `assignee`, `progress`, `depends` and explicit `executionIds`, `attemptIds` or `handoffIds` as references.

Use `id` and the current `expectedRecordRev` to `revise` with a partial `spec`, set `status`, or `cancel` the record with an optional `reason`. Status is `pending`, `in_progress`, `blocked`, `completed` or `cancelled`. A record has no effect on native launches, access, dependencies, cancellations, contributions or handoffs.
