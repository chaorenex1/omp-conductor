import guidance from '../../prompts/guidance.json';
import { isDeepStrictEqual } from 'node:util';
import { syncOutputs } from '../planning/agreements.ts';
import { digest } from '../baseline/baseline-git.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { advanceBranch, revisionTree } from '../workspace/branch-state.ts';
import { checkedCapture, ContributionError, fragmentHistory, getCall, ledger, ledgerTransaction, mountedRoot, recordCheckpoint, recoverGroup, unfinished,
  type LedgerTransaction } from '../workspace/checkpoints.ts';
import { recordDisputes, recordSync, recordSyncPending } from './collaboration.ts';
import { contributionObjects, coversPath, inheritBaselineIdentities, overlayTree, portableDelta, proveReplay, relatedPaths, treeDeltas,
  type Fragment, type Tree } from './contribution-replay.ts';
import { acquireBranchFence, SelectionRetryBudget, type BranchFence } from './contributions.ts';
import { mainlineSteps } from '../publication/external-input.ts';
import { externalLineage } from '../publication/external-lineage.ts';
import { rebaseDrafts, type DraftRebase, type MergeConflict, type MergeProvenance } from './merge.ts';
import type { Assignment, Board } from '../planning/model.ts';
import { branchWakeVersion } from '../workspace/operation-queue.ts';
import { planTicket, requireActiveAttempt, type SharedAssignment } from '../planning/plan.ts';
import { affectedDecisionChanges, rebaseResolvedDrafts, type ResolvedSlot, type SyncChoice } from './sync-resolution.ts';
import type { Workspace, WorkspaceCheckpoint } from '../workspace/workspace.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';

export interface SyncOptions { lease?: WorkspaceLease; signal?: AbortSignal; retryBudget?: SelectionRetryBudget }
export interface SyncResult {
  status: 'current' | 'synced' | 'pending' | 'conflict';
  groupId: string; head: string; targetRev: string; workRev: number;
  conflictIds?: string[]; reason?: string; wakeOn?: unknown;
}
export type SyncRequest = { action: 'propose'; conflictId: string; choice: SyncChoice; replacement?: string | string[] }
  | { action: 'confirm' | 'apply'; decisionId: string };
type Binding = { baseRev: string; targetRev: string; workRev: number; epoch: number; generation: number; checkpointId?: string };
type Grant = { attemptId: string; authRev: number; version: number; sid: string };
type PathGrant = { resources: string[]; generated: string[] };
type Designation = { revision: number; grant: Grant };
type Dispute = { id: string; binding: Binding; conflict: MergeConflict; affectedChangeIds: string[];
  resolver?: Designation; state: 'open' | 'stale' | 'resolved' };
type Decision = { id: string; conflictId: string; resolver: Grant; designationRev: number; allowed: PathGrant; choice: SyncChoice;
  resultRef?: { object: string; size: number }; confirmations: Grant[]; authors: string[]; receipt?: SyncResult };
export type SyncDecision = Omit<Decision, 'resolver' | 'resultRef' | 'confirmations' | 'designationRev' | 'allowed'> &
  { resolverAttemptId: string; confirmed: string[] };
type Inputs = { binding: Binding; base: Tree; work: Tree; target: Tree; drafts: Fragment[]; incoming: Fragment[];
  board: Board; grants: Map<string, PathGrant>; externalRevisions: string[] };
type Comparison = { inputs: Inputs; result: Pick<DraftRebase, 'tree' | 'fragments' | 'equivalent' | 'conflicts'> };

function schema(tx: LedgerTransaction) {
  tx.db.exec(`CREATE TABLE IF NOT EXISTS workspace_sync_status (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(goal_id,group_id)
  ); CREATE TABLE IF NOT EXISTS workspace_sync_disputes (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(goal_id,group_id,id)
  ); CREATE INDEX IF NOT EXISTS workspace_sync_disputes_open ON workspace_sync_disputes(goal_id,group_id,state);
  CREATE TABLE IF NOT EXISTS workspace_sync_decisions (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, id TEXT NOT NULL, conflict_id TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(goal_id,group_id,id), UNIQUE(goal_id,group_id,conflict_id)
  );`);
}

function status(tx: LedgerTransaction, state: SyncResult['status'], details: Partial<SyncResult> = {}): SyncResult {
  return { status: state, groupId: tx.key.groupId, head: tx.group.syncedRev,
    targetRev: tx.board.workspace!.head!, workRev: tx.group.workRev, ...details };
}

function recordStatus(tx: LedgerTransaction, result: SyncResult) {
  tx.db.run(`INSERT INTO workspace_sync_status VALUES (?,?,?) ON CONFLICT(goal_id,group_id)
    DO UPDATE SET payload=excluded.payload`, [tx.key.goalId, tx.key.groupId, JSON.stringify(result)]);
}

