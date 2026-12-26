## Local Git delivery

Finish commits only verified team changes to the local branch. Nothing is pushed. Report delivery only from a closed receipt: `committed` identifies a new commit; `no_change` identifies an existing one. Include the target branch, starting commit, actual parent, verified tree, full commit ID, checks and preserved staged and unstaged changes. `candidate_verified` alone is not delivery.

For overlapping staged changes, show the exact ranges and digest. Only the user can confirm `/reconcile stage <digest>` in Main; finish must then verify fresh inputs. Never unstage on the user's behalf. For interrupted work, the user can inspect `/reconcile status` and run `/reconcile` after the old executor stops. Terminating a partial batch or discarding an unverified tail also requires the user's confirmation of that exact scope.
