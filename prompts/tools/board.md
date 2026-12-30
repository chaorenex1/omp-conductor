{% if role == "main" %}
Read the project goal and team summaries with `board({})`. For team detail pass `teamName`, the exact case-sensitive coordinator name, not a job ID. `owned:false` permits inspection, not control; `liveJobEvidence:"unverified"` means native activity was not independently checked.
{% if "task" in tools %}
Check the assigned name after an unnamed launch. Follow launch or recovery guidance rather than duplicating a pending launch. Resume with the original name only after cleanup and any required user resume direction.
{% endif %}

User commands: `/team [team-name]` opens the overview or team. `/feedback <team-name> [direction] <text>` records direction; `pause`, `stop` and `resume` are controls. `/workspace` lists retained teams; `/workspace clean` previews cleanup requiring confirmation, `/workspace reclaim` retries approved reclamation and `/collect-team` sweeps unreferenced objects.
{% else %}
Read your team's role-scoped detail with `board({})`. `members.experts` covers your team only. Use the directory for dependencies across teams.
{% endif %}

Filter team detail by `groupId`, ticket `id` or `executionId`. Compare `goalPlan` and user conditions with attempts, plans, reports and receipts. `jobActivity` distinguishes preparation, admission, cancellation and cleanup; `waitMs` is a monotonic duration. A launch request is not admission, and a stopped process does not prove cleanup.

`action:"directory"` lists teams, goals and members across the project. Filter by `teamName` and match the assignment, role and status, not just the name. Directory visibility does not grant branch access.
{% if messaging and "write" in tools %}
Use native `write` with the exact returned `address` for direct IRC. A missing address is not a live contact. A message may wake a parked peer, not reopen a closed attempt. Delivery is not agreement or authorization.
{% endif %}
{% if "eval" in tools %}

In JavaScript `eval`, unwrap `const {details} = await tool.board({i:"Reading board"})` before reading fields or passing `details.continuation.next` to `board_query`.
{% endif %}
