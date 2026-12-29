import { strict as assert } from 'node:assert';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { FileLock } from '@oh-my-pi/pi-natives';
import { processOwnerState } from '../src/storage/process-identity.ts';
import { savedGoal, type InstalledFixture } from './autonomous-team-evidence.ts';
import type { Json } from './p0-driver.ts';
import { asRow, asRows, str } from './team-trace-facts.ts';
import { foregroundOperationSettled, mountState, reconciledHistoricalPreparation, stoppedProcess, withStoppedPublicationDb } from './team-trace-stopped.ts';

function observedLauncherExits(f: InstalledFixture, blockers: string[]) {
  const awaiting = new Map<string, Json>();
  const launcherExits: Json[] = [];
  for (const event of f.evidence.trace) {
    const boundary = /^(rpc|pty|print)-(spawn|exit)$/.exec(String(event.event));
    if (!boundary) continue;
    const transport = boundary[1]!;
    if (boundary[2] === 'spawn') {
      if (awaiting.has(transport)) blockers.push(`An earlier ${transport} launcher has no matching exit`);
      awaiting.set(transport, event);
    } else {
      const start = awaiting.get(transport);
      if (!start || (start.pid != null && event.pid != null && start.pid !== event.pid)) {
        blockers.push(`An observed ${transport} exit has no matching launcher`);
      } else {
        awaiting.delete(transport);
        launcherExits.push({ transport, pid: start.pid, start: start.seq, seq: event.seq, code: event.exit ?? event.exitCode, signal: event.signal });
      }
    }
  }
  if (!launcherExits.length || awaiting.size) blockers.push('Not all launcher exits were observed');
  return launcherExits;
}