export function syncStatus(store: WorkspaceStore, groupId: string, lease?: WorkspaceLease): SyncResult {
  return ledger(store, groupId, tx => {
    schema(tx);
    if (tx.group.syncedRev === tx.board.workspace!.head) return status(tx, 'current');
    const row = tx.db.query<{ payload: string }, [string, string]>(`SELECT payload FROM workspace_sync_status
      WHERE goal_id=? AND group_id=?`).get(tx.key.goalId, tx.key.groupId);
    const saved: SyncResult | undefined = row ? JSON.parse(row.payload) : undefined;
    return saved && saved.head === tx.group.syncedRev && saved.targetRev === tx.board.workspace!.head && saved.workRev === tx.group.workRev ?
      saved : status(tx, 'pending', { reason: 'WAITING_FOR_SYNC' });
  }, lease);
}

function current(tx: LedgerTransaction): Binding {
  return { baseRev: tx.group.syncedRev, targetRev: tx.board.workspace!.head!, workRev: tx.group.workRev, epoch: tx.epoch,
    generation: tx.group.mountGeneration, checkpointId: tx.state.checkpoint?.id };
}

function disputes(tx: LedgerTransaction): Dispute[] {
  return tx.db.query<{ payload: string }, [string, string]>(`SELECT payload FROM workspace_sync_disputes
    WHERE goal_id=? AND group_id=? AND state='open' ORDER BY rowid`).all(tx.key.goalId, tx.key.groupId).map(row => JSON.parse(row.payload));
}

function saveDispute(tx: LedgerTransaction, dispute: Dispute) {
  tx.db.run(`INSERT INTO workspace_sync_disputes VALUES (?,?,?,?,?) ON CONFLICT(goal_id,group_id,id)
    DO UPDATE SET state=excluded.state,payload=excluded.payload`,
  [tx.key.goalId, tx.key.groupId, dispute.id, dispute.state, JSON.stringify(dispute)]);
}

function decisionAt(tx: LedgerTransaction, bound: 'id' | 'conflict_id', id: string): Decision | undefined {
  const row = tx.db.query<{ payload: string }, [string, string, string]>(`SELECT payload FROM workspace_sync_decisions
    WHERE goal_id=? AND group_id=? AND ${bound}=?`).get(tx.key.goalId, tx.key.groupId, id);
  return row ? JSON.parse(row.payload) : undefined;
}

function saveDecision(tx: LedgerTransaction, decision: Decision) {
  tx.db.run(`INSERT INTO workspace_sync_decisions VALUES (?,?,?,?,?) ON CONFLICT(goal_id,group_id,conflict_id)
    DO UPDATE SET id=excluded.id,payload=excluded.payload`,
  [tx.key.goalId, tx.key.groupId, decision.id, decision.conflictId, JSON.stringify(decision)]);
}

function project({ resolver, resultRef: _contents, confirmations, designationRev: _revision, allowed: _scope, ...decision }: Decision): SyncDecision {
  return { ...decision, resolverAttemptId: resolver.attemptId, confirmed: confirmations.map(grant => grant.attemptId) };
}

function pending(store: WorkspaceStore, groupId: string, reason: string, options: SyncOptions): SyncResult {
  return ledger(store, groupId, tx => {
    schema(tx);
    if (tx.board.workspace!.head === tx.group.syncedRev) return status(tx, 'current');
    const wakeOn = reason === 'BUSY' ? { type: 'branch-available', goalId: tx.key.goalId, groupId,
      after: branchWakeVersion(tx.board, tx.db, groupId) } : undefined;
    const result = status(tx, 'pending', { reason, wakeOn });
    recordStatus(tx, result);
    recordSyncPending(tx.board, tx.db, { groupId, ...current(tx), reason, wakeOn: wakeOn?.after });
    return result;
  }, options.lease);
}

function isAuthorized(board: Board, attemptId: string, expected: Pick<Fragment, 'ticketId' | 'specRev' | 'member'>,
  paths: readonly string[], generated = false): boolean {
  const ticket = board.tickets.find(ticket => ticket.id === expected.ticketId);
  const author = ticket?.active;
  if (!ticket || !author || author.attemptId !== attemptId || author.version !== expected.specRev || author.member !== expected.member) return false;
  try { requireActiveAttempt(board, author, author.sid ?? '', true); }
  catch { return false; }
  return withinGrant({ resources: ticket.resources, generated: ticket.generated ?? [] }, paths, generated);
}

function withinGrant(grant: PathGrant, paths: readonly string[], generated: boolean): boolean {
  const scopes = generated ? grant.generated : grant.resources;
  return paths.every(path => scopes.some(root => coversPath(root, path)) &&
    (generated || !grant.generated.some(root => coversPath(root, path))));
}

const resolutionFragmentId = (decisionId: string) => digest(JSON.stringify(['sync-resolution', decisionId]));

