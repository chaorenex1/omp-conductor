import type { Board } from '../planning/model.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';
import { executions, executionStatus } from '../planning/plan.ts';
import { issueReport, type NativeTaskRow, type ProgressReport, type Statement } from './reports.ts';

export const reportInterval = 180_000;

function snapshot(board: Board) {
  const mode = board.control?.mode ?? (board.paused ? 'paused' : 'running');
  const work = executions(board);
  const blocked = work.flatMap(execution => {
    const status = executionStatus(execution, board);
    return status === 'blocked' || (status === 'stale' && execution.active) ? [{ execution, status }] : [];
  });
  const batch = board.sealedBatches?.at(-1);
  const pending = board.publicationPending;
  const revision = board.goalPlan?.revision;
  const completed = board.goalCompletions?.some(item => item.revision === revision) ?? false;
  const attention = JSON.stringify([mode, pending?.batchId, pending?.state,
    blocked.map(({ execution, status }) => [execution.id, status])]);
  const milestone = JSON.stringify([revision, completed, batch?.batchId, work.flatMap(execution => {
    const last = execution.history.at(-1);
    return last?.state === 'sealed' && last.report?.outcome === 'submit' ? [last.attemptId] : [];
  })]);
  return { attention, milestone, work, blocked, batch, pending, revision, completed, mode };
}

function progress(board: Board, { work, blocked, batch, pending, revision, completed, mode }: ReturnType<typeof snapshot>): Statement {
  const active = work.flatMap(execution => execution.active ? [execution.name] : []);
  const evidence = blocked.slice(0, pending ? 2 : 3).map(({ execution, status }) => {
    if (status === 'stale') return `${execution.name}: goal inputs or authorization changed; the old attempt is stale.`;
    const last = execution.history.at(-1);
    return `${execution.name}: ${last?.report?.summary ?? last?.reason ?? execution.reason ?? 'Execution blocked'}`.slice(0, 300);
  });
  if (pending) evidence.push(`Unsettled worktree operation: ${pending.batchId} (${pending.state})`);
  if (batch) evidence.push(`${batch.ticketId}: ${batch.outcome === 'submit' ? 'final handoff' : 'intermediate handoff'} ${batch.batchId}`);
  evidence.push(revision === undefined ? 'No goal revision registered.' :
    `Goal r${revision}: ${completed ? 'completion recorded' : 'in progress'}.`);
  evidence.push(`Workspace r${board.workspace!.goalRev}; control: ${mode}.`);
  const open = active.length ? `${active.length} open attempts: ${active.slice(0, 6).join(', ')}${active.length > 6 ? ', …' : ''}.` : 'No open expert attempts.';
  const needsAttention = blocked.length || pending;
  return { summary: `${open} ${needsAttention ? 'Some work needs attention.' : 'No recorded execution blockers.'}`.slice(0, 500),
    evidence, next: needsAttention || mode !== 'running' ? 'Inspect execution and worktree status against the current goal.' :
      'Check actual handoff results against the current goal.' };
}

// Runs on the owner's existing job pulse. Notices are best-effort and only go to the coordinator.
export function coordinatorMonitor(store: WorkspaceStore, lease: WorkspaceLease, notify: (id: number) => void,
  started = Date.now(), interval = reportInterval, nativeTasks?: () => readonly NativeTaskRow[] | undefined) {
  const initial = store.view();
  let previous = snapshot(initial);
  let observed = initial.workspace!.goalRev;
  let lastReportAt = started;
  const seenAdvice = new Map<number, number>();
  function notifyAdvice(report: ProgressReport) {
    if (report.epoch !== lease.runEpoch) return;
    const seen = seenAdvice.get(report.id) ?? 0;
    const advice = report.feedback;
    if (!advice || advice.length <= seen) return;
    seenAdvice.set(report.id, advice.length);
    for (let i = seen; i < advice.length; i++) {
      if (advice[i]!.decision === 'adjust') {
        notify(report.id);
        break;
      }
    }
  }
  return (board: Board, now = Date.now()) => {
    const ws = board.workspace;
    if (ws?.goalId !== lease.goalId || ws.runEpoch !== lease.runEpoch || ws.coordinator?.session !== lease.session ||
        ws.recovery || board.closed) return;
    const state = board.supervision;
    const current = state?.current;
    const due = now - Math.max(lastReportAt, current?.at ?? 0) >= interval;
    if (due || ws.goalRev > observed) {
      const fresh = snapshot(board);
      const reason = previous.attention !== fresh.attention && (fresh.blocked.length || fresh.pending || previous.mode !== fresh.mode) ? 'blocker'
        : previous.milestone !== fresh.milestone ? 'milestone'
          : due ? 'interval' : undefined;
      const report = reason && store.updateSupervision(lease, latest => {
        const facts = latest.workspace!.goalRev === ws.goalRev ? fresh : snapshot(latest);
        return issueReport(latest, reason, progress(latest, facts), now, nativeTasks?.());
      });
      previous = fresh;
      observed = ws.goalRev;
      if (report) {
        lastReportAt = now;
        notify(report.id);
      }
    }
    if (current) notifyAdvice(current);
    if (state) {
      for (let i = state.history.length - 1; i >= 0; i--) {
        const report = state.history[i]!;
        if (report.epoch !== lease.runEpoch) break;
        notifyAdvice(report);
      }
    }
  };
}
