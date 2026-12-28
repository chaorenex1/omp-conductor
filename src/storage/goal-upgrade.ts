import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Assignment, Board } from '../planning/model.ts';
import type { GoalPlan } from '../planning/plan.ts';
import type { ProgressReport, ReportFeedback } from '../supervision/reports.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import type { WorkspaceReceipt } from './workspace-store.ts';
import type { LegacyTicket } from './workspace-upgrade.ts';

function clarify(reason: string): never {
  throw new ContributionError('RECOVERY_REQUIRED', `Cannot upgrade the open goal: ${reason} Clarify the original record before retrying.`);
}

function revision(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max;
}

function label(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.trim() === value;
}

function goalConditions(plan: GoalPlan, previous?: GoalPlan) {
  if (!plan || !revision(plan.revision) || typeof plan.text !== 'string' || !plan.text.trim() ||
      !Array.isArray(plan.conditions) || (plan.intentRevision !== undefined && !revision(plan.intentRevision, plan.revision)) ||
      [plan.constraints, plan.exclusions].some(rules => rules !== undefined &&
        (!Array.isArray(rules) || !rules.every(text => typeof text === 'string' && !!text.trim())))) {
    clarify('The saved goal plan or its revision is malformed.');
  }
  const known = new Map(previous?.conditions.map(condition => [condition.id, condition]));
  const seen = new Set<string>();
  for (const condition of plan.conditions) {
    if (!condition || !label(condition.id) || typeof condition.text !== 'string' || !condition.text.trim()) {
      clarify(`Goal revision ${plan.revision} has a malformed condition.`);
    }
    const { id, memberNames } = condition;
    if (seen.has(id) || (memberNames !== undefined && (!Array.isArray(memberNames) || !memberNames.length ||
        !memberNames.every(label) || new Set(memberNames).size !== memberNames.length))) {
      clarify(`Condition ${id} in goal revision ${plan.revision} has duplicate or invalid scope.`);
    }
    seen.add(id);
    const prior = known.get(id);
    const same = prior && isDeepStrictEqual({ ...prior, revision: undefined }, { ...condition, revision: undefined });
    if (condition.revision === undefined) {
      condition.revision = same ? prior.revision : plan.revision;
    } else if (!revision(condition.revision, plan.revision) || (prior && (condition.revision < prior.revision ||
        (!same && condition.revision === prior.revision)))) {
      clarify(`Condition ${id} in goal revision ${plan.revision} has an inconsistent condition revision.`);
    }
  }
}

type HistoricalAssignment = Omit<Assignment, 'roleSource'> & {
  roleSource?: Assignment['roleSource'] | 'catalog' | 'temporary';
};

function roleProvenance(attempt: HistoricalAssignment, executionId: string) {
  // The early ticket format distinguished a catalog entry (even one named
  // "task") from a temporary task, but did not pin a definition or digest.
  if (attempt.roleSource === 'catalog' || attempt.roleSource === 'temporary') {
    attempt.roleSource = { kind: attempt.roleSource === 'catalog' ? 'agent' : 'task', name: attempt.role };
  }
  const stored = attempt.roleSource;
  if (!label(attempt.role) || (stored !== undefined && (!stored || stored.name !== attempt.role ||
      (stored.kind !== 'task' && stored.kind !== 'agent') || (stored.kind === 'task' && stored.name !== 'task') ||
      (stored.source !== undefined && !label(stored.source)) ||
      (stored.digest !== undefined && (typeof stored.digest !== 'string' || !/^[a-f0-9]{64}$/.test(stored.digest)))))) {
    clarify(`Execution ${executionId} has invalid host role provenance.`);
  }
  // The former host saved the effective role name, not its source or definition.
  // Neither the name nor a current definition can authenticate a retired attempt.
  attempt.roleSource ??= { kind: attempt.role === 'task' ? 'task' : 'agent', name: attempt.role };
}

