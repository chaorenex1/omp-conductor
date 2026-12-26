// Set OMP_CONDUCTOR_LIVE=1. Windows x64, WinFsp Core, and native/workspace/build.cmd required.
// bun tests/p1-live.ts <scenario> [evidence-root] [isolated|local]
import { strict as assert } from 'node:assert';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Evidence, Fixture } from './p0-driver.ts';
import { contention } from './p1-live-contention.ts';
import { external, externalControls } from './p1-live-external.ts';
import { lineage } from './p1-live-lineage.ts';
import { pagination, paginationWithdrawal } from './p1-live-pagination.ts';
import { panelNavigation } from './p1-live-pty.ts';
import { automaticPublication } from './p1-live-publication.ts';
import { crossGroupSync } from './p1-live-sync.ts';

if (import.meta.main) {
  assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Set OMP_CONDUCTOR_LIVE=1 to run native live scenarios.');
  const scenarios = { publication: automaticPublication, sync: crossGroupSync, pagination, withdrawal: paginationWithdrawal,
    lineage, contention, pty: panelNavigation, external, 'external-controls': externalControls };
  const scenario = process.argv[2] ?? 'publication';
  assert(Object.hasOwn(scenarios, scenario), `Unknown P1 live scenario: ${scenario}`);
  const run = scenarios[scenario as keyof typeof scenarios];
  const root = resolve(process.argv[3] ?? join(tmpdir(), 'omp-conductor-p1-evidence'));
  const mode = process.argv[4] ?? 'isolated';
  assert(mode === 'isolated' || mode === 'local', `Unknown P1 execution mode: ${mode}`);
  const evidence = new Evidence(root, scenario, mode);
  console.log(`P1 ${scenario} ${mode}: ${evidence.dir}`);
  if (process.platform !== 'win32' || process.arch !== 'x64' ||
      !existsSync(resolve(import.meta.dir, '../native/workspace/build/omp-workspace.exe'))) {
    const reason = 'P1 live acceptance needs Windows x64, WinFsp Core, and native/workspace/build.cmd.';
    evidence.saveStatus('not-executed', reason);
    throw Error(reason);
  }
  const fixture = new Fixture(evidence, {
    dirty: !['pagination', 'withdrawal', 'external', 'external-controls'].includes(scenario), isolated: mode === 'isolated',
  });
  try {
    await run(fixture).finally(() => fixture.clean());
    evidence.saveStatus('observed', scenario === 'pagination' ? 'T-A82 candidate review, real Git delivery and replay' : undefined);
    console.log(`P1 ${scenario} observed.`);
  } catch (error) {
    evidence.saveStatus('failed', error instanceof Error ? error.stack : String(error));
    throw error;
  }
}
