import guidance from '../../prompts/guidance.json';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { directoryIdentity, identity, inspectRepository } from '../baseline/baseline-git.ts';
import type { GitRepository } from '../baseline/baseline-git.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { submissionCheckDefinition } from '../collaboration/submission-check.ts';
import { feedbackStatus } from '../planning/control.ts';
import type { Board, TeamPlan, Ticket } from '../planning/model.ts';
import { executions, requireActiveAttempt } from '../planning/plan.ts';
import { applyTodo, assertTodoWritable, type TodoOwner, type TodoWrite } from '../planning/team-todo.ts';
import { ContributionError, fragmentHistory, readLedger, unfinished } from '../workspace/checkpoints.ts';
import { stoppedWorkspaceTail, WorkspaceError } from '../workspace/workspace.ts';
import { assertWorktreePublicationClear } from '../publication/publication-input.ts';
import { assertNoPendingPublication, readPublicationPlan, type PublicationSync } from '../publication/publication-state.ts';
import { processIdentity, processStopped } from './process-identity.ts';
import { controlLocation, currentGoalFormat, firstExecutionFormat, firstFullWorkspaceFormat, firstWorkspaceFormat,
  inspectControlFile, isWorkspaceFormat, latestControlGoal, openControlDb, readControlBoard, type ControlGoal } from './control-db.ts';
import { assertLegacyUpgradeReady, legacyRecoveryBlocker, retireStoppedBranchSlots } from './epoch-recovery.ts';
import { migrateGoalIntent, migrateIndependentControl } from './goal-upgrade.ts';
import { archiveLegacyCollaboration, migrateRecordExecutions, migrateSharedWorkspace } from './workspace-upgrade.ts';

const PROTOCOL = 1;

type Mode = 'isolated' | 'local';
type Coordinator = { session: string; pid: number; identity?: string };
type Provider = { state: 'starting'; instance?: string; pid?: number; identity?: string } |
  { state: 'mounted'; instance: string; pid: number; identity?: string; mountRoot?: string; rootIdentity?: string };
type RecoveryOwner = { token: string; pid: number; identity: string };
type Mutation = { publicationRecovery?: true };
export interface WorkspaceState {
  goalId: string;
  protocol: number;
  /** Run metadata, not part of the workspace identity. */
  mode: Mode;
  runEpoch: number;
  goalRev: number;
  preUpgradeReceiptRevision?: number;
  root: string;
  rootIdentity: string;
  coordinator?: Coordinator;
  coordinatorMember?: string;
  coordinatorNames?: string[];
  provider?: Provider;
  recovery?: { owner?: RecoveryOwner };
  recoveries?: { epoch: number; coordinator: Coordinator; provider?: Provider }[];
  epochReady?: true;
  epochDiscards?: Record<string, { epoch: number; tail: string | null; head: string; workRev: number; generation: number }>;
  repository?: GitRepository;
  baselineId?: string;
  head?: string;
  targetRef?: string;
}

export interface WorkspaceLease {
  goalId: string;
  runEpoch: number;
  session: string;
}

export interface WorkspaceActor {
  goalId: string;
  runEpoch: number;
  actorSid: string;
}

export interface WorkspaceIntent extends WorkspaceActor {
  attemptId: string;
  opKey: string;
  expectedRevision: number;
  kind: 'initialization' | 'publication' | 'delivery' | 'contribution' | 'handoff' | 'plan' | 'writeback';
  authRev?: number;
  mountGeneration?: number;
  rootIdentity?: string;
}

export interface WorkspaceReceipt extends WorkspaceIntent {
  payload: unknown;
  payloadDigest: string;
  state: 'pending' | 'succeeded' | 'aborted';
  result?: unknown;
  publishedRevision?: number;
  legacy?: true;
}

export interface WorkspaceStore {
  view(): Board;
  watchExternalChanges(notify: (board: Board) => void): () => void;
  read<T>(query: (board: Board, db: Database) => T): T;
  close(): void;
  start(goal: string): void;
  assertCoordinatorAdmission(previous?: WorkspaceLease): void;
  claimCoordinator(session: string, bind?: (board: Board) => void): WorkspaceLease;
  releaseCoordinator(lease: WorkspaceLease): void;
  clearProvider(lease: WorkspaceLease, instance?: string): void;
  beginEpochRecovery(verify: (board: Board, db: Database) => void): WorkspaceLease | null;
  assertRecoveryLease(lease: WorkspaceLease): void;
  finishEpochRecovery(lease: WorkspaceLease, complete: (board: Board, db: Database) => void): boolean;
  suspendEpochRecovery(lease: WorkspaceLease): void;
  assertLease(lease: WorkspaceLease): void;
  assertProduction(lease: WorkspaceLease): void;
  assertTarget(lease?: WorkspaceLease): void;
  setBaseline(baseline: Baseline, lease?: WorkspaceLease, intent?: WorkspaceIntent): void;
  baseline(): Baseline;
  pendingInitialization(actor: WorkspaceActor): WorkspaceReceipt | null;
  mutate<T>(change: (board: Board, db: Database) => T, lease?: WorkspaceLease, options?: Mutation): T;
  updateSupervision<T>(actor: string | WorkspaceLease, change: (board: Board) => T): T;
  applyTodo(actor: WorkspaceActor, callId: string, input: TodoWrite, authorize: (board: Board) => TodoOwner): TeamPlan;
  applyTicketRecord<T>(actor: WorkspaceActor, callId: string, input: unknown, change: (board: Board) => T): T;
  receipt(actor: WorkspaceActor, attemptId: string, key: string): WorkspaceReceipt | null;
  applyPlan<T>(actor: WorkspaceActor, key: string, payload: unknown, change: (board: Board, db: Database) => T,
    project?: (value: T, publishedRevision: number) => T): T;
  applyHandoff(intent: WorkspaceIntent, payload: unknown, publish: (board: Board, db: Database) => unknown,
    options?: { redactPayload: true }): WorkspaceReceipt;
  beginIntent(intent: WorkspaceIntent, payload: unknown): { created: boolean; receipt: WorkspaceReceipt };
  updateContribution(intent: WorkspaceIntent, payload: unknown, authorizeWrite: boolean,
    record: (board: Board, db: Database) => { state?: 'succeeded' | 'aborted'; result: unknown }): WorkspaceReceipt;
  recordPublicationSync(receipt: WorkspaceReceipt, synchronization: PublicationSync): WorkspaceReceipt;
  abortInitialization(intent: WorkspaceIntent, result: unknown): WorkspaceReceipt;
}

function controlIdentity(path: string): string {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile() || stat.ino === 0n) throw new Error(`Cannot establish control database identity: ${path}`);
  return identity(stat);
}

function checkRepositoryIdentity(repo: GitRepository, root: string, rootIdentity: string): void {
  const worktree = repo.worktree === root ? rootIdentity : directoryIdentity(repo.worktree);
  const git = directoryIdentity(repo.gitDir);
  const common = repo.commonDir === repo.gitDir ? git : directoryIdentity(repo.commonDir);
  if (worktree !== repo.worktreeIdentity || git !== repo.gitIdentity || common !== repo.commonIdentity) {
    throw new Error('Baseline worktree or repository identity mismatch.');
  }
}

function checkTarget(workspace: WorkspaceState): void {
  if (!workspace.repository || !workspace.targetRef) throw new Error(guidance.prepareDispatch);
  const actual = inspectRepository(workspace.root);
  if (actual.kind !== 'existing' || actual.rootIdentity !== workspace.rootIdentity
    || !isDeepStrictEqual(actual.repository, workspace.repository)) {
    throw new Error('Git worktree or repository mapping changed since the baseline.');
  }
  if (actual.targetRef !== workspace.targetRef) throw new Error(`Git target branch changed: expected ${workspace.targetRef}.`);
}

