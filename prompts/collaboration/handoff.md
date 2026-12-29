## Save or submit the expert's result

Choose when and what to hand off. Describe actual results, checks, inputs and blockers; judge quality by that evidence, not by the state of a plan or ticket.

- `handoff({outcome:"ready",paths?,summary,evidence?,opKey?})` saves selected changes on the expert branch only. Continue working when useful.
- `handoff({outcome:"submit",kind:"files",paths?,summary,evidence?,opKey?})` saves the selection and attempts to merge pending branch commits into the team mainline. Call it directly or after `ready`; `paths:[]` submits already saved commits without picking up current drafts. Omit `paths` to select all current changes.
- `handoff({outcome:"submit",kind:"report",summary,evidence?,opKey?})` and `handoff({outcome:"blocked",summary,evidence?,opKey?})` record a final report or obstacle, without changing files, losing drafts or merging already saved changes.

Read `disposition`, `save`, and `push` where returned. If the save succeeded but the merge did not, the saved work remains on the expert branch. Reuse the same `opKey` and payload to replay or continue the same request; use a new key for a corrected submission. A successful file submission updates only the team's virtual mainline. Nothing in `handoff` updates the real project or Git.

Experts: inspect branch operations before final submission if needed. Once your attempt closes, use `board_query({action:"receipt",attemptId,key})` with the handoff key to recover the result. Leave further branch queries to the coordinator.
