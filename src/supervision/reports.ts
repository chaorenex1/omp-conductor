import { agentProgress, type AsyncJob } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import type { PreparationProjection } from '../host/preparations.ts';
import { attemptSuperseded } from '../planning/control.ts';
import type { Assignment, Board } from '../planning/model.ts';
import { executions } from '../planning/plan.ts';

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

type ReportJobActivity = PreparationProjection & { itemsOmitted?: number; blockersOmitted?: number };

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
