import type { Board } from '../planning/model.ts';
import { freezeVerificationCurrent } from '../delivery/freeze-binding.ts';

export interface Statement { summary: string; evidence: string[]; next: string }
type Reason = 'interval' | 'blocker' | 'milestone' | 'manual' | 'resolution';
interface Feedback extends Omit<Statement, 'next'> {
  at: number;
  decision: 'adjust' | 'confirm';
  inspectedRevision: number;
}
export interface ProgressReport extends Statement {
  id: number;
  epoch: number;
  coordinator: string;
  at: number;
  reason: Reason;
  status: 'pending' | 'confirmed' | 'adjust' | 'answered';
  revision: number;
  head?: string;
  replyTo?: number;
  feedback?: Feedback;
}
export interface SupervisionState {
  current?: ProgressReport;
  history: ProgressReport[];
  final?: { at: number; epoch: number; coordinator: string; summary: string; commit?: string };
}

export function issueReport(board: Board, reason: Reason, statement: Statement, now = Date.now(), replyTo?: number) {
  const ws = board.workspace!;
  const state: SupervisionState = board.supervision ??= { history: [] };
  const prior = state.current;
  if (reason === 'resolution') {
    if (!prior || prior.status !== 'adjust' || prior.id !== replyTo) throw new Error('No matching open correction. Inspect board.supervision.');
    if (statement.evidence.every(item => prior.evidence.includes(item))) throw new Error('Provide new evidence of the correction.');
    prior.status = 'answered';
  } else if (prior && prior.status !== 'confirmed') {
    throw new Error(prior.status === 'adjust' ? 'Resolve the outstanding correction first.' : 'Main has not reviewed the current report yet.');
  }
  if (prior) {
    state.history.push(prior);
    if (state.history.length > 6) state.history.shift();
  }
  const report: ProgressReport = { ...statement, id: (prior?.id ?? 0) + 1, epoch: ws.runEpoch, coordinator: ws.coordinatorMember!,
    at: now, reason, status: 'pending', revision: ws.goalRev, head: ws.head, replyTo };
  state.current = report;
  return report;
}

export function finalReport(board: Board) {
  const ws = board.workspace!;
  if (!ws.coordinatorMember || !board.hostMainSid) return;
  const state: SupervisionState = board.supervision ??= { history: [] };
  const delivery = board.delivery;
  const delivered = board.closed && delivery && delivery.state !== 'pending' ? delivery : undefined;
  state.final = { at: Date.now(), epoch: ws.runEpoch, coordinator: ws.coordinatorMember,
    summary: delivered?.state ?? (board.control?.mode === 'stopped' ? 'stopped' : 'unfinished'), commit: delivered?.commit };
}

export function needsCorrection(board: Board) {
  const current = board.supervision?.current;
  return current?.status === 'adjust' || current?.reason === 'resolution' && current.status === 'pending';
}

export function currentReport(board: Board, id: number) {
  const report = board.supervision?.current;
  if (!report || report.id !== id) throw new Error('The report is not current. Read board.supervision again.');
  return report;
}

// The report is a claim. Inspection reads independent evidence from the current
// board, not text or purported counts supplied by its author.
export function inspectReport(board: Board, id: number) {
  const report = currentReport(board, id);
  const ws = board.workspace!;
  const freeze = board.freeze;
  const tickets = board.tickets;
  const batches = board.publications ?? [];
  const groups = board.groups ?? [];
  return {
    report, revision: ws.goalRev, head: ws.head, changedSinceReport: report.epoch !== ws.runEpoch || report.revision !== ws.goalRev,
    goal: board.goal.slice(0, 500), control: board.control?.mode, closed: board.closed,
    decisions: board.control?.decisions.slice(-4).map(d => ({ id: d.id, reason: d.reason.slice(0, 200) })),
    totalTickets: tickets.length, done: tickets.filter(t => t.status === 'done').length,
    groups: groups.slice(0, 12).map(g => ({ name: g.name, groupId: g.groupId, state: g.state, workRev: g.workRev, syncedRev: g.syncedRev })),
    tickets: tickets.slice(-12).map(t => {
      const last = t.history.at(-1);
      return { id: t.id, name: t.name, group: t.groupId, version: t.version, status: t.status, reason: t.reason?.slice(0, 180),
        active: t.active?.member, attempt: last?.attemptId, outcome: last?.report?.outcome,
        evidence: last?.report?.evidence.slice(0, 2).map(line => line.slice(0, 160)) };
    }),
    totalBatches: batches.length, publications: batches.slice(-3).map(b => ({ batch: b.batchId, group: b.sourceGroup,
      revision: b.publishedRev, paths: b.paths.slice(0, 10), totalPaths: b.paths.length, diskReceipts: b.diskReceipts.length })),
    pending: board.publicationPending, submitted: board.groupChecks?.submitted.slice(-12).map(g => g.groupId),
    verification: freeze && { state: freeze.state === 'verified' && !board.closed && !freezeVerificationCurrent(board) ? 'stale' : freeze.state,
      failure: freeze.failure?.reason.slice(0, 240), review: freeze.review?.result?.outcome,
      checks: freeze.checks?.map(({ name, outcome }) => ({ name, outcome })) },
    delivery: board.delivery?.state,
    ...(tickets.length > 12 || groups.length > 12 || batches.length > 3 ? { more: 'Use board selectors and board_query for complete records.' } : {}),
  };
}

export type Inspection = { goalId: string; epoch: number; reportId: number; revision: number };
export function recordFeedback(board: Board, id: number, proof: Inspection | undefined, feedback: Omit<Feedback, 'at' | 'inspectedRevision'>) {
  const ws = board.workspace!;
  const report = currentReport(board, id);
  if (report.status !== 'pending') throw new Error('This report already has a decision.');
  if (proof?.goalId !== ws.goalId || proof.epoch !== ws.runEpoch || proof.reportId !== id || proof.revision !== ws.goalRev) {
    throw new Error('Inspect the current report and latest workspace evidence before giving feedback.');
  }
  report.feedback = { ...feedback, at: Date.now(), inspectedRevision: proof.revision };
  report.status = feedback.decision === 'adjust' ? 'adjust' : 'confirmed';
  return report;
}
