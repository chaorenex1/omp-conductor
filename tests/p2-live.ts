// Opt-in real launcher evidence. Requires a built workspace provider and WinFsp Core, FUSE3, or macFUSE.
// bun tests/p2-live.ts <scenario> [evidence-root] [isolated|local]
import { strict as assert } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Evidence, Fixture } from './p0-driver.ts';
import { external, externalControls } from './p1-live-external.ts';
import { pagination } from './p1-live-pagination.ts';
import { panelNavigation } from './p1-live-pty.ts';
import { finishNet } from './p2-live-finish.ts';

const windows = process.platform === 'win32';
const posix = process.platform === 'linux' || process.platform === 'darwin';
const scenarios = {
  pagination, mixed: external, 'external-controls': externalControls, pty: panelNavigation,
  clean: (f: Fixture) => finishNet(f, 'clean'),
  'no-change': (f: Fixture) => finishNet(f, 'no-change'),
  overlap: (f: Fixture) => finishNet(f, 'overlap'),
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
  const fixture = new Fixture(evidence, { dirty: false, isolated: mode === 'isolated', launcherDefaults: !!installedLauncher });
  fixture.env.OMP_CONDUCTOR_P2 = '1';
  const phaseFlags = Object.keys(fixture.launchEnv()).filter(key => /^OMP_CONDUCTOR_P[012]$/.test(key));
  evidence.note('launcher-phase', { phaseFlags, installed: !!installedLauncher });
  try {
    if (installedLauncher) assert.deepEqual(phaseFlags, []);
    await scenarios[scenario as keyof typeof scenarios](fixture);
    if (installedLauncher) {
      const board = JSON.parse(readFileSync(join(evidence.dir, 'board.json'), 'utf8')) as { provider?: unknown; workspace?: { mode: string } }[];
      const statuses = board.flatMap(row => row.provider && row.workspace ? [row.workspace.mode] : []);
      assert(statuses.length > 0, 'No real project status was observed for the installed launcher');
      assert(statuses.every(actual => actual === mode), `Installed launcher ran with mode(s) ${statuses.join(', ')}, expected ${mode}`);
    }
    evidence.saveStatus('observed', scenario === 'pagination'
      ? 'T-A82 exact candidate review, real Git receipt and replay of the same requests from the actual tree' : undefined);
    console.log(`P2 ${scenario} observed.`);
  } catch (error) {
    evidence.saveStatus('failed', error instanceof Error ? error.stack : String(error));
    throw error;
  } finally { fixture.clean(); }
}

if (import.meta.main) {
  await runP2Live(process.argv[2] ?? 'pagination', resolve(process.argv[3] ?? join(tmpdir(), 'omp-conductor-p2-evidence')),
    (process.argv[4] ?? 'isolated') as Evidence['mode']);
}
