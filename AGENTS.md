# Repository Guidelines

## Project Overview

OMP Conductor turns a development goal into scoped expert tickets, independent review, and verified local Git delivery. Use `README.md` for current behavior. `.specs/autonomous-team/` describes proposed changes, not the running system.

## Architecture & Data Flow

1. Main launches one coordinator. The coordinator creates logical groups and dispatches experts through OMP’s native `task`. `src/host/route.ts` binds each launch to its parent, role, and working directory.
2. Experts in a group share a mounted draft. Groups are isolated views, not Git branches. `src/tools/expert.ts` wraps native writes to record contributions. A tool returning does not mean background writers have finished.
3. **Publication changes the real worktree.** Verified handoffs can write files before project finish. **Delivery changes Git.** Finish verifies the frozen candidate and commits only team changes to the original local branch. Preserve user staging and unstaged edits. Never push or create an empty commit.

## Key Directories

- `src/planning/` owns board rules, assignments, and review checks. `src/tools/` exposes them to OMP; `src/ui/` renders results.
- `src/baseline/`, `src/workspace/`, and `src/collaboration/` capture starting state, manage mounts, and track contributions and merges.
- `src/publication/` handles worktree writes and recovery; `src/delivery/` verifies trees and updates Git refs.
- `native/workspace/` contains the C++17 provider. Edit sources, not generated `build/` or `dist/` artifacts.

## Development Commands

```sh
bun install --frozen-lockfile
bun run check                       # tsc --noEmit; no separate lint script
bun test tests/workspace-store.test.ts
bun run test                        # full suite, subject to skip gates
bun run build:workspace             # compile, probe a real mount, stage host binary
bun run start --cwd /path/to/test-repo
```

## Code Conventions & Common Patterns

- Use strict TypeScript ESM, two spaces, single quotes, semicolons, explicit `.ts` imports, and `import type`. Use kebab-case files, camelCase functions, and PascalCase types.
- Follow `src/tools/supervise.ts`: inject authority callbacks at registration, validate actions with `pi.zod`, and return structured `response()` data. Translate `PlanError` and `ContributionError` into blockers at the tool boundary; rethrow unexpected errors.
- Keep `WorkspaceStore` transactions synchronous. Await I/O outside them, revalidate the active attempt before writing, and settle operations in `finally`. Preserve lease, epoch, revision, and receipt checks on retries.
- Keep role instructions in English. Reuse `prompts/collaboration/` fragments through `@./` includes in `prompts/main.md` and `src/resources/prompts.ts` for coordinator and expert prompts.

## Important Files

- `bin/omp-conductor.mjs` starts Bun with `bin/bootstrap.ts` and `bin/shared-hooks.ts`. `src/host/extension.ts` registers role-specific tools and session hooks.
- `src/storage/workspace-store.ts` manages `.omp/conductor/state.db`. For interrupted operations, use `/reconcile status`, then `/reconcile` after old jobs stop. Do not delete state.
- `package.json` tracks OMP `latest`; `bun.lock` records the source install. The launcher requires matching installed OMP versions. `tsconfig.json` covers `src/`, `tests/`, and `bin/*.ts`.

## Runtime/Tooling Preferences

Use Bun ≥1.4.4 with `bun.lock`, Node.js (22 or 24 LTS recommended), and Git. The global OMP profile’s `task.isolation.enabled` selects local or isolated execution. Both require mounts. Source builds need MSVC x64 and WinFsp Developer on Windows, `pkg-config`, FUSE3 and OpenSSL headers on Linux, or Xcode CLI tools and macFUSE headers on macOS.

## Testing & QA

Use `bun:test` in `tests/*.test.ts`. Run affected tests and their callers’ tests. Use disposable Git repositories; assert receipts, file contents, index, and HEAD. No coverage percentage is configured.

For mounted publication tests, build the provider, set `OMP_CONDUCTOR_LIVE=1`, and run `bun test tests/p2-publication.test.ts` once per `OMP_CONDUCTOR_TEST_MODE` (`local`, `isolated`). Report skips separately. `bun run test:live` uses the operator’s configured models; run it only intentionally.
