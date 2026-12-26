import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkPath, digest, git, isControl, nul, records } from './baseline-git.ts';
import { privatePath, safeControl } from './baseline-files.ts';
import { findBaselineExclusion, type Baseline } from './baseline.ts';
import { revisionTree } from './branch-state.ts';
import { recordSaves } from './collaboration.ts';
import { contributionObjects, coversPath, describeDelta, fragmentFiles, fragmentPrerequisites, overlayTree,
  portableDelta, relatedPaths, treeDeltas, type FileDelta, type Fragment, type TreeEntry } from './contribution-replay.ts';
import type { Assignment, Board } from './model.ts';
import { logicalGroup, type LogicalGroup } from './plan.ts';
import { recoveredSourceSeed } from './publication-state.ts';
import { stoppedWorkspaceTail, type Workspace, type WorkspaceCheckpoint } from './workspace.ts';
import type { WorkspaceLease, WorkspaceState, WorkspaceStore } from './workspace-store.ts';

type CallPhase = 'running' | 'held' | 'terminal' | 'settled' | 'abandoned';
export interface OperationAnomaly { path: string; reason: 'unknown-author' | 'outside-resources' | 'ignored-output' | 'private-path' | 'mixed-generated'; }
export interface OperationResult {
  status: 'pending' | 'succeeded' | 'failed' | 'unknown';
  changes: Fragment[];
  anomalies: OperationAnomaly[];
  checkpointId?: string;
}
export interface OperationJob {
  ids: string[];
  owner?: string;
  foregroundSuccess?: boolean;
  generations?: Record<string, number>;
  terminal?: { id: string; owner: string; status: 'completed' | 'failed' | 'cancelled'; endTime: number }[];
}
export interface OperationRecord {
  callId: string; attempt: Assignment; paths: string[] | null; resources: string[]; generated: string[];
  start: { id: string; seq: number }; phase: CallPhase; terminalSeq?: number;
  success?: boolean; result?: OperationResult; job?: OperationJob;
}
export interface DurableCheckpoint extends WorkspaceCheckpoint {
  generation: number; epoch: number; head: string; workRev: number; operationRefs: string[];
}
interface NativeRoot { cwd: string; rootIdentity: string; generation: number; seq: number; writableHandles: number; }
interface Fence { token: string; epoch: number; kind: 'checkpoint' | 'restore' | 'advance'; generation?: number; }
interface Issue { id: string; seq: number; anomalies: OperationAnomaly[]; files: FileDelta[]; }
export interface LedgerState {
  checkpoint?: DurableCheckpoint;
  checkpointRef?: string;
  restoreCheckpointId?: string;
  fence?: Fence;
  issue?: Issue;
  triedGeneration?: number;
  draftTransition?: boolean;
}
type StoredLedger = Omit<LedgerState, 'checkpoint'> & { checkpointId?: string };
type CheckpointBinding = Pick<DurableCheckpoint, 'id' | 'epoch' | 'generation' | 'head' | 'workRev' | 'operationRefs'>;
export interface LedgerKey { goalId: string; groupId: string; }
export interface LedgerTransaction { db: Database; board: Board; key: LedgerKey; group: LogicalGroup; state: LedgerState; epoch: number; }

