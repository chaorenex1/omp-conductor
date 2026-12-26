import type { Database } from 'bun:sqlite';
import type { Baseline } from './baseline.ts';
import { digest } from './baseline-git.ts';
import { advanceBranch, revisionTree, saveRevision } from './branch-state.ts';
import { ContributionError, ledgerTransaction, verifyRoot } from './checkpoints.ts';
import { collaborationDisputes, recordDisputes, recordPublication } from './collaboration.ts';
import { acceptSettledProduction, checkOutputs, reconcileGroupPublications, recordOutputs } from './agreements.ts';
import { assertPublicationAllowed, recordQualityFailure } from './control.ts';
import { acquireBranchFence, assertSelectionTransaction, branchBusy, refreshSelection, selectContribution,
  SelectionRetryBudget, VerifiedSubmissionCheckFailure, type BranchFence, type ContributionSelection } from './contributions.ts';
import { contributionObjects, coversPath, overlayTree, portableDelta, treeDeltas, treeHash,
  type FileDelta, type Fragment, type Tree } from './contribution-replay.ts';
import { mergeTrees, type MergeConflict, type MergeProvenance, type MergeResult } from './merge.ts';
import type { Board } from './model.ts';
import { closeAttempt, logicalGroup, requireActiveAttempt, settlePublishedAttempt, type SharedAssignment } from './plan.ts';
import { protectDisk, type DiskWindow } from './protected-disk.ts';
import { assertPublicationInput, assertWorktreePublicationClear, checkPublicationInput, guardWorktreePublication, retainPublicationGitInput,
  type ProtectedGitInput, type WorktreePublicationGuard } from './publication-input.ts';
import { assertNoPendingPublication, preparePublication, publicationPlan, publicationProgress, publishedDiskIdentities,
  savePublicationPlan, type Publication, type PublicationPlan } from './publication-state.ts';
import type { SubmissionCheckProof } from './submission-check.ts';
import { syncGroup } from './sync.ts';
import type { Workspace } from './workspace.ts';
import type { WorkspaceIntent, WorkspaceReceipt, WorkspaceStore } from './workspace-store.ts';

export { assertNoPendingPublication, publicationRecovery, publishedDiskIdentities, type Publication } from './publication-state.ts';
export { assertWorktreePublicationClear } from './publication-input.ts';

export type PublicationPayload = {
  outcome: 'ready' | 'submit';
  summary: string; evidence: string[];
  paths?: string[]; changeIds?: string[]; outputs?: string[];
};

type Preflight = {
  main: Tree;
  merge: MergeResult;
  selected: Fragment[];
  remaining: Fragment[];
  identities: Record<string, string | null>;
  checks: SubmissionCheckProof[];
};

type Failure = { code: string; reason: string; evidence?: unknown; check?: VerifiedSubmissionCheckFailure;
  external?: boolean; publicationRetry?: FileDelta };

function failureOf(error: unknown): Failure {
  if (error instanceof VerifiedSubmissionCheckFailure) return { code: error.code, reason: error.message, check: error };
  if (error instanceof ContributionError) return { code: error.code, reason: error.message, evidence: error.evidence };
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' ? error.code : /^[A-Z_]{3,}:/.exec(error.message)?.[0]?.slice(0, -1);
    return { code: code ?? (error.name === 'AbortError' ? 'CANCELLED' : 'PUBLICATION_FAILED'), reason: error.message };
  }
  return { code: 'PUBLICATION_FAILED', reason: String(error) };
}

/** An author may not lend a ticket's path grant to any other member of a joint batch. */
export function canPublishFragment(board: Board, fragment: Fragment, write: MergeProvenance): boolean {
  const ticket = board.tickets.find(ticket => ticket.id === fragment.ticketId);
  const attempt = ticket?.active;
  if (!ticket || !attempt || attempt.attemptId !== fragment.attemptId || attempt.member !== fragment.member ||
    attempt.version !== fragment.specRev || ticket.version !== fragment.specRev) return false;
  try {
    requireActiveAttempt(board, attempt, attempt.sid ?? '', true);
    assertPublicationAllowed(board, ticket.id);
  } catch { return false; }
  return write.paths.every(path => ticket.resources.some(scope => coversPath(scope, path)) &&
    !ticket.generated?.some(scope => coversPath(scope, path)));
}

