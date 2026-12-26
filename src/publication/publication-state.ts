import actions from '../../prompts/actions.json';
import type { Database } from 'bun:sqlite';
import { ContributionError } from '../workspace/checkpoints.ts';
import type { FileDelta, Fragment, TreeEntry } from '../collaboration/contribution-replay.ts';
import type { Board } from '../planning/model.ts';
import type { DiskItem, DiskPrecondition, DiskReceipt, PublicationDiskObservation } from './protected-disk.ts';
import type { SubmissionCheckProof } from '../collaboration/submission-check.ts';
import type { WorkspaceIntent, WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';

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
  executor: { pid: number; providerInstance: string; identity?: string };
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
  state: PendingPublication['state'] | 'published' | 'aborted' | 'aborted_partial';
  recovery?: {
    files: FileDelta[];
    authorities: { attemptId: string; authRev: number }[];
    witness?: DiskReceipt;
    precondition?: DiskPrecondition;
    observed?: PublicationObservation[];
    seal?: {
      approval: string;
      revision: string;
      git: NonNullable<PublicationPlan['git']>;
      files: FileDelta[];
      fragments: Fragment[];
      remaining: string[];
      disputes: { fragment: Fragment; paths: string[] }[];
    };
  };
  failure?: { code: string; reason: string };
};

export type PublicationObservation = {
  index: number;
  path: string;
  state: 'applied' | 'not_started' | 'external' | 'unknown';
  disk: PublicationDiskObservation;
  receipt?: DiskReceipt;
  reason?: string;
};

export type PublicationRepair = {
  batchId: string;
  recoveryRev: string;
  groupId: string;
  ticketId: string;
  attemptId: string;
  paths: string[];
  conflicts: string[];
  disputeIds: string[];
  repaired: string[];
  verifiedBy?: string;
};

type RecoveredSource = { head: string; workRev: number; changes: TreeEntry[]; operationRefs: string[] };
declare module '../planning/model.ts' {
  interface Board {
    publications?: Publication[];
    publicationPending?: PendingPublication;
    lastPublicationSettlement?: string;
    publicationRepairs?: PublicationRepair[];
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
  if (plan.state === 'published' || plan.state === 'aborted' || plan.state === 'aborted_partial') {
    delete board.publicationPending;
    if (plan.recovery) board.lastPublicationSettlement = plan.id;
  } else board.publicationPending = { batchId: plan.id, sourceGroup: plan.sourceGroup, mainRev: plan.expectedMain, state: plan.state };
}

export function saveRecoveredSource(board: Board, db: Database, groupId: string, source: RecoveredSource): void {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_publication_recovery_source (
    goal_id TEXT NOT NULL, group_id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(goal_id,group_id)
  )`);
  db.run(`INSERT INTO workspace_publication_recovery_source VALUES (?,?,?) ON CONFLICT(goal_id,group_id)
    DO UPDATE SET payload=excluded.payload`, [board.workspace!.goalId, groupId, JSON.stringify(source)]);
}

export function recoveredSourceSeed(board: Board, db: Database, groupId: string): RecoveredSource | undefined {
  const group = board.groups?.find(row => row.groupId === groupId);
  if (!group || group.checkpointId || !db.query(`SELECT 1 FROM sqlite_schema
    WHERE type='table' AND name='workspace_publication_recovery_source'`).get()) return;
  const row = db.query<{ payload: string }, [string, string]>(
    'SELECT payload FROM workspace_publication_recovery_source WHERE goal_id=? AND group_id=?').get(board.workspace!.goalId, groupId);
  if (!row) return;
  const source: RecoveredSource = JSON.parse(row.payload);
  if (source.head !== group.head || source.workRev !== group.workRev) {
    throw new ContributionError('AUDIT_UNKNOWN', `Recovered source seed does not match ${groupId}'s durable branch.`);
  }
  return source;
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
    ...(plan.failure ?? {}), nextActions: plan.state === 'recovery_required' ? [actions.reconcile] : [],
    items: plan.items.map(item => ({ index: item.index, path: item.path, operation: item.operation,
      state: (plan.state === 'published' ? undefined : plan.recovery?.observed?.[item.index]?.state) ??
        (plan.receipts[item.index] ? 'receipted' : item.index === plan.inFlight ? 'unknown' : 'not-started'),
      ...(plan.recovery?.observed?.[item.index]?.reason ? { reason: plan.recovery.observed[item.index]!.reason } : {}) })) };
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
  if (!board.externalInputs?.some(step => step.recovery)) {
    for (const publication of board.publications ?? []) for (const receipt of publication.diskReceipts) {
      identities[receipt.path] = receipt.afterIdentity;
    }
    return identities;
  }
  const history = new Map<string, { previousRev: string; diskReceipts?: DiskReceipt[] }>();
  for (const step of board.publications ?? []) history.set(step.publishedRev, step);
  for (const step of board.externalInputs) history.set(step.revision, { previousRev: step.previousRev, diskReceipts: step.recovery?.diskReceipts });
  let rev = board.workspace?.head;
  while (rev) {
    const step = history.get(rev);
    if (!step) break;
    history.delete(rev);
    for (const receipt of step.diskReceipts ?? []) if (!Object.hasOwn(identities, receipt.path)) identities[receipt.path] = receipt.afterIdentity;
    rev = step.previousRev;
  }
  return identities;
}