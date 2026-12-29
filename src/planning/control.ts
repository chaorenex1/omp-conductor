import guidance from '../../prompts/guidance.json';
import type { Assignment, Board, Execution } from './model.ts';
import { executions, PlanError } from './plan.ts';

interface FeedbackScope {
  conditionIds?: readonly string[];
  ticketIds?: readonly string[];
  groupIds?: readonly string[];
  outputs?: readonly { ticketId: string; output: string; generation?: number }[];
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
export interface TeamControl {
  revision: number;
  mode: 'running' | 'paused' | 'stopping' | 'stopped';
  feedback: FeedbackRecord[];
  // These old records remain readable, but cannot control live execution.
  decisions: { id: string; reason: string; goalRevision: number; revision: number }[];
  alternatives: Alternative[];
  supersededAttempts: { ticketId: string; revision: number; reason: string }[];
}

type Progress = { feedbackIds: readonly number[]; text: string };
type FeedbackEffect = { decisionRevision: number; executed: boolean; disposition?: Disposition };

function openControl(board: Board): TeamControl {
  if (!board.workspace || board.closed) throw new PlanError('This operation requires an open workspace.');
  return board.control ??= { revision: 0, mode: board.paused ? 'paused' : 'running', feedback: [], decisions: [], alternatives: [], supersededAttempts: [] };
}

function feedbackById(rows: readonly FeedbackRecord[], id: number) {
  const item = rows[id - 1];
  if (!item || item.feedbackId !== id) throw new PlanError(`Unknown feedback #${id}.`);
  return item;
}

/** Invoke at the authenticated Main boundary, not from coordinator-authored messages. */
export function receiveFeedback(board: Board, request: { text: string; intent?: FeedbackIntent; supersedes?: number }) {
  const control = openControl(board);
  if (!request.text.trim()) throw new PlanError('Original user feedback is required.');
  const intent = request.intent ?? 'direction';
  if (request.supersedes !== undefined) {
    feedbackById(control.feedback, request.supersedes);
    if (control.feedback.some(row => row.supersedes === request.supersedes)) {
      throw new PlanError(`Feedback #${request.supersedes} was already superseded.`);
    }
  }
  if (intent === 'resume' && control.mode === 'stopping') throw new PlanError(guidance.verifyStop);
  const row: FeedbackRecord = { feedbackId: control.feedback.length + 1, text: request.text, intent,
    receivedRevision: ++control.revision, supersedes: request.supersedes, decisions: [], replies: [] };
  control.feedback.push(row);
  if (intent === 'pause' && control.mode === 'running') control.mode = 'paused';
  if (intent === 'stop' && control.mode !== 'stopped') control.mode = 'stopping';
  if (intent === 'resume') control.mode = 'running';
  if (intent === 'pause' || (intent === 'stop' && control.mode === 'stopped') || intent === 'resume') {
    row.appliedRevision = row.receivedRevision;
  }
  board.paused = control.mode !== 'running';
  return row;
}

export function markFeedbackDelivered(board: Board, feedbackId: number) {
  feedbackById(openControl(board).feedback, feedbackId).delivered = true;
}

export function canConfirmControlStopped(board: Board) {
  const delivery = board.teamDeliveryPending;
  return !board.closed && board.control?.mode === 'stopping' && !board.publicationPending && (!delivery || delivery.state === 'resume') &&
    !executions(board).some(execution => execution.active);
}

/** The host calls only after confirming native children, jobs and mounted writers have drained. */
export function confirmControlStopped(board: Board) {
  const control = openControl(board);
  if (control.mode === 'stopped') return;
  if (!canConfirmControlStopped(board)) throw new PlanError('The team still owns a live or unresolved attempt, publication, or delivery.');
  control.mode = 'stopped';
  const revision = ++control.revision;
  for (const row of control.feedback) if (row.intent === 'stop' && row.appliedRevision === undefined) row.appliedRevision = revision;
}

export function applyGoalDirection(board: Board, feedbackId: number) {
  const control = board.control;
  const rows = control?.feedback ?? [];
  const record = feedbackById(rows, feedbackId);
  if (record.intent !== 'direction') throw new PlanError(`Feedback #${feedbackId} is a control instruction, not a goal update.`);
  const superseded = new Set<number>();
  for (const row of rows) if (row.supersedes !== undefined && row.supersedes <= feedbackId) superseded.add(row.supersedes);
  if (superseded.has(feedbackId)) throw new PlanError(`Feedback #${feedbackId} was superseded.`);
  if (feedbackEffect(record, undefined).executed) throw new PlanError(`Feedback #${feedbackId} was already resolved.`);
  for (let i = 0; i < feedbackId - 1; ++i) {
    const earlier = rows[i]!;
    if (earlier.intent === 'direction' && !superseded.has(earlier.feedbackId) && !feedbackEffect(earlier, undefined).executed) {
      throw new PlanError(`Apply earlier user direction #${earlier.feedbackId} before #${feedbackId}, unless the user explicitly supersedes it.`);
    }
  }
  // Older persisted goals could have applied a later row out of order. An earlier
  // unresolved row can still be applied against the current goal revision.
  record.appliedRevision = ++control!.revision;
  return record;
}

function feedbackEffect(row: FeedbackRecord, replacement: FeedbackRecord | undefined): FeedbackEffect {
  if (replacement) return { executed: true, decisionRevision: replacement.receivedRevision, disposition: 'supersede' };
  if (row.appliedRevision !== undefined) return { executed: true, decisionRevision: row.appliedRevision, disposition: 'accept' };
  const decision = row.decisions.at(-1);
  // Historical decisions are not new obligations. Preserve execution only when an old receipt already demonstrated it.
  const executed = decision !== undefined && (decision.disposition === 'decline' || decision.disposition === 'supersede' ||
    row.replies.some(reply => reply.decisionRevision === decision.revision && reply.executed));
  return { executed, decisionRevision: decision?.revision ?? row.receivedRevision, disposition: decision?.disposition };
}

export function feedbackProgressSnapshot(board: Board, request: Progress): ReadonlyMap<number, FeedbackEffect> {
  if (!request.text.trim()) throw new PlanError('Feedback progress reply is required.');
  const rows = board.control?.feedback ?? [];
  const snapshot = new Map<number, FeedbackEffect>();
  if (!request.feedbackIds.length) throw new PlanError(guidance.feedbackIds);
  for (const id of request.feedbackIds) {
    if (snapshot.has(id)) throw new PlanError(guidance.feedbackIds);
    snapshot.set(id, feedbackEffect(feedbackById(rows, id), rows.find(row => row.supersedes === id)));
  }
  return snapshot;
}

/** Record replies only after observing native delivery, and never credit progress before an effect occurred. */
export function reportFeedback(board: Board, request: Progress, sent: ReadonlyMap<number, FeedbackEffect>) {
  const now = feedbackProgressSnapshot(board, request);
  const rows = board.control!.feedback;
  for (const [id, current] of now) {
    const atSend = sent.get(id);
    if (!atSend) continue;
    const reply = { text: request.text, decisionRevision: atSend.decisionRevision,
      executed: atSend.decisionRevision === current.decisionRevision && atSend.executed && current.executed };
    const row = feedbackById(rows, id);
    if (!row.replies.some(prior => prior.text === reply.text && prior.decisionRevision === reply.decisionRevision && prior.executed === reply.executed)) {
      row.replies.push(reply);
    }
  }
}

export function feedbackStatus(board: Board) {
  const rows = board.control?.feedback ?? [];
  const replacements = new Map<number, FeedbackRecord>();
  for (const row of rows) if (row.supersedes !== undefined) replacements.set(row.supersedes, row);
  return rows.map(row => {
    const effect = feedbackEffect(row, replacements.get(row.feedbackId));
    const replied = effect.executed && row.replies.some(reply => reply.decisionRevision === effect.decisionRevision && reply.executed);
    return { ...row, disposition: effect.disposition, executed: effect.executed, replied };
  });
}

export function attemptSuperseded(board: Board, execution: Pick<Execution, 'id'> & Partial<Pick<Execution, 'name' | 'active'>>, attempt: Assignment) {
  if (board.control?.supersededAttempts.some(change => change.ticketId === execution.id && (attempt.controlRevision ?? 0) < change.revision)) return true;
  if (attempt.revokedByGoalRevision !== undefined || goalInputsChanged(board, execution, attempt)) return true;
  // Native peers retain the admission claim, not mutations made to the stored attempt after admission.
  const admissionClaim = attempt.state === 'active' || attempt.state === 'starting' || attempt.state === 'unknown';
  const active = execution.active ?? (admissionClaim && attempt.attemptId && attempt.goalRevision !== undefined &&
    (board.goalPlan?.revision ?? 0) > attempt.goalRevision ? executions(board).find(row => row.id === execution.id)?.active : undefined);
  return active?.revokedByGoalRevision !== undefined && active.attemptId === attempt.attemptId;
}

function goalInputsChanged(board: Board, execution: { id: string; name?: string }, attempt: Assignment) {
  const goal = board.goalPlan;
  // Old receipts without goal pins remain history, not evidence of a goal revision.
  if (attempt.goalRevision === undefined) return false;
  if ((goal?.intentRevision ?? 0) > attempt.goalRevision) return true;
  let name = execution.name;
  const pinned = attempt.conditionRevisions;
  let matched = 0;
  for (const condition of goal?.conditions ?? []) {
    if (condition.memberNames) {
      name ??= executions(board).find(item => item.id === execution.id)?.name;
      if (!name || !condition.memberNames.includes(name)) continue;
    }
    if (!pinned || !Object.hasOwn(pinned, condition.id) || pinned[condition.id] !== condition.revision) return true;
    matched++;
  }
  if (pinned) for (const id in pinned) {
    if (Object.hasOwn(pinned, id) && matched-- === 0) return true;
  }
  return false;
}

/** Keep an observed revocation irreversible even if a later update restores the previous scope. */
export function revokeChangedGoalInputs(board: Board, revision: number) {
  for (const execution of executions(board)) {
    const revoke = (attempt: Assignment) => {
      if (attempt.revokedByGoalRevision === undefined && goalInputsChanged(board, execution, attempt)) {
        attempt.revokedByGoalRevision = revision;
      }
    };
    if (execution.active) revoke(execution.active);
    for (const attempt of execution.history) revoke(attempt);
  }
}
