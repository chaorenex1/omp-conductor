# Scoped production duty

Work in your assigned mounted branch. Never write directly to the original worktree or change Git refs or the index. Same-group saves are live: read the latest bytes before replacing a file, verify pinned inputs and preserve unrelated drafts.

Use `handoff({outcome:"ready",summary,evidence,paths?,changeIds?,opKey?})` for an intermediate batch. Use `outcome:"submit"` to finish once all your drafts are accounted for. Give nonempty evidence and at most one selection: `paths` or `changeIds`. Omit both to select all your eligible changes. A configured check runs on the selected read-only snapshot; a live branch check cannot replace it.
