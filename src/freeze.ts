import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assertGroupsComplete, inputStage } from './agreements.ts';
import { fileMode } from './baseline-files.ts';
import { digest, fold } from './baseline-git.ts';
import type { Baseline } from './baseline.ts';
import { revisionTree } from './branch-state.ts';
import { ContributionError, fragmentHistory, ledgerTransaction, unfinished } from './checkpoints.ts';
import { contributionObjects, overlayTree, portableDelta, provenSpans, treeDeltas, treeHash,
  type ContributionObjects, type FileDelta, type Tree, type TreeEntry } from './contribution-replay.ts';
import { assertControlFinishable, excludedAlternative, recordQualityFailure } from './control.ts';
import type { DeliveryEntry } from './delivery-git.ts';
import { externalFiles, ExternalOwnership, mainlineSteps, type ExternalInput, type ExternalUserImage } from './external-input.ts';
import { freezeControlFingerprint, freezeVerificationCurrent } from './freeze-binding.ts';
import { buildGitCandidate, gitFreezeBinding, readGitFreezeInput, type GitCandidate, type GitFreezeInput } from './freeze-git.ts';
import { requiredGroupCandidateChecks } from './group-checks.ts';
import type { Board, Ticket } from './model.ts';
import { assertPlanFinishable, closeAttempt, pinPlanReview, planTicket, PlanError, refreshPlan, requireActiveAttempt, settlePlanReview,
  type MilestoneRef, type PlanBlocker, type SharedAssignment } from './plan.ts';
import { assertNoPendingPublication, assertWorktreePublicationClear, type Publication } from './publication.ts';
import { assertPublicationRepairsComplete, verifyRecoveryPublication } from './publication-recovery.ts';
import { publicationPlan } from './publication-state.ts';
import { protectDisk, type DiskReceipt } from './protected-disk.ts';
import { runSubmissionChecks, submissionCheckDefinition, SubmissionCheckError, type SubmissionCheckProof } from './submission-check.ts';
import type { Workspace, WorkspaceStatus } from './workspace.ts';
import type { WorkspaceLease, WorkspaceState, WorkspaceStore } from './workspace-store.ts';

export type FreezeRequest = {
  message: string; reviewTicketId?: string; reviewChecks?: readonly { criterion: string; check: string }[]; signal?: AbortSignal;
  selection?: { entries: DeliveryEntry[]; approval?: string };
};
export interface FreezeBinding {
  parent: string;
  parentTree: string;
  indexFingerprint: string | null;
  indexIdentity: string | null;
  indexVersion: string | null;
  workFingerprint: string;
  gitMetadata: string;
  targetRef: string;
  mainRev: string;
  goalRev: number;
  feedbackHigh: number;
  controlFingerprint?: string;
  auditSeq: string;
  inputRevs: { groupId: string; mainRev: string; workRev: number; planRev: number }[];
  tree: string;
}
type VerifiedRun = { check: string; exitCode: number; action: string; cwdIdentity: string; evidenceRef: string; attemptId: string };
type ReviewCommand = { criterion: string; check: string; digest: string };
type RepairOwner = { ticketId: string; attemptId: string; version: number };
type CandidateRequirement = { subjectId: string; criterion: string; check?: { name: string; digest: string }; owners: RepairOwner[] };
interface FreezeReview {
  ticketId: string;
  snapshotId: string;
  bindingId: string;
  criteria: string[];
  commands: ReviewCommand[];
  owners: Record<string, RepairOwner[]>;
  checks: VerifiedRun[];
  result?: { outcome: 'pass' | 'reject' | 'blocked'; evaluator: string; attemptId: string; evidence: string[];
    criteria?: { criterion: string; check: string; expected: 'exit:0'; observed: string; verdict: 'pass' | 'reject'; evidence: string[] }[] };
}
export interface FreezeRecord {
  id: string;
  epoch: number;
  state: 'freezing' | 'verifying' | 'verified' | 'blocked';
  message: string;
  startingCommit?: string;
  binding?: FreezeBinding;
  summary?: Omit<GitCandidate, 'checkout' | 'equivalent' | 'tree'>;
  checks?: SubmissionCheckProof[];
  review?: FreezeReview;
  failure?: { code: string; reason: string; blockers?: PlanBlocker[]; path?: string; nextAction?: string;
    approval?: string; ranges?: readonly unknown[];
    check?: { name: string; tree: string; rootIdentity: string; exitCode: number; owners: RepairOwner[]; finding: 'quality' | 'user-input' | 'needs-diagnosis' } };
  changes?: TreeEntry[];
}

export function freezeStatus(board: Board) {
  const freeze = board.freeze;
  if (!freeze) return { state: 'not_started' as const };
  const { id, binding, summary, checks, review, failure, message, startingCommit } = freeze;
  const delivery = board.delivery;
  const delivered = !!delivery && delivery.state !== 'pending' && delivery.freezeId === id && board.closed &&
    freeze.state === 'verified' && binding?.parent === delivery.parent && binding.tree === delivery.tree;
  const state = freeze.state === 'verified' && !delivered && !freezeVerificationCurrent(board) ? 'stale' : freeze.state;
  return { id, state: state as FreezeRecord['state'] | 'stale', message, startingCommit, targetRef: binding?.targetRef ?? board.workspace?.targetRef,
    binding, ...summary, checks, failure: state === 'stale' ? {
      code: 'STALE_FREEZE', reason: 'The plan, feedback or workspace inputs changed; the recorded check is historical.',
      nextAction: 'Verify a new candidate against the current inputs.',
    } : failure, commitId: delivered ? delivery.commit : null,
    ...(state === 'verified' && summary ? { disposition: summary.paths.length ? 'candidate_verified' : 'no_change' } : {}),
    review: review && { ticketId: review.ticketId, snapshotId: review.snapshotId, criteria: review.criteria, checks: review.commands,
      result: reviewMatches(review, binding) ? review.result : undefined },
    delivered };
}

