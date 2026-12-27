import actions from '../../prompts/actions.json';
import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Baseline } from '../baseline/baseline.ts';
import { recordConflicts, recordPublication } from '../collaboration/collaboration.ts';
import { acquireBranchFence, assertSelectionTransaction, branchBusy, isNonTeamViewFragment, refreshSelection, selectContribution,
  SelectionCheckCache, SelectionRetryBudget, type BranchFence, type ContributionSelection } from '../collaboration/contributions.ts';
import { contributionObjects, overlayTree, portableDelta, relatedPaths, treeDeltas, treeHash, type Fragment } from '../collaboration/contribution-replay.ts';
import { keepsParentIdentity, mergeTrees, type MergeConflict } from '../collaboration/merge.ts';
import { SubmissionCheckError } from '../collaboration/submission-check.ts';
import { syncConsumers, syncGroup } from '../collaboration/sync.ts';
import { attemptSuperseded } from '../planning/control.ts';
import type { Assignment, Board, Execution } from '../planning/model.ts';
import { executions, logicalGroup, requireActiveAttempt, settlePublishedAttempt, type SharedAssignment } from '../planning/plan.ts';
import { processIdentity } from '../storage/process-identity.ts';
import type { WorkspaceIntent, WorkspaceReceipt, WorkspaceStore } from '../storage/workspace-store.ts';
import { advanceBranch, revisionTree, saveRevision } from '../workspace/branch-state.ts';
import { ContributionError, fragmentHistory, ledgerTransaction, verifyRoot, writeState } from '../workspace/checkpoints.ts';
import type { Workspace } from '../workspace/workspace.ts';
import { assertRealPreimages, mainlineSteps, recordRealPublication, settleRealInputs, type RealInputSettlement } from './external-input.ts';
import { guardWorktreePublication, type WorktreePublicationGuard } from './publication-input.ts';
import { assertNoPendingPublication, preparePublication, publicationIssued, publicationPlan, publicationProgress, savePublicationPlan,
  sealedSourceIds, type Publication, type PublicationPlan, type PublicationSync } from './publication-state.ts';
import { DiskProtectionError, protectDisk } from './protected-disk.ts';

export { assertNoPendingPublication, publicationRecovery, type Publication } from './publication-state.ts';
export { assertWorktreePublicationClear } from './publication-input.ts';

export type PublicationPayload = {
  outcome: 'ready' | 'submit';
  summary: string;
  evidence: string[];
  paths?: string[];
  changeIds?: string[];
  batchId?: string;
};

function failureOf(error: unknown) {
  const denied = error instanceof DiskProtectionError && error.cause instanceof ContributionError ? error.cause : error;
  if (denied instanceof ContributionError) return { code: denied.code, reason: denied.message, evidence: denied.evidence };
  if (denied instanceof Error) {
    const code = 'code' in denied && typeof denied.code === 'string' ? denied.code : /^[A-Z_]{3,}:/.exec(denied.message)?.[0]?.slice(0, -1);
    return { code: code ?? (denied.name === 'AbortError' ? 'CANCELLED' : 'PUBLICATION_FAILED'), reason: denied.message };
  }
  return { code: 'PUBLICATION_FAILED', reason: String(denied) };
}

function projectProof(rows: NonNullable<ContributionSelection['proof']['selected']>, originals: readonly Fragment[],
  accepted?: ReadonlySet<string>): Fragment[] {
  const known = new Map(originals.map(fragment => [fragment.id, fragment]));
  const fragments = rows.map(({ id, author, revision, files }) => {
    const original = known.get(id);
    if (!original || original.attemptId !== author || original.revision !== revision) {
      throw new ContributionError('AUDIT_UNKNOWN', 'The replay proof does not preserve the original author and revision.');
    }
    known.delete(id);
    return { ...original, files,
      prerequisites: accepted ? original.prerequisites.filter(prerequisite => !accepted.has(prerequisite)) : original.prerequisites };
  });
  if (known.size) throw new ContributionError('AUDIT_UNKNOWN', 'The replay proof did not account for every draft.');
  return fragments;
}

