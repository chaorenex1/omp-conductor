// Opt-in real launcher evidence. Windows x64, WinFsp Core, and native/workspace/build.cmd required.
// bun tests/p2-live.ts <scenario> [evidence-root] [isolated|local]
import { strict as assert } from 'node:assert';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Evidence, Fixture } from './p0-driver.ts';
import { external, externalControls } from './p1-live-external.ts';
import { pagination } from './p1-live-pagination.ts';
import { panelNavigation } from './p1-live-pty.ts';
import { finishNet } from './p2-live-finish.ts';

if (import.meta.main) {
  const scenarios = {
    pagination, mixed: external, 'external-controls': externalControls, pty: panelNavigation,
    clean: (f: Fixture) => finishNet(f, 'clean'),
    'no-change': (f: Fixture) => finishNet(f, 'no-change'),
    overlap: (f: Fixture) => finishNet(f, 'overlap'),
  };
  const scenario = process.argv[2] ?? 'pagination';
  assert(Object.hasOwn(scenarios, scenario), `Unknown P2 live scenario: ${scenario}`);
  const mode = process.argv[4] ?? 'isolated';
  assert(mode === 'isolated' || mode === 'local', `Unknown P2 execution mode: ${mode}`);
  const evidence = new Evidence(resolve(process.argv[3] ?? join(tmpdir(), 'omp-conductor-p2-evidence')), scenario, mode);
  console.log(`P2 ${scenario} ${mode}: ${evidence.dir}`);
  if (process.platform !== 'win32' || process.arch !== 'x64' ||
      !existsSync(resolve(import.meta.dir, '../native/workspace/build/omp-workspace.exe'))) {
    const reason = 'P2 live acceptance needs Windows x64, WinFsp Core, and native/workspace/build.cmd.';
    evidence.saveStatus('not-executed', reason);
    throw Error(reason);
  }
  const fixture = new Fixture(evidence, { dirty: false, isolated: mode === 'isolated' });
  fixture.env.OMP_CONDUCTOR_P2 = '1';
  evidence.note('launcher-opt-in', { OMP_CONDUCTOR_P2: fixture.env.OMP_CONDUCTOR_P2 });
  try {
    await scenarios[scenario as keyof typeof scenarios](fixture).finally(() => fixture.clean());
    evidence.saveStatus('observed', scenario === 'pagination'
      ? 'T-A82 exact candidate review, real Git receipt and replay of the same requests from the actual tree' : undefined);
    console.log(`P2 ${scenario} observed.`);
  } catch (error) {
    evidence.saveStatus('failed', error instanceof Error ? error.stack : String(error));
    throw error;
  }
}