function reviewMatches(review: FreezeReview | undefined, binding: FreezeBinding | undefined) {
  return !!review && !!binding && review.bindingId === digest(JSON.stringify(binding));
}

function proofError(reason: string, evidence?: unknown): never {
  throw new ContributionError('AUDIT_UNKNOWN', reason, evidence);
}

const receiptImage = (entry: FileDelta['before']) => entry && `${entry.mode}:${entry.size}:${entry.object ?? ''}`;

function verifyBatch(db: Database, baseline: Baseline, board: Board, batch: Publication, parent: string, main: Tree) {
  if (batch.previousRev !== parent || batch.treeRef !== batch.publishedRev || batch.publishedRev === parent || !batch.files.length) {
    proofError(`Publication ${batch.batchId} is not a contiguous nonempty batch.`);
  }
  const plan = publicationPlan(db, board.workspace!.goalId, batch.batchId);
  if (plan.state !== 'published' || !plan.verified || plan.inFlight !== undefined || plan.expectedMain !== parent ||
      plan.treeRef !== batch.treeRef || plan.sourceGroup !== batch.sourceGroup || !isDeepStrictEqual(plan.attemptIds, batch.attemptIds) ||
      !isDeepStrictEqual(plan.selected, batch.fragments) || !isDeepStrictEqual(plan.receipts, batch.diskReceipts) ||
      plan.items.length !== plan.receipts.length) {
    proofError(`Publication ${batch.batchId} is missing a settled, bound write receipt.`);
  }
  const next = revisionTree(db, baseline, batch.treeRef);
  if (treeHash(overlayTree(baseline.entries, plan.nextTree)) !== treeHash(next)) {
    proofError(`Publication ${batch.batchId} has different planned and durable revision content.`);
  }
  const deltas = treeDeltas(main, next);
  const known = new Map(deltas.map(file => [file.path, file]));
  if (batch.files.length !== known.size || batch.paths.length !== known.size || new Set(batch.paths).size !== known.size ||
      batch.paths.some(path => !known.has(path)) || plan.receipts.length !== known.size) {
    proofError(`Publication ${batch.batchId} does not account for the revision's exact paths.`);
  }
  const seen = new Set<string>();
  for (const file of batch.files) {
    const delta = known.get(file.path);
    if (!delta || seen.has(file.path) || receiptImage(delta.before) !== receiptImage(file.before) ||
      receiptImage(delta.after) !== receiptImage(file.after)) proofError(`Publication ${batch.batchId} has a mismatched content delta.`);
    seen.add(file.path);
  }
  seen.clear();
  for (const [n, receipt] of plan.receipts.entries()) {
    const item = plan.items[n];
    const delta = known.get(receipt.path);
    if (!item || !delta || seen.has(receipt.path) || receipt.index !== n || item.path !== receipt.path ||
      receipt.beforeFingerprint !== receiptImage(delta.before) || receipt.afterFingerprint !== receiptImage(delta.after) ||
      receipt.beforeIdentity !== item.beforeIdentity || receipt.parentPath !== item.parentPath ||
      (item.parentIdentity !== null && item.parentIdentity !== receipt.parentIdentity) ||
      (!!delta.after !== !!receipt.afterIdentity) || !receipt.parentIdentity) {
      proofError(`Publication ${batch.batchId} has a mismatched physical receipt.`);
    }
    seen.add(receipt.path);
  }
  return next;
}

function verifyExternal(baseline: Baseline, step: ExternalInput, v0: Tree, previous: Tree, next: Tree, objects: ContributionObjects,
  physical: ReadonlyMap<string, DiskReceipt>, tracked: ReadonlySet<string>, recovered: readonly FileDelta[]) {
  const known = new Map(treeDeltas(previous, next).map(file => [file.path, file]));
  for (const file of recovered) known.delete(file.path);
  const oidLength = baseline.repository.objectFormat === 'sha1' ? 40 : 64;
  if (!known.size || step.files.length !== known.size || Object.keys(step.identities).length !== known.size ||
      !step.observedByGroup || step.observed?.head?.length !== oidLength || !/^[a-f\d]+$/.test(step.observed.head) ||
      (step.observed.index !== null && (typeof step.observed.index !== 'string' || !step.observed.index))) {
    proofError(`External revision ${step.revision} is missing its scoped Git observation.`);
  }
  for (const file of step.files) {
    const { path, before, after, spans } = file;
    const expected = known.get(path);
    const receipt = physical.get(path);
    const identity = receipt ? receipt.afterIdentity : baseline.diskIdentities?.[path];
    const prior = previous.get(path);
    const saved = next.get(path);
    const boundId = before?.fileId;
    const initial = v0.get(path);
    // A sparse revision can elide V0's original image in either direction. Only that same
    // physically verified original can omit its virtual ID; any actual binding must agree.
    const sameOriginal = !!identity && identity === baseline.diskIdentities?.[path] && !!initial;
    const priorMatches = prior?.fileId === boundId || (prior?.fileId === undefined && sameOriginal &&
      receiptImage(prior ?? null) === receiptImage(initial) && saved?.baseFileId === boundId && after?.baseFileId === boundId);
    const savedMatches = saved?.fileId === boundId || (saved?.fileId === undefined && sameOriginal &&
      receiptImage(saved ?? null) === receiptImage(initial) && prior?.fileId === boundId);
    if (!expected || !before?.object || !after?.object || before.mode !== after.mode ||
        (before.mode !== fileMode && before.mode !== 0o100755) || before.object === after.object || !tracked.has(fold(path)) ||
        !priorMatches || !savedMatches || after.fileId !== boundId ||
        receiptImage(expected.before) !== receiptImage(before) || receiptImage(expected.after) !== receiptImage(after) ||
        !identity || !Object.hasOwn(step.identities, path) || step.identities[path] !== identity) {
      proofError(`External revision ${step.revision} does not prove an edit to the original object at ${path}.`, { path });
    }
    const prev = objects.read(before);
    const observed = objects.read(after);
    if (!spans?.length || !provenSpans(prev, observed, spans)) {
      proofError(`External revision ${step.revision} does not prove the observed text changes at ${path}.`, { path });
    }
    known.delete(path);
  }
}

