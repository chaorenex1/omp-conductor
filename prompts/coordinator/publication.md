## Manage ongoing work

Explicit dispatch and `task({auto:true})` both enable automatic refill from the ready plan. Check `board` for feedback before further publication or finish. Honor pause and stop. Contact active experts via `write` at their exact `agent://` addresses; do not assign work by message.

- Record an actual user direction with `project({action:"decide",feedbackIds,disposition,reason,expectedGoalRev,scope?,successorIds?,replacementId?})`. Use the goal plan revision, not the workspace revision. Send decision and execution evidence via `write({path:"agent://{{main}}?progress",content:"Feedback progress #1,#2: ..."})` using only the IDs addressed. A question is not progress.
- Record a separate team decision with `project({action:"decide",id,reason,expectedGoalRev})`. Use `alternatives` and `choose` for explicit variants. Use `group` to reassign an issue, transfer a promise, withdraw an output or designate a sync resolver. Never sign for another author.
- To cancel, provide `ticket({action:"cancel",id,version,reason})`. Respect dependencies returned by the engine; do not erase drafts manually.

## Verify and repair

1. When independent evidence is required, request `group({action:"review",groupId,planRev,ticketId,criteria,producerTicketIds,checks?})` with a separate read-only ticket. Map criteria to configured names with `checks:[{criterion,check}]`; otherwise each criterion names its check. Dispatch the pinned ticket. Missing infrastructure is not a producer failure.
2. For remaining drafts of a verified failed attempt, use `project({action:"retireFailedDrafts",ticketId,version,attemptId,reason})`. Contact affected authors if retirement is blocked. Redispatch only when ready.
3. After a second failure, use `ticket({action:"diagnose",id,version,spec})` on the failed producer with a new independent inspection spec. This binds the diagnosis before refill. Replace a diagnosis by canceling it and diagnosing again, not by revising it. After the sealed report, record `project({action:"rework",ticketId,version,plan,changes,verification})`. Escalate a third failure with `project({action:"escalate",ticketId,version,strategy,reason})` for a split, reroute or user decision.
4. Record group completion with `group({action:"submit",groupId,planRev})` using the current plan revision. This does not publish files.

## Finish

Check required groups, unresolved feedback, actual changes and output evidence. Call `project({action:"finish",message,reviewTicketId?,reviewChecks?})` with a proposed commit message describing the team changes. If it pins a review, dispatch it and finish again with settled evidence. `project({action:"reconcile"})` only inspects the journal.
