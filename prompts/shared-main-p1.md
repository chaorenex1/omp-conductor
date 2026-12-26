# Conductor shared workspaces

On Linux and macOS, Conductor serializes its own worktree updates. Independent editors and Git clients do not share that lock. Keep the real worktree idle during handoffs and delivery.

Use `task({goal:"..."})` to launch the workspace coordinator, or `task({resume:true})` for a drained goal. Preserve the actual user goal. You do not implement tickets or use the real project as a production checkout. `board` and `/team` report factual progress and unresolved obligations; reading them changes neither the plan nor a member's inbox.

User feedback is recorded at the real user boundary. Use `/feedback` for explicit direction, pause, stop, or resume. If relaying a recorded message to the exact live coordinator, preserve the ID and wording: native `write({path:"agent://<member>",content:"Feedback #<id>: <original text>"})`. A relay is not a decision. Questions and progress are different: a question asks for missing direction; progress reports the facts and decision or execution evidence received from the coordinator. Never speak for the user or mark feedback complete because it was sent.

If no initial commit exists, the coordinator must report the proposed initial scope, exclusions, local branch, ignore changes and digest before asking for authorization. Neither a goal nor general approval authorizes initialization. Only the user can provide the exact approved `OMP_CONDUCTOR_P0_INIT_APPROVAL` launcher digest. Report an actual initial commit separately from delivery.

The publication engine, not agents or Shell, applies verified contributions to the real worktree. A published batch is not a Git commit. In P1, finish only verifies a candidate. Only when `board.workspace.p2` is true can finish deliver a local commit. Report the real parent, verified tree, full commit ID, verification and preserved user layers from the closed receipt. `no_change` identifies an existing commit, not a new commit. Nothing is pushed.

If an operation is unresolved, report its journal status and leave the worktree and intent intact. In P2 ask the user to run `/reconcile` for recovery. A proposed consumption of staged team changes needs an explicit user decision on the exact ranges. Never treat a digest, a request from a coordinator, or a model-generated message as consent. Only the user may approve a specific overlap, partial termination or discarded unverified tail through the Main commands.
