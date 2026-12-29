import { preparationOwnerState, projectPreparations, type PreparationProjection } from '../host/preparations.ts';
import type { Board } from '../planning/model.ts';
import { isUnsealedSubmission } from '../publication/publication-state.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';
import { executions, executionStatus } from '../planning/plan.ts';
import { issueReport, type NativeTaskRow, type ProgressReport, type Statement } from './reports.ts';

export const reportInterval = 180_000;

function snapshot(board: Board, { counts, blockers, items }: PreparationProjection) {
  const mode = board.control?.mode ?? (board.paused ? 'paused' : 'running');
  const work = executions(board);
  const blocked = work.flatMap(execution => {
    const status = executionStatus(execution, board);
    return status === 'blocked' || (status === 'stale' && execution.active) ? [{ execution, status }] : [];
  });
  const batch = board.sealedBatches?.at(-1);
  const pending = board.publicationPending;
  const delivery = board.teamDelivery;
  const deliveryPending = board.teamDeliveryPending;
  const deliveryBlocked = delivery?.state === 'conflict' || delivery?.state === 'partial' || delivery?.state === 'recovery_required';
  const revision = board.goalPlan?.revision;
  const completed = board.goalCompletions?.some(item => item.revision === revision) ?? false;
  const unresolvedJobs = counts.preparing + counts.cancelPending + counts.cleaning > 0 || blockers.length > 0;
  const attention = JSON.stringify([mode, pending?.batchId, pending?.state,
    deliveryBlocked && [delivery.id, delivery.state, delivery.remaining, delivery.conflicts],
    blocked.map(({ execution, status }) => [execution.id, status])]);
  const delivered = delivery?.state === 'delivered' ? delivery.id : undefined;
  const milestone = JSON.stringify([revision, completed, board.workspace?.head, delivered, batch?.batchId, work.flatMap(execution => {
    const last = execution.history.at(-1);
    return last?.state === 'sealed' && last.report?.outcome === 'submit' ? [last.attemptId] : [];
  })]);
  const nextJob = blockers[0] ?? (unresolvedJobs ? items.find(row => row.cancelPending || row.phase === 'cleaning') ??
    items.find(row => row.phase === 'requested' || row.phase === 'preparing') : undefined);
  return { attention, milestone, work, blocked, batch, pending, delivery, deliveryPending, deliveryBlocked,
    revision, completed, mode, counts, blockers, unresolvedJobs, nextJob };
}

function progress(board: Board, { work, blocked, batch, pending, delivery, deliveryPending, deliveryBlocked,
  revision, completed, mode, counts, blockers, unresolvedJobs, nextJob }: ReturnType<typeof snapshot>): Statement {
  const active = work.flatMap(execution => execution.active ? [execution.name] : []);
  const evidence = blocked.slice(0, pending ? 2 : 3).map(({ execution, status }) => {
    if (status === 'stale') return `${execution.name}: goal inputs or authorization changed; the old attempt is stale.`;
    const last = execution.history.at(-1);
    const summary = last?.report?.summary ?? last?.reason ?? execution.reason ?? 'Execution blocked';
    return `${execution.name}: ${last?.report?.detail ? 'Handoff report preview: ' : ''}${summary}`.slice(0, 300);
  });
  if (pending) evidence.push(`Unsettled worktree operation: ${pending.batchId} (${pending.state})`);
  if (delivery) evidence.push(`Team delivery ${delivery.id}: ${delivery.state}; ${delivery.written} paths written, ${delivery.remaining} remaining.`);
  if (deliveryPending) evidence.push(`Delivery ${deliveryPending.id} is pending: ${deliveryPending.state}.`);
  for (const row of blockers.slice(0, 3)) {
    if (row.blocker) evidence.push(`${row.name}: ${row.blocker.reason}`.slice(0, 300));
    else evidence.push(`${row.name}: ${row.phase}; verify outstanding native job or cleanup evidence.`);
  }
  if (batch) {
    const kind = batch.outcome === 'ready' ? 'intermediate handoff' : isUnsealedSubmission(batch) ? 'unsealed submission' : 'final handoff';
    evidence.push(`${batch.ticketId}: ${kind} ${batch.batchId}`);
  }
  evidence.push(revision === undefined ? 'No goal revision registered.' :
    `Goal r${revision}: ${completed ? 'completion recorded' : 'in progress'}.`);
  evidence.push(`Workspace r${board.workspace!.goalRev}; control: ${mode}.`);
  const open = active.length ? `${active.length} open attempts: ${active.slice(0, 6).join(', ')}${active.length > 6 ? ', …' : ''}.` : 'No open expert attempts.';
  const needsAttention = blocked.length || pending || deliveryBlocked || deliveryPending || unresolvedJobs;
  const jobs = unresolvedJobs || counts.admitted
    ? `Native jobs: ${counts.preparing} preparing, ${counts.admitted} admitted, ${counts.cancelPending} cancellation pending, ${counts.cleaning} cleaning. `
    : '';
  return { summary: `${jobs}${open} ${needsAttention ? 'Some work needs attention.' : 'No recorded execution blockers.'}`.slice(0, 500),
    evidence, next: nextJob?.next
      ?? (unresolvedJobs ? 'Inspect the original job and recovery status; confirm admission, cancellation or resource release before relaunching.'
        : needsAttention || mode !== 'running' ? 'Inspect execution and worktree status against the current goal.'
          : 'Check saved and merged branch results against the current goal.') };
}

