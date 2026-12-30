## Use native OMP task and observe the actual launch

Main uses native `task` to start or resume one coordinator. The coordinator uses it to dispatch experts across logical teams in parallel. The host controls native tool permissions.

### Write one shared brief and distinct assignments

`task.context` reaches every recipient of this call, not their future teammates. Each sees only their own `tasks[].task`. Carry forward the relevant goal, constraints, saved inputs and common checks. Put facts needed by more than one owner in the brief, not in a private assignment or a series of IRC messages.

For related work, make the brief a map of who produces what for whom. State the actual interface, units, ordering or failure behavior consumers can rely on, and name who will settle each open question. A list of documents and process rules alone is not enough. For example: “Search returns rows in descending score order. Paging consumes those rows; Search and Paging must settle ties before encoding cursors. SearchQA checks for skipped rows on the merged revision.”

For a later batch or resume, include the latest relevant decisions and saved references, not the old discussion. For example: “Search and Paging settled on score descending, then ID ascending. Use both fields for cursors; see the saved comparator in `search.ts`.” Do not assume recipients saw earlier briefs or IRC.

For each item in `tasks`:

- `name` starts or resumes the member. Use a meaningful short name beginning with an ASCII letter, with at most 32 ASCII letters or digits: for example, `SearchLead` for a coordinator or `SearchTests` for an expert. Reuse the exact case-sensitive name on resume, never a random suffix, native job address or board ID. Expert names are scoped to their team. A stopped expert resumes its original branch instead of forking again.
- `agent` selects a host-discovered OMP Agent definition, not the team or member name. The coordinator selects the expert profiles.
- `task` states the recipient's distinct outcome, scope, dependencies and acceptance evidence in English, not just a ticket ID. Put the verification target and any `skill://` references in the shared brief if they apply to everyone, otherwise in the relevant assignment.
- `solutionSpace` can describe decisions the recipient owns and explicit method constraints.

Check `board.jobActivity` and the original native result when a launch stalls. A request is not acceptance; a job preparing its directory has not entered the workspace or created an active expert attempt. A refusal is not queued work. Inspect the recorded blocker and next step rather than duplicating the task.

To cancel a job you own, use native `write({path:"proc://<native-job-id>/kill",content:""})` with the exact current job ID, not a member name or ticket ID. A cancellation request, observed terminal result and released resources are separate facts. Check outstanding cleanup as needed. Cancellation does not undo merged or delivered files, and recovery does not start replacement work.