async function assertNoNewWriters(workspace: Workspace, attempt: SharedAssignment, seq: number) {
  const expected = { cwd: attempt.cwd!, rootIdentity: attempt.rootIdentity!, generation: attempt.generation!, seq, writableHandles: 0 };
  const { live, instance } = await verifyRoot(workspace, attempt.group, attempt.runEpoch, expected);
  if (live.seq !== seq || live.writableHandles) throw new ContributionError('STALE_SELECTION',
    'A new change or writable handle appeared after the source branch was fenced.');
  return instance;
}

export function handoffIssuer(board: Board, plan: PublicationPlan): { origin: Assignment; execution: Execution; active?: SharedAssignment } {
  const { intent, sourceGroup } = plan;
  for (const execution of executions(board)) {
    if (execution.groupId !== sourceGroup) continue;
    const matches = (attempt: Assignment) => attempt.id === execution.id && attempt.group === sourceGroup &&
      attempt.attemptId === intent.attemptId && attempt.sid === intent.actorSid && attempt.runEpoch === intent.runEpoch &&
      attempt.authRev === intent.authRev && attempt.generation === intent.mountGeneration && attempt.rootIdentity === intent.rootIdentity;
    if (execution.active && matches(execution.active)) return { origin: execution.active, execution, active: execution.active };
    const origin = execution.history.find(matches);
    if (origin) return { origin, execution };
  }
  throw new ContributionError('RECOVERY_REQUIRED', 'The issuing attempt does not match any retained execution identity.');
}

/** Only a verified physical window or exact stopped-epoch recovery may project a successful handoff. */
export function settleLandedHandoff(board: Board, db: Database, baseline: Baseline, plan: PublicationPlan, payload: PublicationPayload) {
  const files = plan.recovery!.files;
  if (plan.inFlight !== undefined || files.length !== plan.receipts.length || plan.items.length !== plan.receipts.length) {
    throw new ContributionError('RECOVERY_REQUIRED', 'The handoff does not have a complete verified receipt set.');
  }
  const { origin, execution, active } = handoffIssuer(board, plan);
  const superseded = attemptSuperseded(board, execution, origin);
  const sealed = Boolean(active && !superseded && payload.outcome === 'submit');
  const binding = { goalRevision: origin.goalRevision, conditionRevisions: origin.conditionRevisions,
    ...(superseded && { issuerSuperseded: true as const }),
    ...(payload.batchId !== undefined && { referencedBatchId: payload.batchId }) };
  const tx = ledgerTransaction(board, db, plan.sourceGroup);
  const point = tx.state.checkpoint!;
  const paths = files.map(file => file.path);
  const previousRev = board.workspace!.head!;
  const drifted = previousRev !== plan.expectedMain;
  let revision = paths.length ? plan.treeRef : previousRev;
  let publication: Publication | undefined;
  if (paths.length) {
    if (drifted) {
      const prior = revisionTree(db, baseline, plan.expectedMain);
      const current = revisionTree(db, baseline, previousRev);
      if (plan.checks.length || treeDeltas(prior, current).some(changed => paths.some(path => relatedPaths(path, changed.path)))) {
        throw new ContributionError('RECOVERY_REQUIRED', 'The verified write still needs to be reconciled with changed worktree inputs.');
      }
      const final = overlayTree([...current.values()], files.map(file => file.after ??
        { ...file.before!, mode: 0, size: 0, object: null }), current);
      revision = `${plan.id}:landed`;
      saveRevision(db, baseline, revision, final);
    }
    publication = { batchId: plan.id, publishedRev: revision, previousRev, sourceGroup: plan.sourceGroup, paths,
      attemptIds: plan.attemptIds, treeRef: revision, files, fragments: plan.selected, diskReceipts: plan.receipts };
    recordRealPublication(board, baseline, publication);
    (board.publications ??= []).push(publication);
    board.workspace!.head = revision;
  }
  const sourceRev = plan.sourceTreeRef ?? (drifted ? plan.treeRef : revision);
  if (plan.selected.length) advanceBranch(tx, sourceRev, point, plan.remaining, [],
    sourceRev === revision ? undefined : { realThrough: drifted ? plan.expectedMain : revision });
  if (publication) recordPublication(board, db, publication);
  (board.sealedBatches ??= []).push({ batchId: plan.id, sourceGroup: plan.sourceGroup, previousRev: plan.expectedMain,
    baseRev: plan.expectedMain, treeRef: revision, sharedRev: revision, realRev: board.workspace!.realRev,
    paths, files, fragments: plan.selected, attemptIds: plan.attemptIds, checks: plan.checks, outcome: payload.outcome, ...binding,
    producerAttemptId: plan.intent.attemptId, ticketId: origin.id, ticketVersion: origin.version, receiptKey: plan.intent.opKey });
  // Physically issued effects may be verified after revocation, but must not seal stale work.
  if (active && sealed) settlePublishedAttempt(board, active, payload.summary, payload.evidence, plan.id);
  plan.state = 'published';
  plan.settlementRev = revision;
  plan.verified = true;
  delete plan.failure;
  return { disposition: paths.length ? 'published' : 'no_change', outcome: payload.outcome, batchId: plan.id,
    mainRev: revision, publishedRev: revision, treeRef: revision, previousRev, paths, attemptIds: plan.attemptIds,
    selectedIds: plan.selected.map(fragment => fragment.id), sealed, checks: plan.checks, ...binding,
    ...(!active && { issuerRetired: true }),
    ...(paths.length && { worktreeApplied: true, synchronization: { status: 'pending' } satisfies PublicationSync }),
    ...(!paths.length && payload.outcome === 'ready' && { reason: 'No handoff file changes remain to be written.' }),
    conflicts: [], warnings: [], nextActions: [] };
}

