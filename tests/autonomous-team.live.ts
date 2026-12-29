// OMP_CONDUCTOR_LIVE=1 bun tests/autonomous-team.live.ts <installed-launcher> [selection] [mode] [evidence-root] [format-5-launcher] [format-6-launcher] [format-2-launcher] [format-3-launcher] [format-4-launcher] [format-7-launcher]
// selection: native (default), scripted, native-prepare, team-interventions, r4, sources, model, upgrade, all, or an individual case ID printed in matrix.json.
// For upgrade-merkle-versions set OMP_CONDUCTOR_FORMAT10_LAUNCHER to the separately installed format-10 launcher.
// mode: both (default), local, isolated. Model cases are not executed without an opted-in loopback path and ID.
// team-original requires OMP_CONDUCTOR_TEAM_ORIGINS to name the absolute external archive.messages export; absence is recorded as not-executed.
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { isolateDaemonForSmokeTest } from '@oh-my-pi/pi-coding-agent/daemon/client';
import { InstalledFixture, LiveEvidence, stoppedBoard } from './autonomous-team-evidence.ts';
import { fixedGitReopen, publicationEffectGap, realDelivery } from './autonomous-team-git.ts';
import { readModelRoute, realPeerModel, type ModelRoute } from './autonomous-team-model.ts';
import { nativePeers, rangeConflicts, wakeIdlePeer } from './autonomous-team-peers.ts';
import { callbackReceiveGap, fixedTicketless, goalHistory, noInitApproval, recordIsolation, stockNative } from './autonomous-team-scripted.ts';
import { formatFiveUpgrade, formatSevenUpgrade, formatSixCorruptSnapshot, formatSixUpgrade, formatTenUpgrade, legacyUpgradePaths,
  type PriorInstallation } from './autonomous-upgrade.live.ts';
import { cancelAndRedispatchReusedId, cancelNativePreparation, drainAndControl, narrowPanel } from './autonomous-drain.live.ts';
import { teamOriginal } from './autonomous-team-original.live.ts';
import { pendingGitUpgrade, pendingPublicationUpgrade } from './autonomous-pending.live.ts';
import { sourceParity } from './autonomous-team-sources.ts';
import { workCases } from './autonomous-work.live.ts';
import { json, x, type Evidence, type Json } from './p0-driver.ts';
import { pairedInput, type PairPosition } from './team-acceptance-input.ts';
import { checkout, inside as inTree, installedPackage, type InstalledPackage } from './team-acceptance-install.ts';
import { modelVariants, teamAcceptanceCases } from './team-acceptance-plan.ts';
import { teamFaultCases } from './team-faults.ts';
import { startTeamMetrics } from './team-metrics.ts';
import { overlapCases } from './team-overlap.live.ts';
import { verifyTeamCleanup } from './team-trace-cleanup.ts';

type PriorFormat = 2 | 3 | 4 | 5 | 6 | 7 | 10;
type PriorInstallations = Partial<Record<PriorFormat, PriorInstallation>>;
type Observation = { case: string; observation: string };
type Base = { id: string; covers: string[]; observations?: Observation[]; worker?: boolean; history?: boolean };
type Fixed = Base & { source: 'fixed-input'; requiresOrigins?: true; run: (f: InstalledFixture) => Promise<void> };
type Test = Fixed | Base & (
  { source: 'real-model'; run: (f: InstalledFixture, e: LiveEvidence, route: ModelRoute) => Promise<void> } |
  { source: 'upgrade'; formats: PriorFormat[]; targetFormat?: 6; resultFormat?: 5 | 6;
    run: (f: InstalledFixture, e: LiveEvidence, prior: PriorInstallations, root: string) => Promise<void> }
);
export type InstalledTeamOutcome = {
  mode: Evidence['mode']; scenario: string; source: Test['source']; providerInput: 'fixed-input' | 'real-model';
  upgrade?: { launcher: string; priorFormats: PriorFormat[]; expectedRetainedFormat?: 5 | 6 };
  covers: string[]; status: 'observed' | 'verified-blocked' | 'not-executed' | 'failed'; evidence: string; details: unknown;
  inputSha256?: string; scenarioMs?: number; waitChain?: string; resources?: string; cleanup?: string;
  cleanupDisposition?: 'released' | 'verified-blocked';
  resourceStatus?: 'observed' | 'partial' | 'unobserved';
  observations?: (Observation & { status: InstalledTeamOutcome['status'] })[]; qualitativeReview?: 'required';
};