function assertPublicationAuthority(board: Board, db: Database, attempt: SharedAssignment, intent: WorkspaceIntent,
  selection: ContributionSelection, fence: BranchFence, payload: PublicationPayload,
  merge: MergeResult, checks: SubmissionCheckProof[]) {
  if (board.workspace?.phase !== 'P1' || attempt.sid !== intent.actorSid || intent.attemptId !== attempt.attemptId ||
    attempt.authRev !== intent.authRev || attempt.generation !== intent.mountGeneration || attempt.rootIdentity !== intent.rootIdentity) {
    throw new ContributionError('STALE_WORKSPACE', 'The publication intent does not own this source mount or attempt.');
  }
  requireActiveAttempt(board, attempt, intent.actorSid, true);
  assertPublicationAllowed(board, attempt.id);
  assertSelectionTransaction(board, db, attempt, selection, fence.token);
  if (!payload.summary.trim() || !payload.evidence.some(item => item.trim())) {
    throw new ContributionError('INVALID_HANDOFF', 'Publishing requires a nonempty summary and supporting evidence.');
  }
  const selected = new Map(selection.selected.map(fragment => [fragment.id, fragment]));
  for (const row of merge.provenance) for (const contributor of row.contributors) {
    if (contributor.side !== 'ours') continue;
    const fragment = selected.get(contributor.id);
    if (!fragment || !canPublishFragment(board, fragment, row)) throw new ContributionError('AUTHORITY_CHANGED',
      `The author of ${contributor.changeId} cannot write the final path ${row.path}.`,
      { changeId: contributor.changeId, original: row.oursPaths, final: row.writes.map(write => write.path) });
  }
  const unresolvedOwn = selection.remaining.filter(fragment => fragment.attemptId === attempt.attemptId && fragment.status !== 'generated');
  if (payload.outcome === 'submit' && unresolvedOwn.length) throw new ContributionError('UNRESOLVED_DRAFTS',
    'Resolve or select the rest of your drafts before sealing this attempt.', { changeIds: unresolvedOwn.map(fragment => fragment.id) });
  checkOutputs(board, attempt, payload.outputs ?? [], merge.files.map(file => file.path), payload.evidence, { checks, candidate: merge.tree });
}

