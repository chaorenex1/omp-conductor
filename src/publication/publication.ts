import actions from '../../prompts/actions.json';
import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Baseline } from '../baseline/baseline.ts';
import { recordConflicts, recordPublication } from '../collaboration/collaboration.ts';
import { acquireBranchFence, assertSelectionTransaction, branchBusy, isNonTeamViewFragment, refreshSelection, selectContribution,
  selectionRequirements, SelectionCheckCache, SelectionRetryBudget, type BranchFence, type ContributionSelection } from '../collaboration/contributions.ts';
import { contributionObjects, coversPath, overlayTree, relatedPaths, treeDeltas, treeHash, type FileDelta, type Fragment } from '../collaboration/contribution-replay.ts';
import { keepsParentIdentity, mergeTrees, type MergeConflict } from '../collaboration/merge.ts';
import { SubmissionCheckError } from '../collaboration/submission-check.ts';
import { syncConsumers, syncGroup } from '../collaboration/sync.ts';
import { sampleHandoffRealInputs, type RealInputScope } from '../host/real-watch.ts';
import { attemptSuperseded } from '../planning/control.ts';
import type { Assignment, Board, Execution } from '../planning/model.ts';
import { assertWorkNotCancelled, executions, logicalGroup, PlanError, requireActiveAttempt, settlePublishedAttempt, type SharedAssignment } from '../planning/plan.ts';
import { persistExecutionReport } from '../storage/execution-reports.ts';
import { processIdentity } from '../storage/process-identity.ts';
import { confirmRealIndex } from '../storage/real-index.ts';
import type { WorkspaceIntent, WorkspaceReceipt, WorkspaceStore } from '../storage/workspace-store.ts';
import { prepareRevisionDelta } from '../storage/version-store.ts';
import { advanceBranch, confirmStagedRevision, revisionTree, versionChangesSince,
  type PreparedRevision, type RevisionReference } from '../workspace/branch-state.ts';
import { advanceVersionRefs, readVersionRefs, realVersionId, sameVersionRefs, type VersionRefs } from '../storage/version-refs.ts';
import { ContributionError, fragmentHistory, ledgerTransaction, normalizedPaths, verifyRoot, writeState } from '../workspace/checkpoints.ts';
import type { Workspace } from '../workspace/workspace.ts';
import { assertRealPreimages, mainlineSteps, publicationIdentities, recordRealPublication, withPublicationRealIndex,
  type PreparedPublicationIndex, type RealInputSettlement } from './external-input.ts';
import { externalLineage } from './external-lineage.ts';
import { realScanAuthority } from './real-scan-request.ts';
import { guardWorktreePublication, type WorktreePublicationGuard } from './publication-input.ts';
import { assertNoPendingPublication, preparePublication, publicationIssued, publicationPlan, publicationProgress, publicationVersionRefs,
  savePublicationPlan, sealedSourceIds, type Publication, type PublicationPlan, type PublicationSync } from './publication-state.ts';
import { prepareMergedRevision, publicationDeltas, withPublicationVersions, withStagedPublication } from './publication-versions.ts';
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
  if (denied instanceof ContributionError) {
    const { code, message: reason, evidence } = denied;
    const issue = evidence as { paths?: string[]; files?: readonly { path: string }[] } | undefined;
    if (code === 'AUDIT_UNKNOWN' && !issue?.paths && issue?.files) {
      const paths = new Set<string>();
      for (const file of issue.files) {
        paths.add(file.path);
        if (paths.size > 256) return { code, reason, evidence: { paths: [...paths].slice(0, 256), additionalPaths: true } };
      }
      return { code, reason, evidence: { paths: [...paths] } };
    }
    return { code, reason, evidence };
  }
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

