import type { Database } from 'bun:sqlite';
import type { Baseline } from './baseline.ts';
import { fileMode } from './baseline-files.ts';
import { digest, fold } from './baseline-git.ts';
import { advanceBranch, revisionTree, saveRevision } from './branch-state.ts';
import { ContributionError, fragmentHistory, ledgerTransaction, verifyRoot } from './checkpoints.ts';
import { collaborationDisputes, recordDisputes, recordExternalInput, recordPublication, recordRecoveryRepairEvidence,
  type PublicationRemainderRetry } from './collaboration.ts';
import { acceptSettledProduction, checkOutputs, reconcileExternalInputs, reconcileGroupPublications, recordOutputs } from './agreements.ts';
import { assertPublicationAllowed, recordQualityFailure } from './control.ts';
import { acquireBranchFence, assertSelectionTransaction, branchBusy, refreshSelection, selectContribution,
  SelectionCheckCache, SelectionRetryBudget, VerifiedSubmissionCheckFailure, type BranchFence, type ContributionSelection,
  type SelectionBinding } from './contributions.ts';
import { contributionObjects, coversPath, describeDelta, diffSpans, overlayTree, portableDelta, treeDeltas, treeHash,
  type FileDelta, type Fragment, type Tree } from './contribution-replay.ts';
import { externalFiles, ExternalOwnership, mainlineSteps, type ExternalInput } from './external-input.ts';
import { mergeTrees, rebaseDrafts, type MergeConflict, type MergeProvenance, type MergeResult } from './merge.ts';
import type { Board } from './model.ts';
import { closeAttempt, logicalGroup, requireActiveAttempt, settlePublishedAttempt, type SharedAssignment } from './plan.ts';
import { inspectDisk, protectDisk, type DiskPrecondition, type DiskWindow } from './protected-disk.ts';
import { processIdentity } from './process-identity.ts';
import { assertPublicationInput, assertWorktreePublicationClear, checkPublicationInput, guardWorktreePublication,
  readPublicationGitInput, retainPublicationGitInput,
  type ProtectedGitInput, type PublicationGitInput, type WorktreePublicationGuard } from './publication-input.ts';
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
  external?: boolean; publicationRetries?: readonly FileDelta[]; publicationRemainders?: readonly PublicationRemainderRetry[] };

class ExternalAdopted extends Error {
  constructor() { super('The protected original worktree advanced before submission checks.'); }
}

class ExternalConflict extends ContributionError {
  readonly retries: readonly FileDelta[];

  constructor(readonly selection: SelectionBinding, conflicts: MergeConflict[], readonly provedExternal: boolean,
    candidates: ReadonlyMap<string, FileDelta>, code = provedExternal ? 'EXTERNAL_CONFLICT' : 'STALE',
    readonly remainders?: readonly PublicationRemainderRetry[]) {
    super(code, 'The selected batch conflicts with the original worktree.', { conflicts });
    const retries = new Map<string, FileDelta>();
    for (const conflict of conflicts) {
      const delta = candidates.get(conflict.path);
      if (!delta) continue;
      const { before } = delta, base = conflict.base;
      if (provedExternal && before?.fileId && base && !base.fileId && before.fileId === conflict.fileId &&
          base.path === before.path && base.object === before.object && base.mode === before.mode && base.size === before.size) {
        conflict.base = before;
      }
      retries.set(delta.path, delta);
    }
    this.retries = [...retries.values()];
  }
}

