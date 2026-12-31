Provide a nonblank `summary`, optional `evidence` and optional `opKey`.

{{ fileSelection }}

Peers share the working directory. Coordinate before saving: `paths` selects files, not authors. A file submission includes the group's previously saved work, even if another expert saved it.

- `outcome:"ready"` saves selected changes on your group's branch only and keeps the attempt open. `no_change` creates no commit.
- `outcome:"submit",kind:"files"` saves the selection and attempts to merge **all pending saved commits** into the virtual mainline. No prior `ready` is required. `paths:[]` submits already saved work without current drafts.
- `outcome:"submit",kind:"report"` records a report. `outcome:"blocked"` records an obstacle without `kind`. Both close the attempt without saving or merging files and neither accepts `paths`.

Check `disposition`, `save` and `push`. A successful file submission closes the attempt. A conflict leaves the mainline unchanged and preserves the saved branch result. Inspect `push.conflicts` and coordinate corrections before resubmitting. For a receipt use `board_query` with the attempt ID and handoff key. No handoff writes the real worktree or changes Git.
