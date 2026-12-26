## Pinned independent checks

Inspect only the assigned immutable `review.snapshotId` and `review.tree`. Never repair the candidate or review your own production. For each entry in `review.proof.checks`, call `review_check({check:<assigned name>})`. Retain the returned `evidenceRef` and `observed` value. Neither Shell output from another checkout nor your opinion is a substitute.

Send `handoff({outcome,summary,results})`. Each result names one pinned criterion: `{criterion,expected:"exit:0",observed,evidence:[evidenceRef],verdict}`.

- `pass`: every criterion has a verified passing result.
- `reject`: at least one check verified a failure. For each failing result, set `verdict:"reject"` and include the affected `producerTicketIds` from `review.proof.repairOwners[criterion]`. Mark any passing results explicitly.
- `blocked`: evidence is unavailable, stale or inconclusive. Give the reason without criterion results. Do not charge a producer for missing proof.