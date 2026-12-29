import guidance from '../../prompts/guidance.json';
import type { Database } from 'bun:sqlite';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkPath, digest, isControl, order } from '../baseline/baseline-git.ts';
import { directoryMode } from '../baseline/baseline-files.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { groupAtSyncedRevision, revisionChanges, revisionChildren } from './branch-state.ts';
import { ContributionError } from './contribution-error.ts';
import { recordSaves } from '../collaboration/collaboration.ts';
import { contributionObjects, coversPath, describeDelta, fragmentFiles, fragmentPrerequisites, overlayTree,
  relatedPaths, treeDeltas, type FileDelta, type Fragment, type TreeEntry } from '../collaboration/contribution-replay.ts';
import type { Assignment, Board } from '../planning/model.ts';
import { executions, logicalGroup, type LogicalGroup } from '../planning/plan.ts';
import { recoveredSourceSeed } from '../publication/publication-state.ts';
import { assertStoppedWorkspaceCheckpoint, nativeCheckpointStamp, stoppedWorkspaceTail, workspaceBackend, WorkspaceTransportError,
  type Workspace, type WorkspaceCheckpoint, type WorkspaceMappingProof, type WorkspaceRestoreRelease, type WorkspaceStatus, type WorkspaceTail } from './workspace.ts';
import { stageEvidence, verificationDirectory, verifyMount, type AttestedOpen, type ColdSeedReference, type MountVerification, type PreparedColdRestore,
  type PreparedRestore, type RestoreReference, type RestoreScope,
  type StoppedRestoreProof } from './mount-verification.ts';
import { withContentReader } from '../storage/content-objects.ts';
import { acquireVersionPin, releaseVersionPin } from '../storage/version-store.ts';
import { noteWorkspaceSignal } from '../storage/workspace-signals.ts';
import type { WorkspaceLease, WorkspaceState, WorkspaceStore } from '../storage/workspace-store.ts';

type CallPhase = 'running' | 'held' | 'terminal' | 'settled' | 'abandoned';
// Keep historical reasons readable; new fragments do not classify by an estimated write scope or by Git ignore.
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
  callId: string; attempt: Assignment; paths: string[] | null;
  start: { id: string; seq: number }; phase: CallPhase; terminalSeq?: number;
  success?: boolean; result?: OperationResult; job?: OperationJob;
}
export interface DurableCheckpoint extends WorkspaceCheckpoint {
  generation: number; epoch: number; head: string; workRev: number; operationRefs: string[];
}
interface NativeRoot { cwd: string; rootIdentity: string; generation: number; seq: number; writableHandles: number; instance?: string; }
interface Fence { token: string; epoch: number; kind: 'checkpoint' | 'restore' | 'advance'; generation?: number; }
interface Issue { id: string; seq: number; anomalies: OperationAnomaly[]; files: FileDelta[]; }
type RestorePhase = 'reserved' | 'opening' | 'building_tree' | 'installing' | 'verifying_mapping' | 'verifying_objects' |
  'verifying_content' | 'recapturing' | 'confirming' | 'releasing' | 'confirmed';
