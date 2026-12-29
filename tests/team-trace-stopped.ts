import { Database } from 'bun:sqlite';
import { copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Process } from '@oh-my-pi/pi-natives';
import { processOwnerState } from '../src/storage/process-identity.ts';
import type { InstalledFixture } from './autonomous-team-evidence.ts';
import type { Json } from './p0-driver.ts';
import { asRow, asRows, num, str } from './team-trace-facts.ts';

export function mountState(path: string) {
  try {
    statSync(path);
    return 'present';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unverified';
  }
}

export function stoppedProcess(row: Json | undefined) {
  const pid = num(row?.pid), identity = str(row?.identity);
  return pid !== undefined && pid !== process.pid && !!identity && processOwnerState(pid, identity) === 'stopped';
}

export function foregroundOperationSettled(db: Database, goalId: string, attemptId: string) {
  const operations = db.query<{ phase: string; job: string | null }, [string, string]>(
    "SELECT phase, json_extract(payload, '$.job') AS job FROM workspace_proof_calls WHERE goal_id=? AND attempt_id=?",
  ).all(goalId, attemptId);
  return operations.length > 0 && operations.every(row => row.phase === 'settled' && row.job === null);
}

export function reconciledHistoricalPreparation(f: InstalledFixture, db: Database, board: Json, workspace: Json, row: Json, launches: Json[]) {
  const goalId = str(workspace.goalId), epoch = num(row.runEpoch), currentEpoch = num(workspace.runEpoch);
  const attemptId = str(row.attemptId), executionId = str(row.executionId), groupId = str(row.group);
  // This alternate proof does not infer a native terminal result or cover work
  // paced by an independently owned job. Only the two in-process records may be stale.
  const holds = row.outstanding;
  if (f.workerThreads !== 0 || row.phase !== 'admitted' || !Array.isArray(holds) || holds.length !== 2 ||
      !holds.includes('native-job') || !holds.includes('child') || row.cancelledJob || row.cancelRequestedAt !== undefined ||
      (row.transfers !== undefined && (!Array.isArray(row.transfers) || row.transfers.length > 0)) ||
      !goalId || row.goalId !== goalId || epoch === undefined || currentEpoch === undefined || epoch >= currentEpoch ||
      !attemptId || !executionId || !groupId) return;
  const recovered = asRows(workspace.recoveries).find(item => item.epoch === epoch);
  const coordinator = asRow(recovered?.coordinator), provider = asRow(recovered?.provider);
  const session = str(coordinator?.session), instance = str(provider?.instance), mountRoot = str(provider?.mountRoot);
  if (!session || row.parentSid !== session || !instance || !mountRoot || !stoppedProcess(coordinator) || !stoppedProcess(provider) ||
      mountState(mountRoot) !== 'absent') return;
  const interrupted = f.evidence.trace.find(event => event.event === 'interrupt-exact-disposable-coordinator-before-result' &&
    event.point === 'handoff' && event.pid === coordinator?.pid);
  const interruption = num(interrupted?.seq);
  if (interruption === undefined) return;
  const interruptedLaunch = launches.find(exit => exit.transport === 'rpc' &&
    typeof exit.start === 'number' && exit.start < interruption && typeof exit.seq === 'number' && exit.seq > interruption &&
    ((typeof exit.code === 'number' && exit.code !== 0) || typeof exit.signal === 'string'));
  if (!interruptedLaunch) return;
  const execution = asRows(board.executions).find(item => item.id === executionId && item.groupId === groupId && !item.active);
  const attempt = asRows(execution?.history).find(item => item.attemptId === attemptId && item.id === executionId &&
    item.runEpoch === epoch && item.parentSid === session && item.member === row.member && item.group === groupId && item.state === 'sealed');
  const job = asRow(row.native), jobRef = asRow(attempt?.nativeJob), view = str(attempt?.cwd);
  if (!str(job?.id) || job?.id !== jobRef?.id || !Number.isSafeInteger(job?.generation) || job?.generation !== jobRef?.generation ||
      job?.ownerId !== row.ownerId || !view || !str(attempt?.rootIdentity)?.startsWith(`${instance}:`) || mountState(view) !== 'absent') return;
  const batchId = str(attempt?.batchId);
  if (!batchId) return;
  const batch = asRows(board.sealedBatches).find(item => item.batchId === batchId && item.producerAttemptId === attemptId &&
    item.ticketId === executionId && item.sourceGroup === groupId &&
    // Older batches omit this flag. The exact sealed attempt and receipt are
    // still required; never treat an explicitly open or superseded batch as sealed.
    (item.sealed === true || item.sealed === undefined) && item.issuerSuperseded === undefined);
  const receiptKey = str(batch && batch.receiptKey);
  if (!receiptKey || !db.query(`SELECT 1 FROM workspace_receipts WHERE goal_id=? AND attempt_id=? AND key=?
      AND json_extract(payload,'$.kind')='contribution' AND json_extract(payload,'$.state')='succeeded'
      AND json_extract(payload,'$.runEpoch')=?
      AND json_extract(payload,'$.result.batchId')=?`).get(goalId, attemptId, receiptKey, epoch, batchId) ||
      !foregroundOperationSettled(db, goalId, attemptId) || db.query(
        `SELECT 1 FROM workspace_proof_state WHERE goal_id=? AND group_id=? AND
         (json_type(payload,'$.fence')='object' OR json_type(payload,'$.issue')='object' OR json_type(payload,'$.restoreIntent')='object')`,
      ).get(goalId, groupId)) return;
  return { epoch, coordinatorPid: coordinator?.pid, providerPid: provider?.pid, interruption,
    launcherExit: interruptedLaunch.seq, batchId,
    nativeTerminalResult: 'unavailable', disposition: 'reconciled-stopped-owner' };
}