export function migrateGoalIntent(board: Board): void {
  if (board.goalHistory !== undefined && !Array.isArray(board.goalHistory)) clarify('The saved goal history is malformed.');
  let previous: GoalPlan | undefined;
  const applied = new Set<number>();
  for (const entry of board.goalHistory ?? []) {
    const plan = entry?.goalPlan;
    const source = entry?.source;
    goalConditions(plan, previous);
    if (previous && plan.revision !== previous.revision + 1) {
      clarify(`Goal revision ${plan.revision} is not the recorded successor of revision ${previous.revision}.`);
    }
    const feedback = source?.kind === 'feedback' && board.control?.feedback?.find(row => row.feedbackId === source.feedbackId);
    if (!source || typeof source.text !== 'string' || !source.text.trim() ||
        (source.kind === 'legacy' ? !!previous || source.text !== plan.text :
          source.kind === 'startup' ? !!previous || plan.revision !== 1 || source.text !== board.goal || plan.text !== board.goal :
          source.kind !== 'feedback' || !previous || !feedback || !revision(feedback.feedbackId) || feedback.text !== source.text ||
          feedback.intent !== 'direction' || !revision(feedback.appliedRevision) || applied.has(feedback.feedbackId))) {
      clarify(`Goal revision ${plan.revision} has no verified instruction source.`);
    }
    if (feedback) applied.add(feedback.feedbackId);
    previous = plan;
  }
  if (board.goalPlan) {
    if (board.goalHistory && !previous) clarify('The current goal has empty instruction history.');
    goalConditions(board.goalPlan, previous);
    if (previous && !isDeepStrictEqual(previous, board.goalPlan)) {
      clarify(`Current goal revision ${board.goalPlan.revision} does not match its saved history.`);
    }
  } else if (previous || board.goalPlan === null) clarify('The current goal plan is missing.');

  if (board.executions !== undefined && !Array.isArray(board.executions)) clarify('The saved execution history is malformed.');
  for (const execution of board.executions ?? []) {
    if (!execution || !label(execution.id) || !Array.isArray(execution.history)) clarify('A saved execution record is malformed.');
    for (const attempt of execution.history) {
      if (!attempt || attempt.id !== execution.id) clarify(`Execution ${execution.id} has an unidentifiable historical attempt.`);
      roleProvenance(attempt, execution.id);
    }
  }
  const ticketIds = new Set<string>();
  for (const ticket of board.tickets) {
    if (!ticket || !label(ticket.id)) clarify('A saved ticket record has no valid identity.');
    if (ticketIds.has(ticket.id)) clarify(`Ticket ${ticket.id} has duplicate identities.`);
    if (!Array.isArray(ticket.depends) || !ticket.depends.every(label)) clarify(`Ticket ${ticket.id} has malformed dependencies.`);
    ticketIds.add(ticket.id);
  }
  for (const ticket of board.tickets) {
    const missing = ticket.depends.filter(id => !ticketIds.has(id));
    if (missing.length) {
      ticket.migrationWarning = `Clarify missing historical dependencies for ${ticket.id}: ${missing.join(', ')}.`;
    }
  }
}

type QualityFailure = { ticketId: string; attemptId: string; criterion: string };
type LegacyReport = Omit<ProgressReport, 'reason' | 'feedback'> & {
  reason: ProgressReport['reason'] | 'resolution';
  status?: string;
  replyTo?: number;
  feedback?: Omit<ReportFeedback, 'source'> | ReportFeedback[];
};

function archiveReports(board: Board) {
  const state = board.supervision;
  if (!state) return;
  const { current, history } = state as Omit<typeof state, 'current' | 'history'> & {
    current?: LegacyReport;
    history: LegacyReport[];
  };
  const convert = ({ status: _status, replyTo: _reply, reason, feedback, ...report }: LegacyReport): ProgressReport => ({
    ...report,
    reason: reason === 'resolution' ? 'manual' : reason,
    ...(feedback && { feedback: Array.isArray(feedback) ? feedback : [{ ...feedback, source: 'main' as const }] }),
  });
  state.history = history.map(convert);
  if (current) state.history.push(convert(current));
  delete state.current;
}

