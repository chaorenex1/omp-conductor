import type { Database } from 'bun:sqlite';
import { reconcileGroupInputs } from './agreements.ts';
import { fragmentHistory, ledgerTransaction } from './checkpoints.ts';
import { recordCollaborationInput } from './collaboration.ts';
import { freezeVerificationCurrent } from './freeze-binding.ts';
import type { Assignment, Board, Ticket } from './model.ts';
import {
  closeAttempt, logicalGroup, planCoverage, planTicket, planWaits, readyPlan, recordPlanArtifact, refreshPlan,
  PlanError, type MilestoneRef, type PlanBlocker,
} from './plan.ts';

export interface FeedbackScope {
  conditionIds?: readonly string[];
  ticketIds?: readonly string[];
  groupIds?: readonly string[];
  outputs?: readonly (MilestoneRef & { output: string })[];
}
type FeedbackIntent = 'direction' | 'pause' | 'stop' | 'resume';
type Disposition = 'accept' | 'decline' | 'defer' | 'supersede';
interface FeedbackDecision {
  disposition: Disposition;
  reason: string;
  goalRevision: number;
  revision: number;
  scope?: FeedbackScope;
  tickets: string[];
  successors: string[];
  replacementId?: number;
}
export interface FeedbackRecord {
  feedbackId: number;
  text: string;
  scope?: FeedbackScope;
  intent: FeedbackIntent;
  receivedRevision: number;
  appliedRevision?: number;
  delivered?: true;
  supersedes?: number;
  decisions: FeedbackDecision[];
  replies: { text: string; decisionRevision: number; executed: boolean }[];
}
interface Alternative {
  id: string;
  groups: readonly string[];
  head: string;
  criteria: readonly string[];
  choice?: { groupId: string; reason: string; evidence: readonly string[]; feedbackId?: number };
}
export interface QualityFailureInput {
  ticketId: string;
  receiptId: string;
  attemptId: string;
  criterion: string;
  evidence: readonly string[];
}
export interface QualityFailure extends QualityFailureInput {
  count: number;
  ticketVersion: number;
  pendingDrafts?: string[];
  retirement?: { opKey: string; reason: string; retiredChanges: string[] };
}
interface Diagnosis {
  failure: string;
  diagnosticTicketId: string;
  diagnosticVersion: number;
  resolution?: { plan: string; changes: string; verification: string; attemptId: string };
}
interface Escalation {
  failure: string;
  strategy: 'split' | 'reroute' | 'user-decision';
  reason: string;
  successorIds: readonly string[];
  feedbackId?: number;
}
export interface TeamControl {
  revision: number;
  mode: 'running' | 'paused' | 'stopping' | 'stopped';
  feedback: FeedbackRecord[];
  decisions: { id: string; reason: string; goalRevision: number; revision: number }[];
  alternatives: Alternative[];
  failures: QualityFailure[];
  diagnoses: Diagnosis[];
  escalations: Escalation[];
  supersededAttempts: { ticketId: string; revision: number; reason: string }[];
}

type Roles = Readonly<Record<string, unknown>> | undefined;
const isP1 = (board: Board) => board.workspace?.phase === 'P1';
const goalRevision = (board: Board) => board.goalPlan?.revision ?? 0;
const currentDecision = (feedback: FeedbackRecord) => feedback.decisions.at(-1);
const isRequired = (ticket: Ticket) => ticket.required !== false && ticket.status !== 'cancelled';

function openControl(board: Board): TeamControl {
  if (!isP1(board) || board.closed) throw new PlanError('This operation requires an open P1 workspace.');
  return board.control ??= { revision: 0, mode: 'running', feedback: [], decisions: [], alternatives: [], failures: [],
    diagnoses: [], escalations: [], supersededAttempts: [] };
}
function nonblank(value: string, description: string): string {
  const result = value.trim();
  if (!result) throw new PlanError(`${description} is required.`);
  return result;
}
function evidence(items: readonly string[]) {
  if (!items.length || items.some(item => !item.trim())) throw new PlanError('Provide nonempty evidence references.');
  return items;
}
function feedbackById(control: TeamControl, id: number) {
  const item = control.feedback[id - 1];
  if (!item || item.feedbackId !== id) throw new PlanError(`Unknown feedback #${id}.`);
  return item;
}
function feedbackRows(control: TeamControl, ids: readonly number[]) {
  if (!ids.length || new Set(ids).size !== ids.length) throw new PlanError('Provide distinct feedback IDs.');
  return ids.map(id => feedbackById(control, id));
}
function checkScope(board: Board, scope?: FeedbackScope): FeedbackScope | undefined {
  if (!scope) return;
  for (const id of scope.conditionIds ?? []) if (!board.goalPlan?.conditions.some(c => c.id === id)) {
    throw new PlanError(`Unknown goal condition ${id}.`);
  }
  for (const id of scope.ticketIds ?? []) planTicket(board, id);
  for (const id of scope.groupIds ?? []) logicalGroup(board, id);
  for (const ref of scope.outputs ?? []) {
    const provider = planTicket(board, ref.ticketId);
    if (!provider.outputs?.some(output => output.name === ref.output) || (ref.generation !== undefined &&
        provider.planArtifacts?.[ref.output]?.generation !== ref.generation)) throw new PlanError(`Unknown or stale output ${ref.ticketId}/${ref.output}.`);
  }
  return scope;
}

