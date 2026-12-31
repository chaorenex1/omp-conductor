import type { Database } from 'bun:sqlite';
import { sealedSourceIds } from '../publication/publication-state.ts';
import { fragmentHistory, readLedger, unfinished } from '../workspace/checkpoints.ts';
import type { Board } from './model.ts';
import { executions, PlanError, type LogicalGroup, type PlanBlocker } from './plan.ts';

function workspaceBlocker(board: Board, group: LogicalGroup, db?: Database): PlanBlocker | undefined {
  if (group.kind === 'branch' && (group.view || group.checkpointId || group.head !== (group.pushedHead ?? group.fork) ||
      board.preparations?.some(row => row.group === group.groupId))) {
    return { reason: 'The branch has a mount, checkpoint, pending launch or unmerged work.', blockedBy: group.groupId,
      owner: group.groupId, nextAction: 'Retain the branch until verified workspace cleanup.', wakeOn: 'workspace cleanup' };
  }
  if (!group.members.length && !group.view && !group.checkpointId && !group.legacyDraft) return;
  const attempt = executions(board).find(execution => execution.groupId === group.groupId && execution.active)?.active;
  let reason: string;
  if (attempt) reason = 'A native attempt has not settled.';
  else if (board.publicationPending?.sourceGroup === group.groupId) reason = 'A publication has not settled.';
  else if (!db) reason = 'Durable workspace proof is required before retiring a used group.';
  else {
    const tx = readLedger(board, db, group.groupId);
    if (!tx) return;
    if (!tx.state.issue && !tx.state.fence && !unfinished(tx).length) {
      const drafts = fragmentHistory(tx);
      if (!drafts.length) return;
      const retained = sealedSourceIds(board, group.groupId);
      if (drafts.every(fragment => retained.has(fragment.id))) return;
    }
    reason = 'Unsettled provider work or unsealed drafts remain.';
  }
  return { reason, blockedBy: group.groupId, owner: attempt?.member ?? group.groupId,
    nextAction: 'Settle the active work or hand off the remaining draft.', wakeOn: 'branch checkpoint settled' };
}

export function assertGroupDiscardable(board: Board, group: LogicalGroup, db?: Database) {
  if (!board.workspace) return;
  const blocker = workspaceBlocker(board, group, db);
  if (blocker) throw new PlanError(`Cannot discard ${group.groupId} with unsettled workspace work.`, [blocker]);
}
