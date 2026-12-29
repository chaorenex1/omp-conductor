import { Database } from 'bun:sqlite';
import { readBaselineRecord } from '../baseline/baseline-capture.ts';
import type { Baseline } from '../baseline/baseline.ts';
import type { Tree } from '../collaboration/contribution-replay.ts';
import { checkedControlSource, realScanAuthority, type ControlSource } from '../publication/real-scan-request.ts';
import { readPublicationPlan, type PublicationPlan } from '../publication/publication-state.ts';
import { diskFingerprint, type DiskReceipt } from '../publication/protected-disk.ts';
import { serveBackground } from '../workspace/background.ts';
import { revisionTree } from '../workspace/branch-state.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { controlGoal, currentGoalFormat, readControlBoard } from './control-db.ts';
import { discardOrphanedRealIndexes, discardRealIndex, stageRealIndex, type RealIndexObservation } from './real-index.ts';

export type ReceiptIndexRequest = ControlSource & {
  goalId: string; batch: string; id: string; authority: string; partial: boolean; operation: 'prepare' | 'discard';
};

function* receiptObservations(plan: PublicationPlan, priorMain: Tree | undefined): IterableIterator<RealIndexObservation> {
  const files = new Map(plan.recovery!.files.map(file => [file.path, file]));
  const seen = new Set<string>();
  const receipt = (row: DiskReceipt) => {
    const file = files.get(row.path);
    if (!file || seen.has(row.path) || row.beforeFingerprint !== diskFingerprint(file.before) ||
        row.afterFingerprint !== diskFingerprint(file.after) || (file.after === null) !== (row.afterIdentity === null)) {
      throw new ContributionError('RECOVERY_REQUIRED', 'The index receipt does not certify its exact journaled path.');
    }
    seen.add(row.path);
    // The window proves byte image and binding, but a receipt does not carry nanosecond timestamps.
    return { path: row.path, entry: file.after, identity: row.afterIdentity };
  };
  if (!priorMain) {
    if (plan.inFlight !== undefined || plan.items.length !== files.size || plan.receipts.length !== files.size) {
      throw new ContributionError('RECOVERY_REQUIRED', 'The index needs the complete verified publication receipt.');
    }
    for (const row of plan.receipts) yield receipt(row);
    return;
  }
  for (const row of plan.recovery!.observed ?? []) {
    if (row.state === 'applied' && row.receipt) yield receipt(row.receipt);
    else if (row.state === 'external' && !seen.has(row.path) && row.disk.live && row.disk.external &&
        row.disk.live.fingerprint === diskFingerprint(row.disk.external)) {
      const fileId = files.get(row.path)?.before?.fileId;
      if (!fileId) throw new ContributionError('RECOVERY_REQUIRED', 'The external recovery observation lost its file binding.');
      seen.add(row.path);
      const baseFileId = row.disk.external.baseFileId ?? (priorMain.get(row.path)?.fileId ? undefined : fileId);
      yield { path: row.path, entry: { ...row.disk.external, fileId, ...(baseFileId !== undefined && { baseFileId }) },
        identity: row.disk.live.identity };
    } else if (row.state !== 'not_started') {
      throw new ContributionError('RECOVERY_REQUIRED', 'The index needs a complete, classified recovery observation.');
    }
  }
  if (!seen.size) throw new ContributionError('RECOVERY_REQUIRED', 'The index cannot confirm an empty partial publication.');
}

serveBackground<ReceiptIndexRequest, string | undefined>((request, { signal }) => {
  checkedControlSource(request);
  using db = new Database(request.file, { readwrite: true, strict: true });
  checkedControlSource(request);
  db.exec('PRAGMA busy_timeout=5000');
  if (request.operation === 'discard') { discardRealIndex(db, request.batch, request.goalId); return; }
  const { board, plan, priorMain } = db.transaction(() => {
    const row = controlGoal(db, request.goalId);
    const board = row?.format === currentGoalFormat ? readControlBoard(row) : undefined;
    if (!board?.workspace || board.publicationPending?.batchId !== request.id || realScanAuthority(board, db) !== request.authority ||
        board.workspace.rootIdentity !== request.rootIdentity || board.workspace.root !== request.root) {
      throw new ContributionError('REAL_INPUT_RACE', 'The index source changed before receipt staging.');
    }
    const plan = readPublicationPlan(db, board.workspace.goalId, request.id);
    if (!plan?.recovery || plan.kind !== 'handoff' || (request.partial && !plan.recovery.observed)) {
      throw new ContributionError('RECOVERY_REQUIRED', 'No verified receipt journal is available to update the worktree index.');
    }
    const baselineRow = request.partial && readBaselineRecord(db, board.workspace.goalId);
    if (request.partial && !baselineRow) throw new ContributionError('RECOVERY_REQUIRED', 'The original recovery baseline is not fixed.');
    const priorMain = baselineRow ? revisionTree(db, JSON.parse(baselineRow.payload) as Baseline, plan.expectedMain, board.workspace.goalId) : undefined;
    return { board, plan, priorMain };
  }).deferred();
  discardOrphanedRealIndexes(db, board);
  try {
    const digest = stageRealIndex(db, board, request.batch, receiptObservations(plan, priorMain), { full: false, signal });
    checkedControlSource(request);
    signal.throwIfAborted();
    return digest;
  } catch (error) {
    discardRealIndex(db, request.batch, request.goalId);
    throw error;
  }
});