async function assertNoNewWriters(workspace: Workspace, attempt: SharedAssignment, seq: number, providerInstance?: string) {
  const expected = { cwd: attempt.cwd!, rootIdentity: attempt.rootIdentity!, generation: attempt.generation!, seq, writableHandles: 0,
    instance: providerInstance };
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
    const active = execution.active;
    if (active && active.attemptId === intent.attemptId) {
      if (!matches(active)) throw new ContributionError('RECOVERY_REQUIRED', 'The live issuing attempt no longer matches the journal authority.');
      return { origin: active, execution, active };
    }
    const origin = execution.history.find(matches);
    if (origin) return { origin, execution };
  }
  throw new ContributionError('RECOVERY_REQUIRED', 'The issuing attempt does not match any retained execution identity.');
}

/** A handoff from a private source root still uses only confirmed shared attribution. */
export function handoffLineage(db: Database, board: Board, from: string, to: string): Fragment[] {
  return mainlineSteps(db, board, from, to).flatMap(step => 'batchId' in step ? step.fragments : externalLineage(step));
}

export function assertHandoffReceiptScope(attempt: SharedAssignment,
  scope: Pick<WorkspaceIntent, 'attemptId' | 'actorSid' | 'runEpoch' | 'authRev' | 'mountGeneration' | 'rootIdentity'>) {
  if (scope.attemptId !== attempt.attemptId || scope.actorSid !== attempt.sid || scope.runEpoch !== attempt.runEpoch ||
      scope.authRev !== attempt.authRev || scope.mountGeneration !== attempt.generation || scope.rootIdentity !== attempt.rootIdentity) {
    throw new ContributionError('STALE_WORKSPACE', 'The handoff key does not belong to this attempt and mount.');
  }
}

type LandedRevision = { refs: VersionRefs; shared?: RevisionReference; real?: RevisionReference; index?: PreparedPublicationIndex };

class LandedRevisionRace extends ContributionError {
  constructor() {
    super('RECOVERY_REQUIRED', 'The real or shared reference changed before the verified handoff could be confirmed.');
  }
}

/** A fresh confirmation may compose disjoint forward history, but cannot authorize another physical write. */
export function proveDisjointPublication(db: Database, original: VersionRefs, current: VersionRefs, files: readonly FileDelta[]) {
  if (sameVersionRefs(original, current)) return;
  const conflict = () => new ContributionError('RECOVERY_REQUIRED',
    'The verified write cannot be reconciled with overlapping or unproven workspace movement.');
  if (original.goalId !== current.goalId || original.baselineTree !== current.baselineTree ||
      original.rootIdentity !== current.rootIdentity) throw conflict();
  for (const kind of ['real', 'shared'] as const) {
    const from = original[kind], to = current[kind];
    const distance = to.seq - from.seq;
    if (!distance && from.revision === to.revision) continue;
    if (distance <= 0 || to.revision === from.revision) throw conflict();
    const physical = (revision: string) => kind === 'real' ? realVersionId(original.baselineTree, revision) : revision;
    const paths = versionChangesSince(db, original, physical(from.revision), physical(to.revision), distance);
    if (paths.some(path => files.some(file => relatedPaths(file.path, path)))) throw conflict();
  }
}

