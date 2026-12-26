import type { Database } from 'bun:sqlite';
import { addAbortListener } from 'node:events';
import type { Assignment, Board } from './model.ts';
import { logicalGroup, planTicket, PlanError, requireActiveAttempt } from './plan.ts';
import { relativeResource } from './store.ts';
import type { WorkspaceStore } from './workspace-store.ts';

const claimMs = 1_500;
const pollMs = 25;

type QueueState = 'waiting' | 'offered' | 'held' | 'released' | 'cancelled' | 'expired';
interface QueueRow {
  seq: number;
  ticket_id: string;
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
  resources: string[];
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
  WHEN NEW.format = 2 BEGIN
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

function requireWriter(board: Board, attempt: Assignment) {
  const active = requireActiveAttempt(board, attempt, attempt.sid ?? '', true);
  const ticket = planTicket(board, active.id);
  const view = logicalGroup(board, active.group).view;
  if (ticket.status !== 'running' || !board.workspace?.coordinator || board.closed || !view ||
    view.epoch !== active.runEpoch || view.generation !== active.generation ||
    view.rootIdentity !== active.rootIdentity || view.cwd !== active.cwd) {
    throw new PlanError('The operation requires a current production attempt and workspace root.');
  }
  return ticket;
}

function overlaps(a: Scope, b: Scope): boolean {
  if (a.resources.some(resource => b.resources.includes(resource))) return true;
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
      continue;
    }
    const attempt = board.tickets.find(ticket => ticket.id === row.ticket_id)?.active;
    if (!attempt || owner(attempt) !== row.owner) {
      setState.run('cancelled', row.seq);
      continue;
    }
    try {
      requireWriter(board, attempt);
    } catch (error) {
      if (!(error instanceof PlanError)) throw error;
      setState.run('cancelled', row.seq);
      continue;
    }
    if (row.state === 'offered') reserved.push(scope);
    else waiting.push({ seq: row.seq, scope, bypassed: row.bypassed });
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

function claim(board: Board, db: Database, seq: number, aborted = false): QueueState {
  if (aborted) db.run("UPDATE workspace_operation_queue SET state = 'cancelled' WHERE seq = ? AND state IN ('waiting', 'offered')", [seq]);
  advance(board, db, Date.now());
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
  paths: string[] | null, signal?: AbortSignal, onWait?: () => Promise<void>): Promise<void> {
  signal?.throwIfAborted();
  if (!callId.trim()) throw new Error('An operation key is required.');
  const normalized = paths === null ? null : [...new Set(paths.map(path => {
    const relative = relativeResource(path);
    return process.platform === 'win32' ? relative.toLowerCase() : relative;
  }))];
  const request = store.mutate((board, db) => {
    signal?.throwIfAborted();
    const ticket = requireWriter(board, attempt);
    initialize(db);
    const scope = JSON.stringify({ paths: normalized, resources: ticket.sharedResources ?? [] });
    const { goalId, runEpoch } = board.workspace!;
    const row = db.query<{ seq: number }, [string, number, string, string, string, string, string, string]>(`
      INSERT INTO workspace_operation_queue(goal_id, epoch, attempt_id, call_id, ticket_id, group_id, owner, scope, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'waiting') ON CONFLICT(goal_id, attempt_id, call_id) DO NOTHING RETURNING seq`
    ).get(goalId, runEpoch, attempt.attemptId!, callId, attempt.id, attempt.group!, owner(attempt), scope);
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
    request.state = store.mutate((board, db) => claim(board, db, request.seq, signal?.aborted));
  }
  if (request.state === 'held') return;
  signal?.throwIfAborted();
  if (request.state === 'expired') throw new Error('The operation reservation expired before it was claimed.');
  throw new Error('The operation was cancelled or its workspace authorization is no longer current.');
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
  advance(board, db, Date.now());
}

export function releaseOperation(store: WorkspaceStore, attempt: Assignment, callId: string): void {
  store.mutate((board, db) => releaseOperationTransaction(board, db, attempt, callId));
}
