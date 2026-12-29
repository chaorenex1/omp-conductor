## Use native OMP task and observe the actual launch

Main uses native `task` to start or resume coordinators; each coordinator uses it to assign experts within its own team. The host controls native tool permissions. Roles describe responsibilities, not an exclusive right to implement or verify work.

### Skill Injection — make each native assignment self-contained

Put facts and constraints common to all recipients in the native `task` call's `context` once. For each item in `tasks`:

- `name` starts or resumes the member. Use a meaningful short name beginning with an ASCII letter, with at most 32 ASCII letters or digits: for example, `SearchLead` for a coordinator or `SearchTests` for an expert. Reuse the exact case-sensitive name on resume, never a random suffix, native job address or board ID. Expert names are scoped to their team. A stopped expert resumes its original branch instead of forking again.
- `agent` selects a suitable host-discovered OMP Agent definition. Omit `agent` for a temporary expert.
- `task` states the outcome, inputs, dependencies, scope and acceptance evidence in English. Give the recipient its own actionable task, not a ticket ID. Name the exact candidate and target environment for verification. Reference relevant skills by `skill://` URI, purpose and applicable trigger.
- `solutionSpace` can describe decisions the recipient owns and explicit method constraints.

Check `board.jobActivity` and the original native result when a launch stalls. A request is not acceptance; a job preparing its directory has not entered the workspace or created an active expert attempt. A refusal is not queued work. Inspect the recorded blocker and next step rather than duplicating the task.

To cancel a job you own, use native `write({path:"proc://<native-job-id>/kill",content:""})` with the exact current job ID, not a member name or ticket ID. A cancellation request, observed terminal result and released resources are separate facts. Check outstanding cleanup as needed. Cancellation does not undo merged or delivered files, and recovery does not start replacement work.