function failureOf(error: unknown): Failure {
  if (error instanceof ExternalConflict) return { code: error.code, reason: error.message, evidence: error.evidence,
    external: error.provedExternal, publicationRetries: error.retries, publicationRemainders: error.remainders };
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
  assertHandoffReport(payload);
  const selected = new Map(selection.selected.map(fragment => [fragment.id, fragment]));
  for (const row of merge.provenance) for (const contributor of row.contributors) {
    if (contributor.side !== 'ours') continue;
    const fragment = selected.get(contributor.id);
    if (!fragment || !canPublishFragment(board, fragment, row)) throw new ContributionError('AUTHORITY_CHANGED',
      `The author of ${contributor.changeId} cannot write the final path ${row.path}.`,
      { changeId: contributor.changeId, original: row.oursPaths, final: row.writes.map(write => write.path) });
  }
  assertOwnDraftsResolved(attempt, selection, payload);
  if (board.publicationRepairs?.length) for (const repair of board.publicationRepairs) {
    if (repair.verifiedBy || !repair.conflicts.length) continue;
    const conflict = merge.provenance.find(row => repair.conflicts.some(path => coversPath(path, row.path) || coversPath(row.path, path)) &&
      !row.contributors.some(source => source.side === 'ours' && source.ticketId === repair.ticketId));
    if (conflict) throw new ContributionError('RECOVERY_REPAIR_REQUIRED',
      'An unresolved recovery dispute reserves the affected path for an authorized repair.', { batchId: repair.batchId, path: conflict.path });
  }
  if (payload.outcome === 'submit' && board.publicationRepairs?.length) {
    const written = new Set(merge.provenance.filter(row => row.contributors.some(contributor =>
      contributor.side === 'ours' && contributor.ticketId === attempt.id)).map(row => row.path));
    const missing = board.publicationRepairs?.filter(repair => repair.ticketId === attempt.id && !repair.verifiedBy)
      .flatMap(repair => repair.conflicts.filter(path => !repair.repaired.includes(path) && !written.has(path)));
    if (missing?.length) throw new ContributionError('RECOVERY_REPAIR_REQUIRED',
      'Repair the affected recovered drafts before sealing this production attempt.', { paths: [...new Set(missing)] });
  }
  checkOutputs(board, attempt, payload.outputs ?? [], merge.files.map(file => file.path), payload.evidence, { checks, candidate: merge.tree });
}

function assertHandoffReport(payload: PublicationPayload) {
  if (!payload.summary.trim() || !payload.evidence.some(item => item.trim())) {
    throw new ContributionError('INVALID_HANDOFF', 'Publishing requires a nonempty summary and supporting evidence.');
  }
}

function assertOwnDraftsResolved(attempt: SharedAssignment, selection: SelectionBinding, payload: PublicationPayload) {
  if (payload.outcome !== 'submit') return;
  const changeIds = selection.remaining.filter(fragment => fragment.attemptId === attempt.attemptId && fragment.status !== 'generated')
    .map(fragment => fragment.id);
  if (changeIds.length) throw new ContributionError('UNRESOLVED_DRAFTS',
    'Resolve or select the rest of your drafts before sealing this attempt.', { changeIds });
}