/** Retry by rebuilding and staging a new proof of the same verified effects; never reissue disk operations. */
export async function confirmLandedHandoff<T>(store: WorkspaceStore, baseline: Baseline, plan: PublicationPlan,
  verify: () => void | Promise<void>, confirm: (landed: LandedRevision) => T): Promise<T> {
  const budget = new SelectionRetryBudget();
  const files = plan.recovery!.files;
  for (;;) {
    const { original, refs, authority } = store.read((board, db) => ({
      original: publicationVersionRefs(board, plan), refs: readVersionRefs(db, board), authority: realScanAuthority(board, db),
    }));
    const realParent = realVersionId(baseline.tree, refs.real.revision);
    try {
      return await withPublicationVersions(baseline, refs.goalId, [refs.shared.revision, realParent, plan.treeRef],
        'verify handoff effects', db => {
          const drifted = !sameVersionRefs(original, refs);
          if (drifted && plan.checks.length) throw new ContributionError('RECOVERY_REQUIRED',
            'A checked handoff cannot be confirmed against changed inputs.');
          if (drifted) proveDisjointPublication(db, original, refs, files);
          const source = { kind: 'handoff', id: plan.id };
          function prepare(revision: string, parent: string) {
            return prepareRevisionDelta(db, baseline, revision, publicationDeltas(db, baseline, refs.goalId, parent, files),
              { goalId: refs.goalId, parent, source });
          }
          const realVersion = prepare(realVersionId(baseline.tree, plan.id), realParent);
          const sharedVersion = refs.shared.revision !== original.shared.revision ? prepare(`${plan.id}:landed`, refs.shared.revision) : undefined;
          return withStagedPublication(db, sharedVersion ? [realVersion, sharedVersion] : [realVersion],
            ([real, shared]) => withPublicationRealIndex(baseline, plan.id, authority, false, async index => {
              await verify();
              return confirm({ refs, shared, real, index });
            }));
        });
    } catch (error) {
      if (!(error instanceof LandedRevisionRace || error instanceof Error && 'code' in error && error.code === 'REAL_INPUT_RACE') ||
          !budget.retry()) throw error;
    }
  }
}

