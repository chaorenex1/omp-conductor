Use `view` for the effective `goal` and `goalPlan`, or `history` for sourced versions. `historicalOriginal` is superseded startup text, not a current instruction. Experts can only use those two actions.

The coordinator can also use `baseline` to read the fixed startup Git facts or a first-time initialization proposal. To initialize, the launcher needs the user's explicit approval of the exact proposal digest; this tool does not accept approval.

Use `create` with the exact `original` text and `source:"startup"`, plus optional `constraints`, `exclusions` or `conditions`. Use `update` with the current `revision`, `text`, and `source:"feedback:<id>"` pointing to an actual unsuperseded user direction. Add constraints or exclusions with `constraints` or `exclusions`; remove only explicitly replaced items with `removeConstraints` or `removeExclusions`.
+
+Set `conditions:[{id,text,memberNames?}]` to add or replace conditions by ID. `memberNames` uses exact native task `name` values, not Agent names or IRC addresses; omit it for a condition that applies to everyone. On update, omit conditions you want to retain and use `removeConditions:[id]` only for explicitly superseded conditions. For a member-scoped update, pass the existing `goalPlan.text` unchanged and omit unrelated edits to constraints and exclusions. Attempts record the applicable condition revisions; a stale attempt is not evidence of coverage for the current conditions.

Use `complete` with the current `revision` to record completion of that version. A new version does not inherit completion. This tool does not publish files, inspect a final Git diff or make or verify a Git commit.