function replayedSelection(selection: SelectionBinding): Fragment[] {
  const replayed = selection.proof.selected;
  if (!replayed || replayed.length !== selection.selected.length) {
    throw new ContributionError('AUDIT_UNKNOWN', 'The candidate proof did not account for every selected fragment.');
  }
  // Replay can commute an edit over another author's draft; original coordinates no longer describe the candidate.
  return replayed.map(({ id, author, revision, files }, index) => {
    const original = selection.selected[index]!;
    if (original.id !== id || original.attemptId !== author || original.revision !== revision) {
      throw new ContributionError('AUDIT_UNKNOWN', 'The candidate proof does not preserve the selected author and revision.');
    }
    return { ...original, files };
  });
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
  const selected = replayedSelection(selection);
  const merge = mergeTrees(main, candidate, main, objects, {
    ours: selected, authorize: (fragment, row) => canPublishFragment(board, fragment, row),
  });
  if (merge.conflicts.length) throw new ContributionError('MERGE_CONFLICT', 'The selected batch cannot be applied as a unit.',
    { conflicts: merge.conflicts });
  try { proveExternalOwnership(board, baseline, selection.main, merge.files); }
  catch (error) { layerConflict(error, selection, new Map(merge.files.map(file => [file.path, file])), main); }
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

async function adoptExternalInput(store: WorkspaceStore, workspace: Workspace, baseline: Baseline, attempt: SharedAssignment,
  intent: WorkspaceIntent, selection: SelectionBinding, payload: PublicationPayload, budget: SelectionRetryBudget,
  onAdopted: () => void, onObserved: (input: PublicationGitInput) => void, signal?: AbortSignal): Promise<boolean> {
  assertOwnDraftsResolved(attempt, selection, payload);
  if (!selection.proof.changes.length) {
    onObserved(readPublicationGitInput(baseline));
    return false;
  }
  // This is a non-queued preview; no model or configured check may run until the handles are released.
  const fence = await acquireBranchFence(store, workspace, attempt.group, { signal });
  try {
    const { board, main, identities } = store.read((board, db) => {
      assertNoPendingPublication(board);
      assertPublicationAllowed(board, attempt.id);
      assertSelectionTransaction(board, db, attempt, selection, fence.token);
      const main = revisionTree(db, baseline, selection.main);
      return { board, main, identities: publishedDiskIdentities(board) };
    });
    const objects = contributionObjects(baseline.root);
    const candidate = overlayTree(baseline.entries, selection.changes);
    const selected = replayedSelection(selection);
    const authorize = (fragment: Fragment, write: MergeProvenance) => canPublishFragment(board, fragment, write);
    const planned = mergeTrees(main, candidate, main, objects, { ours: selected, authorize });
    if (planned.conflicts.length) throw new ContributionError('MERGE_CONFLICT', 'The selected batch cannot be applied as a unit.',
      { conflicts: planned.conflicts });
    if (!planned.files.length) {
      onObserved(readPublicationGitInput(baseline));
      return false;
    }
    assertWorktreePublicationClear(baseline);
    const paths = new Map(planned.files.map(file => [file.path, file]));
    let actual;
    try { actual = await inspectDisk(baseline, planned.files, { identities }); }
    catch (error) {
      const failure = failureOf(error);
      const affected = failure.code === 'STALE' && planned.files.find(file => failure.reason.endsWith(`: ${file.path}`));
      if (!affected) throw error;
      throw new ExternalConflict(selection, [{ kind: 'identity', reason: failure.reason, path: affected.path, paths: [affected.path],
        fileId: affected.before?.fileId ?? affected.after?.fileId, base: affected.before, ours: affected.after,
        theirs: null, contributors: [] }], false, paths);
    }
    try {
      const files: FileDelta[] = [];
      const externalIdentities: Record<string, string> = Object.create(null);
      const tracked = new Set(baseline.headTree.entries.map(entry => fold(entry.path)));
      const unsupported: MergeConflict[] = [];
      const unknown: MergeConflict[] = [];
      for (const [path, { entry, identity }] of actual.entries) {
        const file = paths.get(path)!;
        // The planned preimage binds a V0 virtual file ID from the checked selection.
        // inspectDisk independently proves the same production NTFS object at its original path.
        const before = file.before;
        if (!before || !entry || before.object === entry.object && before.size === entry.size) continue;
        const delta = describeDelta({ path, before, after: entry }, objects);
        const reason = !identity ? 'The original file identity is unknown.' :
          !delta.spans?.length || ![fileMode, 0o100755].includes(before.mode) || before.mode !== entry.mode ||
          !file.after?.object || !file.before?.object || file.before.fileId !== file.after.fileId ||
          !tracked.has(fold(path)) ?
            'The external change is not a provably disjoint text edit in an originally tracked, unchanged file identity.' : undefined;
        if (reason) {
          (identity ? unsupported : unknown).push({ kind: 'identity', reason, path, paths: [path], fileId: before.fileId,
            base: before, ours: file.after, theirs: identity ? entry : null, contributors: [] });
          continue;
        }
        externalIdentities[path] = identity!;
        const after = delta.after!;
        files.push({ ...delta, after: { ...after, baseFileId: after.baseFileId ?? (!main.get(path)?.fileId ? before.fileId : undefined) } });
      }
      if (unknown.length) throw new ExternalConflict(selection, unknown, false, paths);
      if (unsupported.length) throw new ExternalConflict(selection, unsupported, true, paths);
      let target = main, merged = planned;
      if (files.length) {
        target = overlayTree([...main.values()], files.map(file => file.after!), main);
        merged = mergeTrees(main, candidate, target, objects, { ours: selected, authorize });
        const { drafts, work } = store.read((board, db) => {
          assertSelectionTransaction(board, db, attempt, selection, fence.token);
          return { drafts: fragmentHistory(ledgerTransaction(board, db, attempt.group)),
            work: overlayTree(baseline.entries, fence.checkpoint!.changes, main) };
        });
        const pending = merged.conflicts.length ? undefined : rebaseDrafts(main, work, target, drafts, objects);
        const conflicts = [...merged.conflicts, ...pending?.conflicts ?? []];
        const mergedFiles = new Map(merged.files.map(file => [file.path, file]));
        for (const file of files) {
          if (conflicts.length) break;
          const own = paths.get(file.path)!;
          const result = mergedFiles.get(file.path);
          const ownSpans = own.spans ?? (own.before?.object && own.after?.object ?
            diffSpans(objects.read(own.before), objects.read(own.after)) : 'ambiguous');
          // Equivalent local effects must not acquire team attribution or silently retire source drafts.
          if (!Array.isArray(ownSpans) || !result?.spans || result.spans.length !== ownSpans.length) {
            conflicts.push({ kind: 'overlap', reason: 'An external edit overlaps an equivalent or unproved team effect.',
              path: file.path, paths: [file.path], fileId: file.before?.fileId, spans: file.spans, base: file.before,
              ours: own.after, theirs: file.after, contributors: [] });
          }
        }
        if (conflicts.length) {
          const byId = new Map(drafts.map(draft => [draft.id, draft]));
          const selectedIds = new Set(selected.map(fragment => fragment.id));
          const remainders = pending?.conflicts.flatMap(conflict => {
            const { path, base, ours } = conflict;
            const before = paths.get(path)?.before;
            const physicalIdentity = externalIdentities[path];
            if (!before?.fileId || !base || !ours || !physicalIdentity ||
                before.fileId !== conflict.fileId || ours.fileId !== before.fileId ||
                before.path !== base.path || before.object !== base.object || before.mode !== base.mode || before.size !== base.size) return [];
            const sources = new Map<string, { id: string; attemptId: string }>();
            for (const contribution of conflict.contributors) {
              if (contribution.side !== 'ours') continue;
              const draft = byId.get(contribution.changeId);
              if (!draft?.attemptId || draft.attemptId !== contribution.attemptId) return [];
              sources.set(draft.id, { id: draft.id, attemptId: draft.attemptId });
            }
            const delta = describeDelta({ path, before, after: ours }, objects);
            return delta.spans?.length && [...sources.keys()].some(id => !selectedIds.has(id)) ?
              [{ delta, physicalIdentity, drafts: [...sources.values()] }] : [];
          });
          // The conflicting source and original input are still pinned until the private proof is created.
          actual.verify();
          throw new ExternalConflict(selection, conflicts, true, paths, undefined, remainders);
        }
        const remaining = new Map(pending!.fragments.map(fragment => [fragment.id, fragment.attemptId]));
        if (drafts.some(fragment => remaining.get(fragment.id) !== fragment.attemptId)) {
          throw new ContributionError('EXTERNAL_CONFLICT', 'The external change would implicitly retire a source draft.');
        }
      }
      try { proveExternalOwnership(board, baseline, selection.main, merged.files, files); }
      catch (error) { layerConflict(error, selection, paths, target, files.length ? 'EXTERNAL_CONFLICT' : undefined); }
      let gitGuard: ProtectedGitInput | undefined;
      try {
        gitGuard = retainPublicationGitInput(baseline);
        const observed = checkedUserLayers(baseline, target, merged.files, selection, paths);
        gitGuard.assertHeld(observed);
        signal?.throwIfAborted();
        actual.verify();
        if (!files.length) {
          onObserved(observed);
          return false;
        }
        // Adoption invalidates this preview. An unchecked preview still counts toward the bound.
        if (!budget.retry()) throw branchBusy(store, attempt.group);
        const revision = crypto.randomUUID();
        store.mutate((board, db) => {
          assertNoPendingPublication(board);
          assertPublicationAllowed(board, attempt.id);
          assertSelectionTransaction(board, db, attempt, selection, fence.token);
          const prior = board.externalSource;
          if (prior?.runEpoch === intent.runEpoch && (prior.attemptId !== intent.attemptId || prior.opKey !== intent.opKey)) {
            throw new ContributionError('BUSY', 'Another handoff is synchronizing its newly observed external input.');
          }
          saveRevision(db, baseline, revision, target);
          const input: ExternalInput = { revision, previousRev: selection.main, files, identities: externalIdentities,
            observed, observedByGroup: attempt.group };
          (board.externalInputs ??= []).push(input);
          board.workspace!.head = revision;
          board.externalSource = { revision, groupId: attempt.group, runEpoch: intent.runEpoch, attemptId: intent.attemptId, opKey: intent.opKey };
          recordExternalInput(board, db, input);
          reconcileExternalInputs(board, db, input);
        });
        onAdopted();
        return true;
      } finally { gitGuard?.close(); }
    } finally { await actual.close(); }
  } finally { fence.release(); }
}

export function proveExternalOwnership(board: Board, baseline: Baseline, main: string, proposed: readonly FileDelta[],
  fresh: readonly FileDelta[] = []) {
  if (!fresh.length && !board.externalInputs?.length) return;
  const paths = new Set([...proposed, ...fresh].map(file => file.path));
  const affected = new Set(fresh.map(file => file.path));
  for (const step of board.externalInputs ?? []) for (const file of externalFiles(step)) if (paths.has(file.path)) affected.add(file.path);
  if (!affected.size) return;
  const scope = (files: readonly FileDelta[]) => files.filter(file => affected.has(file.path));
  const original: Tree = new Map(baseline.entries.filter(entry => affected.has(entry.path)).map(entry => [entry.path, entry]));
  const proof = new ExternalOwnership(original, contributionObjects(baseline.root));
  for (const step of mainlineSteps(board, baseline.tree, main)) {
    if ('batchId' in step) proof.publish(scope(step.files));
    else {
      if (step.recovery) proof.publish(scope(step.recovery.files));
      proof.adopt(scope(externalFiles(step)));
    }
  }
  proof.adopt(fresh);
  proof.publish(scope(proposed));
}

function checkedUserLayers(baseline: Baseline, target: Tree, files: readonly FileDelta[], selection: SelectionBinding,
  paths: ReadonlyMap<string, FileDelta>) {
  try { return checkPublicationInput(baseline, target, files); }
  catch (error) { layerConflict(error, selection, paths, target); }
}

function layerConflict(error: unknown, selection: SelectionBinding, paths: ReadonlyMap<string, FileDelta>, target: Tree,
  code?: 'EXTERNAL_CONFLICT'): never {
  if (!(error instanceof ContributionError) || error.code !== 'USER_LAYER_OVERLAP') throw error;
  const evidence = error.evidence as { path?: string } | undefined;
  const path = evidence?.path;
  const delta = path && paths.get(path);
  if (!path || !delta) throw error;
  throw new ExternalConflict(selection, [{ kind: 'overlap', reason: error.message, path, paths: [path],
    fileId: delta.before?.fileId, spans: delta.spans, base: delta.before, ours: delta.after,
    theirs: target.get(path) ?? null, contributors: [] }], true, paths, code ?? error.code);
}

function blockedResult(board: Board, db: Database, attempt: SharedAssignment, intent: WorkspaceIntent,
  failure: Failure, selection?: SelectionBinding, verifiedFence?: string) {
  const mainRev = board.workspace!.head;
  const evidence = failure.evidence as { conflicts?: MergeConflict[]; conflictIds?: string[] } | undefined;
  const collaboration = evidence?.conflicts?.length && selection ? recordDisputes(board, db, {
    operation: 'publication', groupId: attempt.group, baseRev: selection.head, targetRev: selection.main,
    workRev: selection.workRev, conflicts: evidence.conflicts, attempt, key: intent.opKey, external: failure.external,
    publicationRetries: failure.publicationRetries, publicationRemainders: failure.publicationRemainders,
  }) : undefined;
  const syncDisputes = evidence?.conflictIds?.length ? collaborationDisputes(board, db, attempt.group, evidence.conflictIds) : [];
  let verifiedCheck = failure.check;
  if (verifiedCheck) {
    try { assertSelectionTransaction(board, db, attempt, verifiedCheck.selection, verifiedFence); }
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
    const recoverable = store.view().workspace?.p2 === true;
    const initial: PublicationPlan = {
      id: batchId, intent, sourceGroup: attempt.group, executor: { pid: process.pid, providerInstance,
        ...(recoverable ? { identity: processIdentity(process.pid) } : {}) },
      expectedMain: selection.main, checkpointId: selection.checkpointId,
      workRev: selection.workRev, durableSeq: selection.durableSeq, fenceToken: fence.token, attemptIds,
      selected, remaining, treeRef: publishedRev,
      nextTree: changed ? portableDelta(overlayTree(baseline.entries, []), merge.tree) : [],
      checks, git, items: disk?.items ?? [], receipts: [], state: 'prepared',
      ...(recoverable ? { recovery: { files: merge.files, authorities: selection.authors.map(({ attemptId, authRev }) => ({ attemptId, authRev })) } } : {}),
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
          return state === 'aborted' || state === 'published' || state === 'aborted_partial';
        }));
      for (const item of disk.items) {
        signal?.throwIfAborted();
        guard.assertHeld();
        gitGuard!.assertHeld(git!);
        const issue = (precondition?: DiskPrecondition) => {
          update(true, (board, db, plan) => {
            assertAuthority(board, db);
            if (plan.inFlight !== undefined || item.index !== plan.receipts.length) throw new ContributionError('RECOVERY_REQUIRED',
              'The next worktree operation cannot be determined from the durable receipts.');
            plan.state = 'applying';
            plan.inFlight = item.index;
            if (precondition) plan.recovery!.precondition = precondition;
          });
          possiblyApplied = true;
        };
        if (!recoverable) issue();
        const recorded = await disk.apply(item.index, recoverable ? receipt => {
          update(false, (_board, _db, plan) => {
            if (plan.inFlight !== receipt.index) throw new ContributionError('RECOVERY_REQUIRED', 'The effect witness does not match the issued operation.');
            plan.recovery!.witness = receipt;
          });
        } : undefined, recoverable ? issue : undefined);
        update(false, (_board, _db, plan) => {
          if (plan.inFlight !== recorded.index || recorded.path !== item.path) throw new ContributionError('RECOVERY_REQUIRED',
            'The disk receipt is not for the pending operation.');
          plan.receipts.push(recorded);
          delete plan.inFlight;
          if (plan.recovery) {
            delete plan.recovery.witness;
            delete plan.recovery.precondition;
          }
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
      const publication: Publication = { batchId, publishedRev, previousRev: selection.main, sourceGroup: attempt.group,
        paths, attemptIds, treeRef: publishedRev, files: merge.files, fragments: selected, diskReceipts: plan.receipts };
      if (changed || selection.selected.length) {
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
      const repairsPending = board.publicationRepairs?.length && recordRecoveryRepairEvidence(board, db, publication, attempt.id,
        attempt.attemptId, payload.outcome === 'submit', admissionOpen);
      recordOutputs(board, attempt, admissionOpen && !repairsPending ? payload.outputs ?? [] : [], paths, payload.evidence,
        { db, batchId, tree: selection.proof.candidateTree, candidate: merge.tree, checks });
      if ((!admissionOpen || repairsPending) && payload.outputs?.length) Object.assign(result, { outputsNotRecorded: payload.outputs });
      if (payload.outcome === 'submit' && repairsPending) result.sealed = false;
      if (payload.outcome === 'submit' && !repairsPending) {
        const ticket = possiblyApplied ? settlePublishedAttempt(board, attempt, payload.summary, payload.evidence) :
          closeAttempt(board, attempt, 'submit', payload.summary, payload.evidence);
        if (admissionOpen && !repairsPending) acceptSettledProduction(board, ticket);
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
      if (failure.code === 'STALE' && /^(?:Original contents changed|Original contents or content object changed)/.test(failure.reason)) {
        throw new ContributionError('STALE_SELECTION', 'The original file input changed after the submission check.');
      }
      const inputs = failure.evidence as { path?: string } | undefined;
      const layers = failure.code === 'USER_LAYER_OVERLAP';
      const affected = layers ? merge.files.find(file => file.path === inputs?.path) :
        failure.code === 'STALE' ? merge.files.find(file => failure.reason.endsWith(`: ${file.path}`)) : undefined;
      // Physical drift is evidence of an untrusted target, not evidence of who changed it.
      if (!affected) throw error;
      const conflicted: MergeConflict = { kind: layers ? 'overlap' : 'identity', reason: failure.reason, path: affected.path,
        paths: [affected.path], fileId: affected.before?.fileId ?? affected.after?.fileId, spans: affected.spans,
        base: affected.before, ours: affected.after, theirs: null, contributors: [] };
      const report = { ...failure, evidence: { conflicts: [conflicted] }, external: layers, publicationRetries: [affected] };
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

async function settleFailedCheck(store: WorkspaceStore, workspace: Workspace, baseline: Baseline, attempt: SharedAssignment,
  intent: WorkspaceIntent, payload: PublicationPayload, error: VerifiedSubmissionCheckFailure, expectedGit: PublicationGitInput | undefined,
  signal?: AbortSignal): Promise<WorkspaceReceipt> {
  const selection = error.selection;
  if (!expectedGit) throw new ContributionError('STALE_SELECTION', 'The failed check has no bound original Git input.');
  const fence = await acquireBranchFence(store, workspace, attempt.group, { signal });
  try {
    const { main, identities } = store.read((board, db) => {
      assertNoPendingPublication(board);
      assertPublicationAllowed(board, attempt.id);
      assertSelectionTransaction(board, db, attempt, selection, fence.token);
      return { main: revisionTree(db, baseline, selection.main), identities: publishedDiskIdentities(board) };
    });
    const candidate = overlayTree(baseline.entries, selection.changes);
    const touched = new Map(treeDeltas(main, candidate).map(file => [file.path, file]));
    // A check may read any tracked file in the immutable candidate, not just the files chosen for publication.
    for (const entry of main.values()) if (entry.object && !touched.has(entry.path)) {
      touched.set(entry.path, { path: entry.path, before: entry, after: null });
    }
    const actual = await inspectDisk(baseline, [...touched.values()], { identities });
    try {
      const gitGuard = retainPublicationGitInput(baseline);
      try {
        gitGuard.assertHeld(expectedGit);
        for (const [path, { entry }] of actual.entries) {
          const before = main.get(path);
          if (entry?.object !== before?.object || entry?.size !== before?.size) {
            throw new ContributionError('STALE_SELECTION', 'The protected original input changed while the submission check was running.');
          }
        }
        signal?.throwIfAborted();
        actual.verify();
        return store.updateContribution(intent, payload, true, (board, db) => {
          assertNoPendingPublication(board);
          assertPublicationAllowed(board, attempt.id);
          return { state: 'aborted', result: blockedResult(board, db, attempt, intent, failureOf(error), selection, fence.token) };
        });
      } finally { gitGuard.close(); }
    } finally { await actual.close(); }
  } finally { fence.release(); }
}

/** The caller authenticates and drains. Only the creator of the durable key starts selection. */
export async function publishContribution(store: WorkspaceStore, workspace: Workspace, attempt: SharedAssignment,
  intent: WorkspaceIntent, payload: PublicationPayload, signal?: AbortSignal): Promise<WorkspaceReceipt> {
  const { created, receipt: original } = store.beginIntent(intent, payload);
  if (!created) return original;
  const baseline = store.baseline();
  const budget = new SelectionRetryBudget();
  const checkCache = new SelectionCheckCache();
  let selection: ContributionSelection | undefined;
  let externalAdvanced = false;
  let pinned: string[] | undefined = payload.changeIds;
  let checkGit: PublicationGitInput | undefined;
  const beforeChecks = async (binding: SelectionBinding) => {
    checkGit = undefined;
    pinned ??= binding.selected.map(fragment => fragment.id);
    if (!await adoptExternalInput(store, workspace, baseline, attempt, intent, binding, payload, budget,
      () => { externalAdvanced = true; }, observed => { checkGit = observed; }, signal)) return;
    throw new ExternalAdopted();
  };
  let queued = false;
  let waitingForPublication = false;
  async function clearExternalSource() {
    if (!externalAdvanced) return;
    try {
      store.mutate(board => {
        const source = board.externalSource;
        if (source?.runEpoch === intent.runEpoch && source.attemptId === intent.attemptId && source.opKey === intent.opKey) {
          delete board.externalSource;
        }
      });
    } finally {
      try { await workspace.notifyPublished?.(); }
      catch { /* The external revision is already durable; consumers can catch up independently. */ }
    }
  }

  return publish().finally(clearExternalSource);

  async function publish(): Promise<WorkspaceReceipt> {
    for (;;) {
      let fence: BranchFence | undefined;
      let keepFence = false;
      let receipt: WorkspaceReceipt | undefined;
      try {
        signal?.throwIfAborted();
        assertHandoffReport(payload);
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
        // Initial BUSY can precede any preview. Queue admission, but release before checks.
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
          { changeIds: pinned, signal, retryBudget: budget, beforeChecks, checkCache });
        pinned ??= selection.selected.map(fragment => fragment.id);
        fence = await acquireBranchFence(store, workspace, attempt.group, { wait: waitForFence, signal });
        selection = refreshSelection(store, attempt, selection, fence);
        receipt = await executeBatch(store, workspace, baseline, attempt, intent, payload, selection, fence, () => { keepFence = true; }, signal);
      } catch (error) {
        const previous = store.receipt(intent, intent.attemptId, intent.opKey);
        if (previous?.state === 'succeeded') throw error; // A cleanup failure cannot change a committed receipt.
        if (previous?.result !== undefined) return previous;
        if (error instanceof ExternalAdopted) {
          selection = undefined;
          continue;
        }
        let failure = failureOf(error);
        if (error instanceof VerifiedSubmissionCheckFailure) {
          try { return await settleFailedCheck(store, workspace, baseline, attempt, intent, payload, error, checkGit, signal); }
          catch (recheckError) {
            const issue = failureOf(recheckError);
            failure = ['STALE', 'STALE_GIT_INPUT', 'PROTECTION_LOST'].includes(issue.code) ?
              { ...issue, code: 'STALE_SELECTION' } : issue;
          }
        }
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
          const evidence = typeof latest.evidence === 'object' && latest.evidence ?
            { ...latest.evidence, blockerCode: failure.code, blockerReason: failure.reason } : latest.evidence;
          return store.updateContribution(intent, payload, false, (board, db) => ({ state: 'aborted',
            result: blockedResult(board, db, attempt, intent, { ...latest, evidence }, selection) }));
        }
        return store.updateContribution(intent, payload, false, (board, db) => ({ state: 'aborted',
          result: blockedResult(board, db, attempt, intent, failure, error instanceof ExternalConflict ? error.selection : selection) }));
      } finally { fence?.release(keepFence); }
      const result = receipt.result;
      if (!externalAdvanced && receipt.state === 'succeeded' && result && typeof result === 'object' &&
        'disposition' in result && result.disposition === 'published') {
        try { await workspace.notifyPublished?.(); }
        catch { /* Delivery is durable; an unavailable consumer cannot undo the publication. */ }
      }
      return receipt;
    }
  }
}