const validProcessIdentity = (value: unknown): value is string => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);

function checkProvider(workspace: WorkspaceState): void {
  const provider = workspace.provider;
  if (provider !== undefined) {
    if (!workspace.coordinator || !provider || (provider.state !== 'starting' && provider.state !== 'mounted')) {
      throw new Error('Invalid workspace provider state.');
    }
    if (typeof provider.instance !== 'string' || !provider.instance ||
        (provider.pid === undefined ? provider.identity !== undefined
          : !Number.isSafeInteger(provider.pid) || provider.pid < 1 || !validProcessIdentity(provider.identity)) ||
        (provider.state === 'mounted' && (provider.pid === undefined || typeof provider.mountRoot !== 'string' ||
          (process.platform === 'win32' ? !/^[A-Z]:\\$/i.test(provider.mountRoot) :
            !isAbsolute(provider.mountRoot) || provider.mountRoot === '/' || resolve(provider.mountRoot) !== provider.mountRoot) ||
          typeof provider.rootIdentity !== 'string' || !provider.rootIdentity.startsWith(`${provider.instance}:`)))) {
      throw new Error('Invalid workspace provider identity.');
    }
  }
  if (workspace.coordinatorMember !== undefined && (typeof workspace.coordinatorMember !== 'string' || !workspace.coordinatorMember)) {
    throw new Error('Invalid coordinator member.');
  }
}

function boardAt(row: ControlGoal | null, root: string, rootIdentity: string): Board | undefined {
  if (!row) return undefined;
  if (row.format !== 1 && !isWorkspaceFormat(row.format)) throw new Error(`Unsupported conductor state format: ${row.format}`);
  const board = readControlBoard(row);
  if (row.format === 1) {
    if (board.workspace !== undefined) throw new Error('Invalid legacy workspace protocol.');
    if (!board.closed) throw new Error(guidance.closeLegacy);
    return undefined;
  }
  const workspace = board.workspace as (WorkspaceState & { phase?: unknown; p2?: unknown }) | undefined;
  if (!workspace || workspace.protocol !== PROTOCOL || typeof workspace.goalId !== 'string' || !workspace.goalId
    || !Number.isSafeInteger(workspace.runEpoch) || workspace.runEpoch < 0
    || !Number.isSafeInteger(workspace.goalRev) || workspace.goalRev < 0
    || (workspace.preUpgradeReceiptRevision !== undefined && (row.format === firstWorkspaceFormat
      || !Number.isSafeInteger(workspace.preUpgradeReceiptRevision)
      || workspace.preUpgradeReceiptRevision < 0 || workspace.preUpgradeReceiptRevision > workspace.goalRev))
    || (row.format < firstFullWorkspaceFormat && ((workspace.phase !== undefined && workspace.phase !== 'P1')
      || (workspace.p2 !== undefined && (typeof workspace.p2 !== 'boolean' || workspace.phase !== 'P1'))))) {
    throw new Error('Invalid or unsupported conductor workspace protocol.');
  }
  if (row.format < firstFullWorkspaceFormat && workspace.p2 !== true) {
    // Historical snapshots are retained for archive inspection, not live use.
    if (board.closed && !workspace.coordinator && !workspace.provider && !workspace.recovery &&
      !board.publicationPending && board.delivery?.state !== 'pending' && !(board.tickets as Ticket[]).some(ticket => ticket.active)) return undefined;
    throw new Error(guidance.closePreview);
  }
  if ((workspace.coordinator !== undefined && (!workspace.coordinator || typeof workspace.coordinator.session !== 'string'
      || !workspace.coordinator.session || !Number.isSafeInteger(workspace.coordinator.pid)
      || workspace.coordinator.pid < 1 || !workspace.runEpoch || !validProcessIdentity(workspace.coordinator.identity)))
    || (workspace.recovery !== undefined && (!workspace.coordinator || !workspace.recovery
      || (workspace.recovery.owner !== undefined && (!workspace.recovery.owner
        || !Number.isSafeInteger(workspace.recovery.owner.pid) || workspace.recovery.owner.pid < 1
        || !validProcessIdentity(workspace.recovery.owner.identity) || !workspace.recovery.owner.token))))
    || (workspace.epochReady !== undefined && (workspace.epochReady !== true || !!workspace.coordinator))) {
    throw new Error('Invalid or unsupported conductor workspace protocol.');
  }
  checkProvider(workspace);
  if (workspace.mode !== 'local' && workspace.mode !== 'isolated') throw new Error('Invalid saved workspace mode.');
  if (workspace.root !== root || workspace.rootIdentity !== rootIdentity) throw new Error('Workspace root identity mismatch.');
  if (!!workspace.baselineId !== !!workspace.repository || (!!workspace.baselineId &&
    (typeof workspace.targetRef !== 'string' || !workspace.targetRef.startsWith('refs/heads/')))) {
    throw new Error('Invalid workspace baseline identity.');
  }
  if (workspace.repository) checkRepositoryIdentity(workspace.repository, root, rootIdentity);
  return board;
}

export function assertWorkspaceProtocol(cwd: string): void {
  const { root, file } = controlLocation(cwd);
  const rootIdentity = directoryIdentity(root);
  let hasWorkspace = false;
  inspectControlFile(file, row => { hasWorkspace = boardAt(row, root, rootIdentity) !== undefined; });
  // A recorded run must remain inspectable even when Git target verification
  // fails. Resume, dispatch and every protected Git operation check separately.
  if (!hasWorkspace) inspectRepository(root);
}

function emptyBoard(goal = ''): Board {
  return { goal, paused: false, closed: false, decisions: [], tickets: [] };
}

function checkLease(workspace: WorkspaceState, lease: WorkspaceLease): void {
  if (lease.goalId !== workspace.goalId || lease.runEpoch !== workspace.runEpoch
    || lease.session !== workspace.coordinator?.session) throw new Error('Coordinator lease is not current.');
}

function checkActor(workspace: WorkspaceState, actor: WorkspaceActor): void {
  if (actor.goalId !== workspace.goalId || actor.runEpoch !== workspace.runEpoch || !actor.actorSid) {
    throw new Error('Workspace actor is not current.');
  }
}

function checkKey(attemptId: string, key: string): void {
  if (!attemptId.trim() || !key.trim()) throw new Error('An attempt and operation key are required.');
}

function checkReader(board: Board, actor: WorkspaceActor, attemptId: string, recoveryOwned: boolean, format: number): boolean {
  const workspace = board.workspace!;
  checkActor(workspace, actor);
  if (board.hostMainSid === actor.actorSid) return true;
  if (workspace.recovery && !recoveryOwned) throw new Error('Receipt access denied during epoch recovery.');
  if (workspace.coordinator?.session === actor.actorSid) return true;
  const owns = (attempt: Ticket['active']) =>
    attempt?.attemptId === attemptId && attempt.sid === actor.actorSid && attempt.runEpoch === actor.runEpoch;
  const lineage = format < firstExecutionFormat ? board.tickets as Ticket[] : executions(board);
  const ownsAttempt = lineage.some(execution => owns(execution.active) || execution.history.some(owns));
  if (!ownsAttempt) throw new Error('Receipt access denied.');
  return false;
}

function checkCoordinatorProcess(workspace: WorkspaceState): void {
  if (workspace.coordinator?.pid !== process.pid || workspace.coordinator.identity !== processIdentity(process.pid)) {
    throw new Error('The lease belongs to a different coordinator process.');
  }
}

