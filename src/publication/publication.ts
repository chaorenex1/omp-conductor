import type { Database } from 'bun:sqlite';
import type { Baseline } from '../baseline/baseline.ts';
import { relatedPaths, type FileDelta, type Fragment } from '../collaboration/contribution-replay.ts';
import { attemptSuperseded } from '../planning/control.ts';
import type { Assignment, Board, Execution } from '../planning/model.ts';
import { assertWorkNotCancelled, executions, PlanError, settlePublishedAttempt, type SharedAssignment } from '../planning/plan.ts';
import { persistExecutionReport } from '../storage/execution-reports.ts';
import { confirmRealIndex } from '../storage/real-index.ts';
import type { WorkspaceStore } from '../storage/workspace-store.ts';
import { prepareRevisionDelta } from '../storage/version-store.ts';
import { advanceBranch, confirmStagedRevision, versionChangesSince, type RevisionReference } from '../workspace/branch-state.ts';
import { advanceVersionRefs, readVersionRefs, realVersionId, sameVersionRefs, type VersionRefs } from '../storage/version-refs.ts';
import { ContributionError, ledgerTransaction } from '../workspace/checkpoints.ts';
import { mainlineSteps, recordRealPublication, withPublicationRealIndex, type PreparedPublicationIndex } from './external-input.ts';
import { externalLineage } from './external-lineage.ts';
import { realScanAuthority } from './real-scan-request.ts';
import { publicationVersionRefs, type Publication, type PublicationPlan, type PublicationSync } from './publication-state.ts';
import { publicationDeltas, withPublicationVersions, withStagedPublication } from './publication-versions.ts';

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

/** Authority retained only for original legacy publication journals. */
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
  const files = plan.recovery!.files;
  for (let retries = 0;; retries++) {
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
            ([real, shared]) => withPublicationRealIndex(baseline, plan.intent.goalId, plan.id, authority, false, async index => {
              await verify();
              return confirm({ refs, shared, real, index });
            }));
        });
    } catch (error) {
      if (!(error instanceof LandedRevisionRace || error instanceof Error && 'code' in error && error.code === 'REAL_INPUT_RACE') ||
          retries === 3) throw error;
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
  const checksSuperseded = active && payload.outcome === 'submit' && board.requiredChecks?.some(requirement =>
    (!requirement.ticketId || requirement.ticketId === active.id) &&
    (requirement.ticketVersion === undefined || requirement.ticketVersion === active.version) &&
    (requirement.awaitingDefinition || !plan.checks.some(proof => proof.name === requirement.name &&
      (!requirement.definitionDigest || proof.definitionDigest === requirement.definitionDigest))));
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

