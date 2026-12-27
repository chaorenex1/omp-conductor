import guidance from '../../prompts/guidance.json';
import actions from '../../prompts/actions.json';
import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Baseline } from '../baseline/baseline.ts';
import { digest } from '../baseline/baseline-git.ts';
import { revisionTree, saveRevision } from '../workspace/branch-state.ts';
import { ContributionError, fragmentHistory, ledgerTransaction, replaceDrafts, unfinished, writeState,
  type DurableCheckpoint, type LedgerTransaction } from '../workspace/checkpoints.ts';
import { recordConflicts } from '../collaboration/collaboration.ts';
import { contributionObjects, describeDelta, overlayTree, portableDelta, proveReplay, relatedPaths, treeDeltas, treeHash,
  type FileDelta, type Fragment, type Tree } from '../collaboration/contribution-replay.ts';
import { assertRealPreimages, recordRealPublication, recordRecoveredExternalInput,
  type ExternalInput } from './external-input.ts';
import { mergeTrees, rebaseDrafts, type DraftRebase, type MergeConflict, type MergeResult } from '../collaboration/merge.ts';
import type { Board } from '../planning/model.ts';
import { executions, PlanError, requireActiveAttempt, type SharedAssignment } from '../planning/plan.ts';
import { currentGoalFormat, latestControlGoal } from '../storage/control-db.ts';
import { processStopped } from '../storage/process-identity.ts';
import { diskFingerprint, inspectPublicationDisk, protectDisk, type DiskReceipt, type PublicationDiskObservation } from './protected-disk.ts';
import { existingWorktreePublication, guardWorktreePublication } from './publication-input.ts';
import { publicationPlan, publicationProgress, readPublicationPlan, savePublicationPlan, saveRecoveredSource,
  type PublicationObservation, type PublicationPlan } from './publication-state.ts';
import { handoffIssuer, settleLandedHandoff, type PublicationPayload } from './publication.ts';
import type { WorkspaceLease, WorkspaceReceipt, WorkspaceStore } from '../storage/workspace-store.ts';

function unresolved(reason: string): never {
  throw new ContributionError('RECOVERY_REQUIRED', reason);
}

const markerFor = (baseline: Baseline, plan: PublicationPlan) => ({ batchId: plan.id, goalId: plan.intent.goalId,
  rootIdentity: baseline.rootIdentity, runEpoch: plan.intent.runEpoch, scope: baseline.repository.scope });

function originalReceipt(db: Database, plan: PublicationPlan): WorkspaceReceipt {
  const { goalId, attemptId, opKey } = plan.intent;
  const row = db.query<{ payload: string }, [string, string, string]>(
    'SELECT payload FROM workspace_receipts WHERE goal_id=? AND attempt_id=? AND key=?').get(goalId, attemptId, opKey);
  const receipt = row && JSON.parse(row.payload) as WorkspaceReceipt;
  if (!receipt || !Object.entries(plan.intent).every(([key, value]) => Object.is(receipt[key as keyof WorkspaceReceipt], value))) {
    unresolved('The original publication key is missing or no longer matches this journal.');
  }
  return receipt;
}

function writeReceipt(board: Board, db: Database, receipt: WorkspaceReceipt, state: WorkspaceReceipt['state'], result: unknown) {
  if (receipt.state !== 'pending') unresolved('The original publication receipt already has a terminal result.');
  const changed = db.run('UPDATE workspace_receipts SET payload=? WHERE goal_id=? AND attempt_id=? AND key=?',
    [JSON.stringify({ ...receipt, state, result, ...(state === 'succeeded' ? { publishedRevision: board.workspace!.goalRev + 1 } : {}) }),
      receipt.goalId, receipt.attemptId, receipt.opKey]).changes;
  if (changed !== 1) unresolved('The original publication receipt disappeared during settlement.');
}

function sameDelta(a: FileDelta, b: FileDelta) {
  return a.path === b.path && diskFingerprint(a.before) === diskFingerprint(b.before) && diskFingerprint(a.after) === diskFingerprint(b.after);
}

function journalTrees(board: Board, db: Database, baseline: Baseline, plan: PublicationPlan) {
  if (!plan.recovery) unresolved('The original handoff is missing its durable write set.');
  const main = revisionTree(db, baseline, plan.expectedMain);
  const target = plan.items.length ? overlayTree(baseline.entries, plan.nextTree) : main;
  const files = plan.recovery.files;
  assertRealPreimages(board, baseline, files);
  const net = treeDeltas(main, target);
  const byPath = new Map(net.map(file => [file.path, file]));
  if (files.length !== net.length || plan.items.length !== net.length ||
    files.some(file => !byPath.has(file.path) || !sameDelta(file, byPath.get(file.path)!)) ||
    (plan.items.length && treeDeltas(target, revisionTree(db, baseline, plan.treeRef)).length)) {
    unresolved('The journaled publication write set does not reconstruct the planned mainline.');
  }
  return { main, target, files };
}

