import { agentProgress, type AsyncJob } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { preparationOwnerState, projectPreparations, type PreparationProjection, type PreparationView } from '../host/preparations.ts';
import { attemptSuperseded } from '../planning/control.ts';
import type { Assignment, Board } from '../planning/model.ts';
import { publicPlans } from '../planning/team-todo.ts';
import { teamNameOf } from '../storage/workspace-store.ts';
import { executions, executionStatus, goalSource, type GoalSource } from '../planning/plan.ts';

export type ReportedGit = { state: 'committed'; commit: string } | { state: 'no_change' | 'not_committed' | 'blocked' };
export interface Statement { summary: string; evidence: string[]; next: string; git?: ReportedGit }
type Reason = 'interval' | 'blocker' | 'milestone' | 'manual';
export interface ReportFeedback extends Pick<Statement, 'summary' | 'evidence'> {
  source: 'main';
  at: number;
  decision: 'adjust' | 'confirm';
  inspectedRevision?: number;
}
export type NativeTaskRow = Pick<AsyncJob, 'type' | 'status' | 'agentId' | 'latestDetails'> &
  Partial<Pick<AsyncJob, 'id' | 'generation'>>;
export interface OmpTaskActivity {
  executionId: string;
  attemptId: string;
  member: string;
  status: NativeTaskRow['status'];
  stale?: true;
  currentTool?: string;
  toolCount?: number;
}

export function publicOmpTasks(board: Board, jobs?: readonly NativeTaskRow[]) {
  const epoch = board.workspace?.runEpoch;
  if (!jobs?.length || epoch === undefined) return [];
  const attempts = new Map<string, { attempt: Assignment; stale?: true }>();
  const key = (id: string, generation: number | undefined) => `${id}\0${generation ?? ''}`;
  for (const execution of executions(board)) {
    const add = (attempt: Assignment) => {
      if (attempt.runEpoch === epoch && attempt.attemptId && attempt.nativeJob) {
        attempts.set(key(attempt.nativeJob.id, attempt.nativeJob.generation), {
          attempt, stale: attemptSuperseded(board, execution, attempt) || undefined,
        });
      }
    };
    for (const prior of execution.history) add(prior);
    if (execution.active) add(execution.active);
  }
  const activity: OmpTaskActivity[] = [];
  for (const job of jobs) {
    if (job.type !== 'task' || !job.id || !job.agentId) continue;
    const match = attempts.get(key(job.id, job.generation));
    if (!match || match.attempt.member !== job.agentId) continue;
    const { attempt, stale } = match;
    const progress = agentProgress(job.latestDetails, job.agentId);
    const row: OmpTaskActivity = { executionId: attempt.id, attemptId: attempt.attemptId!, member: attempt.member, status: job.status, stale };
    if (progress?.id === job.agentId) {
      if (typeof progress.currentTool === 'string') row.currentTool = progress.currentTool.slice(0, 64);
      if (typeof progress.toolCount === 'number') row.toolCount = progress.toolCount;
    }
    activity.push(row);
  }
  return activity;
}

function boundedOmpTasks(board: Board, jobs?: readonly NativeTaskRow[]) {
  if (!jobs) return;
  const activity = publicOmpTasks(board, jobs);
  const limit = 12;
  if (activity.length <= limit) return { ompTasks: activity };
  const ompTasks: OmpTaskActivity[] = [];
  for (const running of [true, false]) {
    for (let i = activity.length - 1; i >= 0 && ompTasks.length < limit; i--) {
      const row = activity[i]!;
      if ((row.status === 'running') === running) ompTasks.push(row);
    }
  }
  return { ompTasks, ompTasksOmitted: activity.length - ompTasks.length };
}

type ReportJobActivity = PreparationProjection & { itemsOmitted?: number; blockersOmitted?: number };

