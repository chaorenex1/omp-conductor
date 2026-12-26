import type { Database } from 'bun:sqlite';
import { agreementProjection, groupWrite, inputStage, nonblank, promiseProvider, type PinnedInput } from './agreements.ts';
import { digest } from './baseline-git.ts';
import { revisionTree } from './branch-state.ts';
import { fragmentHistory, ledgerTransaction, unfinished } from './checkpoints.ts';
import { coversPath, treeHash } from './contribution-replay.ts';
import { excludedAlternative, hasVerifiedQualitySuccessors, recordQualityFailure } from './control.ts';
import type { Board, Ticket } from './model.ts';
import { acceptProductionEvidence, logicalGroup, pinPlanReview, planTicket, PlanError, requireActiveAttempt, settlePlanReview,
  type GroupPromise, type LogicalGroup, type MilestoneRef, type PlanBlocker, type SharedAssignment } from './plan.ts';
import { submissionCheckDefinition } from './submission-check.ts';
import type { WorkspaceActor, WorkspaceStore } from './workspace-store.ts';

export interface GroupRunEvidence {
  tree: string;
  rootIdentity: string;
  command: string;
  exitCode: number;
  evidenceRef: string;
  output: string;
}
interface ReviewRequest {
  groupId: string;
  planRev: number;
  ticketId: string;
  criteria: string[];
  producerTicketIds: string[];
  checks?: { criterion: string; check: string }[];
}
interface CriterionResult {
  criterion: string;
  expected: string;
  observed: string;
  evidence: string[];
  producerTicketIds?: string[];
  verdict?: 'pass' | 'reject';
}
interface ReviewResult { outcome: 'pass' | 'reject' | 'blocked'; summary: string; results: CriterionResult[] }
interface ReviewCandidate {
  id: string;
  groupId: string;
  ticketId: string;
  ticketVersion: number;
  charterRev: number;
  mainRev: string;
  tree: string;
  criteria: string[];
  commands: Record<string, { name: string; digest: string }>;
  conditions: Record<string, number>;
  providers: Record<string, string>;
  criterionOwners: Record<string, string[]>;
  inputs: { groupId: string; ref: PinnedInput }[];
  result?: ReviewResult & { evaluator: string; attemptId: string; proofRefs: string[] };
}
type ConfiguredCheck = { name: string; digest: string };
type AcceptanceProof = { criterion: string } & (
  { kind: 'check'; batchId: string; check?: ConfiguredCheck } | { kind: 'review'; candidateId: string });
interface TicketAcceptance {
  ticketId: string;
  attemptId: string;
  proofs: AcceptanceProof[];
}
interface GroupCheckState {
  candidates: ReviewCandidate[];
  submitted: { groupId: string; charterRev: number; mainRev: string; batchIds: string[]; ticketAttempts: Record<string, string>; criteria: string[] }[];
  acceptances?: TicketAcceptance[];
}
declare module './model.ts' { interface Board { groupChecks?: GroupCheckState } }

function checks(board: Board) { return board.groupChecks ??= { candidates: [], submitted: [] }; }
function editable(board: Board, groupId: string, planRev: number) {
  groupWrite(board);
  const group = logicalGroup(board, groupId);
  if (group.planRev !== planRev) throw new PlanError(`Stale group ${groupId}; expected planRev ${group.planRev}.`);
  if (group.state === 'paused' || group.state === 'discarded' || excludedAlternative(board, groupId)) {
    throw new PlanError(`Group ${groupId} cannot submit or request a review now.`);
  }
  return group;
}
function requiredTickets(board: Board, groupId: string) {
  return board.tickets.filter(ticket => ticket.groupId === groupId && ticket.status !== 'cancelled' && ticket.required !== false &&
    !hasVerifiedQualitySuccessors(board, ticket) && !hasVerifiedSuccessor(board, ticket));
}
export function hasVerifiedSuccessor(board: Board, ticket: Ticket) {
  const owners = board.tickets.filter(row => {
    if (row.successorOf !== ticket.id || row.status !== 'done' || row.active || row.required === false || excludedAlternative(board, row.groupId)) return false;
    const proof = row.history.at(-1);
    return proof?.state === 'sealed' && proof.version === row.version && proof.report?.outcome === 'submit' &&
      (row.access !== 'produce' || !staleProductionCriteria(board, row).length);
  });
  return owners.length > 0 && (ticket.covers ?? []).every(id => owners.some(row => row.covers?.includes(id)));
}
function groupInputs(board: Board, tickets: readonly Ticket[], reviewTicketId: string) {
  const result = new Map<string, { groupId: string; ref: PinnedInput }>();
  for (const ticket of tickets) {
    const edges = [...ticket.depends.map(ticketId => ({ ticketId } as MilestoneRef)),
      ...ticket.inputs ?? [], ...ticket.edges?.filter(e => e.kind === 'start' || e.kind === 'accept') ?? []];
    for (const ref of edges) {
      if ('kind' in ref && ref.kind === 'accept' && ref.ticketId === reviewTicketId && !ref.output) continue;
      const groupId = ticket.groupId!;
      const pin = inputStage(board, groupId, ref);
      if (!pin) throw new PlanError(`Required input ${ref.ticketId}${ref.output ? `/${ref.output}` : ''} is not current in ${groupId}.`);
      result.set(JSON.stringify([groupId, pin]), { groupId, ref: pin });
    }
  }
  return [...result.values()];
}
function candidateCurrent(board: Board, candidate: ReviewCandidate) {
  const group = logicalGroup(board, candidate.groupId);
  return board.workspace?.head === candidate.mainRev && group.charterRev === candidate.charterRev &&
    Object.values(candidate.commands).every(check => submissionCheckDefinition(check.name)?.digest === check.digest) &&
    Object.entries(candidate.conditions).every(([id, revision]) => board.goalPlan?.conditions.some(condition => condition.id === id && condition.revision === revision)) &&
    candidate.inputs.every(input => inputStage(board, input.groupId, input.ref)) &&
    Object.entries(candidate.providers).every(([id, attemptId]) => {
      const producer = planTicket(board, id);
      const current = producer.history.at(-1);
      return !producer.active && current?.attemptId === attemptId && current.version === producer.version &&
        (producer.status === 'submitted' || producer.status === 'done');
    });
}
function expectedCriteria(group: LogicalGroup, producers: readonly Ticket[]) {
  return new Set([...(group.criteria ?? []), ...producers.flatMap(ticket => ticket.criteria)]);
}