function schema(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_proof_state (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(goal_id,group_id)
  ); CREATE TABLE IF NOT EXISTS workspace_proof_checkpoints (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, checkpoint_id TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(goal_id,group_id,checkpoint_id)
  ); CREATE TABLE IF NOT EXISTS workspace_proof_bindings (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, ref TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(goal_id,group_id,ref)
  ); CREATE TABLE IF NOT EXISTS workspace_proof_calls (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, attempt_id TEXT NOT NULL, call_id TEXT NOT NULL,
    phase TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(goal_id,group_id,attempt_id,call_id)
  ); CREATE INDEX IF NOT EXISTS workspace_proof_open ON workspace_proof_calls(goal_id,group_id,phase);
  CREATE TABLE IF NOT EXISTS workspace_proof_fragments (
    position INTEGER PRIMARY KEY, goal_id TEXT NOT NULL, group_id TEXT NOT NULL, change_id TEXT NOT NULL, payload TEXT NOT NULL,
    UNIQUE(goal_id,group_id,change_id)
  ); CREATE INDEX IF NOT EXISTS workspace_proof_history ON workspace_proof_fragments(goal_id,group_id,position);
  CREATE TABLE IF NOT EXISTS workspace_save_events (
    seq INTEGER PRIMARY KEY, goal_id TEXT NOT NULL, group_id TEXT NOT NULL, work_rev INTEGER NOT NULL,
    checkpoint_ref TEXT NOT NULL, changes TEXT NOT NULL,
    UNIQUE(goal_id,group_id,work_rev)
  ); CREATE INDEX IF NOT EXISTS workspace_save_event_cursor ON workspace_save_events(goal_id,seq);
  CREATE TABLE IF NOT EXISTS workspace_proof_pending (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, slot INTEGER NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(goal_id,group_id,slot)
  ); CREATE TABLE IF NOT EXISTS workspace_proof_fragment_transitions (
    position INTEGER PRIMARY KEY, goal_id TEXT NOT NULL, group_id TEXT NOT NULL, change_id TEXT NOT NULL,
    revision TEXT NOT NULL, disposition TEXT NOT NULL, payload TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS workspace_proof_transitions ON workspace_proof_fragment_transitions(goal_id,group_id,change_id,position);
  CREATE TABLE IF NOT EXISTS workspace_proof_recoveries (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, generation INTEGER NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(goal_id,group_id,generation)
  ); CREATE TABLE IF NOT EXISTS workspace_proof_selections (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, selection_id TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(goal_id,group_id,selection_id)
  );`);
}

export class ContributionError extends Error {
  constructor(readonly code: string, message: string, readonly evidence?: unknown) { super(`${code}: ${message}`); }
}

export function ledgerTransaction(board: Board, db: Database, groupId: string): LedgerTransaction {
  if (!board.workspace?.head || (board.workspace.phase !== 'P1' && board.workspace.mode !== 'isolated') ||
    !board.workspace.runEpoch || !board.workspace.coordinator) {
    throw new ContributionError('STALE_WORKSPACE', 'A shared workspace run with a fixed baseline is required.');
  }
  const group = logicalGroup(board, groupId);
  schema(db);
  return loadLedger(board, db, group, board.workspace);
}

/** Query a ledger using the caller's board snapshot without creating schema or requiring a live lease. */
export function readLedger(board: Board, db: Database, groupId: string): LedgerTransaction | undefined {
  const group = board.groups?.find(group => group.groupId === groupId);
  if (!board.workspace || !group) return;
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_proof_state'").get()) {
    if (group.checkpointId) throw new ContributionError('AUDIT_UNKNOWN', 'Group metadata claims a checkpoint without durable proof.');
    return;
  }
  return loadLedger(board, db, group, board.workspace);
}

function loadLedger(board: Board, db: Database, group: LogicalGroup, workspace: WorkspaceState): LedgerTransaction {
  const { goalId, runEpoch: epoch } = workspace;
  const { groupId } = group;
  const key = { goalId, groupId };
  const row = db.query<{ payload: string }, [string, string]>(
    'SELECT payload FROM workspace_proof_state WHERE goal_id=? AND group_id=?').get(goalId, groupId);
  const saved: StoredLedger = row ? JSON.parse(row.payload) : {};
  const { checkpointId, ...state } = saved;
  const manifest = checkpointId && readNativeCheckpoint(db, key, checkpointId);
  const bound = state.checkpointRef ? db.query<{ payload: string }, [string, string, string]>(
    'SELECT payload FROM workspace_proof_bindings WHERE goal_id=? AND group_id=? AND ref=?',
  ).get(key.goalId, groupId, state.checkpointRef) : null;
  const binding: CheckpointBinding | undefined = bound ? JSON.parse(bound.payload) : undefined;
  // Older P0 runs only stored the manifest's first use; their board still names the latest mounted view.
  const checkpoint = !manifest ? undefined : binding ? { ...manifest, ...binding } : group.view ?
    { ...manifest, generation: group.view.generation, epoch: group.view.epoch } : manifest;
  if (group.checkpointId !== checkpointId || checkpointId !== checkpoint?.id ||
    (state.checkpointRef && (!bound || digest(bound.payload) !== state.checkpointRef || binding?.id !== checkpointId)) ||
    (checkpoint && (checkpoint.workRev !== group.workRev || checkpoint.head !== group.head ||
      checkpoint.generation !== group.mountGeneration || checkpoint.epoch !== (group.view?.epoch ?? checkpoint.epoch)))) {
    throw new ContributionError('AUDIT_UNKNOWN', 'Group metadata and durable checkpoint disagree.');
  }
  return { board, db, key, group, state: { ...state, checkpoint }, epoch };
}

export function readNativeCheckpoint(db: Database, key: LedgerKey, checkpointId: string): DurableCheckpoint | undefined {
  const row = db.query<{ payload: string }, [string, string, string]>(
    'SELECT payload FROM workspace_proof_checkpoints WHERE goal_id=? AND group_id=? AND checkpoint_id=?',
  ).get(key.goalId, key.groupId, checkpointId);
  return row ? JSON.parse(row.payload) : undefined;
}

export function ledger<T>(store: WorkspaceStore, groupId: string, read: (tx: LedgerTransaction) => T, lease?: WorkspaceLease): T {
  return store.mutate((board, db) => read(ledgerTransaction(board, db, groupId)), lease);
}

export function writeState({ db, key, state }: LedgerTransaction) {
  const { checkpoint, ...rest } = state;
  const stored: StoredLedger = { ...rest, checkpointId: checkpoint?.id };
  db.run(`INSERT INTO workspace_proof_state VALUES (?,?,?) ON CONFLICT(goal_id,group_id)
    DO UPDATE SET payload=excluded.payload`, [key.goalId, key.groupId, JSON.stringify(stored)]);
}

export function getCall({ db, key }: LedgerTransaction, attemptId: string, callId: string): OperationRecord | undefined {
  const row = db.query<{ payload: string }, [string, string, string, string]>(
    'SELECT payload FROM workspace_proof_calls WHERE goal_id=? AND group_id=? AND attempt_id=? AND call_id=?',
  ).get(key.goalId, key.groupId, attemptId, callId);
  return row ? JSON.parse(row.payload) as OperationRecord : undefined;
}

export function putCall({ db, key }: LedgerTransaction, call: OperationRecord) {
  db.run(`INSERT INTO workspace_proof_calls VALUES (?,?,?,?,?,?) ON CONFLICT(goal_id,group_id,attempt_id,call_id)
    DO UPDATE SET phase=excluded.phase,payload=excluded.payload`,
  [key.goalId, key.groupId, call.attempt.attemptId!, call.callId, call.phase, JSON.stringify(call)]);
}

export function unfinished({ db, key }: LedgerTransaction, attemptId?: string): OperationRecord[] {
  const params = [key.goalId, key.groupId];
  if (attemptId !== undefined) params.push(attemptId);
  return db.query<{ payload: string }, string[]>(`SELECT payload FROM workspace_proof_calls WHERE goal_id=? AND group_id=?
    ${attemptId === undefined ? '' : 'AND attempt_id=?'} AND phase IN ('running','held','terminal') ORDER BY rowid`)
    .all(...params).map(row => JSON.parse(row.payload) as OperationRecord);
}

export function hasHeldOperation({ db, key }: LedgerTransaction): boolean {
  return db.query(`SELECT 1 FROM workspace_proof_calls WHERE goal_id=? AND group_id=? AND phase='held' LIMIT 1`)
    .get(key.goalId, key.groupId) !== null;
}

export function terminalWindowGroups(store: WorkspaceStore, lease: WorkspaceLease): string[] {
  return store.mutate((board, db) => {
    const mounted = new Set(board.groups?.filter(group => group.view?.epoch === lease.runEpoch).map(group => group.groupId));
    if (!mounted.size) return [];
    return db.query<{ group_id: string }, [string]>(`SELECT group_id FROM workspace_proof_calls WHERE goal_id=?
      AND phase IN ('running','held','terminal') GROUP BY group_id HAVING SUM(phase <> 'terminal')=0`)
      .all(lease.goalId).map(row => row.group_id).filter(group => mounted.has(group));
  }, lease);
}

export function fragmentHistory({ db, key, state }: LedgerTransaction): Fragment[] {
  return db.query<{ payload: string }, [string, string]>(state.draftTransition ?
    'SELECT payload FROM workspace_proof_pending WHERE goal_id=? AND group_id=? ORDER BY slot' :
    'SELECT payload FROM workspace_proof_fragments WHERE goal_id=? AND group_id=? ORDER BY position',
  ).all(key.goalId, key.groupId).map(row => JSON.parse(row.payload) as Fragment);
}

export function workspaceSaves(db: Database, goalId: string, after: number, limit = 128):
  { seq: number; groupId: string; workRev: number; head: string; checkpointId: string; fragments: Fragment[] }[] {
  schema(db);
  const fragment = db.query<{ payload: string }, [string, string, string]>(`SELECT payload FROM workspace_proof_fragments
    WHERE goal_id=? AND group_id=? AND change_id=?`);
  return db.query<{ seq: number; groupId: string; workRev: number; changes: string; binding: string }, [string, number, number]>(`
    SELECT event.seq, event.group_id AS groupId, event.work_rev AS workRev, event.changes, point.payload AS binding
    FROM workspace_save_events event JOIN workspace_proof_bindings point
      ON point.goal_id=event.goal_id AND point.group_id=event.group_id AND point.ref=event.checkpoint_ref
    WHERE event.goal_id=? AND event.seq>? ORDER BY event.seq LIMIT ?
  `).all(goalId, after, limit).map(({ seq, groupId, workRev, changes, binding }) => {
    const { id: checkpointId, head } = JSON.parse(binding) as CheckpointBinding;
    return { seq, groupId, workRev, head, checkpointId,
      fragments: (JSON.parse(changes) as string[]).map(id => JSON.parse(fragment.get(goalId, groupId, id)!.payload)) };
  });
}

function archiveFragment({ db, key }: LedgerTransaction, fragment: Fragment) {
  db.run('INSERT INTO workspace_proof_fragments(goal_id,group_id,change_id,payload) VALUES (?,?,?,?)',
    [key.goalId, key.groupId, fragment.id, JSON.stringify(fragment)]);
}

export function replaceDrafts(tx: LedgerTransaction, previous: readonly Fragment[], pending: readonly Fragment[],
  equivalent: readonly string[], revision: string): void {
  const { db, key, state } = tx;
  const prior = new Map(previous.map(fragment => [fragment.id, fragment]));
  const retained = new Set(pending.map(fragment => fragment.id));
  const redundant = new Set(equivalent);
  if (retained.size !== pending.length || redundant.size !== equivalent.length ||
    equivalent.some(id => retained.has(id) || !prior.has(id))) {
    throw new ContributionError('AUDIT_UNKNOWN', 'A branch transition assigned a draft to multiple destinations.');
  }
  if (isDeepStrictEqual(previous, pending)) return;
  const keys: [string, string] = [key.goalId, key.groupId];
  const record = db.query(`INSERT INTO workspace_proof_fragment_transitions
    (goal_id,group_id,change_id,revision,disposition,payload) VALUES (?,?,?,?,?,?)`);
  db.run('DELETE FROM workspace_proof_pending WHERE goal_id=? AND group_id=?', keys);
  for (const [slot, fragment] of pending.entries()) {
    const old = prior.get(fragment.id);
    if (old) {
      if (old.attemptId !== fragment.attemptId || old.member !== fragment.member || old.ticketId !== fragment.ticketId ||
        old.callId !== fragment.callId || old.specRev !== fragment.specRev || old.seq !== fragment.seq || old.revision > fragment.revision) {
        throw new ContributionError('AUDIT_UNKNOWN', `A branch transition changed the provenance of ${fragment.id}.`);
      }
    } else archiveFragment(tx, fragment);
    const prerequisites = fragment.prerequisites.filter(id => !prior.has(id) || retained.has(id));
    const next = prerequisites.length === fragment.prerequisites.length ? fragment : { ...fragment, prerequisites };
    const updated = old && !isDeepStrictEqual(old, next) && next.revision === old.revision ?
      { ...next, revision: next.revision + 1 } : next;
    const payload = JSON.stringify(updated);
    db.run('INSERT INTO workspace_proof_pending VALUES (?,?,?,?)', [...keys, slot, payload]);
    if (old && updated.revision !== old.revision) record.run(...keys, fragment.id, revision, 'rebased', payload);
  }
  for (const fragment of previous) if (!retained.has(fragment.id)) {
    record.run(...keys, fragment.id, revision, redundant.has(fragment.id) ? 'equivalent' : 'retired', JSON.stringify(fragment));
  }
  state.draftTransition = true;
}

export function normalizedPaths(paths: string[]): string[] {
  const result = [...new Set(paths.map(path => path.replaceAll('\\', '/')))];
  if (!result.length) throw new ContributionError('INVALID_PATHS', 'Specify at least one relative path or use the whole-branch window.');
  for (const path of result) {
    checkPath(path);
    if (isControl(path)) throw new ContributionError('INVALID_PATHS', `The control directory is not a workspace resource: ${path}`);
  }
  return result.sort();
}

export function windowsOverlap(a: string[] | null, b: string[] | null): boolean {
  return !a || !b || a.some(path => b.some(other => relatedPaths(path, other)));
}

export function matches(call: OperationRecord, path: string): boolean {
  return !call.paths || call.paths.some(scope => coversPath(scope, path));
}

export function mountedRoot(tx: LedgerTransaction, attempt?: Assignment): NativeRoot {
  const { group, epoch } = tx;
  const view = group.view;
  if (!view || view.epoch !== epoch || view.generation !== group.mountGeneration ||
    (attempt && (attempt.runEpoch !== epoch || attempt.generation !== view.generation || attempt.cwd !== view.cwd ||
      attempt.rootIdentity !== view.rootIdentity))) {
    throw new ContributionError('STALE_WORKSPACE', 'The operation does not own the current workspace root.');
  }
  return { ...view, seq: tx.state.checkpoint?.seq ?? 0, writableHandles: 0 };
}

export async function verifyRoot(workspace: Workspace, groupId: string, epoch: number, expected: NativeRoot) {
  const status = await workspace.status();
  const live = status.views[groupId];
  if (status.backend !== 'winfsp' || status.epoch !== epoch || !live || live.generation !== expected.generation ||
    live.cwd !== expected.cwd || live.rootIdentity !== expected.rootIdentity || live.seq < expected.seq) {
    throw new ContributionError('STALE_WORKSPACE', `The provider no longer owns the current view for ${groupId}.`);
  }
  if (live.ioFault) throw new ContributionError('WORKSPACE_IO_FAULT', `The provider reported a write fault in ${groupId}.`);
  return { live, instance: status.instance };
}

export async function checkedCapture(workspace: Workspace, groupId: string, epoch: number, root: NativeRoot, durable: boolean) {
  const before = await verifyRoot(workspace, groupId, epoch, root);
  if (before.live.writableHandles) throw new ContributionError('WRITERS_PENDING', `Writable handles remain in ${groupId}.`);
  const point = await (durable ? workspace.checkpoint(groupId) : workspace.capture(groupId));
  const after = await verifyRoot(workspace, groupId, epoch, root);
  if (before.instance !== after.instance || !Number.isSafeInteger(point.seq) ||
    point.seq < before.live.seq || point.seq > after.live.seq || !/^[0-9a-f]{64}$/.test(point.id)) {
    throw new ContributionError('AUDIT_UNKNOWN', 'Provider checkpoint identity or sequence changed during capture.');
  }
  if (after.live.writableHandles || point.seq !== after.live.seq) {
    throw new ContributionError(durable ? 'AUDIT_UNKNOWN' : 'WRITERS_PENDING', 'The provider admitted a write during capture.');
  }
  return point;
}

export function recordCheckpoint(tx: LedgerTransaction, point: WorkspaceCheckpoint, changed: boolean, operationRefs: string[]) {
  const { db, key, group, state, epoch } = tx;
  if (changed) group.workRev++;
  const binding: CheckpointBinding = { id: point.id, generation: group.mountGeneration, epoch, head: group.head,
    workRev: group.workRev, operationRefs };
  const checkpoint: DurableCheckpoint = { ...point, ...binding };
  // The native manifest may be reused after remount or when the draft bytes stay unchanged across a publication.
  const inserted = db.run(`INSERT INTO workspace_proof_checkpoints VALUES (?,?,?,?) ON CONFLICT(goal_id,group_id,checkpoint_id) DO NOTHING`,
    [key.goalId, key.groupId, point.id, JSON.stringify(checkpoint)]);
  if (!inserted.changes) {
    const previous = readNativeCheckpoint(db, key, point.id)!;
    if (previous.seq !== point.seq || !isDeepStrictEqual(previous.changes, point.changes) ||
      !isDeepStrictEqual(previous.revisions, point.revisions)) {
      throw new ContributionError('AUDIT_UNKNOWN', 'A native checkpoint ID was reused for a different manifest.');
    }
  }
  const payload = JSON.stringify(binding);
  const ref = digest(payload);
  db.run('INSERT INTO workspace_proof_bindings VALUES (?,?,?,?) ON CONFLICT(goal_id,group_id,ref) DO NOTHING',
    [key.goalId, key.groupId, ref, payload]);
  group.checkpointId = point.id;
  state.checkpoint = checkpoint;
  state.checkpointRef = ref;
  delete state.restoreCheckpointId;
  delete state.fence;
  writeState(tx);
  return checkpoint;
}

export function baselineFileIds({ db, key }: LedgerTransaction, current: WorkspaceCheckpoint, paths: ReadonlySet<string>) {
  const ids = new Map<string, string>();
  const remember = (point: WorkspaceCheckpoint) => {
    for (const { path, baseFileId } of point.changes) {
      if (baseFileId && paths.has(path) && !ids.has(path)) ids.set(path, baseFileId);
    }
  };
  remember(current);
  if (ids.size < paths.size) {
    // A later operation can return the entire subtree to baseline, dropping its live overlay records.
    const history = db.query<{ payload: string }, [string, string, string]>(`SELECT payload FROM workspace_proof_checkpoints
      WHERE goal_id=? AND group_id=? AND checkpoint_id<>? ORDER BY rowid DESC`);
    for (const { payload } of history.iterate(key.goalId, key.groupId, current.id)) {
      remember(JSON.parse(payload));
      if (ids.size === paths.size) break;
    }
  }
  return ids;
}

export function markUnknown(tx: LedgerTransaction, capture: WorkspaceCheckpoint, files: FileDelta[]): Issue {
  const issue: Issue = { id: capture.id, seq: capture.seq, files, anomalies: files.map(file => ({ path: file.path, reason: 'unknown-author' })) };
  tx.state.issue = issue;
  writeState(tx);
  return issue;
}

export function snapshotDeltas(baseline: Baseline, checkpoint: WorkspaceCheckpoint | undefined, point: WorkspaceCheckpoint): FileDelta[] {
  return treeDeltas(overlayTree(baseline.entries, checkpoint?.changes ?? []), overlayTree(baseline.entries, point.changes), point.changes);
}

export function verifyPreimages(baseline: Baseline, point: WorkspaceCheckpoint) {
  const objects = join(safeControl(baseline.root, false), 'objects');
  const verified = new Map<string, number>();
  let buffer: Buffer | undefined;
  for (const { path, object, size } of overlayTree(baseline.entries, point.changes).values()) {
    if (!object || verified.get(object) === size) continue;
    try {
      const fd = openSync(join(objects, object), 'r');
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size !== size) throw new Error('Invalid preimage object size.');
        const hash = createHash('sha256');
        let total = 0;
        buffer ??= Buffer.allocUnsafe(64 * 1024);
        for (let bytes: number; (bytes = readSync(fd, buffer)) > 0;) {
          if ((total += bytes) > size) throw new Error('Preimage object grew while reading.');
          hash.update(bytes === buffer.length ? buffer : buffer.subarray(0, bytes));
        }
        if (total !== size || hash.digest('hex') !== object) throw new Error('Preimage object digest changed.');
      } finally { closeSync(fd); }
    } catch {
      throw new ContributionError('PREIMAGE_UNAVAILABLE', `Cannot verify the durable preimage for ${path}.`, { path, object });
    }
    verified.set(object, size);
  }
}

function ignoredNewPaths(baseline: Baseline, files: FileDelta[], cwd: string) {
  const paths = files.filter(({ before, after }) => !before && after).map(file => file.path);
  if (!paths.length) return new Set<string>();
  const result = git(cwd, ['check-ignore', '--no-index', '--stdin', '-z'], { dir: baseline.repository.gitDir, input: nul(paths) });
  return new Set(result.code === 1 ? [] : records(result.check()));
}

function anomaly(call: OperationRecord | undefined, path: string, baseline: Baseline, ignored: Set<string>): OperationAnomaly['reason'] | undefined {
  if (!call) return 'unknown-author';
  if (path.split('/').some(privatePath)) return 'private-path';
  const excluded = findBaselineExclusion(baseline.workingTree.exclusions, path);
  // A generated-output grant cannot override a baseline review exclusion.
  if (excluded?.review) return 'ignored-output';
  if (call.generated.some(scope => coversPath(scope, path))) return;
  if (ignored.has(path) || excluded) return 'ignored-output';
  if (!call.resources.some(scope => coversPath(scope, path))) return 'outside-resources';
}

interface FinishedWindows { fragments: Fragment[]; results: Map<OperationRecord, OperationResult>; }

export function prepareWindows(key: LedgerKey, baseline: Baseline, previous: WorkspaceCheckpoint | undefined,
  history: Fragment[], point: WorkspaceCheckpoint, calls: OperationRecord[], cwd = baseline.root): FinishedWindows {
  const deltas = snapshotDeltas(baseline, previous, point);
  const ignored = ignoredNewPaths(baseline, deltas, cwd);
  const objects = contributionObjects(baseline.root);
  const results = new Map<OperationRecord, OperationResult>(calls.map(call => [call, {
    status: call.success ? 'succeeded' : 'failed', changes: [], anomalies: [], checkpointId: point.id,
  }]));
  const revisions = new Map(point.revisions.map(entry => [entry.path, BigInt(entry.revision)]));
  const checkpointSeq = BigInt(point.seq);
  const pieces = fragmentFiles(deltas).map(piece => {
    const owners = piece.map(file => {
      const revision = revisions.get(file.path);
      if (revision === undefined || revision > checkpointSeq) return [];
      return calls.filter(call => matches(call, file.path) && call.terminalSeq !== undefined &&
        revision > BigInt(call.start.seq) && revision <= BigInt(call.terminalSeq));
    });
    const owner = owners[0]?.[0];
    const unique = owner && owners.every(matches => matches.length === 1 && matches[0] === owner) ? owner : undefined;
    const generated = piece.map(file => Boolean(unique?.generated.some(scope => coversPath(scope, file.path))));
    const mixed = generated.some(Boolean) && !generated.every(Boolean);
    const anomalies: OperationAnomaly[] = [];
    for (const file of piece) {
      const reason = anomaly(unique, file.path, baseline, ignored) ?? (mixed ? 'mixed-generated' : undefined);
      if (reason) anomalies.push({ path: file.path, reason });
    }
    return { piece, unique, generated, anomalies };
  });
  const blocked = new Set(pieces.filter(piece => piece.anomalies.length).map(piece => piece.unique));
  const fragments: Fragment[] = [];
  for (const { piece, unique, generated, anomalies } of pieces) {
    const first = piece[0]!;
    const fragment: Fragment = {
      id: digest(JSON.stringify([key.goalId, key.groupId, point.id, unique?.attempt.attemptId, unique?.callId, first.path])),
      revision: 1, callId: unique?.callId ?? 'unattributed', attemptId: unique?.attempt.attemptId ?? null,
      ticketId: unique?.attempt.id ?? null, member: unique?.attempt.member ?? null, specRev: unique?.attempt.version ?? null,
      seq: point.seq, files: piece.map(file => describeDelta(file, objects)), prerequisites: [],
      status: !unique ? 'unknown' : blocked.has(unique) ? 'unauthorized' : !unique.success ? 'failed' :
        generated.every(Boolean) ? 'generated' : 'eligible',
    };
    fragment.prerequisites = fragmentPrerequisites(history, fragment);
    history.push(fragment);
    fragments.push(fragment);
    if (unique) {
      const result = results.get(unique)!;
      result.changes.push(fragment);
      result.anomalies.push(...anomalies);
    } else {
      // With no unique author, expose the incident to the window owners without assigning it to any of them.
      for (const result of results.values()) {
        result.status = 'unknown';
        result.anomalies.push(...anomalies);
      }
    }
  }
  return { fragments, results };
}

function stateSlot({ db, key, state }: LedgerTransaction, count: number): number | undefined {
  if (!state.draftTransition || !count) return;
  return db.query<{ slot: number }, [string, string]>(`SELECT COALESCE(MAX(slot)+1,0) AS slot FROM workspace_proof_pending
    WHERE goal_id=? AND group_id=?`).get(key.goalId, key.groupId)!.slot;
}

export function commitWindows(tx: LedgerTransaction, point: WorkspaceCheckpoint, finished: FinishedWindows) {
  const { db, key } = tx;
  let slot = stateSlot(tx, finished.fragments.length);
  for (const fragment of finished.fragments) {
    archiveFragment(tx, fragment);
    if (slot !== undefined) db.run('INSERT INTO workspace_proof_pending VALUES (?,?,?,?)',
      [key.goalId, key.groupId, slot++, JSON.stringify(fragment)]);
  }
  recordCheckpoint(tx, point, finished.fragments.length > 0,
    [...finished.results.keys()].map(call => `${call.attempt.attemptId}/${call.callId}`));
  if (tx.board.workspace?.phase === 'P1' && finished.fragments.length) {
    db.run('INSERT INTO workspace_save_events(goal_id,group_id,work_rev,checkpoint_ref,changes) VALUES (?,?,?,?,?)',
      [key.goalId, key.groupId, tx.group.workRev, tx.state.checkpointRef!, JSON.stringify(finished.fragments.map(fragment => fragment.id))]);
    recordSaves(tx.board, db);
  }
  for (const [call, result] of finished.results) putCall(tx, { ...call, phase: 'settled', result });
}

export async function recoverGroup(store: WorkspaceStore, workspace: Workspace, groupId: string,
  options: { discardUnconfirmed?: boolean } = {}): Promise<{ cwd: string; rootIdentity: string }> {
  const status = await workspace.status();
  const disk = store.baseline();
  const start = ledger(store, groupId, tx => {
    const { group, state, epoch, board } = tx;
    if (status.backend !== 'winfsp' || status.epoch !== epoch) throw new ContributionError('STALE_WORKSPACE', 'Provider run changed.');
    if (group.state === 'discarded') throw new ContributionError('STALE_WORKSPACE', 'A discarded group cannot be mounted.');
    if (state.fence?.epoch === epoch) throw new ContributionError('WORKSPACE_BUSY', 'A workspace checkpoint or recovery is in flight.');
    const live = status.views[groupId];
    if (live) {
      const root = mountedRoot(tx);
      if (live.cwd !== root.cwd || live.rootIdentity !== root.rootIdentity || live.generation !== root.generation || live.seq < root.seq) {
        throw new ContributionError('STALE_WORKSPACE', 'Unexpected existing provider view.');
      }
      if (live.ioFault) throw new ContributionError('WORKSPACE_IO_FAULT', `The provider reported a write fault in ${groupId}.`);
      if (options.discardUnconfirmed) throw new ContributionError('WRITERS_PENDING', 'Stop the old provider before discarding an unconfirmed tail.');
      return { view: { cwd: live.cwd, rootIdentity: live.rootIdentity } };
    }
    const outstanding = unfinished(tx);
    const recovery = board.workspace!.epochDiscards?.[groupId];
    const approvedDiscard = recovery !== undefined && recovery.epoch < epoch;
    if (approvedDiscard) {
      const tail = stoppedWorkspaceTail(disk.root, disk.tree, groupId);
      if ((tail?.fingerprint ?? null) !== recovery.tail || group.head !== recovery.head ||
          group.workRev !== recovery.workRev || group.mountGeneration !== recovery.generation) {
        throw new ContributionError('UNCONFIRMED_TAIL', 'The approved native tail changed before branch restoration.');
      }
    }
    const discard = options.discardUnconfirmed === true || approvedDiscard;
    if (discard && board.workspace!.p2 && !approvedDiscard) {
      throw new ContributionError('UNCONFIRMED_TAIL', 'Approve the exact stopped-epoch tail before discarding.');
    }
    const restore = state.checkpoint ?? (state.restoreCheckpointId ?
      readNativeCheckpoint(tx.db, tx.key, state.restoreCheckpointId) : undefined);
    if (state.restoreCheckpointId && !restore) throw new ContributionError('AUDIT_UNKNOWN', 'The prior native restore manifest is missing.');
    const previous = Boolean(group.view || restore || state.triedGeneration);
    if (previous && board.tickets.some(ticket => ticket.active?.group === groupId)) {
      throw new ContributionError('WRITERS_PENDING', 'Resolve the old group sessions and jobs before remounting.');
    }
    if (outstanding.some(call => call.attempt.runEpoch === epoch)) {
      throw new ContributionError('WRITERS_PENDING', 'This run still owns unresolved operations.');
    }
    if (!discard && (outstanding.length || state.issue || state.fence)) {
      throw new ContributionError('UNCONFIRMED_TAIL', 'The prior run has unresolved operations or an unattributed tail.', {
        checkpointId: state.checkpoint?.id, issue: state.issue, operations: outstanding.map(call => ({ callId: call.callId, paths: call.paths })),
      });
    }
    const generation = previous ? Math.max(group.mountGeneration, state.triedGeneration ?? 0) + 1 : group.mountGeneration;
    const recovered = !state.checkpoint && board.workspace!.p2 ? recoveredSourceSeed(board, tx.db, groupId) : undefined;
    const seed = recovered?.changes ?? (!state.checkpoint && group.head !== disk.tree
      ? portableDelta(overlayTree(disk.entries, []), revisionTree(tx.db, disk, group.head)) : undefined);
    const token = crypto.randomUUID();
    state.triedGeneration = generation;
    state.fence = { token, epoch, generation, kind: 'restore' };
    writeState(tx);
    return { token, epoch, generation, head: group.head, workRev: group.workRev, restore, seed, outstanding,
      issue: state.issue, discard, approvedDiscard, operationRefs: recovered?.operationRefs ?? restore?.operationRefs ?? [] };
  });
  if ('view' in start && start.view) return start.view;
  if (!('token' in start) || !start.token) throw new Error('Workspace recovery reservation is missing.');
  let opened = false;
  try {
    if (start.seed && !workspace.switchView) throw new ContributionError('STALE_WORKSPACE', 'The provider cannot install the published branch input.');
    const view = await workspace.openView(groupId, start.generation, start.restore?.id, start.discard);
    opened = true;
    const root = { ...view, generation: start.generation, seq: start.restore?.seq ?? 0, writableHandles: 0 };
    const restored = await checkedCapture(workspace, groupId, start.epoch, root, false);
    if (restored.seq !== root.seq || snapshotDeltas(disk, start.restore, restored).length) {
      throw new ContributionError('AUDIT_UNKNOWN', 'Restored view does not match its SQLite-confirmed checkpoint.');
    }
    const point = start.seed ?
      await workspace.switchView!(groupId, start.generation, restored.seq, start.seed) : restored;
    const expected: readonly TreeEntry[] = start.seed ?? restored.changes;
    const confirmed = await checkedCapture(workspace, groupId, start.epoch, { ...root, seq: point.seq }, !start.seed);
    if (confirmed.seq !== point.seq || (start.seed !== undefined && (point.seq !== restored.seq + 1 || confirmed.id !== point.id)) ||
      treeDeltas(overlayTree(disk.entries, expected), overlayTree(disk.entries, confirmed.changes), confirmed.changes).length) {
      throw new ContributionError('AUDIT_UNKNOWN', 'Restored view was modified before it could be confirmed.');
    }
    ledger(store, groupId, tx => {
      const { group, state, db, key, epoch } = tx;
      if (state.fence?.token !== start.token || epoch !== start.epoch || group.head !== start.head || group.workRev !== start.workRev) {
        throw new ContributionError('STALE_WORKSPACE', 'Recovery was superseded.');
      }
      group.mountGeneration = start.generation;
      group.view = { ...view, generation: start.generation, epoch };
      if (start.discard) {
        const evidence = { checkpointId: start.restore?.id, seq: root.seq, issue: start.issue,
          operations: start.outstanding.map(call => ({ callId: call.callId, start: call.start, paths: call.paths, attemptId: call.attempt.attemptId })) };
        db.run('INSERT INTO workspace_proof_recoveries VALUES (?,?,?,?)', [key.goalId, groupId, start.generation, JSON.stringify(evidence)]);
        for (const call of start.outstanding) putCall(tx, { ...call, phase: 'abandoned', result: {
          status: 'unknown', changes: [], anomalies: start.issue?.anomalies ?? [], checkpointId: start.restore?.id,
        } });
        delete state.issue;
      }
      recordCheckpoint(tx, confirmed, false, start.operationRefs);
      if (start.approvedDiscard) delete tx.board.workspace!.epochDiscards![groupId];
    });
    return view;
  } catch (error) {
    // If a provider view was opened but not verified, retain its fence. It must be stopped before recovery.
    if (!opened) ledger(store, groupId, tx => {
      if (tx.state.fence?.token === start.token) { delete tx.state.fence; writeState(tx); }
    });
    if (error instanceof Error && 'code' in error && error.code === 'UNCONFIRMED') {
      throw new ContributionError('UNCONFIRMED_TAIL', error.message, { checkpointId: start.restore?.id, seq: start.restore?.seq ?? 0 });
    }
    throw error;
  }
}