function originGrant(tx: LedgerTransaction, fragment: Fragment): PathGrant | undefined {
  const author = tx.board.tickets.find(ticket => ticket.id === fragment.ticketId)?.active as SharedAssignment | undefined;
  if (!author?.sid || author.attemptId !== fragment.attemptId || author.member !== fragment.member || author.version !== fragment.specRev) return;
  if (fragment.callId.startsWith('sync:')) {
    const decision = decisionAt(tx, 'id', fragment.callId.slice('sync:'.length));
    // Synthetic changes have no native operation. Only a consumed custom decision
    // can authorize its own derived, durably recorded fragment.
    if (decision?.receipt && decision.choice === 'custom' && fragment.id === resolutionFragmentId(decision.id) &&
      isDeepStrictEqual(decision.resolver, grant(author))) return decision.allowed;
    return;
  }
  const op = getCall(tx, author.attemptId, fragment.callId);
  if (op?.phase === 'settled' && op.attempt.id === author.id && op.attempt.sid === author.sid && op.attempt.authRev === author.authRev &&
    op.attempt.version === author.version && op.result?.changes.some(change => change.id === fragment.id)) {
    return { resources: op.resources, generated: op.generated };
  }
}

function readInputs(tx: LedgerTransaction, baseline: Baseline): Inputs {
  const binding = current(tx);
  const { baseRev, targetRev } = binding;
  const base = revisionTree(tx.db, baseline, baseRev);
  const target = revisionTree(tx.db, baseline, targetRev);
  const drafts = fragmentHistory(tx);
  const checkpoint = tx.state.checkpoint;
  const work = checkpoint ? overlayTree(baseline.entries, checkpoint.changes, base) : base;
  const grants = new Map<string, PathGrant>();
  for (const fragment of drafts) {
    if (!fragment.attemptId || fragment.status === 'unknown') throw new ContributionError('AUDIT_UNKNOWN', 'A draft has no verified original author.');
    const origin = originGrant(tx, fragment);
    if (origin) grants.set(fragment.id, origin);
  }
  const steps = mainlineSteps(tx.board, baseRev, targetRev);
  const externalRevisions: string[] = [];
  const incoming = steps.flatMap(step => {
    if ('batchId' in step) return step.fragments;
    externalRevisions.push(step.revision);
    return externalLineage(step);
  });
  return { binding, base, target, work, drafts, incoming, externalRevisions, board: tx.board, grants };
}

function parent(tree: Tree, path: string) {
  const i = path.lastIndexOf('/');
  const entry = i < 0 ? undefined : tree.get(path.slice(0, i));
  return entry?.fileId ?? entry?.baseFileId;
}

function mayRelocate(input: Inputs, fragment: Fragment, write: MergeProvenance): boolean {
  // A path grant does not survive replacement of its established directory.
  if (write.writes.some(({ establishedParentId, beforeParentId }) => establishedParentId && beforeParentId &&
      establishedParentId !== beforeParentId)) return false;
  const oldPaths = new Set(input.drafts.find(draft => draft.id === fragment.id)?.files.map(file => file.path) ?? []);
  if (write.writes.every(({ path, beforeParentId, afterParentId }) => oldPaths.has(path) &&
    beforeParentId === afterParentId && parent(input.work, path) === parent(input.target, path))) return true;
  const original = input.grants.get(fragment.id);
  const generated = fragment.status === 'generated';
  return !!fragment.attemptId && !!original && withinGrant(original, write.paths, generated) &&
    !write.writes.some(({ beforeParentId, afterParentId }) => beforeParentId && afterParentId && beforeParentId !== afterParentId) &&
    isAuthorized(input.board, fragment.attemptId, fragment, write.paths, generated);
}

function compare(inputs: Inputs, baseline: Baseline, decisions?: ResolvedSlot[]): Comparison {
  const { base, work, target, drafts, incoming } = inputs;
  if (!drafts.length) {
    if (treeDeltas(base, work).length) throw new ContributionError('AUDIT_UNKNOWN', 'The checkpoint does not match the draft-free synchronized base.');
    return { inputs, result: { tree: target, fragments: [], equivalent: [], conflicts: [] } };
  }
  const options = { theirs: incoming, authorize: (fragment: Fragment, write: MergeProvenance) => mayRelocate(inputs, fragment, write) };
  const objects = contributionObjects(baseline.root);
  const result = decisions ? rebaseResolvedDrafts(base, work, target, drafts, decisions, objects, options) :
    rebaseDrafts(base, work, target, drafts, objects, options);
  return { inputs, result };
}

function pinned(tx: LedgerTransaction, input: Inputs, fence: BranchFence) {
  const next = current(tx);
  const authorization = (board: Board) => board.tickets.filter(ticket => ticket.groupId === tx.key.groupId)
    .map(ticket => [ticket.id, ticket.version, ticket.active?.authRev, ticket.active?.attemptId, ticket.status, ticket.resources, ticket.generated]);
  if (tx.state.fence?.token !== fence.token || tx.state.issue || unfinished(tx).length || tx.group.state === 'discarded' ||
    tx.group.state === 'paused' || tx.board.paused || tx.board.publicationPending || fence.head !== next.baseRev ||
    fence.workRev !== next.workRev || !isDeepStrictEqual(next, input.binding) ||
    !isDeepStrictEqual(authorization(tx.board), authorization(input.board))) {
    throw new ContributionError('SYNC_RACE', 'The synchronized input or authorization changed before the safe point.');
  }
}

