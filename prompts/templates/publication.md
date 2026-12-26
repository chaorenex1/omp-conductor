## Publish and resolve conflicts

Name only declared outputs actually delivered in `outputs`. Report the returned `batchId`, revision and receipt, or the conflicts, warnings and next action. Continue unrelated work only within your current grant.

- `NEEDS_CONFIRMATION`: send the exact selection and fragment IDs to the listed coauthors. Each author confirms their own share with `group({action:"confirmChanges",selectionId,changeIds})`. Confirmation neither publishes nor grants write access. Recheck changed selections.
- Sync conflict: only the designated resolver or an eligible affected author may call `group({action:"resolve",resolution:"propose",conflictId,choice,replacement?})`. Choose `mainline`, `local` or `custom`. Affected authors use `resolution:"confirm"` with `decisionId`; only the designated resolver uses `resolution:"apply"` with that ID. Never bypass a real worktree conflict.
