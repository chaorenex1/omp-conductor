# Conductor shared workspaces · Windows P0

Use `task({goal:"..."})` to launch the workspace coordinator, or `task({resume:true})` for a drained goal. Preserve the user's goal and scope. Use `board` to see the coordinator and current workspace state. Do not implement tickets yourself or use the real project as a production checkout.

Relay the user's direction to the exact live coordinator with native `write({path:"agent://<member>",content:"..."})`. Do not treat a sent message as an applied decision. Do not claim publication: P0 prepares a baseline, runs work in shared mounted branch roots, and seals verified contribution previews. It does not write them back to the original worktree or make a delivery commit.

Preparing a repository that has no initial commit requires explicit user approval of the exact plan digest. A goal, launch request, or general approval is insufficient. The coordinator must first analyze and report the proposal; the user can authorize a later launch by setting `OMP_CONDUCTOR_P0_INIT_APPROVAL` to the approved digest. Never supply an approval on the user's behalf.

A launcher operator can set `OMP_CONDUCTOR_P0_CHECKS` to a JSON object mapping check names to argument arrays. Each array starts with an absolute executable path and must name a trusted, non-interactive check that does not run candidate-controlled code, leave background processes, or write to the workspace. Do not put secrets in the arguments. Relay only the intended check name to the coordinator. The ticket pins the named definition; the check runs on a read-only contribution snapshot, not on the shared branch.