function boundedJobActivity(board: Board, recordedOnly = false): ReportJobActivity {
  const activity = projectPreparations(board, recordedOnly ? 'unknown' : preparationOwnerState(board));
  const limit = 12;
  const { items, blockers, counts } = activity;
  if (items.length <= limit && blockers.length <= limit) return activity;
  const shown: PreparationView[] = [];
  const priority = (row: PreparationView) => row.phase === 'settled' ? 2 : row.blocker || row.needsVerification ? 0 : 1;
  for (let level = 0; level < 3 && shown.length < limit; level++) {
    for (let i = items.length - 1; i >= 0 && shown.length < limit; i--) {
      if (priority(items[i]!) === level) shown.push(items[i]!);
    }
  }
  return { counts,
    items: shown,
    blockers: blockers.slice(-limit),
    ...(items.length > limit ? { itemsOmitted: items.length - limit } : {}),
    ...(blockers.length > limit ? { blockersOmitted: blockers.length - limit } : {}),
  };
}

export interface ProgressReport extends Statement {
  id: number;
  epoch: number;
  coordinator: string;
  at: number;
  reason: Reason;
  revision: number;
  goalRevision?: number;
  mainRev?: string;
  /** Virtual revision in older reports. */
  head?: string;
  feedback?: ReportFeedback[];
  ompTasks?: (OmpTaskActivity | (Omit<OmpTaskActivity, 'executionId'> & { ticketId: string }))[];
  ompTasksOmitted?: number;
  jobActivity?: ReportJobActivity;
}
export interface SupervisionState {
  current?: ProgressReport;
  history: ProgressReport[];
  /** Older closed-goal snapshots only. */
  final?: { at: number; epoch: number; coordinator: string; summary: string; commit?: string };
}

function hasGitReport(report: ProgressReport | undefined): report is ProgressReport & { git: ReportedGit } {
  return !!report?.git;
}

/** Reports are accepted as statements, not independently verified Git evidence. */
export function latestGitReport(board: Board) {
  const state = board.supervision;
  const current = state?.current;
  return hasGitReport(current) ? current : state?.history.findLast(hasGitReport);
}

export function issueReport(board: Board, reason: Reason, statement: Statement, now = Date.now(), jobs?: readonly NativeTaskRow[]) {
  const ws = board.workspace!;
  if (!ws.coordinatorMember) throw new Error('The active coordinator has no report identity.');
  const state: SupervisionState = board.supervision ??= { history: [] };
  if (state.current) state.history.push(state.current);
  const report: ProgressReport = { ...statement, id: (state.history.at(-1)?.id ?? 0) + 1, epoch: ws.runEpoch, coordinator: ws.coordinatorMember,
    at: now, reason, revision: ws.goalRev, goalRevision: board.goalPlan?.revision, mainRev: ws.head,
    jobActivity: boundedJobActivity(board), ...boundedOmpTasks(board, jobs) };
  state.current = report;
  return report;
}

function sourceReference(source: GoalSource | undefined) {
  if (source) return { kind: source.kind, feedbackId: source.feedbackId };
}

type ReportReference = { teamId: string; reportId: number };
function reportById(board: Board, { teamId, reportId }: ReportReference) {
  if (board.workspace?.goalId !== teamId) throw new Error('This supervision report belongs to a different team.');
  const state = board.supervision;
  const report = state?.current?.id === reportId ? state.current : state?.history.findLast(row => row.id === reportId);
  if (!report) throw new Error('No supervision report has that ID. Read board.supervision for available IDs.');
  return report;
}