function classify(baseline: Baseline, plan: PublicationPlan, disk: readonly PublicationDiskObservation[]): PublicationObservation[] {
  const objects = contributionObjects(baseline.root);
  const files = new Map(plan.recovery!.files.map(file => [file.path, file]));
  const indexes = new Map(plan.items.map(item => [item.path, item.index]));
  return plan.items.map((item, index): PublicationObservation => {
    const { parentIdentity, live, temporary, external } = disk[index]!;
    const { path } = item;
    const row = { index, path, disk: disk[index]! };
    const unknown = (reason: string): PublicationObservation => ({ ...row, state: 'unknown', reason });
    if (row.disk.issue) return unknown(row.disk.issue);
    const peerIndex = item.movePeer !== null ? indexes.get(item.movePeer) : undefined;
    const peer = peerIndex === undefined ? undefined : plan.items[peerIndex];
    const parentIndex = indexes.get(item.parentPath);
    const parentReceipt = parentIndex === undefined ? undefined : plan.receipts[parentIndex] ??
      (plan.recovery!.witness?.index === parentIndex ? plan.recovery!.witness : undefined);
    const parent = item.parentIdentity ?? parentReceipt?.afterIdentity ?? null;
    if (parent !== parentIdentity) return unknown('The original parent identity is not established.');
    if (item.movePeer && (!peer || peer.movePeer !== path || !item.temporary || item.temporary !== peer.temporary ||
      item.operation === peer.operation)) return unknown('The journal does not bind both move endpoints.');
    const recorded = plan.receipts[index] ?? (plan.recovery!.witness?.index === index ? plan.recovery!.witness : undefined);
    const wasIssued = !!recorded || index === plan.inFlight;
    if (recorded && !isDeepStrictEqual({ ...item, parentIdentity, afterIdentity: recorded.afterIdentity }, recorded)) {
      return unknown('A receipt does not match its planned item.');
    }
    if (wasIssued && parentIdentity && item.operation === 'delete' && !live) {
      const retired = temporary?.identity === item.beforeIdentity && temporary?.fingerprint === item.beforeFingerprint;
      const moved = peer && !temporary && (peer.index === plan.inFlight || !!plan.receipts[peer.index]) &&
        disk[peer.index]!.live?.identity === item.beforeIdentity && disk[peer.index]!.live?.fingerprint === peer.afterFingerprint;
      if (retired || moved) return { ...row, state: 'applied', receipt: { ...item, parentIdentity, afterIdentity: null } };
    }
    if (recorded && item.operation !== 'delete' && live && live.identity === recorded.afterIdentity && live.fingerprint === item.afterFingerprint && !temporary &&
      (!peer || (peer.beforeIdentity === live.identity && !disk[peer.index]!.live))) {
      return { ...row, state: 'applied', receipt: recorded };
    }
    // A move without a separately recorded receipt is established by the retired source identity at the exact destination,
    // only if the namespace move did not also need an unreceipted content write.
    if (wasIssued && !recorded && peer && item.operation === 'create' && parentIdentity && !temporary && !disk[peer.index]!.live &&
      live?.identity === peer.beforeIdentity && live?.fingerprint === item.afterFingerprint && peer.beforeFingerprint === item.afterFingerprint) {
      return { ...row, state: 'applied', receipt: { ...item, parentIdentity, afterIdentity: live.identity } };
    }
    const preimage = (!live && item.beforeIdentity === null && item.beforeFingerprint === null && (!temporary || !!peer)) ||
      (live && live.identity === item.beforeIdentity && live.fingerprint === item.beforeFingerprint && !temporary);
    if (preimage && !wasIssued) return { ...row, state: 'not_started' };
    if (wasIssued) {
      const precondition = plan.recovery!.precondition;
      if (!recorded && preimage && precondition && precondition.beforeStamp === (live?.stamp ?? null) &&
        precondition.parentStamp === disk[index]!.parentStamp) return { ...row, state: 'not_started' };
      return unknown('Issued operation lacks a trustworthy current effect witness.');
    }
    const original = files.get(path)!.before;
    if (external && original?.object && live && live.identity === item.beforeIdentity && !temporary && !peer &&
      describeDelta({ path, before: original, after: external }, objects).spans?.length) return { ...row, state: 'external' };
    return unknown('A third value or new identity cannot be attributed from the protected evidence.');
  });
}

