import guidance from '../../prompts/guidance.json';
import actions from '../../prompts/actions.json';
import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Baseline } from '../baseline/baseline.ts';
import { checkPath, digest, isControl } from '../baseline/baseline-git.ts';
import { confirmStagedRevision, discardStagedRevision, revisionTree, type RevisionReference } from '../workspace/branch-state.ts';
import { ContributionError, fragmentHistory, ledgerTransaction, replaceDrafts, unfinished, writeState,
  type DurableCheckpoint, type LedgerTransaction } from '../workspace/checkpoints.ts';
import { contributionObjects, describeDelta, overlayTree, portableDelta, proveReplay, relatedPaths, treeDeltas, treeHash,
  type FileDelta, type Fragment, type Tree, type TreeEntry } from '../collaboration/contribution-replay.ts';
import { advanceReal, assertRealPreimages, publicationIdentities, recordRealPublication, recordRecoveredExternalInput, withPublicationRealIndex,
  type ExternalInput, type PreparedPublicationIndex } from './external-input.ts';
import { realScanAuthority } from './real-scan-request.ts';
import { mergeTrees, rebaseDrafts, type DraftRebase, type MergeResult } from '../collaboration/merge.ts';
import type { Board } from '../planning/model.ts';
import { assertWorkNotCancelled, executions, PlanError, requireActiveAttempt, type SharedAssignment } from '../planning/plan.ts';
import { controlGoal, currentGoalFormat } from '../storage/control-db.ts';
import { appendExternalInput, externalInputForRecovery } from '../storage/input-history.ts';
import { processStopped } from '../storage/process-identity.ts';
import { confirmRealIndex } from '../storage/real-index.ts';
import { advanceVersionRefs, assertVersionRefs, readVersionRefs, realVersionId, sameVersionRefs, type VersionRefs } from '../storage/version-refs.ts';
import { prepareRevisionDelta } from '../storage/version-store.ts';
import { diskFingerprint, inspectPublicationDisk, protectDisk, type DiskReceipt, type PublicationDiskObservation } from './protected-disk.ts';
import { existingWorktreePublication, guardWorktreePublication } from './publication-input.ts';
import { publicationPlan, publicationProgress, publicationVersionRefs, readPublicationPlan, savePublicationPlan, saveRecoveredSource,
  type PublicationObservation, type PublicationPlan } from './publication-state.ts';
import { confirmLandedHandoff, handoffIssuer, handoffLineage, proveDisjointPublication, settleLandedHandoff,
  type PublicationPayload } from './publication.ts';
import { prepareMergedRevision, publicationDeltas, withPublicationVersions, withStagedPublication } from './publication-versions.ts';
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

