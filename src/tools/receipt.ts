import type { Database } from 'bun:sqlite';
import { publicationPlan, publicationProgress } from '../publication/publication-state.ts';
import type { WorkspaceReceipt, WorkspaceStore } from '../storage/workspace-store.ts';

/** The caller has already obtained this receipt through the store's reader authorization. */
export function workspaceReceiptDetails(store: WorkspaceStore, receipt: WorkspaceReceipt, snapshot?: Database) {
  const result = { ...receipt.result as Record<string, unknown> | undefined };
  if (receipt.kind === 'handoff' && receipt.state === 'pending' && receipt.result === undefined) {
    const { outcome, summary, evidence } = receipt.payload as { outcome: 'ready' | 'submit'; summary: string; evidence: string[] };
    return { outcome, kind: 'files', summary, evidence, disposition: 'pending', paths: [] };
  }
  if (receipt.state === 'pending' && receipt.kind === 'contribution' && typeof result.batchId === 'string') {
    const id = result.batchId;
    const details = (db: Database) => {
      const plan = publicationPlan(db, receipt.goalId, id);
      if (plan.intent.attemptId !== receipt.attemptId || plan.intent.opKey !== receipt.opKey) return result;
      return { ...result, ...publicationProgress(plan) };
    };
    return snapshot ? details(snapshot) : store.read((board, db) => board.workspace?.goalId === receipt.goalId ? details(db) : result);
  }
  return result;
}