type SourceState = { tx: LedgerTransaction; point: DurableCheckpoint; fragments: Fragment[] };

function sourceState(board: Board, db: Database, plan: PublicationPlan): SourceState {
  const tx = ledgerTransaction(board, db, plan.sourceGroup);
  const { group, state, epoch } = tx;
  const point = state.checkpoint;
  if (epoch !== plan.intent.runEpoch || group.head !== (plan.sourceHead ?? plan.expectedMain) ||
    (!plan.sourceTreeRef && group.syncedRev !== plan.expectedMain) ||
    group.workRev !== plan.workRev || group.view?.epoch !== epoch || group.view.rootIdentity !== plan.intent.rootIdentity ||
    group.mountGeneration !== plan.intent.mountGeneration ||
    point?.id !== plan.checkpointId || point.seq !== plan.durableSeq || state.fence?.token !== plan.fenceToken ||
    state.fence.kind !== 'advance' || state.fence.epoch !== epoch || state.issue || unfinished(tx).length) {
    unresolved('The source checkpoint, fence, or operation ledger no longer proves the original selection.');
  }
  const fragments = fragmentHistory(tx);
  const destinations = new Map([...plan.selected, ...plan.remaining].map(fragment => [fragment.id, fragment]));
  if (destinations.size !== fragments.length || plan.selected.length + plan.remaining.length !== destinations.size || fragments.some(fragment => {
    const known = destinations.get(fragment.id);
    return !known || known.revision !== fragment.revision || known.attemptId !== fragment.attemptId || known.callId !== fragment.callId;
  })) unresolved('A source draft no longer matches the durable publication partition.');
  return { tx, point, fragments };
}

function assertOriginalAuthority(board: Board, db: Database, plan: PublicationPlan, provenance: MergeResult['provenance']): void {
  sourceState(board, db, plan);
  const { active: attempt } = handoffIssuer(board, plan);
  if (!attempt) throw new PlanError('The original publication attempt has retired and cannot issue more writes.');
  requireActiveAttempt(board, attempt, plan.intent.actorSid, true);
  const authors = new Map<string, SharedAssignment>();
  for (const { attemptId, authRev } of plan.recovery!.authorities) {
    const author = executions(board).find(execution => execution.active?.attemptId === attemptId)?.active;
    if (!author?.sid || author.authRev !== authRev) unresolved(`Publication authority drifted for ${attemptId}.`);
    const active = requireActiveAttempt(board, author, author.sid, true);
    authors.set(attemptId, active);
  }
  const selected = new Map(plan.selected.map(fragment => [fragment.id, fragment]));
  for (const row of provenance) for (const contributor of row.contributors) {
    if (contributor.side !== 'ours') continue;
    const fragment = selected.get(contributor.id);
    const author = fragment?.attemptId ? authors.get(fragment.attemptId) : undefined;
    if (!fragment || !author || fragment.ticketId !== author.id || fragment.member !== author.member || fragment.specRev !== author.version) {
      unresolved('A selected fragment no longer belongs to its original author.');
    }
  }
}

function applyDeltas(main: Tree, files: readonly FileDelta[]) {
  const changes = files.map(file => file.after ?? { ...file.before!, mode: 0, size: 0, object: null });
  return overlayTree([...main.values()], changes, main);
}

type PartialPartition = {
  sourceTarget: Tree;
  team: FileDelta[];
  external: FileDelta[];
  landed: Fragment[];
  pending: Fragment[];
  work: Tree;
  disputes: { fragment: Fragment; paths: string[] }[];
};