type RestorePoint = Pick<WorkspaceCheckpoint, 'id' | 'seq'>;
export type StagedRestoreCheckpoint = RestorePoint & { stamp: string; manifest: string };
type RestoreRoot = Pick<NativeRoot, 'cwd' | 'rootIdentity'>;
interface RestoreProgress {
  phase: RestorePhase;
  epoch: number;
  generation: number;
  providerInstance: string;
  head: string;
  workRev: number;
  previous?: RestorePoint;
  opened?: RestoreRoot;
  native?: RestoreRoot & { generation: number; seq: number; source?: RestorePoint };
  pending?: RestorePoint;
  installed?: RestorePoint;
  pendingSync?: boolean;
  paths?: string[];
  scope?: RestoreScope;
  verifiedObjects?: number;
  verifiedObjectBytes?: number;
  verifiedPaths?: number;
  verifiedPathBytes?: number;
  lastProgressAt: number;
  timingsMs?: Partial<Record<RestorePhase, number>>;
  failure?: { code: string; message: string; effect: 'not_issued' | 'unknown'; transport?: true };
  settled?: 'unchanged';
}
type DiscardApproval = NonNullable<WorkspaceState['epochDiscards']>[string];
interface RestoreBinding {
  generation: number;
  head: string;
  syncedRev: string;
  workRev: number;
  realThrough: string | null;
  checkpointRef: string | null;
  checkpointId: string | null;
  view: LogicalGroup['view'] | null;
}
interface RestoreIntent {
  token: string;
  lease: WorkspaceLease;
  coordinator: WorkspaceState['coordinator'];
  provider: WorkspaceState['provider'];
  mount: Pick<WorkspaceStatus, 'instance' | 'pid' | 'mountRoot' | 'rootIdentity'>;
  prior: RestoreBinding;
  before: WorkspaceTail | null;
  discard?: DiscardApproval;
  scope?: string;
  recoveredSeed?: string;
  operationRefs: string[];
  openIssued?: true;
  install?: { source: RestorePoint; seed: string };
  verified?: { checkpoint: WorkspaceCheckpoint; manifest: string } | { source: RestorePoint; checkpoint?: never; manifest: string } |
    { stage: StagedRestoreCheckpoint; checkpoint?: never };
  /** Durable acceptance while native writer exclusion is still held. */
  authorized?: { stamp: string; proof?: Pick<WorkspaceMappingProof, 'mapping' | 'allocations'> };
}
export interface LedgerState {
  realThrough?: string;
  checkpoint?: DurableCheckpoint;
  checkpointRef?: string;
  restoreCheckpointId?: string;
  restoreProgress?: RestoreProgress;
  restoreIntent?: RestoreIntent;
  restoreReceipt?: { key: string; checkpoint: RestorePoint };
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
  ); CREATE TABLE IF NOT EXISTS workspace_proof_restore_stages (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, token TEXT NOT NULL,
    id TEXT NOT NULL, seq INTEGER NOT NULL, stamp TEXT NOT NULL, manifest TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(goal_id,group_id,token)
  ); CREATE TRIGGER IF NOT EXISTS workspace_proof_restore_stage_insert BEFORE INSERT ON workspace_proof_restore_stages
    WHEN EXISTS (SELECT 1 FROM workspace_proof_restore_stages s
      WHERE s.goal_id=NEW.goal_id AND s.group_id=NEW.group_id AND s.token=NEW.token)
      OR NOT EXISTS (SELECT 1 FROM workspace_proof_state p WHERE p.goal_id=NEW.goal_id AND p.group_id=NEW.group_id
        AND json_extract(p.payload,'$.restoreIntent.token')=NEW.token
        AND json_extract(p.payload,'$.restoreProgress.phase')='verifying_mapping'
        AND json_extract(p.payload,'$.restoreProgress.installed.id')=NEW.id
        AND json_extract(p.payload,'$.restoreProgress.installed.seq')=NEW.seq)
    BEGIN SELECT RAISE(ABORT,'Invalid or replaced workspace restore stage'); END;
  CREATE TRIGGER IF NOT EXISTS workspace_proof_restore_stage_update BEFORE UPDATE ON workspace_proof_restore_stages
    BEGIN SELECT RAISE(ABORT,'Immutable workspace restore stage'); END;
  CREATE TRIGGER IF NOT EXISTS workspace_proof_restore_stage_delete BEFORE DELETE ON workspace_proof_restore_stages
    WHEN EXISTS (SELECT 1 FROM workspace_proof_state p WHERE p.goal_id=OLD.goal_id AND p.group_id=OLD.group_id
      AND json_extract(p.payload,'$.restoreIntent.token')=OLD.token)
    BEGIN SELECT RAISE(ABORT,'Reserved workspace restore stage'); END;
  CREATE TABLE IF NOT EXISTS workspace_proof_bindings (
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

export { ContributionError };

export function ledgerTransaction(board: Board, db: Database, groupId: string): LedgerTransaction {
  if (!board.workspace?.head || !board.workspace.runEpoch || !board.workspace.coordinator) {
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

/** Check a preparation's reservation without loading any checkpoint bodies. */
export function hasRestoreFence(db: Database, lease: WorkspaceLease, groupId: string, token: string): boolean {
  return !!db.query(`SELECT 1 FROM workspace_proof_state WHERE goal_id=? AND group_id=?
    AND json_extract(payload,'$.fence.kind')='restore' AND json_extract(payload,'$.fence.epoch')=?
    AND json_extract(payload,'$.fence.token')=?`).get(lease.goalId, groupId, lease.runEpoch, token);
}

function readStoredLedger(db: Database, { goalId, groupId }: LedgerKey): StoredLedger {
  const row = db.query<{ payload: string }, [string, string]>(
    'SELECT payload FROM workspace_proof_state WHERE goal_id=? AND group_id=?').get(goalId, groupId);
  return row ? JSON.parse(row.payload) : {};
}

function loadLedger(board: Board, db: Database, group: LogicalGroup, workspace: WorkspaceState): LedgerTransaction {
  const { goalId, runEpoch: epoch } = workspace;
  const key = { goalId, groupId: group.groupId };
  const { checkpointId, ...state } = readStoredLedger(db, key);
  const manifest = checkpointId && readNativeCheckpoint(db, key, checkpointId);
  const bound = state.checkpointRef ? db.query<{ payload: string }, [string, string, string]>(
    'SELECT payload FROM workspace_proof_bindings WHERE goal_id=? AND group_id=? AND ref=?',
  ).get(key.goalId, key.groupId, state.checkpointRef) : null;
  const binding: CheckpointBinding | undefined = bound ? JSON.parse(bound.payload) : undefined;
  // Older runs only stored the manifest's first use; their board still names the latest mounted view.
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

/** Check a committed installation for receipt/status readers without loading the native manifest body. */
export function readConfirmedSyncImage(board: Board, db: Database, group: LogicalGroup, revision = group.syncedRev): boolean {
  const workspace = board.workspace;
  if (!workspace || !groupAtSyncedRevision(group, revision, workspace.runEpoch)) return false;
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_proof_state'").get()) return !group.checkpointId;
  const key = { goalId: workspace.goalId, groupId: group.groupId };
  const { checkpointId, checkpointRef, realThrough, fence, issue } = readStoredLedger(db, key);
  if (realThrough || fence || issue || group.checkpointId !== checkpointId) return false;
  if (!checkpointId) return !checkpointRef;
  if (!checkpointRef) {
    // Legacy ledgers used the manifest's first installation as their only binding.
    const point = readNativeCheckpoint(db, key, checkpointId);
    return !!point && point.id === checkpointId && point.head === revision && point.workRev === group.workRev &&
      (group.view?.generation ?? point.generation) === group.mountGeneration;
  }
  const row = db.query<{ payload: string }, [string, string, string, string]>(`SELECT b.payload
    FROM workspace_proof_bindings b JOIN workspace_proof_checkpoints c
    ON c.goal_id=b.goal_id AND c.group_id=b.group_id WHERE b.goal_id=? AND b.group_id=? AND b.ref=? AND c.checkpoint_id=?`)
    .get(key.goalId, key.groupId, checkpointRef, checkpointId);
  if (!row || digest(row.payload) !== checkpointRef) return false;
  const point = JSON.parse(row.payload) as CheckpointBinding;
  return point.id === checkpointId && point.head === revision && point.workRev === group.workRev &&
    point.generation === group.mountGeneration && (!group.view || point.epoch === group.view.epoch);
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

export function writeState(tx: LedgerTransaction) {
  storeLedger(tx, tx.state.checkpoint?.id);
}

function storeLedger({ db, key, state }: LedgerTransaction, checkpointId: string | undefined) {
  const { checkpoint: _checkpoint, ...rest } = state;
  const stored: StoredLedger = { ...rest, checkpointId };
  db.run(`INSERT INTO workspace_proof_state VALUES (?,?,?) ON CONFLICT(goal_id,group_id)
    DO UPDATE SET payload=excluded.payload`, [key.goalId, key.groupId, JSON.stringify(stored)]);
}

export function getCall({ db, key }: LedgerTransaction, attemptId: string, callId: string): OperationRecord | undefined {
  const row = db.query<{ payload: string }, [string, string, string, string]>(
    'SELECT payload FROM workspace_proof_calls WHERE goal_id=? AND group_id=? AND attempt_id=? AND call_id=?',
  ).get(key.goalId, key.groupId, attemptId, callId);
  return row ? JSON.parse(row.payload) as OperationRecord : undefined;
}

export function putCall({ db, key, board }: LedgerTransaction, call: OperationRecord) {
  const previousTerminal = call.phase === 'terminal' && db.query(`SELECT 1 FROM workspace_proof_calls
    WHERE goal_id=? AND group_id=? AND attempt_id=? AND call_id=? AND phase='terminal'`
  ).get(key.goalId, key.groupId, call.attempt.attemptId!, call.callId);
  db.run(`INSERT INTO workspace_proof_calls VALUES (?,?,?,?,?,?) ON CONFLICT(goal_id,group_id,attempt_id,call_id)
    DO UPDATE SET phase=excluded.phase,payload=excluded.payload WHERE phase<>excluded.phase OR payload<>excluded.payload`,
  [key.goalId, key.groupId, call.attempt.attemptId!, call.callId, call.phase, JSON.stringify(call)]);
  if (call.phase === 'terminal' && !previousTerminal) noteWorkspaceSignal(db, board.workspace!, 'branch-terminal', key.groupId);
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

export function terminalWindowGroups(store: WorkspaceStore, lease: WorkspaceLease, groups?: ReadonlySet<string>): string[] {
  if (groups?.size === 0) return [];
  return store.read((board, db) => {
    const mounted = board.groups?.filter(group => group.view?.epoch === lease.runEpoch && (!groups || groups.has(group.groupId)));
    if (!mounted?.length || !db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_proof_calls'").get()) return [];
    const terminal = db.query(`SELECT 1 FROM workspace_proof_calls WHERE goal_id=?1 AND group_id=?2 AND phase='terminal'
      AND NOT EXISTS (SELECT 1 FROM workspace_proof_calls WHERE goal_id=?1 AND group_id=?2 AND phase IN ('running','held')) LIMIT 1`);
    return mounted.flatMap(({ groupId }) => terminal.get(lease.goalId, groupId) ? [groupId] : []);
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
  equivalent: readonly string[], revision: string, superseded: readonly string[] = []): void {
  const { db, key, state } = tx;
  const prior = new Map(previous.map(fragment => [fragment.id, fragment]));
  const retained = new Set(pending.map(fragment => fragment.id));
  const redundant = new Set(equivalent);
  const displaced = new Set(superseded);
  if (retained.size !== pending.length || redundant.size !== equivalent.length ||
    equivalent.some(id => retained.has(id) || !prior.has(id)) || superseded.some(id => !prior.has(id))) {
    throw new ContributionError('AUDIT_UNKNOWN', 'A branch transition assigned a draft to multiple destinations.');
  }
  if (!superseded.length && isDeepStrictEqual(previous, pending)) return;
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
    if (old && updated.revision !== old.revision) record.run(...keys, fragment.id, revision,
      displaced.has(fragment.id) ? 'partially-superseded' : 'rebased', payload);
  }
  for (const fragment of previous) if (!retained.has(fragment.id)) {
    record.run(...keys, fragment.id, revision, displaced.has(fragment.id) ? 'superseded' :
      redundant.has(fragment.id) ? 'equivalent' : 'retired', JSON.stringify(fragment));
  }
  state.draftTransition = true;
}

export function normalizedPaths(paths: string[]): string[] {
  const result = [...new Set(paths.map(path => path.replaceAll('\\', '/')))];
  if (!result.length) throw new ContributionError('INVALID_PATHS', guidance.specifyWindow);
  for (const path of result) {
    checkPath(path);
    if (isControl(path)) throw new ContributionError('INVALID_PATHS', `The control directory is not a workspace resource: ${path}`);
  }
  return result.sort();
}

export function windowsOverlap(a: string[] | null, b: string[] | null): boolean {
  return !a || !b || a.some(path => b.some(other => relatedPaths(path, other)));
}

export function matches(call: OperationRecord, file: FileDelta): boolean {
  // A file save may create its missing parents, but does not own unrelated
  // entries there or gain permission to replace existing ancestor directories.
  const scaffolding = !file.before && file.after?.mode === directoryMode;
  return !call.paths || call.paths.some(scope => coversPath(scope, file.path) || scaffolding && coversPath(file.path, scope));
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

export type CheckpointWorkspace = Pick<Workspace, 'status' | 'capture' | 'checkpoint'>;

export async function verifyRoot(workspace: Pick<Workspace, 'status'>, groupId: string, epoch: number, expected: NativeRoot) {
  const status = await workspace.status();
  const live = status.views[groupId];
  if (status.backend !== workspaceBackend || status.epoch !== epoch || (expected.instance && status.instance !== expected.instance) ||
    !live || live.generation !== expected.generation ||
    live.cwd !== expected.cwd || live.rootIdentity !== expected.rootIdentity || live.seq < expected.seq) {
    throw new ContributionError('STALE_WORKSPACE', `The provider no longer owns the current view for ${groupId}.`);
  }
  if (live.ioFault) throw new ContributionError('WORKSPACE_IO_FAULT', `The provider reported a write fault in ${groupId}.`);
  return { live, instance: status.instance };
}

export async function checkedCapture(workspace: CheckpointWorkspace, groupId: string, epoch: number, root: NativeRoot, durable: boolean) {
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

function checkpointBinding({ group, epoch }: LedgerTransaction, id: string, operationRefs: string[], generation = group.mountGeneration): CheckpointBinding {
  return { id, generation, epoch, head: group.head, workRev: group.workRev, operationRefs };
}

export function recordCheckpoint(tx: LedgerTransaction, point: WorkspaceCheckpoint, changed: boolean, operationRefs: string[]) {
  const { db, key, group } = tx;
  if (changed) group.workRev++;
  const binding = checkpointBinding(tx, point.id, operationRefs);
  const checkpoint: DurableCheckpoint = { ...point, ...binding };
  // The native manifest may be reused after remount or when the draft bytes stay unchanged across a publication.
  const inserted = db.run(`INSERT INTO workspace_proof_checkpoints VALUES (?,?,?,?) ON CONFLICT(goal_id,group_id,checkpoint_id) DO NOTHING`,
    [key.goalId, key.groupId, point.id, JSON.stringify(checkpoint)]);
  if (!inserted.changes) {
    const previous = readNativeCheckpoint(db, key, point.id)!;
    if (!sameManifest(previous, point)) {
      throw new ContributionError('AUDIT_UNKNOWN', 'A native checkpoint ID was reused for a different manifest.');
    }
  }
  return bindCheckpoint(tx, checkpoint, binding);
}

function bindCheckpoint(tx: LedgerTransaction, checkpoint: DurableCheckpoint, binding: CheckpointBinding) {
  tx.state.checkpoint = checkpoint;
  publishCheckpointBinding(tx, binding);
  return checkpoint;
}

function publishCheckpointBinding(tx: LedgerTransaction, binding: CheckpointBinding) {
  const { db, key, group, state } = tx;
  const payload = JSON.stringify(binding);
  const ref = digest(payload);
  db.run('INSERT INTO workspace_proof_bindings VALUES (?,?,?,?) ON CONFLICT(goal_id,group_id,ref) DO NOTHING',
    [key.goalId, key.groupId, ref, payload]);
  group.checkpointId = binding.id;
  state.checkpointRef = ref;
  delete state.restoreCheckpointId;
  delete state.fence;
  storeLedger(tx, binding.id);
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
  const entries = overlayTree(baseline.entries, point.changes).values();
  const verified = new Map<string, number>();
  withContentReader(baseline.root, reader => {
    for (const { path, object, size } of entries) {
      if (!object || verified.get(object) === size) continue;
      try { reader.verify(object, size); }
      catch {
        throw new ContributionError('PREIMAGE_UNAVAILABLE', `Cannot verify the durable preimage for ${path}.`, { path, object });
      }
      verified.set(object, size);
    }
  });
}

interface FinishedWindows { fragments: Fragment[]; results: Map<OperationRecord, OperationResult>; }

export function prepareWindows(key: LedgerKey, baseline: Baseline, previous: WorkspaceCheckpoint | undefined,
  history: Fragment[], point: WorkspaceCheckpoint, calls: OperationRecord[]): FinishedWindows {
  const tree = overlayTree(baseline.entries, point.changes);
  const deltas = treeDeltas(overlayTree(baseline.entries, previous?.changes ?? []), tree, point.changes);
  const objects = contributionObjects(baseline.root);
  const results = new Map<OperationRecord, OperationResult>(calls.map(call => [call, {
    status: call.success ? 'succeeded' : 'failed', changes: [], anomalies: [], checkpointId: point.id,
  }]));
  const revisions = new Map(point.revisions.map(entry => [entry.path, BigInt(entry.revision)]));
  const checkpointSeq = BigInt(point.seq);
  const fragments: Fragment[] = [];
  for (const piece of fragmentFiles(deltas)) {
    let unique: OperationRecord | undefined;
    for (const file of piece) {
      const revision = revisions.get(file.path);
      const owners = revision === undefined || revision > checkpointSeq ? [] : calls.filter(call =>
        matches(call, file) && call.terminalSeq !== undefined &&
        revision > BigInt(call.start.seq) && revision <= BigInt(call.terminalSeq));
      if (owners.length !== 1 || (unique && owners[0] !== unique)) {
        unique = undefined;
        break;
      }
      unique = owners[0];
    }
    const paths = unique?.paths;
    if (paths && !piece.some(file => paths.some(scope => coversPath(scope, file.path)))) {
      // A matching ancestor alone cannot prove this call caused the directory to be created.
      unique = undefined;
    }
    const first = piece[0]!;
    const fragment: Fragment = {
      id: digest(JSON.stringify([key.goalId, key.groupId, point.id, unique?.attempt.attemptId, unique?.callId, first.path])),
      revision: 1, callId: unique?.callId ?? 'unattributed', attemptId: unique?.attempt.attemptId ?? null,
      ticketId: unique?.attempt.id ?? null, member: unique?.attempt.member ?? null, specRev: unique?.attempt.version ?? null,
      seq: point.seq, files: piece.map(file => describeDelta(file, objects)), prerequisites: [],
      status: !unique ? 'unknown' : unique.success ? 'eligible' : 'failed',
    };
    fragment.prerequisites = fragmentPrerequisites(history, fragment);
    history.push(fragment);
    fragments.push(fragment);
    if (unique) results.get(unique)!.changes.push(fragment);
    else {
      // With no unique author, expose the incident without assigning it to any of the writers.
      const anomalies = piece.map(({ path }): OperationAnomaly => ({ path, reason: 'unknown-author' }));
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
  if (finished.fragments.length) {
    db.run('INSERT INTO workspace_save_events(goal_id,group_id,work_rev,checkpoint_ref,changes) VALUES (?,?,?,?,?)',
      [key.goalId, key.groupId, tx.group.workRev, tx.state.checkpointRef!, JSON.stringify(finished.fragments.map(fragment => fragment.id))]);
    recordSaves(tx.board, db);
  }
  for (const [call, result] of finished.results) putCall(tx, { ...call, phase: 'settled', result });
}

function restoreBinding({ group, state }: LedgerTransaction): RestoreBinding {
  return { generation: group.mountGeneration, head: group.head, syncedRev: group.syncedRev, workRev: group.workRev,
    realThrough: state.realThrough ?? null, checkpointRef: state.checkpointRef ?? null,
    checkpointId: state.checkpoint?.id ?? state.restoreCheckpointId ?? null, view: group.view ?? null };
}

function sameManifest(a: WorkspaceCheckpoint, b: WorkspaceCheckpoint) {
  return a.id === b.id && a.seq === b.seq && isDeepStrictEqual(a.changes, b.changes) && isDeepStrictEqual(a.revisions, b.revisions);
}

function pointIdentity({ id, seq }: RestorePoint): RestorePoint { return { id, seq }; }

function registeredMount(provider: WorkspaceState['provider'], mount: RestoreIntent['mount']) {
  return provider?.state === 'mounted' && provider.instance === mount.instance && provider.pid === mount.pid &&
    provider.mountRoot === mount.mountRoot && provider.rootIdentity === mount.rootIdentity;
}

function sameRestoreMount(status: RestoreIntent['mount'], mount: RestoreIntent['mount']) {
  return status.instance === mount.instance && status.pid === mount.pid &&
    status.mountRoot === mount.mountRoot && status.rootIdentity === mount.rootIdentity;
}

function checkMappingProof(proof: WorkspaceMappingProof, ref: RestoreReference, mount: RestoreIntent['mount'],
  root: RestoreRoot, seq: number, checkpointId?: string) {
  if (proof.instance !== ref.instance || proof.epoch !== ref.epoch || proof.group !== ref.groupId ||
      proof.token !== ref.token || proof.generation !== ref.generation || proof.rootIdentity !== root.rootIdentity ||
      proof.mountRoot !== mount.mountRoot || proof.mountIdentity !== mount.rootIdentity || proof.seq !== seq ||
      !/^[a-f0-9]{64}$/.test(proof.checkpointId) || !/^[a-f0-9]{64}$/.test(proof.mapping) || !/^[a-f0-9]{64}$/.test(proof.allocations) ||
      (checkpointId !== undefined && proof.checkpointId !== checkpointId)) {
    throw new ContributionError('AUDIT_UNKNOWN', 'The installed mapping does not match the reserved workspace checkpoint.');
  }
}

function restoreStatus(status: WorkspaceStatus, ref: RestoreReference, mount: RestoreIntent['mount'], root: RestoreRoot, seq: number) {
  const live = status.views[ref.groupId];
  if (status.backend !== workspaceBackend || status.epoch !== ref.epoch || !sameRestoreMount(status, mount) ||
      !live || live.cwd !== root.cwd || live.rootIdentity !== root.rootIdentity || live.generation !== ref.generation) {
    throw new ContributionError('STALE_WORKSPACE', `The provider no longer owns the reserved restore root for ${ref.groupId}.`);
  }
  if (live.ioFault) throw new ContributionError('WORKSPACE_IO_FAULT', `The provider reported a write fault in ${ref.groupId}.`);
  if (live.writableHandles) throw new ContributionError('WRITERS_PENDING', `Writable handles remain in ${ref.groupId}.`);
  if (live.seq !== seq || live.reservation?.token !== ref.token) {
    throw new ContributionError('AUDIT_UNKNOWN', 'The installed workspace reservation or sequence changed.');
  }
  return live;
}

async function verifyRestoreView(workspace: Workspace, ref: RestoreReference, mount: RestoreIntent['mount'], root: RestoreRoot,
  seq: number, proof?: WorkspaceMappingProof) {
  const live = restoreStatus(await workspace.status(), ref, mount, root, seq);
  if (live.reservation?.released || (proof && !isDeepStrictEqual(live.proof, proof))) {
    throw new ContributionError('AUDIT_UNKNOWN', 'The installed workspace mapping is no longer protected for confirmation.');
  }
}

function releaseObserved(status: WorkspaceStatus, ref: RestoreReference, mount: RestoreIntent['mount'], root: RestoreRoot, point: RestorePoint,
  proof?: NonNullable<RestoreIntent['authorized']>['proof']) {
  const live = restoreStatus(status, ref, mount, root, point.seq);
  if (!live.reservation?.released) {
    if (proof && (!live.proof || live.proof.mapping !== proof.mapping || live.proof.allocations !== proof.allocations)) {
      throw new ContributionError('AUDIT_UNKNOWN', 'The accepted restore proof changed before release.');
    }
    if (live.proof) checkMappingProof(live.proof, ref, mount, root, point.seq, point.id);
    return false;
  }
  if (live.proof || live.reservation.released.checkpointId !== point.id || live.reservation.released.seq !== point.seq) {
    throw new ContributionError('AUDIT_UNKNOWN', 'The provider released a different restore checkpoint.');
  }
  return true;
}

function checkRestoreTail(ref: RestoreReference, point: RestorePoint, stamp?: string) {
  const tail = stoppedWorkspaceTail(ref.root, ref.baseline, ref.groupId);
  if (!tail || tail.dirty || tail.generation !== ref.generation || tail.id !== point.id || tail.seq !== point.seq) {
    throw new ContributionError('UNCONFIRMED_TAIL', 'The native durable tail does not match the checkpoint returned for confirmation.');
  }
  const current = nativeCheckpointStamp(ref.root, point.id);
  if (stamp !== undefined && current !== stamp) {
    throw new ContributionError('AUDIT_UNKNOWN', 'The durable checkpoint or receipt changed before confirmation.');
  }
  return current;
}

function restoreOwns(tx: LedgerTransaction, intent: RestoreIntent, progress: RestoreProgress) {
  const { board, group, state, epoch, key } = tx;
  const fence = state.fence;
  const ws = board.workspace!;
  return !!fence && fence.kind === 'restore' && fence.token === intent.token && fence.epoch === epoch &&
    fence.generation === progress.generation && state.triedGeneration === progress.generation &&
    state.restoreIntent?.token === intent.token && intent.lease.goalId === key.goalId && intent.lease.runEpoch === epoch &&
    intent.lease.session === ws.coordinator?.session && progress.epoch === epoch &&
    progress.head === group.head && progress.workRev === group.workRev && progress.providerInstance === intent.mount.instance &&
    group.state !== 'discarded' && isDeepStrictEqual(restoreBinding(tx), intent.prior) &&
    isDeepStrictEqual(ws.coordinator, intent.coordinator) && isDeepStrictEqual(ws.provider, intent.provider);
}

function restoreScope(issue: Issue | undefined, operations: OperationRecord[]) {
  return digest(JSON.stringify([issue ?? null, operations]));
}

function restoreInputs(tx: LedgerTransaction, intent: RestoreIntent) {
  const operations = unfinished(tx);
  const { board, state, key } = tx;
  const recovered = recoveredSourceSeed(board, tx.db, key.groupId);
  if (!isDeepStrictEqual(board.workspace!.epochDiscards?.[key.groupId], intent.discard) ||
      (intent.discard ? restoreScope(state.issue, operations) !== intent.scope : !!state.issue || operations.length !== 0) ||
      (recovered && digest(JSON.stringify(recovered))) !== intent.recoveredSeed) {
    throw new ContributionError('STALE_WORKSPACE', 'Recovery input, discard approval or operation evidence changed.');
  }
  return { operations, recovered };
}

function assertNoRestoreWriters({ board, group, epoch }: LedgerTransaction, generation: number) {
  const firstMount = !group.view && generation === group.mountGeneration;
  const session = board.workspace!.coordinator?.session;
  for (const { active } of executions(board)) {
    if (!active || active.group !== group.groupId) continue;
    // A current reservation has no workspace write authority until it starts against the first verified root.
    if (firstMount && active.state === 'reserved' && active.runEpoch === epoch && active.generation === generation &&
        active.parentSid === session && active.session === session && active.sid === undefined && active.cwd === undefined &&
        active.rootIdentity === undefined && active.nativeJob === undefined) continue;
    throw new ContributionError('WRITERS_PENDING', guidance.settleOldJobs);
  }
}

export function mountSeedEntries(db: Database, disk: Pick<Baseline, 'tree' | 'rootIdentity'>, head: string, goalId: string) {
  const entries = new Map<string, TreeEntry>();
  const replaced = new Set<string>();
  for (const { path, before, after } of revisionChanges(db, disk, disk.tree, head, goalId, undefined, { explicitFileIds: true })) {
    entries.set(path, after ?? { path, mode: 0, object: null, size: 0, fileId: before?.fileId, baseFileId: before?.baseFileId });
    if (before?.mode === directoryMode && after?.mode === directoryMode) replaced.add(path);
  }
  // Installing a replacement directory creates an empty node, so carry retained children too.
  for (const directory of replaced) for (const entry of revisionChildren(db, disk, head, directory, goalId)) {
    if (!entries.has(entry.path)) {
      if (!entry.fileId) throw new ContributionError('AUDIT_UNKNOWN', `Missing retained file identity for ${entry.path}.`);
      entries.set(entry.path, entry);
    }
    if (entry.mode === directoryMode) replaced.add(entry.path);
  }
  return [...entries.values()].sort(order);
}

type RestoreStageKey = [goalId: string, groupId: string, token: string, id: string, seq: number, stamp: string, manifest: string];

function stageKey(key: LedgerKey, token: string, stage: StagedRestoreCheckpoint): RestoreStageKey {
  return [key.goalId, key.groupId, token, stage.id, stage.seq, stage.stamp, stage.manifest];
}

const stagedWhere = 'goal_id=? AND group_id=? AND token=? AND id=? AND seq=? AND stamp=? AND manifest=?';
const promotedStageExists = `SELECT 1 FROM workspace_proof_restore_stages s WHERE ${stagedWhere}
  AND EXISTS (SELECT 1 FROM workspace_proof_checkpoints c
    WHERE c.goal_id=s.goal_id AND c.group_id=s.group_id AND c.checkpoint_id=s.id AND c.payload=s.payload COLLATE BINARY)`;

/** The Worker seals the complete receipt; the owner never materializes its payload to promote it. */
export function stageRestoreCheckpoint(tx: LedgerTransaction, ref: RestoreReference, proof: WorkspaceMappingProof,
  point: WorkspaceCheckpoint, stamp: string): StagedRestoreCheckpoint {
  const { intent, progress } = reservedRestore(tx, ref);
  if (!progress.native || progress.phase !== 'verifying_mapping' || !intent.install || point.id !== proof.checkpointId || point.seq !== proof.seq ||
      progress.installed?.id !== point.id || progress.installed.seq !== point.seq) {
    throw new ContributionError('STALE_WORKSPACE', 'The installed checkpoint no longer belongs to the restore reservation.');
  }
  checkMappingProof(proof, ref, intent.mount, progress.native, progress.native.seq + 1);
  const stage = { ...pointIdentity(point), stamp, manifest: digest(JSON.stringify([point.changes, point.revisions])) };
  const binding = checkpointBinding(tx, point.id, intent.operationRefs, ref.generation);
  tx.db.run('INSERT INTO workspace_proof_restore_stages VALUES (?,?,?,?,?,?,?,?)',
    [...stageKey(tx.key, ref.token, stage), JSON.stringify({ ...point, ...binding })]);
  return stage;
}

export function readStagedRestoreCheckpoint(tx: LedgerTransaction, ref: RestoreReference, stage: StagedRestoreCheckpoint): WorkspaceCheckpoint {
  const row = tx.db.query<{ payload: string }, RestoreStageKey>(
    `SELECT payload FROM workspace_proof_restore_stages WHERE ${stagedWhere}`).get(...stageKey(tx.key, ref.token, stage));
  const point: WorkspaceCheckpoint | undefined = row ? JSON.parse(row.payload) : undefined;
  if (!point || point.id !== stage.id || point.seq !== stage.seq ||
      digest(JSON.stringify([point.changes, point.revisions])) !== stage.manifest) {
    throw new ContributionError('AUDIT_UNKNOWN', 'The staged restore checkpoint is missing or has changed.');
  }
  return point;
}

function promoteRestoreStage({ db, key }: LedgerTransaction, token: string, stage: StagedRestoreCheckpoint) {
  const args = stageKey(key, token, stage);
  const write = db.run(`INSERT INTO workspace_proof_checkpoints (goal_id,group_id,checkpoint_id,payload)
    SELECT goal_id,group_id,id,payload FROM workspace_proof_restore_stages WHERE ${stagedWhere}
    ON CONFLICT(goal_id,group_id,checkpoint_id) DO NOTHING`, args);
  if (!write.changes && !db.query(promotedStageExists).get(...args)) {
    throw new ContributionError('AUDIT_UNKNOWN', 'The staged restore checkpoint could not be promoted.');
  }
}

function dropRestoreStages({ db, key }: LedgerTransaction, token?: string) {
  // Historical stopped restores can predate the stage table.
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_proof_restore_stages'").get()) return;
  if (token) db.run('DELETE FROM workspace_proof_restore_stages WHERE goal_id=? AND group_id=? AND token=?', [key.goalId, key.groupId, token]);
  else db.run('DELETE FROM workspace_proof_restore_stages WHERE goal_id=? AND group_id=?', [key.goalId, key.groupId]);
}

function verifiedPoint(verified: NonNullable<RestoreIntent['verified']>): RestorePoint {
  return 'stage' in verified ? verified.stage : 'source' in verified ? verified.source : verified.checkpoint;
}

function restoredProgress(progress: RestoreProgress, phase: RestorePhase, patch?: Partial<RestoreProgress>) {
  const at = Date.now();
  const elapsed = Math.max(0, at - progress.lastProgressAt);
  progress.timingsMs ??= {};
  progress.timingsMs[progress.phase] = (progress.timingsMs[progress.phase] ?? 0) + elapsed;
  Object.assign(progress, patch, { phase, lastProgressAt: at });
}

function completeRestore(tx: LedgerTransaction, intent: RestoreIntent, progress: RestoreProgress, point: WorkspaceCheckpoint | StagedRestoreCheckpoint) {
  const { group, state, db, key, epoch } = tx;
  const { operations } = restoreInputs(tx, intent);
  const { cwd, rootIdentity } = progress.native!;
  group.mountGeneration = progress.generation;
  group.view = { cwd, rootIdentity, generation: progress.generation, epoch };
  if (intent.discard) {
    const evidence = { checkpointId: progress.previous?.id, seq: progress.previous?.seq ?? 0, issue: state.issue,
      operations: operations.map(call => ({ callId: call.callId, start: call.start, paths: call.paths, attemptId: call.attempt.attemptId })) };
    db.run('INSERT INTO workspace_proof_recoveries VALUES (?,?,?,?)', [key.goalId, key.groupId, progress.generation, JSON.stringify(evidence)]);
    for (const call of operations) putCall(tx, { ...call, phase: 'abandoned', result: {
      status: 'unknown', changes: [], anomalies: state.issue?.anomalies ?? [], checkpointId: progress.previous?.id,
    } });
    delete state.issue;
    delete tx.board.workspace!.epochDiscards![key.groupId];
  }
  const checkpoint = pointIdentity(point);
  restoredProgress(progress, 'confirmed', { installed: checkpoint, pending: undefined, failure: undefined,
    pendingSync: group.syncedRev !== tx.board.workspace!.head });
  state.restoreReceipt = { key: digest(intent.token), checkpoint };
  delete state.restoreIntent;
  if ('stamp' in point) {
    if (!intent.authorized) promoteRestoreStage(tx, intent.token, point);
    else if (!db.query(promotedStageExists).get(...stageKey(key, intent.token, point))) {
      throw new ContributionError('AUDIT_UNKNOWN', 'The promoted restore checkpoint does not match its reserved stage.');
    }
    publishCheckpointBinding(tx, checkpointBinding(tx, point.id, intent.operationRefs));
  } else if (point.id === progress.previous?.id) {
    const prior = state.checkpoint ?? readNativeCheckpoint(db, key, point.id);
    if (!prior || (prior !== point && !sameManifest(prior, point))) {
      throw new ContributionError('AUDIT_UNKNOWN', 'The resumed checkpoint no longer matches its prior manifest.');
    }
    const binding = checkpointBinding(tx, point.id, intent.operationRefs);
    bindCheckpoint(tx, { ...prior, ...binding }, binding);
  } else {
    recordCheckpoint(tx, point, false, intent.operationRefs);
  }
  dropRestoreStages(tx, intent.token);
  return { cwd, rootIdentity };
}

function classifyStoppedRestore(tx: LedgerTransaction, tail: WorkspaceTail | null): 'unchanged' | 'confirmable' | undefined {
  const { restoreIntent: intent, restoreProgress: progress } = tx.state;
  if (!intent || !progress || !restoreOwns(tx, intent, progress)) return;
  const registered = registeredMount(intent.provider, intent.mount);
  if (!progress.opened && (!intent.openIssued || registered) &&
      (tail?.fingerprint ?? null) === (intent.before?.fingerprint ?? null) &&
      (intent.discard || (!tail?.dirty && (tail?.id ?? '') === (intent.prior.checkpointId ?? '') &&
        (tail?.seq ?? 0) === (progress.previous?.seq ?? 0)))) return 'unchanged';
  const native = progress.native;
  const verified = intent.verified;
  const proof = verified && verifiedPoint(verified);
  if (tail && !tail.dirty && tail.generation === progress.generation && proof && proof.id === tail.id && proof.seq === tail.seq &&
      registered && native?.generation === tail.generation && progress.opened &&
      dirname(native.cwd) === intent.mount.mountRoot && native.rootIdentity.startsWith(`${intent.mount.instance}:`) &&
      native.cwd === progress.opened.cwd && native.rootIdentity === progress.opened.rootIdentity &&
      native.seq === (progress.previous?.seq ?? 0) && isDeepStrictEqual(native.source, progress.previous) &&
      progress.pending?.id === proof.id && progress.pending.seq === proof.seq &&
      (!progress.installed || isDeepStrictEqual(progress.installed, progress.pending)) &&
      (intent.install ? intent.install.source.seq === native.seq && proof.seq === native.seq + 1 &&
        (!progress.previous || intent.install.source.id === progress.previous.id) : proof.seq === native.seq) &&
      (progress.phase === 'recapturing' || progress.phase === 'confirming' || (progress.phase === 'releasing' && intent.authorized)) &&
      (!progress.failure || progress.failure.transport)) return 'confirmable';
}

function stoppedRestoreSource(tx: LedgerTransaction, tail: WorkspaceTail | null, verify = true) {
  const { board, key, state } = tx;
  const id = state.restoreIntent!.prior.checkpointId;
  if (!id) return;
  const { root, baselineId } = board.workspace!;
  const previous = state.restoreProgress!.previous;
  const manifest = state.checkpoint ?? readNativeCheckpoint(tx.db, key, id);
  const unavailable = () => new ContributionError('RESTORE_SOURCE_INVALID',
    `The original restore source for ${key.groupId} has a missing or mismatched checkpoint manifest or receipt.`);
  if (!manifest || !tail || !baselineId || !previous || manifest.id !== id ||
      previous.id !== manifest.id || previous.seq !== manifest.seq || manifest.seq > tail.seq) throw unavailable();
  try {
    if (verify) assertStoppedWorkspaceCheckpoint(root, baselineId, key.groupId,
      { id: manifest.id, seq: manifest.seq, generation: tail.generation }, true);
  } catch {
    throw unavailable();
  }
  return manifest;
}

/** Classify durable matches only after the original provider and coordinator are proved stopped. */
export function stoppedRestoreDisposition(tx: LedgerTransaction, tail: WorkspaceTail | null, verifySource = true) {
  const disposition = classifyStoppedRestore(tx, tail);
  if (disposition === 'unchanged') stoppedRestoreSource(tx, tail, verifySource);
  return disposition;
}

function restoreReference(tx: LedgerTransaction, intent: RestoreIntent, progress: RestoreProgress): RestoreReference {
  const { root, rootIdentity, baselineId } = tx.board.workspace!;
  if (!baselineId) throw new ContributionError('AUDIT_UNKNOWN', 'The workspace baseline is not fixed.');
  return { root, rootIdentity, baseline: baselineId, goalId: tx.key.goalId, groupId: tx.key.groupId, epoch: tx.epoch,
    token: intent.token, generation: progress.generation, head: progress.head, workRev: progress.workRev,
    instance: progress.providerInstance };
}

/** Read a reserved restore through a read-only connection. This grants no authority to advance it. */
export function reservedRestore(tx: LedgerTransaction, ref: RestoreReference,
  archivedSeed?: (baseline: Baseline, revision: string) => TreeEntry[]) {
  const { restoreIntent: intent, restoreProgress: progress } = tx.state;
  if (!intent || !progress || !restoreOwns(tx, intent, progress) || !isDeepStrictEqual(restoreReference(tx, intent, progress), ref)) {
    throw new ContributionError('STALE_WORKSPACE', 'Recovery was superseded.');
  }
  const { recovered } = restoreInputs(tx, intent);
  const { checkpoint, restoreCheckpointId } = tx.state;
  const source = checkpoint ?? (restoreCheckpointId ? readNativeCheckpoint(tx.db, tx.key, restoreCheckpointId) : undefined);
  if (restoreCheckpointId && source?.id !== restoreCheckpointId) {
    throw new ContributionError('AUDIT_UNKNOWN', 'The prior native restore manifest is missing or mismatched.');
  }
  return { intent, progress, source, seed: (disk?: Baseline) => {
    if (recovered) return recovered.changes;
    if (checkpoint || ref.head === ref.baseline) return;
    return archivedSeed ? archivedSeed(disk!, ref.head) :
      mountSeedEntries(tx.db, { tree: ref.baseline, rootIdentity: ref.rootIdentity }, ref.head, ref.goalId);
  } };
}

export function stoppedRestoreRequest(tx: LedgerTransaction, tail: WorkspaceTail | null): Extract<MountVerification, { op: 'stopped' }> {
  const { restoreIntent: intent, restoreProgress: progress } = tx.state;
  if (!intent || !progress || !classifyStoppedRestore(tx, tail)) {
    throw new ContributionError('RECOVERY_REQUIRED', `The stopped restore for ${tx.key.groupId} could not be verified.`);
  }
  return { op: 'stopped', ref: restoreReference(tx, intent, progress), tail };
}

/** The exact original intent, reported progress and source are the binding for stopped verification. */
export function stoppedRestoreBinding(tx: LedgerTransaction, tail: WorkspaceTail | null, materializeStage = true) {
  const { restoreIntent: intent, restoreProgress: progress } = tx.state;
  const disposition = classifyStoppedRestore(tx, tail);
  if (!intent || !progress || !disposition) return;
  restoreInputs(tx, intent);
  const source = stoppedRestoreSource(tx, tail, false);
  const binding = digest(JSON.stringify([intent, progress, source]));
  const native: { point: Pick<WorkspaceTail, 'id' | 'seq' | 'generation'>; earlier: boolean }[] = [];
  if (source) native.push({
    point: { id: source.id, seq: source.seq, generation: intent.before?.generation ?? tail!.generation }, earlier: true,
  });
  if (disposition === 'unchanged') return { binding, disposition, native };
  const verified = intent.verified!;
  const stage = 'stage' in verified ? verified.stage : undefined;
  let point: WorkspaceCheckpoint | undefined;
  if ('stage' in verified) {
    if (materializeStage) point = readStagedRestoreCheckpoint(tx, restoreReference(tx, intent, progress), verified.stage);
  } else {
    point = 'source' in verified ? source : verified.checkpoint;
    if (!point || ('source' in verified && (point.id !== verified.source.id || point.seq !== verified.source.seq)) ||
        digest(JSON.stringify([point.changes, point.revisions])) !== verified.manifest) {
      throw new ContributionError('RECOVERY_REQUIRED', `The stopped restore for ${tx.key.groupId} does not match its verified checkpoint.`);
    }
  }
  if (progress.previous?.id !== verifiedPoint(verified).id) native.push({ point: tail!, earlier: false });
  return { binding, disposition, point, stage, native };
}

/** Revalidate the matching Worker proof before retiring the original epoch. */
export function settleStoppedRestore(tx: LedgerTransaction, tail: WorkspaceTail | null, proof: StoppedRestoreProof): boolean {
  const checked = stoppedRestoreBinding(tx, tail, false);
  const { root, baselineId } = tx.board.workspace!;
  if (!checked || checked.binding !== proof.binding || (tail?.fingerprint ?? null) !== proof.tail ||
      (stoppedWorkspaceTail(root, baselineId!, tx.key.groupId)?.fingerprint ?? null) !== proof.tail ||
      checked.native.length !== proof.native.length || checked.native.some(({ point }, i) => {
        const verified = proof.native[i]!;
        return point.id !== verified.id || nativeCheckpointStamp(root, point.id) !== verified.stamp;
      })) return false;
  const { state } = tx;
  const progress = state.restoreProgress!;
  if (checked.disposition === 'unchanged') {
    const token = state.restoreIntent!.token;
    delete state.fence;
    delete state.restoreIntent;
    restoredProgress(progress, progress.phase, { settled: 'unchanged' });
    writeState(tx);
    dropRestoreStages(tx, token);
  } else {
    completeRestore(tx, state.restoreIntent!, progress, checked.stage ?? checked.point!);
  }
  return true;
}

type ColdSeedBorrow = { pending: Promise<PreparedColdRestore>; close(): Promise<void> };
type SharedColdSeed = { pending: Promise<PreparedColdRestore>; directory?: string; abort: AbortController; borrowers: number };
const coldSeeds = new WeakMap<WorkspaceStore, Map<string, SharedColdSeed>>();
const emptyRestoreScope: RestoreScope = { paths: [], count: 0, digest: digest('') };

function borrowColdSeed(store: WorkspaceStore, ref: ColdSeedReference): ColdSeedBorrow {
  let shared = coldSeeds.get(store);
  if (!shared) coldSeeds.set(store, shared = new Map());
  const key = JSON.stringify([ref.goalId, ref.epoch, ref.rootIdentity, ref.baseline, ref.head]);
  let seed = shared.get(key);
  if (!seed) {
    const { root, rootIdentity, goalId, epoch, baseline, head } = ref;
    const abort = new AbortController();
    const directory = head !== baseline ? verificationDirectory() : undefined;
    const pending = verifyMount<PreparedColdRestore>({
      op: 'cold_seed', ref: { root, rootIdentity, goalId, epoch, baseline, head }, seedFile: directory && join(directory, 'seed'),
    }, abort.signal);
    seed = { pending, directory, abort, borrowers: 0 };
    shared.set(key, seed);
  }
  seed.borrowers++;
  const pool = shared, borrowed = seed;
  return {
    pending: seed.pending,
    async close() {
      if (--borrowed.borrowers) return;
      pool.delete(key);
      borrowed.abort.abort();
      await borrowed.pending.catch(() => {});
      if (borrowed.directory) await rm(borrowed.directory, { recursive: true, force: true });
    },
  };
}

async function waitColdSeed(work: Promise<PreparedColdRestore>, signal?: AbortSignal) {
  if (!signal) return work;
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try { return await Promise.race([work, cancelled.promise]); }
  finally { signal.removeEventListener('abort', abort); }
}

const restores = new WeakMap<WorkspaceStore, Map<string, {
  workspace: Workspace; discard: boolean; pending: Promise<RestoreRoot>;
}>>();

type RestoreOptions = {
  discardUnconfirmed?: boolean; signal?: AbortSignal; progress?: (stage: string) => void;
  onReservation?: (token: string) => void;
};

export function recoverGroup(store: WorkspaceStore, workspace: Workspace, groupId: string,
  options: RestoreOptions = {}): Promise<RestoreRoot> {
  let groups = restores.get(store);
  if (!groups) restores.set(store, groups = new Map());
  const discard = options.discardUnconfirmed === true;
  const active = groups.get(groupId);
  if (active && active.workspace === workspace && active.discard === discard) return active.pending;
  if (active) return Promise.reject(new ContributionError('WORKSPACE_BUSY', 'A different restore request already owns this group.'));
  const current = groups;
  const pending = openGroup(store, workspace, groupId, discard, options).finally(() => current.delete(groupId));
  groups.set(groupId, { workspace, discard, pending });
  return pending;
}

async function openGroup(store: WorkspaceStore, workspace: Workspace, groupId: string, discardRequested: boolean,
  { signal, progress: observe, onReservation }: RestoreOptions): Promise<RestoreRoot> {
  signal?.throwIfAborted();
  const status = await workspace.status();
  signal?.throwIfAborted();
  const ws = store.view().workspace!;
  const lease = { goalId: ws.goalId, runEpoch: ws.runEpoch, session: ws.coordinator?.session ?? '' };
  const start = ledger(store, groupId, tx => {
    const { group, state, epoch, board } = tx;
    const provider = board.workspace!.provider;
    if (status.backend !== workspaceBackend || status.epoch !== epoch || (provider && !registeredMount(provider, status))) {
      throw new ContributionError('STALE_WORKSPACE', 'Provider run changed.');
    }
    if (group.state === 'discarded') throw new ContributionError('STALE_WORKSPACE', 'A discarded group cannot be mounted.');
    const live = status.views[groupId];
    const { restoreIntent: current, restoreProgress: progress } = state;
    if (live && current?.authorized && progress?.phase === 'releasing' && restoreOwns(tx, current, progress) &&
        (!progress.failure || progress.failure.transport) && (!discardRequested || current.discard)) {
      return { resume: true as const, intent: current, epoch, generation: progress.generation, restore: undefined,
        needsSeed: false, cold: false, exceptional: false, pins: [], ref: restoreReference(tx, current, progress) };
    }
    if (live && discardRequested) throw new ContributionError('WRITERS_PENDING', guidance.stopProvider);
    const approved = board.workspace!.epochDiscards?.[groupId];
    const discard = approved && approved.epoch < epoch ? approved : undefined;
    if (discardRequested && !discard) {
      throw new ContributionError('UNCONFIRMED_TAIL', 'Approve the exact stopped-epoch tail before discarding.');
    }
    if (state.fence?.epoch === epoch) {
      if (state.fence.kind === 'restore' && state.restoreProgress?.failure?.effect === 'unknown') {
        throw new ContributionError('UNCONFIRMED_TAIL', 'The previous restore may have reached the provider. Stop it and reconcile the exact native tail.',
          state.restoreProgress);
      }
      throw new ContributionError('WORKSPACE_BUSY', 'A workspace checkpoint or recovery is in flight.');
    }
    if (live) {
      const root = mountedRoot(tx);
      if (live.cwd !== root.cwd || live.rootIdentity !== root.rootIdentity || live.generation !== root.generation || live.seq < root.seq) {
        throw new ContributionError('STALE_WORKSPACE', 'Unexpected existing provider view.');
      }
      if (live.ioFault) throw new ContributionError('WORKSPACE_IO_FAULT', `The provider reported a write fault in ${groupId}.`);
      if (live.reservation && !live.reservation.released) {
        throw new ContributionError('AUDIT_UNKNOWN', 'The existing workspace view still owns an unreleased native restore reservation.');
      }
      return { view: { cwd: live.cwd, rootIdentity: live.rootIdentity } };
    }
    const outstanding = unfinished(tx);
    const { root, baselineId } = board.workspace!;
    if (!baselineId) throw new ContributionError('AUDIT_UNKNOWN', 'The workspace baseline is not fixed.');
    const before = stoppedWorkspaceTail(root, baselineId, groupId);
    if (discard && ((before?.fingerprint ?? null) !== discard.tail || group.head !== discard.head ||
      group.workRev !== discard.workRev || group.mountGeneration !== discard.generation)) {
      throw new ContributionError('UNCONFIRMED_TAIL', 'The approved native tail changed before branch restoration.');
    }
    const restore = state.checkpoint ?? (state.restoreCheckpointId ?
      readNativeCheckpoint(tx.db, tx.key, state.restoreCheckpointId) : undefined);
    if (state.restoreCheckpointId && restore?.id !== state.restoreCheckpointId) {
      throw new ContributionError('AUDIT_UNKNOWN', 'The prior native restore manifest is missing or mismatched.');
    }
    const previous = Boolean(group.view || restore || state.triedGeneration);
    const lastGeneration = Math.max(group.mountGeneration, state.triedGeneration ?? 0);
    const generation = previous ? lastGeneration + 1 : group.mountGeneration;
    assertNoRestoreWriters(tx, generation);
    if (outstanding.some(call => call.attempt.runEpoch === epoch)) {
      throw new ContributionError('WRITERS_PENDING', 'This run still owns unresolved operations.');
    }
    if (!discard && (outstanding.length || state.issue || state.fence)) {
      throw new ContributionError('UNCONFIRMED_TAIL', 'The prior run has unresolved operations or an unattributed tail.', {
        checkpointId: state.checkpoint?.id, issue: state.issue, operations: outstanding.map(call => ({ callId: call.callId, paths: call.paths })),
      });
    }
    if (!discard && (restore ? !before || before.dirty || before.id !== restore.id || before.seq !== restore.seq ||
        before.generation !== group.mountGeneration : before && (!previous || before.dirty || before.id || before.seq ||
        before.generation > lastGeneration))) {
      throw new ContributionError('UNCONFIRMED_TAIL', 'The stopped native tail does not match the SQLite-confirmed checkpoint.',
        restore && pointIdentity(restore));
    }
    const recovered = recoveredSourceSeed(board, tx.db, groupId);
    const needsSeed = !!recovered || !state.checkpoint && group.head !== baselineId;
    const cold = !previous && !before && !discard && !recovered;
    const exceptional = !!discard || !!recovered || !!before && !restore ||
      board.workspace!.recoveries?.some(run => run.epoch === (group.view?.epoch ?? restore?.epoch));
    const token = crypto.randomUUID();
    const { instance, pid, mountRoot, rootIdentity } = status;
    const intent: RestoreIntent = { token, lease, coordinator: board.workspace!.coordinator,
      provider, mount: { instance, pid, mountRoot, rootIdentity }, prior: restoreBinding(tx),
      before, discard, scope: discard && restoreScope(state.issue, outstanding),
      recoveredSeed: recovered && digest(JSON.stringify(recovered)), operationRefs: recovered?.operationRefs ?? restore?.operationRefs ?? [] };
    state.triedGeneration = generation;
    state.fence = { token, epoch, generation, kind: 'restore' };
    state.restoreIntent = intent;
    state.restoreProgress = { phase: 'reserved', epoch, generation, providerInstance: instance, head: group.head, workRev: group.workRev,
      previous: restore && pointIdentity(restore), lastProgressAt: Date.now() };
    writeState(tx);
    dropRestoreStages(tx);
    const pins = [...new Set([group.head, restore?.head ?? group.head])].map(revision => acquireVersionPin(tx.db,
      { tree: baselineId, rootIdentity: board.workspace!.rootIdentity }, tx.key.goalId, revision, { purpose: 'mount-restore' }));
    return { resume: false as const, intent, epoch, generation, restore, needsSeed, cold, exceptional, pins,
      ref: restoreReference(tx, intent, state.restoreProgress) };
  }, lease);
  if (start.view) return start.view;

  const { resume, intent, epoch, generation, restore, needsSeed, cold, exceptional, pins, ref } = start;
  using protection = { [Symbol.dispose]() {
    for (const pin of pins) releaseVersionPin(ref.root, pin);
  } };
  let directory: string | undefined;
  let coldSeed: ColdSeedBorrow | undefined;
  let issued = resume;
  let stage = '';
  let objects = 0;
  let paths = 0;
  let objectBytes = 0;
  let pathBytes = 0;
  function owned<T>(apply: (tx: LedgerTransaction, current: RestoreIntent, progress: RestoreProgress) => T) {
    return ledger(store, groupId, tx => {
      const { restoreIntent: current, restoreProgress: progress } = tx.state;
      const ws = tx.board.workspace!;
      if (!current || !progress || current.token !== intent.token || !restoreOwns(tx, current, progress) ||
          ws.root !== ref.root || ws.rootIdentity !== ref.rootIdentity || ws.baselineId !== ref.baseline) {
        throw new ContributionError('STALE_WORKSPACE', 'Recovery was superseded.');
      }
      return apply(tx, current, progress);
    }, lease);
  }
  function update(phase: RestorePhase, patch?: Partial<RestoreProgress>,
    remember?: (tx: LedgerTransaction, current: RestoreIntent, progress: RestoreProgress) => void) {
    owned((tx, current, progress) => {
      restoredProgress(progress, phase, patch);
      remember?.(tx, current, progress);
      writeState(tx);
    });
    const completed = patch?.opened ? 'opened' : phase;
    if (stage !== completed || (patch?.verifiedObjects ?? 0) > objects || (patch?.verifiedPaths ?? 0) > paths ||
        (patch?.verifiedObjectBytes ?? 0) > objectBytes || (patch?.verifiedPathBytes ?? 0) > pathBytes) {
      stage = completed;
      objects = patch?.verifiedObjects ?? objects;
      paths = patch?.verifiedPaths ?? paths;
      objectBytes = patch?.verifiedObjectBytes ?? objectBytes;
      pathBytes = patch?.verifiedPathBytes ?? pathBytes;
      observe?.(stage);
    }
  }
  async function finishAuthorizedRestore(observed?: WorkspaceStatus) {
    const { root, pending, proof } = owned((tx, current, progress) => {
      assertNoRestoreWriters(tx, generation);
      restoreInputs(tx, current);
      if (!current.authorized || !current.verified || !progress.native || !progress.pending ||
          !isDeepStrictEqual(progress.pending, pointIdentity(verifiedPoint(current.verified)))) {
        throw new ContributionError('AUDIT_UNKNOWN', 'The accepted restore no longer has an exact native release binding.');
      }
      return { root: progress.native, pending: progress.pending, proof: current.authorized.proof };
    });
    if (!observed || !releaseObserved(observed, ref, intent.mount, root, pending, proof)) {
      if (!workspace.releaseRestoreView) throw new ContributionError('STALE_WORKSPACE', 'The provider cannot release its restore reservation.');
      const binding: WorkspaceRestoreRelease = { instance: ref.instance, epoch, mountRoot: intent.mount.mountRoot,
        mountIdentity: intent.mount.rootIdentity, group: groupId, generation, seq: pending.seq, checkpointId: pending.id,
        token: ref.token, rootIdentity: root.rootIdentity };
      let lost: WorkspaceTransportError | undefined;
      try { await workspace.releaseRestoreView(binding); }
      catch (error) {
        if (!(error instanceof WorkspaceTransportError)) throw error;
        lost = error;
      }
      if (!releaseObserved(await workspace.status(), ref, intent.mount, root, pending, proof)) {
        throw lost ?? new ContributionError('AUDIT_UNKNOWN', 'The provider did not release the accepted workspace restore.');
      }
    }
    return owned((tx, current, progress) => {
      assertNoRestoreWriters(tx, generation);
      const { authorized, verified } = current;
      if (!authorized || !verified || !isDeepStrictEqual(pending, pointIdentity(verifiedPoint(verified)))) {
        throw new ContributionError('STALE_WORKSPACE', 'The accepted restore changed before readiness.');
      }
      checkRestoreTail(ref, pending, authorized.stamp);
      const point = 'stage' in verified ? verified.stage : 'source' in verified
        ? tx.state.checkpoint ?? readNativeCheckpoint(tx.db, tx.key, verified.source.id) : verified.checkpoint;
      if (!point || ('source' in verified && ('stamp' in point || !isDeepStrictEqual(pointIdentity(point), verified.source) ||
          digest(JSON.stringify([point.changes, point.revisions])) !== verified.manifest))) {
        throw new ContributionError('AUDIT_UNKNOWN', 'The accepted restore checkpoint is missing or has changed.');
      }
      return completeRestore(tx, current, progress, point);
    });
  }

  try {
    onReservation?.(intent.token);
    if (resume) return await finishAuthorizedRestore(status);
    observe?.('reserved');
    const { installRestoreView, restoreBaseIds } = workspace;
    if (!workspace.releaseRestoreView) throw new ContributionError('STALE_WORKSPACE', 'The provider cannot reserve an exclusive restore.');
    if (needsSeed && !workspace.switchView && !(installRestoreView && restoreBaseIds)) {
      throw new ContributionError('STALE_WORKSPACE', 'The provider cannot install the published branch input.');
    }
    let prepared: PreparedRestore = { scope: emptyRestoreScope };
    let coldBaseline: string | undefined;
    if (cold) {
      update('building_tree');
      coldSeed = borrowColdSeed(store, ref);
      const borrowed = await waitColdSeed(coldSeed.pending, signal);
      prepared = borrowed;
      coldBaseline = borrowed.baselineMapping;
    } else if (needsSeed || restore?.changes.length) {
      update('building_tree');
      if (needsSeed) directory = verificationDirectory();
      prepared = await verifyMount<PreparedRestore>({ op: 'prepare', ref, seedFile: directory && join(directory, 'seed') }, signal);
    }
    const { seed, scope } = prepared;
    if (Boolean(seed) !== needsSeed) throw new ContributionError('STALE_WORKSPACE', 'The reserved restore source changed.');
    signal?.throwIfAborted();
    update('opening', { scope }, (tx, current) => {
      assertNoRestoreWriters(tx, generation);
      restoreInputs(tx, current);
      if ((stoppedWorkspaceTail(ref.root, ref.baseline, groupId)?.fingerprint ?? null) !== (intent.before?.fingerprint ?? null)) {
        throw new ContributionError('UNCONFIRMED_TAIL', 'The native tail changed before the restore could be opened.');
      }
      current.openIssued = true;
    });
    signal?.throwIfAborted();
    issued = true;
    const { cwd, rootIdentity, proof: openedProof } = await workspace.openView(groupId, generation, restore?.id, !!intent.discard, intent.token);
    const view = { cwd, rootIdentity };
    if (dirname(cwd) !== intent.mount.mountRoot || !rootIdentity.startsWith(`${intent.mount.instance}:`)) {
      throw new ContributionError('STALE_WORKSPACE', 'The opened root does not belong to the reserved native mount.');
    }
    const root = { ...view, generation, seq: restore?.seq ?? 0, writableHandles: 0, instance: intent.mount.instance };
    update('opening', { opened: view, native: { ...view, generation, seq: root.seq, source: restore && pointIdentity(restore) } });
    let stamp: string | undefined;
    let sourceManifest: string | undefined;
    let restored: WorkspaceCheckpoint;
    const resolveOrigins = restoreBaseIds?.bind(workspace);
    if (openedProof) {
      update('verifying_mapping');
      checkMappingProof(openedProof, ref, intent.mount, view, root.seq, restore?.id);
      const checked = await verifyMount<AttestedOpen>(
        { op: 'attested_open', ref, proof: openedProof, coldBaseline }, signal, undefined, resolveOrigins);
      stamp = checked.stamp;
      sourceManifest = restore && digest(JSON.stringify([restore.changes, restore.revisions]));
      if (checked.manifest !== sourceManifest) {
        throw new ContributionError('AUDIT_UNKNOWN', 'The ledger checkpoint changed during installed mapping verification.');
      }
      restored = restore ?? { id: openedProof.checkpointId, seq: root.seq, changes: [], revisions: [] };
    } else {
      restored = await checkedCapture(workspace, groupId, epoch, root, false);
      if (restored.seq !== root.seq || (restore ? !sameManifest(restore, restored) : restored.changes.length !== 0 || restored.revisions.length !== 0)) {
        throw new ContributionError('AUDIT_UNKNOWN', 'Restored view does not match its SQLite-confirmed checkpoint.');
      }
    }

    let proof = openedProof;
    let point = restored;
    let stagedCheckpoint: StagedRestoreCheckpoint | undefined;
    if (seed) {
      signal?.throwIfAborted();
      await verifyRestoreView(workspace, ref, intent.mount, view, root.seq, openedProof);
      signal?.throwIfAborted();
      update('installing', undefined, (tx, current) => {
        assertNoRestoreWriters(tx, generation);
        restoreInputs(tx, current);
        current.install = { source: pointIdentity(restored), seed: seed.digest };
      });
      signal?.throwIfAborted();
      const seq = restored.seq + 1;
      if (openedProof && installRestoreView && restoreBaseIds) {
        proof = await installRestoreView.call(workspace, groupId, generation, restored.seq, seed, intent.token);
        if (proof) {
          checkMappingProof(proof, ref, intent.mount, view, seq);
          update('verifying_mapping', { installed: { id: proof.checkpointId, seq } });
          stagedCheckpoint = await verifyMount<StagedRestoreCheckpoint>(
            { op: 'attested_checkpoint', ref, proof, coldBaseline }, signal, undefined, resolveOrigins);
          if (stagedCheckpoint.id !== proof.checkpointId || stagedCheckpoint.seq !== seq) {
            throw new ContributionError('AUDIT_UNKNOWN', 'The staged checkpoint does not match the installed mapping proof.');
          }
        } else {
          // The switch already ran. Inspect its current effect rather than issuing it again.
          point = await checkedCapture(workspace, groupId, epoch, { ...root, seq }, false);
        }
      } else {
        if (!workspace.switchView) throw new ContributionError('STALE_WORKSPACE', 'The provider cannot install the published branch input.');
        proof = undefined;
        point = await workspace.switchView(groupId, generation, restored.seq, seed, intent.token);
      }
      stamp = stagedCheckpoint?.stamp;
      const installed = stagedCheckpoint ?? point;
      if (installed.seq !== seq || !/^[0-9a-f]{64}$/.test(installed.id)) {
        throw new ContributionError('AUDIT_UNKNOWN', 'The native branch installation returned an unexpected checkpoint.');
      }
    }

    const pending = pointIdentity(stagedCheckpoint ?? point);
    const needsCheckpoint = !seed && !proof;
    let verified: Partial<RestoreProgress> | undefined;
    if (!proof || exceptional) {
      update('verifying_content', { installed: seed && pending });
      const installed = seed && !stagedCheckpoint
        ? await stageEvidence(directory ??= verificationDirectory(), point.changes, entry => entry, signal) : undefined;
      const counts = await verifyMount<{ files: number; bytes: number; objects: number; objectBytes: number }>({
        op: 'mounted', ref, cwd, rootIdentity, installed, staged: stagedCheckpoint, full: true,
      }, signal, tick => {
        if (tick.stage === 'verifying_objects') {
          update('verifying_objects', { verifiedObjects: tick.files, verifiedObjectBytes: tick.bytes });
        } else {
          update('verifying_content', { verifiedPaths: tick.files, verifiedPathBytes: tick.bytes });
        }
      });
      verified = { verifiedObjects: counts.objects, verifiedObjectBytes: counts.objectBytes,
        verifiedPaths: counts.files, verifiedPathBytes: counts.bytes };
    }
    signal?.throwIfAborted();
    const receipt: RestoreIntent['verified'] = stagedCheckpoint ? { stage: stagedCheckpoint } : restore && pending.id === restore.id
      ? { source: pending, manifest: sourceManifest ?? digest(JSON.stringify([point.changes, point.revisions])) }
      : { checkpoint: point, manifest: digest(JSON.stringify([point.changes, point.revisions])) };
    update(needsCheckpoint ? 'recapturing' : 'confirming', { ...verified, pending, installed: needsCheckpoint ? undefined : pending },
      (tx, current) => {
        assertNoRestoreWriters(tx, generation);
        restoreInputs(tx, current);
        current.verified = receipt;
      });
    // Finish settlement once the evidence is kept, even if its waiter departs.
    if (needsCheckpoint) {
      const confirmed = await checkedCapture(workspace, groupId, epoch, { ...root, seq: point.seq }, true);
      if (!sameManifest(confirmed, point)) {
        throw new ContributionError('AUDIT_UNKNOWN', 'Restored view was modified before it could be confirmed.');
      }
      update('confirming', { installed: pending });
    }
    await verifyRestoreView(workspace, ref, intent.mount, view, pending.seq, proof);
    update('releasing', undefined, (tx, current, progress) => {
      assertNoRestoreWriters(tx, generation);
      restoreInputs(tx, current);
      if (!isDeepStrictEqual(current.verified, receipt) || !isDeepStrictEqual(progress.pending, pending)) {
        throw new ContributionError('STALE_WORKSPACE', 'The verified checkpoint changed before confirmation.');
      }
      const accepted = checkRestoreTail(ref, pending, stamp);
      if (stagedCheckpoint) promoteRestoreStage(tx, current.token, stagedCheckpoint);
      current.authorized = { stamp: accepted, proof: proof && { mapping: proof.mapping, allocations: proof.allocations } };
    });
    return await finishAuthorizedRestore();
  } catch (error) {
    // Only the matching confirmed token may turn a lost final reply into success.
    const recorded = store.read((board, db) => {
      const ws = board.workspace!;
      const group = board.groups?.find(group => group.groupId === groupId);
      if (!group || ws.runEpoch !== epoch || ws.goalId !== lease.goalId || ws.recovery ||
          !isDeepStrictEqual(ws.coordinator, intent.coordinator) || !isDeepStrictEqual(ws.provider, intent.provider)) return;
      const state = readStoredLedger(db, { goalId: lease.goalId, groupId });
      const receipt = state.restoreReceipt;
      if (!state.fence && receipt?.key === digest(intent.token) && state.checkpointId === receipt.checkpoint.id &&
          group.checkpointId === receipt.checkpoint.id && group.view?.epoch === epoch && group.view.generation === generation) {
        return { view: { cwd: group.view.cwd, rootIdentity: group.view.rootIdentity } };
      }
      return state.fence?.token === intent.token && state.restoreProgress ? { failed: true as const } : undefined;
    });
    if (recorded?.view) return recorded.view;
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'WORKSPACE_RESTORE_FAILED';
    const message = error instanceof Error ? error.message : String(error);
    if (recorded?.failed) ledger(store, groupId, tx => {
      const { state } = tx;
      if (state.fence?.token !== intent.token || !state.restoreProgress) return;
      state.restoreProgress.failure = { code, message, effect: issued ? 'unknown' : 'not_issued',
        transport: error instanceof WorkspaceTransportError || undefined };
      if (!issued) {
        delete state.fence;
        delete state.restoreIntent;
      }
      writeState(tx);
      if (!issued) dropRestoreStages(tx, intent.token);
    }, lease);
    if (code === 'UNCONFIRMED') throw new ContributionError('UNCONFIRMED_TAIL', message, restore && pointIdentity(restore));
    throw error;
  } finally {
    try { if (directory) await rm(directory, { recursive: true, force: true }); }
    finally { await coldSeed?.close(); }
  }
}
