import type { Database } from 'bun:sqlite';
import { addAbortListener } from 'node:events';
import type { Assignment, Board } from '../planning/model.ts';
import { assertWorkNotCancelled, executions, logicalGroup, PlanError, requireActiveAttempt } from '../planning/plan.ts';
import { currentGoalFormat, firstWorkspaceFormat, relativeResource } from '../storage/control-db.ts';
import { noteWorkspaceSignal, workspaceSignalVersion } from '../storage/workspace-signals.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';
import { pathKey } from '../collaboration/contribution-replay.ts';

const claimMs = 1_500;
const pollMs = 25;
const safePointMs = 300;

type QueueState = 'waiting' | 'offered' | 'held' | 'released' | 'cancelled' | 'expired';
interface QueueRow {
  seq: number;
  ticket_id: string; // Persisted column name; contains the native execution ID.
  group_id: string;
  owner: string;
  scope: string;
  state: QueueState;
  claim_until: number | null;
  bypassed: number;
}
interface Scope {
  group: string;
  paths: string[] | null;
}

function initialize(db: Database) {
  // Persist revocation at the pause commit, even if a waiter only polls after resume.
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_operation_queue (
    seq INTEGER PRIMARY KEY,
    goal_id TEXT NOT NULL, epoch INTEGER NOT NULL, attempt_id TEXT NOT NULL, call_id TEXT NOT NULL,
    ticket_id TEXT NOT NULL, group_id TEXT NOT NULL, owner TEXT NOT NULL, scope TEXT NOT NULL,
    state TEXT NOT NULL, claim_until INTEGER, bypassed INTEGER NOT NULL DEFAULT 0,
    UNIQUE(goal_id, attempt_id, call_id)
  );
  CREATE INDEX IF NOT EXISTS workspace_operation_queue_live
    ON workspace_operation_queue(goal_id, epoch, seq) WHERE state IN ('waiting', 'offered', 'held');
  CREATE TRIGGER IF NOT EXISTS workspace_operation_queue_pause AFTER UPDATE OF snapshot ON goals
  WHEN NEW.format BETWEEN ${firstWorkspaceFormat} AND ${currentGoalFormat}
    AND (json_extract(NEW.snapshot, '$.board.paused') IS NOT json_extract(OLD.snapshot, '$.board.paused')
      OR json_extract(NEW.snapshot, '$.board.groups') IS NOT json_extract(OLD.snapshot, '$.board.groups')) BEGIN
    UPDATE workspace_operation_queue SET state = 'cancelled'
    WHERE goal_id = json_extract(NEW.snapshot, '$.board.workspace.goalId')
      AND epoch = json_extract(NEW.snapshot, '$.board.workspace.runEpoch')
      AND state IN ('waiting', 'offered')
      AND (json_extract(NEW.snapshot, '$.board.paused') = 1 OR group_id IN (
        SELECT json_extract(value, '$.groupId') FROM json_each(NEW.snapshot, '$.board.groups')
        WHERE json_extract(value, '$.state') IN ('paused', 'discarded')
      ));
  END;`);
}

function owner(attempt: Assignment): string {
  return JSON.stringify([attempt.id, attempt.attemptId, attempt.member, attempt.group, attempt.runEpoch,
    attempt.authRev, attempt.generation, attempt.sid, attempt.parentSid, attempt.rootIdentity, attempt.cwd, attempt.version]);
}

function overlaps(a: Scope, b: Scope): boolean {
  if (a.group !== b.group) return false;
  const { paths: rightPaths } = b;
  return a.paths === null || rightPaths === null || a.paths.some(left => rightPaths.some(right =>
    left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)));
}

function advance(board: Board, db: Database, now: number) {
  const workspace = board.workspace!;
  const rows = db.query<QueueRow, [string, number]>(`SELECT seq, ticket_id, group_id, owner, scope, state, claim_until, bypassed
    FROM workspace_operation_queue WHERE goal_id = ? AND epoch = ? AND state IN ('waiting', 'offered', 'held') ORDER BY seq`
  ).all(workspace.goalId, workspace.runEpoch);
  const reserved: Scope[] = [];
  const waiting: { seq: number; scope: Scope; bypassed: number }[] = [];
  const setState = db.query('UPDATE workspace_operation_queue SET state = ? WHERE seq = ?');
  const offer = db.query("UPDATE workspace_operation_queue SET state = 'offered', claim_until = ? WHERE seq = ?");
  const noteBypass = db.query('UPDATE workspace_operation_queue SET bypassed = 1 WHERE seq = ?');

  for (const row of rows) {
    const scope: Scope = { group: row.group_id, ...JSON.parse(row.scope) };
    if (row.state === 'held') {
      reserved.push(scope);
      continue;
    }
    if (row.state === 'offered' && row.claim_until! <= now) {
      setState.run('expired', row.seq);
      noteWorkspaceSignal(db, workspace, 'branch-available', row.group_id);
      continue;
    }
    if (row.ticket_id) {
      const attempt = executions(board).find(execution => execution.id === row.ticket_id)?.active;
      if (!attempt || owner(attempt) !== row.owner) {
        setState.run('cancelled', row.seq);
        if (row.state === 'offered') noteWorkspaceSignal(db, workspace, 'branch-available', row.group_id);
        continue;
      }
      try {
        assertWorkNotCancelled(board, requireActiveAttempt(board, attempt, attempt.sid ?? '', true));
      } catch (error) {
        if (!(error instanceof PlanError)) throw error;
        setState.run('cancelled', row.seq);
        if (row.state === 'offered') noteWorkspaceSignal(db, workspace, 'branch-available', row.group_id);
        continue;
      }
    } else if (!board.groups?.some(group => group.groupId === row.group_id && group.state !== 'discarded')) {
      setState.run('cancelled', row.seq);
      if (row.state === 'offered') noteWorkspaceSignal(db, workspace, 'branch-available', row.group_id);
      continue;
    }
    if (row.state === 'offered') reserved.push(scope);
    else waiting.push({ seq: row.seq, scope, bypassed: row.ticket_id ? row.bypassed : 1 });
  }

  for (let i = 0; i < waiting.length; i++) {
    const current = waiting[i]!;
    if (reserved.some(scope => overlaps(scope, current.scope))) continue;
    // One conflicting bypass lets independent work use otherwise idle resources without starving the older request.
    let blocked = false;
    for (let j = 0; j < i; j++) {
      const earlier = waiting[j]!;
      if (earlier.bypassed && overlaps(earlier.scope, current.scope)) {
        blocked = true;
        break;
      }
    }
    if (blocked) continue;
    offer.run(now + claimMs, current.seq);
    reserved.push(current.scope);
    for (let j = 0; j < i; j++) {
      const earlier = waiting[j]!;
      if (!earlier.bypassed && overlaps(earlier.scope, current.scope)) {
        earlier.bypassed = 1;
        noteBypass.run(earlier.seq);
      }
    }
  }
}

function claim(board: Board, db: Database, seq: number, aborted = false, scope?: string): QueueState {
  const now = Date.now();
  if (aborted) {
    const offered = db.query<{ group_id: string }, [number]>(
      "SELECT group_id FROM workspace_operation_queue WHERE seq=? AND state='offered'",
    ).get(seq);
    db.run("UPDATE workspace_operation_queue SET state = 'cancelled' WHERE seq = ? AND state IN ('waiting', 'offered')", [seq]);
    if (offered) noteWorkspaceSignal(db, board.workspace!, 'branch-available', offered.group_id);
  } else if (scope !== undefined) {
    // An offered scope may be obsolete after a prior writer's checkpoint.
    // Re-enter the same queue position before claiming a different scope.
    db.run(`UPDATE workspace_operation_queue SET scope=?, state='waiting', claim_until=NULL
      WHERE seq=? AND (state='waiting' OR (state='offered' AND claim_until>?)) AND scope<>?`, [scope, seq, now, scope]);
  }
  advance(board, db, now);
  const state = db.query<{ state: QueueState }, [number]>('SELECT state FROM workspace_operation_queue WHERE seq = ?').get(seq)!.state;
  if (state !== 'offered') return state;
  db.run("UPDATE workspace_operation_queue SET state = 'held' WHERE seq = ?", [seq]);
  return 'held';
}

async function runWaitHook(onWait: () => Promise<void>, signal?: AbortSignal): Promise<void> {
  const progress = onWait();
  if (!signal) return progress;
  const abort = Promise.withResolvers<never>();
  using subscription = addAbortListener(signal, () => abort.reject(signal.reason));
  await Promise.race([progress, abort.promise]);
}

export async function acquireOperation(store: WorkspaceStore, attempt: Assignment, callId: string,
  paths: string[] | null, signal?: AbortSignal, onWait?: () => Promise<void>,
  missingParents?: (board: Board, db: Database) => readonly string[]): Promise<void> {
  signal?.throwIfAborted();
  if (!callId.trim()) throw new Error('An operation key is required.');
  const normalized = paths === null ? null : [...new Set(paths.map(path => pathKey(relativeResource(path))))];
  // CompareStringOrdinal may alias non-ASCII names that JS cannot fold.
  const scope = process.platform === 'win32' && normalized?.some(path => /[^\x00-\x7f]/.test(path)) ? null : normalized;
  const fixed = JSON.stringify({ paths: scope });
  const scoped = scope && missingParents ? (board: Board, db: Database) => {
    const parents = missingParents(board, db);
    return parents.length ? JSON.stringify({ paths: [...scope, ...parents] }) : fixed;
  } : undefined;
  const request = store.mutate((board, db) => {
    signal?.throwIfAborted();
    assertWorkNotCancelled(board, requireActiveAttempt(board, attempt, attempt.sid ?? '', true));
    initialize(db);
    const payload = scoped?.(board, db) ?? fixed;
    const { goalId, runEpoch } = board.workspace!;
    const row = db.query<{ seq: number }, [string, number, string, string, string, string, string, string]>(`
      INSERT INTO workspace_operation_queue(goal_id, epoch, attempt_id, call_id, ticket_id, group_id, owner, scope, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'waiting') ON CONFLICT(goal_id, attempt_id, call_id) DO NOTHING RETURNING seq`
    ).get(goalId, runEpoch, attempt.attemptId!, callId, attempt.id, attempt.group!, owner(attempt), payload);
    if (!row) throw new Error('This operation key was already used; it cannot enter again.');
    return { seq: row.seq, state: claim(board, db, row.seq) };
  });
  while (request.state === 'waiting') {
    // Let the caller drive settlement without an open SQLite transaction or a claimed lock.
    if (onWait && !signal?.aborted) {
      try {
        await runWaitHook(onWait, signal);
      } catch (error) {
        store.mutate((board, db) => claim(board, db, request.seq, true));
        throw error;
      }
    }
    if (!signal?.aborted) await Bun.sleep(pollMs);
    request.state = store.mutate((board, db) => {
      const aborted = signal?.aborted === true;
      return claim(board, db, request.seq, aborted, aborted ? undefined : scoped?.(board, db));
    });
  }
  if (request.state === 'held') return;
  signal?.throwIfAborted();
  if (request.state === 'expired') throw new Error('The operation reservation expired before it was claimed.');
  throw new Error('The operation was cancelled or its workspace authorization is no longer current.');
}

export function branchWakeVersion(board: Board, db: Database, groupId: string): number {
  return workspaceSignalVersion(db, board.workspace!, 'branch-available', groupId);
}

/** Reserve a comparator's short turn in the same FIFO as normal write windows. */
export async function acquireBranchSlot(store: WorkspaceStore, groupId: string, options: {
  wait?: boolean; signal?: AbortSignal; lease?: WorkspaceLease; onWait?: () => Promise<void>;
} = {}): Promise<((wake?: boolean) => void) | undefined> {
  const { wait, signal, lease, onWait } = options;
  signal?.throwIfAborted();
  const token = crypto.randomUUID();
  const deadline = wait ? AbortSignal.timeout(safePointMs) : undefined;
  const stop = deadline && signal ? AbortSignal.any([deadline, signal]) : deadline ?? signal;
  const request = store.mutate((board, db) => {
    initialize(db);
    logicalGroup(board, groupId);
    const { goalId, runEpoch } = board.workspace!;
    const { seq } = db.query<{ seq: number }, [string, number, string, string, string, string]>(`
      INSERT INTO workspace_operation_queue(goal_id,epoch,attempt_id,call_id,ticket_id,group_id,owner,scope,state)
      VALUES (?,?,'branch-safe-point',?,'',?,?,?,'waiting') RETURNING seq`
    ).get(goalId, runEpoch, token, groupId, token, '{"paths":null}')!;
    const state = claim(board, db, seq);
    if (state === 'waiting' && !wait) return { seq, state: claim(board, db, seq, true) };
    return { seq, state };
  }, lease);
  const move = (cancel: boolean) => store.mutate((board, db) => claim(board, db, request.seq, cancel), lease);
  while (request.state === 'waiting') {
    if (stop?.aborted) {
      request.state = move(true);
      break;
    }
    if (onWait) try {
      await runWaitHook(onWait, stop);
    } catch (error) {
      request.state = move(true);
      if (!stop?.aborted) throw error;
      break;
    }
    if (!stop?.aborted) await Bun.sleep(pollMs);
    request.state = move(stop?.aborted === true);
  }
  if (request.state !== 'held') {
    signal?.throwIfAborted();
    return;
  }
  return (wake = true) => store.mutate((board, db) => {
    const result = db.run(`UPDATE workspace_operation_queue SET state='released'
      WHERE seq=? AND goal_id=? AND epoch=? AND owner=? AND state='held'`,
    [request.seq, board.workspace!.goalId, board.workspace!.runEpoch, token]);
    if (result.changes) {
      if (wake) noteWorkspaceSignal(db, board.workspace!, 'branch-available', groupId);
      advance(board, db, Date.now());
    }
  }, lease);
}

/** Release in the caller's checkpoint transaction after the operation has drained. */
export function releaseOperationTransaction(board: Board, db: Database, attempt: Assignment, callId: string): void {
  const workspace = board.workspace!;
  if (attempt.runEpoch !== workspace.runEpoch) throw new Error('The operation run epoch changed.');
  const row = db.query<{ seq: number; owner: string; state: QueueState }, [string, string, string]>(`
    SELECT seq, owner, state FROM workspace_operation_queue WHERE goal_id = ? AND attempt_id = ? AND call_id = ?`
  ).get(workspace.goalId, attempt.attemptId!, callId);
  if (!row || row.owner !== owner(attempt) || (row.state !== 'held' && row.state !== 'released')) {
    throw new Error('This attempt does not hold the operation.');
  }
  if (row.state === 'released') return;
  db.run("UPDATE workspace_operation_queue SET state = 'released' WHERE seq = ?", [row.seq]);
  noteWorkspaceSignal(db, workspace, 'branch-available', attempt.group!);
  advance(board, db, Date.now());
}

export function releaseOperation(store: WorkspaceStore, attempt: Assignment, callId: string): void {
  store.mutate((board, db) => releaseOperationTransaction(board, db, attempt, callId));
}