/** Rebuild the owned delta without replaying a single original worktree write. */
export function teamProof(board: Board, db: Database, baseline: Baseline) {
  const original = overlayTree(baseline.entries, []);
  let main = original;
  let rev = baseline.tree;
  const external = new Set(board.externalInputs?.flatMap(step => externalFiles(step).map(file => file.path)));
  const objects = external.size ? contributionObjects(baseline.root) : undefined;
  const ownership = objects && new ExternalOwnership(new Map([...original].filter(([path]) => external.has(path))), objects);
  const tracked = objects && new Set(baseline.headTree.entries.map(entry => fold(entry.path)));
  const physical = new Map<string, DiskReceipt>();
  const attempts = new Set<string>();
  const steps = mainlineSteps(board, baseline.tree, board.workspace!.head!);
  if (steps.length !== (board.publications?.length ?? 0) + (board.externalInputs?.length ?? 0)) {
    proofError('The freeze ledger has revisions outside the verified mainline chain.');
  }
  for (const step of steps) {
    if ('batchId' in step) {
      const next = verifyBatch(db, baseline, board, step, rev, main);
      ownership?.publish(step.files.filter(file => external.has(file.path)));
      main = next;
      rev = step.publishedRev;
      for (const receipt of step.diskReceipts) physical.set(receipt.path, receipt);
      for (const id of step.attemptIds) attempts.add(id);
    } else {
      if (step.previousRev !== rev || step.revision === rev) proofError('External observations are not in mainline order.');
      const next = revisionTree(db, baseline, step.revision);
      const recovered = step.recovery && verifyRecoveryPublication(db, board, step, main, next);
      if (recovered) {
        ownership?.publish(recovered.files.filter(file => external.has(file.path)));
        for (const receipt of recovered.diskReceipts) physical.set(receipt.path, receipt);
        for (const id of recovered.attemptIds) attempts.add(id);
      }
      const files = externalFiles(step);
      if (files.length || !recovered) {
        if (!objects || !ownership || !tracked) proofError('External revision is missing file ownership evidence.');
        verifyExternal(baseline, { ...step, files }, original, main, next, objects, physical, tracked, recovered?.files ?? []);
        ownership.adopt(files);
      }
      main = next;
      rev = step.revision;
    }
  }
  if (rev !== board.workspace?.head) proofError('The published ledger does not reach the current mainline.');
  const projection = ownership ? new Map(main) : main;
  const userImages = new Map<string, ExternalUserImage>();
  for (const path of external) {
    const clean = ownership!.team.get(path);
    if (clean) projection.set(path, clean);
    else projection.delete(path);
    const userImage = ownership!.userImage(path);
    if (userImage) userImages.set(path, userImage);
  }
  const files = treeDeltas(original, projection);
  for (const file of files) if (!physical.has(file.path)) proofError(`No physical publication evidence for ${file.path}.`);
  return { main, files, physical, userImages, externalPaths: [...userImages.keys()], attempts: [...attempts] };
}

function reviewInputs(board: Board, review: Ticket) {
  const forDispatch: MilestoneRef[] = [];
  const declared = [...review.inputs ?? [], ...review.edges?.filter(ref => ref.kind === 'start') ?? []];
  const pin = (ref: MilestoneRef) => {
    const current = inputStage(board, review.groupId!, ref);
    if (!current) throw new PlanError(`The required review input ${ref.ticketId}${ref.output ? `/${ref.output}` : ''} is no longer current.`);
    return current;
  };
  for (const ref of declared) forDispatch.push(pin(ref));
  const all = [...forDispatch, ...review.depends.map(ticketId => pin({ ticketId }))];
  return { forDispatch, all };
}

