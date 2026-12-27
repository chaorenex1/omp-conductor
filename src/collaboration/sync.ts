import guidance from '../../prompts/guidance.json';
import { isDeepStrictEqual } from 'node:util';
import { directoryMode } from '../baseline/baseline-files.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { advanceBranch, revisionTree, saveRevision } from '../workspace/branch-state.ts';
import { checkedCapture, ContributionError, fragmentHistory, getCall, ledger, mountedRoot, recordCheckpoint, recoverGroup, unfinished,
  type LedgerTransaction } from '../workspace/checkpoints.ts';
import { recordConflicts, recordSync, recordSyncPending, type FileConflict } from './collaboration.ts';
import { baselineIdentities, contributionObjects, inheritBaselineIdentities, overlayTree, pathKey, portableDelta, proveReplay, relatedPaths, treeDeltas,
  type FileDelta, type Fragment, type Tree, type TreeEntry } from './contribution-replay.ts';
import { acquireBranchFence, isNonTeamViewFragment, SelectionRetryBudget, type BranchFence } from './contributions.ts';
import { currentRealTree, mainlineSteps } from '../publication/external-input.ts';
import { externalLineage, inputFragment } from '../publication/external-lineage.ts';
import { keepsParentIdentity, mergeTrees, rebaseDrafts, type DraftRebase, type MergeOptions, type MergeProvenance } from './merge.ts';
import type { Board } from '../planning/model.ts';
import { acquireBranchSlot, branchWakeVersion } from '../workspace/operation-queue.ts';
import { independentTarget } from './sync-resolution.ts';
import { verifyViewFiles, type Workspace, type WorkspaceCheckpoint } from '../workspace/workspace.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';

export interface SyncOptions {
  lease?: WorkspaceLease; signal?: AbortSignal; retryBudget?: SelectionRetryBudget; waitForSafePoint?: boolean;
}
export interface SyncResult {
  status: 'current' | 'synced' | 'pending' | 'conflict';
  groupId: string; head: string; appliedRev: string; targetRev: string; workRev: number;
  conflicts?: FileConflict[]; reason?: string; paths?: string[]; wakeOn?: unknown;
}
type Binding = { baseRev: string; targetRev: string; workRev: number; epoch: number; generation: number; checkpointId?: string };
type Inputs = { binding: Binding; base: Tree; work: Tree; target: Tree; drafts: Fragment[]; incoming: Fragment[];
  board: Board; verified: Set<string>; externalRevisions: Set<string>; realRevisions: Set<string> };
type Replayed = Pick<DraftRebase, 'tree' | 'fragments' | 'equivalent' | 'superseded' | 'conflicts'>;
type Comparison = { inputs: Inputs; result: Replayed; partial?: { base: Tree; result: Replayed } };

function schema(tx: LedgerTransaction) {
  tx.db.exec(`CREATE TABLE IF NOT EXISTS workspace_sync_status (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(goal_id,group_id)
  );`);
}

function status(tx: LedgerTransaction, state: SyncResult['status'], details: Partial<SyncResult> = {}): SyncResult {
  return { status: state, groupId: tx.key.groupId, head: tx.group.syncedRev, appliedRev: tx.group.head,
    targetRev: tx.board.workspace!.head!, workRev: tx.group.workRev, ...details };
}

function recordStatus(tx: LedgerTransaction, result: SyncResult) {
  tx.db.run(`INSERT INTO workspace_sync_status VALUES (?,?,?) ON CONFLICT(goal_id,group_id)
    DO UPDATE SET payload=excluded.payload`, [tx.key.goalId, tx.key.groupId, JSON.stringify({ binding: current(tx), result })]);
}