function preflight(store: WorkspaceStore, baseline: Baseline, attempt: SharedAssignment, intent: WorkspaceIntent, selection: ContributionSelection,
  fence: BranchFence, payload: PublicationPayload): Preflight {
  const { board, main, identities } = store.read((board, db) => {
    assertNoPendingPublication(board);
    assertSelectionTransaction(board, db, attempt, selection, fence.token);
    return { board, main: revisionTree(db, baseline, selection.main), identities: publishedDiskIdentities(board) };
  });
  const objects = contributionObjects(baseline.root);
  const candidate = overlayTree(baseline.entries, selection.changes);
  if (treeHash(candidate) !== selection.proof.candidateTree) throw new ContributionError('STALE_SELECTION',
    'The immutable candidate no longer matches its checked tree.');
  const replayed = selection.proof.selected;
  if (!replayed || replayed.length !== selection.selected.length) {
    throw new ContributionError('AUDIT_UNKNOWN', 'The candidate proof did not account for every selected fragment.');
  }
  // Selection may have commuted an edit over another author's draft. Its old working
  // coordinates are not the coordinates that produced the candidate or the published tree.
  const selected = replayed.map(({ id, author, revision, files }, index) => {
    const original = selection.selected[index]!;
    if (original.id !== id || original.attemptId !== author || original.revision !== revision) {
      throw new ContributionError('AUDIT_UNKNOWN', 'The candidate proof does not preserve the selected author and revision.');
    }
    return { ...original, files };
  });
  const merge = mergeTrees(main, candidate, main, objects, {
    ours: selected, authorize: (fragment, row) => canPublishFragment(board, fragment, row),
  });
  if (merge.conflicts.length) throw new ContributionError('MERGE_CONFLICT', 'The selected batch cannot be applied as a unit.',
    { conflicts: merge.conflicts });
  if (treeDeltas(candidate, merge.tree).length) throw new ContributionError('STALE_SELECTION',
    'The final worktree result differs from the verified submission input.');
  const checks = [selection.check, ...selection.additionalChecks ?? []].filter(check => check !== undefined);
  if (checks.some(check => check.candidateTree !== selection.proof.candidateTree)) {
    throw new ContributionError('STALE_SELECTION', 'A configured submission check did not verify this candidate.');
  }
  const remainingById = new Map(selection.remaining.map(fragment => [fragment.id, fragment]));
  const selectedIds = new Set(selection.selected.map(fragment => fragment.id));
  const remaining = selection.proof.remainder.map(proof => {
    const original = remainingById.get(proof.id);
    if (!original || original.attemptId !== proof.author || original.revision !== proof.revision) {
      throw new ContributionError('AUDIT_UNKNOWN', 'The remainder proof does not preserve the original author.');
    }
    remainingById.delete(proof.id);
    return { ...original, files: proof.files, prerequisites: original.prerequisites.filter(id => !selectedIds.has(id)) };
  });
  if (remainingById.size) throw new ContributionError('AUDIT_UNKNOWN', 'The remainder proof did not account for every unselected draft.');
  store.read((board, db) => assertPublicationAuthority(board, db, attempt, intent, selection, fence, payload, merge, checks));
  return { main, merge, selected, remaining, identities, checks };
}

function blockedResult(board: Board, db: Database, attempt: SharedAssignment, intent: WorkspaceIntent,
  failure: Failure, selection?: ContributionSelection) {
  const mainRev = board.workspace!.head;
  const evidence = failure.evidence as { conflicts?: MergeConflict[]; conflictIds?: string[] } | undefined;
  const collaboration = evidence?.conflicts?.length && selection ? recordDisputes(board, db, {
    operation: 'publication', groupId: attempt.group, baseRev: selection.head, targetRev: selection.main,
    workRev: selection.workRev, conflicts: evidence.conflicts, attempt, key: intent.opKey, external: failure.external,
    publicationRetry: failure.publicationRetry,
  }) : undefined;
  const syncDisputes = evidence?.conflictIds?.length ? collaborationDisputes(board, db, attempt.group, evidence.conflictIds) : [];
  let verifiedCheck = failure.check;
  if (verifiedCheck) {
    try { assertSelectionTransaction(board, db, attempt, verifiedCheck.selection); }
    catch { verifiedCheck = undefined; }
  }
  const check = verifiedCheck?.failure;
  // A nonzero exit on a selected snapshot does not establish a defect in its
  // authors' work if other publishable drafts that the check could need were left out.
  const possiblePrerequisites = verifiedCheck?.selection.remaining.filter(fragment => fragment.status === 'eligible');
  const qualityFailures = !possiblePrerequisites?.length ? check?.tickets.flatMap(({ ticketId, attemptId, version }) => {
    const ticket = board.tickets.find(row => row.id === ticketId);
    if (ticket?.version !== version || ticket.submissionCheck !== check.name || ticket.active?.attemptId !== attemptId) return [];
    return [recordQualityFailure(board, { ticketId, attemptId, receiptId: digest(JSON.stringify([intent.attemptId, intent.opKey, ticketId])),
      criterion: check.name, evidence: [`candidate:${check.candidateTree}`, `exit:${check.exitCode}`] }, db)];
  }) : undefined;
  const details = evidence?.conflicts ? undefined : failure.evidence;
  return { ...collaboration, mainRev, code: failure.code, reason: failure.reason, evidence: details, qualityFailures,
    failedCheck: check && { name: check.name, candidateTree: check.candidateTree, exitCode: check.exitCode,
      possiblePrerequisites: possiblePrerequisites?.map(fragment => ({ changeId: fragment.id, ticketId: fragment.ticketId, member: fragment.member })) },
    disposition: 'blocked', conflicts: collaboration?.conflicts ?? syncDisputes, warnings: collaboration?.warnings ?? [],
    nextActions: collaboration?.nextActions ?? (syncDisputes.length ? ['resolve the source branch sync dispute'] :
      failure.code === 'RECOVERY_REQUIRED' ? ['reconcile'] :
      possiblePrerequisites?.length ? ['verify omitted draft prerequisites and submit again after the required inputs are published'] :
      qualityFailures?.some(item => item.pendingDrafts?.length) ? ['inspect the failed evidence and explicitly retire its drafts before same-ticket rework'] :
      ['review the blocker before retrying']) };
}

