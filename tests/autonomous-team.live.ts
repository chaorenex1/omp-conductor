// Installed evidence: bun tests/team-acceptance.ts --help
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Process } from '@oh-my-pi/pi-natives';
import { processOwnerState } from '../src/storage/process-identity.ts';
import { InstalledFixture, LiveEvidence } from './autonomous-team-evidence.ts';
import { observeModelTeam, type ModelRoute } from './autonomous-team-model.ts';
import { teamOriginal } from './autonomous-team-original.live.ts';
import { liveRpc } from './autonomous-team-rpc.ts';
import { object, rows, string } from './p1-live-driver.ts';
import { checkout, type InstalledPackage } from './team-acceptance-install.ts';
import type { AcceptanceCase } from './team-acceptance-plan.ts';
import { runAcceptance } from './team-acceptance.ts';
import { expectedFixtureFailure, installedExternalWrite, installedFailedFixture, installedLateWriter, installedMultiteam, installedNativeCommit,
  installedNoGit, teamBoards } from './team-installed-scenario.ts';
import { legacyWorkspace } from './team-installed-upgrade.ts';
import { longestObservedWait } from './team-trace.ts';
import { startTeamMetrics } from './team-metrics.ts';
import { TeamDaemonObservation } from './team-trace-daemon.ts';

