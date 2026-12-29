import { readLedger, unfinished } from '../workspace/checkpoints.ts';
import { groupAtSyncedRevision } from '../workspace/branch-state.ts';
import { branchWakeVersion } from '../workspace/operation-queue.ts';
import { readPublicationPlan } from '../publication/publication-state.ts';
import { readSyncStatus } from '../collaboration/sync.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';

interface ConsumerWake {
  key: string;
  keys: Map<string, string>;
  groups: string[];
  available: { groupId: string; version: number }[];
  waiting: { groupId: string; after: number }[];
}

/** Sample only the requested branches and their wake watermarks in one read snapshot. */
export function consumerWake(store: WorkspaceStore, lease: WorkspaceLease, scope?: ReadonlySet<string>): ConsumerWake | undefined {
  if (scope?.size === 0) return;
  return store.read((board, db) => {
    const head = board.workspace?.head;
    if (!head || board.closed || board.workspace?.recovery || board.delivery?.state === 'pending') return;
    const groups = board.groups?.filter(group => group.state !== 'discarded' && !groupAtSyncedRevision(group, head, lease.runEpoch) &&
      (!scope || scope.has(group.groupId)));
    if (!groups?.length) return;
    const waiting: ConsumerWake['waiting'] = [];
    const available: ConsumerWake['available'] = [];
    for (const { groupId } of groups) {
      const tx = readLedger(board, db, groupId);
      const status = tx && readSyncStatus(tx);
      const wake = status?.wakeOn as { type?: string; groupId?: string; goalId?: string; after?: number } | undefined;
      if (status?.reason !== 'BUSY' || wake?.type !== 'branch-available' || wake.groupId !== groupId ||
          wake.goalId !== lease.goalId || wake.after === undefined) continue;
      waiting.push({ groupId, after: wake.after });
      const version = branchWakeVersion(board, db, groupId);
      if (version > wake.after) available.push({ groupId, version });
    }
    const keys = new Map(groups.map(group => [group.groupId, JSON.stringify([head, board.workspace?.realRev,
      board.workspace?.provider?.instance, board.paused, board.publicationPending?.batchId, board.publicationPending?.state,
      board.publicationReservationVersion, group.state, group.head, group.syncedRev, group.checkpointId, group.workRev,
      group.mountGeneration, group.view?.epoch, group.view?.generation, group.view?.rootIdentity])]));
    return { get key() { return JSON.stringify([...keys]); }, keys, available, waiting, groups: [...keys.keys()] };
  }, lease);
}

export function pendingBranches(store: WorkspaceStore, allowIssuedPublication = false) {
  return store.read((board, db) => {
    const workspace = board.workspace;
    if (!workspace?.baselineId) return false;
    const pending = allowIssuedPublication ? board.publicationPending : undefined;
    const issued = pending?.issuedAttemptIds?.length && readPublicationPlan(db, workspace.goalId, pending.batchId);
    return (board.groups ?? []).some(group => {
      const tx = readLedger(board, db, group.groupId);
      if (!tx) return false;
      const fence = tx.state.fence;
      return unfinished(tx).length > 0 || !!fence &&
        !(issued && issued.sourceGroup === group.groupId && issued.fenceToken === fence.token);
    });
  });
}
