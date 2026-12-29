import { strict as assert } from 'node:assert';
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { protocol } from '../bin/workspace-component.mjs';
import { currentGoalFormat } from '../src/storage/control-db.ts';
import type { InstalledTeamOutcome } from './autonomous-team.live.ts';
import { checkout, requireOutside, sha256, type InstalledPackage, type PackageProof } from './team-acceptance-install.ts';
import { teamAcceptanceCases, teamAcceptanceGroups } from './team-acceptance-plan.ts';

const modes = ['local', 'isolated'] as const;
const roles = ['baseline', 'candidate'] as const;
const platforms = ['win32', 'linux', 'darwin'] as const;
const backend = { win32: 'winfsp', linux: 'fuse3', darwin: 'macfuse' };
const unmeasured = [
  { area: '§17', workload: '20k, 100k and 1m paths; persisted hot-board thresholds at target scale' },
  { area: '§18', workload: '1, 10 and 100 logical draft groups; controlled branch amplification' },
  { area: '§18', workload: '8, 16 and 32 active experts; concentrated, spread and busy-group topologies at target load' },
  { area: '§18', workload: 'Dependency reinstall and mixed write workloads at target scale' },
  { area: '§19', workload: 'Controlled OS page-cache cold and warm comparisons' },
];

type Mode = typeof modes[number];
type Role = typeof roles[number];
type Status = 'passed' | 'verified-blocked' | 'failed' | 'skipped' | 'not-executed';
type Source = 'fixed-input' | 'real-model';
type Sample = { role: Role; archiveSha256: string; position: 1 | 2; status: Status; reason?: string; result: InstalledTeamOutcome };
type Cell = { scenario: string; source: Source; platform: string; arch: string | null; mode: Mode; mount: string;
  round: number; condition: 'fresh-fixture'; status: Status; reason?: string;
  order?: readonly Role[]; samples?: Sample[]; inputsEqual?: boolean; candidateMinusBaselineMs?: number; qualitativeReview?: 'required';
  measurementStatus?: 'observed' | 'partial' | 'unobserved' };
export type AcceptanceRun = { root: string; nativeCache: string; origins?: string; originSha256?: string;
  mode: 'both' | Mode; source: 'fixed' | 'model' | 'both'; rounds: number; requested: string[]; subset: boolean;
  installs: Record<Role, InstalledPackage>; packages: Record<Role, PackageProof> };

if (import.meta.main) {
  assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Use the opted-in acceptance CLI');
  const input = await Bun.stdin.json() as AcceptanceRun;
  const { nativeCache, installs } = input;
  const protectedDirs = [checkout, dirname(dirname(installs.baseline.pkgDir)), dirname(dirname(installs.candidate.pkgDir))];
  assert(basename(nativeCache).startsWith('conductor-team-natives-') &&
    realpathSync.native(requireOutside(nativeCache, protectedDirs)) === process.env.PI_NATIVES_DIR,
    'The acceptance worker needs its own native cache before loading the installed driver');
  await run(input);
}

