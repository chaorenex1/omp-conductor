## Establish and update the team goal

`project({action:"view"})` distinguishes the overall `projectGoal`, exact native assignment `teamTask` and current effective `goal`. If the team goal is uncreated, use `project({action:"create",text:<your team's plan text>,source:"startup"})` with optional explicit user constraints. The recorded startup source is the actual `teamTask`; `text` describes the team's effective outcome, not an alleged user quote. On resume use the existing goal and revision. Apply outstanding user directions against that revision with `source:"feedback:<id>"`; do not apply superseded directions or turn advice into user constraints.

`project({action:"baseline"})` reads the fixed startup Git and worktree facts; it does not recapture a later checkout. If no usable Git baseline exists, report what is missing. Conductor does not create repositories or initial commits.

Keep effective user conditions distinct from team plans and native assignments. For a member-only change, keep `goalPlan.text` and unrelated conditions, constraints and exclusions unchanged. Check which attempts and evidence are stale before reassigning work; preserve valid evidence and notify affected members as needed. A paused or stopped team needs actual user control to resume; advice or a relayed proposal does not change that state.

Use `group` and `ticket` if useful for organizing related work, progress or references. Planning groups do not give experts a shared writable directory. A ticket's status or cancellation neither launches nor cancels a native job.

Honor recorded user direction and team controls. When native messaging to Main is available, report what you did about recorded feedback by appending `?progress` to the assigned Main address and using native `write` with `content:"Feedback progress #1,#2: ..."` and evidence for those IDs. A question is not progress.
