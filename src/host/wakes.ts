import { readLedger, unfinished } from '../workspace/checkpoints.ts';
import type { WorkspaceStore } from '../storage/workspace-store.ts';

/** Verify unresolved checkpoint and legacy recovery protections at a lifecycle boundary. */
export function pendingBranches(store: WorkspaceStore) {
  return store.read((board, db) => {
    if (!board.workspace?.baselineId) return false;
    return (board.groups ?? []).some(group => {
      const tx = readLedger(board, db, group.groupId);
      return !!tx && (Boolean(tx.state.fence || tx.state.issue) || unfinished(tx).length > 0);
    });
  });
}