function needsTicket(ticket: Ticket, includes: (id: string) => boolean) {
  return ticket.depends.some(includes) || ticket.inputs?.some(ref => includes(ref.ticketId)) ||
    ticket.edges?.some(edge => (edge.kind === 'start' || edge.kind === 'accept') && includes(edge.ticketId)) ||
    ticket.outputs?.some(output => output.prerequisites?.some(ref => includes(ref.ticketId)));
}
function matchesScopeTicket(ticket: Ticket, scope: FeedbackScope) {
  return scope.ticketIds?.includes(ticket.id) || (ticket.groupId && scope.groupIds?.includes(ticket.groupId)) ||
    ticket.covers?.some(condition => scope.conditionIds?.includes(condition));
}
function scopeOutputs(board: Board, scope: FeedbackScope) {
  const outputs = [...scope.outputs ?? []];
  for (const ticket of board.tickets) {
    if (!matchesScopeTicket(ticket, scope) || scope.outputs?.some(ref => ref.ticketId === ticket.id)) continue;
    for (const [output, artifact] of Object.entries(ticket.planArtifacts ?? {})) if (artifact.state === 'available') {
      outputs.push({ ticketId: ticket.id, output, generation: artifact.generation });
    }
  }
  return outputs;
}
function scopeTickets(board: Board, scope: FeedbackScope): Set<string> {
  const affected = new Set<string>();
  const scopedOutputs = new Map<string, Set<string>>();
  for (const output of scope.outputs ?? []) {
    let names = scopedOutputs.get(output.ticketId);
    if (!names) scopedOutputs.set(output.ticketId, names = new Set());
    names.add(output.output);
  }
  const hasScopedOutput = (ref: MilestoneRef) => ref.output !== undefined && scopedOutputs.get(ref.ticketId)?.has(ref.output);
  for (const ticket of board.tickets) if (ticket.status !== 'cancelled' && (
    (matchesScopeTicket(ticket, scope) && !scopedOutputs.has(ticket.id)) || ticket.inputs?.some(hasScopedOutput) ||
    (ticket.active ?? ticket.history.at(-1))?.inputVersions?.some(hasScopedOutput) ||
    ticket.edges?.some(edge => (edge.kind === 'start' || edge.kind === 'accept') && hasScopedOutput(edge)) ||
    ticket.outputs?.some(output => output.prerequisites?.some(hasScopedOutput)))) affected.add(ticket.id);
  for (;;) {
    const size = affected.size;
    for (const ticket of board.tickets) if (ticket.status !== 'cancelled' && !affected.has(ticket.id) &&
      needsTicket(ticket, id => affected.has(id))) affected.add(ticket.id);
    if (affected.size === size) break;
  }
  for (const id of scopedOutputs.keys()) affected.add(id);
  return affected;
}
function scoped(scope?: FeedbackScope): scope is FeedbackScope {
  return Boolean(scope?.conditionIds?.length || scope?.ticketIds?.length || scope?.groupIds?.length || scope?.outputs?.length);
}

/** Invoke at the authenticated Main boundary, not from coordinator-authored messages. */
export function receiveFeedback(board: Board, request: { text: string; scope?: FeedbackScope; intent?: FeedbackIntent; supersedes?: number }) {
  const control = openControl(board);
  const text = nonblank(request.text, 'Original user feedback');
  const scope = checkScope(board, request.scope);
  const intent = request.intent ?? 'direction';
  const previous = request.supersedes === undefined ? undefined : feedbackById(control, request.supersedes);
  if (previous && currentDecision(previous)?.disposition === 'supersede') throw new PlanError(`Feedback #${request.supersedes} was already superseded.`);
  if (intent === 'resume' && control.mode === 'stopping') throw new PlanError('Verify that already-started work has settled before resuming a stopped team.');
  const feedbackId = control.feedback.length + 1;
  const receivedRevision = ++control.revision;
  const row: FeedbackRecord = { feedbackId, text, scope, intent, receivedRevision, supersedes: previous?.feedbackId, decisions: [], replies: [] };
  control.feedback.push(row);
  if (previous) previous.decisions.push({ disposition: 'supersede', reason: `Replaced by user feedback #${feedbackId}.`, goalRevision: goalRevision(board),
    revision: receivedRevision, tickets: [], successors: [], replacementId: feedbackId });
  if (intent === 'pause' && control.mode !== 'stopping' && control.mode !== 'stopped') control.mode = 'paused';
  if (intent === 'stop' && control.mode !== 'stopped') control.mode = 'stopping';
  if (intent === 'resume') control.mode = 'running';
  if ((intent === 'pause' && control.mode === 'paused') || (intent === 'stop' && control.mode === 'stopped') || intent === 'resume') {
    row.appliedRevision = receivedRevision;
  }
  board.paused = control.mode !== 'running';
  refreshPlan(board);
  return row;
}

export function markFeedbackDelivered(board: Board, feedbackId: number) {
  feedbackById(openControl(board), feedbackId).delivered = true;
}

/** The host calls only after confirming actual children, native jobs, and mounted writers have drained. */
export function confirmControlStopped(board: Board) {
  const control = openControl(board);
  if (control.mode === 'stopped') return;
  if (control.mode !== 'stopping' || board.tickets.some(ticket => ticket.active || ticket.pendingCancellation) || board.publicationPending) {
    throw new PlanError('The team still owns a live or unresolved attempt or publication.');
  }
  control.mode = 'stopped';
  const revision = ++control.revision;
  for (const row of control.feedback) if (row.intent === 'stop' && row.appliedRevision === undefined) row.appliedRevision = revision;
}

