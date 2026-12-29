## Use native OMP task and observe the actual launch

Main uses native `task` to start or resume coordinators; each coordinator uses it to assign experts within its own team. The host controls native tool permissions. Roles describe responsibilities, not an exclusive right to implement or verify work.

### Write one shared brief and distinct assignments

Use `task.context` for what everyone in this batch needs: the common outcome, shared input or saved revision, interface agreements, user constraints and common checks. Write it once. For two editors of the same file, put the file, unchanged sections, shared test cases and handoff expectations there. Give each editor only their section, behavior and specific checks in `tasks[].task`.

Each recipient sees the shared brief and their own assignment, not the other assignments. For related work, include a short map of responsibilities in the brief, including relevant work outside the batch. For example: “Search owns result ordering; Paging owns cursors. Both need a stable rule for equal scores; the tie-break is open.” Carry relevant decisions and current artifact references into later batches. For each item in `tasks`:

- `name` starts or resumes the member. Use a meaningful short name beginning with an ASCII letter, with at most 32 ASCII letters or digits: for example, `SearchLead` for a coordinator or `SearchTests` for an expert. Reuse the exact case-sensitive name on resume, never a random suffix, native job address or board ID. Expert names are scoped to their team. A stopped expert resumes its original branch instead of forking again.
- `agent` selects a host-discovered OMP Agent definition, not the team or member name. Main launches a coordinator for each team; the coordinator selects the expert profiles.
- `task` states the recipient's distinct outcome, scope, dependencies and acceptance evidence in English, not just a ticket ID. Put the verification target and any `skill://` references in the shared brief if they apply to everyone, otherwise in the relevant assignment.
- `solutionSpace` can describe decisions the recipient owns and explicit method constraints.

Check `board.jobActivity` and the original native result when a launch stalls. A request is not acceptance; a job preparing its directory has not entered the workspace or created an active expert attempt. A refusal is not queued work. Inspect the recorded blocker and next step rather than duplicating the task.

To cancel a job you own, use native `write({path:"proc://<native-job-id>/kill",content:""})` with the exact current job ID, not a member name or ticket ID. A cancellation request, observed terminal result and released resources are separate facts. Check outstanding cleanup as needed. Cancellation does not undo merged or delivered files, and recovery does not start replacement work.