function partition(baseline: Baseline, plan: PublicationPlan, main: Tree, sourceBase: Tree, rows: readonly PublicationObservation[],
  source: SourceState): PartialPartition {
  const { point, fragments } = source;
  const files = new Map(plan.recovery!.files.map(file => [file.path, file]));
  const items = new Map(plan.items.map(item => [item.path, item]));
  const team = rows.filter(row => row.state === 'applied').map(row => files.get(row.path)!);
  const teamPaths = new Set(team.map(file => file.path));
  for (const path of teamPaths) {
    const peer = items.get(path)?.movePeer;
    if (peer && !teamPaths.has(peer)) unresolved(`The two endpoints of the move at ${path} cannot be assigned separate outcomes.`);
  }
  const objects = contributionObjects(baseline.root);
  const external = rows.filter(row => row.state === 'external').map(row => {
    const { before, after } = files.get(row.path)!;
    const captured = row.disk.external!;
    const bound = before?.fileId;
    if (!before || !bound || captured.mode !== before.mode || after?.fileId !== bound) unresolved(`Cannot bind external contents at ${row.path}.`);
    return describeDelta({ path: row.path, before, after: { ...captured, fileId: bound,
      baseFileId: captured.baseFileId ?? (main.get(row.path)?.fileId ? undefined : bound) } }, objects);
  });
  const appliedIds = new Set<string>();
  for (const fragment of plan.selected) {
    if (!fragment.files.some(file => teamPaths.has(file.path))) continue;
    if (fragment.files.some(file => !teamPaths.has(file.path))) unresolved(`Fragment ${fragment.id} cannot be split between applied and unexecuted paths.`);
    appliedIds.add(fragment.id);
  }
  const oldWork = overlayTree(baseline.entries, point.changes, sourceBase);
  const proof = proveReplay(sourceBase, oldWork, fragments, appliedIds, objects, { retainSelected: true });
  const byId = new Map(fragments.map(fragment => [fragment.id, fragment]));
  const restored = (part: readonly { id: string; files: FileDelta[] }[]) => part.map(row => ({ ...byId.get(row.id)!, files: row.files }));
  const landed = restored(proof.selected!);
  const remainder = restored(proof.remainder);
  const teamTree = overlayTree([...sourceBase.values()], proof.changes, sourceBase);
  const diskTree = applyDeltas(main, team);
  const exact = mergeTrees(sourceBase, teamTree, main, objects, { ours: landed });
  if (exact.conflicts.length || treeDeltas(exact.tree, diskTree).length) {
    unresolved('The applied fragment partition does not reproduce the exact verified team effects.');
  }
  for (const file of external) if (diskFingerprint(teamTree.get(file.path) ?? null) !== diskFingerprint(file.before)) {
    unresolved(`The external path ${file.path} still conflicts with the original source base.`);
  }
  const target = applyDeltas(teamTree, external);
  const conflicts = new Map<string, string[]>();
  const paths = (fragment: Fragment) => [...new Set(fragment.files.map(file => file.path))];
  let rebased: DraftRebase;
  for (;;) {
    for (const draft of remainder) if (!conflicts.has(draft.id) && draft.prerequisites.some(id => conflicts.has(id))) {
      conflicts.set(draft.id, paths(draft));
    }
    const retainedIds = new Set(remainder.filter(draft => !conflicts.has(draft.id)).map(draft => draft.id));
    const kept = proveReplay(teamTree, oldWork, remainder, retainedIds, objects, { retainSelected: true });
    const retained = restored(kept.selected!);
    const retainedWork = overlayTree([...teamTree.values()], kept.changes, teamTree);
    rebased = rebaseDrafts(teamTree, retainedWork, target, retained, objects);
    if (!rebased.conflicts.length && !rebased.equivalent.length) break;
    const prior = conflicts.size;
    // Equivalence never implicitly retires a draft during abort. Its original intent still belongs to its author.
    for (const id of rebased.equivalent) if (retainedIds.has(id)) conflicts.set(id, paths(byId.get(id)!));
    for (const conflict of rebased.conflicts) {
      const involved = new Set(conflict.contributors.filter(source => source.side === 'ours').map(source => source.id));
      for (const draft of retained) {
        if (involved.has(draft.id) || (!involved.size && draft.files.some(file => conflict.paths.some(path => relatedPaths(file.path, path))))) {
          conflicts.set(draft.id, paths(draft));
        }
      }
    }
    if (prior === conflicts.size) unresolved('The incompatible drafts cannot be mapped to their original authors.');
  }
  if (conflicts.size + rebased.fragments.length + appliedIds.size !== fragments.length ||
    new Set([...appliedIds, ...conflicts.keys(), ...rebased.fragments.map(fragment => fragment.id)]).size !== fragments.length) {
    unresolved('The rebuilt branch does not account for each original fragment exactly once.');
  }
  return { sourceTarget: target, team, external, landed, pending: rebased.fragments, work: rebased.tree,
    disputes: [...conflicts].map(([id, paths]) => ({ fragment: byId.get(id)!, paths })) };
}