function revisionApplies(board: Board, ticket: Ticket, revision: number) {
  const changes = board.control?.supersededAttempts;
  if (!changes) return false;
  return changes.some(change => change.ticketId === ticket.id && revision < change.revision);
}

export function reopenProducer(board: Board, ticketId: string, reason: string) {
  const control = openControl(board);
  const ticket = planTicket(board, ticketId);
  if (ticket.access !== 'produce' || ticket.status === 'cancelled') throw new PlanError(`No production duty to reopen for ${ticketId}.`);
  invalidateTicket(control, ticket, nonblank(reason, 'Rework reason'), ++control.revision);
  refreshPlan(board);
  return ticket;
}
function invalidateTicket(control: TeamControl, ticket: Ticket, reason: string, revision: number) {
  control.supersededAttempts.push({ ticketId: ticket.id, revision, reason });
  if (ticket.active || ticket.status === 'cancelled' || ticket.status === 'escalated' || ticket.status === 'blocked') return;
  ticket.status = 'rework';
  ticket.reason = reason;
  delete ticket.readySeq;
}

export function decideFeedback(board: Board, request: {
  feedbackIds: readonly number[]; disposition: Disposition; reason: string; expectedGoalRev: number;
  scope?: FeedbackScope; successorIds?: readonly string[]; replacementId?: number;
}, db?: Database) {
  const control = openControl(board);
  if (request.expectedGoalRev !== goalRevision(board)) throw new PlanError(`Stale goal plan; expected revision ${goalRevision(board)}.`);
  const reason = nonblank(request.reason, 'Decision reason');
  const suppliedScope = checkScope(board, request.scope);
  const rows = feedbackRows(control, request.feedbackIds);
  const successors = [...new Set(request.successorIds ?? [])];
  for (const id of successors) if (planTicket(board, id).status === 'cancelled') throw new PlanError(`Successor ${id} was cancelled.`);
  const replacement = request.replacementId === undefined ? undefined : feedbackById(control, request.replacementId);
  if (request.disposition === 'supersede' && (!replacement || rows.some(row => row.feedbackId >= replacement.feedbackId))) {
    throw new PlanError('Supersession requires a newer feedback ID.');
  }
  const plans = rows.map(row => {
    const previous = currentDecision(row);
    if (previous && previous.disposition !== 'defer') throw new PlanError(`Feedback #${row.feedbackId} already has a final decision; reference its replacement instead.`);
    const originalScope = suppliedScope ?? row.scope;
    const scope = originalScope && row.intent === 'direction' && request.disposition === 'accept'
      ? { ...originalScope, outputs: scopeOutputs(board, originalScope) } : originalScope;
    if (row.intent !== 'direction' && request.disposition === 'decline') throw new PlanError('A direct user control instruction cannot be declined; record a replacement instruction.');
    if (row.intent === 'direction' && request.disposition === 'accept' && !scoped(scope) && !successors.length) {
      throw new PlanError('An accepted direction requires affected work, output, or successor duties.');
    }
    const tickets = scoped(originalScope) ? [...scopeTickets(board, originalScope)] : [];
    if (row.intent === 'direction' && request.disposition === 'accept' && !tickets.length && !successors.length) {
      throw new PlanError('Assign a duty for this direction before recording acceptance.');
    }
    return { row, scope, tickets };
  });
  const revision = ++control.revision;
  const changed = new Set<string>();
  for (const { row, scope, tickets } of plans) {
    if (row.intent === 'direction' && request.disposition === 'accept') {
      for (const id of tickets) if (!changed.has(id)) {
        changed.add(id);
        invalidateTicket(control, planTicket(board, id), reason, revision);
      }
      for (const ref of scope?.outputs ?? []) {
        const artifact = planTicket(board, ref.ticketId).planArtifacts?.[ref.output];
        if (artifact?.state === 'available') recordPlanArtifact(board, ref, { ...artifact, state: 'withdrawn', availableTo: [] });
      }
      if (db) {
        const groups = new Set(tickets.map(id => planTicket(board, id).groupId!));
        for (const groupId of groups) recordCollaborationInput(board, db, { kind: 'outdated', groupId,
          key: `feedback:${row.feedbackId}:${revision}`, targetRev: board.workspace?.head,
          summary: `A decision on user feedback #${row.feedbackId} supersedes these duties; verify current requirements before continuing.` });
      }
    }
    row.decisions.push({ disposition: request.disposition, reason, scope, tickets, successors,
      goalRevision: request.expectedGoalRev, revision, replacementId: replacement?.feedbackId });
  }
  if (db && request.disposition === 'accept' && rows.some(row => row.intent === 'direction')) reconcileGroupInputs(board, db);
  else refreshPlan(board);
  return rows;
}