export async function withStoppedPublicationDb<T>(f: InstalledFixture, inspect: (db: Database) => T) {
  const observed = f.evidence.trace.find(event => event.event === 'unwitnessed-publication-processes');
  const fault = f.evidence.trace.find(event => event.event === 'installed-process-exited-between-effect-and-receipt');
  const coordinator = asRow(observed?.coordinator), provider = asRow(observed?.provider);
  if (!observed || !fault || !coordinator || fault.pid !== coordinator.pid || !provider || f.workerThreads !== 0) {
    throw new Error('The unwitnessed publication has no exact in-process owner evidence');
  }
  await Promise.all([coordinator, provider].map(async owner => {
    const pid = num(owner?.pid), identity = str(owner?.identity);
    if (pid !== undefined && pid !== process.pid && processOwnerState(pid, identity) === 'active') {
      const handle = Process.fromPid(pid);
      if (handle && processOwnerState(pid, identity) === 'active') await handle.waitForExit({ timeoutMs: 2_500 });
    }
    if (!stoppedProcess(owner)) throw new Error(`Unverified stopped publication process: ${String(pid)}`);
  }));
  const control = join(f.cwd, '.omp', 'conductor');
  const source = join(control, 'state.db');
  const stage = mkdtempSync(join(f.dir, 'blocked-publication-proof-'));
  try {
    const target = join(stage, 'state.db');
    const files = ['', '-wal'];
    const before = files.map(suffix => statSync(source + suffix, { bigint: true, throwIfNoEntry: false }));
    if (!before[0]) throw new Error('The stopped workspace database is missing');
    for (const [index, suffix] of files.entries()) if (before[index]) copyFileSync(source + suffix, target + suffix);
    for (const [index, suffix] of files.entries()) {
      const after = statSync(source + suffix, { bigint: true, throwIfNoEntry: false });
      if (before[index]?.mtimeNs !== after?.mtimeNs || before[index]?.size !== after?.size) {
        throw new Error('The stopped control database or WAL changed during capture');
      }
    }
    // A crash leaves the original Windows SQLite shared-memory sidecar. Let
    // SQLite rebuild the WAL index in the disposable copy; never copy its SHM
    // or allow inspection to mutate the project database.
    using db = new Database(target, { strict: true });
    db.exec('PRAGMA query_only = ON');
    return inspect(db);
  } finally { rmSync(stage, { recursive: true }); }
}