/** Check the immutable evidence, not present disk bytes, when replaying a terminal partial settlement. */
function verifyRecoveryPublication(db: Database, board: Board, step: ExternalInput, previous: Tree, next: Tree) {
  const recovery = step.recovery;
  if (!recovery) unresolved('The recovery revision lacks its physical publication partition.');
  const plan = publicationPlan(db, board.workspace!.goalId, recovery.batchId);
  const seal = plan.recovery?.seal;
  const observed = plan.recovery?.observed;
  const receipt = originalReceipt(db, plan);
  const result = receipt.result as { disposition?: string; batchId?: string; mainRev?: string } | undefined;
  if (plan.state !== 'aborted_partial' || !seal || !observed || observed.length !== plan.items.length ||
    observed.some((row, index) => row.state === 'unknown' || row.index !== index || plan.items[index]?.path !== row.path) ||
    receipt.state !== 'aborted' || result?.disposition !== 'aborted_partial' || result.batchId !== plan.id || result.mainRev !== step.revision ||
    seal.revision !== step.revision || (seal.previousRev ?? plan.expectedMain) !== step.previousRev || plan.sourceGroup !== step.observedByGroup ||
    !isDeepStrictEqual(seal.git, step.observed) || !isDeepStrictEqual(seal.files, step.files) ||
    !isDeepStrictEqual(seal.fragments, recovery.fragments)) {
    unresolved('The recovery revision does not match its terminal source, journal and receipt.');
  }
  const net = new Map(treeDeltas(previous, next).map(file => [file.path, file]));
  const team = new Map(recovery.files.map(file => [file.path, file]));
  if (net.size !== step.files.length || team.size !== recovery.files.length ||
    step.files.some(file => !net.has(file.path) || !sameDelta(file, net.get(file.path)!)) ||
    recovery.files.some(file => !net.has(file.path) || !sameDelta(file, net.get(file.path)!)) ||
    !isDeepStrictEqual(recovery.diskReceipts, observed.flatMap(row => row.receipt ?? [])) ||
    recovery.diskReceipts.length !== team.size || recovery.diskReceipts.some(receipt => !team.has(receipt.path) ||
      receipt.beforeFingerprint !== diskFingerprint(team.get(receipt.path)!.before) ||
      receipt.afterFingerprint !== diskFingerprint(team.get(receipt.path)!.after)) ||
    !isDeepStrictEqual(recovery.attemptIds, [...new Set(recovery.fragments.flatMap(fragment => fragment.attemptId ?? []))])) {
    unresolved('The recovery revision does not account for its exact changed paths or physical receipt set.');
  }
  return recovery;
}

export type PublicationRecoveryResult = { state: 'clear' | 'published' | 'aborted' | 'aborted_partial' | 'recovery_required' | 'approval_required';
  batchId?: string; approval?: string; receipt?: WorkspaceReceipt; mainRev?: string;
  items?: { index: number; path: string; operation: string; state: string; reason?: string }[];
  reason?: string; remaining?: string[]; conflicts?: { changeId: string; ticketId: string | null; paths: string[] }[];
  sourceGroup?: string; attemptIds?: string[]; affectedGroups?: string[] };