/** Resolve and pin durable mainline content, never a user-supplied tree or a producer's writable view. */
export function requestGroupReview(store: WorkspaceStore, actor: WorkspaceActor, key: string, request: ReviewRequest) {
  const baseline = store.baseline();
  return store.applyPlan(actor, key, { tool: 'group', action: 'review', request }, (board, db) => {
    const group = editable(board, request.groupId, request.planRev);
    const reviewer = planTicket(board, request.ticketId);
    const previous = board.groupChecks?.candidates.findLast(row => row.ticketId === reviewer.id);
    if (previous && !previous.result && candidateCurrent(board, previous)) throw new PlanError('A current review is already requested for that duty.');
    const producers = [...new Set(request.producerTicketIds)].map(id => planTicket(board, id));
    const allowedCriteria = expectedCriteria(group, producers);
    const criteria = [...new Set(request.criteria.map(item => nonblank(item, 'Review criterion')))];
    if (!criteria.length || criteria.some(item => !allowedCriteria.has(item)) || reviewer.criteria.some(item => !criteria.includes(item))) {
      throw new PlanError('Pin current group or production criteria and cover every declared criterion of the review duty.');
    }
    const bindings = new Map((request.checks ?? []).map(row => [row.criterion, row.check]));
    if (bindings.size !== (request.checks?.length ?? 0) || [...bindings.keys()].some(criterion => !criteria.includes(criterion))) {
      throw new PlanError('Choose one configured check per pinned criterion.');
    }
    const commands = Object.fromEntries(criteria.map(criterion => {
      const name = bindings.get(criterion) ?? criterion;
      const definition = submissionCheckDefinition(name);
      if (!definition) throw new PlanError(`Pin a configured check for criterion ${criterion}.`);
      return [criterion, { name, digest: definition.digest }];
    }));
    const fromGroup = requiredTickets(board, group.groupId).filter(t => t.access === 'produce');
    if (criteria.some(item => group.criteria?.includes(item)) && fromGroup.some(ticket => !producers.includes(ticket))) {
      throw new PlanError('A composition review must include every required producer of the reviewed group.');
    }
    const mainRev = board.workspace!.head!;
    if (group.syncedRev !== mainRev) throw new PlanError('Synchronize the evaluated group to the reviewed mainline version first.');
    const providers: Record<string, string> = Object.create(null);
    for (const ticket of producers) {
      const author = ticket.history.at(-1);
      if (ticket.access !== 'produce' || ticket.active || !author?.attemptId || author.state !== 'sealed' || author.version !== ticket.version ||
          (ticket.status !== 'submitted' && ticket.status !== 'done') || !board.groupAgreements?.production.some(fact => fact.attemptId === author.attemptId)) {
        throw new PlanError(`Review ${ticket.id} only after its current production attempt has settled.`);
      }
      providers[ticket.id] = author.attemptId;
    }
    // A full-tree review has no proven narrower read set. Include all actual contributors, not just requested repair owners.
    const producerAttemptIds = [...new Set([...Object.values(providers), ...(board.publications ?? []).flatMap(batch => batch.attemptIds)])];
    const inputs = groupInputs(board, [...producers, reviewer], reviewer.id);
    const requiredInputs = [...reviewer.inputs ?? [], ...reviewer.edges?.filter(ref => ref.kind === 'start') ?? []].map(ref =>
      inputStage(board, reviewer.groupId!, ref)!);
    const conditionIds = new Set([...group.covers ?? [], ...producers.flatMap(ticket => ticket.covers ?? [])]);
    const conditions = Object.fromEntries((board.goalPlan?.conditions ?? []).filter(c => conditionIds.has(c.id)).map(c => [c.id, c.revision]));
    const criterionOwners = Object.fromEntries(criteria.map(criterion => {
      const explicit = producers.filter(ticket => ticket.criteria.includes(criterion));
      const owners = explicit.length || !group.criteria?.includes(criterion) ? explicit :
        producers.filter(ticket => ticket.groupId === group.groupId || ticket.covers?.some(id => group.covers?.includes(id)));
      return [criterion, owners.map(ticket => ticket.id)];
    }));
    const id = digest(JSON.stringify([board.workspace!.goalId, mainRev, group.groupId, group.charterRev, reviewer.id, reviewer.version,
      commands, providers, criterionOwners, inputs]));
    if (previous?.id === id) throw new PlanError('Choose a new candidate, input revision, or review duty before retrying that review.');
    const tree = treeHash(revisionTree(db, baseline, mainRev));
    const candidate: ReviewCandidate = { id, groupId: group.groupId, ticketId: reviewer.id, ticketVersion: reviewer.version,
      charterRev: group.charterRev, mainRev, tree, criteria, commands, conditions, providers, criterionOwners, inputs };
    pinPlanReview(board, { ticketId: reviewer.id, snapshotId: id, tree: mainRev, producerAttemptIds, requiredInputs });
    checks(board).candidates.push(candidate);
    return { state: 'checking' as const, snapshotId: id, tree: mainRev, candidateTree: tree, criteria, checks: reviewCommands(candidate),
      groupId: group.groupId, ticketId: reviewer.id };
  });
}

