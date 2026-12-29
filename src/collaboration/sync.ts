import guidance from '../../prompts/guidance.json';
import { isDeepStrictEqual } from 'node:util';
import { directoryMode } from '../baseline/baseline-files.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { advanceBranch, confirmStagedRevision, groupAtSyncedRevision, type RevisionReference } from '../workspace/branch-state.ts';
import { checkedCapture, ContributionError, fragmentHistory, getCall, ledger, mountedRoot, readLedger, recordCheckpoint, recoverGroup, unfinished,
  type LedgerTransaction } from '../workspace/checkpoints.ts';
import { recordConflicts, recordSync, recordSyncPending, type FileConflict } from './collaboration.ts';
import { baselineIdentities, contributionObjects, inheritBaselineIdentities, pathKey, relatedPaths, setBaselineIdentities, treeDeltas,
  type FileDelta, type Fragment, type Tree, type TreeEntry } from './contribution-replay.ts';
import { acquireBranchFence, isNonTeamViewFragment, SelectionRetryBudget, type BranchFence } from './contributions.ts';
import { mainlineSteps, type ExternalInput, type RealInput } from '../publication/external-input.ts';
import type { Publication } from '../publication/publication-state.ts';
import { prepareMergedRevision, withPublicationVersions, withStagedPublication } from '../publication/publication-versions.ts';
import { realInputsAtRevisions, realRevisionsForWritebacks } from '../storage/input-history.ts';
import { readVersionRefs, realVersionId, type VersionRefs } from '../storage/version-refs.ts';
import { acquireVersionPin, releaseVersionPin, versionBaselineBinding } from '../storage/version-store.ts';
import { noteWorkspaceSignal } from '../storage/workspace-signals.ts';
import { externalLineage, inputFragment } from '../publication/external-lineage.ts';
import { keepsParentIdentity, mergeTrees, rebaseDrafts, type DraftRebase, type MergeOptions, type MergeProvenance } from './merge.ts';
import { acquireBranchSlot, branchWakeVersion } from '../workspace/operation-queue.ts';
import { independentTarget } from './sync-resolution.ts';
import { verifyViewFiles, type MountedBranchReference } from '../workspace/mount-verification.ts';
import { assertStoppedWorkspaceCheckpoint, stoppedWorkspaceTail, type Workspace, type WorkspaceCheckpoint } from '../workspace/workspace.ts';
import { matchesSyncSeed, projectSyncTrees, proveSyncInstall, realSyncTree, SyncRanges, syncOverlay,
  type Projection, type SyncBaseline } from './sync-trees.ts';
import { partialSyncSource, readAppliedSyncPaths, SyncImpact, type AppliedRealPaths } from './sync-history.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';

export { installedPathInputs } from './sync-history.ts';

export interface SyncOptions {
  lease?: WorkspaceLease; signal?: AbortSignal; retryBudget?: SelectionRetryBudget; waitForSafePoint?: boolean;
  groups?: ReadonlySet<string>;
}
export interface SyncResult {
  status: 'current' | 'synced' | 'pending' | 'conflict';
  groupId: string; head: string; appliedRev: string; targetRev: string; workRev: number;
  conflicts?: FileConflict[]; reason?: string; paths?: string[]; wakeOn?: unknown;
}
type Binding = { baseRev: string; targetRev: string; workRev: number; epoch: number; generation: number; syncedRev: string;
  realThrough?: string; checkpointId?: string; checkpointRef?: string; viewRoot?: string; providerInstance?: string; refs: VersionRefs };
type ComparisonInputs = { base: Tree; work: Tree; target: Tree; drafts: Fragment[]; incoming: Fragment[];
  verified: Set<string>; externalRevisions: Set<string>; physicalExternal?: ReadonlyMap<string, string>;
  physicalShared?: ReadonlyMap<string, string>; projection?: Projection; pendingPhysical?: ReadonlyMap<string, readonly AppliedRealPaths[]> };
type Inputs = ComparisonInputs & { binding: Binding; projection: Projection; pendingPhysical: Map<string, AppliedRealPaths[]>;
  sharedSuffix: string[]; unmappedPhysical: boolean };
type Replayed = Pick<DraftRebase, 'tree' | 'fragments' | 'equivalent' | 'superseded' | 'conflicts'>;
type PartialSync = { base: Tree; result: Replayed; real: AppliedRealPaths[]; completePaths: string[] };
type Compared = { result: Replayed; partial?: PartialSync };
type Comparison = Compared & { inputs: Inputs };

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
  const { changes } = tx.db.run(`INSERT INTO workspace_sync_status VALUES (?,?,?) ON CONFLICT(goal_id,group_id)
    DO UPDATE SET payload=excluded.payload WHERE workspace_sync_status.payload<>excluded.payload`,
  [tx.key.goalId, tx.key.groupId, JSON.stringify({ binding: current(tx), result })]);
  if (changes) noteWorkspaceSignal(tx.db, tx.board.workspace!, 'board');
}

