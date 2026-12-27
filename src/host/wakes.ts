import { ledgerTransaction, unfinished } from '../workspace/checkpoints.ts';
import { branchWakeVersion } from '../workspace/operation-queue.ts';
import { readPublicationPlan } from '../publication/publication-state.ts';
import { syncStatus } from '../collaboration/sync.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';

/** A new target or a branch's own safe-point progress restarts background synchronization. */
export function consumerWake(store: WorkspaceStore, lease: WorkspaceLease) {
  const board = store.view();
  const head = board.workspace?.head;
  if (!head || board.closed || board.workspace?.recovery || board.delivery?.state === 'pending') return;
  const groups = (board.groups ?? []).filter(group => group.state !== 'discarded' && group.syncedRev !== head);
  if (!groups.length) return;
  const waiting = groups.flatMap(group => {
    const status = syncStatus(store, group.groupId, lease);
    const wake = status.wakeOn as { type?: string; groupId?: string; goalId?: string; after?: number } | undefined;
    return status.reason === 'BUSY' && wake?.type === 'branch-available' && wake.groupId === group.groupId &&
      wake.goalId === lease.goalId && wake.after !== undefined ? [{ groupId: group.groupId, after: wake.after }] : [];
  });
  const key = JSON.stringify([head, board.workspace?.provider?.instance,
    groups.map(group => [group.groupId, group.syncedRev, group.checkpointId, group.workRev, group.mountGeneration])]);
  const available = waiting.length ? store.read((current, db) => waiting.flatMap(({ groupId, after }) => {
    const version = branchWakeVersion(current, db, groupId);
    return version > after ? [{ groupId, version }] : [];
  })) : [];
  return { key, available, waiting };
}

export function pendingBranches(store: WorkspaceStore, allowIssuedPublication = false) {
  return store.read((board, db) => {
    const workspace = board.workspace;
    if (!workspace?.baselineId) return false;
    const pending = allowIssuedPublication ? board.publicationPending : undefined;
    const issued = pending?.issuedAttemptIds?.length && readPublicationPlan(db, workspace.goalId, pending.batchId);
    return (board.groups ?? []).some(group => {
      const tx = ledgerTransaction(board, db, group.groupId);
      const fence = tx.state.fence;
      return unfinished(tx).length > 0 || !!fence &&
        !(issued && issued.sourceGroup === group.groupId && issued.fenceToken === fence.token);
    });
  });
}