function feedbackExecuted(board: Board, row: FeedbackRecord, decision: FeedbackDecision): boolean {
  if (decision.disposition === 'defer') return false;
  if (decision.disposition === 'decline' || decision.disposition === 'supersede') return true;
  if (row.intent !== 'direction') return row.appliedRevision !== undefined;
  const replacementIds = new Set(decision.successors.flatMap(id => {
    const previous = planTicket(board, id).successorOf;
    return previous ? [previous] : [];
  }));
  return [...decision.successors, ...decision.tickets.filter(id => !replacementIds.has(id))].every(id => {
    const ticket = planTicket(board, id);
    return ticket.status === 'done' && ticket.history.some(attempt => attempt.state === 'sealed' && attempt.report?.outcome === 'submit' &&
      attempt.controlRevision !== undefined && attempt.controlRevision >= decision.revision);
  });
}

/** Count a reply only at the successfully delivered Main progress boundary. */
export function reportFeedback(board: Board, request: { feedbackIds: readonly number[]; text: string },
  sent?: ReadonlyMap<number, { decisionRevision: number; executed: boolean }>) {
  const control = openControl(board);
  const text = nonblank(request.text, 'Feedback progress reply');
  const rows = feedbackRows(control, request.feedbackIds).map(row => {
    const decision = currentDecision(row);
    if (!decision) throw new PlanError(`Record the decision for feedback #${row.feedbackId} before reporting progress.`);
    const atSend = sent?.get(row.feedbackId);
    if (sent && atSend?.decisionRevision !== decision.revision) throw new PlanError(`The decision for feedback #${row.feedbackId} changed in flight.`);
    return { row, decision, executedAtSend: atSend?.executed ?? true };
  });
  for (const { row, decision, executedAtSend } of rows) {
    const reply = { text, decisionRevision: decision.revision, executed: executedAtSend && feedbackExecuted(board, row, decision) };
    if (!row.replies.some(prior => prior.text === text && prior.decisionRevision === reply.decisionRevision && prior.executed === reply.executed)) {
      row.replies.push(reply);
    }
  }
  return feedbackStatus(board).filter(item => request.feedbackIds.includes(item.feedbackId));
}

export function recordTeamDecision(board: Board, request: { id: string; reason: string; expectedGoalRev: number }) {
  const control = openControl(board);
  if (request.expectedGoalRev !== goalRevision(board)) throw new PlanError(`Stale goal plan; expected revision ${goalRevision(board)}.`);
  const id = nonblank(request.id, 'Decision ID');
  const reason = nonblank(request.reason, 'Decision and basis');
  const prior = control.decisions.findLast(item => item.id === id);
  if (prior?.goalRevision === request.expectedGoalRev) {
    if (prior.reason !== reason) throw new PlanError(`Decision ${id} is already recorded for this goal revision.`);
    return prior;
  }
  const decision = { id, reason, goalRevision: request.expectedGoalRev, revision: ++control.revision };
  control.decisions.push(decision);
  if (prior && prior.reason !== reason) for (const ticket of board.tickets) {
    if (ticket.decisionRefs?.includes(id) || ticket.blockedByDecisions?.includes(id)) {
      invalidateTicket(control, ticket, `Decision ${id} changed.`, decision.revision);
    }
  }
  refreshPlan(board);
  return decision;
}

export function hasCurrentDecision(board: Board, id: string) {
  if (!isP1(board)) return board.decisions.includes(id);
  return !!board.control?.decisions.some(item => item.id === id);
}

export function feedbackStatus(board: Board) {
  return (board.control?.feedback ?? []).map(row => {
    const decision = currentDecision(row);
    const executed = decision !== undefined && feedbackExecuted(board, row, decision);
    const replied = executed && row.replies.some(reply => reply.decisionRevision === decision.revision && reply.executed);
    return { ...row, disposition: decision?.disposition, executed, replied };
  });
}

export function controlEntryBlockers(board: Board, ticket?: Ticket, attempt?: Assignment): PlanBlocker[] {
  if (!isP1(board)) return [];
  const freeze = board.freeze;
  const review = freeze?.review;
  const frozenReview = freeze?.state === 'verifying' && review && ticket?.access === 'inspect' && ticket.id === review.ticketId &&
    ticket.review?.snapshotId === review.snapshotId;
  if (freeze && !frozenReview && (freeze.state === 'freezing' || freeze.state === 'verifying' ||
      (freeze.state === 'verified' && freezeVerificationCurrent(board)))) {
    return [{ reason: `Final Git verification is ${freeze.state}.`, blockedBy: 'final-verification', owner: 'coordinator',
      nextAction: 'Wait for settlement or explicitly reopen the plan.', wakeOn: 'freeze released' }];
  }
  const stopped = board.control?.mode;
  if (stopped && stopped !== 'running') return [{ reason: `Team control is ${stopped}.`, blockedBy: 'team-control', owner: 'Main',
    nextAction: 'Verify the in-flight work and apply the current user instruction.', wakeOn: 'team resumed' }];
  if (!ticket) return [];
  if (ticket.pendingCancellation) return [{ reason: 'Draft retirement is waiting for the mounted checkpoint to settle.',
    blockedBy: ticket.pendingCancellation, owner: 'coordinator', nextAction: 'Verify the retirement receipt before changing this duty.',
    wakeOn: 'draft retirement settled' }];
  const pending = unresolvedFailureDrafts(board, ticket.id);
  if (pending) return [{ reason: 'The failed attempt has preserved drafts that need explicit disposition.', blockedBy: pending.attemptId,
    owner: 'coordinator', nextAction: 'Inspect the failed evidence, then explicitly retire its drafts to prepare a clean same-ticket attempt.',
    wakeOn: 'failed drafts retired' }];
  const diagnosis = board.control?.diagnoses.find(item => item.diagnosticTicketId === ticket.id && !item.resolution);
  if (diagnosis && (ticket.access !== 'inspect' || ticket.version !== diagnosis.diagnosticVersion)) {
    return [{ reason: 'The assigned diagnostic revision is no longer current and read-only.', blockedBy: diagnosis.failure,
      owner: 'coordinator', nextAction: 'Cancel and reassign the diagnostic duty.', wakeOn: 'diagnosis assigned' }];
  }
  if (excludedAlternative(board, ticket.groupId)) return [{ reason: 'Another alternative was selected.', blockedBy: ticket.groupId!, owner: 'coordinator',
    nextAction: 'Retain this branch as excluded evidence; use the selected group.', wakeOn: 'alternative selected' }];
  if (attempt && revisionApplies(board, ticket, attempt.controlRevision ?? 0)) return [{ reason: 'This attempt predates a change to its authority.',
    blockedBy: ticket.id, owner: 'coordinator', nextAction: 'Drain the old attempt and dispatch a new duty.', wakeOn: 'new attempt' }];
  const quality = qualityBlocker(board, ticket);
  return quality ? [quality] : [];
}