async function run(config: AcceptanceRun) {
  // These modules load pi-natives. Even a Windows help or preflight invocation
  // must not reach them before the parent has supplied a disposable cache.
  const [{ runInstalledTeamCase }, { readModelRoute }] = await Promise.all([import('./autonomous-team.live.ts'), import('./autonomous-team-model.ts')]);
  const { root, origins, originSha256, installs, packages } = config;
  const requested = new Set(config.requested);
  const route = teamAcceptanceCases.some(c => requested.has(c.id) && c.source === 'real-model') ? readModelRoute() : undefined;
  const platform = process.platform as typeof platforms[number];
  const cells: Cell[] = [];
  const schedule: Cell[] = [];
  for (const [index, scenario] of teamAcceptanceCases.entries()) {
    // Prevent either mount mode from always running the same package first.
    const modeOrder = index % 2 === 0 ? modes : (['isolated', 'local'] as const);
    for (const host of platforms) for (const mode of modeOrder) for (let round = 1; round <= config.rounds; round++) {
      const reason = host !== platform ? 'This platform was not used.' : config.mode !== 'both' && config.mode !== mode ? 'Mode not selected.' :
        !requested.has(scenario.id) ? 'Scenario or provider input not selected.' : undefined;
      const cell: Cell = { scenario: scenario.id, source: scenario.source, platform: host, arch: host === platform ? process.arch : null,
        mode, mount: backend[host], round, condition: 'fresh-fixture', status: 'not-executed', reason: reason ?? 'Not reached.' };
      cells.push(cell);
      if (!reason) schedule.push(cell);
    }
  }
  console.log(`Paired installed team evidence: ${root}`);
  const cpu = cpus();
  function save() {
    const status = schedule.some(c => c.status === 'failed') ? 'failed' :
      schedule.every(c => (c.status === 'passed' || c.status === 'verified-blocked') && !c.qualitativeReview)
        ? (schedule.some(c => c.status === 'verified-blocked') ? 'verified-blocked' : 'passed') : 'incomplete';
    const byPackage = Object.fromEntries(roles.map(role => {
      const observations = schedule.map(cell => cell.samples?.find(sample => sample.role === role)?.status);
      return [role, observations.includes('failed') ? 'failed' :
        observations.every((result, i) => (result === 'passed' || result === 'verified-blocked') && schedule[i]!.source === 'fixed-input')
          ? (observations.includes('verified-blocked') ? 'verified-blocked' : 'passed') : 'incomplete'];
    }));
    writeFileSync(join(root, 'matrix.json'), JSON.stringify({
      schema: 1, scope: config.subset ? 'selected-scenarios-only' : 'scaled-installed-scenarios', selectedStatus: status,
      selectedMeasurementStatus: schedule.every(cell => cell.measurementStatus === 'observed') ? 'observed' : 'incomplete',
      fullStep19Status: byPackage.candidate === 'failed' ? 'failed' : 'incomplete', selectedBehaviorByPackage: byPackage,
      selection: { mode: config.mode, source: config.source, cases: [...requested], rounds: config.rounds }, packages,
      sameArchive: packages.baseline.archiveSha256 === packages.candidate.archiveSha256,
      sameInstalledContent: packages.baseline.installedContentSha256 === packages.candidate.installedContentSha256,
      environment: { platform, arch: process.arch, os: release(), bun: Bun.version, cpu: cpu[0]?.model,
        logicalCpus: cpu.length, memoryBytes: totalmem(), workspaceProtocol: protocol, expectedGoalFormat: currentGoalFormat,
        cacheState: 'Fresh fixture and private daemon for each sample; OS caches not controlled. Restart and fault steps are within case traces.',
        timingSpan: 'From the first installed launch after input fingerprinting to the end of scenario assertions; fixture cleanup is separate.' },
      groups: teamAcceptanceGroups, cells,
      unmetScales: unmeasured.flatMap(work => platforms.flatMap(host => modes.map(mode => ({
        ...work, platform: host, mount: backend[host], mode, source: 'fixed-input', executedRounds: 0,
        status: 'not-executed', reason: 'Not exercised by these scaled installed scenarios.',
      })))),
    }, null, 2) + '\n');
  }
  let next = 0;
  try {
    for (const cell of schedule) {
      const unavailable = cell.source === 'real-model' && !route
        ? 'Explicitly selected, but no approved loopback model URL and ID were supplied.'
        : cell.scenario === 'team-original' && !originSha256
          ? 'Authenticated historical archive unavailable (OMP_CONDUCTOR_TEAM_ORIGINS).'
          : undefined;
      if (unavailable) {
        cell.status = 'skipped';
        cell.reason = unavailable;
        console.log(`SKIPPED ${cell.mode} round ${cell.round} ${cell.scenario}: ${unavailable}`);
        continue;
      }
      const order = next++ % 2 === 0 ? roles : (['candidate', 'baseline'] as const);
      cell.status = 'failed';
      cell.reason = 'Paired run did not complete.';
      cell.order = order;
      const samples: Sample[] = [];
      cell.samples = samples;
      for (const [i, role] of order.entries()) {
        if (cell.scenario === 'team-original') {
          assert.equal(sha256(readFileSync(origins!)), originSha256, 'The historical export changed during the paired run');
        }
        const position = i === 0 ? 1 : 2;
        const archiveSha256 = packages[role].archiveSha256;
        const sampleRoot = join(root, `round-${cell.round}`, role);
        mkdirSync(sampleRoot, { recursive: true });
        const result = await runInstalledTeamCase(sampleRoot, installs[role], cell.mode, cell.scenario,
          cell.source === 'real-model' ? route : undefined, { role, position, round: cell.round, archiveSha256,
            historicalInputSha256: cell.scenario === 'team-original' ? originSha256 : undefined,
            expectedInputSha256: samples[0]?.result.inputSha256 });
        const prefix = relative(root, sampleRoot);
        result.evidence = join(prefix, result.evidence);
        for (const field of ['waitChain', 'resources', 'cleanup'] as const) if (result[field]) result[field] = join(prefix, result[field]!);
        const observed = result.status === 'observed' || result.status === 'verified-blocked';
        const missing = observed && (!result.waitChain || !result.resources || !result.cleanup ||
          result.cleanupDisposition !== (result.status === 'verified-blocked' ? 'verified-blocked' : 'released'));
        const sample: Sample = { role, archiveSha256, position, result,
          status: observed && !missing ? (result.status === 'verified-blocked' ? 'verified-blocked' : 'passed') :
            result.status === 'not-executed' ? 'not-executed' : 'failed',
          ...(missing && { reason: 'The observed case did not produce its wait-chain, resource, or expected cleanup evidence.' }) };
        samples.push(sample);
        appendFileSync(join(root, 'samples.jsonl'), JSON.stringify({ scenario: cell.scenario, source: cell.source,
          platform, mode: cell.mode, mount: cell.mount, round: cell.round, ...sample }) + '\n');
      }
      const [first, second] = samples;
      cell.inputsEqual = first?.result.inputSha256 !== undefined && first.result.inputSha256 === second?.result.inputSha256;
      const measurements = samples.map(s => s.result.resourceStatus);
      cell.measurementStatus = measurements.every(status => status === 'observed') ? 'observed' :
        measurements.some(status => status === 'observed' || status === 'partial') ? 'partial' : 'unobserved';
      if (samples.some(sample => sample.status === 'failed')) {
        cell.status = 'failed';
        cell.reason = 'One or both installed cases failed; inspect the individual result and cleanup evidence.';
      } else if (samples.some(sample => sample.status === 'not-executed')) {
        cell.status = 'not-executed';
        cell.reason = 'An installed case did not execute.';
      } else if (!cell.inputsEqual) {
        cell.status = 'failed';
        cell.reason = 'No verified matching input pair.';
      } else if (first?.status !== second?.status) {
        cell.status = 'failed';
        cell.reason = 'The paired cleanup dispositions disagree.';
      } else if (first?.status === 'verified-blocked') {
        cell.status = 'verified-blocked';
        cell.reason = 'Both fixtures preserved the expected unwitnessed publication under a verified block; no release or timing comparison claimed.';
      } else {
        cell.status = 'passed';
        delete cell.reason;
        if (cell.source === 'real-model') cell.qualitativeReview = 'required';
        else {
          const before = samples.find(s => s.role === 'baseline')?.result.scenarioMs;
          const after = samples.find(s => s.role === 'candidate')?.result.scenarioMs;
          if (before !== undefined && after !== undefined) cell.candidateMinusBaselineMs = after - before;
        }
      }
      console.log(`${cell.status.toUpperCase()} ${cell.mode} round ${cell.round} ${cell.scenario}: ${order.join(' then ')}`);
    }
  } finally { save(); }
  if (schedule.some(cell => cell.status === 'failed')) process.exitCode = 1;
}