const panel: Fixed = { id: 'narrow-panel', covers: ['T-A39', 'T-A95'], source: 'fixed-input', run: narrowPanel };
const sources: Fixed[] = [false, true].map(worker => ({ id: `source-parity-${worker ? 'worker' : 'direct'}`, worker,
  covers: ['T-A32', 'T-A58', 'T-A59', 'T-A60', 'T-A61', 'T-A78'], source: 'fixed-input', run: sourceParity }));
const conflicts: Fixed[] = [
  { id: 'same-line-ranges', covers: ['T-A38', 'T-A89'], source: 'fixed-input', run: f => rangeConflicts(f, 'same-line') },
  { id: 'irc-resolves-after-reread', covers: ['T-A38', 'T-A89'], source: 'fixed-input', run: f => rangeConflicts(f, 'resolve') },
  { id: 'irc-agreement-is-not-a-merge', covers: ['T-A38', 'T-A89'], source: 'fixed-input', run: f => rangeConflicts(f, 'agreement-only') },
];
const r4: Fixed[] = [...sources, panel, ...conflicts, ...workCases.map((c): Fixed => ({ ...c, source: 'fixed-input' }))];
const preparations: Fixed[] = [
  { id: 'cancel-native-preparation', covers: ['T02', 'T03', 'T07', 'T08'], source: 'fixed-input',
    run: f => cancelNativePreparation(f, false) },
  { id: 'cancel-last-native-waiter', covers: ['T02', 'T03', 'T07', 'T08'], source: 'fixed-input',
    run: f => cancelNativePreparation(f, true) },
];
async function verifiedFixedGit(f: InstalledFixture) {
  const before = f.gitState('allowed-git-before');
  await fixedGitReopen(f);
  const after = f.gitState('allowed-git-after-reopens');
  assert(after.head && before.ancestry && before.ref);
  assert.deepEqual(after.ancestry, [`${after.head} ${before.head}`, ...before.ancestry]);
  assert.equal(after.ref, before.ref);
  assert.equal(after.refs, `${after.head} ${before.ref}`);
  assert.equal(after.staged, '');
  assert.equal(after.unstaged, '');
  assert.deepEqual(after.untracked, before.untracked);
  const changed = f.git('diff-tree', '--no-commit-id', '--name-only', '-r', after.head).trim().split('\n');
  assert.deepEqual(changed, [x]);
  const committedBytes = f.git('show', `${after.head}:${x}`);
  assert.equal(committedBytes, readFileSync(join(f.cwd, x), 'utf8'));
  assert.equal(f.git('show', `:${x}`), committedBytes);
  f.evidence.note('allowed-git-verified-on-reopen', { head: after.head, parent: before.head, ref: after.ref, changed, committedBytes });
}