function journalTrees(db: Database, baseline: Baseline, plan: PublicationPlan) {
  if (!plan.recovery) unresolved('The original handoff is missing its durable write set.');
  const { goalId } = plan.intent;
  const main = revisionTree(db, baseline, plan.expectedMain, goalId);
  const target = plan.items.length ? revisionTree(db, baseline, plan.treeRef, goalId) : main;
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
  const issuer = requireActiveAttempt(board, attempt, plan.intent.actorSid, true);
  assertWorkNotCancelled(board, issuer);
  const authors = new Map<string, SharedAssignment>();
  for (const { attemptId, authRev } of plan.recovery!.authorities) {
    if (authors.has(attemptId)) unresolved('The original publication repeats a selected author.');
    const author = executions(board).find(execution => execution.active?.attemptId === attemptId)?.active;
    if (!author?.sid || author.authRev !== authRev || author.group !== plan.sourceGroup) {
      throw new PlanError(`Publication authority drifted for ${attemptId}.`);
    }
    const active = requireActiveAttempt(board, author, author.sid, true);
    assertWorkNotCancelled(board, active);
    authors.set(attemptId, active);
  }
  const selected = new Set<string>();
  for (const fragment of plan.selected) {
    const author = fragment.attemptId ? authors.get(fragment.attemptId) : undefined;
    if (selected.has(fragment.id) || !author || fragment.ticketId !== author.id ||
      fragment.member !== author.member || fragment.specRev !== author.version) {
      unresolved('A selected fragment does not bind to its original author.');
    }
    selected.add(fragment.id);
  }
  for (const row of provenance) for (const contributor of row.contributors) {
    if (contributor.side === 'ours' && !selected.has(contributor.id)) {
      unresolved('A recovered write does not bind to a selected fragment.');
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
  source: Pick<SourceState, 'point' | 'fragments'>, incoming?: readonly Fragment[]): PartialPartition {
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
  const exact = mergeTrees(sourceBase, teamTree, main, objects, { ours: landed, theirs: incoming });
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

/** Certify immutable source records without reading current worktree bytes or writing to the journal. */
export function verifyRecoveryPublication(db: Database, board: Board, step: ExternalInput, previous: Tree, next: Tree,
  { legacy }: { legacy?: true } = {}) {
  const recovery = step.recovery;
  if (!recovery) unresolved('The recovery revision lacks its physical publication partition.');
  const goalId = board.workspace!.goalId;
  const plan = readPublicationPlan(db, goalId, recovery.batchId);
  const journal = plan?.recovery;
  const seal = journal?.seal;
  const observed = journal?.observed;
  // Pre-handoff publication sealed against an explicit Git observation, not a new real revision.
  const expectedKind = legacy ? undefined : 'handoff';
  if (!plan || !journal || plan.id !== recovery.batchId || plan.intent.goalId !== goalId || plan.intent.kind !== 'contribution' ||
    plan.kind !== expectedKind || plan.state !== 'aborted_partial' || !seal || !observed || !seal.approval ||
    legacy && (!seal.git || !step.observed || seal.previousRev !== undefined || step.realRevision !== undefined) ||
    seal.revision !== step.revision || (seal.previousRev ?? plan.expectedMain) !== step.previousRev ||
    plan.sourceGroup !== step.observedByGroup || !isDeepStrictEqual(seal.git, step.observed) ||
    !isDeepStrictEqual(seal.files, step.files) || !isDeepStrictEqual(seal.fragments, recovery.fragments)) {
    unresolved('The recovery revision does not match its terminal source journal.');
  }
  const receipt = originalReceipt(db, plan);
  const result = receipt.result as { disposition?: string; batchId?: string; mainRev?: string; previousRev?: string;
    selectedIds?: string[]; remaining?: string[]; paths?: string[]; worktreeApplied?: boolean } | undefined;
  if (receipt.state !== 'aborted' || result?.disposition !== 'aborted_partial' || result.batchId !== plan.id ||
    result.mainRev !== step.revision || result.previousRev !== plan.expectedMain ||
    !isDeepStrictEqual(result.selectedIds, plan.selected.map(fragment => fragment.id)) ||
    !isDeepStrictEqual(result.remaining, seal.remaining) ||
    (legacy ? result.worktreeApplied !== undefined || result.paths !== undefined :
      result.worktreeApplied !== true || !isDeepStrictEqual(result.paths, recovery.files.map(file => file.path)))) {
    unresolved('The recovery revision does not match its terminal receipt.');
  }

  const net = treeDeltas(previous, next);
  const files = new Map(step.files.map(file => [file.path, file]));
  const team = new Map(recovery.files.map(file => [file.path, file]));
  const planned = new Map(journal.files.map(file => [file.path, file]));
  if (files.size !== step.files.length || files.size !== net.length || team.size !== recovery.files.length ||
    planned.size !== journal.files.length || planned.size !== plan.items.length || observed.length !== plan.items.length ||
    net.some(file => !files.has(file.path) || !sameDelta(files.get(file.path)!, file))) {
    unresolved('The recovery revision does not account for its exact changed paths.');
  }
  if (plan.receipts.length > plan.items.length || plan.receipts.some((receipt, index) => receipt?.index !== index) ||
    plan.inFlight !== undefined && (plan.inFlight !== plan.receipts.length || plan.inFlight >= plan.items.length) ||
    journal.witness && journal.witness.index !== plan.inFlight) {
    unresolved('The original recovery journal has an invalid issued prefix.');
  }
  const applied: DiskReceipt[] = [];
  const items = new Map(plan.items.map(item => [item.path, item]));
  let externalCount = 0;
  const seen = new Set<string>();
  for (const [index, row] of observed.entries()) {
    const item = plan.items[index]!;
    const delta = planned.get(row.path);
    const changed = files.get(row.path);
    const effect = team.get(row.path);
    if (row.index !== index || item.index !== index || item.path !== row.path || seen.has(row.path) || !delta ||
        item.beforeFingerprint !== diskFingerprint(delta.before) || item.afterFingerprint !== diskFingerprint(delta.after) ||
        row.disk.issue || row.state === 'unknown') {
      unresolved(`The original recovery observation does not match its planned item at ${row.path}.`);
    }
    seen.add(row.path);
    const recorded = plan.receipts[index];
    const issuedWitness = journal.witness?.index === index ? journal.witness : undefined;
    if ((recorded || issuedWitness) &&
      (row.state !== 'applied' || recorded && !isDeepStrictEqual(recorded, row.receipt) ||
        issuedWitness && !isDeepStrictEqual(issuedWitness, row.receipt))) {
      unresolved(`The recovery observation disagrees with the original issuance receipt or witness at ${row.path}.`);
    }
    if (row.state === 'applied') {
      const witness = row.receipt;
      if (!recorded && !issuedWitness) {
        // Only an issued retirement or the matching pair of a move can supply a missing witness.
        const candidate = item.movePeer ? items.get(item.movePeer) : undefined;
        const peer = candidate?.movePeer === row.path && item.temporary !== null && item.temporary === candidate.temporary
          ? candidate : undefined;
        const peerLive = peer && observed[peer.index]?.disk.live;
        const { live, temporary } = row.disk;
        const inferred = item.operation === 'delete' && !live
          ? temporary?.identity === item.beforeIdentity && temporary?.fingerprint === item.beforeFingerprint ||
            peer?.operation === 'create' && !temporary && !!plan.receipts[peer.index] &&
              peerLive?.identity === item.beforeIdentity && peerLive?.fingerprint === peer.afterFingerprint
          : item.operation === 'create' && peer?.operation === 'delete' && !temporary && !peerLive &&
            live?.identity === peer.beforeIdentity && live?.fingerprint === item.afterFingerprint &&
            peer.beforeFingerprint === item.afterFingerprint;
        if (plan.inFlight !== index || !inferred) {
          unresolved(`The recovery observation is missing a trustworthy issued witness at ${row.path}.`);
        }
      }
      if (!effect || !changed || !isDeepStrictEqual(effect, delta) || !sameDelta(effect, changed) || !witness ||
        !isDeepStrictEqual(witness, { ...item, parentIdentity: row.disk.parentIdentity, afterIdentity: row.disk.live?.identity ?? null }) ||
        !witness.parentIdentity || (item.parentIdentity !== null && witness.parentIdentity !== item.parentIdentity) ||
        (row.disk.live?.fingerprint ?? null) !== item.afterFingerprint ||
        item.movePeer && !team.has(item.movePeer)) {
        unresolved(`The recovery revision does not match the verified team effect at ${row.path}.`);
      }
      applied.push(witness);
    } else if (row.state === 'external') {
      if (effect || !changed || row.receipt || diskFingerprint(changed.before) !== item.beforeFingerprint ||
        !row.disk.external || !row.disk.live || row.disk.live.identity !== item.beforeIdentity ||
        row.disk.live.fingerprint !== diskFingerprint(changed.after) || diskFingerprint(row.disk.external) !== diskFingerprint(changed.after) ||
        !Object.hasOwn(step.identities, row.path) || row.disk.live.identity !== step.identities[row.path]) {
        unresolved(`The recovery revision does not match the verified external input at ${row.path}.`);
      }
      externalCount++;
    } else if (row.state !== 'not_started' || changed || effect || row.receipt) {
      unresolved(`The recovery revision claims an unissued effect at ${row.path}.`);
    }
  }
  if (!applied.length || applied.length !== team.size || applied.length + externalCount !== files.size ||
    externalCount !== Object.keys(step.identities).length || !isDeepStrictEqual(recovery.diskReceipts, applied)) {
    unresolved('The recovery revision does not account for its exact physical receipt set.');
  }

  const original = new Map(plan.selected.map(fragment => [fragment.id, fragment]));
  const authorities = new Map(journal.authorities.map(author => [author.attemptId, author]));
  const landed = new Set<string>();
  for (const { files: _rebased, ...fragment } of recovery.fragments) {
    const source = original.get(fragment.id);
    const author = fragment.attemptId && authorities.get(fragment.attemptId);
    if (!source || !author || !Number.isSafeInteger(author.authRev) || !plan.attemptIds.includes(author.attemptId) ||
      author.attemptId === plan.intent.attemptId && author.authRev !== plan.intent.authRev ||
      landed.has(fragment.id) || !source.files.length || source.files.some(file => !team.has(file.path))) {
      unresolved(`The recovery revision lacks the original author binding for fragment ${fragment.id}.`);
    }
    const { files: _planned, ...binding } = source;
    if (!isDeepStrictEqual(fragment, binding)) unresolved(`The recovery revision changed the attribution of fragment ${fragment.id}.`);
    landed.add(fragment.id);
  }
  if (authorities.size !== journal.authorities.length || original.size !== plan.selected.length ||
    plan.selected.some(fragment => fragment.files.some(file => team.has(file.path)) !== landed.has(fragment.id)) ||
    !isDeepStrictEqual(recovery.attemptIds, [...new Set(recovery.fragments.flatMap(fragment => fragment.attemptId ?? []))])) {
    unresolved('The recovery revision does not preserve its exact selected authors.');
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
      format: controlGoal(db, lease.goalId)?.format };
  });
  if (!plan) return pending ? { state: 'recovery_required', batchId: pending, reason: 'The pending journal is missing.' } : { state: 'clear' };
  if (plan.intent.goalId !== lease.goalId || plan.id !== (pending ?? board.lastPublicationSettlement)) {
    return { state: 'recovery_required', batchId: pending, reason: 'The publication journal does not belong to this goal.' };
  }
  if (plan.kind !== 'handoff' || format !== currentGoalFormat) return pending ?
    { state: 'recovery_required', batchId: pending, sourceGroup: plan.sourceGroup,
      reason: `Format ${format ?? 'unknown'} publication requires the original Conductor version. Run /reconcile there before upgrading.` } :
    { state: 'clear' };
  const baseline = store.baseline();
  const marker = markerFor(baseline, plan);
  if (!pending) {
    if (plan.intent.runEpoch !== lease.runEpoch) return { state: 'clear' };
    try {
      if (plan.state === 'aborted_partial') {
        const step = store.read((current, db) => externalInputForRecovery(db, current, plan.id));
        if (!step) unresolved('The terminal handoff lost its verified partial revision.');
        await withPublicationVersions(baseline, lease.goalId, [step.previousRev, step.revision], 'verify recovery receipt', db => {
          verifyRecoveryPublication(db, board, step, revisionTree(db, baseline, step.previousRev, lease.goalId),
            revisionTree(db, baseline, step.revision, lease.goalId));
        });
      }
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
    const original = publicationVersionRefs(board, plan);
    const pins = [plan.expectedMain, plan.treeRef, plan.sourceHead ?? plan.expectedMain, plan.sourceTreeRef ?? plan.treeRef];
    return await withPublicationVersions(baseline, lease.goalId, pins, 'recover handoff', db => recover(db, plan));
    async function recover(versionDb: Database, plan: PublicationPlan): Promise<PublicationRecoveryResult> {
      const { main, target, files } = journalTrees(versionDb, baseline, plan);
      const source = plan.sourceHead && plan.sourceHead !== plan.expectedMain
        ? revisionTree(versionDb, baseline, plan.sourceHead, lease.goalId) : main;
      const sourceTarget = plan.sourceTreeRef ? revisionTree(versionDb, baseline, plan.sourceTreeRef, lease.goalId) : target;
      const { payload, identities, incoming } = store.read((current, db) => {
        handoffIssuer(current, plan);
        return { identities: publicationIdentities(db, current, files), payload: originalReceipt(db, plan).payload as PublicationPayload,
          incoming: source === main ? undefined :
            handoffLineage(db, current, sourceState(current, db, plan).tx.group.syncedRev, plan.expectedMain) };
      });
      // Only this stopped journal owns any abandoned preparation for these revisions.
      for (const revision of [realVersionId(baseline.tree, plan.id), realVersionId(baseline.tree, `${plan.id}:partial`),
        `${plan.id}:landed`, `${plan.id}:partial`, `${plan.id}:recovery-source`]) {
        discardStagedRevision(versionDb, revision, lease.goalId);
      }
      const objects = contributionObjects(baseline.root);
      const replay = mergeTrees(source, sourceTarget, main, objects, { ours: plan.selected, theirs: incoming });
      const itemsByPath = new Map(replay.files.map(file => [file.path, file]));
      if (replay.conflicts.length || treeDeltas(target, replay.tree).length || itemsByPath.size !== files.length ||
        files.some(file => !itemsByPath.has(file.path) || !sameDelta(file, itemsByPath.get(file.path)!))) {
        return unsettled('The original selected authors do not reconstruct the durable write plan.');
      }
      const candidateTree = plan.checks.length && treeHash(target);
      if (plan.checks.some(check => check.candidateTree !== candidateTree)) {
        // When source and main were the same, selection checks covered the
        // V0-relative view, not the installed provider identities.
        if (source !== main) return unsettled('A journaled check differs from the planned candidate.');
        const v0 = overlayTree(baseline.entries, []);
        const checkedView = treeHash(overlayTree(baseline.entries, portableDelta(v0, target)));
        if (plan.checks.some(check => check.candidateTree !== checkedView)) {
          return unsettled('A journaled check differs from the planned candidate.');
        }
      }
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
        const currentRefs = store.read((current, db) => readVersionRefs(db, current));
        const moved = !sameVersionRefs(original, currentRefs);
        const drift = moved && (plan.checks.length > 0 || verified.length < plan.items.length);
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
          const snapshot = store.read((current, db) => {
            const { point, fragments } = sourceState(current, db, plan);
            assertVersionRefs(db, current, currentRefs, 'RECOVERY_REQUIRED');
            return { refs: currentRefs, point, fragments, indexAuthority: realScanAuthority(current, db) };
          });
          if (moved) proveDisjointPublication(versionDb, original, snapshot.refs, files);
          const rebuild = partition(baseline, plan, main, source, rows, snapshot, incoming);
          const scope = digest(JSON.stringify([lease.goalId, baseline.rootIdentity, plan.intent.runEpoch, plan.id, snapshot.refs,
            plan.checkpointId, plan.workRev, rows, authority, rebuild.pending.map(draft => draft.id), rebuild.disputes]));
          const conflicts = rebuild.disputes.map(({ fragment, paths }) => ({ changeId: fragment.id, ticketId: fragment.ticketId, paths }));
          const remaining = rebuild.pending.map(draft => draft.id);
          const partialFiles = [...rebuild.team, ...rebuild.external];
          store.read((current, db) => {
            assertVersionRefs(db, current, snapshot.refs, 'RECOVERY_REQUIRED');
            assertRealPreimages(db, current, baseline, partialFiles);
          });
          if (approval !== scope) return { state: 'approval_required', batchId: plan.id, approval: scope, mainRev: plan.expectedMain,
            items: publicationProgress(plan).items, remaining, conflicts, sourceGroup: plan.sourceGroup, attemptIds: plan.attemptIds,
            affectedGroups: board.groups?.filter(group => group.state !== 'discarded').map(group => group.groupId),
            reason: approval ? guidance.confirmDrift : authority ? authority.reason : guidance.abortBatch };
          const realParent = realVersionId(baseline.tree, snapshot.refs.real.revision);
          await withPublicationVersions(baseline, lease.goalId, [snapshot.refs.shared.revision, realParent], 'prepare partial recovery',
            db => {
              const prepared = preparePartial(db, baseline, plan, snapshot.refs, main, source, partialFiles, rebuild);
              const versions = prepared.source ? [prepared.next, prepared.team, prepared.source] : [prepared.next, prepared.team];
              return withStagedPublication(db, versions, ([next, team, source]) => {
                const seal = (external?: RevisionReference) =>
                  withPublicationRealIndex(baseline, plan.intent.goalId, plan.id, snapshot.indexAuthority, true, index => {
                    disk.verify(true);
                    markerGuard?.assertHeld();
                    update((current, db, latest, receipt) => {
                      if (authority && (current.control?.revision ?? 0) !== authority.controlRev) {
                        unresolved('The original write authority changed after termination was confirmed.');
                      }
                      sealPartial(current, db, baseline, latest, receipt, scope, rows, rebuild, prepared,
                        { next: next!, team: team!, source, external }, index);
                    });
                  });
                if (!rebuild.external.length) return seal();
                const parentReceipt = team!;
                const files = publicationDeltas(db, baseline, lease.goalId, parentReceipt, rebuild.external);
                const external = prepareRevisionDelta(db, baseline, realVersionId(baseline.tree, next!.revision), files,
                  { goalId: lease.goalId, parent: parentReceipt.revision, parentReceipt, source: parentReceipt.source });
                return withStagedPublication(db, [external], ([staged]) => seal(staged!));
              });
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
          if (verified.length < latest.items.length) {
            assertVersionRefs(db, current, publicationVersionRefs(current, latest), 'RECOVERY_REQUIRED');
            assertOriginalAuthority(current, db, latest, replay.provenance);
          } else sourceState(current, db, latest);
          assertRealPreimages(db, current, baseline, files);
          latest.receipts = verified;
          delete latest.inFlight;
          delete latest.recovery!.witness;
          delete latest.recovery!.precondition;
          latest.state = 'applying';
        });
        for (let index = verified.length; index < plan.items.length; ++index) {
          markerGuard.assertHeld();
          const item = await continuation.apply(index, witness => update((_current, _db, latest) => {
            if (latest.inFlight !== witness.index) unresolved('The witness is not for the current recovered write.');
            latest.recovery!.witness = witness;
          }), precondition => {
            markerGuard.assertHeld();
            update((current, db, latest) => {
              assertVersionRefs(db, current, publicationVersionRefs(current, latest), 'RECOVERY_REQUIRED');
              assertOriginalAuthority(current, db, latest, replay.provenance);
              if (latest.inFlight !== undefined || index !== latest.receipts.length) {
                unresolved('The preceding recovered writes are not confirmed.');
              }
              latest.inFlight = index;
              latest.recovery!.precondition = precondition;
            });
          });
          update((_current, _db, latest) => {
            if (latest.inFlight !== item.index || item.path !== latest.items[index]?.path) {
              unresolved('The receipt is not for the current recovered write.');
            }
            latest.receipts.push(item);
            delete latest.inFlight;
            delete latest.recovery!.witness;
            delete latest.recovery!.precondition;
          });
        }
        await confirmLandedHandoff(store, baseline, plan, () => {
          continuation.verify();
          markerGuard.assertHeld();
        }, landed => update((current, db, latest, receipt) => {
          sourceState(current, db, latest);
          const result = settleLandedHandoff(current, db, baseline, latest, payload, landed);
          const tx = ledgerTransaction(current, db, latest.sourceGroup);
          delete tx.state.fence;
          writeState(tx);
          writeReceipt(current, db, receipt, 'succeeded', result);
        }));
        markerGuard.release();
        return { state: 'published', batchId: plan.id, mainRev: plan.settlementRev ?? plan.treeRef,
          receipt: store.read((_board, db) => originalReceipt(db, plan)) };
      } finally { await continuation.close(); }
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (plan.state === 'published' || plan.state === 'aborted_partial' || plan.state === 'aborted') {
      return { state: 'recovery_required', batchId: plan.id, receipt: store.read((_board, db) => originalReceipt(db, plan)), reason };
    }
    return unsettled(reason);
  }
}

type PartialProjection = { refs: VersionRefs; files: FileDelta[]; target: Tree; changes: TreeEntry[] };
type PartialVersions = { next: RevisionReference; team: RevisionReference; external?: RevisionReference; source?: RevisionReference };

function preparePartial(db: Database, baseline: Baseline, plan: PublicationPlan, refs: VersionRefs, originalMain: Tree, sourceBase: Tree,
  files: FileDelta[], result: PartialPartition) {
  const { goalId } = refs;
  const previousRev = refs.shared.revision;
  const realParent = realVersionId(baseline.tree, refs.real.revision);
  const sourceParent = plan.sourceHead ?? plan.expectedMain;
  const origin = { kind: 'partial-recovery', id: plan.id };
  const main = previousRev === plan.expectedMain ? originalMain : revisionTree(db, baseline, previousRev, goalId);
  const target = new Map(main);
  advanceReal(target, files);
  const next = prepareRevisionDelta(db, baseline, `${plan.id}:partial`,
    files.map(({ path, after }) => ({ path, before: main.get(path) ?? null, after })),
    { goalId, parent: previousRev, source: origin });
  const team = prepareRevisionDelta(db, baseline, realVersionId(baseline.tree, plan.id),
    publicationDeltas(db, baseline, goalId, realParent, result.team), { goalId, parent: realParent, source: origin });
  const source = treeDeltas(target, result.sourceTarget).length
    ? prepareMergedRevision(db, baseline, `${plan.id}:recovery-source`, sourceBase, result.sourceTarget,
      { goalId, parent: sourceParent, source: origin }) : undefined;
  return { refs, files, target, source, next, team, changes: portableDelta(overlayTree(baseline.entries, []), result.work) };
}

function sealPartial(board: Board, db: Database, baseline: Baseline, plan: PublicationPlan, receipt: WorkspaceReceipt,
  approval: string, rows: PublicationObservation[], result: PartialPartition, prepared: PartialProjection,
  staged: PartialVersions, index: PreparedPublicationIndex) {
  const { tx, point, fragments } = sourceState(board, db, plan);
  const { team, external, landed, pending, disputes } = result;
  const { refs, files, target, changes } = prepared;
  const { source, next } = staged;
  assertVersionRefs(db, board, refs, 'RECOVERY_REQUIRED');
  const previousRev = refs.shared.revision;
  const revision = next.revision;
  if (realScanAuthority(board, db) !== index.authority) {
    unresolved('The real index changed before the partial handoff could be confirmed.');
  }
  const remaining = pending.map(draft => draft.id);
  const diskReceipts = rows.flatMap(row => row.receipt ?? []);
  confirmStagedRevision(db, next);
  confirmStagedRevision(db, staged.team);
  const input: ExternalInput = { previousRev, revision, files, observedByGroup: plan.sourceGroup,
    ...(external.length && { realRevision: revision }),
    identities: Object.fromEntries(rows.filter(row => row.state === 'external').map(row => [row.path, row.disk.live!.identity])),
    recovery: { batchId: plan.id, files: team, fragments: landed, diskReceipts,
      attemptIds: [...new Set(landed.flatMap(fragment => fragment.attemptId ?? []))] } };
  appendExternalInput(db, board, input);
  recordRealPublication(db, board, baseline, input.recovery!, refs.real.revision);
  advanceVersionRefs(db, board, refs, { real: plan.id, shared: revision });
  if (staged.external) {
    confirmStagedRevision(db, staged.external);
    recordRecoveredExternalInput(db, board, baseline, input, plan.id);
    advanceVersionRefs(db, board, { ...refs, real: { revision: plan.id, seq: refs.real.seq + 1 },
      shared: { revision, seq: refs.shared.seq + 1 } }, { real: revision });
  }
  confirmRealIndex(db, board, index.batch, index.digest);
  const sourceRevision = source?.revision ?? revision;
  if (source) confirmStagedRevision(db, source);
  replaceDrafts(tx, fragments, pending, [], sourceRevision);
  tx.group.head = sourceRevision;
  if (!source) {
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
  saveRecoveredSource(board, db, plan.sourceGroup, { head: sourceRevision, workRev: tx.group.workRev, changes,
    operationRefs: point.operationRefs });
  // Preserve the original receipt's comparison shape without publishing a
  // new collaboration event or rebuilding the old live attribution index.
  const binding = { operation: 'publication', kind: 'overlap', groupId: plan.sourceGroup, baseRev: plan.expectedMain,
    targetRev: revision, workRev: tx.group.workRev };
  const conflicts = disputes.flatMap(({ fragment }) => fragment.files.map(file => {
    const theirs = target.get(file.path) ?? null;
    const names = new Set(fragment.files.map(delta => delta.path));
    for (const entry of [file.before, file.after, theirs]) if (entry) names.add(entry.path);
    const paths = [...names].filter(path => {
      if (isControl(path)) return false;
      try { checkPath(path); return true; } catch { return false; }
    }).sort();
    if (paths.length !== names.size) return { ...binding, paths, contributors: [], reason: 'A change affecting a restricted path could not be merged.' };
    const { ticketId, attemptId, member } = fragment;
    const contributors = ticketId && attemptId && member ? [{ groupId: plan.sourceGroup, executionId: ticketId, attemptId,
      member, revision: String(tx.group.workRev), origin: 'draft', changeId: fragment.id, fragmentRevision: fragment.revision,
      seq: fragment.seq, side: 'ours', paths: [file.path] }] : [];
    return { ...binding, paths, fileId: file.before?.fileId ?? file.after?.fileId, baseRef: file.before, oursRef: file.after,
      theirsRef: theirs, contributors, external: true,
      reason: 'A preserved recovery draft requires an authorized repair against the verified original worktree.' };
  }));
  plan.state = 'aborted_partial';
  plan.verified = false;
  plan.recovery!.seal = { approval, revision, previousRev, files, fragments: landed, remaining, disputes };
  delete plan.failure;
  writeReceipt(board, db, receipt, 'aborted', { disposition: 'aborted_partial', batchId: plan.id, mainRev: revision,
    previousRev: plan.expectedMain, selectedIds: plan.selected.map(fragment => fragment.id), remaining,
    paths: team.map(file => file.path), worktreeApplied: true, conflicts, warnings: [], nextActions: [actions.verifyRecovery] });
}