function carrySuffix(tx: LedgerTransaction, preview: Comparison, baseline: Baseline, fence: BranchFence): Comparison {
  const { inputs, result } = preview;
  const next = current(tx);
  if (isDeepStrictEqual(next, inputs.binding)) { pinned(tx, inputs, fence); return preview; }
  const source = inputs.binding;
  if (result.conflicts.length || source.baseRev !== next.baseRev || source.targetRev !== next.targetRev ||
    source.epoch !== next.epoch || source.generation !== next.generation) { pinned(tx, inputs, fence); return preview; }
  const latest = fragmentHistory(tx);
  const suffix = latest.slice(inputs.drafts.length);
  const touched = [...new Set([...inputs.drafts.flatMap(fragment => fragment.files.map(file => file.path)),
    ...treeDeltas(inputs.base, inputs.target).map(file => file.path)])];
  if (!suffix.length || !isDeepStrictEqual(latest.slice(0, inputs.drafts.length), inputs.drafts) ||
    suffix.some(fragment => fragment.status === 'unknown' || fragment.files.some(file => touched.some(path => relatedPaths(file.path, path))))) {
    pinned(tx, inputs, fence); return preview;
  }
  const work = overlayTree(baseline.entries, tx.state.checkpoint!.changes, inputs.base);
  const extended = { ...inputs, work, drafts: latest, binding: next };
  pinned(tx, extended, fence);
  const tree = new Map(result.tree);
  inheritBaselineIdentities(tree, result.tree, work);
  for (const fragment of suffix) for (const file of fragment.files) {
    if (file.after) tree.set(file.path, file.after); else tree.delete(file.path);
  }
  const objects = contributionObjects(baseline.root);
  proveReplay(inputs.work, work, suffix, new Set(), objects);
  proveReplay(inputs.target, tree, [...result.fragments, ...suffix], new Set(), objects);
  return { inputs: extended, result: { ...result, tree, fragments: [...result.fragments, ...suffix] } };
}

function rememberConflicts(tx: LedgerTransaction, { inputs, result }: Comparison, baseline: Baseline): SyncResult {
  const { binding, drafts } = inputs;
  const { conflicts: comparisons } = result;
  const existing = disputes(tx);
  for (const dispute of existing) if (!isDeepStrictEqual(dispute.binding, binding)) {
    saveDispute(tx, { ...dispute, state: 'stale' });
  }
  const { conflicts } = recordDisputes(tx.board, tx.db, { operation: 'sync', groupId: tx.key.groupId,
    ...binding, conflicts: comparisons, key: digest(JSON.stringify(binding)) });
  for (const [i, { conflictId }] of conflicts.entries()) {
    const old = existing.find(dispute => dispute.id === conflictId);
    if (!old) {
      const conflict = comparisons[i]!;
      const affectedChangeIds = affectedDecisionChanges(conflict, drafts, contributionObjects(baseline.root));
      saveDispute(tx, { id: conflictId, binding, conflict, affectedChangeIds, state: 'open' });
    }
  }
  const receipt = status(tx, 'conflict', { conflictIds: conflicts.map(row => row.conflictId), reason: 'SYNC_CONFLICT' });
  recordStatus(tx, receipt);
  return receipt;
}

function isContention(error: unknown) {
  return error instanceof Error && 'code' in error && ['BUSY', 'WRITERS_PENDING', 'WORKSPACE_BUSY', 'STALE_SEQUENCE', 'SYNC_RACE'].includes(String(error.code));
}