export function readSyncStatus(tx: LedgerTransaction): SyncResult | undefined {
  if (fullyInstalled(tx) || !tx.db.query(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_sync_status'").get()) return;
  const row = tx.db.query<{ payload: string }, [string, string]>(`SELECT payload FROM workspace_sync_status
    WHERE goal_id=? AND group_id=?`).get(tx.key.goalId, tx.key.groupId);
  const saved: { binding: Binding; result: SyncResult } | undefined = row ? JSON.parse(row.payload) : undefined;
  if (saved && isDeepStrictEqual(saved.binding, current(tx))) return saved.result;
}

function fullyInstalled({ board, group, state, epoch }: LedgerTransaction, fence?: BranchFence): boolean {
  const revision = board.workspace!.head!;
  if (!groupAtSyncedRevision(group, revision, epoch) || state.realThrough || state.issue ||
    state.fence && state.fence.token !== fence?.token) return false;
  if (group.view?.epoch !== epoch) return true;
  const point = state.checkpoint;
  return !!point && point.id === group.checkpointId && point.epoch === epoch && point.generation === group.mountGeneration &&
    point.head === revision && point.workRev === group.workRev;
}

/** Read comparison evidence only while the entire branch binding still matches. */
export function currentSyncConflicts(tx: LedgerTransaction): readonly FileConflict[] {
  if (tx.state.issue) return [];
  const verified = readSyncStatus(tx);
  return verified?.status === 'conflict' ? verified.conflicts ?? [] : [];
}

export function syncStatus(store: WorkspaceStore, groupId: string, lease?: WorkspaceLease): SyncResult {
  return ledger(store, groupId, tx => fullyInstalled(tx) ? status(tx, 'current') :
    readSyncStatus(tx) ?? status(tx, 'pending', { reason: 'INPUT_CHANGED' }), lease);
}

function current(tx: LedgerTransaction): Binding {
  const refs = readVersionRefs(tx.db, tx.board);
  const { group, state } = tx;
  const instance = tx.board.workspace!.provider?.instance;
  return { baseRev: group.head, targetRev: refs.shared.revision, workRev: group.workRev, epoch: tx.epoch,
    generation: group.mountGeneration, syncedRev: group.syncedRev, refs,
    ...(state.realThrough && { realThrough: state.realThrough }),
    ...(state.checkpoint && { checkpointId: state.checkpoint.id }),
    ...(state.checkpointRef && { checkpointRef: state.checkpointRef }),
    ...(group.view && { viewRoot: group.view.rootIdentity }),
    ...(instance && { providerInstance: instance }) };
}

function pending(store: WorkspaceStore, groupId: string, reason: string, options: SyncOptions, busyAfter?: number): SyncResult {
  return ledger(store, groupId, tx => {
    schema(tx);
    if (fullyInstalled(tx)) return status(tx, 'current');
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

class SyncReadFlight {
  readonly ranges = new SyncRanges();
  private readonly lineage = new Map<string, {
    steps: (Publication | ExternalInput)[]; incoming: Fragment[]; externalRevisions: Set<string>;
  }>();

  inputs(tx: LedgerTransaction, binding: Binding) {
    const from = binding.syncedRev, to = binding.targetRev;
    const key = JSON.stringify([tx.key.goalId, tx.epoch, from, binding.refs.shared.seq, to]);
    const cached = this.lineage.get(key);
    if (cached) return cached;
    const steps = mainlineSteps(tx.db, tx.board, from, to);
    const externalRevisions = new Set<string>();
    const incoming = steps.flatMap(step => {
      if ('batchId' in step) return step.fragments;
      const lineage = externalLineage(step);
      // A migration records the comparison base, not a user edit.
      if (!step.cutover && lineage.some(fragment => fragment.attemptId === null && fragment.id === step.revision)) {
        externalRevisions.add(step.revision);
      }
      return lineage;
    });
    const lineage = { steps, incoming, externalRevisions };
    if (this.lineage.size === 128) this.lineage.clear();
    this.lineage.set(key, lineage);
    return lineage;
  }
}

function readInputs(tx: LedgerTransaction, baseline: SyncBaseline, binding: Binding, flight: SyncReadFlight) {
  const { baseRev, targetRev, syncedRev, realThrough } = binding;
  const drafts = fragmentHistory(tx);
  const verified = new Set<string>();
  for (const fragment of drafts) {
    if (isNonTeamViewFragment(fragment)) continue;
    if (!fragment.attemptId || fragment.status === 'unknown') throw new ContributionError('AUDIT_UNKNOWN', 'A draft has no verified original author.');
    const call = getCall(tx, fragment.attemptId, fragment.callId);
    if (call?.phase === 'settled' && call.attempt.id === fragment.ticketId && call.attempt.member === fragment.member &&
      call.attempt.version === fragment.specRev && call.result?.changes.some(change => change.id === fragment.id)) verified.add(fragment.id);
  }
  const { steps, incoming, externalRevisions } = flight.inputs(tx, binding);
  let firstUnfinished = 0;
  if (realThrough && realThrough !== syncedRev) {
    firstUnfinished = steps.findIndex(step => ('batchId' in step ? step.publishedRev : step.revision) === realThrough) + 1;
    if (!firstUnfinished) throw new ContributionError('SYNC_GAP', 'The partially applied revision is not on the requested mainline.');
  }
  const realRevisions = new Set<string>();
  const recoveredBatches = new Set<string>();
  const physicalExternal = new Map<string, string>();
  const physicalShared = new Map<string, string>();
  const recoveryShared = new Map<string, string>();
  for (let i = firstUnfinished; i < steps.length; i++) {
    const step = steps[i]!;
    if ('batchId' in step) {
      if (step.diskReceipts.length) {
        realRevisions.add(step.batchId);
        physicalShared.set(step.batchId, step.publishedRev);
      }
    } else if (!step.cutover) {
      if (step.realRevision) {
        realRevisions.add(step.realRevision);
        physicalShared.set(step.realRevision, step.revision);
        if (externalRevisions.has(step.revision)) physicalExternal.set(step.realRevision, step.revision);
      }
      if (step.recovery) {
        recoveredBatches.add(step.recovery.batchId);
        recoveryShared.set(step.recovery.batchId, step.revision);
      }
    }
  }
  // A recovery's worktree effect can have a different revision than its mainline observation.
  if (drafts.length && recoveredBatches.size) {
    for (const revision of realRevisionsForWritebacks(tx.db, tx.board, recoveredBatches)) realRevisions.add(revision);
  }
  const { db, board, key: { goalId } } = tx;
  const physical = drafts.length && realRevisions.size ? realInputsAtRevisions(db, board, realRevisions) : [];
  const sharedSteps = steps.map(step => 'batchId' in step ? step.publishedRev : step.revision);
  const sharedSuffix = sharedSteps.slice(firstUnfinished);
  const sharedPositions = new Map(sharedSteps.map((revision, position) => [revision, position + 1] as const));
  sharedPositions.set(syncedRev, 0);
  const complete = new Map<string, { from: number; through: number }[]>();
  const replayed = new Map<string, Set<string>>();
  if (physical.length && baseRev !== syncedRev) for (const scope of readAppliedSyncPaths(tx, baseRev)) {
    const from = sharedPositions.get(scope.from), through = sharedPositions.get(scope.through);
    if (from !== undefined && through !== undefined) for (const path of scope.complete) {
      const applied = complete.get(path);
      if (applied) applied.push({ from, through }); else complete.set(path, [{ from, through }]);
    }
    for (const application of scope.real) {
      let applied = replayed.get(application.revision);
      if (!applied) replayed.set(application.revision, applied = new Set());
      for (const path of application.paths) applied.add(path);
    }
  }
  const impact = new SyncImpact();
  for (const draft of drafts) for (const file of draft.files) impact.add(file);
  const history: RealInput[] = [];
  const pendingPhysical = new Map<string, AppliedRealPaths[]>();
  let unmappedPhysical = false;
  for (const step of physical) {
    const shared = physicalShared.get(step.revision) ?? (step.writebackId && recoveryShared.get(step.writebackId));
    if (shared) physicalShared.set(step.revision, shared);
    const position = shared ? sharedPositions.get(shared) : undefined;
    const prior = replayed.get(step.revision);
    const allowed = step.files.filter(({ path }) => !prior?.has(path) && (position === undefined ||
      !complete.get(path)?.some(({ from, through }) => from < position && position <= through)));
    if (allowed.length) {
      if (!shared || position === undefined) unmappedPhysical = true;
      else {
        const application = { revision: step.revision, shared, paths: allowed.map(file => file.path) };
        const pending = pendingPhysical.get(shared);
        if (pending) pending.push(application); else pendingPhysical.set(shared, [application]);
      }
    }
    const local = new SyncImpact();
    for (const file of allowed) if (impact.includes(file)) local.add(file);
    const files = allowed.filter(file => local.includes(file));
    if (!files.length) continue;
    // Keep both endpoints of a rename or namespace replacement, but do not
    // carry unrelated real paths into each historical comparison.
    for (const file of files) impact.add(file);
    const paths = new Set(files.map(file => file.path));
    const fragments = step.fragments?.flatMap(fragment => {
      const affected = fragment.files.filter(file => paths.has(file.path));
      return affected.length ? [{ ...fragment, files: affected }] : [];
    });
    history.push({ ...step, files, fragments });
  }
  function* lineages() {
    for (const fragment of drafts) yield fragment.files;
    for (const step of history) {
      yield step.files;
      for (const fragment of step.fragments ?? []) yield fragment.files;
    }
  }
  const changes = tx.state.checkpoint?.changes;
  const range = flight.ranges.delta(db, baseline, goalId, baseRev, targetRev);
  const seed = flight.ranges.delta(db, baseline, goalId, baseline.tree, baseRev);
  const projection = projectSyncTrees(db, baseline, goalId, baseRev, targetRev, seed, range, incoming, changes, lineages());
  const { base, work, target } = projection;
  const inputs: Inputs = { binding, projection, base, work, target, drafts, incoming, externalRevisions,
    physicalExternal, physicalShared, pendingPhysical, sharedSuffix, unmappedPhysical, verified };
  return { inputs, history };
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
  let viewBase = base;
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
    if (viewBase === base) { viewBase = new Map(base); inheritBaselineIdentities(viewBase, base); }
    viewBase.set(path, { ...entry, fileId: actual.fileId });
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
  return { base: viewBase, target: viewTarget, incoming: translateFragments(incoming, local), canonical };
}

function mayRelocate(input: ComparisonInputs, fragment: Fragment, write: MergeProvenance): boolean {
  if (!keepsParentIdentity(write)) return false;
  const original = input.drafts.find(draft => draft.id === fragment.id);
  return write.writes.every(({ path }) => original?.files.some(file => file.path === path)) ||
    input.verified.has(fragment.id) || isNonTeamViewFragment(fragment);
}

function realScope(files: readonly FileDelta[]): Set<string> {
  const paths = new Set<string>();
  for (const { path } of files) {
    paths.add(path);
    for (let slash = path.lastIndexOf('/'); slash !== -1; slash = path.lastIndexOf('/', slash - 1)) paths.add(path.slice(0, slash));
  }
  return paths;
}

function scopedTree(tree: Tree, paths: ReadonlySet<string>): Tree {
  const selected: Tree = new Map();
  const origins = new Map<string, string>();
  const inherited = baselineIdentities(tree);
  for (const path of paths) {
    const entry = tree.get(path);
    if (entry) selected.set(path, entry);
    const origin = inherited?.get(path);
    if (origin) origins.set(path, origin);
  }
  setBaselineIdentities(selected, origins);
  return selected;
}

function applyScope(tree: Tree, after: Tree, changed: readonly FileDelta[]): Tree {
  const result = new Map(tree);
  inheritBaselineIdentities(result, tree, after);
  for (const { path, after: entry } of changed) {
    if (entry) result.set(path, entry);
    else result.delete(path);
  }
  return result;
}

/** Verify the complete draft projection against immutable input snapshots. */
export function compare(inputs: ComparisonInputs, baseline: Pick<Baseline, 'root'>, history: readonly RealInput[],
  readRealTree: (revision: string, paths: ReadonlySet<string>) => Tree): Compared {
  let { base, work, drafts } = inputs;
  const bound = bindViewIdentities(base, inputs.target, work, drafts, inputs.incoming);
  const { target, incoming, canonical } = bound;
  base = bound.base;
  if (!drafts.length) {
    if (treeDeltas(base, work).length) throw new ContributionError('AUDIT_UNKNOWN', 'The checkpoint does not match the draft-free synchronized base.');
    return { result: { tree: translateViewTree(target, canonical), fragments: [], equivalent: [], superseded: [], conflicts: [] } };
  }
  const objects = contributionObjects(baseline.root);
  const equivalent = new Set<string>();
  const superseded = new Set<string>();
  function advance(target: Tree, theirs: readonly Fragment[], preferTheirs?: MergeOptions['preferTheirs']): Replayed | undefined {
    if (!drafts.length) { base = work = target; return; }
    const compared = rebaseDrafts(base, work, target, drafts, objects, {
      theirs, preferTheirs,
      authorize: (fragment, write) => mayRelocate(inputs, fragment, write),
    });
    if (compared.conflicts.length) return compared;
    for (const id of compared.equivalent) equivalent.add(id);
    for (const id of compared.superseded) superseded.add(id);
    base = target;
    work = compared.tree;
    drafts = compared.fragments;
  }
  function applyRealInput(step: RealInput, paths: ReadonlySet<string>): true | false | Replayed {
    const prior = scopedTree(readRealTree(step.previousRev, paths), paths);
    const after = scopedTree(readRealTree(step.revision, paths), paths);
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
    const from = scopedTree(base, paths);
    const preferred = external ? true : undefined;
    const externalId = inputs.physicalExternal?.get(step.revision) ?? step.revision;
    const theirs = step.fragments ?? [inputFragment(externalId, step.files)];
    const comparison = mergeTrees(prior, from, after, objects, { theirs, preferTheirs: preferred });
    if (comparison.conflicts.length) {
      if (comparison.conflicts.some(conflict => conflict.paths.some(path =>
        drafts.some(fragment => fragment.files.some(file => relatedPaths(file.path, path)))))) {
        return { tree: work, fragments: drafts, equivalent: [], superseded: [], conflicts: comparison.conflicts };
      }
      return false;
    }
    const changed = treeDeltas(from, comparison.tree);
    if (changed.length) {
      const failure = advance(applyScope(base, comparison.tree, changed), external ? [inputFragment(externalId, changed)] : theirs, preferred);
      if (failure) return failure;
    }
    if (external && drafts.some(fragment => fragment.files.some(file => step.files.some(actual => relatedPaths(actual.path, file.path))))) {
      // A verified restoration can end at the branch's old base bytes. Use
      // its actual disk preimage (including a not-yet-replayed writeback)
      // to recover only the verified restored ranges before replaying back.
      const final = base;
      const finalRange = scopedTree(final, paths);
      const restored = mergeTrees(after, finalRange, prior, objects, { preferTheirs: true });
      if (restored.conflicts.length) throw new ContributionError('UNCONFIRMED_REAL_MERGE', 'Cannot prove the prior image of the restored real input.');
      const restoredFiles = treeDeltas(finalRange, restored.tree);
      if (restoredFiles.length && treeDeltas(from, restored.tree).length &&
        (advance(applyScope(final, restored.tree, restoredFiles), [], true) || advance(final, [], true))) {
        throw new ContributionError('UNCONFIRMED_REAL_MERGE', 'Cannot prove the surviving edits after the verified real restoration.');
      }
    }
    return true;
  }
  const real: AppliedRealPaths[] = [];
  const conflicts: Replayed['conflicts'] = [];
  const blocked = new Set<string>();
  const blockedIds = new Set<string>();
  function isBlocked(file: FileDelta) {
    if (file.before?.fileId && blockedIds.has(file.before.fileId) || file.after?.fileId && blockedIds.has(file.after.fileId)) return true;
    for (const path of blocked) if (relatedPaths(path, file.path)) return true;
    return false;
  }
  function record(failure: Replayed, realInput?: FileConflict['realInput']): boolean {
    let grew = false;
    for (const conflict of failure.conflicts) {
      const novel = conflict.paths.some(path => !blocked.has(path)) || !!(conflict.fileId && !blockedIds.has(conflict.fileId));
      if (novel || !conflicts.length) conflicts.push(realInput ? { ...conflict, realInput } : conflict);
      for (const path of conflict.paths) blocked.add(path);
      for (const id of [conflict.fileId, conflict.base?.fileId, conflict.ours?.fileId, conflict.theirs?.fileId]) if (id) blockedIds.add(id);
      grew ||= novel;
    }
    return grew;
  }
  for (const step of history) {
    if (!drafts.length) break;
    const files = blocked.size || blockedIds.size ? step.files.filter(file => !isBlocked(file)) : step.files;
    if (!files.length) continue;
    const outcome = applyRealInput(files === step.files ? step : { ...step, files }, realScope(files));
    if (outcome === true) {
      real.push({ revision: step.revision, shared: inputs.physicalShared?.get(step.revision), paths: files.map(file => file.path) });
    } else if (outcome && !step.writebackId) {
      record(outcome, { previousRev: step.previousRev, revision: step.revision });
    }
    // Defer authored writeback conflicts to the final target. Blocking those paths
    // here would prevent a later verified disk restoration from proving its ranges.
  }
  const options = { theirs: incoming, preferTheirs: (fragment: Fragment) => inputs.externalRevisions.has(fragment.id),
    authorize: (fragment: Fragment, write: MergeProvenance) => mayRelocate(inputs, fragment, write) };
  const result = conflicts.length ? undefined : rebaseDrafts(base, work, target, drafts, objects, options);
  if (!result || result.conflicts.length) {
    if (result) record(result);
    let ranges = true;
    let proved = false;
    for (;;) {
      const independent = independentTarget(base, target, conflicts, objects, ranges);
      if (!independent) break;
      const failure = advance(independent, incoming, options.preferTheirs);
      if (!failure) { proved = true; break; }
      if (record(failure)) continue;
      if (!ranges) break;
      ranges = false;
    }
    const applied = treeDeltas(bound.base, base);
    function reachedTarget(file: FileDelta) {
      const entry = target.get(file.path);
      return !isBlocked(file) && (!entry ? !file.after : !!file.after && sameBindingImage(entry, file.after) &&
        (!entry.fileId || entry.fileId === file.after.fileId));
    }
    const complete = new Set(applied.filter(reachedTarget).map(file => file.path));
    // A physical path can change and return to the installed image without a
    // mapping delta. Consume only still-pending, unblocked paths in this exact
    // projection; a later physical revision is beyond this receipt's target.
    if (inputs.projection && inputs.pendingPhysical &&
      !conflicts.some(conflict => conflict.kind === 'replay' || !conflict.paths.length)) {
      const netZero = new Set<string>();
      for (const steps of inputs.pendingPhysical.values()) for (const step of steps) for (const path of step.paths) {
        if (!inputs.projection.paths.has(path) || complete.has(path) || netZero.has(path)) continue;
        if (reachedTarget({ path, before: bound.base.get(path) ?? null, after: base.get(path) ?? null })) netZero.add(path);
      }
      if (netZero.size) {
        // If the independent mapping did not move, prove the private replay
        // before recording a receipt for an unchanged installed image.
        const failure = proved ? undefined : advance(base, []);
        if (failure) record(failure);
        else for (const path of netZero) complete.add(path);
      }
    }
    const retained = { tree: work, fragments: drafts, equivalent: [...equivalent], superseded: [...superseded] };
    const failed = { ...retained, conflicts };
    if (equivalent.size || superseded.size || applied.length || complete.size) {
      return { result: failed, partial: { base, real, completePaths: [...complete], result: { ...retained, conflicts: [] } } };
    }
    return { result: failed };
  }
  // Keep canonical IDs so later publications can replay from the shared revision.
  return { result: { ...result, tree: translateViewTree(result.tree, canonical),
    fragments: translateFragments(result.fragments, canonical),
    equivalent: [...new Set([...equivalent, ...result.equivalent])], superseded: [...new Set([...superseded, ...result.superseded])] } };
}

function pinned(tx: LedgerTransaction, input: Inputs, fence: BranchFence) {
  const next = current(tx);
  const active = tx.state.fence;
  if (!active || active.token !== fence.token || active.kind !== 'advance' || active.epoch !== next.epoch ||
    tx.group.view?.epoch === next.epoch && active.generation !== next.generation ||
    tx.state.issue || unfinished(tx).length || tx.group.state === 'discarded' ||
    fence.head !== next.baseRev || fence.workRev !== next.workRev || !isDeepStrictEqual(next, input.binding)) {
    throw new ContributionError('SYNC_RACE', 'The synchronized input changed before the safe point.');
  }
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

/** This cursor covers complete physical steps only; independently proven paths are recorded separately. */
function appliedRealThrough(inputs: Inputs, partial: PartialSync): string | undefined {
  let through = inputs.binding.realThrough;
  if (inputs.unmappedPhysical) return through;
  const complete = new Set(partial.completePaths);
  const replayed = new Map(partial.real.map(step => [step.revision, new Set(step.paths)] as const));
  for (const revision of inputs.sharedSuffix) {
    if (inputs.pendingPhysical.get(revision)?.some(step => step.paths.some(path => !complete.has(path) &&
      !replayed.get(step.revision)?.has(path)))) break;
    through = revision;
  }
  return through;
}

function install(store: WorkspaceStore, workspace: Workspace, groupId: string, baseline: SyncBaseline,
  fence: BranchFence, comparison: Comparison, options: SyncOptions): Promise<SyncResult> {
  const { inputs, partial } = comparison;
  if (!partial) return switchAndConfirm(store, workspace, groupId, baseline, fence, comparison, options);
  const { baseRev, refs: { goalId } } = inputs.binding;
  return withPublicationVersions(baseline, goalId, [baseRev], 'stage partial group sync', db => {
    const source = partialSyncSource({ groupId, from: inputs.binding.syncedRev, through: inputs.binding.targetRev,
      complete: partial.completePaths, real: partial.real });
    const version = prepareMergedRevision(db, baseline, crypto.randomUUID(), inputs.base, partial.base,
      { goalId, parent: baseRev, source }, options.signal);
    return withStagedPublication(db, [version], ([staged]) =>
      switchAndConfirm(store, workspace, groupId, baseline, fence, comparison, options, staged!), options.signal);
  });
}

async function switchAndConfirm(store: WorkspaceStore, workspace: Workspace, groupId: string, baseline: SyncBaseline,
  fence: BranchFence, comparison: Comparison, options: SyncOptions, staged?: RevisionReference): Promise<SyncResult> {
  const { inputs, partial } = comparison;
  const result = partial?.result ?? comparison.result;
  const { targetRev, baseRev } = inputs.binding;
  const { root, ref } = ledger(store, groupId, tx => {
    pinned(tx, inputs, fence);
    if (tx.group.view?.epoch !== tx.epoch) return {};
    const root = { ...mountedRoot(tx), instance: inputs.binding.providerInstance };
    const ref: MountedBranchReference = { root: baseline.root, rootIdentity: baseline.rootIdentity,
      goalId: tx.key.goalId, epoch: tx.epoch, groupId, token: fence.token, generation: root.generation,
      head: tx.group.head, workRev: tx.group.workRev, cwd: root.cwd, viewRoot: root.rootIdentity,
      instance: tx.board.workspace!.provider?.instance, checkpoint: tx.state.checkpoint?.id };
    return { root, ref };
  }, options.lease);
  const previous = fence.checkpoint;
  const appliedRev = staged?.revision ?? targetRev;
  let switched: WorkspaceCheckpoint | undefined;
  let retain = false;
  try {
    options.signal?.throwIfAborted();
    if (root) {
      if (!previous || !workspace.switchView) throw new ContributionError('STALE_WORKSPACE', 'A mounted branch requires a native compare-and-switch provider.');
      const overlay = syncOverlay(inputs.projection, result.tree);
      retain = true;
      let lostReply = false;
      try { switched = await workspace.switchView(groupId, root.generation, previous.seq, overlay); }
      catch (error) {
        // These provider refusals precede the journal commit; I/O/connection failures do not prove that.
        if (error instanceof Error && 'code' in error && ['STALE', 'STALE_GENERATION', 'NOT_FOUND', 'WRITERS_PENDING'].includes(String(error.code))) {
          retain = false;
          throw new ContributionError('SYNC_RACE', 'The provider rejected the pinned generation or sequence.');
        }
        if (!(error instanceof Error && 'code' in error && ['PROVIDER_LOST', 'WORKSPACE_IO', 'UNCONFIRMED'].includes(String(error.code)))) throw error;
        lostReply = true;
      }
      if (lostReply) {
        const point = await checkedCapture(workspace, groupId, inputs.binding.epoch, root, false);
        // The native command may have committed despite a lost response. Do not retry
        // installation until the exact current generation, sequence and receipt are known.
        const tail = stoppedWorkspaceTail(baseline.root, baseline.tree, groupId);
        if (tail?.dirty !== false || tail.generation !== root.generation || tail.seq !== point.seq || tail.id !== point.id) {
          throw new ContributionError('UNCONFIRMED', 'The native checkpoint cannot settle the lost switch response.');
        }
        if (point.seq === previous.seq && point.id === previous.id) {
          retain = false;
          throw new ContributionError('SYNC_RACE', 'The native journal confirms the previous checkpoint.');
        }
        assertStoppedWorkspaceCheckpoint(baseline.root, baseline.tree, groupId, tail, false);
        switched = point;
      }
      // Once a native switch may have committed, finish verification even if
      // the observer cancelled. The final transaction still checks the lease.
      await verifyViewFiles(ref!, treeDeltas(inputs.work, result.tree));
      const recorded = new Set(switched!.changes.map(entry => entry.path));
      const inherited = [...inputs.projection.explicit].filter(path => !recorded.has(path) && result.tree.get(path)?.fileId);
      for (let from = 0; from < inherited.length; from += 256) {
        const paths = inherited.slice(from, from + 256);
        const actual = await workspace.inspect(groupId, paths);
        for (const [i, path] of paths.entries()) if (actual[i]?.fileId !== result.tree.get(path)!.fileId) {
          throw new ContributionError('AUDIT_UNKNOWN', `The installed identity differs at ${path}.`, { path });
        }
      }
      const point = await checkedCapture(workspace, groupId, inputs.binding.epoch, { ...root, seq: switched!.seq }, false);
      if (point.seq !== previous.seq + 1 || point.id !== switched!.id) {
        throw new ContributionError('AUDIT_UNKNOWN', 'The native switch does not match the confirmed sequence.');
      }
      proveSyncInstall(inputs.projection, result.tree, point.changes);
      switched = point;
    } else if (inputs.drafts.length || (previous && treeDeltas(inputs.base, inputs.work).length)) {
      throw new ContributionError('RECOVERY_REQUIRED', guidance.restoreDraft);
    }
    const receipt = ledger(store, groupId, tx => {
      pinned(tx, inputs, fence);
      if (staged) confirmStagedRevision(tx.db, staged);
      advanceBranch(tx, appliedRev, switched, result.fragments, result.equivalent, partial ? {
        partial: true, realThrough: appliedRealThrough(inputs, partial), superseded: result.superseded,
      } : { superseded: result.superseded });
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
      await verifyViewFiles(ref!, treeDeltas(result.tree, inputs.work));
      const point = await checkedCapture(workspace, groupId, inputs.binding.epoch, { ...root, seq: restored.seq }, false);
      if (point.id !== restored.id || point.seq !== switched.seq + 1) {
        throw new ContributionError('AUDIT_UNKNOWN', 'The prior group view could not be verified after a lost synchronization race.');
      }
      proveSyncInstall(inputs.projection, inputs.work, point.changes);
      ledger(store, groupId, tx => {
        if (tx.state.fence?.token !== fence.token || tx.epoch !== inputs.binding.epoch ||
          tx.group.mountGeneration !== inputs.binding.generation || tx.group.head !== fence.head || tx.group.workRev !== fence.workRev) {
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
  const baseline = store.read((board, db) => ({ root: board.workspace!.root, ...versionBaselineBinding(db, board.workspace!.goalId) }), options.lease);
  return synchronizeGroup(store, workspace, groupId, options, baseline, new SyncReadFlight());
}

async function synchronizeGroup(store: WorkspaceStore, workspace: Workspace, groupId: string, options: SyncOptions,
  baseline: SyncBaseline, flight: SyncReadFlight): Promise<SyncResult> {
  const budget = options.retryBudget ?? new SelectionRetryBudget();
  let wait = false;
  let preview: Comparison | undefined;
  let pins: string[] = [];
  function releasePreview() {
    for (const pin of pins) releaseVersionPin(baseline.root, pin);
    pins = [];
  }
  using protection = { [Symbol.dispose]: releasePreview };
  function compareBound(binding: Binding, fence?: BranchFence): Comparison {
    const { inputs, history } = store.read((board, db) => {
      const tx = readLedger(board, db, groupId);
      if (!tx || !isDeepStrictEqual(current(tx), binding)) {
        throw new ContributionError('SYNC_RACE', 'The synchronized input changed before comparison.');
      }
      const evidence = readInputs(tx, baseline, binding, flight);
      if (fence) pinned(tx, evidence.inputs, fence);
      return evidence;
    }, options.lease);
    return { inputs, ...compare(inputs, baseline, history, (revision, paths) => store.read((_, db) =>
      realSyncTree(db, baseline, binding.refs.goalId, realVersionId(baseline.tree, revision), paths), options.lease)) };
  }
  for (;;) {
    options.signal?.throwIfAborted();
    let fence: BranchFence | undefined;
    let busyAfter: number | undefined;
    try {
      if (!wait || !preview) {
        releasePreview();
        const reserved = ledger(store, groupId, tx => {
          schema(tx);
          if (fullyInstalled(tx) || tx.group.state === 'discarded') return status(tx, 'current');
          if (tx.state.issue) throw new ContributionError('AUDIT_UNKNOWN', 'The group contains an unattributed write.');
          if (options.waitForSafePoint === false && (tx.state.fence || unfinished(tx).length)) {
            busyAfter = branchWakeVersion(tx.board, tx.db, groupId);
            return status(tx, 'pending', { reason: 'BUSY' });
          }
          if (tx.group.view?.epoch !== tx.epoch && fragmentHistory(tx).length) return status(tx, 'pending', { reason: 'RECOVERY_REQUIRED' });
          const binding = current(tx);
          const versions = new Set([binding.baseRev, binding.syncedRev, binding.targetRev, realVersionId(baseline.tree, binding.refs.real.revision)]);
          if (binding.realThrough) versions.add(binding.realThrough);
          return { binding, pins: [...versions].map(revision =>
            acquireVersionPin(tx.db, baseline, tx.key.goalId, revision, { purpose: 'group-sync' })) };
        }, options.lease);
        if ('status' in reserved) return reserved.status === 'pending' ? pending(store, groupId, reserved.reason!, options, busyAfter) : reserved;
        pins = reserved.pins;
        preview = compareBound(reserved.binding);
      }
      busyAfter = store.read((board, db) => branchWakeVersion(board, db, groupId), options.lease);
      fence = await acquireBranchFence(store, workspace, groupId, { ...options, wait });
      const binding = ledger(store, groupId, tx => {
        if (fullyInstalled(tx, fence)) return status(tx, 'current');
        const next = current(tx);
        const { workRev: _workRev, checkpointId: _checkpointId, checkpointRef: _checkpointRef, ...oldImage } = preview!.inputs.binding;
        const { workRev: _latestWorkRev, checkpointId: _latestId, checkpointRef: _latestRef, ...newImage } = next;
        if (!isDeepStrictEqual(oldImage, newImage)) pinned(tx, preview!.inputs, fence!);
        if (!isDeepStrictEqual(next, preview!.inputs.binding)) {
          const { drafts, projection } = preview!.inputs;
          const latest = fragmentHistory(tx);
          const suffix = latest.slice(drafts.length);
          if (preview!.result.conflicts.length || !suffix.length || !isDeepStrictEqual(latest.slice(0, drafts.length), drafts) ||
            suffix.some(fragment => fragment.status === 'unknown' || fragment.files.some(({ path }) => {
              for (const affected of projection.affected) if (relatedPaths(path, affected)) return true;
              return false;
            }))) pinned(tx, preview!.inputs, fence!);
        }
        return next;
      }, options.lease);
      if ('status' in binding) return binding;
      if (!isDeepStrictEqual(binding, preview.inputs.binding)) {
        // A write that settled while we waited changes the checkpoint and its draft closure.
        // Rebuild only that sparse comparison while the newly acquired fence still owns it.
        preview = compareBound(binding, fence);
      }
      const ready = ledger(store, groupId, tx => {
        pinned(tx, preview!.inputs, fence!);
        return preview!.result.conflicts.length && !preview!.partial ? comparedConflict(tx, preview!) : preview!;
      }, options.lease);
      if ('status' in ready) return ready;
      const installed = await install(store, workspace, groupId, baseline, fence, ready, options);
      if (!ready.partial) return installed;
      preview = undefined;
      wait = false;
    } catch (error) {
      if (fence && heldFences.has(fence) && isContention(error)) return pending(store, groupId, 'UNCONFIRMED', options);
      if (!isContention(error)) {
        if (error instanceof Error && 'code' in error && ['AUDIT_UNKNOWN', 'SYNC_GAP', 'RECOVERY_REQUIRED', 'WORKSPACE_IO',
          'WORKSPACE_IO_FAULT', 'UNCONFIRMED', 'UNCONFIRMED_REAL_MERGE', 'PROVIDER_LOST', 'STALE_WORKSPACE'].includes(String(error.code))) {
          return pending(store, groupId, String(error.code), options);
        }
        throw error;
      }
      // Only restarting an invalidated preflight spends the recomputation budget.
      if (!wait && error instanceof ContributionError && error.code === 'SYNC_RACE' && budget.retry()) continue;
      if (!wait && options.waitForSafePoint !== false && budget.safePoint()) { wait = true; continue; }
      // A failed capture after acquiring a slot has already emitted its own release.
      // A failure before acquiring must keep the earlier version to catch the real holder's release.
      if (error instanceof ContributionError && error.code === 'BUSY') {
        const evidence = error.evidence as { releasedSlot?: true; wakeOn?: { after: number } } | undefined;
        if (evidence?.releasedSlot) busyAfter = evidence.wakeOn?.after;
      }
      if (fence) {
        fence.release(heldFences.delete(fence));
        fence = undefined;
        busyAfter = undefined;
      }
      return pending(store, groupId, 'BUSY', options, busyAfter);
    } finally {
      // install retains the durable fence itself only when native outcome is unverified.
      if (fence) fence.release(heldFences.delete(fence));
    }
  }
}

const heldFences = new WeakSet<BranchFence>();

function advanceUnmountedSeed(store: WorkspaceStore, groupId: string, baseline: SyncBaseline, flight: SyncReadFlight, lease?: WorkspaceLease) {
  return ledger(store, groupId, tx => {
    if (fullyInstalled(tx) || tx.group.state === 'discarded') return true;
    if (tx.group.view?.epoch === tx.epoch || tx.state.realThrough || tx.state.fence || tx.state.issue ||
      unfinished(tx).length || fragmentHistory(tx).length) return false;
    const binding = current(tx);
    flight.inputs(tx, binding);
    const previous = tx.state.checkpoint;
    if (previous && (previous.changes.length || tx.group.head !== baseline.tree)) {
      const seed = flight.ranges.delta(tx.db, baseline, tx.key.goalId, baseline.tree, binding.baseRev);
      if (!matchesSyncSeed(tx.db, baseline, tx.key.goalId, seed, previous.changes)) return false;
    }
    advanceBranch(tx, binding.targetRev, undefined, [], []);
    return true;
  }, lease);
}

type ConsumerRequest = { groupId: string; key: string; mounted: boolean; after: number };
type ConsumerWork = { key: string; promise: Promise<void>; cancel: AbortController; observers: number };
type Fanout = { authority: string; workspace?: Workspace; groups: Map<string, ConsumerWork>; reads: SyncReadFlight; batches: number };
const consumerFlights = new WeakMap<WorkspaceStore, Fanout[]>();

function consumerRequests(store: WorkspaceStore, options: SyncOptions, scope = options.groups) {
  return store.read((board, db) => {
    const workspace = board.workspace;
    if (!workspace?.head || board.closed) return;
    const { goalId, runEpoch: epoch, root, head, coordinator, provider } = workspace;
    const authority = JSON.stringify([goalId, epoch, coordinator?.session, options.lease?.session, provider?.instance]);
    const groups: ConsumerRequest[] = [];
    for (const group of board.groups ?? []) {
      const { groupId, view, mountGeneration, checkpointId, workRev, syncedRev, state } = group;
      if (state === 'discarded' || scope && !scope.has(groupId)) continue;
      const mounted = view?.epoch === epoch;
      if (groupAtSyncedRevision(group, head, epoch)) continue;
      const after = branchWakeVersion(board, db, groupId);
      const key = JSON.stringify([head, workspace.realRev, group.head, syncedRev, workRev, mountGeneration,
        checkpointId, view?.epoch, view?.generation, view?.rootIdentity, after, options.waitForSafePoint === true]);
      groups.push({ groupId, mounted, key, after });
    }
    if (groups.length) return { authority, groups, baseline: { root, ...versionBaselineBinding(db, goalId) } };
  }, options.lease);
}

async function applyConsumer(store: WorkspaceStore, workspace: Workspace | undefined, request: ConsumerRequest,
  options: SyncOptions, baseline: SyncBaseline, flight: SyncReadFlight) {
  const { groupId, after } = request;
  if (!request.mounted) {
    // Watch the pre-acquisition version so a racing release is not lost.
    const release = await acquireBranchSlot(store, groupId, { lease: options.lease, signal: options.signal });
    if (!release) { pending(store, groupId, 'BUSY', options, after); return; }
    try {
      if (advanceUnmountedSeed(store, groupId, baseline, flight, options.lease)) return;
    } catch (error) {
      if (!(error instanceof ContributionError) || !['AUDIT_UNKNOWN', 'SYNC_GAP'].includes(error.code)) throw error;
      pending(store, groupId, error.code, options);
      return;
    } finally { release(); }
    if (!workspace) { pending(store, groupId, 'RECOVERY_REQUIRED', options); return; }
    options.signal?.throwIfAborted();
    if (options.lease) store.assertLease(options.lease);
    try { await recoverGroup(store, workspace, groupId, { signal: options.signal }); }
    catch (error) {
      if (isContention(error) || error instanceof ContributionError && ['UNCONFIRMED_TAIL', 'AUDIT_UNKNOWN', 'WORKSPACE_IO_FAULT'].includes(error.code)) {
        pending(store, groupId, 'RECOVERY_REQUIRED', options);
        return;
      }
      throw error;
    }
  }
  if (!workspace) throw new ContributionError('STALE_WORKSPACE', 'The current mounted branch has no verified workspace owner.');
  await synchronizeGroup(store, workspace, groupId, options, baseline, flight);
}

async function joined(work: ConsumerWork, signal?: AbortSignal) {
  signal?.throwIfAborted();
  work.observers++;
  let cancel: (() => void) | undefined;
  try {
    if (!signal) return await work.promise;
    const { promise, reject } = Promise.withResolvers<never>();
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    return await Promise.race([work.promise, promise]);
  } finally {
    if (cancel) signal!.removeEventListener('abort', cancel);
    if (!--work.observers && signal?.aborted) work.cancel.abort(signal.reason);
  }
}

async function syncConsumer(store: WorkspaceStore, flight: Fanout, initial: ConsumerRequest, options: SyncOptions, baseline: SyncBaseline) {
  let request = initial;
  const { groupId } = request;
  for (;;) {
    options.signal?.throwIfAborted();
    const active = flight.groups.get(groupId);
    if (!active) {
      const cancel = new AbortController();
      const work: ConsumerWork = { key: request.key, cancel, observers: 0,
        promise: Promise.resolve().then(() => applyConsumer(store, flight.workspace, request, { ...options, signal: cancel.signal,
          retryBudget: undefined, waitForSafePoint: options.waitForSafePoint === true }, baseline, flight.reads))
          .finally(() => {
            // Retain the flight while a cancelled caller's native command drains.
            flight.groups.delete(groupId);
            retireFanout(store, flight);
          }) };
      flight.groups.set(groupId, work);
      await joined(work, options.signal);
      break;
    }
    if (active.key === request.key && !active.cancel.signal.aborted) {
      await joined(active, options.signal);
      break;
    }
    // A new input, checkpoint or real wake cannot borrow the older attempt.
    // Wait for this group only, then read the result actually committed by it.
    try { await joined(active, options.signal); }
    catch { options.signal?.throwIfAborted(); }
    const next = consumerRequests(store, options, new Set([groupId]));
    if (!next || next.authority !== flight.authority) return;
    request = next.groups[0]!;
  }
  if (options.lease) store.assertLease(options.lease);
}

function retireFanout(store: WorkspaceStore, flight: Fanout) {
  if (flight.batches || flight.groups.size) return;
  const active = consumerFlights.get(store);
  const index = active?.indexOf(flight) ?? -1;
  if (!active || index === -1) return;
  active.splice(index, 1);
  if (!active.length) consumerFlights.delete(store);
}

export async function syncConsumers(store: WorkspaceStore, workspace: Workspace | undefined, options: SyncOptions = {}): Promise<void> {
  options.signal?.throwIfAborted();
  const requests = consumerRequests(store, options);
  if (!requests) return;
  let active = consumerFlights.get(store);
  if (!active) consumerFlights.set(store, active = []);
  let flight = active.find(flight => flight.authority === requests.authority && flight.workspace === workspace);
  if (!flight) {
    flight = { authority: requests.authority, workspace, groups: new Map(), reads: new SyncReadFlight(), batches: 0 };
    active.push(flight);
  }
  flight.batches++;
  try {
    const outcomes = await Promise.allSettled(requests.groups.map(request => syncConsumer(store, flight!, request, options, requests.baseline)));
    const failed = outcomes.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  } finally {
    flight.batches--;
    retireFanout(store, flight);
  }
}

