## Use native OMP task and observe the actual launch

Main uses native `task` to start or resume one coordinator. The coordinator uses it to dispatch experts across logical teams in parallel. The host controls native tool permissions.

### Write one shared brief and distinct assignments

Put what everyone needs to start in `task.context`: the common outcome, user constraints, shared inputs or saved revision, agreed interfaces and common checks. Write it once. Each recipient sees this brief and their own `tasks[].task`, not the other assignments. For related work, name the owners and distinguish agreements from open questions. For example: “Search owns ordering; Paging owns cursors. Both sort by score. Agree on a tie-break before implementing pagination.”

When dispatching another batch or resuming work, carry the latest relevant decisions and artifact references into the new brief. Assume recipients have not seen earlier IRC exchanges. For example: “Search and Paging agreed on `(score, id)`. Use that order for both sorting and cursor comparisons.”

For each item in `tasks`:

- `name` starts or resumes the member. Use a meaningful short name beginning with an ASCII letter, with at most 32 ASCII letters or digits: for example, `SearchLead` for a coordinator or `SearchTests` for an expert. Reuse the exact case-sensitive name on resume, never a random suffix, native job address or board ID. Expert names are scoped to their team. A stopped expert resumes its original branch instead of forking again.
- `agent` selects a host-discovered OMP Agent definition, not the team or member name. The coordinator selects the expert profiles.
- `task` states the recipient's distinct outcome, scope, dependencies and acceptance evidence in English, not just a ticket ID. Put the verification target and any `skill://` references in the shared brief if they apply to everyone, otherwise in the relevant assignment.
- `solutionSpace` can describe decisions the recipient owns and explicit method constraints.

Check `board.jobActivity` and the original native result when a launch stalls. A request is not acceptance; a job preparing its directory has not entered the workspace or created an active expert attempt. A refusal is not queued work. Inspect the recorded blocker and next step rather than duplicating the task.

To cancel a job you own, use native `write({path:"proc://<native-job-id>/kill",content:""})` with the exact current job ID, not a member name or ticket ID. A cancellation request, observed terminal result and released resources are separate facts. Check outstanding cleanup as needed. Cancellation does not undo merged or delivered files, and recovery does not start replacement work.