async function install(store: WorkspaceStore, workspace: Workspace, groupId: string, baseline: Baseline,
  fence: BranchFence, comparison: Comparison, options: SyncOptions, decisions?: readonly Decision[], attempt?: Assignment): Promise<SyncResult> {
  const { inputs, result } = comparison;
  const { targetRev, baseRev } = inputs.binding;
  const verify = (tx: LedgerTransaction) => {
    pinned(tx, inputs, fence);
    if (decisions && attempt) {
      try { requireActiveAttempt(tx.board, attempt, attempt.sid ?? '', true); }
      catch { throw new ContributionError('STALE_DECISION', 'The applying attempt no longer has production authority.'); }
      for (const decision of decisions) {
        const dispute = openDispute(tx, decision.conflictId);
        const live = decisionAt(tx, 'id', decision.id);
        if (!live || !isDeepStrictEqual(live, decision)) throw new ContributionError('STALE_DECISION', 'A resolution confirmation changed.');
        validateDecision(tx, dispute, live);
      }
    }
  };
  const { root } = ledger(store, groupId, tx => {
    verify(tx);
    return { root: tx.group.view?.epoch === tx.epoch ? mountedRoot(tx) : undefined };
  }, options.lease);
  const previous = fence.checkpoint;
  let switched: WorkspaceCheckpoint | undefined;
  let installed: Tree | undefined;
  let retain = false;
  try {
    options.signal?.throwIfAborted();
    if (root) {
      if (!previous || !workspace.switchView) throw new ContributionError('STALE_WORKSPACE', 'A mounted branch requires a native compare-and-switch provider.');
      const overlay = portableDelta(overlayTree(baseline.entries, []), result.tree);
      retain = true;
      try { switched = await workspace.switchView(groupId, root.generation, previous.seq, overlay); }
      catch (error) {
        // These provider refusals precede the journal commit; I/O/connection failures do not prove that.
        if (error instanceof Error && 'code' in error && ['STALE', 'STALE_GENERATION', 'WRITERS_PENDING'].includes(String(error.code))) {
          retain = false;
          throw new ContributionError('SYNC_RACE', 'The provider rejected the pinned generation or sequence.');
        }
        throw error;
      }
      const point = await checkedCapture(workspace, groupId, inputs.binding.epoch, { ...root, seq: switched.seq }, false);
      installed = overlayTree(baseline.entries, point.changes, inputs.base);
      if (point.seq !== previous.seq + 1 || point.id !== switched.id || treeDeltas(result.tree, installed, point.changes).length) {
        throw new ContributionError('AUDIT_UNKNOWN', 'The native switch does not match the confirmed merged tree.');
      }
      switched = point;
    } else if (inputs.drafts.length || (previous && treeDeltas(inputs.base, inputs.work).length)) {
      throw new ContributionError('RECOVERY_REQUIRED', guidance.restoreDraft);
    }
    const receipt = ledger(store, groupId, tx => {
      verify(tx);
      advanceBranch(tx, targetRev, switched, result.fragments, result.equivalent);
      syncOutputs(tx.board, groupId, tx.db);
      const conflictIds = decisions?.map(decision => decision.conflictId);
      for (const dispute of disputes(tx)) saveDispute(tx, { ...dispute, state: conflictIds?.includes(dispute.id) ? 'resolved' : 'stale' });
      const applied = status(tx, 'synced', { conflictIds });
      recordStatus(tx, applied);
      recordSync(tx.board, tx.db, { groupId, baseRev, targetRev, workRev: tx.group.workRev, conflictIds,
        externalRevisions: inputs.externalRevisions,
        working: installed && { before: inputs.work, after: installed, objects: contributionObjects(baseline.root) } });
      for (const decision of decisions ?? []) saveDecision(tx, { ...decision, receipt: applied });
      return applied;
    }, options.lease);
    retain = false;
    return receipt;
  } catch (error) {
    // A concurrent mainline advance or revocation cannot consume an old decision.
    // Restore exactly the prior checkpoint while this group is still fenced.
    if (switched && root && previous && error instanceof ContributionError && ['SYNC_RACE', 'STALE_DECISION'].includes(error.code)) {
      const restored = await workspace.switchView!(groupId, root.generation, switched.seq, previous.changes);
      const point = await checkedCapture(workspace, groupId, inputs.binding.epoch, { ...root, seq: restored.seq }, false);
      if (point.id !== restored.id || treeDeltas(inputs.work, overlayTree(baseline.entries, point.changes, inputs.base), point.changes).length) {
        throw new ContributionError('AUDIT_UNKNOWN', 'The prior group view could not be verified after a lost synchronization race.');
      }
      ledger(store, groupId, tx => {
        if (tx.state.fence?.token !== fence.token || tx.group.workRev !== fence.workRev) {
          throw new ContributionError('AUDIT_UNKNOWN', 'The rollback no longer owns the verified branch fence.');
        }
        recordCheckpoint(tx, point, false, previous.operationRefs);
      }, options.lease);
      retain = false;
    }
    throw error;
  } finally { if (retain) heldFences.add(fence); }
}

export function canSyncConsumer(board: Board, groupId: string): boolean {
  const source = board.externalSource;
  return !source || source.runEpoch !== board.workspace?.runEpoch || source.groupId !== groupId;
}

export function syncGroup(store: WorkspaceStore, workspace: Workspace, groupId: string, options: SyncOptions = {}): Promise<SyncResult> {
  return attemptSyncGroup(store, workspace, groupId, options, false);
}