/** Only a verified physical window or exact stopped-epoch recovery may project a successful handoff. */
export function settleLandedHandoff(board: Board, db: Database, baseline: Baseline, plan: PublicationPlan, payload: PublicationPayload,
  { refs, shared, real, index }: LandedRevision) {
  const files = plan.recovery!.files;
  if (plan.inFlight !== undefined || files.length !== plan.receipts.length || plan.items.length !== plan.receipts.length) {
    throw new ContributionError('RECOVERY_REQUIRED', 'The handoff does not have a complete verified receipt set.');
  }
  const { origin, execution, active } = handoffIssuer(board, plan);
  const superseded = attemptSuperseded(board, execution, origin);
  let cancelled = false;
  if (active && !superseded && payload.outcome === 'submit') {
    try { assertWorkNotCancelled(board, active); }
    catch (error) {
      if (!(error instanceof PlanError)) throw error;
      cancelled = true;
    }
  }
  const checksSuperseded = active && payload.outcome === 'submit' && selectionRequirements(board, active).some(requirement =>
    requirement.awaitingDefinition || !plan.checks.some(proof => proof.name === requirement.name &&
      (!requirement.definitionDigest || proof.definitionDigest === requirement.definitionDigest)));
  const sealed = active?.state === 'active' && !superseded && !cancelled && !checksSuperseded && payload.outcome === 'submit';
  const binding = { goalRevision: origin.goalRevision, conditionRevisions: origin.conditionRevisions,
    ...(superseded && { issuerSuperseded: true as const }),
    ...(payload.batchId !== undefined && { referencedBatchId: payload.batchId }) };
  const tx = ledgerTransaction(board, db, plan.sourceGroup);
  const point = tx.state.checkpoint!;
  const paths = files.map(file => file.path);
  if (!sameVersionRefs(readVersionRefs(db, board), refs) || index && realScanAuthority(board, db) !== index.authority) {
    throw new LandedRevisionRace();
  }
  const original = publicationVersionRefs(board, plan);
  const previousRev = refs.shared.revision;
  const drifted = previousRev !== original.shared.revision;
  const revision = paths.length ? shared?.revision ?? plan.treeRef : previousRev;
  const publication: Publication = { batchId: plan.id, publishedRev: revision, previousRev, sourceGroup: plan.sourceGroup, paths,
    attemptIds: plan.attemptIds, treeRef: revision, files, fragments: plan.selected, diskReceipts: plan.receipts };
  if (paths.length) {
    if (!index || !real || real.goalId !== refs.goalId || real.revision !== realVersionId(baseline.tree, plan.id) ||
        real.parent !== realVersionId(baseline.tree, refs.real.revision) || drifted !== Boolean(shared) ||
        shared && (shared.goalId !== refs.goalId || shared.parent !== previousRev)) {
      throw new ContributionError('RECOVERY_REQUIRED', 'The physical handoff has no matching prepared index and version proof.');
    }
    confirmStagedRevision(db, real);
    if (shared) confirmStagedRevision(db, shared);
    recordRealPublication(db, board, baseline, publication, refs.real.revision);
    advanceVersionRefs(db, board, refs, { real: plan.id, shared: revision });
    confirmRealIndex(db, board, index.batch, index.digest);
    (board.publications ??= []).push(publication);
  }
  const sourceRev = plan.sourceTreeRef ?? (drifted ? plan.treeRef : revision);
  if (plan.selected.length) advanceBranch(tx, sourceRev, point, plan.remaining, [], sourceRev === revision ? undefined : {
    partial: true,
    // A private root (or a source that missed a disjoint concurrent input) does not prove installation of any later real steps.
    realThrough: tx.state.realThrough,
  });
  if (paths.length || plan.selected.length) recordPublication(board, db, publication);
  (board.sealedBatches ??= []).push({ batchId: plan.id, sourceGroup: plan.sourceGroup, previousRev: plan.expectedMain,
    baseRev: plan.expectedMain, treeRef: revision, sharedRev: revision, realRev: board.workspace!.realRev,
    paths, files, fragments: plan.selected, attemptIds: plan.attemptIds, checks: plan.checks, outcome: payload.outcome, sealed, ...binding,
    producerAttemptId: plan.intent.attemptId, ticketId: origin.id, ticketVersion: origin.version, receiptKey: plan.intent.opKey });
  // Physically issued effects may be verified after revocation, but must not seal stale work.
  if (active && sealed) {
    const sealedExecution = settlePublishedAttempt(board, active, payload.summary, payload.evidence, plan.id);
    persistExecutionReport(db, board, sealedExecution, sealedExecution.history.at(-1)!);
  }
  plan.state = 'published';
  plan.settlementRev = revision;
  plan.verified = true;
  delete plan.failure;
  return { disposition: paths.length ? 'published' : 'no_change', outcome: payload.outcome, batchId: plan.id,
    mainRev: revision, publishedRev: revision, treeRef: revision, previousRev, paths, attemptIds: plan.attemptIds,
    selectedIds: plan.selected.map(fragment => fragment.id), sealed, checks: plan.checks, ...binding,
    ...(!active && { issuerRetired: true }),
    ...(cancelled && { issuerCancelled: true }),
    ...(checksSuperseded && { checksSuperseded: true }),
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

type SampleHandoff = (scope: RealInputScope) => Promise<RealInputSettlement>;

function boundedScope(paths: Iterable<string | { path: string }>): RealInputScope {
  const unique = new Set<string>();
  let bytes = 0;
  for (const value of paths) {
    const path = typeof value === 'string' ? value : value.path;
    if (unique.has(path)) continue;
    unique.add(path);
    bytes += Buffer.byteLength(path);
    if (unique.size > 256 || bytes > 64 * 1024) return {}; // Request an enumeration, not a large path transfer.
  }
  return { paths: [...unique] };
}

function* draftPaths(fragments: readonly Fragment[], attemptId: string, selected?: readonly string[], scope?: readonly string[]) {
  const ids = selected && new Set(selected);
  for (const fragment of fragments) {
    if (fragment.attemptId !== attemptId || (ids ? !ids.has(fragment.id) :
      scope && !fragment.files.some(file => scope.some(path => coversPath(path, file.path))))) continue;
    for (const file of fragment.files) yield file.path;
  }
}

function applyHandoff(store: WorkspaceStore, workspace: Workspace, baseline: Baseline, attempt: SharedAssignment,
  intent: WorkspaceIntent, payload: PublicationPayload, selection: ContributionSelection, fence: BranchFence,
  sample: SampleHandoff, signal?: AbortSignal) {
  return withPublicationVersions(baseline, intent.goalId, [selection.main, selection.head], 'prepare handoff',
    db => applyPinnedHandoff(store, workspace, baseline, attempt, intent, payload, selection, fence, sample, db, signal));
}

async function applyPinnedHandoff(store: WorkspaceStore, workspace: Workspace, baseline: Baseline, attempt: SharedAssignment,
  intent: WorkspaceIntent, payload: PublicationPayload, selection: ContributionSelection, fence: BranchFence,
  sample: SampleHandoff, versionDb: Database, signal?: AbortSignal) {
  const seq = fence.checkpoint!.seq;
  const providerInstance = await assertNoNewWriters(workspace, attempt, seq);
  signal?.throwIfAborted();
  const checks = [selection.check, ...selection.additionalChecks ?? []].filter(check => check !== undefined);
  const refs = selection.versionRefs;
  const assertSource = (board: Board, db: Database, verified?: VersionRefs) => {
    const binding = verified ? { ...selection, main: verified.shared.revision, versionRefs: verified } : selection;
    assertSelectionTransaction(board, db, attempt, binding, fence.token, !!verified);
  };
  const { selected, remaining, incoming } = store.read((board, db) => {
    assertNoPendingPublication(board);
    const claim = requireActiveAttempt(board, attempt, intent.actorSid, true);
    assertWorkNotCancelled(board, claim);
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
    const incoming = selection.head !== selection.main && selected.length
      ? handoffLineage(db, board, logicalGroup(board, attempt.group).syncedRev, selection.main) : undefined;
    return { selected, remaining, incoming };
  });
  const main = revisionTree(versionDb, baseline, selection.main, refs.goalId);
  const source = selection.head === selection.main ? main : revisionTree(versionDb, baseline, selection.head, refs.goalId);
  const checkedView = overlayTree(baseline.entries, selection.changes, source);
  // A V0-relative snapshot can omit a restoration to V0 bytes. The
  // source-relative replay still carries that edit and its live identity.
  const candidate = selection.head === baseline.tree ? checkedView :
    overlayTree([...source.values()], selection.proof.changes, source);
  if (treeHash(checkedView) !== selection.proof.candidateTree || treeDeltas(checkedView, candidate).length) {
    throw new ContributionError('STALE_SELECTION', 'The immutable candidate no longer matches its checked tree.');
  }
  const objects = contributionObjects(baseline.root);
  const authorizes = (fragment: Fragment) => fragment.attemptId === attempt.attemptId && fragment.ticketId === attempt.id &&
    fragment.member === attempt.member && fragment.specRev === attempt.version;
  const sourcePaths = new Set<string>();
  const proved = mergeTrees(source, candidate, source, objects, { ours: selected, authorize: authorizes, mappingPaths: sourcePaths });
  if (proved.conflicts.length || treeDeltas(candidate, proved.tree).length) throw new ContributionError('AUDIT_UNKNOWN',
    'The selected draft authors did not reproduce the checked source result.', { conflicts: proved.conflicts });
  const targetPaths = source === main ? sourcePaths : new Set<string>();
  const merged = source === main ? proved : selected.length ? mergeTrees(source, proved.tree, main, objects, {
    ours: selected, theirs: incoming,
    authorize: (fragment, write) => authorizes(fragment) && keepsParentIdentity(write), mappingPaths: targetPaths,
  }) : { files: [], tree: main, conflicts: [] };
  if (merged.conflicts.length) throw new ContributionError('MERGE_CONFLICT', 'The selected drafts cannot be applied without losing other work.',
    { paths: [...new Set(merged.conflicts.flatMap(conflict => conflict.paths))], conflicts: merged.conflicts });
  const { files, tree: target } = merged;
  const affected = (path: string) => !path || files.some(file => relatedPaths(file.path, path));
  if (payload.outcome === 'ready') assertAttributedDrafts(remaining, files.length ? affected : undefined);
  const candidateTree = checks.length && (source === main ? selection.proof.candidateTree : treeHash(target));
  if (checks.some(check => check.candidateTree !== candidateTree)) {
    throw new ContributionError('STALE_SELECTION', 'The check did not cover the merged worktree result.');
  }
  const sourceCandidate = selected.length && source !== main ? proved.tree : undefined;
  const id = crypto.randomUUID();
  let guard: WorktreePublicationGuard | undefined;
  let prepared = false;
  let settled = false;
  const validateReservation = (board: Board) => {
    if (observation && (board.publicationReservationVersion ?? 0) !== observation.reservationVersion) {
      throw new ContributionError('STALE_REAL_INPUT', 'The worktree reservation generation changed after input verification.');
    }
  };
  const update = (authorize: boolean, change: (board: Board, db: Database, plan: PublicationPlan) =>
    { state: 'succeeded' | 'aborted'; result: unknown } | void) => store.updateContribution(intent, payload, authorize, (board, db) => {
      if (board.publicationPending?.batchId !== id) {
        throw new ContributionError('RECOVERY_REQUIRED', 'The handoff no longer owns its worktree reservation.');
      }
      const plan = publicationPlan(db, intent.goalId, id);
      const result = change(board, db, plan);
      savePublicationPlan(board, db, plan);
      return result ?? { result: publicationProgress(plan) };
    });
  // Checks can read the whole candidate. Otherwise only the merged write set
  // and the ancestor coverage verified by the sampler can gate this handoff.
  const observation = checks.length || files.length
    ? await sample(checks.length ? {} : boundedScope(files)) : undefined;
  signal?.throwIfAborted();
  const identities = observation && store.read((board, db) => {
    assertNoPendingPublication(board);
    assertSource(board, db);
    validateReservation(board);
    const affects = (path: string) => checks.length > 0 || affected(path);
    const issues = observation.issues.filter(issue => !issue.excluded && affects(issue.path));
    const deferred = observation.deferred.filter(affects);
    if (issues.length || deferred.length) throw new ContributionError('UNCONFIRMED_REAL_INPUT',
      'The handoff worktree input could not be verified on every affected path.', { issues, deferred });
    assertRealPreimages(db, board, baseline, files);
    return publicationIdentities(db, board, files);
  });
  // A settled watermark is not a proof of what is currently on disk. Protect
  // and rehash physical preimages and bind the exact ancestor identities.
  const disk = files.length ? await protectDisk(baseline, files, { identities }) : undefined;
  try {
    signal?.throwIfAborted();
    const initial: PublicationPlan = { kind: 'handoff', id, intent, sourceGroup: attempt.group,
      executor: { pid: process.pid, providerInstance, identity: processIdentity(process.pid) }, expectedMain: selection.main,
      checkpointId: selection.checkpointId, workRev: selection.workRev, durableSeq: selection.durableSeq, fenceToken: fence.token,
      attemptIds: [...new Set([attempt.attemptId, ...selection.authors.map(author => author.attemptId)])],
      selected, remaining, checks, treeRef: disk ? id : selection.main,
      sourceHead: selection.head, sourceTreeRef: sourceCandidate && `${id}:source`,
      items: disk?.items ?? [], receipts: [], state: 'prepared', realRev: refs.real.revision, versionRefs: refs,
      recovery: { files, authorities: selection.authors } };
    const versions: PreparedRevision[] = [];
    const origin = { kind: 'handoff', id };
    if (sourceCandidate) {
      versions.push(prepareMergedRevision(versionDb, baseline, initial.sourceTreeRef!, source, sourceCandidate,
        { goalId: refs.goalId, parent: selection.head, source: origin }, signal, sourcePaths));
    }
    if (disk) {
      versions.push(prepareMergedRevision(versionDb, baseline, id, main, target,
        { goalId: refs.goalId, parent: selection.main, source: origin }, signal, targetPaths));
    }
    const opened = await withStagedPublication(versionDb, versions, staged => {
      const receipt = store.updateContribution(intent, payload, true, (board, db) => {
        assertWorkNotCancelled(board, attempt);
        assertSource(board, db);
        validateReservation(board);
        for (const ref of staged) confirmStagedRevision(db, ref);
        preparePublication(board, db, initial);
        if (disk) return { result: publicationProgress(initial) };
        const result = settleLandedHandoff(board, db, baseline, initial, payload, { refs });
        savePublicationPlan(board, db, initial);
        return { state: 'succeeded', result };
      });
      prepared = !!disk && receipt.state === 'pending';
      return receipt;
    }, signal);
    if (!disk || !prepared) return opened;
    const marker = guardWorktreePublication(baseline, { batchId: id, goalId: intent.goalId, rootIdentity: baseline.rootIdentity,
      runEpoch: intent.runEpoch, scope: baseline.repository.scope }, previous => store.read((_board, db) => {
      const state = publicationPlan(db, intent.goalId, previous).state;
      return state === 'aborted' || state === 'published' || state === 'aborted_partial';
    }));
    guard = marker;
    for (const item of disk.items) {
      signal?.throwIfAborted();
      marker.assertHeld();
      const recorded = await disk.apply(item.index, witness => update(false, (_board, _db, plan) => {
        if (plan.inFlight !== witness.index) throw new ContributionError('RECOVERY_REQUIRED', 'The disk witness is not for the issued handoff item.');
        plan.recovery!.witness = witness;
      }), precondition => {
        marker.assertHeld();
        update(true, (board, db, plan) => {
          assertWorkNotCancelled(board, attempt);
          assertSource(board, db);
          if (plan.inFlight !== undefined || item.index !== plan.receipts.length) throw new ContributionError('RECOVERY_REQUIRED',
            'The next handoff operation is not established by the preceding receipts.');
          plan.state = 'applying';
          plan.inFlight = item.index;
          plan.recovery!.precondition = precondition;
        });
      }, { signal, confirmWriters: () => assertNoNewWriters(workspace, attempt, seq, providerInstance) });
      update(false, (_board, _db, plan) => {
        if (plan.inFlight !== recorded.index || recorded.path !== item.path) throw new ContributionError('RECOVERY_REQUIRED',
          'The disk receipt is not for the issued handoff item.');
        plan.receipts.push(recorded);
        delete plan.inFlight;
        delete plan.recovery!.witness;
        delete plan.recovery!.precondition;
      });
    }
    const receipt = await confirmLandedHandoff(store, baseline, initial, async () => {
      await assertNoNewWriters(workspace, attempt, seq, providerInstance);
      marker.assertHeld();
      disk.verify();
    }, landed => store.updateContribution(intent, payload, false, (board, db) => {
      if (!sameVersionRefs(readVersionRefs(db, board), landed.refs)) throw new LandedRevisionRace();
      assertSource(board, db, landed.refs);
      if (board.publicationPending?.batchId !== id) {
        throw new ContributionError('RECOVERY_REQUIRED', 'The verified handoff no longer owns its worktree reservation.');
      }
      const plan = publicationPlan(db, intent.goalId, id);
      const result = settleLandedHandoff(board, db, baseline, plan, payload, landed);
      savePublicationPlan(board, db, plan);
      return { state: 'succeeded', result };
    }));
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
    settled = receipt.state !== 'pending';
    return receipt;
  } finally {
    try { if (settled) guard?.release(); }
    finally { await disk?.close(); }
  }
}

const publicationSyncs = new WeakMap<WorkspaceStore, Map<string, Promise<WorkspaceReceipt>>>();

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
  const live = ({ closed, workspace: current }: Board) => !closed && current?.goalId === receipt.goalId &&
    current.runEpoch === receipt.runEpoch && !current.recovery;
  if (!live(store.view())) return receipt;
  let flights = publicationSyncs.get(store);
  if (!flights) publicationSyncs.set(store, flights = new Map());
  const key = JSON.stringify([receipt.goalId, receipt.runEpoch, receipt.actorSid, receipt.attemptId, receipt.opKey]);
  const pending = flights.get(key);
  if (pending) return pending;
  const synchronize = Promise.resolve().then(async () => {
    let synchronization: PublicationSync;
    try {
      if (workspace.notifyPublished) await workspace.notifyPublished();
      else await syncConsumers(store, workspace, { waitForSafePoint: false });
      synchronization = { status: 'synchronized' };
    } catch (error) {
      const { code, reason } = failureOf(error);
      synchronization = { status: 'failed', code: code === 'PUBLICATION_FAILED' ? 'SYNC_FAILED' : code, reason };
    }
    return live(store.view()) ? store.recordPublicationSync(receipt, synchronization) : receipt;
  });
  flights.set(key, synchronize);
  try { return await synchronize; }
  finally { flights.delete(key); }
}

/** The caller authenticates and drains. Only the creator of the durable key starts a handoff. */
export async function publishContribution(store: WorkspaceStore, workspace: Workspace, attempt: SharedAssignment,
  intent: WorkspaceIntent, payload: PublicationPayload, signal?: AbortSignal): Promise<WorkspaceReceipt> {
  assertHandoffReceiptScope(attempt, intent);
  const { created, receipt: original } = store.beginIntent(intent, payload);
  if (!created) {
    assertHandoffReceiptScope(attempt, original);
    return resumePublicationSync(store, workspace, original);
  }
  const baseline = store.baseline();
  const budget = new SelectionRetryBudget();
  const checkCache = new SelectionCheckCache();
  let selection: ContributionSelection | undefined;
  let pinned = payload.batchId === undefined ? payload.changeIds : [];
  const sample: SampleHandoff = scope => workspace.sampleRealInputs
    ? workspace.sampleRealInputs({ ...scope, intent }, signal)
    : sampleHandoffRealInputs(store, { ...scope, expert: { attempt, intent }, signal });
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
      let board = store.view();
      assertWorkNotCancelled(board, attempt);
      assertNoPendingPublication(board);
      const requestedPaths = payload.paths?.length ? normalizedPaths(payload.paths) : payload.paths;
      const scope = store.read((current, db) => {
        const checks = current.requiredChecks?.some(check => (!check.ticketId || check.ticketId === attempt.id) &&
          (check.ticketVersion === undefined || check.ticketVersion === attempt.version));
        if (checks || pinned?.length === 0 || requestedPaths?.length === 0) return {};
        const source = ledgerTransaction(current, db, attempt.group);
        return source.state.issue ? {} : boundedScope(draftPaths(fragmentHistory(source), attempt.attemptId, pinned, requestedPaths));
      });
      // An empty claim is not evidence of a clean branch or worktree. Observe
      // the real inputs before auditing the no-file handoff.
      await sample(scope.paths?.length ? scope : {});
      board = store.view();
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
      receipt = await applyHandoff(store, workspace, baseline, attempt, intent, payload, selection, fence, sample, signal);
      retainFence = receipt.state === 'pending';
    } catch (error) {
      const previous = store.receipt(intent, intent.attemptId, intent.opKey);
      if (previous?.state === 'succeeded' || previous?.state === 'aborted') throw error;
      if (error instanceof SubmissionCheckError) {
        return store.updateContribution(intent, payload, false, () => ({ state: 'aborted',
          result: { disposition: 'blocked', code: error.code, reason: error.message, nextActions: [actions.inspectBlocker] } }));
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
        // Only the scoped projection may expose conflict references and authors.
        const details = evidence?.conflicts ? { ...failure, evidence: { paths: [...new Set(conflicts.flatMap(conflict => conflict.paths))] } } : failure;
        return { state: 'aborted', result: { ...details, conflicts, mainRev: board.workspace!.head, disposition: 'blocked',
          nextActions: [failure.code === 'RECOVERY_REQUIRED' ? actions.reconcile : actions.inspectBlocker] } };
      });
    } finally { fence?.release(retainFence); }
    return resumePublicationSync(store, workspace, receipt);
  }
}