function audit(board: Board, db: Database, reviewTicketId?: string, final = false) {
  assertNoPendingPublication(board);
  assertControlFinishable(board);
  assertPublicationRepairsComplete(board);
  const review = board.tickets.find(ticket => ticket.id === reviewTicketId);
  const pinnedInputs = review && reviewInputs(board, review);
  const active = board.tickets.find(ticket => ticket.active && (final || ticket.id !== reviewTicketId));
  if (active) throw new ContributionError('WRITERS_PENDING', `Attempt ${active.id} is still ${active.active!.state}; wait for confirmed settlement.`);
  const inputRevs: FreezeBinding['inputRevs'] = [];
  const native = new Map<string, { cwd: string; rootIdentity: string; generation: number; seq: number }>();
  const ledger = [];
  for (const group of board.groups ?? []) {
    const tx = ledgerTransaction(board, db, group.groupId);
    const { state, epoch } = tx;
    if (state.fence || state.issue || unfinished(tx).length) {
      throw new ContributionError('WRITERS_PENDING', `Group ${group.groupId} still has a fence, unsettled work, or an unknown write.`);
    }
    const drafts = fragmentHistory(tx).filter(item => item.status !== 'generated');
    if (drafts.length) throw new ContributionError('UNRESOLVED_DRAFTS', `Group ${group.groupId} has ${drafts.length} unsettled draft(s).`);
    if (group.view?.epoch === epoch) native.set(group.groupId, { cwd: group.view.cwd, rootIdentity: group.view.rootIdentity,
      generation: group.view.generation, seq: state.checkpoint?.seq ?? 0 });
    inputRevs.push({ groupId: group.groupId, mainRev: group.syncedRev, workRev: group.workRev, planRev: group.planRev });
    const groupState = group.groupId === review?.groupId && (group.state === 'active' || group.state === 'planning') ? 'review-ready' : group.state;
    ledger.push([group.groupId, groupState, group.charterRev, group.head, group.mountGeneration, state.checkpoint?.id, state.checkpoint?.seq]);
  }
  if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_collab_disputes'").get() &&
      db.query("SELECT 1 FROM workspace_collab_disputes WHERE goal_id=? AND status='open' LIMIT 1").get(board.workspace!.goalId)) {
    throw new ContributionError('OPEN_DISPUTE', 'A workspace dispute remains unresolved.');
  }
  if (final || !review?.active) {
    assertPlanFinishable(board, final || review?.status === 'done' ? undefined : reviewTicketId);
    assertGroupsComplete(board, db, reviewTicketId, !!review && !final && review.status !== 'done');
  }
  const scopedTickets = board.tickets.map(ticket => ticket.id === reviewTicketId ? {
    id: ticket.id, version: ticket.version, criteria: ticket.criteria, covers: ticket.covers,
    groupId: ticket.groupId, access: ticket.access, phase: ticket.phase, inputs: pinnedInputs?.all, depends: ticket.depends,
    edges: ticket.edges, required: ticket.required, status: ticket.status === 'cancelled' ? 'cancelled' : undefined,
  } : { id: ticket.id, status: ticket.status, version: ticket.version, plans: ticket.planArtifacts, evidence: ticket.history.at(-1), reason: ticket.reason });
  // Binding the one authorized reviewer confirms consumption; the pins above still bind the actual input generations.
  const reviewerAttempts = new Set(review && [...review.history, review.active].filter(attempt =>
    attempt?.review?.snapshotId.startsWith('freeze-')).map(attempt => attempt!.attemptId));
  const agreements = board.groupAgreements;
  const stableAgreements = agreements && { ...agreements, consumption: agreements.consumption.filter(row => !reviewerAttempts.has(row.consumerAttemptId)) };
  return { goalRev: board.goalPlan?.revision ?? 0, mainRev: board.workspace!.head!, inputRevs, native, pinnedInputs,
    controlFingerprint: freezeControlFingerprint(board),
    feedbackHigh: board.control?.feedback.at(-1)?.feedbackId ?? 0, provider: board.workspace!.provider,
    auditSeq: digest(JSON.stringify([board.goalPlan, board.control, stableAgreements, board.groupChecks, scopedTickets,
      inputRevs, ledger, board.publications?.map(batch => batch.batchId), board.externalInputs])) };
}

function assertProvider(status: WorkspaceStatus, expected: Map<string, { generation: number; cwd: string; rootIdentity: string; seq: number }>,
  provider: WorkspaceState['provider'], lease: WorkspaceLease) {
  if (provider?.state !== 'mounted' || status.epoch !== lease.runEpoch || status.instance !== provider.instance || status.pid !== provider.pid ||
      Object.keys(status.views).length !== expected.size) throw new ContributionError('STALE_WORKSPACE', 'The native provider identity or set of mounted views changed.');
  for (const [group, proof] of expected) {
    const view = status.views[group];
    if (!view || view.seq !== proof.seq || view.generation !== proof.generation || view.rootIdentity !== proof.rootIdentity || view.cwd !== proof.cwd ||
        view.writableHandles || view.ioFault) throw new ContributionError('WRITERS_PENDING', `Group ${group} has live or unverified native writes.`);
  }
}

/** Bind rejection authority to current responsibility and verified check identity, not to display labels alone. */
export function reviewRepairOwners(board: Board, review: Ticket, commands: ReviewCommand[], requirements: CandidateRequirement[],
  inputs: readonly MilestoneRef[]): Record<string, RepairOwner[]> {
  const providers = new Set(inputs.map(ref => ref.ticketId));
  const conditions = new Set(review.covers);
  const declared = !!(providers.size || conditions.size);
  const scope = new Map<string, { ticket: Ticket; owner: RepairOwner }>();
  for (const ticket of board.tickets) {
    if (ticket.access !== 'produce' || ticket.active || ticket.status !== 'done' || excludedAlternative(board, ticket.groupId)) continue;
    if (declared ? !providers.has(ticket.id) && !ticket.covers?.some(condition => conditions.has(condition)) :
        ticket.groupId !== review.groupId) continue;
    const attempt = ticket.history.at(-1);
    if (attempt?.attemptId && attempt.state === 'sealed' && attempt.version === ticket.version) {
      scope.set(ticket.id, { ticket, owner: { ticketId: ticket.id, attemptId: attempt.attemptId, version: ticket.version } });
    }
  }
  return Object.fromEntries(commands.map(binding => {
    const owners = new Map<string, RepairOwner>();
    const conflicts = new Set<string>();
    for (const requirement of requirements) {
      if (requirement.criterion !== binding.criterion || !requirement.check) continue;
      const matches = requirement.check.name === binding.check && requirement.check.digest === binding.digest;
      for (const owner of requirement.owners) {
        const current = scope.get(owner.ticketId)?.owner;
        if (!current || current.attemptId !== owner.attemptId || current.version !== owner.version) continue;
        if (matches) owners.set(owner.ticketId, current);
        else conflicts.add(owner.ticketId);
      }
    }
    for (const [id, { ticket, owner }] of scope) {
      if (conflicts.has(id) && !owners.has(id)) {
        if (declared || scope.size === 1) throw new PlanError(`The check for ${binding.criterion} conflicts with the pinned evidence for ${id}.`);
        continue;
      }
      if (ticket.criteria.includes(binding.criterion)) owners.set(id, owner);
    }
    // A composition duty without a literal producer criterion may infer one unambiguous responsible producer.
    if (!owners.size && scope.size === 1 && !conflicts.size) {
      const { owner } = scope.values().next().value!;
      owners.set(owner.ticketId, owner);
    }
    return [binding.criterion, [...owners.values()]];
  }));
}

function userInputMissing(baseline: Baseline, published: Tree, candidate: Tree, externalPaths: readonly string[]) {
  const differs = (path: string) => receiptImage(candidate.get(path) ?? null) !== receiptImage(published.get(path) ?? null);
  return externalPaths.some(differs) || baseline.workingTree.origins.some(origin => differs(origin.path) &&
    (origin.staged !== 'unchanged' || (origin.unstaged !== 'unchanged' && origin.unstaged !== 'excluded')));
}