async function attemptSyncGroup(store: WorkspaceStore, workspace: Workspace, groupId: string, options: SyncOptions,
  background: boolean): Promise<SyncResult> {
  const baseline = store.baseline();
  const budget = options.retryBudget ?? new SelectionRetryBudget();
  let wait = false;
  let preview: Comparison | undefined;
  for (;;) {
    options.signal?.throwIfAborted();
    let fence: BranchFence | undefined;
    try {
      if (!wait || !preview) {
        const read = ledger(store, groupId, tx => {
          schema(tx);
          if (tx.group.syncedRev === tx.board.workspace!.head || tx.group.state === 'discarded') return status(tx, 'current');
          if (background && !canSyncConsumer(tx.board, groupId)) return status(tx, 'pending', { reason: 'EXTERNAL_SOURCE_BUSY' });
          if (tx.board.publicationPending || tx.board.paused || tx.group.state === 'paused') {
            return status(tx, 'pending', { reason: tx.board.publicationPending ? 'PUBLICATION_PENDING' : 'PAUSED' });
          }
          if (tx.state.issue) throw new ContributionError('AUDIT_UNKNOWN', 'The group contains an unattributed write.');
          if (tx.group.view?.epoch !== tx.epoch && fragmentHistory(tx).length) return status(tx, 'pending', { reason: 'RECOVERY_REQUIRED' });
          return readInputs(tx, baseline);
        }, options.lease);
        if ('status' in read) {
          return read.status === 'pending' && read.reason !== 'EXTERNAL_SOURCE_BUSY' ? pending(store, groupId, read.reason!, options) : read;
        }
        preview = compare(read, baseline);
      }
      fence = await acquireBranchFence(store, workspace, groupId, { ...options, wait });
      const ready = ledger(store, groupId, tx => {
        if (tx.group.syncedRev === tx.board.workspace!.head) return status(tx, 'current');
        if (background && !canSyncConsumer(tx.board, groupId)) return status(tx, 'pending', { reason: 'EXTERNAL_SOURCE_BUSY' });
        const compared = carrySuffix(tx, preview!, baseline, fence!);
        return compared.result.conflicts.length ? rememberConflicts(tx, compared, baseline) : compared;
      }, options.lease);
      if ('status' in ready) return ready;
      return await install(store, workspace, groupId, baseline, fence, ready, options);
    } catch (error) {
      if (!isContention(error)) {
        if (error instanceof Error && 'code' in error && ['AUDIT_UNKNOWN', 'SYNC_GAP', 'RECOVERY_REQUIRED', 'WORKSPACE_IO',
          'WORKSPACE_IO_FAULT', 'UNCONFIRMED', 'STALE_WORKSPACE'].includes(String(error.code))) {
          return pending(store, groupId, String(error.code), options);
        }
        throw error;
      }
      // Only restarting an invalidated preflight spends the recomputation budget.
      if (!wait && error instanceof ContributionError && error.code === 'SYNC_RACE' && budget.retry()) continue;
      if (!wait && budget.safePoint()) { wait = true; continue; }
      // Publishing our own release as a new wake would requeue this request indefinitely.
      if (fence) {
        fence.release(heldFences.delete(fence));
        fence = undefined;
      }
      return pending(store, groupId, 'BUSY', options);
    } finally {
      // install retains the durable fence itself only when native outcome is unverified.
      if (fence) fence.release(heldFences.delete(fence));
    }
  }
}

const heldFences = new WeakSet<BranchFence>();

