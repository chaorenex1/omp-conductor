import { strict as assert } from 'node:assert';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { release } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { protocol } from '../bin/workspace-component.mjs';
import { currentGoalFormat } from '../src/storage/control-db.ts';
import { checkout, requireOutside, sha256, type InstalledPackage, type PackageProof } from './team-acceptance-install.ts';
import { teamAcceptanceCases, type LegacyFormat } from './team-acceptance-plan.ts';

export type AcceptanceRun = { root: string; nativeCache: string; origin?: { path: string; sha256: string };
  rounds: number; requested: string[]; install: InstalledPackage; proof: PackageProof; legacy: Partial<Record<LegacyFormat, InstalledPackage>> };
type Cell = { scenario: string; platform: string; arch: string | null; mount: string; round: number;
  source: 'fixed-input' | 'real-model'; status: 'passed' | 'failed' | 'skipped' | 'not-executed';
  reason?: string; evidence?: string; elapsedMs?: number; longestWait?: { label: string; elapsedMs: number } };

if (import.meta.main) {
  assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Use the opted-in acceptance CLI');
  const input = await Bun.stdin.json() as AcceptanceRun;
  const protectedDirs = [checkout, dirname(dirname(input.install.pkgDir))];
  assert(basename(input.nativeCache).startsWith('conductor-team-natives-') &&
    realpathSync.native(requireOutside(input.nativeCache, protectedDirs)) === process.env.PI_NATIVES_DIR,
    'The acceptance worker needs its own native cache before loading OMP');
  await run(input);
}

export async function run(config: AcceptanceRun) {
  // Delay the native imports until after validating the worker's disposable addon cache.
  const [{ runInstalledTeamCase }, { readModelRoute }] = await Promise.all([import('./autonomous-team.live.ts'), import('./autonomous-team-model.ts')]);
  const { root, install, proof, legacy, origin } = config;
  const requested = new Set(config.requested);
  const route = teamAcceptanceCases.some(c => requested.has(c.id) && c.source === 'real-model') ? readModelRoute() : undefined;
  const platforms = { win32: 'winfsp', linux: 'fuse3', darwin: 'macfuse' } as const;
  const cells: Cell[] = [];
  for (const scenario of teamAcceptanceCases) for (const [platform, mount] of Object.entries(platforms)) {
    for (let round = 1; round <= config.rounds; round++) {
      const local = platform === process.platform;
      const reason = !local ? 'Platform not used.' : !requested.has(scenario.id) ? 'Scenario or input source not selected.' : undefined;
      const item: Cell = { scenario: scenario.id, source: scenario.source, platform, mount, round,
        arch: local ? process.arch : null, status: 'not-executed', reason };
      cells.push(item);
      if (reason) continue;
      const unavailable = scenario.source === 'real-model' && !route ? 'No opted-in loopback model URL and model ID.' :
        scenario.id === 'team-original' && !origin ? 'Missing authenticated TEAM_ORIGINS export.' :
        'format' in scenario && !legacy[scenario.format] ? `Missing OMP_CONDUCTOR_FORMAT${scenario.format}_LAUNCHER.` : undefined;
      if (unavailable) {
        Object.assign(item, { status: 'skipped', reason: unavailable });
      } else {
        try {
          if (scenario.id === 'team-original') assert.equal(sha256(readFileSync(origin!.path)), origin!.sha256, 'The operator archive changed');
          const result = await runInstalledTeamCase(join(root, `round-${round}`), install, scenario, {
            route, archivedOriginal: origin?.path, previous: 'format' in scenario ? legacy[scenario.format] : undefined,
          });
          if (scenario.id === 'team-original') assert.equal(sha256(readFileSync(origin!.path)), origin!.sha256, 'The operator archive changed during verification');
          Object.assign(item, result, { evidence: relative(root, result.evidence) });
        } catch (error) {
          Object.assign(item, { status: 'failed', reason: error instanceof Error ? error.message : String(error) });
        }
      }
      console.log(`${item.status.toUpperCase()} ${item.platform} round ${item.round} ${item.scenario}${item.reason ? `: ${item.reason}` : ''}`);
    }
  }
  const selected = cells.filter(cell => cell.platform === process.platform && requested.has(cell.scenario));
  const status = selected.some(cell => cell.status === 'failed') ? 'failed' : selected.every(cell => cell.status === 'passed') ? 'passed' : 'incomplete';
  writeFileSync(join(root, 'matrix.json'), JSON.stringify({ schema: 2, status, package: proof,
    environment: { platform: process.platform, arch: process.arch, os: release(), bun: Bun.version, workspaceProtocol: protocol,
      expectedGoalFormat: currentGoalFormat, mountKind: 'directory' }, historicalArchiveSha256: origin?.sha256,
    bySource: Object.fromEntries(['fixed-input', 'real-model'].map(source => [source, Object.fromEntries(
      ['passed', 'failed', 'skipped', 'not-executed'].map(status => [status, cells.filter(cell => cell.source === source && cell.status === status).length]))])),
    cells,
  }, null, 2) + '\n');
  if (status === 'failed') process.exitCode = 1;
}
