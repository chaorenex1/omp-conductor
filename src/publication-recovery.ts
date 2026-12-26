import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { checkOutputs, acceptSettledProduction, reconcileExternalInputs, reconcileGroupPublications, recordOutputs } from './agreements.ts';
import type { Baseline } from './baseline.ts';
import { digest, fold } from './baseline-git.ts';
import { advanceBranch, revisionTree, saveRevision } from './branch-state.ts';
import { ContributionError, fragmentHistory, ledgerTransaction, replaceDrafts, unfinished, writeState } from './checkpoints.ts';
import { recordCollaborationInput, recordDisputes, recordPublication, recordRecoveryRepairEvidence, retireCollaborationDrafts,
  type Dispute } from './collaboration.ts';
import { assertPublicationAllowed } from './control.ts';
import { contributionObjects, describeDelta, overlayTree, portableDelta, proveReplay, relatedPaths, treeDeltas, treeHash,
  type FileDelta, type Fragment, type Tree } from './contribution-replay.ts';
import type { ExternalInput } from './external-input.ts';
import { mergeTrees, rebaseDrafts, type DraftRebase, type MergeConflict, type MergeResult } from './merge.ts';
import type { Board } from './model.ts';
import { requireActiveAttempt, settlePublishedAttempt, type SharedAssignment } from './plan.ts';
import { processStopped } from './process-identity.ts';
import { diskFingerprint, inspectPublicationDisk, protectDisk, type DiskReceipt, type PublicationDiskObservation } from './protected-disk.ts';
import { assertPublicationInput, checkPublicationInput, existingWorktreePublication, guardWorktreePublication, readPublicationGitInput,
  retainPublicationGitInput, type PublicationGitInput } from './publication-input.ts';
import { publicationPlan, publicationProgress, publishedDiskIdentities, savePublicationPlan, saveRecoveredSource,
  type Publication, type PublicationObservation, type PublicationPlan, type PublicationRepair } from './publication-state.ts';
import { canPublishFragment, proveExternalOwnership, type PublicationPayload } from './publication.ts';
import type { WorkspaceLease, WorkspaceReceipt, WorkspaceStore } from './workspace-store.ts';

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
  if (board.workspace!.head !== plan.expectedMain || !plan.recovery) unresolved('The mainline no longer matches the journaled publication.');
  const main = revisionTree(db, baseline, plan.expectedMain);
  const target = plan.items.length ? overlayTree(baseline.entries, plan.nextTree) : main;
  const files = plan.recovery.files;
  const net = treeDeltas(main, target);
  const byPath = new Map(net.map(file => [file.path, file]));
  if (files.length !== net.length || plan.items.length !== net.length ||
    files.some(file => !byPath.has(file.path) || !sameDelta(file, byPath.get(file.path)!))) {
    unresolved('The journaled publication write set does not reconstruct the planned mainline.');
  }
  return { main, target, files };
}

function classify(baseline: Baseline, plan: PublicationPlan, disk: readonly PublicationDiskObservation[]): PublicationObservation[] {
  const objects = contributionObjects(baseline.root);
  const tracked = new Set(baseline.headTree.entries.map(entry => fold(entry.path)));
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
    if (external && original?.object && live && live.identity === item.beforeIdentity && !temporary && !peer && tracked.has(fold(path)) &&
      describeDelta({ path, before: original, after: external }, objects).spans?.length) return { ...row, state: 'external' };
    return unknown('A third value or new identity cannot be attributed from the protected evidence.');
  });
}

