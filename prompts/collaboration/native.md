## Use the assigned native worktree

Use the native tools with project-relative paths in the assigned worktree. Do not switch revisions, manage Git worktrees, or operate on the original project directory. Workers share their current group's worktree with other workers, not with other groups. A permitted production command must keep its actual changes, including any generated output, within the listed resources. Direct-write checks do not sandbox the shell. Leave teammates' files and changes alone, and stop any background work before handing off.

Reviewers and verifiers work in independent checkouts of the assigned `revision`: review the frozen submission or verify the integration candidate, respectively. Do not modify the checked-out tree or substitute a different revision. Include the assigned revision and observed evidence in the handoff.