function removeLegacyGates(board: Board) {
  const control = board.control as (Board['control'] & { failures?: QualityFailure[]; diagnoses?: unknown; escalations?: unknown }) | undefined;
  const failureReasons = new Map<string, Map<string, string>>();
  for (const failure of control?.failures ?? []) {
    let reasons = failureReasons.get(failure.ticketId);
    if (!reasons) failureReasons.set(failure.ticketId, reasons = new Map());
    reasons.set(failure.attemptId, `Quality check failed: ${failure.criterion}`);
  }
  if (control) {
    delete control.failures;
    delete control.diagnoses;
    delete control.escalations;
  }
  for (const group of board.groups ?? []) delete (group as typeof group & { lastScheduled?: number }).lastScheduled;

  for (const ticket of board.tickets as unknown as LegacyTicket[]) {
    const status = ticket.status;
    const reasons = failureReasons.get(ticket.id);
    const prior = ticket.history.at(-1);
    const retiredReason = reasons?.values().some(reason => reason === ticket.reason);
    const obsoleteReviewBlock = prior?.review && (prior.report?.outcome === 'blocked' || prior.report?.outcome === 'reject') &&
      prior.report.summary === ticket.reason;
    if (status === 'escalated' || (status === 'blocked' && (retiredReason || obsoleteReviewBlock))) {
      ticket.status = 'rework';
      delete ticket.reason;
    } else if (retiredReason) delete ticket.reason;
    delete ticket.failures;
    delete ticket.readySeq;
    for (const attempt of ticket.history) {
      const reason = attempt.attemptId && reasons?.get(attempt.attemptId);
      const generated = reason && attempt.reason === reason && attempt.report?.outcome === 'blocked' && attempt.report.summary === reason;
      if (generated || (attempt.review && (attempt.report?.outcome === 'blocked' || attempt.report?.outcome === 'reject'))) {
        delete attempt.report;
        delete attempt.reason;
      }
    }
  }
}

export function archiveRetiredReceipts(board: Board, db: Database, reviewAttempts: ReadonlySet<string>) {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_legacy_receipts (
    goal_id TEXT NOT NULL, attempt_id TEXT NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(goal_id, attempt_id, key)
  );`);
  const { goalId } = board.workspace!;
  const archive = db.query('INSERT OR IGNORE INTO workspace_legacy_receipts VALUES (?,?,?,?)');
  const update = db.query('UPDATE workspace_receipts SET payload=? WHERE goal_id=? AND attempt_id=? AND key=?');
  for (const row of db.query<{ attempt_id: string; key: string; payload: string }, [string]>(`SELECT attempt_id,key,payload
    FROM workspace_receipts WHERE goal_id=? AND (json_extract(payload,'$.kind') IN ('plan','handoff')
      OR (json_extract(payload,'$.state')='aborted' AND json_type(payload,'$.result')='object'))`).all(goalId)) {
    const receipt = JSON.parse(row.payload) as WorkspaceReceipt;
    if (receipt.legacy) continue;
    const result = receipt.result;
    const oldCheckFailure = receipt.state === 'aborted' && result && typeof result === 'object' &&
      ('failedCheck' in result || 'qualityFailures' in result || ('code' in result && result.code === 'CHECK_FAILED'));
    if (receipt.kind !== 'plan' && !(receipt.kind === 'handoff' && reviewAttempts.has(row.attempt_id)) && !oldCheckFailure) continue;
    archive.run(goalId, row.attempt_id, row.key, row.payload);
    // A historical response's key stays used, but its body is neither current evidence nor a replayable result.
    update.run(JSON.stringify({ ...receipt, payload: null, result: null, state: 'aborted', legacy: true, publishedRevision: undefined }),
      goalId, row.attempt_id, row.key);
  }
}

export function migrateIndependentControl(board: Board, db: Database) {
  archiveReports(board);
  removeLegacyGates(board);
  db.run("DELETE FROM workspace_record_receipts WHERE goal_id=? AND owner_key LIKE 'ticket-status:%'", [board.workspace!.goalId]);
}