function inspectCleanup(f: InstalledFixture, blockers: string[], launcherExits: Json[]) {
  using db = new Database(join(f.cwd, '.omp', 'conductor', 'state.db'), { readonly: true, strict: true });
  const { board } = savedGoal(db);
  const workspace = asRow(board.workspace);
  if (!workspace || typeof workspace.goalId !== 'string' || typeof workspace.runEpoch !== 'number') {
    throw new Error('No usable durable goal identity for cleanup verification');
  }
  const { goalId, runEpoch } = workspace;
  const progress = asRow(workspace.cleanupProgress);
  const completed = Array.isArray(progress?.completed) ? progress.completed : [];
  const verifiedShutdown = progress?.goalId === goalId && progress.runEpoch === runEpoch && progress.stage === 'released' &&
    Array.isArray(progress.blockers) && progress.blockers.length === 0 &&
    ['draining', 'checking', 'closing-provider', 'clearing-provider', 'releasing', 'released'].every(stage => completed.includes(stage));
  if (!verifiedShutdown) blockers.push('No matching released shutdown certificate for jobs, handles, provider, and lease');
  const leases = { coordinator: !!workspace.coordinator, provider: !!workspace.provider, recovery: !!workspace.recovery };
  if (Object.values(leases).some(Boolean)) blockers.push('A workspace owner or provider remains registered');
  if (board.publicationPending || asRow(board.delivery)?.state === 'pending') blockers.push('A publication or delivery is pending');
  const activeAttempts = asRows(board.executions).flatMap(row => asRow(row.active) ?? []);
  if (activeAttempts.length) blockers.push('A native attempt is still active');
  const preparations = asRows(board.preparations).map(row => {
    const { id, goalId, runEpoch, executionId, attemptId, phase, outstanding } = row;
    const native = [asRow(row.native), asRow(row.cancelledJob)].filter(job => job !== undefined)
      .map(({ id, generation, status, endTime }) => ({ id, generation, status, endTime }));
    const unresolved = phase !== 'settled' || !Array.isArray(outstanding) || outstanding.length ||
      native.some(job => typeof job.status !== 'string' || job.status === 'running' || typeof job.endTime !== 'number' || !Number.isFinite(job.endTime));
    const historical = unresolved ? reconciledHistoricalPreparation(f, db, board, workspace, row, launcherExits) : undefined;
    if (unresolved && !historical) blockers.push(`Preparation ${String(id)} has unverified native jobs or outstanding resources`);
    return { id, goalId, runEpoch, executionId, attemptId, phase, outstanding, native, historical };
  });
  const exists = db.query<{ found: number }, [string]>("SELECT 1 AS found FROM sqlite_schema WHERE type='table' AND name=?");
  const reservations = exists.get('workspace_operation_queue') ? db.query<Json, [string]>(
    `SELECT epoch, group_id AS groupId, attempt_id AS attemptId, call_id AS callId, state FROM workspace_operation_queue
     WHERE goal_id = ? AND state IN ('waiting','offered','held') ORDER BY seq`,
  ).all(goalId) : undefined;
  if (reservations?.length) blockers.push('A workspace operation reservation remains live');
  const pendingReceipts = db.query<Json, [string]>(
    `SELECT attempt_id AS attemptId, key AS opKey, json_extract(payload, '$.state') AS state FROM workspace_receipts
     WHERE goal_id = ? AND COALESCE(json_extract(payload, '$.state'), '') NOT IN ('succeeded','aborted') ORDER BY attempt_id,key`,
  ).all(goalId);
  if (pendingReceipts.length) blockers.push('A workspace operation receipt remains unresolved');

  const paths = new Set<string>();
  const remember = (value: unknown) => { if (typeof value === 'string') paths.add(value); };
  for (const group of asRows(board.groups)) remember(asRow(group.view)?.cwd);
  for (const execution of asRows(board.executions)) {
    for (const attempt of asRows(execution.history)) remember(attempt.cwd);
    remember(asRow(execution.active)?.cwd);
  }
  const providers = new Map<string, { pid: number; instance: unknown; identities: Set<string> }>();
  const rememberProvider = (provider?: Json) => {
    if (!provider) return;
    remember(provider.mountRoot);
    const { pid, instance } = provider;
    const identity = provider.identity ?? provider.ownerIdentity;
    if (typeof pid !== 'number') return;
    const key = JSON.stringify([pid, instance]);
    let recorded = providers.get(key);
    if (!recorded) providers.set(key, recorded = { pid, instance, identities: new Set() });
    if (typeof identity === 'string') recorded.identities.add(identity);
  };
  rememberProvider(asRow(workspace.provider));
  for (const recovery of asRows(workspace.recoveries)) rememberProvider(asRow(recovery.provider));
  for (const row of f.evidence.trace) {
    if (row.event === 'provider-mount-observed' || row.event === 'fault-cleanup-verified') {
      const provider = asRow(row.provider);
      rememberProvider(provider);
      for (const view of Object.values(asRow(provider?.views) ?? {})) remember(asRow(view)?.cwd);
    }
    if (row.event === 'durable-group-observed') rememberProvider(asRow(asRow(row.workspace)?.provider));
    if (row.event === 'historical-native-admission' || row.event === 'integration-admitted-job' ||
        row.event === 'real-provider-open-awaiting-confirmation') remember(row.cwd);
  }
  const mounts = [...paths].map(path => ({ path, state: mountState(path) }));
  if (mounts.some(mount => mount.state !== 'absent')) blockers.push('A previously observed mount is still present or cannot be checked');
  const providerProcesses = [...providers.values()].map(({ pid, instance, identities }) => ({
    pid, instance, state: identities.size === 1 ? processOwnerState(pid, identities.values().next().value) : 'unknown',
    identityEvidence: identities.size === 1 ? 'recorded' : identities.size ? 'conflicting' : 'unavailable',
  }));
  if (providerProcesses.some(provider => provider.state !== 'stopped')) blockers.push('A known native provider has no verified process exit');
  return { goalId, runEpoch, progress, leases, activeAttempts, preparations, reservations, pendingReceipts, mounts, launcherExits,
    providerProcesses,
    jobAndHandleRelease: verifiedShutdown ? 'durable shutdown certificate' : 'unverified' };
}