export function attemptSuperseded(board: Board, ticket: Ticket, attempt: Assignment) {
  return isP1(board) && revisionApplies(board, ticket, attempt.controlRevision ?? 0);
}

export function assertWorkspaceControlWrite(board: Board, ticketId: string) {
  if (!isP1(board)) return;
  const ticket = planTicket(board, ticketId);
  const blockers = ticket.access === 'produce' ? controlEntryBlockers(board, ticket, ticket.active) : controlEntryBlockers(board);
  if (blockers.length) throw new PlanError(blockers[0]!.reason, blockers);
}

export function assertPublicationAllowed(board: Board, ticketId: string) {
  if (!isP1(board)) return;
  assertWorkspaceControlWrite(board, ticketId);
  const ticket = planTicket(board, ticketId);
  if (ticket.access !== 'produce') throw new PlanError('Read-only duties cannot publish production changes.');
  if (board.paused || logicalGroup(board, ticket.groupId!).state === 'paused') throw new PlanError('Publication is paused.');
  const alternative = board.control?.alternatives.find(item => ticket.groupId && item.groups.includes(ticket.groupId));
  if (alternative && alternative.choice?.groupId !== ticket.groupId) throw new PlanError(`Alternative ${alternative.id} has no publication authority for ${ticket.groupId}.`);
  for (const row of board.control?.feedback ?? []) {
    const decision = currentDecision(row);
    if (row.intent !== 'direction' || (decision && decision.disposition !== 'defer')) continue;
    const scope = decision?.scope ?? row.scope;
    if (!scoped(scope) || scopeTickets(board, scope).has(ticketId)) {
      throw new PlanError(`User feedback #${row.feedbackId} may affect this publication; record the decision first.`);
    }
  }
}

export function assertControlFinishable(board: Board) {
  if (!isP1(board)) return;
  if (board.paused || (board.control && board.control.mode !== 'running')) throw new PlanError('Cannot finish while the team is paused or stopping.');
  const open = feedbackStatus(board).find(row => !row.executed || !row.replied);
  if (open) throw new PlanError(`User feedback #${open.feedbackId} is not resolved, executed and answered.`);
  const alternative = board.control?.alternatives.find(item => !item.choice);
  if (alternative) throw new PlanError(`Choose an alternative for ${alternative.id} before finishing.`);
  if (board.publicationPending) throw new PlanError('A pending publication must be reconciled before finishing.');
  const pending = board.tickets.find(ticket => ticket.pendingCancellation || unresolvedFailureDrafts(board, ticket.id));
  if (pending) throw new PlanError(`Draft disposition for ${pending.id} must settle before finishing.`);
}

export function declareAlternatives(board: Board, request: { id: string; groups: readonly string[]; criteria: readonly string[] }) {
  const control = openControl(board);
  const id = nonblank(request.id, 'Alternative set ID');
  const groups = request.groups.map(group => logicalGroup(board, group));
  const head = groups[0]?.source.head;
  const valid = groups.length >= 2 && new Set(request.groups).size === groups.length &&
    groups.every(group => group.state !== 'discarded' && group.source.head === head && group.head === head &&
      !board.tickets.some(ticket => ticket.groupId === group.groupId && (ticket.active || Object.values(ticket.planArtifacts ?? {}).some(artifact => artifact.state === 'available'))) &&
      !board.publications?.some(entry => entry.sourceGroup === group.groupId));
  if (!valid || !head || control.alternatives.some(set => set.id === id || set.groups.some(group => request.groups.includes(group)))) {
    throw new PlanError('Alternatives must be distinct, uncommitted groups with the same verified source revision and no active work.');
  }
  if (!request.criteria.length) throw new PlanError('Alternatives require shared comparison criteria.');
  const alternative = { id, groups: request.groups, head, criteria: request.criteria.map(c => nonblank(c, 'Comparison criterion')) };
  control.alternatives.push(alternative);
  control.revision++;
  return alternative;
}

export function excludedAlternative(board: Board, groupId?: string) {
  return !!groupId && isP1(board) && !!board.control?.alternatives.some(item => item.choice && item.choice.groupId !== groupId && item.groups.includes(groupId));
}