function jobChanges({ counts, blockers }: PreparationProjection) {
  // Durations are sampled, not new evidence. Preparation writes need not advance goalRev.
  return JSON.stringify([counts, blockers.map(row => [row.id, row.phase, row.blocker?.reason, row.outstanding])]);
}

// Reads supplied observations from owner wakes, with a one-shot deadline for the next periodic report.
export function coordinatorMonitor(store: WorkspaceStore, lease: WorkspaceLease, notify: (id: number) => void,
  started = Date.now(), interval = reportInterval, nativeTasks?: () => readonly NativeTaskRow[] | undefined) {
  const initial = store.view();
  const initialActivity = projectPreparations(initial, preparationOwnerState(initial));
  let previous = snapshot(initial, initialActivity);
  let previousJobs = jobChanges(initialActivity);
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
  function nextDueAt(board: Board) {
    const ws = board.workspace;
    if (ws?.goalId !== lease.goalId || ws.runEpoch !== lease.runEpoch || ws.coordinator?.session !== lease.session ||
        ws.recovery || board.closed) return;
    return Math.max(lastReportAt, board.supervision?.current?.at ?? 0) + interval;
  }
  function observe(board: Board, now = Date.now()) {
    const dueAt = nextDueAt(board);
    if (dueAt === undefined) return;
    const { goalRev } = board.workspace!;
    const state = board.supervision;
    const current = state?.current;
    const due = now >= dueAt;
    const activity = projectPreparations(board, preparationOwnerState(board));
    const jobs = jobChanges(activity);
    const jobsChanged = jobs !== previousJobs;
    if (due || goalRev > observed || jobsChanged) {
      const fresh = snapshot(board, activity);
      const jobBlockerCleared = jobsChanged && previous.blockers.length > 0 && fresh.blockers.length === 0;
      const cancellationConfirmed = previous.counts.cancelPending > fresh.counts.cancelPending;
      const reason = (previous.attention !== fresh.attention &&
        (fresh.blocked.length || fresh.pending || fresh.deliveryBlocked || previous.mode !== fresh.mode) ||
        jobsChanged && fresh.blockers.length) ? 'blocker'
        : previous.milestone !== fresh.milestone || previous.unresolvedJobs && !fresh.unresolvedJobs ||
          jobBlockerCleared || cancellationConfirmed ? 'milestone'
          : due ? 'interval' : undefined;
      const report = reason && store.updateSupervision(lease, latest => {
        const facts = snapshot(latest, projectPreparations(latest, preparationOwnerState(latest)));
        return issueReport(latest, reason, progress(latest, facts), now, nativeTasks?.());
      });
      previous = fresh;
      previousJobs = jobs;
      observed = goalRev;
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
  }
  return Object.assign(observe, { nextDueAt });
}
