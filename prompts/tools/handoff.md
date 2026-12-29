Expert only. All outcomes take a nonblank `summary`, optional `evidence` (array of strings), and optional `opKey`.

- `outcome:"ready"` saves selected net changes to this expert branch, not the mainline. `disposition:"no_change"` means no new commit; the attempt stays open.
- `outcome:"submit",kind:"files"` saves selected net changes, then merges all pending saved branch commits into the team mainline. No prior `ready` is required. Omit `paths` to save all current changes or pass relative `paths` to save a subset; `paths:[]` adds no draft changes to the submission. `paths` selects the save, not a filter on previously saved pending commits.
- `outcome:"submit",kind:"report"` records a report; `outcome:"blocked"` records a blocker without `kind`. Either closes the attempt. Neither accepts `paths` or saves or merges pending files.

Read `disposition` and the `save` and `push` results. A successful final file submission closes the attempt; a conflict preserves the saved branch work and does not partially merge the push. Consult the returned conflict evidence and the branch conflict page, adjust the branch, then use a new key for the changed submission. Use the same `opKey` and payload to replay a settled request or continue a pending one; use `board_query({action:"receipt",attemptId,key})` to inspect the record. No handoff writes the real worktree or changes Git.