function sourceState(board: Board, db: Database, plan: PublicationPlan) {
  const tx = ledgerTransaction(board, db, plan.sourceGroup);
  const { group, state, epoch } = tx;
  const point = state.checkpoint;
  if (epoch !== plan.intent.runEpoch || group.head !== plan.expectedMain || group.syncedRev !== plan.expectedMain ||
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

function assertOriginalAuthority(board: Board, db: Database, plan: PublicationPlan, target: Tree,
  payload: PublicationPayload, provenance: MergeResult['provenance']): void {
  sourceState(board, db, plan);
  const attempt = board.tickets.find(ticket => ticket.active?.attemptId === plan.intent.attemptId)?.active as SharedAssignment | undefined;
  if (!attempt || attempt.sid !== plan.intent.actorSid || attempt.authRev !== plan.intent.authRev ||
    attempt.rootIdentity !== plan.intent.rootIdentity || attempt.runEpoch !== plan.intent.runEpoch ||
    attempt.generation !== plan.intent.mountGeneration) unresolved('The original publication attempt is no longer authorized.');
  requireActiveAttempt(board, attempt, plan.intent.actorSid, true);
  assertPublicationAllowed(board, attempt.id);
  const authors = new Map<string, SharedAssignment>();
  for (const { attemptId, authRev } of plan.recovery!.authorities) {
    const author = board.tickets.find(ticket => ticket.active?.attemptId === attemptId)?.active;
    if (!author?.sid || author.authRev !== authRev) unresolved(`Publication authority drifted for ${attemptId}.`);
    const active = requireActiveAttempt(board, author, author.sid, true);
    assertPublicationAllowed(board, active.id);
    authors.set(attemptId, active);
  }
  const selected = new Map(plan.selected.map(fragment => [fragment.id, fragment]));
  for (const row of provenance) for (const contributor of row.contributors) {
    if (contributor.side !== 'ours') continue;
    const fragment = selected.get(contributor.id);
    if (!fragment?.attemptId || !authors.has(fragment.attemptId) || !canPublishFragment(board, fragment, row)) {
      unresolved('An original author no longer has the exact final-path authority.');
    }
  }
  checkOutputs(board, attempt, payload.outputs ?? [], plan.recovery!.files.map(file => file.path), payload.evidence,
    { checks: plan.checks, candidate: target });
}

function applyDeltas(main: Tree, files: readonly FileDelta[]) {
  const changes = files.map(file => file.after ?? { ...file.before!, mode: 0, size: 0, object: null });
  return overlayTree([...main.values()], changes, main);
}

function partition(baseline: Baseline, plan: PublicationPlan, main: Tree, rows: readonly PublicationObservation[],
  source: ReturnType<typeof sourceState>) {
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
  const oldWork = overlayTree(baseline.entries, point.changes, main);
  const proof = proveReplay(main, oldWork, fragments, appliedIds, objects, { retainSelected: true });
  const teamTree = applyDeltas(main, team);
  if (treeDeltas(overlayTree([...main.values()], proof.changes, main), teamTree).length) {
    unresolved('The applied fragment partition does not reproduce the exact verified team effects.');
  }
  const byId = new Map(fragments.map(fragment => [fragment.id, fragment]));
  const restored = (part: readonly { id: string; files: FileDelta[] }[]) => part.map(row => ({ ...byId.get(row.id)!, files: row.files }));
  const landed = restored(proof.selected!);
  const remainder = restored(proof.remainder);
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
  return { target, team, external, landed, pending: rebased.fragments, work: rebased.tree,
    disputes: [...conflicts].map(([id, paths]) => ({ fragment: byId.get(id)!, paths })) };
}

function addRepairs(board: Board, plan: PublicationPlan, revision: string, result: ReturnType<typeof partition>, notices: readonly Dispute[]) {
  const repairs = new Map<string, PublicationRepair>();
  function add(fragment: Fragment, conflict: boolean) {
    const { attemptId, ticketId } = fragment;
    if (!attemptId || !ticketId) unresolved('A recovered fragment has no responsible producer.');
    const item = repairs.get(ticketId) ?? { batchId: plan.id, recoveryRev: revision, groupId: plan.sourceGroup,
      ticketId, attemptId, paths: [], conflicts: [], repaired: [], disputeIds: [] };
    for (const file of fragment.files) {
      if (!item.paths.includes(file.path)) item.paths.push(file.path);
      if (conflict && !item.conflicts.includes(file.path)) item.conflicts.push(file.path);
    }
    repairs.set(ticketId, item);
  }
  for (const fragment of result.landed) add(fragment, false);
  for (const { fragment } of result.disputes) add(fragment, true);
  for (const notice of notices) for (const author of notice.contributors) {
    if (author.side === 'ours') repairs.get(author.ticketId)?.disputeIds.push(notice.conflictId);
  }
  if (repairs.size) (board.publicationRepairs ??= []).push(...repairs.values());
}

export function assertPublicationRepairsComplete(board: Board): void {
  const outstanding = board.publicationRepairs?.filter(item => !item.verifiedBy);
  if (outstanding?.length) throw new ContributionError('RECOVERY_REPAIR_REQUIRED',
    'A terminated partial publication still needs authorized repair or verification.', outstanding);
}

/** Verify the non-success journal before treating its landed partition as team content at freeze. */
export function verifyRecoveryPublication(db: Database, board: Board, step: ExternalInput, previous: Tree, next: Tree) {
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
    seal.revision !== step.revision || plan.expectedMain !== step.previousRev || plan.sourceGroup !== step.observedByGroup ||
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
  const { board, plan, pending } = store.read((board, db) => {
    if (!board.workspace?.p2) unresolved('Cross-epoch publication recovery is available only in P2.');
    const pending = board.publicationPending?.batchId;
    const id = pending ?? board.lastPublicationSettlement;
    return { board, pending, plan: id ? publicationPlan(db, lease.goalId, id) : undefined };
  });
  if (!plan) return { state: 'clear' };
  const baseline = store.baseline();
  const marker = markerFor(baseline, plan);
  if (!pending) {
    if (plan.intent.runEpoch !== lease.runEpoch) return { state: 'clear' };
    try {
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
      mainRev: plan.recovery?.seal?.revision ?? (plan.state === 'published' ? plan.treeRef : plan.expectedMain) };
  }
  const blocked = (reason: string): PublicationRecoveryResult => ({ state: 'recovery_required', batchId: plan.id,
    mainRev: plan.expectedMain, sourceGroup: plan.sourceGroup, attemptIds: plan.attemptIds,
    ...(plan.recovery?.observed ? { items: publicationProgress(plan).items } : {}), reason });
  const { coordinator, provider } = board.workspace!;
  if (!plan.recovery || plan.intent.runEpoch !== lease.runEpoch || !plan.executor.identity ||
    plan.executor.pid !== coordinator?.pid || plan.executor.identity !== coordinator?.identity ||
    !processStopped(plan.executor.pid, plan.executor.identity) || (provider && provider.instance !== plan.executor.providerInstance)) {
    return blocked('The exact old publication executor or provider is not proven stopped.');
  }
  const identities = publishedDiskIdentities(board);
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
    const { main, target, files } = store.read((current, db) => journalTrees(current, db, baseline, plan));
    const payload = store.read((_board, db) => originalReceipt(db, plan)).payload as PublicationPayload;
    const disk = inspectPublicationDisk(baseline, files, plan.items, { identities });
    try {
      const markerGuard = existingWorktreePublication(baseline, marker);
      if (!markerGuard && (plan.inFlight !== undefined || plan.receipts.length)) return unsettled('The issued publication lost its exact worktree marker.');
      const rows = classify(baseline, plan, disk.observations);
      disk.verify();
      markerGuard?.assertHeld();
      update((_current, _db, latest) => { latest.recovery!.observed = rows; });
      if (rows.some(row => row.state === 'unknown')) return unsettled('At least one item lacks durable attribution or a complete move witness.');
      if (rows.some(row => row.state === 'external')) {
        const latestGit = retainPublicationGitInput(baseline);
        try {
          const observed = readPublicationGitInput(baseline);
          latestGit.assertHeld(observed);
          const rebuild = store.read((current, db) => {
            const result = partition(baseline, plan, main, rows, sourceState(current, db, plan));
            proveExternalOwnership(current, baseline, plan.expectedMain, result.team, result.external);
            return result;
          });
          const scope = digest(JSON.stringify([lease.goalId, baseline.rootIdentity, plan.intent.runEpoch, plan.id, plan.expectedMain,
            plan.checkpointId, plan.workRev, observed, rows, rebuild.pending.map(draft => draft.id), rebuild.disputes]));
          const conflicts = rebuild.disputes.map(({ fragment, paths }) => ({ changeId: fragment.id, ticketId: fragment.ticketId, paths }));
          const remaining = rebuild.pending.map(draft => draft.id);
          if (approval !== scope) return { state: 'approval_required', batchId: plan.id, approval: scope, mainRev: plan.expectedMain,
            items: publicationProgress(plan).items, remaining, conflicts, sourceGroup: plan.sourceGroup, attemptIds: plan.attemptIds,
            affectedGroups: board.groups?.filter(group => group.state !== 'discarded').map(group => group.groupId),
            reason: approval ? 'The approved situation drifted. Confirm the newly observed scope.' : 'Confirm terminating this exact batch and preserving the verified recovery baseline.' };
          disk.verify(true);
          markerGuard?.assertHeld();
          latestGit.assertHeld(observed);
          assertPublicationInput(baseline, observed);
          update((current, db, latest, receipt) => {
            sealPartial(current, db, baseline, latest, receipt, main, observed, scope, rows, rebuild);
          });
          markerGuard?.release();
          return { state: 'aborted_partial', batchId: plan.id, mainRev: plan.recovery!.seal!.revision, remaining, conflicts,
            receipt: store.read((_board, db) => originalReceipt(db, plan)) };
        } finally { latestGit.close(); }
      }
    } finally { disk.close(); }
    const verified = plan.recovery.observed!.flatMap(row => row.receipt ?? []);
    if (verified.some((receipt, i) => receipt.index !== i)) return unsettled('Verified effects are not a contiguous prefix of the original plan.');
    if (verified.length < plan.receipts.length) return unsettled('A recorded worktree receipt no longer has a verified effect.');
    const candidateTree = treeHash(target);
    if (plan.checks.some(check => check.candidateTree !== candidateTree)) return unsettled('A journaled submission check does not match the planned candidate.');
    const replay = verified.length < plan.items.length ?
      mergeTrees(main, target, main, contributionObjects(baseline.root), { ours: plan.selected }) : undefined;
    if (replay && (replay.conflicts.length || treeDeltas(target, replay.tree).length)) {
      return unsettled('The original selected authors do not reconstruct the remaining write plan.');
    }
    const continuation = await protectDisk(baseline, files, { identities, continuation: { items: plan.items, receipts: verified } });
    try {
      const git = retainPublicationGitInput(baseline);
      try {
        if (!plan.git) return unsettled('The original batch does not bind the Git target and index.');
        git.assertHeld(plan.git);
        const input = checkPublicationInput(baseline, main, files);
        if (!isDeepStrictEqual(input, plan.git)) return unsettled('Git HEAD or index drifted from the original authorization.');
        const markerGuard = existingWorktreePublication(baseline, marker) ?? guardWorktreePublication(baseline, marker, () => false);
        update((current, db, latest) => {
          if (replay) assertOriginalAuthority(current, db, latest, target, payload, replay.provenance);
          else sourceState(current, db, latest);
          latest.receipts = verified;
          delete latest.inFlight;
          delete latest.recovery!.witness;
          delete latest.recovery!.precondition;
          latest.state = 'applying';
        });
        for (let index = verified.length; index < plan.items.length; ++index) {
          markerGuard.assertHeld();
          git.assertHeld(plan.git);
          const receipt = await continuation.apply(index, witness => update((_current, _db, latest) => { latest.recovery!.witness = witness; }),
            precondition => update((current, db, latest) => {
              assertOriginalAuthority(current, db, latest, target, payload, replay!.provenance);
              latest.inFlight = index;
              latest.recovery!.precondition = precondition;
            }));
          update((_current, _db, latest) => {
            latest.receipts.push(receipt);
            delete latest.inFlight;
            delete latest.recovery!.witness;
            delete latest.recovery!.precondition;
          });
        }
        continuation.verify();
        markerGuard.assertHeld();
        git.assertHeld(plan.git);
        assertPublicationInput(baseline, plan.git);
        update((current, db, latest, receipt) => settleContinued(current, db, baseline, latest, receipt, target, payload));
        markerGuard.release();
        return { state: 'published', batchId: plan.id, mainRev: plan.treeRef, receipt: store.read((_board, db) => originalReceipt(db, plan)) };
      } finally { git.close(); }
    } finally { await continuation.close(); }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (plan.state === 'published' || plan.state === 'aborted_partial') return { state: 'recovery_required', batchId: plan.id,
      receipt: store.read((_board, db) => originalReceipt(db, plan)), reason };
    return unsettled(reason);
  }
}

function settleContinued(board: Board, db: Database, baseline: Baseline, plan: PublicationPlan, receipt: WorkspaceReceipt,
  target: Tree, payload: PublicationPayload) {
  const { tx, point } = sourceState(board, db, plan);
  const files = plan.recovery!.files;
  const paths = files.map(file => file.path);
  const publication: Publication = { batchId: plan.id, publishedRev: plan.treeRef, previousRev: plan.expectedMain,
    sourceGroup: plan.sourceGroup, paths, attemptIds: plan.attemptIds, treeRef: plan.treeRef, files,
    fragments: plan.selected, diskReceipts: plan.receipts };
  saveRevision(db, baseline, plan.treeRef, target);
  board.workspace!.head = plan.treeRef;
  advanceBranch(tx, plan.treeRef, point, plan.remaining, []);
  delete tx.state.fence;
  writeState(tx);
  (board.publications ??= []).push(publication);
  reconcileGroupPublications(board, db);
  const notices = recordPublication(board, db, publication);
  let attempt: SharedAssignment | undefined;
  try {
    const active = board.tickets.find(ticket => ticket.active?.attemptId === plan.intent.attemptId)?.active;
    if (active && active.sid === plan.intent.actorSid && active.authRev === plan.intent.authRev) {
      assertPublicationAllowed(board, active.id);
      attempt = requireActiveAttempt(board, active, plan.intent.actorSid, true);
    }
  } catch { /* A stopped or revoked producer cannot make a new business claim from a physical receipt. */ }
  const repairsPending = recordRecoveryRepairEvidence(board, db, publication, attempt?.id ?? '', plan.intent.attemptId,
    payload.outcome === 'submit', !!attempt);
  const sealed = !!attempt && payload.outcome === 'submit' && !repairsPending;
  if (attempt && !repairsPending) {
    recordOutputs(board, attempt, payload.outputs ?? [], paths, payload.evidence,
      { db, batchId: plan.id, tree: treeHash(target), candidate: target, checks: plan.checks });
    if (sealed) acceptSettledProduction(board, settlePublishedAttempt(board, attempt, payload.summary, payload.evidence));
  }
  plan.state = 'published';
  plan.verified = true;
  delete plan.failure;
  writeReceipt(board, db, receipt, 'succeeded', { ...notices, disposition: 'published', outcome: payload.outcome,
    batchId: plan.id, mainRev: plan.treeRef, publishedRev: plan.treeRef, treeRef: plan.treeRef, previousRev: plan.expectedMain,
    paths, attemptIds: plan.attemptIds, selectedIds: plan.selected.map(fragment => fragment.id), sealed, checks: plan.checks });
}

function sealPartial(board: Board, db: Database, baseline: Baseline, plan: PublicationPlan, receipt: WorkspaceReceipt,
  main: Tree, observed: PublicationGitInput, approval: string, rows: PublicationObservation[], result: ReturnType<typeof partition>) {
  const { tx, point, fragments } = sourceState(board, db, plan);
  const { target, team, external, landed, pending, work, disputes } = result;
  const revision = treeDeltas(main, target).length ? crypto.randomUUID() : plan.expectedMain;
  const files = [...team, ...external];
  const remaining = pending.map(draft => draft.id);
  const diskReceipts = rows.flatMap(row => row.receipt ?? []);
  if (revision !== plan.expectedMain) {
    saveRevision(db, baseline, revision, target);
    board.workspace!.head = revision;
    const input: ExternalInput = { previousRev: plan.expectedMain, revision, files, observed, observedByGroup: plan.sourceGroup,
      identities: Object.fromEntries(rows.filter(row => row.state === 'external').map(row => [row.path, row.disk.live!.identity])),
      recovery: { batchId: plan.id, files: team, fragments: landed, diskReceipts,
        attemptIds: [...new Set(landed.flatMap(fragment => fragment.attemptId ?? []))] } };
    (board.externalInputs ??= []).push(input);
    reconcileExternalInputs(board, db, input);
  }
  if (board.freeze) delete board.freeze;
  replaceDrafts(tx, fragments, pending, [], revision);
  tx.group.head = tx.group.syncedRev = revision;
  tx.group.workRev++;
  tx.state.restoreCheckpointId = point.id;
  delete tx.state.checkpoint;
  delete tx.state.checkpointRef;
  delete tx.state.fence;
  delete tx.group.checkpointId;
  writeState(tx);
  saveRecoveredSource(board, db, plan.sourceGroup, { head: revision, workRev: tx.group.workRev,
    changes: portableDelta(overlayTree(baseline.entries, []), work), operationRefs: point.operationRefs });
  retireCollaborationDrafts(board, db, { groupId: plan.sourceGroup, changeIds: [...landed.map(fragment => fragment.id), ...disputes.map(row => row.fragment.id)],
    key: plan.id, targetRev: revision, summary: 'The original publication was terminated; these drafts are retained as recovery evidence.' });
  const conflictEvidence: MergeConflict[] = disputes.flatMap(({ fragment }) => fragment.files.map(file => ({ kind: 'overlap',
    reason: 'A preserved recovery draft requires an authorized repair against the verified original worktree.',
    path: file.path, paths: fragment.files.map(delta => delta.path), fileId: file.before?.fileId ?? file.after?.fileId,
    base: file.before, ours: file.after, theirs: target.get(file.path) ?? null,
    contributors: [{ ...fragment, side: 'ours', changeId: fragment.id, paths: [file.path], spans: file.spans }] })));
  const collaboration = recordDisputes(board, db, { operation: 'publication', groupId: plan.sourceGroup, key: plan.id,
    baseRev: plan.expectedMain, targetRev: revision, workRev: tx.group.workRev, conflicts: conflictEvidence, external: true });
  addRepairs(board, plan, revision, result, collaboration.conflicts);
  for (const group of board.groups ?? []) if (group.state !== 'discarded') recordCollaborationInput(board, db, {
    kind: 'outdated', groupId: group.groupId, sourceGroup: plan.sourceGroup, key: `publication-recovery:${plan.id}`, targetRev: revision,
    summary: 'A partial publication was terminated. A verified recovery baseline is available; the original batch did not succeed.',
    paths: group.groupId === plan.sourceGroup ? files.map(file => file.path) : [],
  });
  plan.state = 'aborted_partial';
  plan.verified = false;
  plan.recovery!.seal = { approval, revision, git: observed, files, fragments: landed, remaining, disputes };
  delete plan.failure;
  writeReceipt(board, db, receipt, 'aborted', { disposition: 'aborted_partial', batchId: plan.id, mainRev: revision,
    previousRev: plan.expectedMain, selectedIds: plan.selected.map(fragment => fragment.id), remaining,
    conflicts: collaboration.conflicts, warnings: [], nextActions: ['Repair or verify the affected draft and landed scopes using a new publication key.'] });
}