const fixed: Fixed[] = [
  { id: 'native-ticketless', covers: ['T-A84', 'T-A86', 'T-A91', 'T-A92', 'T-A95', 'T-A96'], source: 'fixed-input', run: fixedTicketless },
  { id: 'native-worker-ticketless', covers: ['T-A84', 'T-A86', 'T-A95', 'T-A96'], source: 'fixed-input', worker: true, run: fixedTicketless },
  { id: 'record-isolation', covers: ['T-A85'], source: 'fixed-input', run: recordIsolation },
  { id: 'native-callback-receive-gap', covers: ['T-A86'], source: 'fixed-input', run: callbackReceiveGap },
  { id: 'native-worker-callback-receive-gap', covers: ['T-A86'], source: 'fixed-input', worker: true, run: callbackReceiveGap },
  { id: 'baseline-and-goal-history', covers: ['T-A87', 'T-A95'], source: 'fixed-input', run: goalHistory },
  { id: 'native-irc', covers: ['T-A86', 'T-A88', 'T-A95'], source: 'fixed-input', run: f => nativePeers(f, true) },
  { id: 'native-irc-worker', covers: ['T-A86', 'T-A88', 'T-A95'], source: 'fixed-input', worker: true, run: f => nativePeers(f, true) },
  { id: 'native-irc-disabled', covers: ['T-A88'], source: 'fixed-input', run: f => nativePeers(f, false) },
  { id: 'native-irc-warm-wake', covers: ['T-A86', 'T-A88'], source: 'fixed-input', run: wakeIdlePeer },
  { id: 'drain-and-pause', covers: ['T-A85', 'T-A92'], source: 'fixed-input', run: f => drainAndControl(f, 'pause') },
  { id: 'drain-and-stop', covers: ['T-A92'], source: 'fixed-input', run: f => drainAndControl(f, 'stop') },
  ...preparations,
  { id: 'cancel-exit-redispatch-reused-id', covers: [], source: 'fixed-input', run: cancelAndRedispatchReusedId, observations: [
    { case: 'workspace-performance §10.3', observation: 'Installed cancellation before admission and clean exit; same-goal re-dispatch after /feedback resume; induced native ID reuse rejects stale and bare cancellation; one execution and handoff and intact Git.' },
  ] },
  { id: 'unapproved-first-init', covers: ['T-A92'], source: 'fixed-input', history: false, run: noInitApproval },
  { id: 'native-git-verify-on-reopen', covers: ['T-A93', 'T-A95'], source: 'fixed-input', run: verifiedFixedGit },
  { id: 'native-handoff-interrupt-after-landing', covers: ['T-A93'], source: 'fixed-input', run: f => fixedGitReopen(f, 'handoff') },
  { id: 'native-handoff-interrupt-before-witness', covers: ['T-A93'], source: 'fixed-input', run: publicationEffectGap },
  { id: 'native-git-interrupt-before-result', covers: ['T-A93', 'T-A95'], source: 'fixed-input', run: f => fixedGitReopen(f, 'git') },
  { id: 'stock-omp', covers: ['T-A84', 'T-A95', 'T-A96'], source: 'fixed-input', run: stockNative },
  { id: 'team-original', covers: [], source: 'fixed-input', requiresOrigins: true, run: teamOriginal, observations: [
    { case: 'workspace-performance §10.1', observation: 'Original T6/T7 archive provenance and memory-only positive, negative and restored assertion runs.' },
  ] },
  ...r4,
];
const interventions = fixed.filter(c => [
  'goal-redirection-reopen', 'cancel-native-preparation', 'cancel-exit-redispatch-reused-id', 'drain-and-pause', 'drain-and-stop',
  'native-git-verify-on-reopen',
].includes(c.id));
const modelCases: Test[] = [
  ...modelVariants.map((variant): Test => ({ id: `model-${variant}`, source: 'real-model', history: variant !== 'no-init',
    covers: variant === 'mixed' || variant === 'report-only' ? ['T-A84', 'T-A90', 'T-A91', 'T-A95', 'T-A96'] :
      variant === 'drift' || variant === 'new-prohibition' ? ['T-A93'] :
        ['commit-failure', 'no-change', 'no-init', 'no-native-tool', 'required-check-failure'].includes(variant) ? ['T-A92'] : ['T-A91', 'T-A96'],
    run: (f, e, route) => realDelivery(f, e, route, variant) })),
  { id: 'model-native-irc', covers: ['T-A88', 'T-A95'], source: 'real-model', run: realPeerModel },
];
const upgrades: Test[] = [
  ...[false, true].map((forbid): Test => ({ id: forbid ? 'upgrade-explicit-prohibition' : 'upgrade-old-default',
    covers: forbid ? ['T-A92', 'T-A94', 'T-A96'] : ['T-A94', 'T-A96'], source: 'upgrade', formats: [5, 6],
    targetFormat: 6, run: (f, e, prior) => formatFiveUpgrade(f, e, prior[5]!, forbid) })),
  { id: 'upgrade-format-six', covers: [], source: 'upgrade', formats: [6], observations: [
    { case: 'T-A41', observation: 'Refuse takeover with a live format-6 writer.' },
    { case: 'T-A41', observation: 'Abort the migration transaction; preserve the old snapshot and upgrade on retry.' },
  ], run: (f, e, prior) => formatSixUpgrade(f, e, prior[6]!) },
  { id: 'upgrade-format-six-corrupt-snapshot', covers: [], source: 'upgrade', formats: [6], resultFormat: 6, observations: [
    { case: 'T-A42', observation: 'Refuse migration with unverified instruction provenance without rewriting the damaged snapshot.' },
  ], run: (f, e, prior) => formatSixCorruptSnapshot(f, e, prior[6]!) },
  { id: 'pending-publication', covers: [], source: 'upgrade', formats: [6], resultFormat: 6, observations: [
    { case: 'T-A42', observation: 'Reopen an unwitnessed publication journal and verify it remains blocked without duplicating the write.' },
  ], run: (f, e, prior) => pendingPublicationUpgrade(f, e, prior[6]!) },
  { id: 'pending-git', covers: [], source: 'upgrade', formats: [5], resultFormat: 5, observations: [
    { case: 'T-A42', observation: 'Recover a pending Git journal with the original version and read the closed history without duplicating the commit.' },
  ], run: (f, e, prior) => pendingGitUpgrade(f, e, prior[5]!) },
  { id: 'upgrade-input-history', covers: ['T11', 'T17', 'T18'], source: 'upgrade', formats: [7],
    run: (f, e, prior) => formatSevenUpgrade(f, e, prior[7]!) },
  { id: 'upgrade-merkle-versions', covers: [], source: 'upgrade', formats: [10], observations: [
    { case: 'workspace-performance §12', observation: 'Preserve an installed format-10 handoff and original graph after interrupted activation, then compare every imported Merkle image.' },
  ], run: (f, e, prior) => formatTenUpgrade(f, e, prior[10]!) },
  { id: 'upgrade-legacy-paths', covers: ['T-A40'], source: 'upgrade', formats: [2, 3, 4, 5, 6, 7],
    async run(f, e, prior, root) {
      const steppedEvidence = new LiveEvidence(root, 'upgrade-legacy-paths-stepped', e.mode, e.launcher);
      e.note('upgrade-stepped-evidence', { path: relative(root, steppedEvidence.dir) });
      const stepped = new InstalledFixture(steppedEvidence, { isolated: e.mode === 'isolated', dirty: false });
      stepped.env.OMP_DAEMON_DIR = f.env.OMP_DAEMON_DIR!;
      try {
        await legacyUpgradePaths(f, stepped, { baseline: prior[2]!, formatThree: prior[3]!, formatFour: prior[4]!,
          formatFive: prior[5]!, formatSix: prior[6]!, formatSeven: prior[7]! });
        stoppedBoard(stepped, 'independent-stepped-read-after-exit');
      } finally { stepped.clean(); }
    } },
];
const overlap = overlapCases.map((c): Fixed => ({ ...c, source: 'fixed-input' }));
const candidates = [...fixed, ...modelCases, ...upgrades, ...teamFaultCases, ...overlap];

