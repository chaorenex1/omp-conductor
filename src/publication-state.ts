import type { Database } from 'bun:sqlite';
import { ContributionError } from './checkpoints.ts';
import type { FileDelta, Fragment, TreeEntry } from './contribution-replay.ts';
import type { Board } from './model.ts';
import type { DiskItem, DiskReceipt } from './protected-disk.ts';
import type { SubmissionCheckProof } from './submission-check.ts';
import type { WorkspaceIntent, WorkspaceLease, WorkspaceStore } from './workspace-store.ts';

export type Publication = {
  batchId: string;
  publishedRev: string;
  previousRev: string;
  sourceGroup: string;
  paths: string[];
  attemptIds: string[];
  treeRef: string;
  files: FileDelta[];
  fragments: Fragment[];
  diskReceipts: DiskReceipt[];
};

type PendingPublication = {
  batchId: string;
  sourceGroup: string;
  mainRev: string;
  state: 'prepared' | 'applying' | 'recovery_required';
};

export type PublicationPlan = {
  id: string;
  intent: WorkspaceIntent;
  sourceGroup: string;
  executor: { pid: number; providerInstance: string };
  expectedMain: string;
  workRev: number;
  checkpointId: string;
  durableSeq: number;
  fenceToken: string;
  attemptIds: string[];
  selected: Fragment[];
  nextTree: TreeEntry[];
  treeRef: string;
  remaining: Fragment[];
  checks: SubmissionCheckProof[];
  git: { head: string; index: string | null } | null;
  items: readonly DiskItem[];
  receipts: DiskReceipt[];
  inFlight?: number;
  verified?: boolean;
  state: PendingPublication['state'] | 'published' | 'aborted';
  failure?: { code: string; reason: string };
};

declare module './model.ts' {
  interface Board {
    publications?: Publication[];
    publicationPending?: PendingPublication;
  }
}

export function assertNoPendingPublication(board: Board): void {
  const pending = board.publicationPending;
  if (!pending) return;
  if (pending.state === 'recovery_required') throw new ContributionError('RECOVERY_REQUIRED',
    `Publication ${pending.batchId} requires recovery before any further publication or finish.`, pending);
  throw new ContributionError('PUBLICATION_BUSY', `Publication ${pending.batchId} still owns the worktree window.`, pending);
}

function schema(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_publication_plans (
    goal_id TEXT NOT NULL, batch_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(goal_id,batch_id)
  )`);
}

function readPlan(db: Database, goalId: string, batchId: string): PublicationPlan | undefined {
  const row = db.query<{ payload: string }, [string, string]>(
    'SELECT payload FROM workspace_publication_plans WHERE goal_id=? AND batch_id=?').get(goalId, batchId);
  return row ? JSON.parse(row.payload) as PublicationPlan : undefined;
}

export function readPublicationPlan(db: Database, goalId: string, batchId: string): PublicationPlan | undefined {
  if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_publication_plans'").get()) {
    return readPlan(db, goalId, batchId);
  }
}

export function publicationPlan(db: Database, goalId: string, batchId: string): PublicationPlan {
  schema(db);
  const plan = readPlan(db, goalId, batchId);
  if (!plan) throw new ContributionError('RECOVERY_REQUIRED', `Publication ${batchId} is missing its durable plan.`);
  return plan;
}

export function preparePublication(board: Board, db: Database, plan: PublicationPlan) {
  assertNoPendingPublication(board);
  schema(db);
  db.run('INSERT INTO workspace_publication_plans VALUES (?,?,?)', [plan.intent.goalId, plan.id, JSON.stringify(plan)]);
  updateProjection(board, plan);
}

function updateProjection(board: Board, plan: PublicationPlan) {
  if (plan.state === 'published' || plan.state === 'aborted') delete board.publicationPending;
  else board.publicationPending = { batchId: plan.id, sourceGroup: plan.sourceGroup, mainRev: plan.expectedMain, state: plan.state };
}

export function savePublicationPlan(board: Board, db: Database, plan: PublicationPlan) {
  if (board.publicationPending?.batchId !== plan.id || board.workspace?.goalId !== plan.intent.goalId ||
    !db.run('UPDATE workspace_publication_plans SET payload=? WHERE goal_id=? AND batch_id=?',
      [JSON.stringify(plan), plan.intent.goalId, plan.id]).changes) {
    throw new ContributionError('RECOVERY_REQUIRED', `Publication ${plan.id} no longer owns its durable plan.`);
  }
  updateProjection(board, plan);
}

/** The durable receipt records past verification, never a promise about current bytes. */
export function publicationProgress(plan: PublicationPlan) {
  return { batchId: plan.id, mainRev: plan.expectedMain, disposition: plan.state,
    ...(plan.failure ?? {}), nextActions: plan.state === 'recovery_required' ? ['reconcile'] : [],
    items: plan.items.map(item => ({ index: item.index, path: item.path, operation: item.operation,
      state: plan.receipts[item.index] ? 'receipted' : item.index === plan.inFlight ? 'unknown' : 'not-started' })) };
}

/** Read the journal only; receipts and observation history do not certify recovery-time disk contents. */
export function publicationRecovery(store: WorkspaceStore, lease: WorkspaceLease) {
  store.assertLease(lease);
  return store.read((board, db) => {
    const pending = board.publicationPending;
    if (!pending) return null;
    const plan = publicationPlan(db, lease.goalId, pending.batchId);
    return { ...publicationProgress(plan), executor: plan.executor, verifiedInOriginalWindow: plan.verified === true,
      attemptIds: plan.attemptIds, sourceGroup: plan.sourceGroup, checkpointId: plan.checkpointId,
      operations: plan.items, receipts: plan.receipts };
  });
}

export function publishedDiskIdentities(board: Board): Record<string, string | null> {
  const identities = Object.create(null) as Record<string, string | null>;
  for (const publication of board.publications ?? []) for (const receipt of publication.diskReceipts) {
    identities[receipt.path] = receipt.afterIdentity;
  }
  return identities;
}