/** Recheck the exact evidence and authorizations, not just the projection shown in the panel. */
export function assertDeliveryFreeze(board: Board, db: Database, id: string) {
  const freeze = board.freeze;
  if (!board.workspace?.p2 || freeze?.id !== id || !freeze.binding || !freeze.summary || !freezeVerificationCurrent(board) ||
      audit(board, db, freeze.review?.ticketId, true).auditSeq !== freeze.binding.auditSeq) {
    throw new ContributionError('STALE_FREEZE', 'The verified Git candidate or its authorization changed before delivery.');
  }
  return freeze.binding;
}

function claimCurrent(board: Board, lease: WorkspaceLease, id: string) {
  if (board.freeze?.id !== id || board.freeze.epoch !== lease.runEpoch || board.freeze.state !== 'freezing') {
    throw new ContributionError('STALE_FREEZE', 'The freeze no longer owns verification.');
  }
  return board.freeze;
}

export async function finishWorkspace(store: WorkspaceStore, workspace: Workspace, lease: WorkspaceLease, request: FreezeRequest) {
  const message = request.message.trim();
  if (!message || message.includes('\0')) throw new PlanError('Provide a proposed Git commit message to bind to the verified tree.');
  request.signal?.throwIfAborted();
  store.assertLease(lease);
  const baseline = store.baseline();
  const id = randomUUID();
  const start = store.mutate(board => {
    if (board.workspace?.phase !== 'P1') throw new PlanError('Real candidate verification requires P1.');
    if (board.delivery) throw new ContributionError('RECOVERY_REQUIRED', 'Reconcile the recorded Git delivery before another finish.');
    const previous = board.freeze;
    if (previous?.epoch === lease.runEpoch && previous.state === 'freezing') throw new ContributionError('FREEZE_BUSY', 'Another finish is already verifying.');
    if (previous?.epoch === lease.runEpoch && previous.state === 'verifying' && !previous.review?.result &&
        board.tickets.some(ticket => ticket.active?.review?.snapshotId === previous.review?.snapshotId)) return { waiting: true } as const;
    assertNoPendingPublication(board);
    const retryReview = board.tickets.find(ticket => ticket.id === (request.reviewTicketId ?? previous?.review?.ticketId) &&
      ticket.status === 'blocked' && ticket.review?.snapshotId === previous?.review?.snapshotId && previous?.review?.result);
    if (retryReview) retryReview.status = 'rework';
    board.freeze = { id, epoch: lease.runEpoch, state: 'freezing', message, startingCommit: baseline.head };
    return { previous };
  }, lease);
  if ('waiting' in start) return freezeStatus(store.view());
  const previous = start.previous;
  const reviewTicketId = request.reviewTicketId ?? previous?.review?.ticketId;
  let candidateBinding: FreezeBinding | undefined;
  let checkedCandidate: GitCandidate | undefined;
  let previousReview: FreezeReview | undefined;
  try {
    const planned = store.read((board, db) => {
      claimCurrent(board, lease, id);
      const pins = audit(board, db, reviewTicketId);
      const commands: ReviewCommand[] = [];
      const requirements: CandidateRequirement[] = requiredGroupCandidateChecks(board, reviewTicketId);
      const review = reviewTicketId ? planTicket(board, reviewTicketId) : undefined;
      if (request.reviewChecks && !reviewTicketId) throw new PlanError('A review duty is required to bind review checks.');
      if (review) {
        if (review.access !== 'inspect' || (review.phase !== 'verify' && review.phase !== 'review') || !review.criteria.length ||
            review.status === 'cancelled' || (review.status === 'done' && previous?.review?.ticketId !== review.id)) {
          throw new PlanError('Select an idle read-only verification duty with declared criteria for the actual Git candidate.');
        }
        const criteria = new Set(review.criteria);
        const configured = request.reviewChecks ?? (previous?.review?.ticketId === review.id ? previous.review.commands : undefined) ?? [];
        const names = new Map(configured.map(entry => [entry.criterion, entry.check]));
        if (names.size !== configured.length || [...names.keys()].some(criterion => !criteria.has(criterion))) {
          throw new PlanError('Bind at most one configured check per declared review criterion.');
        }
        for (const criterion of criteria) {
          const check = names.get(criterion) ?? criterion;
          const definition = submissionCheckDefinition(check);
          if (!definition) throw new PlanError(`Bind a launcher-configured check to the review criterion ${criterion}.`);
          commands.push({ criterion, check, digest: definition.digest });
        }
      }
      const owners = review ? reviewRepairOwners(board, review, commands, requirements, pins.pinnedInputs?.all ?? []) : {};
      const reviewSubjects = review && new Set([review.id, review.groupId!, ...pins.pinnedInputs?.all.flatMap(input =>
        input.output ? [input.ticketId, `${input.ticketId}/${input.output}`] : [input.ticketId]) ?? []]);
      return { ...pins, ...teamProof(board, db, baseline), commands, requirements, owners, reviewSubjects };
    });
    assertProvider(await workspace.status(), planned.native, planned.provider, lease);
    const gather = async <T>(resolve: (input: GitFreezeInput) => T) => {
      request.signal?.throwIfAborted();
      const lock = await protectDisk(baseline, []);
      try {
        assertWorktreePublicationClear(baseline);
        const input = readGitFreezeInput(baseline, planned.files);
        const result = resolve(input);
        await lock.verify();
        return result;
      } finally { await lock.close(); }
    };
    const candidate = await gather(input => {
      const candidate = buildGitCandidate(baseline, input, planned.main, planned.files, planned.physical, planned.userImages, request.selection);
      candidateBinding = { ...gitFreezeBinding(input), targetRef: baseline.targetRef, tree: candidate.tree, mainRev: planned.mainRev,
        goalRev: planned.goalRev, feedbackHigh: planned.feedbackHigh, controlFingerprint: planned.controlFingerprint,
        inputRevs: planned.inputRevs, auditSeq: planned.auditSeq };
      return candidate;
    });
    const binding = candidateBinding!;
    checkedCandidate = candidate;
    const { checkout, equivalent, tree: _tree, ...summary } = candidate;
    const changes = portableDelta(overlayTree(baseline.entries, []), checkout);
    previousReview = previous?.epoch === lease.runEpoch && previous.review?.ticketId === reviewTicketId &&
      (!previous.review?.result || previous.review.result.outcome === 'pass') && reviewMatches(previous.review, binding) &&
      isDeepStrictEqual(previous.review?.commands, planned.commands) && isDeepStrictEqual(previous.review?.owners, planned.owners) ? previous.review : undefined;
    const snapshotId = previousReview?.snapshotId ?? `freeze-${id}`;
    const snapshot = async () => {
      if (!workspace.snapshotRoot || !workspace.snapshotStatus) throw new ContributionError('CANDIDATE_UNAVAILABLE', 'Read-only native candidate snapshots are unavailable.');
      const root = await workspace.snapshotRoot(snapshotId, changes);
      if (!root.rootIdentity || !isDeepStrictEqual(await workspace.snapshotStatus(snapshotId), root)) {
        throw new ContributionError('CANDIDATE_UNAVAILABLE', 'Cannot verify the clean candidate root identity.');
      }
      return root;
    };
    const checksToRun = new Map<string, { digest: string; owners: Map<string, RepairOwner>; missingOwner: boolean }>();
    const missing: PlanBlocker[] = [];
    for (const obligation of planned.requirements) {
      if (!obligation.check) {
        const covered = planned.commands.some(command => command.criterion === obligation.criterion &&
          (planned.reviewSubjects?.has(obligation.subjectId) || (obligation.owners.length > 0 &&
            obligation.owners.every(owner => planned.owners[command.criterion]?.some(match => match.attemptId === owner.attemptId)))));
        if (!equivalent && !covered) missing.push({ reason: `No exact Git candidate check for ${obligation.criterion}.`,
          blockedBy: obligation.subjectId, owner: obligation.subjectId, nextAction: 'Bind an executable check in the plan or an independent verification duty for this criterion.',
          wakeOn: 'candidate check bound' });
        continue;
      }
      const { name, digest: digestOfCheck } = obligation.check;
      const entry = checksToRun.get(name) ?? { digest: digestOfCheck, owners: new Map(), missingOwner: false };
      if (entry.digest !== digestOfCheck) throw new PlanError(`Required evidence for ${name} disagrees on the check definition.`);
      if (!obligation.owners.length) entry.missingOwner = true;
      for (const owner of obligation.owners) entry.owners.set(owner.attemptId, owner);
      checksToRun.set(name, entry);
    }
    if (missing.length || (!equivalent && !planned.requirements.length && !reviewTicketId)) {
      throw new ContributionError('NEEDS_CANDIDATE_REVIEW', 'The clean Git candidate needs current evidence for each changed-input requirement.',
        { blockers: missing });
    }
    let checks: SubmissionCheckProof[] = [];
    let checkFailure: FreezeRecord['failure'];
    if (checksToRun.size || (reviewTicketId && previousReview?.result?.outcome !== 'pass')) {
      const root = await snapshot();
      try {
        checks = await runSubmissionChecks([...checksToRun].map(([name, check]) =>
          ({ submissionCheck: name, submissionCheckDigest: check.digest })), root.cwd, binding.tree, request.signal);
      } catch (error) {
        if (!(error instanceof SubmissionCheckError) || !error.failure || error.failure.candidateTree !== binding.tree) throw error;
        const { name, exitCode } = error.failure;
        const source = checksToRun.get(name)!;
        const owners = [...source.owners.values()];
        const finding = userInputMissing(baseline, planned.main, candidate.checkout, planned.externalPaths) ? 'user-input' :
          source.missingOwner || owners.length !== 1 || exitCode <= 0 || exitCode >= 126 ? 'needs-diagnosis' : 'quality';
        checkFailure = { code: error.code, reason: error.message, check: { name, exitCode, tree: binding.tree,
          rootIdentity: root.rootIdentity, owners, finding },
          nextAction: finding === 'quality' ? `Reassign ${owners[0]!.ticketId} to repair the failed clean-candidate check.` :
            finding === 'user-input' ? 'Resolve the omitted user-owned inputs or have the responsible producer remove the dependency, then verify again.' :
              'Check the configured runtime or assign an independent diagnosis before attributing this failure.' };
      }
      if (!isDeepStrictEqual(await workspace.snapshotStatus!(snapshotId), root)) {
        throw new ContributionError('STALE_FREEZE', 'The clean candidate root changed during the checks.');
      }
    }
    assertProvider(await workspace.status(), planned.native, planned.provider, lease);
    const settle = async () => {
      request.signal?.throwIfAborted();
      const lock = await protectDisk(baseline, []);
      try {
        assertWorktreePublicationClear(baseline);
        if (!isDeepStrictEqual(gitFreezeBinding(readGitFreezeInput(baseline, planned.files)), gitFreezeBindingFor(binding))) {
          throw new ContributionError('STALE_FREEZE', 'The real parent, Git index, working input or attributes changed; re-read and verify the actual candidate.');
        }
        await lock.verify();
        return store.mutate((board, db) => {
          request.signal?.throwIfAborted();
          const freeze = claimCurrent(board, lease, id);
          const final = !reviewTicketId || previousReview?.result?.outcome === 'pass';
          if (audit(board, db, reviewTicketId, final).auditSeq !== planned.auditSeq) {
            throw new ContributionError('STALE_FREEZE', 'Plan evidence, feedback or the workspace audit changed during verification.');
          }
          freeze.binding = binding;
          freeze.summary = summary;
          freeze.checks = checks;
          if (checkFailure) {
            freeze.state = 'blocked';
            freeze.failure = checkFailure;
            freeze.review = previous?.review;
            const failure = checkFailure.check!;
            if (failure.finding === 'quality') {
              const owner = failure.owners[0]!;
              recordQualityFailure(board, { ticketId: owner.ticketId, attemptId: owner.attemptId, criterion: failure.name,
                receiptId: digest(JSON.stringify([binding.tree, binding.parent, owner.attemptId, failure.name])),
                evidence: [`candidate:${binding.tree}`, `root:${failure.rootIdentity}`, `exit:${failure.exitCode}`] });
            }
          } else if (final) {
            freeze.review = previousReview;
            freeze.state = 'verified';
          } else {
            const ticket = planTicket(board, reviewTicketId!);
            if (ticket.status === 'done' && ticket.review?.snapshotId.startsWith('freeze-')) ticket.status = 'rework';
            const producerAttemptIds = [...new Set([...planned.attempts, ...Object.values(planned.owners).flatMap(owners => owners.map(owner => owner.attemptId))])];
            if (ticket.review?.snapshotId !== snapshotId) pinPlanReview(board, { ticketId: ticket.id, snapshotId, tree: candidate.tree,
              producerAttemptIds, requiredInputs: planned.pinnedInputs?.forDispatch });
            freeze.review = previousReview ?? { ticketId: ticket.id, snapshotId, bindingId: digest(JSON.stringify(binding)),
              criteria: planned.commands.map(row => row.criterion), commands: planned.commands, owners: planned.owners, checks: [] };
            freeze.changes = changes;
            freeze.state = 'verifying';
          }
          refreshPlan(board);
          return freezeStatus(board);
        }, lease);
      } finally { await lock.close(); }
    };
    return await settle();
  } catch (error) {
    const details = error instanceof ContributionError ? error.evidence as {
      path?: string; layer?: string; blockers?: PlanBlocker[]; approval?: string; ranges?: readonly unknown[];
    } | undefined : undefined;
    const failure = { code: error instanceof ContributionError || error instanceof SubmissionCheckError ? error.code : 'FREEZE_BLOCKED',
      reason: error instanceof Error ? error.message : String(error), blockers: error instanceof PlanError ? error.blockers : details?.blockers,
      path: details?.path, approval: details?.approval, ranges: details?.ranges,
      nextAction: details?.approval ? 'Have the user review the exact overlap and run /reconcile stage <digest>, or rearrange the index and verify again.'
        : details?.layer === 'the current user index' ?
        'Have the user commit or explicitly rearrange the overlapping staged fragment, then verify against the new Git state.' : undefined };
    return store.mutate(board => {
      const freeze = claimCurrent(board, lease, id);
      freeze.state = 'blocked';
      freeze.binding = candidateBinding ?? previous?.binding;
      freeze.review = previous?.review;
      if (checkedCandidate) {
        const { checkout: _checkout, equivalent: _equivalent, tree: _tree, ...summary } = checkedCandidate;
        freeze.summary = summary;
      }
      freeze.failure = failure;
      refreshPlan(board);
      return freezeStatus(board);
    }, lease);
  }
}