function reviewCommands(candidate: ReviewCandidate) {
  return candidate.criteria.map(criterion => ({ criterion, check: candidate.commands[criterion]!.name, digest: candidate.commands[criterion]!.digest }));
}
export function groupReviewContext(board: Board, candidateId: string) {
  const candidate = board.groupChecks?.candidates.find(row => row.id === candidateId);
  if (!candidate || candidate.result || !candidateCurrent(board, candidate)) return;
  const reviewer = planTicket(board, candidate.ticketId);
  if (reviewer.review?.snapshotId !== candidate.id || reviewer.version !== candidate.ticketVersion || reviewer.status === 'cancelled') return;
  return { criteria: candidate.criteria, checks: reviewCommands(candidate), repairOwners: candidate.criterionOwners,
    mainRev: candidate.mainRev, tree: candidate.tree };
}

function reviewRuns(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_group_runs (
    goal_id TEXT NOT NULL, attempt_id TEXT NOT NULL, evidence_ref TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(goal_id,attempt_id,evidence_ref)
  )`);
}
function matchesRun(attempt: SharedAssignment, run: GroupRunEvidence) {
  return run.tree === attempt.review?.tree && !!attempt.rootIdentity && run.rootIdentity === attempt.rootIdentity &&
    !!run.command.trim() && !!run.evidenceRef.trim() && Number.isSafeInteger(run.exitCode) && run.exitCode >= 0 && run.output.length <= 65_536;
}

/** Native tool boundary only. The caller must establish the command ran in this pinned read-only root. */
export function recordGroupRun(board: Board, db: Database, attempt: SharedAssignment, run: GroupRunEvidence) {
  const active = requireActiveAttempt(board, attempt, attempt.sid ?? '');
  const candidate = board.groupChecks?.candidates.find(row => row.id === active.review?.snapshotId && row.ticketId === active.id);
  const command = submissionCheckDefinition(run.command);
  if (!candidate || !candidateCurrent(board, candidate) || !command || !Object.values(candidate.commands).some(check =>
      check.name === run.command && check.digest === command.digest) || !matchesRun(active, run)) {
    throw new PlanError('A completed runtime result of a configured check in the pinned root is required.');
  }
  reviewRuns(db);
  db.run(`INSERT INTO workspace_group_runs VALUES (?,?,?,?) ON CONFLICT(goal_id,attempt_id,evidence_ref) DO NOTHING`,
    [board.workspace!.goalId, active.attemptId, run.evidenceRef, JSON.stringify(run)]);
  return run.evidenceRef;
}

export function settleGroupReview(board: Board, db: Database, attempt: SharedAssignment, report: ReviewResult,
  checksFromHost: readonly GroupRunEvidence[] = []) {
  const active = requireActiveAttempt(board, attempt, attempt.sid ?? '');
  const candidate = board.groupChecks?.candidates.find(item => item.id === active.review?.snapshotId && item.ticketId === active.id);
  if (!candidate || candidate.result || candidate.ticketVersion !== active.version || !candidateCurrent(board, candidate)) {
    throw new PlanError('The group review does not identify a current candidate and review duty.');
  }
  nonblank(report.summary, 'Review summary');
  if (report.outcome === 'blocked' && report.results.length) throw new PlanError('A blocked review does not make a verified criterion claim.');
  const seen = new Set<string>();
  const failed = new Map<string, { criteria: string[]; evidence: Set<string> }>();
  const proofRefs = new Set<string>();
  if (report.outcome !== 'blocked') {
    reviewRuns(db);
    const get = db.query<{ payload: string }, [string, string, string]>('SELECT payload FROM workspace_group_runs WHERE goal_id=? AND attempt_id=? AND evidence_ref=?');
    for (const result of report.results) {
      const verdict = result.verdict ?? (report.outcome === 'pass' ? 'pass' : 'reject');
      if (!candidate.criteria.includes(result.criterion) || seen.has(result.criterion) || (report.outcome === 'pass' && verdict !== 'pass')) {
        throw new PlanError('Review results must uniquely identify declared criteria of the pinned candidate.');
      }
      seen.add(result.criterion);
      const observed = nonblank(result.observed, 'Observed result');
      nonblank(result.expected, 'Expected result');
      const verified = result.evidence.filter(ref => {
        const memory = checksFromHost.find(run => run.evidenceRef === ref);
        const persisted = !memory && get.get(board.workspace!.goalId, active.attemptId, ref);
        const run = memory || (persisted ? JSON.parse(persisted.payload) as GroupRunEvidence : undefined);
        const check = candidate.commands[result.criterion]!;
        return run && run.command === check.name && submissionCheckDefinition(run.command)?.digest === check.digest && matchesRun(active, run) &&
          (verdict === 'reject' ? run.exitCode !== 0 : run.exitCode === 0) &&
          (observed === `exit:${run.exitCode}` || run.output.includes(observed));
      });
      if (!verified.length || verified.length !== result.evidence.length) throw new PlanError('Each verified criterion needs observed evidence from its pinned run.');
      for (const ref of verified) proofRefs.add(ref);
      if (verdict === 'reject') {
        const owners = result.producerTicketIds ?? [];
        if (!owners.length || owners.some(id => !candidate.criterionOwners[result.criterion]?.includes(id))) {
          throw new PlanError('A verified rejection must identify only producers bound to this criterion.');
        }
        for (const id of new Set(owners)) {
          const failure = failed.get(id) ?? { criteria: [], evidence: new Set<string>() };
          failure.criteria.push(result.criterion);
          for (const ref of verified) failure.evidence.add(ref);
          failed.set(id, failure);
        }
      }
    }
    if (report.outcome === 'pass' ? seen.size !== candidate.criteria.length : !failed.size) {
      throw new PlanError('A pass must cover all pinned criteria; a reject must identify at least one verified failure.');
    }
  }
  settlePlanReview(board, active, report.outcome, report.summary, proofRefs.size ? [...proofRefs] : [`candidate:${candidate.id}`]);
  candidate.result = { ...report, evaluator: active.member, attemptId: active.attemptId, proofRefs: [...proofRefs] };
  for (const [ticketId, failure] of failed) {
    recordQualityFailure(board, { ticketId, attemptId: candidate.providers[ticketId]!, receiptId: `${candidate.id}/${ticketId}`,
      criterion: failure.criteria.join('; '), evidence: [...failure.evidence] });
  }
  return { snapshotId: candidate.id, mainRev: candidate.mainRev, tree: candidate.tree, state: report.outcome,
    groupId: candidate.groupId, affectedProducerTicketIds: [...failed.keys()], evidence: [...proofRefs] };
}

function passedReview(board: Board, groupId: string, criterion: string, ticket?: Ticket) {
  return board.groupChecks?.candidates.findLast(candidate => candidate.groupId === groupId &&
    (!ticket || (candidate.criterionOwners[criterion]?.includes(ticket.id) && candidate.providers[ticket.id] === ticket.history.at(-1)?.attemptId)) &&
    candidate.result?.outcome === 'pass' && candidate.result.results.some(result => result.criterion === criterion) && candidateCurrent(board, candidate));
}
function passedCheck(board: Board, ticket: Ticket, criterion: string) {
  const attempt = ticket.history.at(-1);
  if (attempt?.state !== 'sealed' || attempt.version !== ticket.version) return;
  return board.groupAgreements?.production.findLast(fact =>
    fact.attemptId === attempt.attemptId && fact.mainRev === board.workspace?.head && fact.checks.includes(criterion));
}
function acceptedTicket(board: Board, ticket: Ticket) {
  const attempt = ticket.history.at(-1);
  return board.groupChecks?.acceptances?.findLast(row => row.ticketId === ticket.id && row.attemptId === attempt?.attemptId);
}
function reviewedCandidate(board: Board, id: string | undefined) {
  return id && board.groupChecks?.candidates.find(candidate => candidate.id === id) || undefined;
}
function staleProductionCriteria(board: Board, ticket: Ticket) {
  return acceptedTicket(board, ticket)?.proofs.flatMap(proof => {
    if (proof.kind !== 'review') return [];
    const candidate = reviewedCandidate(board, proof.candidateId);
    return candidate && candidateCurrent(board, candidate) ? [] : [proof.criterion];
  }) ?? [];
}

/** Expired evidence does not count as a verified failure or discard an already published contribution. */
export function invalidateStaleGroupEvidence(board: Board) {
  if (!board.groupChecks?.candidates.length) return false;
  let changed = false;
  for (const ticket of board.tickets) {
    if (ticket.active || (ticket.status !== 'done' && ticket.status !== 'submitted')) continue;
    if (ticket.access === 'produce') {
      if (ticket.status !== 'done' || !staleProductionCriteria(board, ticket).length) continue;
      ticket.status = 'submitted';
      ticket.reason = 'Independent production evidence is no longer current; verify this sealed duty again.';
    } else {
      const candidate = reviewedCandidate(board, ticket.review?.snapshotId);
      if (!candidate || candidate.result?.outcome !== 'pass' || candidateCurrent(board, candidate)) continue;
      ticket.status = 'rework';
      ticket.reason = 'The reviewed candidate changed; pin the current candidate before dispatch.';
      delete ticket.review;
    }
    delete ticket.readySeq;
    changed = true;
  }
  return changed;
}
function blocker(group: LogicalGroup, reason: string, subject: string, nextAction: string, wakeOn: string, owner?: string): PlanBlocker {
  return { reason, blockedBy: subject, owner: owner ?? group.integrationOwner ?? group.groupId, nextAction, wakeOn };
}
export function commitment(board: Board, group: LogicalGroup, promise: GroupPromise) {
  const provider = promiseProvider(board, group.groupId, promise);
  const assignee = promiseProvider(board, group.groupId, promise, true)?.ticket;
  const ticket = provider?.ticket;
  const stage = ticket && board.groupAgreements?.stages.findLast(row => row.ticketId === ticket.id && row.output === provider.output && !row.superseded);
  const outstanding = promise.consumerGroupIds.filter(groupId => !excludedAlternative(board, groupId) && (!stage ||
    !inputStage(board, groupId, { ticketId: stage.ticketId, output: stage.output, generation: stage.generation })));
  const consumers = stage ? (board.groupAgreements?.consumption ?? []).filter(row => row.providerTicketId === stage.ticketId &&
    row.output === stage.output && row.generation === stage.generation).map(row => row.groupId) : [];
  return { ...promise, providerGroupId: ticket?.groupId ?? group.groupId, providerTicketId: ticket?.id, output: provider?.output ?? promise.output,
    contact: assignee?.active?.member ?? assignee?.id ?? promise.contactDuty, outstanding, consumers: [...new Set(consumers)],
    artifact: stage && { generation: stage.generation, sourceHead: stage.mainRev } };
}
function obligations(board: Board, group: LogicalGroup) {
  return (board.groups ?? []).flatMap(origin => (origin.promises ?? []).flatMap(promise =>
    origin === group || promiseProvider(board, origin.groupId, promise, true)?.ticket.groupId === group.groupId ? [{ origin, promise }] : []));
}
function groupCriteria(board: Board, group: LogicalGroup, tickets: readonly Ticket[]) {
  return (group.criteria ?? []).filter(criterion => !passedReview(board, group.groupId, criterion) &&
    !tickets.some(ticket => ticket.access === 'produce' && ticket.criteria.includes(criterion) && passedCheck(board, ticket, criterion)));
}
function groupBlockers(board: Board, group: LogicalGroup, db?: Database, freezeReviewTicketId?: string, pendingReview = false) {
  const blockers: PlanBlocker[] = [];
  if (group.state === 'paused') blockers.push(blocker(group, 'Group is paused.', group.groupId, 'Resume the responsible group.', 'group resumed'));
  const tickets = requiredTickets(board, group.groupId).filter(ticket => ticket.id !== freezeReviewTicketId);
  const finalDuty = freezeReviewTicketId && board.tickets.find(ticket => ticket.id === freezeReviewTicketId && ticket.groupId === group.groupId);
  for (const ticket of tickets) {
    if (ticket.status !== 'done') blockers.push(blocker(group, `Required duty is ${ticket.status}.`, ticket.id,
      'Settle the duty on its current inputs with verified evidence.', 'ticket settled', ticket.active?.member ?? ticket.id));
    else for (const criterion of staleProductionCriteria(board, ticket)) blockers.push(blocker(group,
      `Required production evidence for ${criterion} is no longer current.`, ticket.id,
      'Review the current version of the sealed duty.', 'group evidence recorded', ticket.id));
  }
  for (const ticket of board.tickets) if (ticket.groupId === group.groupId && ticket.active && ticket.id !== freezeReviewTicketId && !tickets.includes(ticket)) {
    blockers.push(blocker(group, 'An optional or superseded duty is still active.', ticket.id, 'Drain or close this attempt.', 'attempt settled', ticket.active.member));
  }
  for (const criterion of groupCriteria(board, group, tickets)) if (!finalDuty || !finalDuty.criteria.includes(criterion)) {
    blockers.push(blocker(group, 'Current combination evidence is missing.', criterion,
      'Use a current configured check or request a read-only group review.', 'group evidence recorded'));
  }
  for (const { origin, promise } of obligations(board, group)) {
    const row = commitment(board, origin, promise);
    if (!row.artifact || row.outstanding.length) blockers.push(blocker(group, `Commitment ${promise.promiseId} is not available to all required consumers.`,
      promise.promiseId, 'Publish and synchronize the current output, or transfer its open duty.', 'commitment available', row.contact));
  }
  for (const other of board.groups ?? []) for (const promise of other.promises ?? []) if (promise.consumerGroupIds.includes(group.groupId) &&
      !excludedAlternative(board, other.groupId)) {
    const row = commitment(board, other, promise);
    const provisionalVerifier = pendingReview && finalDuty && finalDuty.access === 'inspect' &&
      (finalDuty.phase === 'review' || finalDuty.phase === 'verify') && row.artifact &&
      [...finalDuty.inputs ?? [], ...finalDuty.edges?.filter(edge => edge.kind === 'start') ?? []]
        .some(ref => {
          const pin = inputStage(board, group.groupId, ref);
          return pin?.ticketId === row.providerTicketId && pin?.output === row.output && pin?.generation === row.artifact?.generation;
        });
    if ((!row.consumers.includes(group.groupId) && !provisionalVerifier) || row.outstanding.includes(group.groupId)) blockers.push(blocker(group,
      `Input commitment ${promise.promiseId} has not been consumed at its current version.`, promise.promiseId,
      'Consume the actual synchronized generation or record an explicit change to the obligation.', 'input consumed', row.contact));
  }
  for (const issue of board.groupAgreements?.issues ?? []) if (!issue.decision && issue.kind === 'agreement' &&
      issue.affectedRefs.length && issue.groupIds.includes(group.groupId)) {
    blockers.push(blocker(group, 'An agreement affecting declared work remains undecided.', issue.issueId, 'Decide or decline the proposal.', 'agreement decided', issue.contactTicketId));
  }
  if (db) {
    const tx = ledgerTransaction(board, db, group.groupId);
    if (tx.state.issue || tx.state.fence || unfinished(tx).length || fragmentHistory(tx).some(fragment => fragment.status !== 'generated')) blockers.push(blocker(group,
      'Unsettled provider work or remaining drafts prevent completion.', group.groupId, 'Settle the operations and publish or dispose of remaining drafts.', 'group checkpoint settled'));
    if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_collab_disputes'").get() &&
        db.query("SELECT 1 FROM workspace_collab_disputes WHERE goal_id=? AND group_id=? AND status='open' LIMIT 1").get(tx.key.goalId, group.groupId)) {
      blockers.push(blocker(group, 'An unresolved workspace dispute remains.', group.groupId, 'Resolve or supersede the compared dispute.', 'dispute resolved'));
    }
  }
  return blockers;
}

export function acceptSettledProduction(board: Board, ticket: Ticket) {
  const attemptId = ticket.history.at(-1)?.attemptId;
  if (ticket.access !== 'produce' || ticket.status !== 'submitted' || !attemptId) return;
  const proofs: AcceptanceProof[] = [];
  for (const criterion of ticket.criteria) {
    const automatic = passedCheck(board, ticket, criterion);
    if (automatic) {
      proofs.push({ kind: 'check', criterion, batchId: automatic.batchId, check: configuredTicketCheck(ticket, criterion) });
      continue;
    }
    const review = passedReview(board, ticket.groupId!, criterion, ticket);
    if (!review) return;
    proofs.push({ kind: 'review', criterion, candidateId: review.id });
  }
  const ledger = checks(board).acceptances ??= [];
  ledger.push({ ticketId: ticket.id, attemptId, proofs });
  try { acceptProductionEvidence(board, ticket.id); }
  catch (error) {
    ledger.pop();
    if (!(error instanceof PlanError) || !error.blockers.length) throw error;
  }
}

export function submitGroup(board: Board, db: Database, request: { groupId: string; planRev: number }) {
  const group = editable(board, request.groupId, request.planRev);
  for (const ticket of requiredTickets(board, group.groupId)) acceptSettledProduction(board, ticket);
  const blockers = groupBlockers(board, group, db);
  if (blockers.length) return { state: 'blocked' as const, groupId: group.groupId, blockers, nextActions: [...new Set(blockers.map(item => item.nextAction))] };
  const ticketAttempts = Object.fromEntries(requiredTickets(board, group.groupId).flatMap(ticket => {
    const last = ticket.history.at(-1);
    return last?.attemptId ? [[ticket.id, last.attemptId]] : [];
  }));
  const submitted = { groupId: group.groupId, charterRev: group.charterRev, mainRev: board.workspace!.head!,
    batchIds: (board.publications ?? []).filter(batch => batch.sourceGroup === group.groupId).map(batch => batch.batchId),
    ticketAttempts, criteria: group.criteria ?? [] };
  const previous = board.groupChecks?.submitted.findLast(row => row.groupId === group.groupId);
  if (!previous || JSON.stringify(previous) !== JSON.stringify(submitted)) checks(board).submitted.push(submitted);
  return { state: 'done' as const, blockers: [], nextActions: [], ...submitted };
}

function groupCompletion(board: Board, group: LogicalGroup, db?: Database, freezeReviewTicketId?: string, pendingReview = false) {
  const completion = board.groupChecks?.submitted.findLast(row => row.groupId === group.groupId);
  const blockers = groupBlockers(board, group, db, freezeReviewTicketId, pendingReview);
  const finalDuty = freezeReviewTicketId && board.tickets.find(ticket => ticket.id === freezeReviewTicketId && ticket.groupId === group.groupId);
  if ((!completion || completion.charterRev !== group.charterRev || requiredTickets(board, group.groupId).some(ticket =>
      ticket.id !== freezeReviewTicketId && completion.ticketAttempts[ticket.id] !== ticket.history.at(-1)?.attemptId)) && !finalDuty) {
    blockers.push(blocker(group, 'The current group result has not been closed.', group.groupId, 'Submit the group after its obligations are verified.', 'group submitted'));
  }
  return { completion, blockers };
}
export function assertGroupsComplete(board: Board, db?: Database, freezeReviewTicketId?: string, pendingReview = false) {
  if (board.workspace?.phase !== 'P1') return;
  const blockers = (board.groups ?? []).filter(group => group.required !== false && group.state !== 'discarded' && !excludedAlternative(board, group.groupId))
    .flatMap(group => groupCompletion(board, group, db, freezeReviewTicketId, pendingReview).blockers);
  if (blockers.length) throw new PlanError('Required group results are not complete.', blockers);
}

type CheckOwner = { ticketId: string; attemptId: string; version: number };
interface RequiredCandidateCheck { subjectId: string; criterion: string; check?: ConfiguredCheck; owners: CheckOwner[] }

function sealedOwners(tickets: readonly Ticket[]) {
  return tickets.flatMap(ticket => {
    const attempt = ticket.history.at(-1);
    return ticket.access === 'produce' && !ticket.active && attempt?.state === 'sealed' && attempt.attemptId && attempt.version === ticket.version
      ? [{ ticketId: ticket.id, attemptId: attempt.attemptId, version: attempt.version }] : [];
  });
}
function configuredTicketCheck(ticket: Ticket, criterion = ticket.submissionCheck): ConfiguredCheck | undefined {
  if (criterion && ticket.submissionCheck === criterion && ticket.submissionCheckDigest) {
    return { name: criterion, digest: ticket.submissionCheckDigest };
  }
}

/** Current business obligations to be re-established against the separately selected clean Git tree. */
export function requiredGroupCandidateChecks(board: Board, freezeReviewTicketId?: string): RequiredCandidateCheck[] {
  if (board.workspace?.phase !== 'P1') return [];
  const result: RequiredCandidateCheck[] = [];
  const stageDuties = new Set<string>();
  const candidateOwners = (candidate: ReviewCandidate | undefined, criterion: string) =>
    sealedOwners((candidate?.criterionOwners[criterion] ?? []).map(id => planTicket(board, id)));
  for (const group of board.groups ?? []) {
    if (group.state === 'discarded' || excludedAlternative(board, group.groupId)) continue;
    const compulsory = group.required !== false;
    // Goal coverage and plan closure both treat required duties independently of the group's charter.
    const tickets = requiredTickets(board, group.groupId).filter(ticket => ticket.id !== freezeReviewTicketId);
    for (const criterion of compulsory ? group.criteria ?? [] : []) {
      const review = passedReview(board, group.groupId, criterion);
      const automatic = !review && tickets.find(ticket => ticket.access === 'produce' && ticket.criteria.includes(criterion) &&
        (passedCheck(board, ticket, criterion) || acceptedTicket(board, ticket)?.proofs.some(proof => proof.kind === 'check' && proof.criterion === criterion)));
      const check = review?.commands[criterion] ?? (automatic ? configuredTicketCheck(automatic, criterion) : undefined);
      result.push({ subjectId: group.groupId, criterion, check, owners: review ? candidateOwners(review, criterion) :
        sealedOwners(automatic ? [automatic] : tickets.filter(ticket => ticket.criteria.includes(criterion))) });
    }
    for (const ticket of tickets) {
      const accepted = acceptedTicket(board, ticket);
      const submission = ticket.access === 'produce' ? configuredTicketCheck(ticket) : undefined;
      let submissionIncluded = false;
      for (const criterion of ticket.criteria) {
        const proof = accepted?.proofs.find(item => item.criterion === criterion);
        const candidate = proof?.kind === 'review' ? reviewedCandidate(board, proof.candidateId) :
          ticket.access === 'inspect' ? reviewedCandidate(board, ticket.history.at(-1)?.review?.snapshotId) : undefined;
        const review = candidate?.result?.outcome === 'pass' && candidateCurrent(board, candidate) ? candidate : undefined;
        const check = proof?.kind === 'check' ? proof.check :
          review?.commands[criterion] ?? (passedCheck(board, ticket, criterion) ? configuredTicketCheck(ticket, criterion) : undefined);
        result.push({ subjectId: ticket.id, criterion, check, owners: ticket.access === 'produce' ?
          sealedOwners([ticket]) : candidateOwners(review, criterion) });
        if (submission && check?.name === submission.name && check.digest === submission.digest) submissionIncluded = true;
      }
      // Submission admission is a distinct obligation, even when acceptance used a differently named check.
      if (submission && !submissionIncluded) {
        result.push({ subjectId: ticket.id, criterion: submission.name, check: submission, owners: sealedOwners([ticket]) });
      }
      for (const output of ticket.outputs ?? []) stageDuties.add(`${ticket.integrator ?? ticket.id}/${output.name}`);
    }
    if (!compulsory) continue;
    for (const { origin, promise } of obligations(board, group)) {
      const provider = promiseProvider(board, origin.groupId, promise);
      if (provider) stageDuties.add(`${provider.ticket.id}/${provider.output}`);
    }
  }
  for (const stage of board.groupAgreements?.stages ?? []) {
    const subjectId = `${stage.ticketId}/${stage.output}`;
    if (stage.superseded || !stageDuties.has(subjectId)) continue;
    const owner = planTicket(board, stage.ticketId);
    for (const criterion of stage.criteria) {
      result.push({ subjectId, criterion, check: configuredTicketCheck(owner, criterion), owners: sealedOwners([owner]) });
    }
  }
  return result;
}

export function assertGroupDiscardable(board: Board, group: LogicalGroup, db?: Database) {
  if (board.workspace?.phase !== 'P1') return;
  if (db) {
    const tx = ledgerTransaction(board, db, group.groupId);
    if (tx.state.issue || tx.state.fence || unfinished(tx).length || fragmentHistory(tx).some(fragment => fragment.status !== 'generated')) {
      throw new PlanError(`Settle outstanding drafts and operations before discarding ${group.groupId}.`);
    }
  }
  for (const { origin, promise } of obligations(board, group)) {
    const provider = promiseProvider(board, origin.groupId, promise, true);
    if (provider?.ticket.groupId === group.groupId && commitment(board, origin, promise).artifact) continue;
    if (!provider || provider.ticket.groupId === group.groupId) throw new PlanError(`Transfer unfulfilled commitment ${promise.promiseId} before discarding ${group.groupId}.`);
  }
  const conditions = board.goalPlan?.conditions.filter(condition => condition.required !== false && group.covers?.includes(condition.id)) ?? [];
  for (const condition of conditions) if (!board.groups?.some(other => other !== group && other.state !== 'discarded' &&
      !excludedAlternative(board, other.groupId) && other.covers?.includes(condition.id) && board.tickets.some(ticket =>
        ticket.groupId === other.groupId && ticket.status !== 'cancelled' && ticket.required !== false && ticket.covers?.includes(condition.id)))) {
    throw new PlanError(`Transfer required condition ${condition.id} to another responsible group before discarding ${group.groupId}.`);
  }
}

export function groupsProjection(board: Board, ownGroup?: string) {
  const agreements = agreementProjection(board, ownGroup);
  const groups = (board.groups ?? []).map(group => {
    const { completion, blockers } = group.state === 'discarded' || excludedAlternative(board, group.groupId)
      ? { completion: undefined, blockers: [] } : groupCompletion(board, group);
    const candidates = (board.groupChecks?.candidates ?? []).filter(row => row.groupId === group.groupId);
    return { groupId: group.groupId, phase: group.state === 'discarded' ? 'discarded' : excludedAlternative(board, group.groupId) ? 'excluded' :
      group.state === 'paused' ? 'paused' : !blockers.length ? 'done' : candidates.some(row => !row.result && candidateCurrent(board, row)) ? 'checking' : group.state,
      blockers: ownGroup && ownGroup !== group.groupId ? blockers.map(({ reason, owner }) => ({ reason, owner })) : blockers,
      submitted: completion, commitments: (group.promises ?? []).map(promise => commitment(board, group, promise)),
      reviews: candidates.map(candidate => ({ snapshotId: candidate.id, mainRev: candidate.mainRev, tree: candidate.tree, ticketId: candidate.ticketId,
        criteria: candidate.criteria, current: candidateCurrent(board, candidate), verdict: candidate.result?.outcome, evaluator: candidate.result?.evaluator,
        ...(!ownGroup || ownGroup === group.groupId ? { evidence: candidate.result?.proofRefs } : {}) })) };
  });
  return { groups, ...agreements };
}