/** Only the stopped executor's old-epoch recovery owner can classify, continue, or seal an original publication. */
export async function reconcilePublication(store: WorkspaceStore, lease: WorkspaceLease, approval?: string): Promise<PublicationRecoveryResult> {
  store.assertRecoveryLease(lease);
  const { board, plan, pending, format } = store.read((board, db) => {
    const pending = board.publicationPending?.batchId;
    const id = pending ?? board.lastPublicationSettlement;
    return { board, pending, plan: id ? readPublicationPlan(db, lease.goalId, id) : undefined,
      format: latestControlGoal(db).get()?.format };
  });
  if (!plan) return pending ? { state: 'recovery_required', batchId: pending, reason: 'The pending journal is missing.' } : { state: 'clear' };
  if (plan.kind !== 'handoff' || format !== currentGoalFormat) return pending ?
    { state: 'recovery_required', batchId: pending, sourceGroup: plan.sourceGroup,
      reason: `Format ${format ?? 'unknown'} publication requires the original Conductor version. Run /reconcile there before upgrading.` } :
    { state: 'clear' };
  const baseline = store.baseline();
  const marker = markerFor(baseline, plan);
  if (!pending) {
    if (plan.intent.runEpoch !== lease.runEpoch) return { state: 'clear' };
    try {
      if (plan.state === 'aborted_partial') store.read((current, db) => {
        const step = current.externalInputs?.find(input => input.recovery?.batchId === plan.id);
        if (!step) unresolved('The terminal handoff lost its verified partial revision.');
        verifyRecoveryPublication(db, current, step, revisionTree(db, baseline, step.previousRev), revisionTree(db, baseline, step.revision));
      });
      if (plan.items.length && existingWorktreePublication(baseline, marker)) {
        const disk = inspectPublicationDisk(baseline, [], []);
        try { existingWorktreePublication(baseline, marker)?.release(); }
        finally { disk.close(); }
      }
    } catch (error) {
      return { state: 'recovery_required', batchId: plan.id, reason: error instanceof Error ? error.message : String(error) };
    }
    const receipt = store.read((_board, db) => originalReceipt(db, plan));
    return { state: plan.state as 'published' | 'aborted' | 'aborted_partial', batchId: plan.id, receipt,
      mainRev: plan.recovery?.seal?.revision ?? (plan.state === 'published' ? plan.settlementRev ?? plan.treeRef : plan.expectedMain) };
  }
  const blocked = (reason: string): PublicationRecoveryResult => ({ state: 'recovery_required', batchId: plan.id,
    mainRev: plan.expectedMain, sourceGroup: plan.sourceGroup, attemptIds: plan.attemptIds,
    ...(plan.recovery?.observed ? { items: publicationProgress(plan).items } : {}), reason });
  const { provider } = board.workspace!;
  if (!plan.recovery || plan.intent.runEpoch !== lease.runEpoch || !plan.executor.identity ||
    !processStopped(plan.executor.pid, plan.executor.identity) || (provider && provider.instance !== plan.executor.providerInstance)) {
    return blocked('The exact old publication executor or provider is not proven stopped.');
  }
  const identities = board.workspace!.realIdentities;
  const update = (change: (current: Board, db: Database, latest: PublicationPlan, receipt: WorkspaceReceipt) => void) => {
    store.assertRecoveryLease(lease);
    const latest = store.mutate((current, db) => {
      const latest = publicationPlan(db, lease.goalId, plan.id);
      if (!isDeepStrictEqual(latest, plan)) unresolved('Another owner changed the recovery journal.');
      const receipt = originalReceipt(db, latest);
      if (receipt.state !== 'pending') unresolved('The original publication key has already been sealed.');
      change(current, db, latest, receipt);
      savePublicationPlan(current, db, latest);
      return latest;
    }, lease, { publicationRecovery: true });
    Object.assign(plan, latest);
    if (latest.inFlight === undefined) delete plan.inFlight;
    if (!latest.failure) delete plan.failure;
  };
  const unsettled = (reason: string) => {
    update((current, db, latest, receipt) => {
      latest.state = 'recovery_required';
      latest.failure = { code: 'RECOVERY_REQUIRED', reason };
      writeReceipt(current, db, receipt, 'pending', publicationProgress(latest));
    });
    return blocked(reason);
  };
  if (!plan.items.length) {
    try {
      update((current, db, latest, receipt) => {
        const { tx } = sourceState(current, db, latest);
        delete tx.state.fence;
        writeState(tx);
        latest.state = 'aborted';
        writeReceipt(current, db, receipt, 'aborted', { batchId: latest.id, mainRev: latest.expectedMain,
          disposition: 'aborted', reason: 'Stopped publication had no worktree writes.' });
      });
      return { state: 'aborted', batchId: plan.id, receipt: store.read((_board, db) => originalReceipt(db, plan)) };
    } catch (error) { return blocked(error instanceof Error ? error.message : String(error)); }
  }
  try {
    const { main, target, files, source, sourceTarget, payload } = store.read((current, db) => {
      handoffIssuer(current, plan);
      return { ...journalTrees(current, db, baseline, plan),
        source: revisionTree(db, baseline, plan.sourceHead ?? plan.expectedMain),
        sourceTarget: revisionTree(db, baseline, plan.sourceTreeRef ?? plan.treeRef),
        payload: originalReceipt(db, plan).payload as PublicationPayload };
    });
    const objects = contributionObjects(baseline.root);
    const replay = mergeTrees(source, sourceTarget, main, objects, { ours: plan.selected });
    const itemsByPath = new Map(replay.files.map(file => [file.path, file]));
    if (replay.conflicts.length || treeDeltas(target, replay.tree).length || itemsByPath.size !== files.length ||
      files.some(file => !itemsByPath.has(file.path) || !sameDelta(file, itemsByPath.get(file.path)!))) {
      return unsettled('The original selected authors do not reconstruct the durable write plan.');
    }
    const candidateTree = treeHash(target);
    if (plan.checks.some(check => check.candidateTree !== candidateTree)) return unsettled('A journaled check differs from the planned candidate.');
    const disk = inspectPublicationDisk(baseline, files, plan.items, { identities });
    let verified: DiskReceipt[];
    try {
      const markerGuard = existingWorktreePublication(baseline, marker);
      if (!markerGuard && (plan.inFlight !== undefined || plan.receipts.length)) return unsettled('The issued handoff lost its exact worktree marker.');
      const rows = classify(baseline, plan, disk.observations);
      disk.verify();
      markerGuard?.assertHeld();
      update((_current, _db, latest) => { latest.recovery!.observed = rows; });
      if (rows.some(row => row.state === 'unknown')) return unsettled('At least one item lacks durable attribution or a complete move witness.');
      verified = rows.flatMap(row => row.receipt ?? []);
      const authority = rows.some(row => row.state === 'not_started') && store.read((current, db) => {
        try { assertOriginalAuthority(current, db, plan, replay.provenance); }
        catch (error) {
          if (!(error instanceof PlanError)) throw error;
          return { reason: error.message, controlRev: current.control?.revision ?? 0 };
        }
      });
      const drift = board.workspace!.head !== plan.expectedMain && plan.checks.length > 0;
      if (authority || drift || rows.some(row => row.state === 'external')) {
        if (!verified.length) {
          update((current, db, latest, receipt) => {
            const { tx } = sourceState(current, db, latest);
            delete tx.state.fence;
            writeState(tx);
            latest.state = 'aborted';
            writeReceipt(current, db, receipt, 'aborted', { batchId: latest.id, mainRev: current.workspace!.head,
              disposition: 'aborted', reason: 'The original handoff cannot continue and issued no verified writes. Recheck the latest input.' });
          });
          markerGuard?.release();
          return { state: 'aborted', batchId: plan.id, receipt: store.read((_board, db) => originalReceipt(db, plan)) };
        }
        const rebuild = store.read((current, db) => {
          const result = partition(baseline, plan, main, source, rows, sourceState(current, db, plan));
          // These are disjoint, independently witnessed paths. Bind each to
          // the last confirmed physical preimage, not the startup tree: an
          // input may have been created or replaced since project baseline.
          assertRealPreimages(current, baseline, [...result.team, ...result.external]);
          return result;
        });
        const scope = digest(JSON.stringify([lease.goalId, baseline.rootIdentity, plan.intent.runEpoch, plan.id, board.workspace!.head,
          plan.checkpointId, plan.workRev, rows, authority, rebuild.pending.map(draft => draft.id), rebuild.disputes]));
        const conflicts = rebuild.disputes.map(({ fragment, paths }) => ({ changeId: fragment.id, ticketId: fragment.ticketId, paths }));
        const remaining = rebuild.pending.map(draft => draft.id);
        if (approval !== scope) return { state: 'approval_required', batchId: plan.id, approval: scope, mainRev: plan.expectedMain,
          items: publicationProgress(plan).items, remaining, conflicts, sourceGroup: plan.sourceGroup, attemptIds: plan.attemptIds,
          affectedGroups: board.groups?.filter(group => group.state !== 'discarded').map(group => group.groupId),
          reason: approval ? guidance.confirmDrift : authority ? authority.reason : guidance.abortBatch };
        disk.verify(true);
        markerGuard?.assertHeld();
        update((current, db, latest, receipt) => {
          if (authority && (current.control?.revision ?? 0) !== authority.controlRev) {
            unresolved('The original write authority changed after termination was confirmed.');
          }
          sealPartial(current, db, baseline, latest, receipt, approval, rows, rebuild);
        });
        markerGuard?.release();
        return { state: 'aborted_partial', batchId: plan.id, mainRev: plan.recovery!.seal!.revision, remaining, conflicts,
          receipt: store.read((_board, db) => originalReceipt(db, plan)) };
      }
    } finally { disk.close(); }
    if (verified.length < plan.receipts.length || verified.some((receipt, i) => receipt.index !== i)) {
      return unsettled('The original write effects are not a verified prefix of the journal.');
    }
    const continuation = await protectDisk(baseline, files, { identities, continuation: { items: plan.items, receipts: verified } });
    try {
      const markerGuard = existingWorktreePublication(baseline, marker) ?? guardWorktreePublication(baseline, marker, () => false);
      update((current, db, latest) => {
        if (verified.length < latest.items.length) assertOriginalAuthority(current, db, latest, replay.provenance);
        else sourceState(current, db, latest);
        latest.receipts = verified;
        delete latest.inFlight;
        delete latest.recovery!.witness;
        delete latest.recovery!.precondition;
        latest.state = 'applying';
      });
      for (let index = verified.length; index < plan.items.length; ++index) {
        markerGuard.assertHeld();
        const item = await continuation.apply(index, witness => update((_current, _db, latest) => { latest.recovery!.witness = witness; }),
          precondition => update((current, db, latest) => {
            assertOriginalAuthority(current, db, latest, replay.provenance);
            latest.inFlight = index;
            latest.recovery!.precondition = precondition;
          }));
        update((_current, _db, latest) => {
          latest.receipts.push(item);
          delete latest.inFlight;
          delete latest.recovery!.witness;
          delete latest.recovery!.precondition;
        });
      }
      continuation.verify();
      markerGuard.assertHeld();
      update((current, db, latest, receipt) => {
        sourceState(current, db, latest);
        const result = settleLandedHandoff(current, db, baseline, latest, payload);
        const tx = ledgerTransaction(current, db, latest.sourceGroup);
        delete tx.state.fence;
        writeState(tx);
        writeReceipt(current, db, receipt, 'succeeded', result);
      });
      markerGuard.release();
      return { state: 'published', batchId: plan.id, mainRev: plan.settlementRev ?? plan.treeRef,
        receipt: store.read((_board, db) => originalReceipt(db, plan)) };
    } finally { await continuation.close(); }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (plan.state === 'published' || plan.state === 'aborted_partial' || plan.state === 'aborted') {
      return { state: 'recovery_required', batchId: plan.id, receipt: store.read((_board, db) => originalReceipt(db, plan)), reason };
    }
    return unsettled(reason);
  }
}

