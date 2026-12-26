import { publicationPlan, publicationProgress } from './publication-state.ts';
import type { WorkspaceReceipt, WorkspaceStore } from './workspace-store.ts';

/** The caller has already obtained this receipt through the store's reader authorization. */
export function workspaceReceiptDetails(store: WorkspaceStore, receipt: WorkspaceReceipt) {
  const result = { ...receipt.result as Record<string, unknown> | undefined };
  if (receipt.state === 'pending' && receipt.kind === 'contribution' && typeof result.batchId === 'string') {
    return store.read((board, db) => {
      if (board.workspace?.goalId !== receipt.goalId || board.workspace.phase !== 'P1') return result;
      const id = result.batchId as string;
      const plan = publicationPlan(db, receipt.goalId, id);
      if (plan.intent.attemptId !== receipt.attemptId || plan.intent.opKey !== receipt.opKey) return result;
      return { ...result, ...publicationProgress(plan) };
    });
  }
  return result;
}