const acceptanceRegistry = new Map(candidates.map(c => [c.id, c]));
assert.equal(acceptanceRegistry.size, candidates.length, 'Duplicate registered team case');
for (const { id, source } of teamAcceptanceCases)
  assert.equal(acceptanceRegistry.get(id)?.source, source, `Unregistered or wrong source for acceptance case: ${id}`);

export function runInstalledTeamCase(root: string, installation: InstalledPackage, mode: Evidence['mode'],
  id: string, route: ModelRoute | undefined, paired: PairPosition) {
  const c = acceptanceRegistry.get(id);
  assert(c && c.source !== 'upgrade' && teamAcceptanceCases.some(test => test.id === id), `Unknown paired acceptance case: ${id}`);
  return runCase(root, installation.launcher, mode, c, route, installation.pkgEvidence, {}, paired);
}

async function runCase(root: string, launcher: string, mode: Evidence['mode'], c: Test, route: ModelRoute | undefined,
  pkg: Json, prior: PriorInstallations, paired?: PairPosition): Promise<InstalledTeamOutcome> {
  const target = c.source === 'upgrade' && c.targetFormat ? prior[c.targetFormat] : undefined;
  const e = new LiveEvidence(root, c.id, mode, target?.launcher ?? launcher, paired ? { traceTeam: true } : undefined);
  const expectingUnwitnessedPublication = !!paired && c.id === 'native-handoff-interrupt-before-witness';
  const expectedCleanup = expectingUnwitnessedPublication ? 'verified-blocked' : 'released';
  const providerInput = c.source === 'real-model' ? 'real-model' : 'fixed-input';
  const upgrade = c.source === 'upgrade' ? {
    launcher: c.targetFormat ? `separately-installed-format-${c.targetFormat}` : 'candidate',
    priorFormats: c.formats, expectedRetainedFormat: c.resultFormat,
  } : undefined;
  e.note('package-and-environment', { package: target?.evidence ?? pkg, arch: process.arch, platform: process.platform, mode,
    workerThreads: c.worker ? 1 : 0, source: c.source, providerInput, upgrade, stageVariables: [],
    ...(paired && { role: paired.role, archiveSha256: paired.archiveSha256, round: paired.round, position: paired.position, expectedCleanup }),
    ...(c.source === 'real-model' ? { model: route?.id } : {}) });
  console.log(`${mode} ${c.id}: ${e.dir}`);
  let status: InstalledTeamOutcome['status'] = 'observed';
  let details: string | undefined;
  let inputSha256: string | undefined;
  let scenarioMs: number | undefined;
  let resourceStatus: InstalledTeamOutcome['resourceStatus'];
  let cleanupDisposition: InstalledTeamOutcome['cleanupDisposition'];
  const missing = c.source === 'upgrade' ? c.formats.filter(format => !prior[format]) : [];
  const unavailable = c.source === 'real-model' && !route
    ? 'No opted-in loopback model: set OMP_CONDUCTOR_MODEL_URL and OMP_CONDUCTOR_MODEL_ID.'
    : c.source === 'fixed-input' && c.requiresOrigins && !process.env.OMP_CONDUCTOR_TEAM_ORIGINS
      ? 'Original archive unavailable: set OMP_CONDUCTOR_TEAM_ORIGINS to the absolute external archive.messages export.'
      : missing.includes(10) ? 'Supply the separately installed format-10 launcher in OMP_CONDUCTOR_FORMAT10_LAUNCHER.'
        : missing.length ? `Supply separately installed launcher(s) for format(s) ${missing.join(', ')} in their documented slots.` : undefined;
  if (unavailable) {
    status = 'not-executed';
    details = unavailable;
  } else {
    let stopDaemon: (() => Promise<void>) | undefined;
    let fixture: InstalledFixture | undefined;
    let metrics: { ready: Promise<unknown>; finish(): Promise<void> } | undefined;
    let firstLaunchAt: number | undefined;
    try {
      stopDaemon = await isolateDaemonForSmokeTest();
      fixture = new InstalledFixture(e, { isolated: mode === 'isolated', workerThreads: c.worker ? 1 : 0, dirty: false, history: c.history });
      assert(inTree(resolve(fixture.packageRoot, '..', '..'), fixture.installedCli) && !inTree(checkout, fixture.installedCli),
        'Stock comparison must resolve the OMP dependency from the packaged installation');
      fixture.env.OMP_DAEMON_DIR = process.env.OMP_DAEMON_DIR!;
      if (paired) e.attachDaemonScope(fixture.env.OMP_DAEMON_DIR);
      assert(!Object.keys(fixture.env).some(key => /^OMP_CONDUCTOR_(?:P\d|R\d|LIVE$|MODE$)/i.test(key)));
      if (paired) {
        const installed = fixture;
        installed.beforeLaunch = prompt => {
          installed.beforeLaunch = undefined;
          inputSha256 = pairedInput(installed, paired, prompt);
          if (paired.expectedInputSha256) assert.equal(inputSha256, paired.expectedInputSha256, 'Prepared launch inputs differ');
          firstLaunchAt = performance.now();
        };
        metrics = startTeamMetrics(installed);
        await metrics.ready;
      }
      try {
        if (c.source === 'real-model') await c.run(fixture, e, route!);
        else if (c.source === 'upgrade') await c.run(fixture, e, prior, root);
        else await c.run(fixture);
      } finally {
        if (firstLaunchAt !== undefined && !expectingUnwitnessedPublication) scenarioMs = performance.now() - firstLaunchAt;
      }
      if (paired) assert(inputSha256, 'No prepared first launch was captured');
      if (!fixture.plain && !expectingUnwitnessedPublication)
        stoppedBoard(fixture, 'independent-read-after-exit', c.source === 'upgrade' ? c.resultFormat ?? c.targetFormat : undefined);
    } catch (error) {
      status = 'failed';
      details = error instanceof Error ? error.stack ?? error.message : String(error);
    } finally {
      try {
        if (metrics) {
          await metrics.finish();
          const resources = json(readFileSync(join(e.dir, 'team-resources.json'), 'utf8'));
          assert(resources.status === 'observed' || resources.status === 'partial' || resources.status === 'unobserved',
            'Unknown team resource observation status');
          resourceStatus = resources.status;
        }
      } catch (error) {
        status = 'failed';
        details = [details, `Resource evidence: ${String(error)}`].filter(Boolean).join('\n');
      }
      try {
        if (paired && fixture && stopDaemon) {
          cleanupDisposition = await verifyTeamCleanup(fixture, stopDaemon,
            expectingUnwitnessedPublication ? { expectingUnwitnessedPublication: true } : undefined);
          assert.equal(cleanupDisposition, expectedCleanup, 'Unexpected paired fixture cleanup disposition');
          if (status === 'observed' && cleanupDisposition === 'verified-blocked') status = 'verified-blocked';
        } else try { await stopDaemon?.(); } finally { fixture?.clean(); }
      } catch (error) {
        status = 'failed';
        details = [details, `Fixture cleanup: ${String(error)}`].filter(Boolean).join('\n');
      }
    }
  }
  ({ status, details } = e.saveStatus(status, details));
  const evidence = relative(root, e.dir);
  const waitChain = paired && existsSync(join(e.dir, 'wait-chain.json')) ? join(evidence, 'wait-chain.json') : undefined;
  const resources = paired && existsSync(join(e.dir, 'team-resources.json')) ? join(evidence, 'team-resources.json') : undefined;
  const cleanup = paired && e.trace.some(row => row.event === 'team-cleanup') ? join(evidence, 'trace.jsonl') : undefined;
  return { mode, scenario: c.id, source: c.source, providerInput, upgrade, covers: c.covers, status,
    evidence, details: e.cleanValue(details), inputSha256, scenarioMs, waitChain, resources, cleanup, cleanupDisposition, resourceStatus,
    ...(c.observations && { observations: c.observations.map(observation => ({ ...observation, status })) }),
    ...(c.source === 'real-model' && status === 'observed' ? { qualitativeReview: 'required' } : {}) };
}

