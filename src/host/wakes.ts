import { ledgerTransaction, unfinished } from '../workspace/checkpoints.ts';
import { branchWakeVersion } from '../workspace/operation-queue.ts';
import { canSyncConsumer, syncStatus } from '../collaboration/sync.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';

/** Only durable branch progress, or a BUSY wait's own ledger wake, restarts a consumer pass. */
export function consumerWake(store: WorkspaceStore, lease: WorkspaceLease) {
  const board = store.view();
  const head = board.workspace?.head;
  if (!head || board.closed || board.paused || board.publicationPending) return;
  const groups = (board.groups ?? []).filter(group => group.state === 'active' || group.state === 'planning')
    .filter(group => group.syncedRev !== head && canSyncConsumer(board, group.groupId));
  if (!groups.length) return;
  const waiting = groups.flatMap(group => {
    const status = syncStatus(store, group.groupId, lease);
    const wake = status.wakeOn as { type?: string; groupId?: string; goalId?: string; after?: number } | undefined;
    return status.reason === 'BUSY' && wake?.type === 'branch-available' && wake.groupId === group.groupId &&
      wake.goalId === lease.goalId && wake.after !== undefined ? [{ groupId: group.groupId, after: wake.after }] : [];
  });
  const key = JSON.stringify([head, groups.map(group => [group.groupId, group.syncedRev, group.checkpointId, group.workRev, group.mountGeneration])]);
  const available = waiting.length ? store.read((current, db) => waiting.flatMap(({ groupId, after }) => {
    const version = branchWakeVersion(current, db, groupId);
    return version > after ? [{ groupId, version }] : [];
  })) : [];
  return { key, available };
}

export function pendingBranches(store: WorkspaceStore) {
  return store.read((board, db) => !!board.workspace?.baselineId && (board.groups ?? []).some(group => {
    const tx = ledgerTransaction(board, db, group.groupId);
    return !!tx.state.fence || unfinished(tx).length > 0;
  }));
}