// The report is a claim. Inspection reads independent evidence from the current
// board, not text or purported counts supplied by its author.
export function inspectReport(board: Board, reference: ReportReference, jobs?: readonly NativeTaskRow[], recordedOnly = false) {
  const report = reportById(board, reference);
  const ws = board.workspace!;
  const tickets = board.tickets;
  const members = executions(board);
  const shared = board.publications ?? [];
  const batches = board.sealedBatches ?? [];
  const currentGoal = board.goalPlan;
  const completion = board.goalCompletions?.find(item => item.revision === currentGoal?.revision);
  const groups = board.groups ?? [];
  const plans = publicPlans(board);
  const jobActivity = boundedJobActivity(board, recordedOnly);
  const reportGoalSource = report.goalRevision === undefined ? undefined : sourceReference(goalSource(board, report.goalRevision));
  return {
    teamId: ws.goalId, teamName: teamNameOf(board), teamTask: board.goal, projectGoal: board.projectGoal ?? board.goal,
    report, revision: ws.goalRev, mainRev: ws.head,
    owned: !recordedOnly, liveJobEvidence: jobs ? 'observed' : 'unverified',
    changedSinceReport: report.epoch !== ws.runEpoch || report.revision !== ws.goalRev || report.goalRevision !== currentGoal?.revision ||
      !recordedOnly && !!report.jobActivity && JSON.stringify(report.jobActivity) !== JSON.stringify(jobActivity),
    ...boundedOmpTasks(board, jobs),
    jobActivity,
    goal: (currentGoal?.text ?? board.goal).slice(0, 500),
    goalRevision: currentGoal?.revision,
    goalSource: sourceReference(goalSource(board)),
    reportGoalSource,
    goalConditions: currentGoal?.conditions.slice(0, 12).map(condition => ({ ...condition, text: condition.text.slice(0, 180) })),
    completion, control: board.control?.mode, closed: board.closed,
    totalTickets: tickets.length,
    totalExecutions: members.length,
    totalPlans: plans.length,
    plans: plans.slice(-12).map(({ list, ...plan }) => {
      const steps: Record<string, number> = {};
      for (const phase of list) for (const item of phase.items) steps[item.status] = (steps[item.status] ?? 0) + 1;
      return { ...plan, steps };
    }),
    groups: groups.slice(0, 12).map(g => ({ name: g.name, groupId: g.groupId, state: g.state, workRev: g.workRev, syncedRev: g.syncedRev })),
    tickets: tickets.slice(-12).map(t => ({ id: t.id, name: t.name, group: t.groupId, recordStatus: t.recordStatus,
      recordRev: t.recordRev, assignee: t.assignee, executionIds: t.executionIds?.slice(0, 12) })),
    executions: members.slice(-12).map(e => {
      const last = e.history.at(-1);
      const facts = e.active ?? last;
      const evidence = last?.report?.evidence.slice(0, 2).map(line => line.slice(0, 160));
      return { executionId: e.id, name: e.name, groupId: e.groupId, status: executionStatus(e, board), reason: e.reason?.slice(0, 180),
        active: e.active?.member, activeState: e.active?.state, activeAttempt: e.active?.attemptId,
        attempt: last?.attemptId, attemptState: last?.state, outcome: last?.report?.outcome,
        roleSource: facts?.roleSource, goalRevision: facts?.goalRevision, conditionRevisions: facts?.conditionRevisions,
        revokedByGoalRevision: facts?.revokedByGoalRevision,
        ...(last?.report?.detail ? { evidencePreview: evidence } : { evidence }) };
    }),
    handoffs: batches.slice(-3).map(b => ({ batch: b.batchId, executionId: b.ticketId, attemptId: b.producerAttemptId, outcome: b.outcome,
      realRev: b.realRev, sharedRev: b.sharedRev, goalRevision: b.goalRevision, conditionRevisions: b.conditionRevisions,
      issuerSuperseded: b.issuerSuperseded, referencedBatchId: b.referencedBatchId, paths: b.paths.slice(0, 10) })),
    publications: shared.slice(-3).map(b => ({ batch: b.batchId, group: b.sourceGroup,
      revision: b.publishedRev, paths: b.paths.slice(0, 10) })),
    delivery: board.teamDelivery, deliveryPending: board.teamDeliveryPending,
    pending: board.publicationPending,
    ...(tickets.length > 12 || members.length > 12 || groups.length > 12 || batches.length > 3 || shared.length > 3 || plans.length > 12 ||
      (currentGoal?.conditions.length ?? 0) > 12
      ? { more: 'Use board selectors and board_query for complete records.' } : {}),
  };
}

export function recordFeedback(board: Board, reference: ReportReference, feedback: Pick<ReportFeedback, 'decision' | 'summary' | 'evidence'>) {
  const report = reportById(board, reference);
  if (report.epoch !== board.workspace!.runEpoch) throw new Error('Reports from earlier coordinator runs are read-only.');
  const opinions = report.feedback ??= [];
  if (!opinions.some(item => item.decision === feedback.decision && item.summary === feedback.summary &&
      item.evidence.length === feedback.evidence.length && item.evidence.every((line, index) => line === feedback.evidence[index]))) {
    opinions.push({ ...feedback, source: 'main', at: Date.now() });
  }
  return report;
}