function assertAttributedDrafts(drafts: readonly Fragment[], affected?: (path: string) => boolean) {
  let paths: Set<string> | undefined;
  for (const fragment of drafts) {
    if ((fragment.attemptId && fragment.status !== 'unknown') || isNonTeamViewFragment(fragment) ||
      (affected && fragment.files.length && !fragment.files.some(file => affected(file.path)))) continue;
    paths ??= new Set<string>();
    for (const file of fragment.files) paths.add(file.path);
  }
  if (paths) throw new ContributionError('AUDIT_UNKNOWN', 'A source draft has no verified author.', { paths: [...paths] });
}

function requireReferencedBatch(board: Board, claim: SharedAssignment, batchId: string) {
  const batch = board.sealedBatches?.find(entry => entry.batchId === batchId);
  const landed = board.publications?.find(entry => entry.batchId === batchId);
  if (!batch || batch.historical || batch.outcome !== 'ready' || batch.producerAttemptId !== claim.attemptId ||
    batch.sourceGroup !== claim.group || batch.ticketId !== claim.id || batch.ticketVersion !== claim.version ||
    !landed?.paths.length || landed.diskReceipts.length !== landed.paths.length || landed.treeRef !== batch.treeRef) {
    throw new ContributionError('INVALID_BATCH_REFERENCE', 'Reference a verified ready batch already landed by this attempt.', { batchId });
  }
  if (batch.issuerSuperseded || !isDeepStrictEqual(batch.conditionRevisions ?? {}, claim.conditionRevisions ?? {})) {
    throw new ContributionError('STALE_BATCH_REFERENCE', 'The referenced batch does not cover the current conditions for this attempt.', { batchId });
  }
}