export async function runInstalledTeamCase(root: string, installation: Pick<InstalledPackage, 'launcher'>, scenario: AcceptanceCase,
  inputs: { route?: ModelRoute; archivedOriginal?: string; previous?: InstalledPackage } = {}) {
  assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Opt in with OMP_CONDUCTOR_LIVE=1');
  const e = new LiveEvidence(root, scenario.id, installation.launcher);
  const fixture = new InstalledFixture(e, { history: scenario.id !== 'no-git-baseline' });
  const daemon = join(fixture.dir, 'daemon');
  const daemonObservation = new TeamDaemonObservation(daemon, e.dir);
  fixture.env.OMP_DAEMON_DIR = daemon;
  // A failed child can retain Windows addon handles. No case may prevent
  // the parent from removing the separate cache used by the matrix worker.
  const nativeCache = join(fixture.dir, 'native-addon-cache');
  mkdirSync(nativeCache);
  fixture.env.PI_NATIVES_DIR = nativeCache;
  const metrics = !inputs.previous && process.env.OMP_CONDUCTOR_TEAM_METRICS === '1' ? startTeamMetrics(fixture) : undefined;
  const start = performance.now();
  let status: 'passed' | 'failed' = 'passed', reason: string | undefined;
  try {
    await metrics?.ready;
    if (scenario.source === 'real-model') {
      assert(inputs.route, 'Explicit loopback model configuration required');
      await observeModelTeam(fixture, e, inputs.route, scenario.id === 'model-file-collaboration');
    } else if ('format' in scenario) {
      assert(inputs.previous, 'Explicit legacy launcher required');
      await legacyWorkspace(fixture, scenario.format, inputs.previous);
    } else switch (scenario.id) {
      case 'named-multiteam-restart-cleanup': await installedMultiteam(fixture, e); break;
      case 'real-input-merge': await installedExternalWrite(fixture); break;
      case 'no-git-baseline': await installedNoGit(fixture); break;
      case 'late-writer-cancellation': await installedLateWriter(fixture); break;
      case 'explicit-native-git': await installedNativeCommit(fixture); break;
      case 'failed-fixture-disposal': await installedFailedFixture(fixture); break;
      case 'team-original':
        assert(inputs.archivedOriginal, 'Provide a verified external original archive.');
        await teamOriginal(fixture, inputs.archivedOriginal);
        break;
    }
  } catch (error) {
    status = 'failed';
    reason = e.cleanValue(error instanceof Error ? error.stack ?? error.message : String(error)) as string;
  }
  let disposed = false;
  try { await metrics?.finish(); }
  catch (error) {
    status = 'failed';
    reason = [reason, `Metrics finalization: ${e.cleanValue(String(error))}`].filter(Boolean).join('\n');
  }
  const beforeDaemonDir = process.env.OMP_DAEMON_DIR, beforeDaemonTcp = process.env.OMP_DAEMON_TCP;
  try {
    process.env.OMP_DAEMON_DIR = daemon;
    delete process.env.OMP_DAEMON_TCP;
    const stopDaemon = async () => {
      const shutdown = await daemonObservation.requestShutdown();
      const exited = await daemonObservation.waitForProcesses();
      e.note('private-daemon-shutdown', { shutdown, exited });
      assert(exited.every(item => item.status === 'fulfilled' && item.value.state === 'stopped'), 'Private daemon exit could not be verified.');
    };
    await stopDaemon();
    const database = join(fixture.cwd, '.omp', 'conductor', 'state.db');
    if (existsSync(database)) {
      const boards = teamBoards(fixture);
      e.snapshot('board', { label: 'stopped workspace ownership', teams: boards });
      const retained = boards.flatMap(board => {
        if (!board.workspace) return [];
        const ws = object(board.workspace);
        return ws.provider || ws.coordinator || ws.recovery || board.teamDeliveryPending || board.publicationPending ? [ws] : [];
      });
      if (retained.length) {
        if (status === 'passed') {
          status = 'failed';
          reason = 'The installed launcher exited without releasing the workspace; stopped-process disposal is not normal shutdown.';
        }
        try {
          for (const pending of retained) {
            const id = string(pending.goalId);
            assert(/^[a-f0-9-]+$/i.test(id), `Unexpected fixture workspace ID: ${id}`);
            // Check again immediately before the command; never reconcile a
            // replaced epoch, an active owner, or an unverifiable native PID.
            const current = teamBoards(fixture).find(board => board.workspace && object(board.workspace).goalId === id);
            const ws = object(current?.workspace);
            assert.equal(ws.runEpoch, pending.runEpoch, 'Fixture epoch changed during disposal.');
            const recovery = ws.recovery ? object(ws.recovery) : undefined;
            const launch = ws.coordinatorLaunch ? object(ws.coordinatorLaunch) : undefined;
            const prior = rows(ws.recoveries ?? []);
            for (const candidate of [ws.coordinator, ws.provider, recovery?.owner, launch?.controller,
              ...prior.flatMap(epoch => [epoch.coordinator, epoch.provider])]) {
              if (!candidate) continue;
              const owner = object(candidate);
              assert(typeof owner.pid === 'number' && typeof owner.identity === 'string', `Unidentified fixture workspace ${id} owner.`);
              const { pid, identity } = owner;
              if (processOwnerState(pid, identity) === 'active') {
                const processHandle = Process.fromPid(pid);
                if (processHandle && processOwnerState(pid, identity) === 'active') await processHandle.waitForExit({ timeoutMs: 3_000 });
              }
              assert.equal(processOwnerState(pid, identity), 'stopped', `Cannot independently verify fixture workspace ${id} owner has stopped.`);
            }
            const latest = teamBoards(fixture).find(board => board.workspace && object(board.workspace).goalId === id);
            const currentOwners = object(latest?.workspace);
            for (const field of ['runEpoch', 'coordinator', 'provider', 'recovery', 'recoveries', 'coordinatorLaunch']) {
              assert.deepEqual(currentOwners[field], ws[field], 'The fixture recovery scope changed while checking owners.');
            }
            await liveRpc(fixture, e, `/reconcile recover ${string(currentOwners.teamName)}`, { deadline: 25_000, local: true });
          }
        } finally { await stopDaemon(); }
      }
      const final = retained.length ? teamBoards(fixture) : boards;
      assert(final.every(board => {
        if (!board.workspace) return true;
        const ws = object(board.workspace);
        return !ws.provider && !ws.coordinator && !ws.recovery && !board.teamDeliveryPending && !board.publicationPending;
      }), 'A fixture workspace still has an owner or a pending physical effect.');
    }
    fixture.clean();
    disposed = true;
    e.note('disposable-fixture-removed');
  } catch (error) {
    status = 'failed';
    e.note('retained-disposable-fixture', { path: fixture.dir });
    reason = [reason, `Fixture cleanup: ${e.cleanValue(String(error))}`].filter(Boolean).join('\n');
  } finally {
    if (beforeDaemonDir === undefined) delete process.env.OMP_DAEMON_DIR;
    else process.env.OMP_DAEMON_DIR = beforeDaemonDir;
    if (beforeDaemonTcp === undefined) delete process.env.OMP_DAEMON_TCP;
    else process.env.OMP_DAEMON_TCP = beforeDaemonTcp;
  }
  if (scenario.id === 'failed-fixture-disposal' && disposed && status === 'failed' && reason?.includes(expectedFixtureFailure) &&
      e.trace.some(event => event.event === 'driver-error' && event.message === expectedFixtureFailure)) {
    e.note('expected-admitted-fixture-failure-was-disposed', { failure: reason });
    status = 'passed';
    reason = undefined;
  }
  const elapsedMs = performance.now() - start;
  const longestWait = longestObservedWait(e.trace);
  const evidence = e.dir;
  const resources = metrics ? join(evidence, 'team-resources.json') : undefined;
  writeFileSync(join(evidence, 'result.json'), JSON.stringify({ status, reason, elapsedMs, longestWait, source: scenario.source, resources }, null, 2) + '\n');
  return { status, reason, elapsedMs, longestWait, evidence, resources };
}

if (import.meta.main) await runAcceptance(process.argv.slice(2));

export const checkoutLauncher = join(checkout, 'bin', 'omp-conductor.mjs');
