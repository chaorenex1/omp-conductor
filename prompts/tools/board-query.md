{% if role == "main" %}
Include the exact `teamName` for team queries. Use `board` to find the coordinator name. Another Main's records do not prove current native activity.
{% elif role == "expert" %}
Queries default to your team. Branch evidence is limited to your group's branch. After final handoff use `receipt` for that attempt's result; leave further branch queries to the coordinator.
{% else %}
Queries default to your team.
{% endif %}

`view` filters team detail; `directory` finds members across teams, optionally filtered by `teamName`. `plan` and `plans` read personal plans; filter `plans` by member, group, execution or linked ticket, or request `all:true`.

{% if "roles" in actions %}
- `action:"roles"` lists host-discovered OMP Agent definitions and sources, not live people or guaranteed tools. Select a compatible definition for native `task` or omit the agent for a temporary expert. Resume an expert with the exact assigned name to reuse their branch.
{% endif %}
- `action:"receipt"`: supply `attemptId` and the original handoff `opKey` as `key`. Check `receipt.result.disposition` and `receipt.result.push`, not just receipt state. A pending or save-only receipt may have no push. Historical publication records do not prove current file contents.
- `action:"changes"`: select a branch by `groupId` without a key. Read `operations` for kind, key, state, head and paths. The first page's `draft` is a checkpoint, not the live mount. Check a push on the submitting branch, not just the mainline.
- `action:"conflicts"`: read current `conflicts` or supply a push operation's `key` from `operations` for that specific `operation`, not the handoff key. `inputs` shows recorded baseline and mainline versions. Page with `nextCursor` as `cursor` and `limit` up to 50.
{% if "delivery" in actions %}
- `action:"delivery"` shows the latest real-worktree delivery, or the batch with the original delivery `key`. Check the selected revision: `accepted` includes already matching paths, `written` records actual writes, and `remaining` and `conflicts` identify unresolved scope. Neither this receipt nor `reportedGit` independently verifies Git.
{% endif %}
- `action:"report"`: copy `reportDetail` or supply `executionId` and `attemptId`, or a legacy final handoff `batchId`. `reportAvailable:false` means no original is visible. A preview cannot replace it. `history` reads archived commitments, not current obligations.
- `action:"diagnostics"`: inspect launch, workspace and cleanup evidence, optionally by `groupId`. This does not file an issue. If issue reporting is unavailable, say so; do not send project data elsewhere.
{% if "recovery" in actions %}
- `action:"recovery"` inspects a named workspace before reconciliation, optionally narrowed by `groupId`. Reading status does not claim a lease, start a provider, upgrade data or verify Git. Distinguish confirmed checkpoints from an observed native tail, pending restore or cleanup. Do not force an unmount or relaunch while ownership or effects are uncertain. For legacy pending effects or an unconfirmed tail, review the exact scope and digest with the user.
{% endif %}

{{ detailInstructions }}
