import actions from '../../prompts/actions.json';
import type { Database } from 'bun:sqlite';
import { ContributionError } from '../workspace/checkpoints.ts';
import type { FileDelta, Fragment, TreeEntry } from '../collaboration/contribution-replay.ts';
import type { Board } from '../planning/model.ts';
import type { DiskItem, DiskPrecondition, DiskReceipt, PublicationDiskObservation } from './protected-disk.ts';
import type { SubmissionCheckProof } from '../collaboration/submission-check.ts';
import type { WorkspaceIntent, WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';
import type { VersionRefs } from '../storage/version-refs.ts';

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

export type SealedBatch = {
  batchId: string;
  historical?: true;
  sourceGroup: string;
  previousRev: string;
  baseRev: string;
  treeRef: string;
  sharedRev?: string;
  sharedPaths?: string[];
  sharedFragmentIds?: string[];
  realRev?: string;
  paths: string[];
  files: FileDelta[];
  fragments: Fragment[];
  attemptIds: string[];
  checks: SubmissionCheckProof[];
  outcome: 'ready' | 'submit';
  /** Whether the issuer actually closed; absent on older batches. */
  sealed?: boolean;
  goalRevision?: number;
  conditionRevisions?: Record<string, number>;
  issuerSuperseded?: true;
  referencedBatchId?: string;
  producerAttemptId: string;
  ticketId: string;
  ticketVersion: number;
  receiptKey: string;
};

export function isUnsealedSubmission(batch: SealedBatch): boolean {
  return batch.outcome === 'submit' && (batch.sealed === false || batch.sealed === undefined && batch.issuerSuperseded === true);
}

export type WritebackBatchEffect = {
  batchId: string;
  paths: string[];
  complete: boolean;
};

export type WorktreeWriteback = {
  id: string;
  state: 'written_back' | 'aborted_partial';
  batchIds: string[];
  batchEffects: WritebackBatchEffect[];
  userPaths: string[];
  files: FileDelta[];
  receipts: DiskReceipt[];
  previousRealRev: string;
  realRev: string;
};

export type PublicationSync = { status: 'synchronized' } |
  { status: 'pending'; groups?: string[] } |
  { status: 'failed'; code: string; reason: string };

type PendingPublication = {
  batchId: string;
  sourceGroup: string;
  mainRev: string;
  state: 'prepared' | 'applying' | 'recovery_required';
  issuedAttemptIds?: string[];
};

export type PublicationPlan = {
  id: string;
  kind?: 'seal' | 'writeback' | 'handoff';
  realRev?: string;
  versionRefs?: VersionRefs;
  sourceHead?: string;
  sourceTreeRef?: string;
  settlementRev?: string;
  writeback?: { realRev: string; batchIds: string[]; userPaths: string[]; userProof?: { groupId: string; checkpointId: string; workRev: number }[] };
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
  nextTree?: TreeEntry[];
  treeRef: string;
  remaining: Fragment[];
  checks: SubmissionCheckProof[];
  git?: { head: string; index: string | null } | null;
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
      previousRev?: string;
      git?: NonNullable<PublicationPlan['git']>;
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
    sealedBatches?: SealedBatch[];
    worktreeWritebacks?: WorktreeWriteback[];
    publicationPending?: PendingPublication;
    publicationReservationVersion?: number;
    lastPublicationSettlement?: string;
    publicationRepairs?: PublicationRepair[];
  }
}

export function assertNoPendingPublication(board: Board): void {
  const pending = board.publicationPending;
  if (!pending) return;
  if (pending.state === 'recovery_required') throw new ContributionError('RECOVERY_REQUIRED',
    `Publication ${pending.batchId} requires recovery before another handoff can publish.`, pending);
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
  // A completed or aborted reservation must still fence scans that started before it opened.
  board.publicationReservationVersion = (board.publicationReservationVersion ?? 0) + 1;
  updateProjection(board, plan);
}

export function sealedSourceIds(board: Board, groupId: string): Set<string> {
  const privateIds = new Set<string>();
  for (const batch of board.sealedBatches ?? []) {
    if (batch.sourceGroup !== groupId || (batch.sharedRev && !batch.sharedFragmentIds)) continue;
    const shared = batch.sharedFragmentIds && new Set(batch.sharedFragmentIds);
    for (const fragment of batch.fragments) if (!shared?.has(fragment.id)) privateIds.add(fragment.id);
  }
  return privateIds;
}

export function pendingWritebackPaths(board: Board, db: Database): ReadonlySet<string> {
  const id = board.publicationPending?.batchId;
  const plan = id && publicationPlan(db, board.workspace!.goalId, id);
  return new Set(plan && plan.kind !== 'seal' ? plan.items.map(item => item.path) : []);
}

export function publicationIssued(plan: PublicationPlan): boolean {
  return plan.inFlight !== undefined || plan.receipts.length !== 0 || plan.recovery?.witness !== undefined;
}

/** The durable pre-issuance observation, never reconstructed from today's reference positions. */
export function publicationVersionRefs(board: Board, plan: PublicationPlan): VersionRefs {
  const refs = plan.versionRefs;
  const ws = board.workspace;
  if (!refs || !ws || refs.goalId !== ws.goalId || refs.goalId !== plan.intent.goalId ||
      refs.rootIdentity !== ws.rootIdentity || refs.baselineTree !== ws.baselineId ||
      refs.shared.revision !== plan.expectedMain || refs.real.revision !== plan.realRev) {
    throw new ContributionError('RECOVERY_REQUIRED', 'The handoff journal has no matching original workspace reference observation.');
  }
  return refs;
}

function updateProjection(board: Board, plan: PublicationPlan) {
  if (plan.state === 'published' || plan.state === 'aborted' || plan.state === 'aborted_partial') {
    delete board.publicationPending;
    if (plan.recovery && plan.kind !== 'seal') board.lastPublicationSettlement = plan.id;
  } else board.publicationPending = { batchId: plan.id, sourceGroup: plan.sourceGroup, mainRev: plan.expectedMain, state: plan.state,
    ...(publicationIssued(plan) && { issuedAttemptIds: plan.attemptIds }) };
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
    ...(plan.writeback && { operation: 'writeback', batchIds: plan.writeback.batchIds, userPaths: plan.writeback.userPaths }),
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