async function applyHandoff(store: WorkspaceStore, workspace: Workspace, baseline: Baseline, attempt: SharedAssignment,
  intent: WorkspaceIntent, payload: PublicationPayload, selection: ContributionSelection, fence: BranchFence,
  observation: RealInputSettlement, signal?: AbortSignal) {
  const seq = fence.checkpoint!.seq;
  const providerInstance = await assertNoNewWriters(workspace, attempt, seq);
  signal?.throwIfAborted();
  const checks = [selection.check, ...selection.additionalChecks ?? []].filter(check => check !== undefined);
  const assertSource = (board: Board, db: Database, verifyOnly = false, allowNewMain = verifyOnly) => {
    if (attempt.sid !== intent.actorSid || intent.attemptId !== attempt.attemptId || attempt.authRev !== intent.authRev ||
      attempt.generation !== intent.mountGeneration || attempt.rootIdentity !== intent.rootIdentity) {
      throw new ContributionError('STALE_WORKSPACE', 'The handoff intent does not own this source mount or attempt.');
    }
    const binding = allowNewMain && board.workspace!.head !== selection.main ? { ...selection, main: board.workspace!.head! } : selection;
    assertSelectionTransaction(board, db, attempt, binding, fence.token, verifyOnly);
  };
  const input = store.read((board, db) => {
    assertNoPendingPublication(board);
    const claim = requireActiveAttempt(board, attempt, intent.actorSid, true);
    assertSource(board, db);
    const selected = projectProof(selection.proof.selected ?? [], selection.selected);
    const remaining = projectProof(selection.proof.remainder, selection.remaining, new Set(selected.map(fragment => fragment.id)));
    if (payload.outcome === 'submit') {
      assertAttributedDrafts(remaining);
      const historical = sealedSourceIds(board, attempt.group);
      const drafts = remaining.filter(fragment => fragment.attemptId === attempt.attemptId && !historical.has(fragment.id));
      if (drafts.length) throw new ContributionError('UNRESOLVED_DRAFTS', 'Resolve or submit the remaining drafts before final handoff.', {
        changeIds: drafts.map(fragment => fragment.id), paths: [...new Set(drafts.flatMap(fragment => fragment.files.map(file => file.path)))],
      });
      if (payload.batchId !== undefined) requireReferencedBatch(board, claim, payload.batchId);
    }
    const main = revisionTree(db, baseline, selection.main);
    const source = selection.head === selection.main ? main : revisionTree(db, baseline, selection.head);
    const candidate = overlayTree(baseline.entries, selection.changes);
    if (treeHash(candidate) !== selection.proof.candidateTree) {
      throw new ContributionError('STALE_SELECTION', 'The immutable candidate no longer matches its checked tree.');
    }
    const objects = contributionObjects(baseline.root);
    const authorizes = (fragment: Fragment) => fragment.attemptId === attempt.attemptId && fragment.ticketId === attempt.id &&
      fragment.member === attempt.member && fragment.specRev === attempt.version;
    const proved = mergeTrees(source, candidate, source, objects, { ours: selected, authorize: authorizes });
    if (proved.conflicts.length || treeDeltas(candidate, proved.tree).length) throw new ContributionError('AUDIT_UNKNOWN',
      'The selected draft authors did not reproduce the checked source result.', { conflicts: proved.conflicts });
    const merged = source === main ? proved : mergeTrees(source, candidate, main, objects, {
      ours: selected, authorize: (fragment, write) => authorizes(fragment) && keepsParentIdentity(write),
    });
    if (merged.conflicts.length) throw new ContributionError('MERGE_CONFLICT', 'The selected drafts cannot be applied without losing other work.',
      { paths: [...new Set(merged.conflicts.flatMap(conflict => conflict.paths))], conflicts: merged.conflicts });
    const affected = (path: string) => !path || merged.files.some(file => relatedPaths(file.path, path));
    if (payload.outcome === 'ready') assertAttributedDrafts(remaining, merged.files.length ? affected : undefined);
    const issues = observation.issues.filter(issue => !issue.excluded && (checks.length > 0 || affected(issue.path)));
    const deferred = observation.deferred.filter(affected);
    if (issues.length || deferred.length) {
      throw new ContributionError('UNCONFIRMED_REAL_INPUT', 'The handoff worktree input could not be verified on every affected path.',
        { issues, deferred });
    }
    const candidateTree = checks.length && (source === main ? selection.proof.candidateTree : treeHash(merged.tree));
    if (checks.some(check => check.candidateTree !== candidateTree)) {
      throw new ContributionError('STALE_SELECTION', 'The check did not cover the merged worktree result.');
    }
    assertRealPreimages(board, baseline, merged.files);
    return { files: merged.files, selected, remaining, target: merged.tree, sourceCandidate: selected.length && source !== main ? proved.tree : undefined,
      identities: board.workspace!.realIdentities, realRev: board.workspace!.realRev ?? baseline.tree };
  });
  const id = crypto.randomUUID();
  const disk = input.files.length ? await protectDisk(baseline, input.files, { identities: input.identities }) : undefined;
  let guard: WorktreePublicationGuard | undefined;
  let prepared = false;
  let issued = false;
  let settled = false;
  const validateInput = (board: Board, db: Database) => {
    if (board.workspace!.head === selection.main && (board.workspace!.realRev ?? baseline.tree) === input.realRev) return;
    if (issued && !checks.length) {
      const prior = revisionTree(db, baseline, selection.main);
      const current = revisionTree(db, baseline, board.workspace!.head!);
      if (!treeDeltas(prior, current).some(changed => input.files.some(file => relatedPaths(file.path, changed.path)))) return;
    }
    throw new ContributionError('STALE_REAL_INPUT', 'A real worktree revision changed while preparing the handoff.');
  };
  const update = (authorize: boolean, change: (board: Board, db: Database, plan: PublicationPlan) =>
    { state: 'succeeded' | 'aborted'; result: unknown } | void) => store.updateContribution(intent, payload, authorize, (board, db) => {
      const plan = publicationPlan(db, intent.goalId, id);
      const result = change(board, db, plan);
      savePublicationPlan(board, db, plan);
      return result ?? { result: publicationProgress(plan) };
    });
  try {
    signal?.throwIfAborted();
    const initial: PublicationPlan = { kind: 'handoff', id, intent, sourceGroup: attempt.group,
      executor: { pid: process.pid, providerInstance, identity: processIdentity(process.pid) }, expectedMain: selection.main,
      checkpointId: selection.checkpointId, workRev: selection.workRev, durableSeq: selection.durableSeq, fenceToken: fence.token,
      attemptIds: [...new Set([attempt.attemptId, ...selection.authors.map(author => author.attemptId)])],
      selected: input.selected, remaining: input.remaining, checks, treeRef: disk ? id : selection.main,
      nextTree: input.sourceCandidate ? portableDelta(overlayTree(baseline.entries, []), input.target) : selection.changes,
      sourceHead: selection.head, sourceTreeRef: input.sourceCandidate && `${id}:source`,
      items: disk?.items ?? [], receipts: [], state: 'prepared', realRev: input.realRev,
      recovery: { files: input.files, authorities: selection.authors } };
    const opened = store.updateContribution(intent, payload, true, (board, db) => {
      assertSource(board, db);
      validateInput(board, db);
      preparePublication(board, db, initial);
      if (input.sourceCandidate) saveRevision(db, baseline, initial.sourceTreeRef!, input.sourceCandidate);
      if (disk) {
        saveRevision(db, baseline, id, input.target);
        return { result: publicationProgress(initial) };
      }
      const result = settleLandedHandoff(board, db, baseline, initial, payload);
      savePublicationPlan(board, db, initial);
      return { state: 'succeeded', result };
    });
    if (!disk || opened.state !== 'pending') return opened;
    prepared = true;
    guard = guardWorktreePublication(baseline, { batchId: id, goalId: intent.goalId, rootIdentity: baseline.rootIdentity,
      runEpoch: intent.runEpoch, scope: baseline.repository.scope }, previous => store.read((_board, db) => {
      const state = publicationPlan(db, intent.goalId, previous).state;
      return state === 'aborted' || state === 'published' || state === 'aborted_partial';
    }));
    for (const item of disk.items) {
      signal?.throwIfAborted();
      await assertNoNewWriters(workspace, attempt, seq);
      guard.assertHeld();
      const recorded = await disk.apply(item.index, witness => update(false, (_board, _db, plan) => {
        if (plan.inFlight !== witness.index) throw new ContributionError('RECOVERY_REQUIRED', 'The disk witness is not for the issued handoff item.');
        plan.recovery!.witness = witness;
      }), precondition => {
        update(true, (board, db, plan) => {
          validateInput(board, db);
          assertSource(board, db, false, issued);
          if (plan.inFlight !== undefined || item.index !== plan.receipts.length) throw new ContributionError('RECOVERY_REQUIRED',
            'The next handoff operation is not established by the preceding receipts.');
          plan.state = 'applying';
          plan.inFlight = item.index;
          plan.recovery!.precondition = precondition;
        });
        issued = true;
      });
      update(false, (_board, _db, plan) => {
        if (plan.inFlight !== recorded.index || recorded.path !== item.path) throw new ContributionError('RECOVERY_REQUIRED',
          'The disk receipt is not for the issued handoff item.');
        plan.receipts.push(recorded);
        delete plan.inFlight;
        delete plan.recovery!.witness;
        delete plan.recovery!.precondition;
      });
    }
    await assertNoNewWriters(workspace, attempt, seq);
    guard.assertHeld();
    disk.verify();
    const receipt = store.updateContribution(intent, payload, false, (board, db) => {
      assertSource(board, db, true);
      const plan = publicationPlan(db, intent.goalId, id);
      const result = settleLandedHandoff(board, db, baseline, plan, payload);
      savePublicationPlan(board, db, plan);
      return { state: 'succeeded', result };
    });
    settled = true;
    return receipt;
  } catch (error) {
    if (!prepared) throw error;
    const failure = failureOf(error);
    const receipt = update(false, (board, db, plan) => {
      if (publicationIssued(plan)) {
        plan.state = 'recovery_required';
        plan.failure = { code: 'RECOVERY_REQUIRED', reason: failure.reason };
        return;
      }
      const tx = ledgerTransaction(board, db, plan.sourceGroup);
      if (tx.state.fence?.token === plan.fenceToken) {
        delete tx.state.fence;
        writeState(tx);
      }
      plan.state = 'aborted';
      plan.failure = { code: failure.code, reason: failure.reason };
      return { state: 'aborted', result: { ...failure, batchId: plan.id, mainRev: board.workspace!.head,
        disposition: 'blocked', nextActions: ['Review the blocker and retry the handoff with a new operation key.'] } };
    });
    settled = receipt.state === 'aborted';
    return receipt;
  } finally {
    try { if (settled) guard?.release(); }
    finally { await disk?.close(); }
  }
}