export function gitFreezeBindingFor({ parent, parentTree, workFingerprint, indexFingerprint, indexIdentity, indexVersion, gitMetadata }: FreezeBinding) {
  return { parent, parentTree, workFingerprint, indexFingerprint, indexIdentity, indexVersion, gitMetadata };
}

export function freezeReviewContext(board: Board, snapshotId: string) {
  const freeze = board.freeze;
  const review = freeze?.review;
  if (freeze?.state === 'verifying' && freeze.binding && review?.snapshotId === snapshotId && !review.result && reviewMatches(review, freeze.binding)) {
    return { criteria: review.criteria, checks: review.commands, mainRev: freeze.binding.mainRev, tree: freeze.binding.tree,
      repairOwners: Object.fromEntries(Object.entries(review.owners).map(([criterion, owners]) => [criterion, owners.map(owner => owner.ticketId)])) };
  }
}

/** Resolve only the persisted, current exact-tree fork, never a live production view. */
export function freezeReviewSnapshot(store: WorkspaceStore, snapshotId: string) {
  if (!snapshotId.startsWith('freeze-')) return;
  return store.read((board, db) => {
    const freeze = board.freeze;
    if (freeze?.state !== 'verifying' || freeze.epoch !== board.workspace?.runEpoch || freeze.review?.snapshotId !== snapshotId ||
        freeze.review.result || !freeze.changes || !freeze.binding || !reviewMatches(freeze.review, freeze.binding) ||
        audit(board, db, freeze.review.ticketId).auditSeq !== freeze.binding.auditSeq) {
      throw new PlanError('The exact Git candidate review is no longer current.');
    }
    return { changes: freeze.changes, tree: freeze.binding.tree };
  });
}