async function inspectBlockedPublication(f: InstalledFixture, launcherExits: Json[]) {
  const entry = f.evidence.trace.find(row => row.event === 'entry');
  assert.equal(entry?.scenario, 'native-handoff-interrupt-before-witness', 'This fixture must release its workspace');
  const fault = f.evidence.trace.find(row => row.event === 'installed-process-exited-between-effect-and-receipt');
  const owners = f.evidence.trace.find(row => row.event === 'unwitnessed-publication-processes');
  const batchId = str(fault?.batchId), attemptId = str(fault?.attemptId), goalId = str(owners?.goalId);
  const epoch = owners?.runEpoch, opKey = 'handoff-interrupted-before-witness';
  assert(batchId && attemptId && goalId && typeof epoch === 'number' && Number.isSafeInteger(epoch));
  assert.equal(fault?.boundary, 'physical-write-before-witness');
  const first = launcherExits[0], faultAt = fault?.seq;
  assert(first?.code === 86 && typeof first.seq === 'number' && typeof faultAt === 'number' &&
    first.seq < faultAt && launcherExits.slice(1).length === 2 &&
    launcherExits.slice(1).every(exit => exit.code === 0 && typeof exit.start === 'number' && exit.start > faultAt),
  'The fault and both reopen processes did not exit within their own observed invocation');
  const confirmations = f.evidence.trace.filter(row => row.event === 'stopped-publication-had-no-durable-witness' &&
    row.batchId === batchId && row.attemptId === attemptId && row.state === 'recovery_required');
  assert.equal(confirmations.length, 2, 'Both reopen attempts must confirm the original recovery blocker');
  return withStoppedPublicationDb(f, db => {
    const { board } = savedGoal(db);
    const workspace = asRow(board.workspace), coordinator = asRow(workspace?.coordinator), provider = asRow(workspace?.provider);
    const oldCoordinator = asRow(owners?.coordinator), oldProvider = asRow(owners?.provider);
    const pending = asRow(board.publicationPending);
    const sourceGroup = str(pending?.sourceGroup);
    assert(coordinator && provider && sourceGroup && oldCoordinator && oldProvider, 'Blocked publication lacks its original durable owners');
    assert.deepEqual([workspace?.goalId, workspace?.runEpoch, coordinator.pid, coordinator.identity, provider.pid, provider.identity, provider.instance],
      [goalId, epoch, oldCoordinator.pid, oldCoordinator.identity, oldProvider.pid, oldProvider.identity, oldProvider.instance]);
    assert(stoppedProcess(coordinator) && stoppedProcess(provider), 'The protected publication still has a live original owner');
    assert(!asRow(workspace?.recovery)?.owner && !asRow(workspace?.delivery)?.owner, 'Another operation still owns the workspace');
    assert.deepEqual([pending?.batchId, pending?.state, pending?.issuedAttemptIds], [batchId, 'recovery_required', [attemptId]]);
    assert(![...asRows(board.publications), ...asRows(board.sealedBatches)].some(row => row.batchId === batchId), 'The unwitnessed batch was certified');
    const executions = asRows(board.executions).filter(row => row.active);
    assert.equal(executions.length, 1, 'Unrelated preparation remains active');
    const execution = executions[0]!, attempt = asRow(execution.active);
    const preparations = asRows(board.preparations).filter(row => row.phase !== 'settled');
    assert.equal(preparations.length, 1, 'Unrelated preparation remains unsettled');
    const prep = preparations[0]!, native = asRow(prep.native), nativeRef = asRow(attempt?.nativeJob);
    const instance = str(provider.instance);
    assert(attempt && instance && str(attempt.cwd) && str(attempt.rootIdentity)?.startsWith(`${instance}:`) &&
      str(provider.mountRoot) && str(native?.id) && Number.isSafeInteger(native?.generation));
    assert.deepEqual([attempt.attemptId, attempt.runEpoch, attempt.parentSid, attempt.group, prep.goalId, prep.runEpoch, prep.parentSid,
      prep.attemptId, prep.executionId, prep.group, native?.id, native?.generation],
    [attemptId, epoch, coordinator.session, sourceGroup, goalId, epoch, coordinator.session, attemptId,
      execution.id, sourceGroup, nativeRef?.id, nativeRef?.generation]);
    assert(Array.isArray(prep.outstanding) && prep.outstanding.length === 2 &&
      prep.outstanding.includes('native-job') && prep.outstanding.includes('child'), 'The stopped owner retained an unexplained preparation resource');
    assert(!prep.cancelledJob && (prep.transfers === undefined || Array.isArray(prep.transfers) && !prep.transfers.length));
    assert(foregroundOperationSettled(db, goalId, attemptId), 'The stopped attempt still owns or cannot prove a separate operation');
    const mounts = [str(attempt.cwd)!, str(provider.mountRoot)!].map(path => ({ path, state: mountState(path) }));
    assert(mounts.every(mount => mount.state === 'absent'), 'The old provider or expert view is still accessible');
    const receipts = db.query<Json, [string]>(
      `SELECT attempt_id AS attemptId, key AS opKey, json_extract(payload, '$.state') AS state,
       json_extract(payload, '$.kind') AS kind, json_extract(payload, '$.runEpoch') AS epoch,
       json_extract(payload, '$.result.batchId') AS batchId FROM workspace_receipts
       WHERE goal_id=? AND COALESCE(json_extract(payload,'$.state'),'') NOT IN ('succeeded','aborted')`,
    ).all(goalId);
    assert.deepEqual(receipts, [{ attemptId, opKey, state: 'pending', kind: 'contribution', epoch, batchId }]);
    const journals = db.query<{ payload: string; batchId: string }, [string]>(
      `SELECT payload, batch_id AS batchId FROM workspace_publication_plans WHERE goal_id=?
       AND COALESCE(json_extract(payload,'$.state'),'') NOT IN ('published','aborted','aborted_partial')`,
    ).all(goalId);
    assert.deepEqual(journals.map(journal => journal.batchId), [batchId], 'Another unverified publication remains');
    const journal = journals[0];
    const plan = journal && asRow(JSON.parse(journal.payload));
    const intent = asRow(plan?.intent), recovery = asRow(plan?.recovery), executor = asRow(plan?.executor);
    assert(recovery, 'The original pending journal lost its recovery record');
    assert.deepEqual([plan?.id, plan?.kind, plan?.state, plan?.sourceGroup, plan?.inFlight, recovery?.witness, plan?.receipts,
      intent?.goalId, intent?.runEpoch, intent?.attemptId, intent?.opKey, executor?.pid, executor?.identity, executor?.providerInstance],
    [batchId, 'handoff', 'recovery_required', sourceGroup, 0, undefined, [], goalId, epoch, attemptId, opKey,
      coordinator.pid, coordinator.identity, provider.instance]);
    return { goalId, runEpoch: epoch, batchId, attemptId, pendingReceipts: receipts, journal: { state: plan?.state, inFlight: plan?.inFlight },
      mounts, launcherExits, confirmations: confirmations.map(row => row.seq), ownerPids: [coordinator.pid, provider.pid],
      nativeJob: { id: native?.id, generation: native?.generation, lastStatus: native?.status, terminalResult: 'unavailable' },
      jobAndHandleRelease: 'stopped original in-process owner and provider; publication authority remains blocked' };
  });
}

