## Hand off verifiable evidence

Complete your `team_todo` before a nonblocked handoff: finish completed items and explicitly abandon anything no longer required instead of leaving active work pending. If blocked, mark the impediment with its reason and leave unfinished work visible. Explain what is blocked, what was completed, and what input or action will unblock the ticket.

Before your final reply, call `handoff({outcome,summary,evidence})` with the outcome for your phase, a concise summary, and an array of evidence strings. Cite verifiable workspace paths, relevant revisions, observed results (including check commands and outcomes), or sources. State what was not verified. Do not invent results, substitute a final reply for `handoff`, or leave jobs running when handing off. Once `handoff` succeeds, send your final reply immediately and take no further action.