function readStatus(tx: LedgerTransaction): SyncResult | undefined {
  if (tx.group.syncedRev === tx.board.workspace!.head || !tx.db.query(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_sync_status'").get()) return;
  const row = tx.db.query<{ payload: string }, [string, string]>(`SELECT payload FROM workspace_sync_status
    WHERE goal_id=? AND group_id=?`).get(tx.key.goalId, tx.key.groupId);
  const saved: { binding: Binding; result: SyncResult } | undefined = row ? JSON.parse(row.payload) : undefined;
  if (saved && isDeepStrictEqual(saved.binding, current(tx))) return saved.result;
}

/** Read comparison evidence only while the entire branch binding still matches. */
export function currentSyncConflicts(tx: LedgerTransaction): readonly FileConflict[] {
  if (tx.state.issue) return [];
  const verified = readStatus(tx);
  return verified?.status === 'conflict' ? verified.conflicts ?? [] : [];
}

export function syncStatus(store: WorkspaceStore, groupId: string, lease?: WorkspaceLease): SyncResult {
  return ledger(store, groupId, tx => tx.group.syncedRev === tx.board.workspace!.head ? status(tx, 'current') :
    readStatus(tx) ?? status(tx, 'pending', { reason: 'INPUT_CHANGED' }), lease);
}

function current(tx: LedgerTransaction): Binding {
  const checkpoint = tx.state.checkpoint;
  return { baseRev: tx.group.head, targetRev: tx.board.workspace!.head!, workRev: tx.group.workRev, epoch: tx.epoch,
    generation: tx.group.mountGeneration, ...(checkpoint && { checkpointId: checkpoint.id }) };
}

function pending(store: WorkspaceStore, groupId: string, reason: string, options: SyncOptions, busyAfter?: number): SyncResult {
  return ledger(store, groupId, tx => {
    schema(tx);
    if (tx.board.workspace!.head === tx.group.syncedRev) return status(tx, 'current');
    const wakeOn = reason === 'BUSY' ? { type: 'branch-available', goalId: tx.key.goalId, groupId,
      after: busyAfter ?? branchWakeVersion(tx.board, tx.db, groupId) } : undefined;
    const paths = reason === 'AUDIT_UNKNOWN' ? [...new Set((tx.state.issue?.files ??
      fragmentHistory(tx).filter(fragment => (!fragment.attemptId || fragment.status === 'unknown') && !isNonTeamViewFragment(fragment))
        .flatMap(fragment => fragment.files)).map(file => file.path))] : undefined;
    const result = status(tx, 'pending', { reason, paths, wakeOn });
    recordStatus(tx, result);
    recordSyncPending(tx.board, tx.db, { groupId, ...current(tx), reason, wakeOn: wakeOn?.after });
    return result;
  }, options.lease);
}

function readInputs(tx: LedgerTransaction, baseline: Baseline): Inputs {
  const binding = current(tx);
  const { baseRev, targetRev } = binding;
  const base = revisionTree(tx.db, baseline, baseRev);
  const target = revisionTree(tx.db, baseline, targetRev);
  const drafts = fragmentHistory(tx);
  const checkpoint = tx.state.checkpoint;
  const work = checkpoint ? overlayTree(baseline.entries, checkpoint.changes, base) : base;
  const verified = new Set<string>();
  for (const fragment of drafts) {
    if (isNonTeamViewFragment(fragment)) continue;
    if (!fragment.attemptId || fragment.status === 'unknown') throw new ContributionError('AUDIT_UNKNOWN', 'A draft has no verified original author.');
    const call = getCall(tx, fragment.attemptId, fragment.callId);
    if (call?.phase === 'settled' && call.attempt.id === fragment.ticketId && call.attempt.member === fragment.member &&
      call.attempt.version === fragment.specRev && call.result?.changes.some(change => change.id === fragment.id)) verified.add(fragment.id);
  }
  const steps = mainlineSteps(tx.board, tx.group.syncedRev, targetRev);
  const unfinishedInputs = tx.state.realThrough ? mainlineSteps(tx.board, tx.state.realThrough, targetRev) : steps;
  const realRevisions = new Set<string>();
  const recoveredBatches = new Set<string>();
  for (const step of unfinishedInputs) {
    if ('batchId' in step) {
      if (step.diskReceipts.length) realRevisions.add(step.batchId);
    } else if (!step.cutover) {
      if (step.realRevision) realRevisions.add(step.realRevision);
      if (step.recovery) recoveredBatches.add(step.recovery.batchId);
    }
  }
  // A recovery's worktree effect can have a different revision than its mainline observation.
  if (recoveredBatches.size) for (const step of tx.board.realInputs ?? []) {
    if (step.writebackId && recoveredBatches.has(step.writebackId)) realRevisions.add(step.revision);
  }
  const externalRevisions = new Set<string>();
  const incoming = steps.flatMap(step => {
    if ('batchId' in step) return step.fragments;
    const lineage = externalLineage(step);
    // A migration records the change of comparison base, not a user edit.
    if (!step.cutover && lineage.some(fragment => fragment.attemptId === null && fragment.id === step.revision)) {
      externalRevisions.add(step.revision);
    }
    return lineage;
  });
  return { binding, base, target, work, drafts, incoming, externalRevisions, realRevisions, board: tx.board, verified };
}

function sameBindingImage(a: TreeEntry, b: TreeEntry) {
  return a.mode === b.mode && a.object === b.object && a.size === b.size;
}

function translateViewEntry(entry: TreeEntry, ids: ReadonlyMap<string, string>): TreeEntry {
  const fileId = entry.fileId && ids.get(entry.fileId);
  const baseFileId = entry.baseFileId && ids.get(entry.baseFileId);
  return fileId || baseFileId ? { ...entry, fileId: fileId ?? entry.fileId, baseFileId: baseFileId ?? entry.baseFileId } : entry;
}

function translateViewTree(tree: Tree, ids: ReadonlyMap<string, string>): Tree {
  if (!ids.size) return tree;
  let translated = tree;
  for (const [path, entry] of tree) {
    const replacement = translateViewEntry(entry, ids);
    if (replacement === entry) continue;
    if (translated === tree) { translated = new Map(tree); inheritBaselineIdentities(translated, tree); }
    translated.set(path, replacement);
  }
  return translated;
}

function translateFragments(fragments: Fragment[], ids: ReadonlyMap<string, string>): Fragment[] {
  if (!ids.size) return fragments;
  return fragments.map(fragment => {
    const files = fragment.files.map(file => {
      const before = file.before && translateViewEntry(file.before, ids);
      const after = file.after && translateViewEntry(file.after, ids);
      return before === file.before && after === file.after ? file : { ...file, before, after };
    });
    return files.every((file, i) => file === fragment.files[i]) ? fragment : { ...fragment, files };
  });
}

/** A path introduced without a provider ID can be allocated independently in
 * two views. Only the first matching incoming preimage binds the foreign ID. */
function bindViewIdentities(base: Tree, target: Tree, work: Tree, drafts: readonly Fragment[], incoming: Fragment[]) {
  const preimages = new Map<string, TreeEntry | null>();
  const replaced = new Set<string>();
  const changes = new Map<string, FileDelta[]>();
  const local = new Map<string, string>();
  const canonical = new Map<string, string>();
  let viewTarget = target;
  for (const fragment of drafts) for (const file of fragment.files) {
    if (!preimages.has(file.path)) preimages.set(file.path, file.before);
  }
  for (const fragment of incoming) for (const file of fragment.files) {
    const chain = changes.get(file.path);
    if (chain) chain.push(file); else changes.set(file.path, [file]);
    if (!file.before || !file.after || (file.before.mode === directoryMode) !== (file.after.mode === directoryMode) ||
        file.before.fileId && file.after.fileId && file.before.fileId !== file.after.fileId) replaced.add(pathKey(file.path));
  }
  function retainsNamespace(path: string) {
    for (let key = pathKey(path); key; key = key.slice(0, Math.max(0, key.lastIndexOf('/')))) {
      if (replaced.has(key)) return false;
    }
    return true;
  }
  for (const [path, entry] of base) {
    if (entry.fileId) continue;
    const actual = preimages.has(path) ? preimages.get(path) : work.get(path);
    if (!actual?.fileId || !sameBindingImage(entry, actual)) continue;
    base.set(path, { ...entry, fileId: actual.fileId });
    const next = target.get(path);
    const chain = changes.get(path);
    const retained = retainsNamespace(path);
    let foreign = !chain && next && retained && sameBindingImage(entry, next) ? next.fileId : undefined;
    let expected = entry;
    for (const { before, after } of chain ?? []) {
      if (!before || !sameBindingImage(before, expected)) break;
      if (before.fileId) { foreign = before.fileId; break; }
      if (!after || (before.mode === directoryMode) !== (after.mode === directoryMode)) break;
      expected = after;
    }
    if (foreign && foreign !== actual.fileId) {
      if (local.has(foreign) && local.get(foreign) !== actual.fileId) {
        throw new ContributionError('AUDIT_UNKNOWN', `An incoming file identity has multiple local bindings at ${path}.`);
      }
      local.set(foreign, actual.fileId);
    }
    if (next && !next.fileId && retained) {
      if (viewTarget === target) { viewTarget = new Map(target); inheritBaselineIdentities(viewTarget, target); }
      viewTarget.set(path, { ...next, fileId: actual.fileId });
    }
  }
  if (local.size) for (const [path, entry] of target) {
    const rebound = translateViewEntry(entry, local);
    if (rebound === entry) continue;
    if (entry.fileId && rebound.fileId && entry.fileId !== rebound.fileId) canonical.set(rebound.fileId, entry.fileId);
    if (viewTarget === target) { viewTarget = new Map(target); inheritBaselineIdentities(viewTarget, target); }
    viewTarget.set(path, rebound);
  }
  return { target: viewTarget, incoming: translateFragments(incoming, local), canonical };
}

function mayRelocate(input: Inputs, fragment: Fragment, write: MergeProvenance): boolean {
  if (!keepsParentIdentity(write)) return false;
  const original = input.drafts.find(draft => draft.id === fragment.id);
  return write.writes.every(({ path }) => original?.files.some(file => file.path === path)) ||
    input.verified.has(fragment.id) || isNonTeamViewFragment(fragment);
}

/** Verify the complete draft projection against immutable input snapshots. */
export function compare(inputs: Inputs, baseline: Baseline): Comparison {
  let { base, work, drafts } = inputs;
  const { target, incoming, canonical } = bindViewIdentities(base, inputs.target, work, drafts, inputs.incoming);
  if (!drafts.length) {
    if (treeDeltas(base, work).length) throw new ContributionError('AUDIT_UNKNOWN', 'The checkpoint does not match the draft-free synchronized base.');
    return { inputs, result: { tree: translateViewTree(target, canonical), fragments: [], equivalent: [], superseded: [], conflicts: [] } };
  }
  const objects = contributionObjects(baseline.root);
  const equivalent = new Set<string>();
  const superseded = new Set<string>();
  function advance(target: Tree, theirs: readonly Fragment[], preferTheirs?: MergeOptions['preferTheirs']) {
    if (!drafts.length) { base = work = target; return true; }
    const compared = rebaseDrafts(base, work, target, drafts, objects, {
      theirs, preferTheirs,
      authorize: (fragment, write) => mayRelocate(inputs, fragment, write),
    });
    if (compared.conflicts.length) return false;
    for (const id of compared.equivalent) equivalent.add(id);
    for (const id of compared.superseded) superseded.add(id);
    base = target;
    work = compared.tree;
    drafts = compared.fragments;
    return true;
  }
  if (inputs.realRevisions.size) {
    let before: Tree | undefined;
    currentRealTree(inputs.board, baseline, (step, real, applied) => {
      if (!inputs.realRevisions.has(step.revision)) return;
      if (!applied) { before = new Map(real); return; }
      const prior = before!;
      const after = new Map(real);
      // Real disk IDs are not provider IDs. Carry the applied namespace
      // binding into the common preimage, including retained tombstones.
      const ids = baselineIdentities(base);
      const replaced = new Set<string>();
      for (const file of step.files) if (file.before?.fileId && file.after?.fileId && file.before.fileId !== file.after.fileId) replaced.add(file.path);
      for (const fragment of step.fragments ?? []) for (const file of fragment.files) {
        if (file.before?.fileId && file.after?.fileId && file.before.fileId !== file.after.fileId) replaced.add(file.path);
      }
      for (const [path, old] of prior) {
        const fileId = base.get(path)?.fileId ?? ids?.get(path) ?? old.fileId;
        if (!fileId) continue;
        prior.set(path, { ...old, fileId });
        const next = after.get(path);
        if (next && !replaced.has(path) && (old.mode === directoryMode) === (next.mode === directoryMode)) {
          after.set(path, { ...next, fileId });
        }
      }
      const external = !step.writebackId;
      const from = base;
      const preferred = external ? true : undefined;
      const theirs = step.fragments ?? [inputFragment(step.revision, step.files)];
      const comparison = mergeTrees(prior, from, after, objects, { theirs, preferTheirs: preferred });
      if (comparison.conflicts.length) return; // Recompare the unresolved input against the complete target below.
      const changed = treeDeltas(from, comparison.tree);
      if (changed.length && !advance(comparison.tree, external ? [inputFragment(step.revision, changed)] : theirs, preferred)) return;
      if (external && drafts.some(fragment => fragment.files.some(file => step.files.some(actual => relatedPaths(actual.path, file.path))))) {
        // A verified restoration can end at the branch's old base bytes. Use
        // its actual disk preimage (including a not-yet-replayed writeback)
        // to recover only the verified restored ranges before replaying back.
        const final = base;
        const restored = mergeTrees(after, final, prior, objects, { preferTheirs: true });
        if (restored.conflicts.length) throw new ContributionError('UNCONFIRMED_REAL_MERGE', 'Cannot prove the prior image of the restored real input.');
        if (treeDeltas(from, restored.tree).length && treeDeltas(final, restored.tree).length &&
          (!advance(restored.tree, [], true) || !advance(final, [], true))) {
          throw new ContributionError('UNCONFIRMED_REAL_MERGE', 'Cannot prove the surviving edits after the verified real restoration.');
        }
      }
    });
  }
  const options = { theirs: incoming, preferTheirs: (fragment: Fragment) => inputs.externalRevisions.has(fragment.id),
    authorize: (fragment: Fragment, write: MergeProvenance) => mayRelocate(inputs, fragment, write) };
  const result = rebaseDrafts(base, work, target, drafts, objects, options);
  if (result.conflicts.length) {
    // Leave conflicting versions intact, but verify and install the remaining inputs.
    const independent = independentTarget(base, target, result.conflicts, objects);
    if (independent && !advance(independent, incoming, options.preferTheirs)) {
      // A byte cut also has to replay through every intermediate draft;
      // keep its file untouched if only the independent paths can be proved.
      const filesOnly = independentTarget(base, target, result.conflicts, objects, false);
      if (filesOnly) advance(filesOnly, incoming, options.preferTheirs);
    }
    if (equivalent.size || superseded.size || treeDeltas(inputs.base, base).length) {
      return { inputs, result, partial: { base, result: { tree: work, fragments: drafts, equivalent: [...equivalent],
        superseded: [...superseded], conflicts: [] } } };
    }
    return { inputs, result };
  }
  // Keep canonical IDs so later publications can replay from the shared revision.
  return { inputs, result: { ...result, tree: translateViewTree(result.tree, canonical),
    fragments: translateFragments(result.fragments, canonical),
    equivalent: [...new Set([...equivalent, ...result.equivalent])], superseded: [...new Set([...superseded, ...result.superseded])] } };
}

function pinned(tx: LedgerTransaction, input: Inputs, fence: BranchFence) {
  const next = current(tx);
  if (tx.state.fence?.token !== fence.token || tx.state.issue || unfinished(tx).length || tx.group.state === 'discarded' ||
    fence.head !== next.baseRev || fence.workRev !== next.workRev || !isDeepStrictEqual(next, input.binding)) {
    throw new ContributionError('SYNC_RACE', 'The synchronized input changed before the safe point.');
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

function comparedConflict(tx: LedgerTransaction, { inputs, result }: Comparison): SyncResult {
  const conflicts = recordConflicts(tx.board, tx.db, { operation: 'sync', groupId: tx.key.groupId,
    ...inputs.binding, conflicts: result.conflicts });
  const receipt = status(tx, 'conflict', { conflicts, reason: 'SYNC_CONFLICT' });
  recordStatus(tx, receipt);
  return receipt;
}

function isContention(error: unknown) {
  return error instanceof Error && 'code' in error && ['BUSY', 'WRITERS_PENDING', 'WORKSPACE_BUSY', 'STALE_SEQUENCE', 'SYNC_RACE'].includes(String(error.code));
}

async function install(store: WorkspaceStore, workspace: Workspace, groupId: string, baseline: Baseline,
  fence: BranchFence, comparison: Comparison, options: SyncOptions): Promise<SyncResult> {
  const { inputs, partial } = comparison;
  const result = partial?.result ?? comparison.result;
  const { targetRev, baseRev } = inputs.binding;
  const root = ledger(store, groupId, tx => {
    pinned(tx, inputs, fence);
    return tx.group.view?.epoch === tx.epoch ? mountedRoot(tx) : undefined;
  }, options.lease);
  const previous = fence.checkpoint;
  let switched: WorkspaceCheckpoint | undefined;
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
      await verifyViewFiles(root.cwd, treeDeltas(inputs.work, result.tree));
      const point = await checkedCapture(workspace, groupId, inputs.binding.epoch, { ...root, seq: switched.seq }, false);
      const installed = overlayTree(baseline.entries, point.changes, inputs.base);
      if (point.seq !== previous.seq + 1 || point.id !== switched.id || treeDeltas(result.tree, installed, point.changes).length) {
        throw new ContributionError('AUDIT_UNKNOWN', 'The native switch does not match the confirmed merged tree.');
      }
      switched = point;
    } else if (inputs.drafts.length || (previous && treeDeltas(inputs.base, inputs.work).length)) {
      throw new ContributionError('RECOVERY_REQUIRED', guidance.restoreDraft);
    }
    const receipt = ledger(store, groupId, tx => {
      pinned(tx, inputs, fence);
      const appliedRev = partial ? crypto.randomUUID() : targetRev;
      if (partial) saveRevision(tx.db, baseline, appliedRev, partial.base);
      advanceBranch(tx, appliedRev, switched, result.fragments, result.equivalent, {
        realThrough: partial ? targetRev : undefined, superseded: result.superseded,
      });
      recordSync(tx.board, tx.db, { groupId, baseRev, targetRev, workRev: tx.group.workRev, partial: !!partial });
      const applied = status(tx, partial ? 'pending' : 'synced');
      recordStatus(tx, applied);
      return applied;
    }, options.lease);
    retain = false;
    return receipt;
  } catch (error) {
    // Restore the prior checkpoint if the compared input changed during the switch.
    if (switched && root && previous && error instanceof ContributionError && error.code === 'SYNC_RACE') {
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

export async function syncGroup(store: WorkspaceStore, workspace: Workspace, groupId: string, options: SyncOptions = {}): Promise<SyncResult> {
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
          if (tx.state.issue) throw new ContributionError('AUDIT_UNKNOWN', 'The group contains an unattributed write.');
          if (tx.group.view?.epoch !== tx.epoch && fragmentHistory(tx).length) return status(tx, 'pending', { reason: 'RECOVERY_REQUIRED' });
          return readInputs(tx, baseline);
        }, options.lease);
        if ('status' in read) return read.status === 'pending' ? pending(store, groupId, read.reason!, options) : read;
        preview = compare(read, baseline);
      }
      fence = await acquireBranchFence(store, workspace, groupId, { ...options, wait });
      const ready = ledger(store, groupId, tx => {
        if (tx.group.syncedRev === tx.board.workspace!.head) return status(tx, 'current');
        const compared = carrySuffix(tx, preview!, baseline, fence!);
        return compared.result.conflicts.length && !compared.partial ? comparedConflict(tx, compared) : compared;
      }, options.lease);
      if ('status' in ready) return ready;
      const installed = await install(store, workspace, groupId, baseline, fence, ready, options);
      if (!ready.partial) return installed;
      preview = undefined;
      wait = false;
    } catch (error) {
      if (!isContention(error)) {
        if (error instanceof Error && 'code' in error && ['AUDIT_UNKNOWN', 'SYNC_GAP', 'RECOVERY_REQUIRED', 'WORKSPACE_IO',
          'WORKSPACE_IO_FAULT', 'UNCONFIRMED', 'UNCONFIRMED_REAL_MERGE', 'STALE_WORKSPACE'].includes(String(error.code))) {
          return pending(store, groupId, String(error.code), options);
        }
        throw error;
      }
      // Only restarting an invalidated preflight spends the recomputation budget.
      if (!wait && error instanceof ContributionError && error.code === 'SYNC_RACE' && budget.retry()) continue;
      if (!wait && options.waitForSafePoint !== false && budget.safePoint()) { wait = true; continue; }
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

function advanceUnmountedSeed(store: WorkspaceStore, groupId: string, baseline: Baseline, lease?: WorkspaceLease) {
  return ledger(store, groupId, tx => {
    if (tx.group.syncedRev === tx.board.workspace!.head || tx.group.state === 'discarded') return true;
    if (tx.group.view?.epoch === tx.epoch || tx.state.realThrough || tx.state.fence || tx.state.issue ||
      unfinished(tx).length || fragmentHistory(tx).length) return false;
    const revision = tx.board.workspace!.head!;
    const previous = tx.state.checkpoint;
    if (previous && treeDeltas(revisionTree(tx.db, baseline, tx.group.syncedRev),
      overlayTree(baseline.entries, previous.changes)).length) return false;
    revisionTree(tx.db, baseline, revision);
    advanceBranch(tx, revision, undefined, [], []);
    return true;
  }, lease);
}

export async function syncConsumers(store: WorkspaceStore, workspace: Workspace | undefined, options: SyncOptions = {}): Promise<void> {
  if (options.lease) store.assertLease(options.lease);
  const board = store.view();
  if (!board.workspace?.head || board.closed) return;
  const baseline = store.baseline();
  const outcomes = await Promise.allSettled((board.groups ?? []).filter(group => group.state !== 'discarded' &&
    group.syncedRev !== board.workspace!.head).map(async group => {
    const { groupId } = group;
    if (group.view?.epoch !== board.workspace!.runEpoch) {
      // Advancing a cold seed changes branch ownership even without native I/O.
      // Watch the pre-acquisition version so a racing release is not lost.
      const after = store.read((current, db) => branchWakeVersion(current, db, groupId));
      const release = await acquireBranchSlot(store, groupId, { lease: options.lease, signal: options.signal });
      if (!release) return pending(store, groupId, 'BUSY', options, after);
      try {
        if (advanceUnmountedSeed(store, groupId, baseline, options.lease)) return;
      } finally { release(); }
      if (!workspace) return pending(store, groupId, 'RECOVERY_REQUIRED', options);
      try { await recoverGroup(store, workspace, groupId); }
      catch (error) {
        if (isContention(error) || error instanceof ContributionError && ['UNCONFIRMED_TAIL', 'AUDIT_UNKNOWN', 'WORKSPACE_IO_FAULT'].includes(error.code)) {
          return pending(store, groupId, 'RECOVERY_REQUIRED', options);
        }
        throw error;
      }
    }
    if (!workspace) throw new ContributionError('STALE_WORKSPACE', 'The current mounted branch has no verified workspace owner.');
    return syncGroup(store, workspace, groupId, { ...options, retryBudget: undefined });
  }));
  const failed = outcomes.find(result => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
}