export function chooseAlternative(board: Board, request: { id: string; groupId: string; reason: string; evidence: readonly string[]; feedbackId?: number },
  db?: Database) {
  const control = openControl(board);
  const alternative = control.alternatives.find(item => item.id === request.id);
  if (!alternative || alternative.choice || !alternative.groups.includes(request.groupId) || logicalGroup(board, request.groupId).state === 'discarded') {
    throw new PlanError('Choose a live, undecided alternative group.');
  }
  if (request.feedbackId !== undefined) feedbackById(control, request.feedbackId);
  const excluded = new Set(alternative.groups.filter(id => id !== request.groupId));
  const tickets = new Set(board.tickets.filter(t => t.groupId && excluded.has(t.groupId)).map(t => t.id));
  const stranded = board.tickets.find(t => t.status !== 'cancelled' && !tickets.has(t.id) && (needsTicket(t, id => tickets.has(id)) ||
    (t.integrator && tickets.has(t.integrator))));
  const promise = board.groups?.find(group => !excluded.has(group.groupId) && group.state !== 'discarded' &&
    group.promises?.some(p => p.consumerGroupIds.some(consumer => excluded.has(consumer))));
  if (stranded || promise) throw new PlanError(`Replan the dependency on an excluded alternative: ${stranded?.id ?? promise?.groupId}.`);
  alternative.choice = { groupId: request.groupId, reason: nonblank(request.reason, 'Selection reason'),
    evidence: evidence(request.evidence), feedbackId: request.feedbackId };
  control.revision++;
  if (db) reconcileGroupInputs(board, db);
  else refreshPlan(board);
  return alternative;
}

function latestFailure(board: Board, id: string) {
  return board.control?.failures.findLast(failure => failure.ticketId === id);
}
function qualityBlocker(board: Board, ticket: Ticket): PlanBlocker | undefined {
  const failure = latestFailure(board, ticket.id);
  if (!failure || failure.count < 2) return;
  if (failure.count >= 3) {
    const escalation = board.control?.escalations.find(item => item.failure === failure.receiptId);
    if (escalation && escalation.strategy !== 'split') return;
    return { reason: 'Repeated verified quality failures require escalation.', blockedBy: failure.receiptId,
      owner: 'coordinator', nextAction: escalation ? 'Complete and verify the assigned successor duties.' : 'Record a split, revised route, or explicit user decision.',
      wakeOn: 'quality escalation resolved' };
  }
  const diagnosis = board.control?.diagnoses.find(item => item.failure === failure.receiptId);
  if (diagnosis?.resolution) return;
  return { reason: 'The second verified quality failure requires an independent diagnosis.', blockedBy: diagnosis?.diagnosticTicketId ?? failure.receiptId,
    owner: 'coordinator', nextAction: 'Assign and verify a read-only diagnosis; record the revised repair and verification plan.', wakeOn: 'diagnosis resolved' };
}

function unresolvedFailureDrafts(board: Board, ticketId: string) {
  return board.control?.failures.find(row => row.ticketId === ticketId && row.pendingDrafts?.length && !row.retirement);
}

export function assertFailedDraftRetirement(board: Board, ticketId: string, version: number, attemptId: string) {
  const control = openControl(board);
  const ticket = planTicket(board, ticketId);
  const failure = control.failures.find(row => row.ticketId === ticketId && row.attemptId === attemptId);
  const freeze = controlEntryBlockers(board).find(item => item.blockedBy === 'final-verification');
  if (freeze) throw new PlanError(freeze.reason, [freeze]);
  if (!failure || ticket.version !== version || ticket.active || ticket.pendingCancellation || ticket.status === 'cancelled' ||
      !ticket.history.some(row => row.attemptId === attemptId)) {
    throw new PlanError('Retire only the drafts of a verified failed attempt on its current inactive ticket.');
  }
  return { ticket, failure };
}

export function recordFailedDraftRetirement(board: Board, request: {
  ticketId: string; version: number; attemptId: string; opKey: string; reason: string; retiredChanges: string[];
}) {
  const { failure } = assertFailedDraftRetirement(board, request.ticketId, request.version, request.attemptId);
  failure.retirement ??= { opKey: request.opKey, reason: request.reason, retiredChanges: request.retiredChanges };
  refreshPlan(board);
}