async function assertSource(workspace: Workspace, attempt: SharedAssignment, fence: BranchFence) {
  const seq = fence.checkpoint!.seq;
  const expected = { cwd: attempt.cwd!, rootIdentity: attempt.rootIdentity!, generation: attempt.generation!, seq, writableHandles: 0 };
  const { live, instance } = await verifyRoot(workspace, attempt.group, attempt.runEpoch, expected);
  if (live.seq !== seq || live.writableHandles) throw new ContributionError('STALE_SELECTION',
    'A new change or writable handle appeared after the source branch was fenced.');
  return instance;
}

async function executeBatch(store: WorkspaceStore, workspace: Workspace, baseline: Baseline, attempt: SharedAssignment,
  intent: WorkspaceIntent, payload: PublicationPayload, selection: ContributionSelection, fence: BranchFence,
  setRecoveryFence: () => void, signal?: AbortSignal): Promise<WorkspaceReceipt> {
  const { main, merge, selected, remaining, identities, checks } = preflight(store, baseline, attempt, intent, selection, fence, payload);
  const batchId = crypto.randomUUID();
  const changed = merge.files.length > 0;
  const publishedRev = changed ? batchId : selection.main;
  const paths = merge.files.map(file => file.path);
  const attemptIds = [...new Set([attempt.attemptId, ...selection.authors.map(author => author.attemptId)])];
  let disk: DiskWindow | undefined;
  let gitGuard: ProtectedGitInput | undefined;
  let guard: WorktreePublicationGuard | undefined;
  let prepared = false;
  let possiblyApplied = false;
  let verified = false;
  let finished = false;
  const assertAuthority = (board: Board, db: Database) => assertPublicationAuthority(board, db, attempt, intent, selection, fence, payload,
    merge, checks);
  const update = (authorize: boolean, change: (board: Board, db: Database, plan: PublicationPlan) => void) =>
    store.updateContribution(intent, payload, authorize, (board, db) => {
      const plan = publicationPlan(db, intent.goalId, batchId);
      change(board, db, plan);
      savePublicationPlan(board, db, plan);
      return { result: publicationProgress(plan) };
    });
  try {
    signal?.throwIfAborted();
    if (changed) {
      disk = await protectDisk(baseline, merge.files, { identities });
      gitGuard = retainPublicationGitInput(baseline);
    } else assertWorktreePublicationClear(baseline);
    const providerInstance = await assertSource(workspace, attempt, fence);
    signal?.throwIfAborted();
    const git = gitGuard ? checkPublicationInput(baseline, main, merge.files) : null;
    if (git) gitGuard!.assertHeld(git);
    const initial: PublicationPlan = {
      id: batchId, intent, sourceGroup: attempt.group, executor: { pid: process.pid, providerInstance },
      expectedMain: selection.main, checkpointId: selection.checkpointId,
      workRev: selection.workRev, durableSeq: selection.durableSeq, fenceToken: fence.token, attemptIds,
      selected, remaining, treeRef: publishedRev,
      nextTree: changed ? portableDelta(overlayTree(baseline.entries, []), merge.tree) : [],
      checks, git, items: disk?.items ?? [], receipts: [], state: 'prepared',
    };
    const opened = store.updateContribution(intent, payload, true, (board, db) => {
      assertAuthority(board, db);
      preparePublication(board, db, initial);
      return { result: publicationProgress(initial) };
    });
    if (opened.state !== 'pending') return opened;
    prepared = true;
    if (disk) {
      guard = guardWorktreePublication(baseline, { batchId, goalId: intent.goalId, rootIdentity: baseline.rootIdentity,
        runEpoch: intent.runEpoch, scope: baseline.repository.scope },
        previous => store.mutate((_board, db) => {
          const state = publicationPlan(db, intent.goalId, previous).state;
          return state === 'aborted' || state === 'published';
        }));
      for (const item of disk.items) {
        signal?.throwIfAborted();
        guard.assertHeld();
        gitGuard!.assertHeld(git!);
        update(true, (board, db, plan) => {
          assertAuthority(board, db);
          if (plan.inFlight !== undefined || item.index !== plan.receipts.length) throw new ContributionError('RECOVERY_REQUIRED',
            'The next worktree operation cannot be determined from the durable receipts.');
          plan.state = 'applying';
          plan.inFlight = item.index;
        });
        possiblyApplied = true;
        const recorded = await disk.apply(item.index);
        update(false, (_board, _db, plan) => {
          if (plan.inFlight !== recorded.index || recorded.path !== item.path) throw new ContributionError('RECOVERY_REQUIRED',
            'The disk receipt is not for the pending operation.');
          plan.receipts.push(recorded);
          delete plan.inFlight;
        });
      }
    }
    if (await assertSource(workspace, attempt, fence) !== providerInstance) {
      throw new ContributionError('STALE_WORKSPACE', 'The source provider changed during the protected publication.');
    }
    // Once changed, the verified batch is settled under its original authority even if the caller disconnected.
    if (!possiblyApplied) signal?.throwIfAborted();
    const result = { disposition: changed ? 'published' : 'no_change', outcome: payload.outcome, batchId,
      mainRev: publishedRev, publishedRev, treeRef: publishedRev, previousRev: selection.main, paths, attemptIds,
      selectedIds: selection.selected.map(fragment => fragment.id), sealed: payload.outcome === 'submit',
      checks: initial.checks, conflicts: [], warnings: [], nextActions: [] };
    if (disk) {
      guard!.assertHeld();
      gitGuard!.assertHeld(git!);
      assertPublicationInput(baseline, git!);
      disk.verify();
      verified = true;
    }
    const receipt = store.settleContribution(intent, result, (board, db) => {
      if (possiblyApplied) assertSelectionTransaction(board, db, attempt, selection, fence.token, true);
      else assertAuthority(board, db);
      const plan = publicationPlan(db, intent.goalId, batchId);
      if ((changed && !verified) || plan.inFlight !== undefined || plan.receipts.length !== plan.items.length) {
        throw new ContributionError('RECOVERY_REQUIRED',
          'The original worktree does not have a complete set of verified receipts.');
      }
      if (changed) {
        saveRevision(db, baseline, publishedRev, merge.tree);
        board.workspace!.head = publishedRev;
      }
      // The replay proof reconstructs the same confirmed source view; only its durable basis and draft ownership change.
      if (changed || selection.selected.length) advanceBranch(ledgerTransaction(board, db, attempt.group), publishedRev,
        fence.checkpoint, remaining, []);
      if (changed || selection.selected.length) {
        const publication: Publication = { batchId, publishedRev, previousRev: selection.main, sourceGroup: attempt.group,
          paths, attemptIds, treeRef: publishedRev, files: merge.files, fragments: selected, diskReceipts: plan.receipts };
        if (changed) {
          (board.publications ??= []).push(publication);
          reconcileGroupPublications(board, db);
        }
        const collaboration = recordPublication(board, db, publication);
        Object.assign(result, { conflicts: collaboration.conflicts, warnings: collaboration.warnings, nextActions: collaboration.nextActions });
      }
      let admissionOpen = true;
      if (possiblyApplied) {
        try { assertPublicationAllowed(board, attempt.id); }
        catch { admissionOpen = false; }
      }
      recordOutputs(board, attempt, admissionOpen ? payload.outputs ?? [] : [], paths, payload.evidence,
        { db, batchId, tree: selection.proof.candidateTree, candidate: merge.tree, checks });
      if (!admissionOpen && payload.outputs?.length) Object.assign(result, { outputsNotRecorded: payload.outputs });
      if (payload.outcome === 'submit') {
        const ticket = possiblyApplied ? settlePublishedAttempt(board, attempt, payload.summary, payload.evidence) :
          closeAttempt(board, attempt, 'submit', payload.summary, payload.evidence);
        if (admissionOpen) acceptSettledProduction(board, ticket);
      }
      plan.state = 'published';
      plan.verified = true;
      savePublicationPlan(board, db, plan);
    }, possiblyApplied);
    finished = true;
    return receipt;
  } catch (error) {
    const failure = failureOf(error);
    if (!prepared) {
      if (failure.code === 'STALE' && store.view().workspace!.head !== selection.main) throw error;
      const inputs = failure.evidence as { path?: string } | undefined;
      const layers = failure.code === 'USER_LAYER_OVERLAP';
      const affected = layers ? merge.files.find(file => file.path === inputs?.path) :
        failure.code === 'STALE' ? merge.files.find(file => failure.reason.endsWith(`: ${file.path}`)) : undefined;
      // Physical drift is evidence of an untrusted target, not evidence of who changed it.
      if (!affected) throw error;
      const conflicted: MergeConflict = { kind: layers ? 'overlap' : 'identity', reason: failure.reason, path: affected.path,
        paths: [affected.path], fileId: affected.before?.fileId ?? affected.after?.fileId, spans: affected.spans,
        base: affected.before, ours: affected.after, theirs: null, contributors: [] };
      const report = { ...failure, evidence: { conflicts: [conflicted] }, external: layers, publicationRetry: affected };
      return store.updateContribution(intent, payload, false, (board, db) => ({ state: 'aborted',
        result: blockedResult(board, db, attempt, intent, report, selection) }));
    }
    if (possiblyApplied) {
      setRecoveryFence();
      return update(false, (_board, _db, plan) => {
        plan.state = 'recovery_required';
        plan.verified = verified;
        plan.failure = { code: 'RECOVERY_REQUIRED', reason: failure.reason };
      });
    }
    const receipt = store.updateContribution(intent, payload, false, (board, db) => {
      const plan = publicationPlan(db, intent.goalId, batchId);
      plan.state = 'aborted';
      plan.failure = { code: failure.code, reason: failure.reason };
      savePublicationPlan(board, db, plan);
      return { state: 'aborted', result: blockedResult(board, db, attempt, intent, failure, selection) };
    });
    finished = true;
    return receipt;
  } finally {
    try { if (finished) guard?.release(); }
    finally {
      try { gitGuard?.close(); }
      finally { await disk?.close(); }
    }
  }
}