function activeReview(board: Board, attempt: SharedAssignment) {
  const active = requireActiveAttempt(board, attempt, attempt.sid ?? '');
  const f = board.freeze, review = f?.review;
  if (f?.state !== 'verifying' || f.epoch !== active.runEpoch || !f.binding || !review || review.result || !reviewMatches(review, f.binding) ||
      review.ticketId !== active.id || review.snapshotId !== active.review?.snapshotId || active.review.tree !== f.binding.tree) {
    throw new PlanError('The read-only attempt is not bound to this Git candidate.');
  }
  return { f, review, active };
}

function assertReviewCurrent(board: Board, binding: FreezeBinding) {
  assertControlFinishable(board);
  assertPublicationRepairsComplete(board);
  if (binding.mainRev !== board.workspace?.head || binding.goalRev !== board.goalPlan?.revision ||
      binding.feedbackHigh !== (board.control?.feedback.at(-1)?.feedbackId ?? 0) || binding.controlFingerprint !== freezeControlFingerprint(board)) {
    throw new PlanError('Feedback or the goal changed since this Git candidate was bound.');
  }
}

/** Only the host records a completed configured executable in this attempt's actual candidate root. */
export function recordFreezeReviewCheck(board: Board, attempt: SharedAssignment, run: Omit<VerifiedRun, 'attemptId' | 'evidenceRef'>) {
  const { f, review, active } = activeReview(board, attempt);
  assertReviewCurrent(board, f.binding!);
  const configured = submissionCheckDefinition(run.check);
  if (!configured || !review.commands.some(row => row.check === run.check && row.digest === configured.digest) ||
      !run.action.trim() || !Number.isSafeInteger(run.exitCode) || run.exitCode < 0 || !active.rootIdentity ||
      run.cwdIdentity !== active.rootIdentity) throw new PlanError('A completed, prebound check from the pinned read-only root is required.');
  const evidenceRef = digest(JSON.stringify([review.snapshotId, active.attemptId, run]));
  if (!review.checks.some(row => row.evidenceRef === evidenceRef)) review.checks.push({ ...run, evidenceRef, attemptId: active.attemptId });
  return { evidenceRef, snapshotId: review.snapshotId, tree: f.binding!.tree };
}

