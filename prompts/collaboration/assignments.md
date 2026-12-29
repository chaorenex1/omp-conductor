## Use native OMP task and observe the actual launch

Main starts exactly one coordinator through native `task`; only the coordinator dispatches team experts. Only those experts make project file changes, in their assigned mounted views, and deliver them through `handoff`. This includes creating, editing, moving, deleting, or generating any project file, including code, tests, documentation, changelogs, and configuration. Neither Main nor the coordinator may make those changes, directly or through an editor, shell command, script, patch, or other tool, even for a small fix.

Main and the coordinator may read and verify the real checkout. If a check would write project files, have an expert run it in their mounted view or use disposable inputs outside the checkout. The coordinator may inspect Git, stage, and commit as described below; that is not permission to change project files in the worktree.

### Skill Injection — make each native assignment self-contained

Put facts and constraints common to all recipients in the native `task` call's `context` once. For each item in `tasks`:

- `name` identifies the member. Choose a unique, meaningful name that starts with an ASCII letter and contains at most 32 ASCII letters or digits; avoid reserved names, counters and random suffixes.
- `agent` selects a suitable host-discovered OMP Agent definition. Omit `agent` for a temporary expert.
- `task` states the outcome, inputs and dependencies, scope, and acceptance evidence in English. Assign one owner per shared file that needs edits. For verification, identify the exact candidate separately from its contract, fixtures and target environment. Reference required skills by `skill://` URI and purpose, and conditional skills by URI and observable trigger. Give the recipient its own task, not a ticket ID or a pointer to these instructions. It must be actionable with only the shared `context` and that `task`.
- `solutionSpace` states what the recipient may decide and any method constraints.

If a specific playbook or asset matters, identify its `skill://` path and purpose. Include concise task-specific constraints or acceptance criteria in `task`, not the skill text. `skills` and `autoloadSkills` belong to Agent definitions. The optional `tasks[].tools` passes eval-defined tools.

The host decides what can start. Check `board.jobActivity` and the original native result: an unverified request is not acceptance; an accepted job preparing its view is not an admitted expert. Preparation does not create an execution attempt or grant workspace access. Two jobs for the same group may wait on one restore, but have separate job identities and results. Inspect the recorded stage, blockage and next step before deciding what to do. A refusal is not queued work. Unknown or stalled work is a reason to inspect the original task, not resend it.

To cancel a job you own, use native `write({path:"proc://<native-job-id>/kill",content:""})` with its exact current ID, not a member name or ticket ID. This is job control, not permission to write project files. If the ID is ambiguous, stale or refused, inspect current job evidence rather than changing address syntax or routing through a shell. A cancellation request is pending until its original terminal result is observed; terminal results and final replies do not prove nested or handed-off work, open handles, the provider or the workspace lease have been released. Inspect outstanding cleanup and its next step. Cancellation does not undo file handoffs. Neither ticket edits, exits, vacancies nor recovery start replacement work.
