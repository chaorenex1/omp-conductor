import { isDeepStrictEqual } from 'node:util';
import type { Fragment } from '../collaboration/contribution-replay.ts';
import type { LogicalGroup } from '../planning/plan.ts';
import { assertVersionExists } from '../storage/version-store.ts';
import { ContributionError, fragmentHistory, recordCheckpoint, replaceDrafts, unfinished, writeState,
  type LedgerTransaction } from './checkpoints.ts';
import type { WorkspaceCheckpoint } from './workspace.ts';

export { saveBranch, pushBranch, protectSavedBranch, stoppedBranchRecoverable, stoppedBranchRequest, settleStoppedBranch,
  type BranchSaveResult, type BranchPushResult, type BranchConflict, type BranchConflictInput, type BranchInstall } from './branch-engine.ts';

export { assertVersionExists, confirmStagedRevision, discardStagedRevision, insertRevision, prepareRevision, revisionChanges,
  revisionChildren, revisionEntries, revisionEntry, revisionTree, stageRevision, versionChangesSince,
  type PreparedRevision, type RevisionReference } from '../storage/version-store.ts';

/** Cheap board projection test; any transition still verifies the durable ledger binding. */
export function groupAtSyncedRevision(group: LogicalGroup, revision: string, epoch: number): boolean {
  const { view } = group;
  return group.head === revision && group.syncedRev === revision &&
    (view?.epoch !== epoch || view.generation === group.mountGeneration && !!group.checkpointId);
}

/** Exchange the complete draft ledger and its working reference in the caller's publication/sync transaction. */
export function advanceBranch(tx: LedgerTransaction, rev: string, point: WorkspaceCheckpoint | undefined,
  pending: readonly Fragment[], equivalent: readonly string[],
  options: { superseded?: readonly string[] } & ({ partial: true; realThrough?: string } | { partial?: false; realThrough?: never }) = {}): void {
  const { group, state, epoch } = tx;
  const previous = fragmentHistory(tx);
  if (state.issue || unfinished(tx).length) throw new ContributionError('WRITERS_PENDING', 'Unresolved writes prevent a branch transition.');
  const workspace = tx.board.workspace!;
  assertVersionExists(tx.db, { goalId: workspace.goalId, baselineTree: workspace.baselineId!, rootIdentity: workspace.rootIdentity! }, rev);
  if (!point && (group.view?.epoch === epoch || previous.length || pending.length || equivalent.length || state.fence?.kind === 'restore')) {
    throw new ContributionError('STALE_WORKSPACE', 'A mounted branch or a branch with drafts needs a confirmed checkpoint before advancing.');
  }
  if (point && (state.fence?.kind !== 'advance' || state.fence.epoch !== epoch || state.fence.generation !== group.mountGeneration ||
    group.view?.epoch !== epoch || (state.checkpoint && point.seq <= state.checkpoint.seq &&
    (point.seq !== state.checkpoint.seq || point.id !== state.checkpoint.id)))) {
    throw new ContributionError('STALE_WORKSPACE', 'The branch checkpoint is not from the current mount or is older than its confirmed reference.');
  }
  if (rev === group.head && !point && (options.partial ? state.realThrough === options.realThrough :
    group.syncedRev === rev && !state.realThrough)) return;
  const changed = rev !== group.head || point?.id !== state.checkpoint?.id || !isDeepStrictEqual(previous, pending);
  const operationRefs = state.checkpoint?.operationRefs ?? [];
  replaceDrafts(tx, previous, pending, equivalent, rev, options.superseded);
  group.head = rev;
  if (options.realThrough) state.realThrough = options.realThrough;
  else delete state.realThrough;
  if (!options.partial) group.syncedRev = rev;
  if (point) {
    recordCheckpoint(tx, point, changed, operationRefs);
  } else {
    group.workRev++;
    state.restoreCheckpointId ??= state.checkpoint?.id;
    delete group.checkpointId;
    delete state.checkpoint;
    delete state.checkpointRef;
    writeState(tx);
  }
}
