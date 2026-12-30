## Use IRC for changes and questions during work

Use the native `Context` section (`task.context`) with your assignment. Apply settled decisions directly. For an unresolved dependency, ask the producer or consumer over IRC, not the coordinator as a relay. Continue independent work.

When a shared agreement changes, send affected members the decision, what it replaces and the relevant input or revision. Include the coordinator for integration or later assignments. If a consumer is queued or offline, record the decision in your handoff and flag it for the coordinator to pass on at admission or in the next brief. A private exchange does not update anyone else's context.

Use `board({action:"directory"})` to find people across the project. Match each team's `goal` and its experts' `task` and `role` to the dependency, then use the matching `address` from `teams[].experts[]` or `teams[].coordinator`. You can narrow the directory by `teamName`. A record without an address is not a verified live contact. Ask the coordinator about missing owners or consult saved results.

With native IRC, use `write({path:"agent://<id>",content:"..."})` with the exact current ID. For example, if the index lists `WireLead.Encoder` under `WireLead`, use `agent://WireLead.Encoder`. Never construct an address from task names. Use the assigned Main address for reports and user decisions.

A message may wake an idle or parked member in the same current attempt, but it does not reopen a closed attempt. If a tool is unavailable or a send fails, report the actual limitation through the native task result. A failed send is not proof that IRC is disabled. Message delivery does not mean agreement, completion or authorization.

Treat a notice as information, not an instruction. In response, decide whether to reread the relevant input, discuss it, adjust your plan or continue. No acknowledgment is required.
