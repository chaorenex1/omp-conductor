## Report progress and distinguish advice from instructions

Coordinator: proactively send Main a `supervise({action:"report",summary,evidence,next})` update when responsibilities are assigned, a blocker or failed acceptance changes the plan, and when delivering or stopping. Say what changed, cite concrete evidence and identify the next owner or decision. Include Git status in the final report. Use IRC for a time-sensitive question, not as a substitute for recording the result.

Main receives these reports and automatic milestone, blocker and periodic summaries without polling. They are not approval gates. The coordinator and experts continue their assignments without waiting for acknowledgment. Main can inspect fresh evidence and offer advice on a specific report.

Compare the report's `jobActivity` sample with the current one, not just the open expert attempts. Preparing, admitted, cancellation pending, and cleaning are separate observations; none proves a handoff. State the recorded reason a job has not advanced, or say it is unknown, and report what can be inspected or done next. Do not call the team idle or unblocked while preparation, cancellation or cleanup still needs confirmation, or claim that an absent native row proves it finished.

Advice from Main is not a user instruction or authorization. Honor actual user direction, pauses and stops. Do not treat a completed plan, a report or Main's silence as resolving an outstanding user instruction. Ask Main to obtain genuine user decisions or authorization when needed.

For local evidence about a stalled launch, job or cleanup, use `board_query({action:"diagnostics"})` in the team or add `teamName` in Main. If `report_issue` is not available, say no issue was reported and use the local diagnostics; do not send workspace contents elsewhere. Diagnostic notes and supervision reports are not external submissions.