function sealPartial(board: Board, db: Database, baseline: Baseline, plan: PublicationPlan, receipt: WorkspaceReceipt,
  approval: string, rows: PublicationObservation[], result: PartialPartition) {
  const { tx, point, fragments } = sourceState(board, db, plan);
  const { sourceTarget, team, external, landed, pending, work, disputes } = result;
  const previousRev = board.workspace!.head!;
  const main = revisionTree(db, baseline, previousRev);
  const files = [...team, ...external];
  const target = applyDeltas(main, files);
  const revision = treeDeltas(main, target).length ? crypto.randomUUID() : previousRev;
  const remaining = pending.map(draft => draft.id);
  const diskReceipts = rows.flatMap(row => row.receipt ?? []);
  if (revision !== previousRev) {
    saveRevision(db, baseline, revision, target);
    board.workspace!.head = revision;
    const input: ExternalInput = { previousRev, revision, files, observedByGroup: plan.sourceGroup,
      ...(external.length && { realRevision: revision }),
      identities: Object.fromEntries(rows.filter(row => row.state === 'external').map(row => [row.path, row.disk.live!.identity])),
      recovery: { batchId: plan.id, files: team, fragments: landed, diskReceipts,
        attemptIds: [...new Set(landed.flatMap(fragment => fragment.attemptId ?? []))] } };
    (board.externalInputs ??= []).push(input);
    recordRealPublication(board, baseline, input.recovery!);
    recordRecoveredExternalInput(board, baseline, input);
  }
  const needsSync = treeDeltas(target, sourceTarget).length > 0;
  const sourceRevision = needsSync ? `${plan.id}:recovery-source` : revision;
  if (needsSync) saveRevision(db, baseline, sourceRevision, sourceTarget);
  replaceDrafts(tx, fragments, pending, [], sourceRevision);
  tx.group.head = sourceRevision;
  if (!needsSync) {
    tx.group.syncedRev = revision;
    delete tx.state.realThrough;
  }
  tx.group.workRev++;
  tx.state.restoreCheckpointId = point.id;
  delete tx.state.checkpoint;
  delete tx.state.checkpointRef;
  delete tx.state.fence;
  delete tx.group.checkpointId;
  writeState(tx);
  saveRecoveredSource(board, db, plan.sourceGroup, { head: sourceRevision, workRev: tx.group.workRev,
    changes: portableDelta(overlayTree(baseline.entries, []), work), operationRefs: point.operationRefs });
  const conflictEvidence: MergeConflict[] = disputes.flatMap(({ fragment }) => fragment.files.map(file => ({ kind: 'overlap',
    reason: 'A preserved recovery draft requires an authorized repair against the verified original worktree.',
    path: file.path, paths: fragment.files.map(delta => delta.path), fileId: file.before?.fileId ?? file.after?.fileId,
    base: file.before, ours: file.after, theirs: target.get(file.path) ?? null,
    contributors: [{ ...fragment, side: 'ours', changeId: fragment.id, paths: [file.path], spans: file.spans }] })));
  const conflicts = recordConflicts(board, db, { operation: 'publication', groupId: plan.sourceGroup, callId: plan.id,
    baseRev: plan.expectedMain, targetRev: revision, workRev: tx.group.workRev, conflicts: conflictEvidence, external: true });
  plan.state = 'aborted_partial';
  plan.verified = false;
  plan.recovery!.seal = { approval, revision, previousRev, files, fragments: landed, remaining, disputes };
  delete plan.failure;
  writeReceipt(board, db, receipt, 'aborted', { disposition: 'aborted_partial', batchId: plan.id, mainRev: revision,
    previousRev: plan.expectedMain, selectedIds: plan.selected.map(fragment => fragment.id), remaining,
    paths: team.map(file => file.path), worktreeApplied: true, conflicts, warnings: [], nextActions: [actions.verifyRecovery] });
}