/** Retry consumer synchronization from an authenticated receipt, never from a write plan. */
export async function resumePublicationSync(store: WorkspaceStore, workspace: Workspace, receipt: WorkspaceReceipt): Promise<WorkspaceReceipt> {
  const { result } = receipt;
  if (receipt.kind !== 'contribution' || receipt.state !== 'succeeded' || !result || typeof result !== 'object' ||
    !('worktreeApplied' in result) || result.worktreeApplied !== true ||
    !('publishedRev' in result) || typeof result.publishedRev !== 'string' ||
    !('paths' in result) || !Array.isArray(result.paths) || !result.paths.length) return receipt;
  if ('synchronization' in result) {
    const sync = result.synchronization;
    if (sync && typeof sync === 'object' && 'status' in sync && sync.status === 'synchronized') return receipt;
  }
  const board = store.view();
  if (board.workspace?.goalId !== receipt.goalId || board.workspace.runEpoch !== receipt.runEpoch || board.workspace.recovery) return receipt;
  let synchronization: PublicationSync;
  try {
    if (workspace.notifyPublished) await workspace.notifyPublished();
    else await syncConsumers(store, workspace, { waitForSafePoint: false });
    const current = store.view();
    const published = result.publishedRev;
    const reached = new Set([published]);
    for (const step of mainlineSteps(current, published, current.workspace!.head!)) {
      reached.add('batchId' in step ? step.publishedRev : step.revision);
    }
    const groups = current.groups?.filter(group => group.state !== 'discarded' && !reached.has(group.syncedRev)).map(group => group.groupId);
    synchronization = groups?.length ? { status: 'pending', groups } : { status: 'synchronized' };
  } catch (error) {
    const { code, reason } = failureOf(error);
    synchronization = { status: 'failed', code: code === 'PUBLICATION_FAILED' ? 'SYNC_FAILED' : code, reason };
  }
  return store.recordPublicationSync(receipt, synchronization);
}