export async function verifyTeamCleanup(f: InstalledFixture, stopDaemon: (() => Promise<void>) | undefined,
  options: { expectingUnwitnessedPublication?: boolean } = {}) {
  const blockers: string[] = [];
  const launcherExits = observedLauncherExits(f, blockers);
  const expectedBlocked = options.expectingUnwitnessedPublication === true;
  let proof: Json | undefined;
  try {
    proof = expectedBlocked ? await inspectBlockedPublication(f, launcherExits) : inspectCleanup(f, blockers, launcherExits);
  } catch (error) { blockers.push(`Durable cleanup inspection: ${String(error)}`); }
  try { f.gitState('paired-final-git'); }
  catch (error) { blockers.push(`Final Git inspection: ${String(error)}`); }
  f.evidence.note('team-cleanup-check', { ...proof, blockers: [...blockers] });
  const observation = f.evidence.daemonObservation;
  const daemonDir = observation?.directory;
  const scoped = () => observation?.inScope() === true && daemonDir === f.env.OMP_DAEMON_DIR && f.env.OMP_DAEMON_TCP === undefined;
  let daemon: Json = { state: 'unverified' };
  if (!stopDaemon || !observation || !daemonDir || !scoped()) {
    blockers.push('No verified fixture-owned daemon scope for shutdown');
  } else {
    let noLaunchEvidence = false;
    let shutdown: { status: string; pid?: number } = { status: 'not-observed' };
    try { observation.readProcesses(); }
    catch (error) { blockers.push(`Isolated daemon worker evidence: ${String(error)}`); }
    try {
      shutdown = await observation.requestShutdown();
      if (shutdown.status === 'unconfirmed') blockers.push('The private daemon did not acknowledge the authenticated shutdown request');
    } catch (error) { blockers.push(`Isolated daemon authenticated shutdown: ${String(error)}`); }
    for (const result of await observation.waitForProcesses()) {
      if (result.status === 'rejected') blockers.push(`Isolated daemon identity wait: ${String(result.reason)}`);
      else if (result.value.state !== 'stopped') blockers.push(`Private daemon PID ${result.value.pid} had no verified exit by the wait deadline`);
    }
    try {
      if (!scoped()) throw new Error('Private daemon scope changed during verification');
      if (FileLock.isHeld(join(daemonDir, 'daemon.lock'))) blockers.push('A private daemon still owns its lock after exit verification');
      if (mountState(join(daemonDir, 'handover.json')) !== 'absent') blockers.push('Private daemon handover is unresolved');
      noLaunchEvidence = ['daemon.db', 'launch.claim', 'start-failure.json'].every(file => mountState(join(daemonDir, file)) === 'absent');
    } catch (error) { blockers.push(`Isolated daemon control records: ${String(error)}`); }
    try {
      if (!scoped()) throw new Error('Private daemon scope changed before runtime directory removal');
      await stopDaemon();
      observation.readProcesses(true);
      const processes = [...observation.processes.values()].map(({ pid, identity, source }) => ({ pid, source,
        state: processOwnerState(pid, identity) }));
      const stopped = processes.length > 0 && processes.every(process => process.state === 'stopped');
      const state = stopped ? 'stopped' : !processes.length && noLaunchEvidence && shutdown.status === 'no-endpoint' ? 'no-launch-observed' : 'unknown';
      daemon = { state, shutdown, processes, runtimeDirectory: mountState(daemonDir) };
      if (state === 'unknown') blockers.push('The exact isolated daemon process did not confirm exit');
      if (daemon.runtimeDirectory !== 'absent') blockers.push('The isolated daemon runtime directory was not removed');
    } catch (error) { blockers.push(`Isolated daemon cleanup: ${String(error)}`); }
  }
  if (!blockers.length && !expectedBlocked) {
    try { f.clean(); }
    catch (error) { blockers.push(`Fixture removal: ${String(error)}`); }
  }
  const disposition = expectedBlocked ? 'verified-blocked' : 'released';
  f.evidence.note('team-cleanup', { state: blockers.length ? 'unverified' : expectedBlocked ? 'verified-blocked' : 'verified',
    disposition: blockers.length ? 'unverified' : disposition, blockers, daemon,
    ...((blockers.length || expectedBlocked) && { retainedFixture: f.dir }) });
  if (blockers.length) throw new Error(`${blockers.join('; ')}. Fixture retained for inspection: ${f.dir}`);
  return disposition;
}
