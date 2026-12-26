import type { Board } from '../planning/model.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';
import { issueReport, type Statement } from './reports.ts';

export const reportInterval = 180_000;

function snapshot(board: Board) {
  const blockers = board.tickets.filter(t => t.status === 'blocked' || t.status === 'rework' || t.status === 'escalated');
  const failed = board.freeze?.state === 'blocked' ? board.freeze.failure?.code ?? 'blocked' : '';
  const mode = board.control?.mode ?? 'running';
  const attention = JSON.stringify([mode, failed, blockers.map(t => [t.id, t.version, t.status])]);
  const milestone = JSON.stringify([board.publications?.length ?? 0, board.groupChecks?.submitted.length ?? 0,
    board.control?.decisions.length ?? 0, board.control?.alternatives.map(choice => choice.choice?.groupId),
    board.control?.feedback.map(item => item.decisions.length), board.freeze?.state]);
  return { attention, milestone, blockers, failed, mode };
}

function progress(board: Board): Statement {
  const { blockers, failed, mode } = snapshot(board);
  const done = board.tickets.filter(t => t.status === 'done').length;
  const running = board.tickets.filter(t => t.active).length;
  const evidence = blockers.slice(0, 4).map(t => `${t.id} ${t.name}: ${t.status} ${(t.reason ?? '').slice(0, 120)}`);
  const last = board.publications?.at(-1);
  if (last) evidence.push(`${last.sourceGroup}: ${last.paths.length} paths published at ${last.publishedRev}`);
  if (board.freeze) evidence.push(`Candidate: ${board.freeze.state} ${failed}`);
  evidence.push(`Workspace r${board.workspace!.goalRev}; control: ${mode}; ${board.control?.decisions.length ?? 0} decisions`);
  return { summary: `${done}/${board.tickets.length} done, ${running} active, ${blockers.length} blocked or needing attention.`, evidence,
    next: blockers.length || failed || mode !== 'running' ? 'Check blockers and decisions against the goal.' : 'Check progress, scope and acceptance evidence.' };
}

// Runs on the owner's existing job pulse. Never replace an unanswered report or
// correction. Retain changes during review and coalesce them on the next pulse.
export function coordinatorMonitor(store: WorkspaceStore, lease: WorkspaceLease, notify: (id: number) => void,
  started = Date.now(), interval = reportInterval) {
  let previous = snapshot(store.view());
  let observed = -1;
  let adjustment = 0;
  return (board: Board, now = Date.now()) => {
    const current = board.supervision?.current;
    if (current?.status === 'adjust' && current.id !== adjustment) {
      notify(current.id);
      adjustment = current.id;
    }
    if (current && current.status !== 'confirmed') return;
    const due = now - Math.max(started, current?.at ?? 0) >= interval;
    if (!due && observed === board.workspace!.goalRev) return;
    const fresh = snapshot(board);
    const reason = previous.attention !== fresh.attention ? 'blocker' : previous.milestone !== fresh.milestone ? 'milestone' : due ? 'interval' : undefined;
    if (reason) store.updateSupervision(lease, state => issueReport(state, reason, progress(state), now));
    previous = fresh;
    observed = board.workspace!.goalRev;
  };
}

export function mainMonitor(sid: string, notify: (id: number) => void) {
  let sent: string | undefined;
  return (board: Board) => {
    const ws = board.workspace;
    const current = board.supervision?.current;
    if (board.hostMainSid !== sid || !ws?.coordinator || ws.recovery || board.closed || board.delivery?.state === 'pending' ||
        !current || current.status !== 'pending') return;
    const key = `${ws.goalId}:${ws.runEpoch}:${current.id}`;
    if (key !== sent) {
      notify(current.id);
      sent = key;
    }
  };
}