export interface FreezeReviewReport {
  outcome: 'pass' | 'reject' | 'blocked';
  summary: string;
  results: { criterion: string; expected: string; observed: string; evidence: string[]; producerTicketIds?: string[]; verdict?: 'pass' | 'reject' }[];
}

export function settleFreezeReview(board: Board, attempt: SharedAssignment, report: FreezeReviewReport, db: Database, baseline: Baseline) {
  const { f, review, active } = activeReview(board, attempt);
  if (!report.summary.trim() || (report.outcome === 'blocked' && report.results.length)) throw new PlanError('Provide a summary of the candidate review.');
  if (report.outcome !== 'blocked') {
    try {
      assertReviewCurrent(board, f.binding!);
      assertWorktreePublicationClear(baseline);
      if (audit(board, db, review.ticketId).auditSeq !== f.binding!.auditSeq ||
          !isDeepStrictEqual(gitFreezeBinding(readGitFreezeInput(baseline, teamProof(board, db, baseline).files)), gitFreezeBindingFor(f.binding!))) {
        throw new ContributionError('STALE_FREEZE', 'The real candidate input or its audit changed while the review was running.');
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      closeAttempt(board, active, 'blocked', reason, [`candidate:${review.snapshotId}`]);
      review.result = { outcome: 'blocked', evaluator: active.member, attemptId: active.attemptId, evidence: [] };
      f.state = 'blocked';
      f.failure = { code: 'STALE_FREEZE', reason };
      refreshPlan(board);
      return freezeStatus(board);
    }
  }
  const evidence = new Set<string>(), seen = new Set<string>();
  const verification: NonNullable<FreezeReview['result']>['criteria'] = [];
  const rejected = new Map<string, { owner: RepairOwner; criteria: string[]; refs: Set<string> }>();
  let verifiedRejection = false;
  for (const item of report.results) {
    const verdict = item.verdict ?? report.outcome;
    const command = review.commands.find(row => row.criterion === item.criterion);
    if (!command || submissionCheckDefinition(command.check)?.digest !== command.digest || seen.has(item.criterion) || !item.expected.trim() ||
        !item.evidence.length || (report.outcome === 'pass' && verdict !== 'pass')) throw new PlanError('Report each declared candidate criterion at most once.');
    seen.add(item.criterion);
    for (const ref of item.evidence) {
      const proof = review.checks.find(row => row.evidenceRef === ref && row.attemptId === active.attemptId);
      if (!proof || proof.check !== command.check || item.observed !== `exit:${proof.exitCode}` ||
          (verdict === 'pass' ? proof.exitCode !== 0 : proof.exitCode === 0)) {
        throw new PlanError('A verdict must match the actual exit code of a recorded check in this candidate root.');
      }
      evidence.add(ref);
    }
    verification.push({ criterion: item.criterion, check: command.check, expected: 'exit:0', observed: item.observed,
      verdict: verdict === 'pass' ? 'pass' : 'reject', evidence: item.evidence });
    if (verdict !== 'reject') continue;
    verifiedRejection = true;
    const eligible = review.owners[item.criterion] ?? [];
    const selected = new Set(item.producerTicketIds);
    if ((!selected.size && eligible.length) || [...selected].some(ticketId => !eligible.some(owner => owner.ticketId === ticketId))) {
      throw new PlanError('A verified rejection can name only a production duty bound to that exact criterion.');
    }
    for (const owner of eligible) {
      if (!selected.has(owner.ticketId)) continue;
      const failure = rejected.get(owner.ticketId) ?? { owner, criteria: [], refs: new Set<string>() };
      failure.criteria.push(item.criterion);
      for (const ref of item.evidence) failure.refs.add(ref);
      rejected.set(owner.ticketId, failure);
    }
  }
  if ((report.outcome === 'pass' && seen.size !== review.criteria.length) || (report.outcome === 'reject' && !verifiedRejection)) {
    throw new PlanError('The review must cover all criteria on success or identify a verified failure on rejection.');
  }
  if (report.outcome === 'blocked') closeAttempt(board, active, 'blocked', report.summary, [`candidate:${review.snapshotId}`]);
  else settlePlanReview(board, active, report.outcome, report.summary, [...evidence]);
  review.result = { outcome: report.outcome, evaluator: active.member, attemptId: active.attemptId, evidence: [...evidence], criteria: verification };
  if (report.outcome !== 'pass') {
    f.state = 'blocked';
    f.failure = { code: report.outcome === 'reject' ? 'CANDIDATE_CHECK_FAILED' : 'CANDIDATE_CHECK_BLOCKED', reason: report.summary,
      nextAction: verifiedRejection && !rejected.size ? 'Assign an independent diagnosis before attributing this failure to a production duty.' : undefined };
    for (const [ticketId, failure] of rejected) recordQualityFailure(board, { ticketId, attemptId: failure.owner.attemptId,
      receiptId: `${review.snapshotId}/${ticketId}`, criterion: failure.criteria.join('; '), evidence: [...failure.refs] });
    refreshPlan(board);
  }
  return freezeStatus(board);
}