/** The caller authenticates and drains. Only the creator of the durable key starts selection. */
export async function publishContribution(store: WorkspaceStore, workspace: Workspace, attempt: SharedAssignment,
  intent: WorkspaceIntent, payload: PublicationPayload, signal?: AbortSignal): Promise<WorkspaceReceipt> {
  const { created, receipt: original } = store.beginIntent(intent, payload);
  if (!created) return original;
  const baseline = store.baseline();
  const budget = new SelectionRetryBudget();
  let selection: ContributionSelection | undefined;
  let pinned: string[] | undefined = payload.changeIds;
  let queued = false;
  let waitingForPublication = false;
  for (;;) {
    let fence: BranchFence | undefined;
    let keepFence = false;
    let receipt: WorkspaceReceipt | undefined;
    try {
      signal?.throwIfAborted();
      if (waitingForPublication) {
        waitingForPublication = false;
        const deadline = performance.now() + 150;
        while (performance.now() < deadline) {
          const inProgress = store.view().publicationPending?.state;
          if (inProgress !== 'prepared' && inProgress !== 'applying') break;
          await Bun.sleep(10);
          signal?.throwIfAborted();
        }
      }
      let board = store.view();
      assertNoPendingPublication(board);
      assertPublicationAllowed(board, attempt.id);
      // Initial selection can hit a live advance fence before it has any proof to finalize.
      // Spend the queued turn on admission in that case, without holding it during candidate checks.
      let waitForFence = queued;
      queued = false;
      if (waitForFence && (!selection || logicalGroup(board, attempt.group).syncedRev !== board.workspace!.head)) {
        if (budget.hasPreview) throw branchBusy(store, attempt.group);
        const safePoint = await acquireBranchFence(store, workspace, attempt.group, { wait: true, signal });
        safePoint.release();
        waitForFence = false;
        board = store.view();
        assertNoPendingPublication(board);
        assertPublicationAllowed(board, attempt.id);
      }
      if (logicalGroup(board, attempt.group).syncedRev !== board.workspace!.head) {
        const sync = await syncGroup(store, workspace, attempt.group, { signal, retryBudget: budget });
        if (sync.status !== 'current' && sync.status !== 'synced') throw new ContributionError(
          sync.status === 'conflict' ? 'NEEDS_SYNC' : 'BUSY', 'Synchronize the source group before publishing its drafts.', sync);
        selection = undefined;
      }
      selection ??= await selectContribution(store, workspace, attempt, pinned ? undefined : payload.paths,
        { changeIds: pinned, signal, retryBudget: budget });
      pinned ??= selection.selected.map(fragment => fragment.id);
      fence = await acquireBranchFence(store, workspace, attempt.group, { wait: waitForFence, signal });
      selection = refreshSelection(store, attempt, selection, fence);
      receipt = await executeBatch(store, workspace, baseline, attempt, intent, payload, selection, fence, () => { keepFence = true; }, signal);
    } catch (error) {
      const previous = store.receipt(intent, intent.attemptId, intent.opKey);
      if (previous?.state === 'succeeded') throw error; // A cleanup failure cannot change a committed receipt.
      if (previous?.result !== undefined) return previous;
      const failure = failureOf(error);
      const headChanged = !!selection && store.view().workspace!.head !== selection.main;
      const syncConflict = failure.evidence && typeof failure.evidence === 'object' && 'status' in failure.evidence &&
        failure.evidence.status === 'conflict';
      const contention = ['BUSY', 'WORKSPACE_BUSY', 'PUBLICATION_BUSY', 'STALE_SELECTION', 'WRITERS_PENDING', 'NEEDS_SYNC']
        .includes(failure.code) && !syncConflict;
      if ((contention || (failure.code === 'STALE' && headChanged)) && !signal?.aborted) {
        if (budget.retry()) {
          if (headChanged || failure.code === 'STALE_SELECTION' || failure.code === 'NEEDS_SYNC') selection = undefined;
          continue;
        }
        if ((selection || !budget.hasPreview) && budget.safePoint()) {
          queued = true;
          waitingForPublication = failure.code === 'PUBLICATION_BUSY' || failure.code === 'BUSY';
          continue;
        }
        fence?.release(keepFence);
        fence = undefined;
        const latest = failureOf(branchBusy(store, attempt.group));
        return store.updateContribution(intent, payload, false, (board, db) => ({ state: 'aborted',
          result: blockedResult(board, db, attempt, intent, latest, selection) }));
      }
      return store.updateContribution(intent, payload, false, (board, db) => ({ state: 'aborted',
        result: blockedResult(board, db, attempt, intent, failure, selection) }));
    } finally { fence?.release(keepFence); }
    const result = receipt.result;
    if (receipt.state === 'succeeded' && result && typeof result === 'object' && 'disposition' in result && result.disposition === 'published') {
      try { await workspace.notifyPublished?.(); }
      catch { /* Delivery is durable; an unavailable consumer cannot undo the publication. */ }
    }
    return receipt;
  }
}