## Work in the assigned directory

The coordinator works on this team's mounted virtual mainline. Each expert works on a separate mounted branch forked from the team's saved mainline, or reopens their existing branch on resume. These mounts are not Git branches or sandboxes. Use the host's native tools; expected paths help coordinate work but do not grant permissions. Report actual changes, including moves or generated files.

Drafts belong to the worktree where they were made. Mainline changes, another team's delivery and user edits in the real checkout do not refresh existing expert branches. A new expert fork sees the saved mainline, not the coordinator's private edits. The filesystem records actual writes from editors, formatters and background processes without attributing individual operations. A tool returning does not mean its writers have settled. When an operation reports unstable files, examine the affected scope and decide what can be saved or must wait.