function checkWriter(board: Board, intent: WorkspaceIntent): void {
  const workspace = board.workspace!;
  checkActor(workspace, intent);
  assertProductionOpen(board);
  if (!workspace.coordinator || board.closed || board.paused) throw new Error('Workspace writes are not open.');
  checkCoordinatorProcess(workspace);
  if (intent.kind === 'initialization' && intent.attemptId === 'coordinator' && intent.actorSid === workspace.coordinator.session) return;
  if (intent.kind !== 'handoff' && intent.kind !== 'contribution') throw new Error('Workspace write access denied.');
  const attempt = executions(board).find(record => record.active?.attemptId === intent.attemptId)?.active;
  if (!attempt || attempt.authRev !== intent.authRev || attempt.generation !== intent.mountGeneration ||
      !attempt.rootIdentity || attempt.rootIdentity !== intent.rootIdentity ||
      !board.groups?.find(group => group.groupId === attempt.group)?.members.some(duty =>
        duty.attemptId === attempt.attemptId && duty.ticketId === attempt.id && duty.member === attempt.member &&
        duty.phase === attempt.phase && duty.leftSeq === undefined)) throw new Error('Workspace write access denied.');
  requireActiveAttempt(board, attempt, intent.actorSid, true);
}

function encodePayload(payload: unknown): string {
  const encoded = JSON.stringify(payload, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const object = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]]));
  });
  if (encoded === undefined) throw new Error('An operation payload must be JSON.');
  return encoded;
}

export function assertReceiptPayload(receipt: WorkspaceReceipt, payload: unknown) {
  if (receipt.legacy) throw new Error('The operation belongs to read-only migration history.');
  const digest = createHash('sha256').update(encodePayload(payload)).digest('hex');
  if (receipt.payloadDigest !== digest) throw new Error('KEY_REUSED: Operation key has different content.');
}

function initializationDigest(payload: unknown): string {
  if (!payload || typeof payload !== 'object' || !('digest' in payload)
    || typeof payload.digest !== 'string' || !/^[0-9a-f]{64}$/.test(payload.digest)) {
    throw new Error('Initialization requires an approved plan digest.');
  }
  return payload.digest;
}

function requireSynchronous(value: unknown): void {
  if (value && (typeof value === 'object' || typeof value === 'function')
    && 'then' in value && typeof value.then === 'function') {
    throw new Error('Workspace mutations must be synchronous.');
  }
}

function assertProductionOpen(board: Board): void {
  if (board.workspace?.recovery || board.delivery?.state === 'pending') {
    throw new ContributionError('RECOVERY_REQUIRED', guidance.resolveRecovery);
  }
}

function checkCoordinatorAdmission(board: Board, workspace: WorkspaceState, previous?: WorkspaceLease): void {
  if (board.closed) throw new Error('The workspace goal is archived.');
  assertProductionOpen(board);
  if (previous) {
    checkLease(workspace, previous);
    throw new ContributionError('RECOVERY_REQUIRED', guidance.reconcileOwner);
  } else if (workspace.coordinator) {
    throw new Error('Workspace already has a coordinator.');
  }
  assertNoPendingPublication(board);
  if (workspace.provider) throw new ContributionError('RECOVERY_REQUIRED', guidance.providerShutdown);
}