/** The caller authenticates and drains. Only the creator of the durable key starts a handoff. */
export async function publishContribution(store: WorkspaceStore, workspace: Workspace, attempt: SharedAssignment,
  intent: WorkspaceIntent, payload: PublicationPayload, signal?: AbortSignal): Promise<WorkspaceReceipt> {
  const { created, receipt: original } = store.beginIntent(intent, payload);
  if (!created) return resumePublicationSync(store, workspace, original);
  const baseline = store.baseline();
  const budget = new SelectionRetryBudget();
  const checkCache = new SelectionCheckCache();
  let selection: ContributionSelection | undefined;
  let pinned = payload.batchId === undefined ? payload.changeIds : [];
  let queued = false;
  for (;;) {
    let fence: BranchFence | undefined;
    let receipt: WorkspaceReceipt;
    let retainFence = false;
    try {
      signal?.throwIfAborted();
      if (!payload.summary.trim() || !payload.evidence.some(item => item.trim())) {
        throw new ContributionError('INVALID_HANDOFF', 'Handoff requires a nonempty summary and supporting evidence.');
      }
      if (payload.paths !== undefined && payload.changeIds !== undefined) {
        throw new ContributionError('INVALID_HANDOFF', 'Select paths or changeIds, not both.');
      }
      if (payload.batchId !== undefined && (payload.outcome !== 'submit' || !payload.batchId.trim() ||
        payload.paths !== undefined || payload.changeIds !== undefined)) {
        throw new ContributionError('INVALID_HANDOFF', 'Only submit without a file selection can reference a landed batch.');
      }
      assertNoPendingPublication(store.view());
      const observation = settleRealInputs(store, { expert: { attempt, intent }, signal }, baseline);
      let board = store.view();
      if (queued && !selection) {
        const safePoint = await acquireBranchFence(store, workspace, attempt.group, { wait: true, signal });
        safePoint.release();
        board = store.view();
      }
      if (logicalGroup(board, attempt.group).syncedRev !== board.workspace!.head) {
        const sync = await syncGroup(store, workspace, attempt.group, { signal, retryBudget: budget });
        if (sync.status === 'pending' && sync.reason === 'AUDIT_UNKNOWN') {
          throw new ContributionError('AUDIT_UNKNOWN', 'The source group has changes with no verified attribution.', { paths: sync.paths });
        }
        if (sync.status !== 'current' && sync.status !== 'synced' && sync.status !== 'conflict') {
          throw new ContributionError('NEEDS_SYNC', 'The source group cannot safely synchronize before handoff.', sync);
        }
        if (pinned?.length && !payload.changeIds) {
          // Reconciliation can retire an implicit choice that is already
          // equivalent or was superseded by verified external bytes. Never
          // include newly authored drafts just because admission retried.
          const pending = store.read((current, db) => new Set(fragmentHistory(ledgerTransaction(current, db, attempt.group))
            .filter(fragment => fragment.attemptId === attempt.attemptId).map(fragment => fragment.id)));
          pinned = pinned.filter(id => pending.has(id));
        }
        selection = undefined;
      }
      selection ??= await selectContribution(store, workspace, attempt, pinned ? undefined : payload.paths,
        { changeIds: pinned, signal, retryBudget: budget, async beforeChecks(binding) {
          if (payload.outcome === 'ready' && !binding.selected.length) {
            // Check the live sequence, too: an empty ledger alone cannot rule out a late unattributed write.
            const emptyFence = await acquireBranchFence(store, workspace, attempt.group, { wait: queued, signal });
            try {
              signal?.throwIfAborted();
              store.read((board, db) => assertSelectionTransaction(board, db, attempt, binding, emptyFence.token));
              assertAttributedDrafts(binding.remaining);
              throw new ContributionError('NO_CHANGES', 'No eligible file changes match this ready handoff. Use submit for a report after resolving any remaining drafts.');
            } finally { emptyFence.release(); }
          }
          pinned ??= binding.selected.map(fragment => fragment.id);
        }, checkCache });
      fence = await acquireBranchFence(store, workspace, attempt.group, { wait: queued, signal });
      selection = refreshSelection(store, attempt, selection, fence);
      receipt = await applyHandoff(store, workspace, baseline, attempt, intent, payload, selection, fence, observation, signal);
      retainFence = receipt.state === 'pending';
    } catch (error) {
      const previous = store.receipt(intent, intent.attemptId, intent.opKey);
      if (previous?.state === 'succeeded' || previous?.state === 'aborted') throw error;
      if (error instanceof SubmissionCheckError) {
        const aborted = store.updateContribution(intent, payload, false, () => ({ state: 'aborted', result: null }));
        return { ...aborted, result: { disposition: 'blocked', code: error.code, reason: error.message, nextActions: [actions.inspectBlocker] } };
      }
      const failure = failureOf(error);
      if (['BUSY', 'WORKSPACE_BUSY', 'PUBLICATION_BUSY', 'STALE_SELECTION', 'WRITERS_PENDING', 'NEEDS_SYNC', 'REAL_INPUT_RACE',
        'STALE_REAL_INPUT', 'STALE'].includes(failure.code) && !signal?.aborted) {
        if (budget.retry()) {
          if (!['BUSY', 'WORKSPACE_BUSY', 'PUBLICATION_BUSY', 'WRITERS_PENDING'].includes(failure.code)) selection = undefined;
          continue;
        }
        if ((selection || !budget.hasPreview) && budget.safePoint()) {
          queued = true;
          continue;
        }
        if (['BUSY', 'WORKSPACE_BUSY', 'WRITERS_PENDING', 'NEEDS_SYNC'].includes(failure.code)) {
          fence?.release();
          fence = undefined;
          const latest = failureOf(branchBusy(store, attempt.group));
          if (latest.evidence && typeof latest.evidence === 'object') failure.evidence = {
            ...latest.evidence, blockerCode: failure.code, blockerReason: failure.reason,
          };
          failure.code = latest.code;
        }
      }
      return store.updateContribution(intent, payload, false, (board, db) => {
        const evidence = failure.evidence as { conflicts?: MergeConflict[] } | undefined;
        const conflicts = evidence?.conflicts?.length && selection ? recordConflicts(board, db, {
          operation: 'publication', groupId: attempt.group, baseRev: selection.head, targetRev: selection.main,
          workRev: selection.workRev, conflicts: evidence.conflicts, attempt, callId: intent.opKey,
        }) : [];
        return { state: 'aborted', result: { ...failure, conflicts, mainRev: board.workspace!.head, disposition: 'blocked',
          nextActions: [failure.code === 'RECOVERY_REQUIRED' ? actions.reconcile : actions.inspectBlocker] } };
      });
    } finally { fence?.release(retainFence); }
    return resumePublicationSync(store, workspace, receipt);
  }
}
