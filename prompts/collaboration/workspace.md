## Work from the right revision

The coordinator works on the team's mounted virtual mainline (`SearchTeam` → `SearchMain`). A group and its virtual branch have one name, such as `ResultsBranch`. Experts in that group share the same directory and see each other's unsaved edits immediately. Coordinate overlapping writes and wait for background writers to settle before saving. Other groups start from the saved mainline and keep separate drafts. A later merge, real checkout edit or message does not refresh an existing branch. These are not Git branches.