/** Called by the trusted verifier in the failed receipt transaction, never directly from tool arguments. */
export function recordQualityFailure(board: Board, request: QualityFailureInput, db?: Database): QualityFailure {
  const control = openControl(board);
  const prior = control.failures.find(item => item.receiptId === request.receiptId);
  if (prior) {
    if (prior.ticketId !== request.ticketId || prior.attemptId !== request.attemptId || prior.criterion !== request.criterion ||
        prior.evidence.length !== request.evidence.length || prior.evidence.some((item, index) => item !== request.evidence[index])) {
      throw new PlanError('The quality receipt was already used for a different result.');
    }
    return prior;
  }
  const ticket = planTicket(board, request.ticketId);
  const attempt = ticket.active ?? ticket.history.at(-1);
  if (ticket.access !== 'produce' || ticket.status === 'cancelled' || !attempt || attempt.attemptId !== request.attemptId ||
    (attempt.state !== 'active' && attempt.state !== 'sealed') || attemptSuperseded(board, ticket, attempt) || attempt.version !== ticket.version) {
    throw new PlanError('The verified failure no longer identifies the affected production attempt.');
  }
  // A late verifier may not apply another reject to the same attempt after rework has already been ordered.
  if (control.failures.some(item => item.ticketId === request.ticketId && item.attemptId === request.attemptId)) {
    throw new PlanError('This production attempt already has a verified quality failure.');
  }
  nonblank(request.receiptId, 'Quality receipt ID');
  const criterion = nonblank(request.criterion, 'Failed criterion');
  evidence(request.evidence);
  const pendingDrafts = db && fragmentHistory(ledgerTransaction(board, db, ticket.groupId!))
    .filter(fragment => fragment.ticketId === ticket.id && fragment.attemptId === request.attemptId).map(fragment => fragment.id);
  if (ticket.active) closeAttempt(board, attempt, 'blocked', `Quality check failed: ${criterion}`, [...request.evidence]);
  const result: QualityFailure = { ...request, count: ticket.failures + 1, ticketVersion: ticket.version,
    ...(pendingDrafts?.length ? { pendingDrafts } : {}) };
  control.failures.push(result);
  control.revision++;
  ticket.failures = result.count;
  ticket.status = result.count >= 3 ? 'escalated' : result.count === 2 ? 'blocked' : 'rework';
  ticket.reason = `Quality check failed: ${criterion}`;
  refreshPlan(board);
  return result;
}

function editableFailure(board: Board, id: string, version: number, count: number) {
  const ticket = planTicket(board, id);
  const failure = latestFailure(board, id);
  if (ticket.version !== version || ticket.active || !failure || (count === 2 ? failure.count !== 2 : failure.count < 3) || !qualityBlocker(board, ticket)) {
    throw new PlanError(`No current ${count === 2 ? 'diagnostic' : 'escalation'} obligation for ${id} at version ${version}.`);
  }
  return { ticket, failure };
}

export function assertDiagnosticRevisionEditable(board: Board, ticketId: string) {
  if (board.control?.diagnoses.some(row => row.diagnosticTicketId === ticketId && !row.resolution)) {
    throw new PlanError('An assigned diagnostic revision cannot change; cancel it and assign a new read-only duty.');
  }
}

export function assignDiagnosis(board: Board, request: { ticketId: string; diagnosticTicketId: string; version: number }) {
  const control = openControl(board);
  const { failure } = editableFailure(board, request.ticketId, request.version, 2);
  const diagnostic = planTicket(board, request.diagnosticTicketId);
  const waiting = new Set([request.ticketId]);
  for (;;) {
    const size = waiting.size;
    for (const ticket of board.tickets) if (!waiting.has(ticket.id) && needsTicket(ticket, id => waiting.has(id))) waiting.add(ticket.id);
    if (waiting.size === size) break;
  }
  const existing = control.diagnoses.find(item => item.failure === failure.receiptId);
  if (existing?.diagnosticTicketId === diagnostic.id && existing.diagnosticVersion === diagnostic.version && diagnostic.access === 'inspect') return existing;
  if (diagnostic.access !== 'inspect' || diagnostic.active || diagnostic.history.length || diagnostic.status === 'cancelled' || waiting.has(diagnostic.id) ||
    (existing && planTicket(board, existing.diagnosticTicketId).status !== 'cancelled') ||
    control.diagnoses.some(item => item.diagnosticTicketId === diagnostic.id)) {
    throw new PlanError('Assign a new independent, read-only diagnosis that does not wait on the failing duty.');
  }
  const assignment: Diagnosis = { failure: failure.receiptId, diagnosticTicketId: diagnostic.id, diagnosticVersion: diagnostic.version };
  if (existing) Object.assign(existing, assignment);
  else control.diagnoses.push(assignment);
  control.revision++;
  return existing ?? assignment;
}

export function resolveDiagnosis(board: Board, request: { ticketId: string; version: number; plan: string; changes: string; verification: string }) {
  const control = openControl(board);
  const { ticket, failure } = editableFailure(board, request.ticketId, request.version, 2);
  const diagnosis = control.diagnoses.find(item => item.failure === failure.receiptId);
  if (!diagnosis) throw new PlanError('Assign an independent diagnostic duty first.');
  const diagnostic = planTicket(board, diagnosis.diagnosticTicketId);
  const report = diagnostic.history.at(-1);
  const producer = ticket.history.find(entry => entry.attemptId === failure.attemptId);
  if (diagnostic.access !== 'inspect' || diagnostic.version !== diagnosis.diagnosticVersion || report?.version !== diagnosis.diagnosticVersion ||
    diagnostic.status !== 'done' || report.state !== 'sealed' || report.report?.outcome !== 'submit' || !report.attemptId ||
    !report.sid || !producer?.sid || report.member === producer.member || report.sid === producer.sid) {
    throw new PlanError('The diagnosis is missing an independent sealed report.');
  }
  diagnosis.resolution = { attemptId: report.attemptId, plan: nonblank(request.plan, 'Revised plan'),
    changes: nonblank(request.changes, 'Changes from the failed approach'), verification: nonblank(request.verification, 'Verification method') };
  ticket.version++;
  ticket.status = 'rework';
  control.revision++;
  refreshPlan(board);
  return diagnosis;
}

