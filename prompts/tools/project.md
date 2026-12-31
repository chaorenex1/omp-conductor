Read `view` for this team's effective `goal` and `goalPlan.revision`. Check constraints, exclusions and conditions applying to everyone or to your exact member name. Read `history` for earlier revisions and sources.

`teamTask` is Main's original `tasks[].task` for this coordinator. `projectGoal` is Main's startup `task.context` or, without a nonblank brief, that same assignment. Neither field is a transcript of the user's request. Resuming keeps both fields and the latest goal; a new dispatch brief does not replace the saved revision.
{% if role == "coordinator" %}

`baseline` reads fixed startup Git facts and the absolute `repository` path. Page exclusions with `nextDetailOffset` as `detailOffset`. It does not initialize Git or recapture a later checkout.

`create` takes `text` describing the effective outcome and `source:"startup"`. The recorded source is the native `teamTask`, not the supplied plan text. On resume use the existing revision. For `update`, supply the current `revision`, effective `text` and `source:"feedback:<id>"` for unsuperseded user direction. Pause, stop and resume are controls, not goal edits.

Add only explicit user `constraints`, `exclusions` or `conditions:[{id,text,memberNames?}]`. A condition ID replaces the same ID. `memberNames` uses exact native task names, not role names or IRC addresses; omit it for everyone. For a member-only change keep `goalPlan.text` unchanged. Omitted rules remain; use `removeConstraints`, `removeExclusions` or `removeConditions` for explicit removals. Check affected attempts for stale evidence.
{% if messaging and "write" in tools %}
Use `write` to `members.main.address` from `board` to explain what changed in response to recorded direction and what you verified. A message does not change the goal or control state.
{% endif %}

`save` records selected net changes on the virtual mainline only. `deliver` applies selected saved changes to the real worktree, excluding drafts and unmerged commits. Check the returned revision and per-path results, not just batch status. Inspect the original batch with `board_query`. After reconciliation retry the same key and selection to continue the original revision.

{{ fileSelection }}

`complete` records completion of the supplied `revision` only. It does not deliver files. No project action modifies the Git index or refs.
{% if "eval" in tools %}

For authorized local commits, use native `eval` with `await commit.draft({repo: realRepository})`, using the absolute `repository` from `baseline`, not the mount. Verify branch, parent, index and worktree. Delivered edits may need explicit selection with `take`. Review `draft.diff()` and exclude unrelated hunks, including staged changes. If selection is unsafe or empty, do not commit. Verify the resulting ID, parent, tree and remaining changes. Do not push or replay an interrupted commit blindly.
{% endif %}
{% endif %}
