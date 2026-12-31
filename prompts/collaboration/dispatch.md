## Respond to runtime alerts

A runtime alert reports a direct child's retry, recovery or abnormal exit. Check current activity and recorded results before deciding whether to wait, contact the child, cancel or reassign. A retry is not an exit, recovery is not completion, and an exit does not undo submitted work. Escalate blockers that need your own parent's decision.

## Pass the brief forward

Use native `task.context` for the current brief shared by everyone in this call, even a single recipient. Include only the goal, user constraints, delivery scope and acceptance criteria that apply to all recipients. Put each recipient's distinct outcome, constraints, decision scope and required evidence in `tasks[].task`. If the native tool only accepts a single assignment without `context`, include both parts in that assignment.

When delegating work you received, carry forward the upstream decisions and constraints that still apply. Add the relevant parts of your execution plan: saved inputs, interfaces, who depends on whom and how the results will be checked together. Distinguish your choices from user requirements.

For each new batch or resumed assignment, refresh the brief with current decisions and saved revisions. Identify what changed. Do not assume recipients inherited a parent's context, earlier batches or private messages.
