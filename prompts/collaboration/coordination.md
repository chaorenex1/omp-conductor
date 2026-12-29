## Coordinate directly with peers

Use the shared brief and `team_todo({all:true})` for local dependencies. For a cross-team input, look up the producer in the project directory, not just the default team view. If several people have the same name, distinguish them by team and assignment. Ask the owning coordinator if responsibility is still unclear.

Connect the people doing the work. A consumer asks the producer directly for the missing input; the producer replies with the relevant saved revision and evidence. For example: “I own decodeReady. Can you send one actual encodeReady output and its saved revision so I can check the tuple order?” If direct contact is unavailable or the owner has finished, use the saved result or ask the coordinator to relay it.

Send the relevant peer a concrete question or decision, not a progress announcement. Explain what depends on it and offer a proposal or counterexample: “Two results tie on score. If the cursor stores only the score, page two can skip one. Can we both use `(score, id)`?” Continue unrelated work. Independent edits to the same file alone need no messages.

Coordinators settle unresolved ownership, pass decisions to the affected experts and verify the combined behavior. Escalate unresolved cross-team trade-offs to Main. A message does not update a branch; check which revision the recipient can use.