function externalEvidenceRoot(path: string, packageDirs: string[]) {
  const chosen = resolve(path);
  const blocked = [checkout, ...packageDirs];
  assert(!blocked.some(dir => inTree(dir, chosen)), 'Evidence must stay outside the source checkout and installed packages');
  mkdirSync(chosen, { recursive: true });
  const parent = realpathSync.native(chosen);
  assert(!blocked.some(dir => inTree(dir, parent)), 'Evidence path must not link into the source checkout or installed packages');
  return parent;
}

if (import.meta.main) {
  assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Opt in with OMP_CONDUCTOR_LIVE=1');
  const [, , input, selection = 'native', mode = 'both', output, old5, old6, old2, old3, old4, old7] = process.argv;
  assert(input, 'Pass the installed node_modules/@chaorenex1/omp-conductor/bin/omp-conductor.mjs path');
  assert(mode === 'both' || mode === 'local' || mode === 'isolated', `Unknown mode: ${mode}`);
  const { launcher, pkgDir, pkgEvidence } = installedPackage(input);
  const previous = ([[5, old5], [6, old6], [2, old2], [3, old3], [4, old4], [7, old7],
    [10, process.env.OMP_CONDUCTOR_FORMAT10_LAUNCHER]] as const)
    .flatMap(([format, path]) => path ? [{ format, ...installedPackage(path) }] : []);
  assert.equal(new Set([launcher, ...previous.map(p => p.launcher)]).size, previous.length + 1, 'Use distinct actual installations for upgrade');
  const prior: PriorInstallations = Object.fromEntries(previous.map(p => [p.format, { launcher: p.launcher, evidence: p.pkgEvidence }]));
  const cases = selection === 'all' ? candidates : selection === 'native' || selection === 'scripted' ? fixed :
    selection === 'native-prepare' ? preparations : selection === 'team-interventions' ? interventions :
      selection === 'r4' ? r4 : selection === 'sources' ? sources : selection === 'model' ? modelCases :
        selection === 'upgrade' ? upgrades : candidates.filter(c => c.id === selection);
  assert(cases.length, `Unknown selection: ${selection}. Cases: ${candidates.map(c => c.id).join(', ')}`);
  const parent = externalEvidenceRoot(output ?? join(tmpdir(), 'omp-conductor-native-acceptance'),
    [pkgDir, ...previous.map(p => p.pkgDir)]);
  const root = join(parent, randomUUID());
  mkdirSync(root);
  console.log(`Autonomous-team acceptance evidence: ${root}`);
  const modes: Evidence['mode'][] = mode === 'both' ? ['local', 'isolated'] : [mode];
  const route = cases.some(c => c.source === 'real-model') ? readModelRoute() : undefined;
  const outcomes = [];
  try {
    for (const execution of modes) for (const c of cases) outcomes.push(await runCase(root, launcher, execution, c, route, pkgEvidence, prior));
  } finally {
    const unselected = (['local', 'isolated'] as const).flatMap(execution => candidates
      .filter(c => !modes.includes(execution) || !cases.includes(c)).map(c => ({ mode: execution,
        scenario: c.id, source: c.source, providerInput: c.source === 'real-model' ? 'real-model' : 'fixed-input',
        covers: c.covers, status: 'not-executed', details: 'Not selected for this run.',
        ...(c.observations && { observations: c.observations.map(observation => ({ ...observation, status: 'not-executed' })) }) })));
    const matrixOutcomes = [...outcomes, ...unselected];
    writeFileSync(join(root, 'matrix.json'), JSON.stringify({ package: pkgEvidence,
      previous: Object.fromEntries(previous.map(p => [p.format, p.pkgEvidence])), platform: process.platform,
      arch: process.arch, selection, modes, outcomes: matrixOutcomes,
      otherPlatforms: ['win32', 'linux', 'darwin'].filter(platform => platform !== process.platform).map(platform => ({ platform, status: 'not-executed' })),
      uncovered: [
        ...matrixOutcomes.flatMap(({ scenario, mode, observations }) => (observations ?? [])
          .filter(observation => observation.status !== 'observed').map(observation => ({ ...observation, scenario, mode }))),
        { case: 'T-A41', observation: 'Reject a retired-epoch callback after installed migration and recovery.', status: 'not-executed-in-this-runner' },
        { case: 'T-A79', observation: 'Real Main report from the terminal receipts after goal redirection and reopen.', status: 'not-executed-in-this-runner' },
        { case: 'T-A86', observation: 'Reconnect a separate live transport client (callback receive gap and replays use test-scoped fault injection)', status: 'not-executed-in-this-runner' },
      ] }, null, 2) + '\n');
  }
  assert(outcomes.every(outcome => outcome.status === 'observed' ||
    outcome.status === 'not-executed' && (outcome.source === 'real-model' || outcome.scenario === 'team-original')),
  `Failed or not-executed required cases; inspect ${root}`);
}