export async function syncConsumers(store: WorkspaceStore, workspace: Workspace, options: SyncOptions = {}): Promise<void> {
  if (options.lease) store.assertLease(options.lease);
  const board = store.view();
  if (!board.workspace?.head || board.closed) return;
  const outcomes = await Promise.allSettled((board.groups ?? []).filter(group => group.state !== 'discarded' &&
    group.syncedRev !== board.workspace!.head && canSyncConsumer(board, group.groupId)).map(async group => {
    const { groupId } = group;
    if (group.state !== 'paused' && !board.paused && !board.publicationPending && group.view?.epoch !== board.workspace!.runEpoch &&
      ledger(store, groupId, tx => fragmentHistory(tx).length !== 0, options.lease)) {
      try { await recoverGroup(store, workspace, groupId); }
      catch (error) {
        if (isContention(error) || error instanceof ContributionError && ['UNCONFIRMED_TAIL', 'AUDIT_UNKNOWN', 'WORKSPACE_IO_FAULT'].includes(error.code)) {
          return pending(store, groupId, 'RECOVERY_REQUIRED', options);
        }
        throw error;
      }
    }
    return attemptSyncGroup(store, workspace, groupId, { ...options, retryBudget: undefined }, true);
  }));
  const failed = outcomes.find(result => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
}

function grant(attempt: SharedAssignment): Grant {
  return { attemptId: attempt.attemptId, authRev: attempt.authRev, version: attempt.version, sid: attempt.sid! };
}

function active(tx: LedgerTransaction, id: string): SharedAssignment {
  const candidate = tx.board.tickets.find(ticket => ticket.active?.attemptId === id)?.active;
  if (!candidate || candidate.group !== tx.key.groupId) throw new ContributionError('STALE_DECISION', 'A required resolver or author is no longer assigned.');
  try { return requireActiveAttempt(tx.board, candidate, candidate.sid ?? '', true); }
  catch { throw new ContributionError('STALE_DECISION', 'A required resolver or author no longer has production authority.'); }
}

function openDispute(tx: LedgerTransaction, id: string): Dispute {
  const dispute = disputes(tx).find(dispute => dispute.id === id);
  if (!dispute || !isDeepStrictEqual(dispute.binding, current(tx))) {
    throw new ContributionError('STALE_DECISION', 'The dispute no longer matches the current mainline, draft checkpoint or run.');
  }
  return dispute;
}

function authorsOf(tx: LedgerTransaction, dispute: Dispute): string[] {
  const local = new Map(fragmentHistory(tx).map(fragment => [fragment.id, fragment]));
  const authors = new Set<string>();
  for (const id of new Set([...dispute.affectedChangeIds, ...dispute.conflict.contributors
    .filter(sender => sender.side === 'ours').map(sender => sender.id)])) {
    const fragment = local.get(id);
    if (!fragment?.attemptId || fragment.status !== 'eligible') throw new ContributionError('UNPROVED_RESOLUTION', 'A contested draft has no eligible author evidence.');
    authors.add(fragment.attemptId);
  }
  if (!authors.size) throw new ContributionError('UNPROVED_RESOLUTION', 'There is no proven local author for the disputed scope.');
  return [...authors];
}

function resolverAllowed(tx: LedgerTransaction, dispute: Dispute, attempt: SharedAssignment) {
  if (!isAuthorized(tx.board, attempt.attemptId, { ticketId: attempt.id, specRev: attempt.version, member: attempt.member }, dispute.conflict.paths)) {
    throw new ContributionError('OUTSIDE_RESOURCES', 'The resolver does not own the complete disputed paths.');
  }
}

function assertDesignation(dispute: Dispute, decision: Decision) {
  if (dispute.resolver?.revision !== decision.designationRev || !isDeepStrictEqual(dispute.resolver.grant, decision.resolver)) {
    throw new ContributionError('STALE_DECISION', 'The designated resolver changed; previous confirmations cannot be reused.');
  }
}

function grantPaths(board: Board, ticketId: string): PathGrant {
  const ticket = planTicket(board, ticketId);
  return { resources: ticket.resources, generated: ticket.generated ?? [] };
}

function validateDecision(tx: LedgerTransaction, dispute: Dispute, decision: Decision) {
  assertDesignation(dispute, decision);
  const resolver = active(tx, decision.resolver.attemptId);
  if (!isDeepStrictEqual(grant(resolver), decision.resolver) || !isDeepStrictEqual(grantPaths(tx.board, resolver.id), decision.allowed)) {
    throw new ContributionError('STALE_DECISION', 'The designated resolver no longer has the original grant.');
  }
  resolverAllowed(tx, dispute, resolver);
  if (!isDeepStrictEqual(decision.authors, authorsOf(tx, dispute)) || decision.authors.some(id => {
    const confirmed = decision.confirmations.find(confirmation => confirmation.attemptId === id);
    return !confirmed || !isDeepStrictEqual(confirmed, grant(active(tx, id)));
  })) throw new ContributionError('NEEDS_CONFIRMATION', 'Every affected local author must confirm this exact decision.');
}

export function designateSyncResolver(store: WorkspaceStore, lease: WorkspaceLease, conflictId: string, attemptId: string): void {
  store.mutate((board, db) => {
    const groupId = board.tickets.find(ticket => ticket.active?.attemptId === attemptId)?.groupId;
    if (!groupId) throw new ContributionError('STALE_DECISION', guidance.selectProducer);
    const tx = ledgerTransaction(board, db, groupId);
    schema(tx);
    const dispute = openDispute(tx, conflictId);
    const claim = active(tx, attemptId);
    resolverAllowed(tx, dispute, claim);
    saveDispute(tx, { ...dispute, resolver: { revision: (dispute.resolver?.revision ?? 0) + 1, grant: grant(claim) } });
  }, lease);
}

export async function resolveSync(store: WorkspaceStore, workspace: Workspace, attempt: Assignment, request: SyncRequest,
  signal?: AbortSignal): Promise<SyncDecision | SyncResult> {
  if (!attempt.group) throw new ContributionError('STALE_WORKSPACE', 'A bound consumer attempt is required.');
  const groupId = attempt.group;
  const baseline = store.baseline();
  const objects = contributionObjects(baseline.root);
  const phase = ledger(store, groupId, tx => {
    schema(tx);
    const claim = requireActiveAttempt(tx.board, attempt, attempt.sid ?? '', true);
    mountedRoot(tx, claim);
    const own = grant(claim);
    if (request.action === 'propose') {
      const dispute = openDispute(tx, request.conflictId);
      const authors = authorsOf(tx, dispute);
      if (!dispute.resolver && authors.includes(own.attemptId)) {
        resolverAllowed(tx, dispute, claim);
        dispute.resolver = { revision: 1, grant: own };
        saveDispute(tx, dispute);
      }
      const designation = dispute.resolver;
      if (!designation || !isDeepStrictEqual(designation.grant, own)) throw new ContributionError('RESOLVER_REQUIRED', 'Only the designated resolver can propose a decision.');
      resolverAllowed(tx, dispute, claim);
      if (!['mainline', 'local', 'custom'].includes(request.choice) || (request.choice === 'custom') !== (request.replacement !== undefined)) {
        throw new ContributionError('INVALID_DECISION', 'Only a custom solution specifies replacement text.');
      }
      const replacements = typeof request.replacement === 'string' ? [request.replacement] : request.replacement;
      const content = replacements ? Buffer.from(JSON.stringify(replacements), 'utf8') : undefined;
      if (content && (content.length > 2 * 1024 * 1024 || !Array.isArray(replacements) || replacements.some(text => typeof text !== 'string'))) {
        throw new ContributionError('INVALID_DECISION', 'Replacement must be text within the proof budget.');
      }
      const resultRef = content && { object: objects.write(content), size: content.length };
      const allowed = grantPaths(tx.board, claim.id);
      const id = digest(JSON.stringify([dispute.id, dispute.binding, designation, allowed, request.choice, resultRef, authors]));
      const prior = decisionAt(tx, 'id', id);
      const value = prior ?? { id, conflictId: dispute.id, resolver: own, designationRev: designation.revision,
        allowed, choice: request.choice, resultRef, authors, confirmations: authors.includes(own.attemptId) ? [own] : [] };
      if (!prior) saveDecision(tx, value);
      return { decision: project(value) };
    }
    const found = decisionAt(tx, 'id', request.decisionId);
    if (!found) throw new ContributionError('STALE_DECISION', 'That decision does not belong to the current group.');
    if (request.action === 'apply' && !isDeepStrictEqual(found.resolver, own)) throw new ContributionError('RESOLVER_REQUIRED', 'Only the designated resolver can apply a decision.');
    if (found.receipt && (request.action === 'apply' || found.authors.includes(own.attemptId))) return { receipt: found.receipt };
    const dispute = openDispute(tx, found.conflictId);
    assertDesignation(dispute, found);
    if (request.action === 'confirm') {
      if (!found.authors.includes(own.attemptId)) throw new ContributionError('CONFIRMATION_DENIED', 'Only authors of affected local drafts can confirm.');
      if (!isDeepStrictEqual(grant(active(tx, found.resolver.attemptId)), found.resolver)) {
        throw new ContributionError('STALE_DECISION', 'The resolver changed before author confirmation.');
      }
      if (!found.confirmations.some(confirmed => isDeepStrictEqual(confirmed, own))) {
        found.confirmations = [...found.confirmations.filter(confirmed => confirmed.attemptId !== own.attemptId), own];
        saveDecision(tx, found);
      }
      return { decision: project(found) };
    }
    const all = disputes(tx).filter(dispute => isDeepStrictEqual(dispute.binding, current(tx)));
    const decisions = all.map(item => {
      const decision = decisionAt(tx, 'conflict_id', item.id);
      if (!decision) throw new ContributionError('NEEDS_DECISION', 'All conflicts in the batch need an authorial decision.');
      validateDecision(tx, item, decision);
      return decision;
    });
    const slots: ResolvedSlot[] = all.map((item, index) => {
      const decision = decisions[index]!;
      const resolver = active(tx, decision.resolver.attemptId);
      const stored = decision.resultRef && objects.read({ path: item.conflict.path, mode: 0o100644,
        ...decision.resultRef }).toString('utf8');
      return { conflictId: item.id, conflict: item.conflict, choice: decision.choice, replacements: stored ? JSON.parse(stored) : undefined,
        fragment: { id: resolutionFragmentId(decision.id), callId: `sync:${decision.id}`, seq: tx.state.checkpoint!.seq + 1,
          attemptId: resolver.attemptId, ticketId: resolver.id, member: resolver.member, specRev: resolver.version } };
    });
    return { inputs: readInputs(tx, baseline), decisions, slots };
  });
  if ('receipt' in phase && phase.receipt) return phase.receipt;
  if ('decision' in phase && phase.decision) return phase.decision;
  if (!phase.inputs) throw new ContributionError('STALE_DECISION', 'The decision is not available for this attempt.');
  const comparison = compare(phase.inputs, baseline, phase.slots);
  if (comparison.result.conflicts.length) throw new ContributionError('UNPROVED_RESOLUTION', 'The decided scopes do not resolve the full batch.');
  const fence = await acquireBranchFence(store, workspace, groupId, { signal, wait: true });
  try { return await install(store, workspace, groupId, baseline, fence, comparison, { signal }, phase.decisions, attempt); }
  finally { fence.release(heldFences.delete(fence)); }
}