function createRecordReceipts(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_record_receipts (
    goal_id TEXT NOT NULL, owner_key TEXT NOT NULL, call_id TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL,
    PRIMARY KEY(goal_id, owner_key, call_id)
  )`);
}

const goalUpgrades: Partial<Record<number, (board: Board, db: Database, original: ControlGoal, baseline?: Baseline) => void>> = {
  2: board => {
    board.workspace!.preUpgradeReceiptRevision = board.workspace!.goalRev;
  },
  3: (board, db) => {
    createRecordReceipts(db);
    migrateIndependentControl(board, db);
  },
  4: (board, db, original, baseline) => {
    if (original.format === 4) createRecordReceipts(db);
    retireStoppedBranchSlots(board, db);
    migrateSharedWorkspace(board, db, original, baseline);
  },
  5: migrateRecordExecutions,
  6: (board, db) => {
    migrateGoalIntent(board);
    // A format-6 trigger cannot see snapshots saved with the new format.
    db.exec('DROP TRIGGER IF EXISTS workspace_operation_queue_pause');
  },
};

export function openWorkspaceStore(cwd: string, launchMode: Mode): WorkspaceStore {
  const { root } = controlLocation(cwd);
  const rootIdentity = directoryIdentity(root);
  const decode = (row: ControlGoal | null) => boardAt(row, root, rootIdentity);
  const { db, file } = openControlDb(root, decode);
  try {
    const databaseIdentity = controlIdentity(file);
    const latest = latestControlGoal(db);
    const assertIdentity = () => {
      if (directoryIdentity(root) !== rootIdentity || controlLocation(root).file !== file || controlIdentity(file) !== databaseIdentity) {
        throw new Error('Workspace or control database identity changed.');
      }
    };
    let bound: Pick<WorkspaceState, 'goalId' | 'runEpoch'> | undefined = decode(latest.get())?.workspace;
    db.transaction(() => {
      assertIdentity();
      decode(latest.get());
      db.exec(`CREATE TABLE IF NOT EXISTS workspace_baselines (
        goal_id TEXT PRIMARY KEY, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspace_receipts (
        goal_id TEXT NOT NULL, attempt_id TEXT NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(goal_id, attempt_id, key)
      );`);
    }).immediate();
    const insert = db.query('INSERT INTO goals (format, snapshot) VALUES (?, ?)');
    const save = db.query('UPDATE goals SET format = ?, snapshot = ? WHERE id = ?');
    const saveReports = db.query("UPDATE goals SET snapshot = json_set(snapshot, '$.board.supervision', json(?)) WHERE id = ?");
    const saveTodos = db.query("UPDATE goals SET snapshot = json_set(snapshot, '$.board.todos', json(?)) WHERE id = ?");
    const saveTickets = db.query("UPDATE goals SET snapshot = json_set(snapshot, '$.board.tickets', json(?)) WHERE id = ?");
    const readBaseline = db.query<{ payload: string }, [string]>('SELECT payload FROM workspace_baselines WHERE goal_id = ?');
    const writeBaseline = db.query('INSERT INTO workspace_baselines (goal_id, payload) VALUES (?, ?)');
    const readReceipt = db.query<{ payload: string }, [string, string, string]>(
      'SELECT payload FROM workspace_receipts WHERE goal_id = ? AND attempt_id = ? AND key = ?');
    const readPendingInitialization = db.query<{ payload: string }, [string]>(`
      SELECT payload FROM workspace_receipts WHERE goal_id = ? AND attempt_id = 'coordinator'
        AND json_extract(payload, '$.kind') = 'initialization' AND json_extract(payload, '$.state') = 'pending'
      LIMIT 1`);
    const insertReceipt = db.query('INSERT INTO workspace_receipts (goal_id, attempt_id, key, payload) VALUES (?, ?, ?, ?)');
    const updateReceipt = db.query('UPDATE workspace_receipts SET payload = ? WHERE goal_id = ? AND attempt_id = ? AND key = ?');

    function current() {
      assertIdentity();
      const row = latest.get();
      const board = decode(row);
      if (!row || !board) throw new Error(guidance.startWorkspace);
      return { row, board, workspace: board.workspace! };
    }

    function readIntent(goalId: string, attemptId: string, key: string): WorkspaceReceipt | null {
      const row = readReceipt.get(goalId, attemptId, key);
      return row ? JSON.parse(row.payload) as WorkspaceReceipt : null;
    }

    function replayIntent(intent: WorkspaceIntent, payloadDigest: string): WorkspaceReceipt | null {
      const previous = readIntent(intent.goalId, intent.attemptId, intent.opKey);
      if (previous) {
        if (previous.actorSid !== intent.actorSid || previous.runEpoch !== intent.runEpoch) throw new Error('Receipt belongs to another actor or epoch.');
        if (previous.payloadDigest !== payloadDigest || previous.kind !== intent.kind) throw new Error('KEY_REUSED: Operation key has different content.');
        if (previous.legacy) throw new Error('The operation belongs to read-only migration history.');
      }
      return previous;
    }

    function resolveIntent(intent: WorkspaceIntent): WorkspaceReceipt {
      const receipt = readIntent(intent.goalId, intent.attemptId, intent.opKey);
      if (!receipt || receipt.legacy || receipt.actorSid !== intent.actorSid || receipt.runEpoch !== intent.runEpoch
        || receipt.kind !== intent.kind || receipt.expectedRevision !== intent.expectedRevision) throw new Error('Intent is not current.');
      return receipt;
    }

    let recoveryToken: string | undefined;
    function ownsRecovery(workspace: WorkspaceState): boolean {
      const owner = workspace.recovery?.owner;
      return !!recoveryToken && owner?.token === recoveryToken && owner.pid === process.pid;
    }

    function assertLeaseAccess(workspace: WorkspaceState, lease: WorkspaceLease): void {
      checkLease(workspace, lease);
      if (workspace.recovery) {
        if (!ownsRecovery(workspace)) throw new Error('Coordinator lease is restricted to the recovering process.');
      } else checkCoordinatorProcess(workspace);
    }

    function requireRecovery(workspace: WorkspaceState, lease: WorkspaceLease): void {
      assertLeaseAccess(workspace, lease);
      if (!ownsRecovery(workspace)) throw new Error('An active epoch recovery lease is required.');
    }

    const pendingReceipt = db.query(`SELECT 1 FROM workspace_receipts WHERE goal_id = ?
      AND COALESCE(json_extract(payload, '$.state'), '') NOT IN ('succeeded','aborted') LIMIT 1`);

    function unresolved(board: Board, workspace: WorkspaceState, final = true): boolean {
      return !!(board.publicationPending || board.delivery?.state === 'pending' || readPendingInitialization.get(workspace.goalId) ||
        (final && pendingReceipt.get(workspace.goalId)));
    }

    function archiveReady(board: Board, workspace: WorkspaceState): boolean {
      const revision = board.goalPlan?.revision;
      if (revision === undefined || !board.goalCompletions?.some(completion => completion.revision === revision) ||
          board.paused || feedbackStatus(board).some(feedback => !feedback.executed)) return false;
      const goalId = workspace.goalId;
      const hasTable = db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
      if (hasTable.get('workspace_operation_queue') &&
          db.query(`SELECT 1 FROM workspace_operation_queue WHERE goal_id=? AND epoch=?
            AND state IN ('waiting','offered','held') LIMIT 1`).get(goalId, workspace.runEpoch)) return false;
      if (hasTable.get('workspace_publication_plans') &&
          db.query(`SELECT 1 FROM workspace_publication_plans WHERE goal_id=?
            AND COALESCE(json_extract(payload,'$.state'),'') NOT IN ('published','aborted','aborted_partial') LIMIT 1`).get(goalId)) return false;
      try {
        for (const group of board.groups ?? []) {
          if (group.state === 'discarded') continue;
          const ledger = readLedger(board, db, group.groupId);
          if (ledger && (ledger.state.fence || ledger.state.issue || unfinished(ledger).length || fragmentHistory(ledger).length)) return false;
          if (workspace.baselineId && (group.view || group.checkpointId || ledger?.state.restoreCheckpointId)) {
            const tail = stoppedWorkspaceTail(workspace.root, workspace.baselineId, group.groupId);
            const expected = ledger?.state.checkpoint?.id ?? ledger?.state.restoreCheckpointId;
            if (!tail || tail.dirty || tail.id !== expected || tail.generation !== group.mountGeneration) return false;
          }
        }
      } catch (error) {
        if (error instanceof WorkspaceError || error instanceof ContributionError) return false;
        throw error;
      }
      return true;
    }

    function assertAdmission(board: Board, workspace: WorkspaceState, format: number, previous?: WorkspaceLease) {
      const blocker = legacyRecoveryBlocker(board, db, format);
      if (blocker) throw new ContributionError('RECOVERY_REQUIRED', blocker);
      checkCoordinatorAdmission(board, workspace, previous);
      if ((format < firstExecutionFormat ? board.tickets as Ticket[] : executions(board)).some(execution => execution.active)) {
        throw new Error(guidance.resolveAttempts);
      }
      if (unresolved(board, workspace, format === currentGoalFormat)) {
        throw new ContributionError('RECOVERY_REQUIRED', guidance.resolvePreparation);
      }
      if (format < currentGoalFormat) {
        const row = readBaseline.get(workspace.goalId);
        return assertLegacyUpgradeReady(board, db, format, row ? JSON.parse(row.payload) as Baseline : undefined);
      }
    }

    function writeRecord<T>(actor: WorkspaceActor, callId: string, input: unknown,
      authorize: (board: Board, rowId: number) => { key: string; change: () => T }): T {
      if (!callId.trim()) throw new Error('A record operation key is required.');
      const digest = createHash('sha256').update(encodePayload(input)).digest('hex');
      return db.transaction(() => {
        const { row, board, workspace } = current();
        checkActor(workspace, actor);
        if (bound && (bound.goalId !== workspace.goalId || bound.runEpoch !== workspace.runEpoch)) {
          throw new Error('Workspace goal or run epoch changed.');
        }
        if (row.format < currentGoalFormat || board.closed || !workspace.coordinator || workspace.recovery) {
          throw new ContributionError('RECORD_WRITE_DENIED', 'Record writes require the current open coordinator run.');
        }
        if (actor.actorSid === board.hostMainSid) throw new ContributionError('RECORD_WRITE_DENIED', 'Main cannot write team records.');
        checkCoordinatorProcess(workspace);
        const { key, change } = authorize(board, row.id);
        const previous = db.query<{ digest: string; result: string }, [string, string, string]>(
          'SELECT digest, result FROM workspace_record_receipts WHERE goal_id=? AND owner_key=? AND call_id=?'
        ).get(actor.goalId, key, callId);
        if (previous) {
          if (previous.digest !== digest) throw new ContributionError('KEY_REUSED', 'Operation key has different content.');
          return JSON.parse(previous.result) as T;
        }
        const value = change();
        requireSynchronous(value);
        db.run('INSERT INTO workspace_record_receipts VALUES (?,?,?,?,?)', [actor.goalId, key, callId, digest, JSON.stringify(value)]);
        bound ??= { goalId: workspace.goalId, runEpoch: workspace.runEpoch };
        return value;
      }).immediate();
    }

    function mutate<T>(change: (board: Board, db: Database) => T, lease?: WorkspaceLease,
      options?: Mutation & { initializationRecovery?: true }): T {
      return edit((board, workspace) => {
        if (board.closed) throw new Error('The workspace goal is archived.');
        if (lease) assertLeaseAccess(workspace, lease);
        if ((workspace.recovery || options?.publicationRecovery) && !lease) {
          throw new Error('A current coordinator lease is required.');
        }
        if (options?.publicationRecovery && (!workspace.recovery || !board.publicationPending)) {
          throw new Error('Publication recovery requires its active old-epoch lease and pending batch.');
        }
        if (workspace.recovery && !options?.publicationRecovery &&
          !(options?.initializationRecovery && readPendingInitialization.get(workspace.goalId))) assertProductionOpen(board);
        if (board.delivery?.state === 'pending') assertProductionOpen(board);
        return change(board, db);
      });
    }

    function edit<T>(change: (board: Board, workspace: WorkspaceState, format: number) => T, leaseChange?: 'claim' | 'recovery' | 'release'): T {
      return db.transaction(() => {
        const { row, board, workspace } = current();
        bound ??= { goalId: workspace.goalId, runEpoch: workspace.runEpoch };
        if (bound.goalId !== workspace.goalId || bound.runEpoch !== workspace.runEpoch) {
          throw new Error('Workspace goal or run epoch changed.');
        }
        if (row.format < currentGoalFormat && leaseChange !== 'claim' && leaseChange !== 'recovery' && !ownsRecovery(workspace)) {
          throw new ContributionError('RECOVERY_REQUIRED', 'Resume the goal with a new coordinator, or use /reconcile to settle its original stopped run.');
        }
        if (!leaseChange && workspace.runEpoch && !workspace.coordinator) throw new Error('Coordinator lease has been released.');
        if (!leaseChange && workspace.recovery && !ownsRecovery(workspace)) throw new Error('Coordinator lease is restricted to the recovering process.');
        const { goalId, runEpoch, root, rootIdentity, protocol, coordinator, goalRev } = workspace;
        const provider = workspace.recovery && JSON.stringify(workspace.provider);
        const session = coordinator?.session;
        const pid = coordinator?.pid;
        const identity = coordinator?.identity;
        const recovery = workspace.recovery && JSON.stringify(workspace.recovery);
        const epochReady = workspace.epochReady;
        const wasClosed = board.closed;
        let format = row.format;
        if (leaseChange === 'claim') {
          const settlements = assertAdmission(board, workspace, format);
          if (settlements) for (const receipt of settlements) {
            updateReceipt.run(JSON.stringify(receipt), receipt.goalId, receipt.attemptId, receipt.opKey);
          }
          if (format < currentGoalFormat) {
            const capture = readBaseline.get(goalId);
            const baseline = capture ? JSON.parse(capture.payload) as Baseline : undefined;
            while (format < currentGoalFormat) {
              const upgrade = goalUpgrades[format];
              if (!upgrade) throw new Error(`No upgrade from conductor format ${format}.`);
              upgrade(board, db, row, baseline);
              format++;
            }
          }
          // Inspection and recovery must not relabel the previous run.
          workspace.mode = launchMode;
        }
        const { mode, preUpgradeReceiptRevision: receiptBoundary } = workspace;
        const result = change(board, workspace, row.format);
        requireSynchronous(result);
        if (workspace !== board.workspace || workspace.goalId !== goalId || workspace.protocol !== protocol
          || workspace.root !== root || workspace.rootIdentity !== rootIdentity || workspace.mode !== mode
          || workspace.goalRev !== goalRev || workspace.preUpgradeReceiptRevision !== receiptBoundary
          || (!leaseChange && (workspace.runEpoch !== runEpoch
            || workspace.epochReady !== epochReady || (workspace.recovery && JSON.stringify(workspace.recovery)) !== recovery
            || (workspace.recovery && JSON.stringify(workspace.provider)) !== provider
            || workspace.coordinator?.session !== session || workspace.coordinator?.pid !== pid
            || workspace.coordinator?.identity !== identity))) {
          throw new Error('Workspace identity and epoch can only be changed by the store.');
        }
        checkProvider(workspace);
        if (JSON.stringify({ board }) !== row.snapshot) {
          workspace.goalRev++;
          save.run(format, JSON.stringify({ board }), row.id);
          if (!wasClosed && board.closed && format === currentGoalFormat) {
            db.run('DELETE FROM workspace_record_receipts WHERE goal_id=?', [goalId]);
          }
        }
        return result;
      }).immediate();
    }

    function requirePublishedHandoff(board: Board, receipt: WorkspaceReceipt, result: unknown) {
      const id = result && typeof result === 'object' && 'batchId' in result ? result.batchId : undefined;
      const plan = typeof id === 'string' && readPublicationPlan(db, receipt.goalId, id);
      const origin = plan ? plan.intent : undefined;
      const batch = board.sealedBatches?.find(entry => entry.batchId === id);
      const publishedRev = plan ? plan.settlementRev ?? plan.treeRef : undefined;
      if (!plan || plan.kind !== 'handoff' || plan.state !== 'published' || !plan.verified || plan.id !== id ||
          !origin || origin.kind !== receipt.kind || origin.goalId !== receipt.goalId || origin.runEpoch !== receipt.runEpoch ||
          origin.actorSid !== receipt.actorSid || origin.attemptId !== receipt.attemptId || origin.opKey !== receipt.opKey ||
          origin.expectedRevision !== receipt.expectedRevision || origin.authRev !== receipt.authRev ||
          origin.mountGeneration !== receipt.mountGeneration || origin.rootIdentity !== receipt.rootIdentity ||
          plan.inFlight !== undefined || !plan.recovery || plan.receipts.length !== plan.items.length ||
          board.publicationPending?.batchId === id || !batch || batch.historical ||
          batch.receiptKey !== receipt.opKey || batch.producerAttemptId !== receipt.attemptId ||
          batch.sourceGroup !== plan.sourceGroup || batch.treeRef !== publishedRev) {
        throw new Error('Handoff settlement requires the original verified journal and matching sealed batch.');
      }
      const lineage = executions(board).find(execution => execution.id === batch.ticketId);
      const owns = (attempt: Ticket['active']) => attempt?.attemptId === receipt.attemptId && attempt.sid === receipt.actorSid &&
        attempt.runEpoch === receipt.runEpoch && attempt.group === batch.sourceGroup && attempt.version === batch.ticketVersion;
      if (!lineage || (!owns(lineage.active) && !lineage.history.some(owns))) throw new Error('Handoff batch does not belong to the issuing execution.');
      if (plan.items.length) {
        const publication = board.publications?.find(entry => entry.batchId === id);
        if (!publication || publication.sourceGroup !== plan.sourceGroup || publication.treeRef !== publishedRev ||
            !isDeepStrictEqual(publication.files, plan.recovery.files) || !isDeepStrictEqual(publication.diskReceipts, plan.receipts)) {
          throw new Error('Handoff settlement requires the verified worktree receipts.');
        }
      }
      return plan;
    }

    function claim(session: string, bind?: (board: Board) => void): WorkspaceLease {
      if (!session.trim()) throw new Error('A coordinator session is required.');
      const workspace = edit((board, ws) => {
        delete ws.provider;
        delete ws.coordinatorMember;
        ws.coordinator = { session, pid: process.pid, identity: processIdentity(process.pid) };
        if (ws.epochReady) delete ws.epochReady;
        else ws.runEpoch++;
        // The registry comes only from a trusted launcher input. An existing
        // digest remains authoritative even if another definition is supplied.
        for (const check of board.requiredChecks ?? []) if (check.awaitingDefinition && check.definitionDigest === undefined) {
          const definition = submissionCheckDefinition(check.name);
          if (!definition) continue;
          check.definitionDigest = definition.digest;
          delete check.awaitingDefinition;
        }
        requireSynchronous(bind?.(board));
        return ws;
      }, 'claim');
      bound = workspace;
      return { goalId: workspace.goalId, runEpoch: workspace.runEpoch, session };
    }

    return {
      view() {
        assertIdentity();
        const board = decode(latest.get());
        if (!bound && board?.workspace) {
          const { goalId, runEpoch } = board.workspace;
          bound = { goalId, runEpoch };
        }
        return board ?? emptyBoard();
      },
      watchExternalChanges(notify) {
        // data_version only observes other connections; the local counter also
        // notices same-connection record writes that do not advance goalRev.
        const version = db.query<{ data_version: number; local_changes: number }, []>(
          'SELECT data_version, total_changes() AS local_changes FROM pragma_data_version');
        let lastExternal: number | undefined;
        let lastLocal: number | undefined;
        return () => {
          const { data_version, local_changes } = version.get()!;
          if (lastExternal === data_version && lastLocal === local_changes) return;
          notify(this.view());
          lastExternal = data_version;
          lastLocal = local_changes;
        };
      },
      read<T>(query: (board: Board, db: Database) => T): T {
        return db.transaction(() => {
          const { board, workspace } = current();
          bound ??= { goalId: workspace.goalId, runEpoch: workspace.runEpoch };
          if (bound.goalId !== workspace.goalId || bound.runEpoch !== workspace.runEpoch) {
            throw new Error('Workspace goal or run epoch changed.');
          }
          const value = query(board, db);
          requireSynchronous(value);
          return value;
        }).deferred();
      },
      // Only write the supervision subtree. Reporting cannot invalidate an in-flight
      // publication's expectedRevision, or grant authority over production state.
      updateSupervision<T>(actor: string | WorkspaceLease, change: (board: Board) => T) {
        return db.transaction(() => {
          const { row, board, workspace } = current();
          if (row.format !== currentGoalFormat || workspace.goalId !== bound?.goalId || workspace.runEpoch !== bound.runEpoch ||
              !workspace.coordinator || !workspace.coordinatorMember || workspace.recovery || board.closed || board.delivery?.state === 'pending') {
            throw new Error('Supervision requires the current open coordinator run.');
          }
          if (typeof actor === 'string') {
            if (actor !== board.hostMainSid) throw new Error('Only the current Main session can give feedback.');
            const { pid, identity } = workspace.coordinator;
            if (processStopped(pid, identity!)) throw new Error('The coordinator has stopped.');
          } else assertLeaseAccess(workspace, actor);
          const result = change(board);
          requireSynchronous(result);
          if (board.supervision) saveReports.run(JSON.stringify(board.supervision), row.id);
          return result;
        }).immediate();
      },
      close() { db.close(); },
      start(goal) {
        if (!goal.trim()) throw new Error('A workspace goal is required.');
        const workspace: WorkspaceState = {
          goalId: crypto.randomUUID(), protocol: PROTOCOL, mode: launchMode, root, rootIdentity, runEpoch: 0, goalRev: 0,
        };
        db.transaction(() => {
          assertIdentity();
          const row = latest.get();
          const previous = decode(row);
          if (previous && !previous.closed) throw new Error('A workspace goal is still open.');
          if (previous) {
            const blocker = legacyRecoveryBlocker(previous, db, row!.format);
            if (blocker) throw new ContributionError('RECOVERY_REQUIRED', blocker);
            assertNoPendingPublication(previous);
            const prior = previous.workspace!;
            if (unresolved(previous, prior)) throw new Error(guidance.pendingGit);
            if (prior.coordinator || prior.provider || prior.recovery ||
                (row!.format < firstExecutionFormat ? previous.tickets as Ticket[] : executions(previous)).some(attempt => attempt.active)) {
              throw new Error(guidance.releaseCoordinator);
            }
          }
          createRecordReceipts(db);
          if (row && row.format < firstExecutionFormat) archiveLegacyCollaboration(db);
          if (row && row.format < currentGoalFormat) db.exec('DROP TRIGGER IF EXISTS workspace_operation_queue_pause');
          insert.run(currentGoalFormat, JSON.stringify({ board: { ...emptyBoard(goal), workspace } }));
        }).immediate();
        bound = workspace;
      },
      assertCoordinatorAdmission(previous) {
        const { row, board, workspace } = current();
        assertAdmission(board, workspace, row.format, previous);
      },
      claimCoordinator(session, bind) { return claim(session, bind); },
      releaseCoordinator(lease) {
        edit((board, workspace) => {
          assertLeaseAccess(workspace, lease);
          if (workspace.recovery || workspace.coordinator!.pid !== process.pid) throw new Error('Only the owning coordinator may release its lease.');
          assertNoPendingPublication(board);
          if (unresolved(board, workspace)) throw new Error(guidance.pendingGit);
          if (executions(board).some(execution => execution.active)) throw new Error(guidance.releaseAttempts);
          if (workspace.provider) throw new Error(guidance.providerShutdown);
          if (workspace.baselineId) {
            const stored = readBaseline.get(workspace.goalId);
            if (!stored) throw new ContributionError('AUDIT_UNKNOWN', 'The original workspace baseline is missing.');
            assertWorktreePublicationClear(JSON.parse(stored.payload) as Baseline);
          }
          if (!board.closed && archiveReady(board, workspace)) board.closed = true;
          delete workspace.coordinatorMember;
          delete workspace.coordinator;
        }, 'release');
      },
      clearProvider(lease, instance) {
        edit((_board, workspace) => {
          assertLeaseAccess(workspace, lease);
          if (workspace.recovery || workspace.coordinator!.pid !== process.pid || !workspace.provider ||
            workspace.provider.instance !== instance ||
            (workspace.provider.pid !== undefined &&
              !processStopped(workspace.provider.pid, workspace.provider.identity!))) {
            throw new Error(guidance.verifyShutdown);
          }
          delete workspace.provider;
        });
      },
      beginEpochRecovery(verify) {
        const token = crypto.randomUUID();
        const lease = edit((board, workspace, format) => {
          const coordinator = workspace.coordinator;
          if (!coordinator) {
            requireSynchronous(verify(board, db));
            if (unresolved(board, workspace, format === currentGoalFormat)) {
              throw new ContributionError('RECOVERY_REQUIRED', 'Pending work has no verified previous owner.');
            }
            return null;
          }
          if (!processStopped(coordinator.pid, coordinator.identity!)) {
            throw new ContributionError('RECOVERY_REQUIRED', 'The previous coordinator may still be active.');
          }
          const provider = workspace.provider;
          // A start intent without a child identity never received the native hello.
          if (provider?.pid !== undefined && !processStopped(provider.pid, provider.identity!)) {
            throw new ContributionError('RECOVERY_REQUIRED', 'The previous provider may still be active.');
          }
          const holder = workspace.recovery?.owner;
          if (holder && !processStopped(holder.pid, holder.identity)) {
            throw new ContributionError('RECOVERY_REQUIRED', 'Another epoch recovery still owns the stopped run.');
          }
          requireSynchronous(verify(board, db));
          workspace.recovery = { owner: { token, pid: process.pid, identity: processIdentity(process.pid) } };
          return { goalId: workspace.goalId, runEpoch: workspace.runEpoch, session: coordinator.session };
        }, 'recovery');
        if (lease) recoveryToken = token;
        return lease;
      },
      assertRecoveryLease(lease) { requireRecovery(current().workspace, lease); },
      finishEpochRecovery(lease, complete) {
        const finished = edit((board, workspace, format) => {
          requireRecovery(workspace, lease);
          if (unresolved(board, workspace, false)) return false;
          requireSynchronous(complete(board, db));
          if (unresolved(board, workspace, format === currentGoalFormat) ||
              (format < firstExecutionFormat ? board.tickets as Ticket[] : executions(board)).some(execution => execution.active)) {
            throw new ContributionError('RECOVERY_REQUIRED', guidance.recoverEpoch);
          }
          (workspace.recoveries ??= []).push({ epoch: lease.runEpoch, coordinator: workspace.coordinator!, provider: workspace.provider });
          delete workspace.provider;
          delete workspace.coordinatorMember;
          delete workspace.coordinator;
          delete workspace.recovery;
          workspace.runEpoch++;
          if (!board.closed) workspace.epochReady = true;
          return { goalId: workspace.goalId, runEpoch: workspace.runEpoch };
        }, 'recovery');
        if (!finished) return false;
        recoveryToken = undefined;
        bound = finished;
        return true;
      },
      suspendEpochRecovery(lease) {
        edit((_board, workspace) => {
          requireRecovery(workspace, lease);
          workspace.recovery = {};
        }, 'recovery');
        recoveryToken = undefined;
      },
      assertLease(lease) { assertLeaseAccess(current().workspace, lease); },
      assertProduction(lease) {
        const { board, workspace } = current();
        assertLeaseAccess(workspace, lease);
        assertProductionOpen(board);
        if (board.closed) throw new Error('The workspace goal is archived.');
      },
      assertTarget(lease) {
        const { workspace } = current();
        if (lease) assertLeaseAccess(workspace, lease);
        checkTarget(workspace);
      },
      mutate,
      setBaseline(baseline, lease, intent) {
        if (baseline.root !== root || baseline.rootIdentity !== rootIdentity
          || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseline.head)
          || !/^[0-9a-f]{64}$/.test(baseline.tree) || !baseline.targetRef.startsWith('refs/heads/')) {
          throw new Error('Baseline does not identify a real target in this workspace.');
        }
        const payload = JSON.stringify(baseline);
        mutate(board => {
          const workspace = board.workspace!;
          const previous = readBaseline.get(workspace.goalId);
          let receipt: WorkspaceReceipt | undefined;
          if (ownsRecovery(workspace) && !intent) throw new Error('Recovery may only resolve the original initialization intent.');
          if (intent) {
            if (!lease || intent.goalId !== workspace.goalId || intent.kind !== 'initialization'
              || intent.attemptId !== 'coordinator' || intent.runEpoch > lease.runEpoch
              || (intent.runEpoch === lease.runEpoch && intent.actorSid !== lease.session)) {
              throw new Error('A current coordinator lease and matching initialization intent are required.');
            }
            receipt = resolveIntent(intent);
            if (receipt.state === 'aborted') throw new Error('The initialization intent is aborted.');
            const proof = baseline.initialization;
            if (!proof || proof.plan !== initializationDigest(receipt.payload) || proof.targetRef !== baseline.targetRef
              || proof.head !== baseline.head || proof.tree !== baseline.headTree.tree) {
              throw new Error('Git initialization proof does not match the approved intent and baseline.');
            }
            if (receipt.state === 'pending' && receipt.runEpoch === workspace.runEpoch && !ownsRecovery(workspace)
              && receipt.expectedRevision !== workspace.goalRev) throw new Error('Workspace revision changed.');
          } else if (readPendingInitialization.get(workspace.goalId)) {
            throw new Error('The pending initialization receipt must be published with the baseline.');
          }
          if (previous) {
            if (previous.payload !== payload && !isDeepStrictEqual(JSON.parse(previous.payload), JSON.parse(payload))) {
              throw new Error('The workspace baseline is already fixed.');
            }
          } else {
            checkRepositoryIdentity(baseline.repository, root, rootIdentity);
            writeBaseline.run(workspace.goalId, payload);
            workspace.repository = baseline.repository;
            workspace.baselineId = baseline.tree;
            workspace.head = baseline.tree;
            if (!ownsRecovery(workspace) || latest.get()!.format === currentGoalFormat) workspace.realRev = baseline.tree;
            workspace.targetRef = baseline.targetRef;
          }
          if (receipt?.state === 'pending') {
            receipt.state = 'succeeded';
            receipt.result = baseline.initialization;
            receipt.publishedRevision = workspace.goalRev + Number(!previous);
            updateReceipt.run(JSON.stringify(receipt), receipt.goalId, receipt.attemptId, receipt.opKey);
          }
        }, lease, { initializationRecovery: true });
      },
      baseline() {
        const { workspace } = current();
        const row = readBaseline.get(workspace.goalId);
        if (!row) throw new Error('The workspace baseline is not fixed.');
        return JSON.parse(row.payload) as Baseline;
      },
      pendingInitialization(actor) {
        const { workspace } = current();
        checkActor(workspace, actor);
        if (workspace.coordinator?.session !== actor.actorSid || (workspace.recovery && !ownsRecovery(workspace))) {
          throw new Error('Initialization lookup requires the current coordinator.');
        }
        const row = readPendingInitialization.get(workspace.goalId);
        return row ? JSON.parse(row.payload) as WorkspaceReceipt : null;
      },
      applyTodo(actor, callId, input, authorize) {
        return writeRecord(actor, callId, input, (board, rowId) => {
          const owner = authorize(board);
          const ownerSid = owner.phase === 'coordinator' ? board.workspace!.coordinator!.session
            : executions(board).find(execution => execution.id === owner.executionId)?.active?.sid;
          if (ownerSid !== actor.actorSid) throw new ContributionError('RECORD_WRITE_DENIED', 'The plan owner is not the calling session.');
          assertTodoWritable(board, owner);
          return { key: owner.ownerKey, change: () => {
            const alreadyInitialized = input.op === 'init' &&
              board.todos?.some(plan => 'ownerKey' in plan && !plan.legacy && plan.ownerKey === owner.ownerKey);
            const plan = applyTodo(board, owner, input);
            if (!alreadyInitialized) saveTodos.run(JSON.stringify(board.todos), rowId);
            return plan;
          } };
        });
      },
      applyTicketRecord<T>(actor: WorkspaceActor, callId: string, input: unknown, change: (board: Board) => T): T {
        return writeRecord(actor, callId, input, (board, rowId) => {
          const workspace = board.workspace!;
          if (workspace.coordinator!.session !== actor.actorSid) {
            throw new ContributionError('RECORD_WRITE_DENIED', 'Ticket registration requires the current coordinator.');
          }
          return { key: `ticket:${workspace.runEpoch}`, change: () => {
            const result = change(board);
            saveTickets.run(JSON.stringify(board.tickets), rowId);
            return result;
          } };
        });
      },
      receipt(actor, attemptId, key) {
        checkKey(attemptId, key);
        const { row, board, workspace } = current();
        const coordinator = checkReader(board, actor, attemptId, ownsRecovery(workspace), row.format);
        const receipt = readIntent(workspace.goalId, attemptId, key);
        if (!receipt || (!coordinator && (receipt.actorSid !== actor.actorSid || receipt.runEpoch !== actor.runEpoch))) return null;
        if (receipt.state !== 'pending' && (row.format === firstWorkspaceFormat ||
          (receipt.publishedRevision ?? receipt.expectedRevision) <= (workspace.preUpgradeReceiptRevision ?? -1))) {
          receipt.legacy = true;
        }
        return receipt;
      },
      applyPlan<T>(actor: WorkspaceActor, key: string, payload: unknown, change: (board: Board, db: Database) => T,
        project?: (value: T, publishedRevision: number) => T): T {
        checkKey('coordinator', key);
        const payloadDigest = createHash('sha256').update(encodePayload(payload)).digest('hex');
        return edit((board, workspace) => {
          checkActor(workspace, actor);
          if (workspace.coordinator?.session !== actor.actorSid) throw new Error('Planning requires the current coordinator.');
          assertProductionOpen(board);
          checkCoordinatorProcess(workspace);
          const previous = readIntent(actor.goalId, 'coordinator', key);
          if (previous) {
            if (previous.actorSid !== actor.actorSid || previous.runEpoch !== actor.runEpoch) throw new Error('Receipt belongs to another actor or epoch.');
            if (previous.kind !== 'plan' || previous.payloadDigest !== payloadDigest) throw new Error('KEY_REUSED: Operation key has different content.');
            if (previous.legacy) throw new Error('The operation belongs to read-only migration history.');
            return previous.result as T;
          }
          if (board.closed) throw new Error('The workspace goal is archived.');
          const before = JSON.stringify(board);
          const value = change(board, db);
          requireSynchronous(value);
          const publishedRevision = workspace.goalRev + Number(before !== JSON.stringify(board));
          const projected = project ? project(value, publishedRevision) : value;
          if (project) requireSynchronous(projected);
          const result = JSON.parse(encodePayload(projected)) as T;
          const receipt: WorkspaceReceipt = {
            ...actor, attemptId: 'coordinator', opKey: key, kind: 'plan', expectedRevision: workspace.goalRev,
            payload: null, payloadDigest, state: 'succeeded', result, publishedRevision,
          };
          insertReceipt.run(actor.goalId, 'coordinator', key, JSON.stringify(receipt));
          return result;
        });
      },
      applyHandoff(intent, payload, publish, options) {
        if (intent.kind !== 'handoff' || typeof publish !== 'function') {
          throw new Error('Atomic handoff requires a handoff intent and report callback.');
        }
        checkKey(intent.attemptId, intent.opKey);
        const encoded = encodePayload(payload);
        const payloadDigest = createHash('sha256').update(encoded).digest('hex');
        return edit((board, workspace, format) => {
          checkReader(board, intent, intent.attemptId, ownsRecovery(workspace), format);
          const previous = replayIntent(intent, payloadDigest);
          if (previous) return previous;
          checkWriter(board, intent);
          const before = JSON.stringify(board);
          const result = publish(board, db);
          requireSynchronous(result);
          const receipt: WorkspaceReceipt = {
            ...intent, payload: options?.redactPayload ? null : JSON.parse(encoded), payloadDigest, state: 'succeeded',
            result: JSON.parse(encodePayload(result)),
            publishedRevision: workspace.goalRev + Number(before !== JSON.stringify(board)),
          };
          insertReceipt.run(intent.goalId, intent.attemptId, intent.opKey, JSON.stringify(receipt));
          return receipt;
        });
      },
      beginIntent(intent, payload) {
        checkKey(intent.attemptId, intent.opKey);
        const encoded = encodePayload(payload);
        const payloadDigest = createHash('sha256').update(encoded).digest('hex');
        return edit((board, workspace, format) => {
          checkReader(board, intent, intent.attemptId, ownsRecovery(workspace), format);
          const previous = replayIntent(intent, payloadDigest);
          if (previous) return { created: false, receipt: previous };
          if (intent.kind === 'handoff') throw new Error(guidance.atomicHandoff);
          checkWriter(board, intent);
          const receipt: WorkspaceReceipt = { ...intent, payload: JSON.parse(encoded), payloadDigest, state: 'pending' };
          if (intent.kind === 'initialization') {
            if (workspace.goalRev !== intent.expectedRevision) throw new Error('Workspace revision changed.');
            initializationDigest(receipt.payload);
            if (workspace.baselineId || readPendingInitialization.get(intent.goalId)) {
              throw new Error('The workspace already has a baseline or pending initialization.');
            }
          }
          insertReceipt.run(intent.goalId, intent.attemptId, intent.opKey, JSON.stringify(receipt));
          return { created: true, receipt };
        });
      },
      updateContribution(intent, payload, authorizeWrite, record) {
        return edit((board, workspace, format) => {
          if (format < currentGoalFormat || workspace.recovery) throw new Error('Handoff requires the live issuing epoch.');
          checkReader(board, intent, intent.attemptId, false, format);
          checkCoordinatorProcess(workspace);
          const receipt = resolveIntent(intent);
          if (intent.kind !== 'contribution' || receipt.authRev !== intent.authRev ||
            receipt.mountGeneration !== intent.mountGeneration || receipt.rootIdentity !== intent.rootIdentity) {
            throw new Error('Protected contribution intent is not authorized.');
          }
          assertReceiptPayload(receipt, payload);
          if (receipt.state !== 'pending') return receipt;
          assertProductionOpen(board);
          if (authorizeWrite) checkWriter(board, receipt);
          const before = JSON.stringify(board);
          const update = record(board, db);
          requireSynchronous(update);
          if (update.state === 'succeeded') {
            requirePublishedHandoff(board, receipt, update.result);
            receipt.publishedRevision = workspace.goalRev + Number(before !== JSON.stringify(board));
          }
          if (update.state) receipt.state = update.state;
          receipt.result = JSON.parse(encodePayload(update.result));
          updateReceipt.run(JSON.stringify(receipt), intent.goalId, intent.attemptId, intent.opKey);
          return receipt;
        });
      },
      recordPublicationSync(original, synchronization) {
        checkKey(original.attemptId, original.opKey);
        return edit((board, workspace, format) => {
          if (format !== currentGoalFormat || workspace.recovery || board.closed) {
            throw new Error('Publication synchronization requires the live issuing epoch.');
          }
          checkReader(board, original, original.attemptId, false, format);
          checkCoordinatorProcess(workspace);
          const receipt = resolveIntent(original);
          const result = receipt.result;
          if (receipt.kind !== 'contribution' || receipt.state !== 'succeeded' || original.state !== 'succeeded' ||
              receipt.payloadDigest !== original.payloadDigest || receipt.authRev !== original.authRev ||
              receipt.mountGeneration !== original.mountGeneration || receipt.rootIdentity !== original.rootIdentity ||
              !result || typeof result !== 'object') {
            throw new Error('Synchronization requires the original successful handoff receipt.');
          }
          const plan = requirePublishedHandoff(board, receipt, result);
          if (!plan.items.length) throw new Error('Only a verified worktree effect has publication synchronization state.');
          const previous = 'synchronization' in result ? result.synchronization : undefined;
          if (previous && typeof previous === 'object' && 'status' in previous && previous.status === 'synchronized') return receipt;
          if (isDeepStrictEqual(previous, synchronization)) return receipt;
          receipt.result = JSON.parse(encodePayload({ ...result, synchronization }));
          updateReceipt.run(JSON.stringify(receipt), receipt.goalId, receipt.attemptId, receipt.opKey);
          return receipt;
        });
      },
      abortInitialization(intent, result) {
        checkKey(intent.attemptId, intent.opKey);
        return edit((board, workspace) => {
          checkActor(workspace, intent);
          if (intent.kind !== 'initialization' || intent.attemptId !== 'coordinator' || intent.actorSid !== workspace.coordinator?.session) {
            throw new Error('Initialization abort requires the original coordinator intent.');
          }
          assertLeaseAccess(workspace, { goalId: intent.goalId, runEpoch: intent.runEpoch, session: intent.actorSid });
          const receipt = resolveIntent(intent);
          if (receipt.state !== 'pending') return receipt;
          if (board.workspace!.baselineId) throw new Error('Cannot abort initialization after binding the Git baseline.');
          receipt.state = 'aborted';
          receipt.result = JSON.parse(encodePayload(result));
          updateReceipt.run(JSON.stringify(receipt), intent.goalId, intent.attemptId, intent.opKey);
          return receipt;
        });
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