export function resolveEscalation(board: Board, request: { ticketId: string; version: number; strategy: Escalation['strategy'];
  reason: string; successorIds?: readonly string[]; feedbackId?: number }) {
  const control = openControl(board);
  const { ticket, failure } = editableFailure(board, request.ticketId, request.version, 3);
  if (control.escalations.some(item => item.failure === failure.receiptId)) throw new PlanError('The escalation already has a route.');
  const successorIds = [...new Set(request.successorIds ?? [])];
  const successors = successorIds.map(id => planTicket(board, id));
  if (request.strategy === 'split' && (!successors.length || successors.some(item => item.successorOf !== ticket.id || !isRequired(item)) ||
    ticket.covers?.some(condition => !successors.some(item => item.covers?.includes(condition))))) {
    throw new PlanError('Split escalation requires successor duties covering the original conditions.');
  }
  if (request.strategy !== 'split' && successorIds.length) throw new PlanError('Successor IDs are only valid for a split escalation.');
  if (request.strategy === 'user-decision') {
    const decision = request.feedbackId === undefined ? undefined : currentDecision(feedbackById(control, request.feedbackId));
    if (decision?.disposition !== 'accept' || !decision.tickets.includes(ticket.id)) {
      throw new PlanError('Record the actual user decision for this duty before resuming it.');
    }
  }
  const result = { failure: failure.receiptId, strategy: request.strategy, reason: nonblank(request.reason, 'Escalation decision'),
    successorIds, feedbackId: request.feedbackId };
  control.escalations.push(result);
  if (request.strategy !== 'split') {
    ticket.version++;
    ticket.status = 'rework';
  }
  control.revision++;
  refreshPlan(board);
  return result;
}

export function hasVerifiedQualitySuccessors(board: Board, ticket: Ticket) {
  const failure = latestFailure(board, ticket.id);
  const split = failure && board.control?.escalations.find(item => item.failure === failure.receiptId && item.strategy === 'split');
  return split && split.successorIds.every(id => planTicket(board, id).status === 'done');
}

export function occupiedDispatchSlots(board: Board, now = Date.now()) {
  let occupied = 0;
  for (const { active } of board.tickets) if (active && (active.state !== 'reserved' || (active.reservedUntil ?? Infinity) > now)) occupied++;
  return occupied;
}

export function dispatchPlan(board: Board, roles: Roles, capacity: number, eligible?: (ticket: Ticket) => boolean) {
  if (!Number.isSafeInteger(capacity) || capacity < 0) throw new PlanError('Supply the actual nonnegative native dispatch capacity.');
  const occupied = occupiedDispatchSlots(board);
  const available = Math.max(0, capacity - occupied);
  const ready = available ? readyPlan(board, roles, available, eligible) : [];
  return { available, occupied, ids: ready.map(ticket => ticket.id),
    state: ready.length ? 'dispatch' as const : occupied ? 'wait' as const : 'blocked' as const,
    blockers: ready.length ? [] : planWaits(board, roles) };
}

export function planProgress(board: Board, roles?: Roles) {
  const waits = new Map(planWaits(board, roles).map(item => [item.id, item.blockers]));
  return { coverage: planCoverage(board), mode: board.control?.mode ?? (board.paused ? 'paused' : 'running'),
    groups: (board.groups ?? []).map(group => ({ groupId: group.groupId, head: group.head, workRev: group.workRev,
      state: group.state, excluded: excludedAlternative(board, group.groupId), tickets: board.tickets.filter(ticket => ticket.groupId === group.groupId)
        .map(ticket => ({ id: ticket.id, status: ticket.status, member: ticket.active?.member ?? ticket.history.at(-1)?.member,
          duty: ticket.active?.state, reason: ticket.reason, blockers: waits.get(ticket.id) ?? [], failures: ticket.failures })) })) };
}

export function attemptContext(board: Board, ticketId: string) {
  const ticket = planTicket(board, ticketId);
  const group = logicalGroup(board, ticket.groupId!);
  const diagnosis = board.control?.diagnoses.find(item => item.diagnosticTicketId === ticketId);
  const failure = diagnosis ? board.control?.failures.find(item => item.receiptId === diagnosis.failure) : latestFailure(board, ticketId);
  const last = ticket.history.at(-1);
  return { conditions: board.goalPlan?.conditions.filter(item => ticket.covers?.includes(item.id)) ?? [],
    decisions: (board.control?.feedback ?? []).flatMap(item => {
      const decision = currentDecision(item);
      if (!decision || decision.disposition !== 'accept' || (!decision.tickets.includes(ticketId) && !decision.successors.includes(ticketId))) return [];
      return [{ feedbackId: item.feedbackId, reason: decision.reason, goalRevision: decision.goalRevision }];
    }),
    namedDecisions: [...new Set([...(ticket.decisionRefs ?? []), ...(ticket.blockedByDecisions ?? [])])]
      .flatMap(id => board.control?.decisions.findLast(item => item.id === id) ?? []),
    inputVersions: ticket.active?.inputVersions ?? [], head: group.head, checkpointId: group.checkpointId,
    previous: last ? { member: last.member, outcome: last.report?.outcome ?? last.state, reason: last.reason, evidence: last.report?.evidence } : undefined,
    failure, diagnosis: failure ? board.control?.diagnoses.find(item => item.failure === failure.receiptId)?.resolution : undefined,
    nextAction: qualityBlocker(board, ticket)?.nextAction ?? 'Use the current authorization and report verified evidence.' };
}
