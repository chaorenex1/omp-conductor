// Set OMP_CONDUCTOR_LIVE=1. Requires a built workspace provider and WinFsp Core, FUSE3, or macFUSE.
// bun tests/p2-live.ts <scenario> [evidence-root] [isolated|local]
import { strict as assert } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Evidence, Fixture } from './p0-driver.ts';
import { external, externalControls } from './p1-live-external.ts';
import { pagination } from './p1-live-pagination.ts';
import { panelNavigation } from './p1-live-pty.ts';
import { finishNet, finishWithoutCommit } from './p2-live-finish.ts';

const windows = process.platform === 'win32';
const posix = process.platform === 'linux' || process.platform === 'darwin';
const scenarios = {
  pagination, mixed: external, 'external-controls': externalControls, pty: panelNavigation,
  clean: (f: Fixture) => finishNet(f, 'clean'),
  'no-change': (f: Fixture) => finishNet(f, 'no-change'),
  'no-work': (f: Fixture) => finishNet(f, 'no-work'),
  overlap: (f: Fixture) => finishNet(f, 'overlap'),
  'mixed-commit': (f: Fixture) => finishNet(f, 'mixed-commit'),
  'user-only': (f: Fixture) => finishNet(f, 'user-only'),
  'report-only': (f: Fixture) => finishNet(f, 'report-only'),
  'revised-commit-choice': (f: Fixture) => finishNet(f, 'revised-commit-choice'),
  'not-committed': finishWithoutCommit,
};
// The external-controls case exercises Windows-only disk guarantees.
export const p2Scenarios = Object.keys(scenarios).filter(scenario => windows || scenario !== 'external-controls');

export async function runP2Live(scenario: string, root: string, mode: Evidence['mode'], installedLauncher?: string) {
  assert(Object.hasOwn(scenarios, scenario), `Unknown P2 live scenario: ${scenario}`);
  assert(mode === 'isolated' || mode === 'local', `Unknown P2 execution mode: ${mode}`);
  const evidence = new Evidence(root, scenario, mode, installedLauncher);
  console.log(`P2 ${scenario} ${mode}: ${evidence.dir}`);
  const supported = (windows || posix) && (process.arch === 'x64' || (posix && process.arch === 'arm64'));
  const program = windows ? 'omp-workspace.exe' : 'omp-workspace';
  if (!supported || !p2Scenarios.includes(scenario) ||
      (!installedLauncher && !existsSync(resolve(import.meta.dir, '../native/workspace/build', program)))) {
    const reason = !supported || !p2Scenarios.includes(scenario)
      ? `No P2 ${scenario} case for ${process.platform}-${process.arch}.`
      : 'Build the native provider with bun run build:workspace and supply WinFsp Core, FUSE3, or macFUSE.';
    evidence.saveStatus('not-executed', reason);
    throw Error(reason);
  }
  const fixture = new Fixture(evidence, { dirty: false, isolated: mode === 'isolated' });
  try {
    await scenarios[scenario as keyof typeof scenarios](fixture);
    if (installedLauncher) {
      const board = JSON.parse(readFileSync(join(evidence.dir, 'board.json'), 'utf8')) as { workspace?: { mode?: string }; mode?: string }[];
      const statuses = board.flatMap(row => {
        const mode = row.workspace?.mode ?? row.mode;
        return mode ? [mode] : [];
      });
      assert(statuses.length > 0, 'No workspace mode was observed for the installed launcher');
      assert(statuses.every(actual => actual === mode), `Installed launcher ran with mode(s) ${statuses.join(', ')}, expected ${mode}`);
    }
    evidence.saveStatus('observed', scenario === 'pagination'
      ? 'Failed and corrected worktree checks, native Git delivery, and committed-tree replay' : undefined);
    console.log(`P2 ${scenario} observed.`);
  } catch (error) {
    evidence.saveStatus('failed', error instanceof Error ? error.stack : String(error));
    throw error;
  } finally { fixture.clean(); }
}

if (import.meta.main) {
  assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Set OMP_CONDUCTOR_LIVE=1 to run native live scenarios.');
  await runP2Live(process.argv[2] ?? 'pagination', resolve(process.argv[3] ?? join(tmpdir(), 'omp-conductor-p2-evidence')),
    (process.argv[4] ?? 'isolated') as Evidence['mode']);
}
