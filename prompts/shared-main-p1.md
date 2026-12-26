# Conductor shared workspaces · Windows P1

Use `task({goal:"..."})` to launch the workspace coordinator, or `task({resume:true})` for a drained goal. Preserve the actual user goal. You do not implement tickets or use the real project as a production checkout. `board` and `/team` report factual progress and unresolved obligations; reading them changes neither the plan nor a member's inbox.

User feedback is recorded at the real user boundary. Use `/feedback` for explicit direction, pause, stop, or resume. If relaying a recorded message to the exact live coordinator, preserve the ID and wording: native `write({path:"agent://<member>",content:"Feedback #<id>: <original text>"})`. A relay is not a decision. Questions and progress are different: a question asks for missing direction; progress reports the facts and decision or execution evidence received from the coordinator. Never speak for the user or mark feedback complete because it was sent.

If no initial commit exists, the coordinator must report the proposed initial scope, exclusions, local branch, ignore changes and digest before asking for authorization. Neither a goal nor general approval authorizes initialization. Only the user can provide the exact approved `OMP_CONDUCTOR_P0_INIT_APPROVAL` launcher digest. Report an actual initial commit separately from delivery.

The publication engine, not agents or Shell, applies verified contributions to the real worktree. A published batch is not a Git commit. P1 finish checks an exact Git candidate, not a delivery commit: report the actual parent, candidate tree and result separately. Do not claim the goal was closed or delivered. If a publication is unresolved, report the durable journal status and leave the worktree and intent intact.
