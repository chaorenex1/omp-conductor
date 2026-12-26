import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { directoryIdentity, identity, inspectRepository } from './baseline-git.ts';
import type { GitRepository } from './baseline-git.ts';
import type { Baseline } from './baseline.ts';
import type { Board } from './model.ts';
import { ContributionError } from './checkpoints.ts';
import { assertNoPendingPublication } from './publication-state.ts';
import { controlLocation, inspectControlFile, latestControlGoal, openControlDb, readControlBoard } from './store.ts';
import type { ControlGoal } from './store.ts';

const FORMAT = 2;
const PROTOCOL = 1;

type Mode = 'isolated' | 'local';
export interface WorkspaceState {
  goalId: string;
  protocol: number;
  mode: Mode;
  phase?: 'P1';
  runEpoch: number;
  goalRev: number;
  root: string;
  rootIdentity: string;
  coordinator?: { session: string; pid: number };
  coordinatorMember?: string;
  provider?: { state: 'starting' } | { state: 'mounted'; pid: number; instance: string };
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
  kind: 'initialization' | 'publication' | 'delivery' | 'contribution' | 'handoff' | 'plan';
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
}

export interface WorkspaceStore {
  view(): Board;
  read<T>(query: (board: Board, db: Database) => T): T;
  close(): void;
  start(goal: string): void;
  assertCoordinatorAdmission(previous?: WorkspaceLease): void;
  claimCoordinator(session: string): WorkspaceLease;
  // The caller must establish that the prior provider, sessions and jobs are drained.
  takeoverCoordinator(session: string, previous: WorkspaceLease): WorkspaceLease;
  releaseCoordinator(lease: WorkspaceLease): void;
  assertLease(lease: WorkspaceLease): void;
  assertTarget(lease?: WorkspaceLease): void;
  setBaseline(baseline: Baseline, lease?: WorkspaceLease, intent?: WorkspaceIntent): void;
  baseline(): Baseline;
  pendingInitialization(actor: WorkspaceActor): WorkspaceReceipt | null;
  mutate<T>(change: (board: Board, db: Database) => T, lease?: WorkspaceLease): T;
  receipt(actor: WorkspaceActor, attemptId: string, key: string): WorkspaceReceipt | null;
  applyPlan<T>(actor: WorkspaceActor, key: string, payload: unknown, change: (board: Board, db: Database) => T,
    project?: (value: T, publishedRevision: number) => T): T;
  applyHandoff(intent: WorkspaceIntent, payload: unknown, publish: (board: Board, db: Database) => unknown): WorkspaceReceipt;
  beginIntent(intent: WorkspaceIntent, payload: unknown): { created: boolean; receipt: WorkspaceReceipt };
  updateContribution(intent: WorkspaceIntent, payload: unknown, authorizeWrite: boolean,
    record: (board: Board, db: Database) => { state?: 'aborted'; result: unknown }): WorkspaceReceipt;
  settleIntent(intent: WorkspaceIntent, state: 'succeeded' | 'aborted', result: unknown,
    publish?: (board: Board, db: Database) => void): WorkspaceReceipt;
  // The callback must compare the refreshed selection and its dependencies before publishing.
  settleContribution(intent: WorkspaceIntent, result: unknown, publish: (board: Board, db: Database) => void,
    verifyOnly?: boolean): WorkspaceReceipt;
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
  if (!workspace.repository || !workspace.targetRef) throw new Error('Prepare the verified project baseline before dispatch.');
  const actual = inspectRepository(workspace.root);
  if (actual.kind !== 'existing' || actual.rootIdentity !== workspace.rootIdentity
    || !isDeepStrictEqual(actual.repository, workspace.repository)) {
    throw new Error('Git worktree or repository mapping changed since the baseline.');
  }
  if (actual.targetRef !== workspace.targetRef) throw new Error(`Git target branch changed: expected ${workspace.targetRef}.`);
}

function checkProvider(workspace: WorkspaceState): void {
  const provider = workspace.provider;
  if (provider !== undefined && (!workspace.coordinator || !provider || (provider.state !== 'starting'
    && (provider.state !== 'mounted' || !Number.isSafeInteger(provider.pid) || provider.pid < 1
      || typeof provider.instance !== 'string' || !provider.instance)))) {
    throw new Error('Invalid workspace provider state.');
  }
  if (workspace.coordinatorMember !== undefined && (typeof workspace.coordinatorMember !== 'string' || !workspace.coordinatorMember)) {
    throw new Error('Invalid coordinator member.');
  }
}

function configuredPhase(): WorkspaceState['phase'] {
  if (process.env.OMP_CONDUCTOR_P1 === '1') return 'P1';
}

function boardAt(row: ControlGoal | null, mode: Mode, root: string, rootIdentity: string, phase: WorkspaceState['phase']): Board | undefined {
  if (!row) return undefined;
  if (row.format !== FORMAT && row.format !== 1) throw new Error(`Unsupported conductor state format: ${row.format}`);
  const board = readControlBoard(row);
  if (row.format === 1) {
    if (board.workspace !== undefined) throw new Error('Invalid legacy workspace protocol.');
    if (!board.closed) throw new Error('Close the existing legacy goal with its original protocol first.');
    return undefined;
  }
  const workspace = board.workspace;
  if (!workspace || workspace.protocol !== PROTOCOL || typeof workspace.goalId !== 'string' || !workspace.goalId
    || !Number.isSafeInteger(workspace.runEpoch) || workspace.runEpoch < 0
    || !Number.isSafeInteger(workspace.goalRev) || workspace.goalRev < 0
    || (workspace.coordinator !== undefined && (!workspace.coordinator || typeof workspace.coordinator.session !== 'string'
      || !workspace.coordinator.session || !Number.isSafeInteger(workspace.coordinator.pid)
      || workspace.coordinator.pid < 1 || !workspace.runEpoch))) {
    throw new Error('Invalid or unsupported conductor workspace protocol.');
  }
  checkProvider(workspace);
  if (workspace.mode !== mode) throw new Error(`Workspace mode mismatch: expected ${workspace.mode}.`);
  if ((workspace.phase !== undefined && workspace.phase !== 'P1') || (!board.closed && workspace.phase !== phase)) {
    throw new Error(`Workspace phase mismatch: resume with the ${workspace.phase ?? 'P0'} launcher.`);
  }
  if (workspace.root !== root || workspace.rootIdentity !== rootIdentity) throw new Error('Workspace root identity mismatch.');
  if (!!workspace.baselineId !== !!workspace.repository || (!!workspace.baselineId &&
    (typeof workspace.targetRef !== 'string' || !workspace.targetRef.startsWith('refs/heads/')))) {
    throw new Error('Invalid workspace baseline identity.');
  }
  if (workspace.repository) checkRepositoryIdentity(workspace.repository, root, rootIdentity);
  return board;
}

export function assertWorkspaceProtocol(cwd: string, mode: Mode): void {
  const { root, file } = controlLocation(cwd);
  const rootIdentity = directoryIdentity(root);
  const phase = configuredPhase();
  let target: WorkspaceState | undefined;
  inspectControlFile(file, row => {
    const board = boardAt(row, mode, root, rootIdentity, phase);
    if (!board?.closed) target = board?.workspace;
  });
  if (target?.repository) checkTarget(target);
  else inspectRepository(root);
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

function checkReader(board: Board, actor: WorkspaceActor, attemptId: string): boolean {
  const workspace = board.workspace!;
  checkActor(workspace, actor);
  if (workspace.coordinator?.session === actor.actorSid) return true;
  const ownsAttempt = board.tickets.some(ticket =>
    (ticket.active?.attemptId === attemptId && ticket.active.sid === actor.actorSid && ticket.active.runEpoch === actor.runEpoch)
    || ticket.history.some(attempt => attempt.attemptId === attemptId && attempt.sid === actor.actorSid && attempt.runEpoch === actor.runEpoch));
  if (!ownsAttempt) throw new Error('Receipt access denied.');
  return false;
}

function checkWriter(board: Board, intent: WorkspaceIntent): void {
  const workspace = board.workspace!;
  checkActor(workspace, intent);
  if (!workspace.coordinator || board.closed || board.paused) throw new Error('Workspace writes are not open.');
  if (intent.attemptId === 'coordinator' && intent.actorSid === workspace.coordinator.session
    && (intent.kind === 'initialization' || intent.kind === 'publication' || intent.kind === 'delivery')) return;
  const handoff = intent.kind === 'handoff';
  if (!handoff && intent.kind !== 'contribution' && intent.kind !== 'publication') throw new Error('Workspace write access denied.');
  const ticket = board.tickets.find(t => t.active?.attemptId === intent.attemptId);
  const attempt = ticket?.active;
  if (!attempt || (!handoff && (ticket?.access !== 'produce' || attempt.phase !== 'work')) || attempt.state !== 'active'
    || attempt.sid !== intent.actorSid || attempt.runEpoch !== intent.runEpoch
    || attempt.authRev === undefined || attempt.authRev !== intent.authRev
    || attempt.generation === undefined || attempt.generation !== intent.mountGeneration
    || !attempt.rootIdentity || attempt.rootIdentity !== intent.rootIdentity) {
    throw new Error('Workspace write access denied.');
  }
  const group = board.groups?.find(g => g.groupId === attempt.group);
  if (!group || (handoff && workspace.phase === 'P1' && attempt.review ? 0 : group.mountGeneration) !== intent.mountGeneration) {
    throw new Error('Workspace mount generation is not current.');
  }
  if (group.state !== 'active') throw new Error('Group writes are not open.');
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

function processExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function checkCoordinatorAdmission(board: Board, workspace: WorkspaceState, previous?: WorkspaceLease): void {
  if (board.closed) throw new Error('The workspace goal is archived.');
  if (previous) {
    checkLease(workspace, previous);
    if (!processExited(workspace.coordinator!.pid)) throw new Error('The previous coordinator may still be active.');
    const provider = workspace.provider;
    if (provider?.state === 'starting' || (provider?.state === 'mounted' && !processExited(provider.pid))) {
      throw new Error('The previous provider may still be active.');
    }
    if (board.publicationPending) throw new ContributionError('RECOVERY_REQUIRED',
      `The departed coordinator left publication ${board.publicationPending.batchId} unresolved.`);
  } else if (workspace.coordinator) {
    throw new Error('Workspace already has a coordinator.');
  }
  assertNoPendingPublication(board);
  if (board.tickets.some(ticket => ticket.active)) throw new Error('Resolve active attempts before claiming a new run.');
}

export function openWorkspaceStore(cwd: string, mode: Mode): WorkspaceStore {
  const { root } = controlLocation(cwd);
  const rootIdentity = directoryIdentity(root);
  const phase = configuredPhase();
  const decode = (row: ControlGoal | null) => boardAt(row, mode, root, rootIdentity, phase);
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
    const save = db.query('UPDATE goals SET snapshot = ? WHERE id = ?');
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
      if (!row || !board) throw new Error('Start a workspace goal first.');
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
      }
      return previous;
    }

    function resolveIntent(intent: WorkspaceIntent): WorkspaceReceipt {
      const receipt = readIntent(intent.goalId, intent.attemptId, intent.opKey);
      if (!receipt || receipt.actorSid !== intent.actorSid || receipt.runEpoch !== intent.runEpoch
        || receipt.kind !== intent.kind || receipt.expectedRevision !== intent.expectedRevision) throw new Error('Intent is not current.');
      return receipt;
    }

    function mutate<T>(change: (board: Board, db: Database) => T, lease?: WorkspaceLease): T {
      return edit((board, workspace) => {
        if (board.closed) throw new Error('The workspace goal is archived.');
        if (lease) checkLease(workspace, lease);
        return change(board, db);
      });
    }

    function edit<T>(change: (board: Board, workspace: WorkspaceState) => T, leaseChange = false): T {
      return db.transaction(() => {
        const { row, board, workspace } = current();
        bound ??= { goalId: workspace.goalId, runEpoch: workspace.runEpoch };
        if (bound.goalId !== workspace.goalId || bound.runEpoch !== workspace.runEpoch) {
          throw new Error('Workspace goal or run epoch changed.');
        }
        if (!leaseChange && workspace.runEpoch && !workspace.coordinator) throw new Error('Coordinator lease has been released.');
        const { goalId, runEpoch, root, rootIdentity, protocol, mode, phase, coordinator, goalRev } = workspace;
        const session = coordinator?.session;
        const pid = coordinator?.pid;
        const result = change(board, workspace);
        requireSynchronous(result);
        if (workspace !== board.workspace || workspace.goalId !== goalId || workspace.protocol !== protocol
          || workspace.root !== root || workspace.rootIdentity !== rootIdentity || workspace.mode !== mode || workspace.phase !== phase
          || workspace.goalRev !== goalRev || (!leaseChange && (workspace.runEpoch !== runEpoch
            || workspace.coordinator?.session !== session || workspace.coordinator?.pid !== pid))) {
          throw new Error('Workspace identity and epoch can only be changed by the store.');
        }
        checkProvider(workspace);
        if (JSON.stringify({ board }) !== row.snapshot) {
          workspace.goalRev++;
          save.run(JSON.stringify({ board }), row.id);
        }
        return result;
      }).immediate();
    }

    function settle(
      intent: WorkspaceIntent, state: 'succeeded' | 'aborted', result: unknown,
      publish?: (board: Board, db: Database) => void, scopedContribution = false, verifyOnly = false,
    ): WorkspaceReceipt {
      checkKey(intent.attemptId, intent.opKey);
      if (state === 'aborted' && publish) throw new Error('An aborted intent cannot publish.');
      const abandoningContribution = state === 'aborted' && intent.kind === 'contribution';
      return edit((board, workspace) => {
        if (abandoningContribution) checkActor(workspace, intent);
        else checkReader(board, intent, intent.attemptId);
        const receipt = resolveIntent(intent);
        if (receipt.state !== 'pending') return receipt;
        if (workspace.phase === 'P1' && receipt.kind === 'contribution' && (state !== 'succeeded' || !scopedContribution)) {
          throw new Error('P1 contribution receipts require the protected publication protocol.');
        }
        if (!abandoningContribution) {
          if (intent.authRev !== receipt.authRev || intent.mountGeneration !== receipt.mountGeneration
            || intent.rootIdentity !== receipt.rootIdentity) throw new Error('Workspace write access denied.');
          if (!(verifyOnly && scopedContribution && workspace.phase === 'P1' && board.publicationPending?.state === 'applying')) {
            checkWriter(board, receipt);
          }
        }
        if (state === 'succeeded') {
          if (receipt.kind === 'initialization') throw new Error('Publish initialization with the verified baseline.');
          if (receipt.kind === 'handoff') throw new Error('Record new handoffs atomically.');
          if (!scopedContribution && workspace.goalRev !== receipt.expectedRevision) throw new Error('Workspace revision changed.');
          if (publish) {
            const before = JSON.stringify(board);
            const p1Contribution = workspace.phase === 'P1' && receipt.kind === 'contribution';
            const protectedBatch = p1Contribution ? board.publicationPending?.batchId : undefined;
            requireSynchronous(publish(board, db));
            if (p1Contribution && (!protectedBatch || board.publicationPending)) {
              throw new Error('P1 contribution settlement must complete its durable publication plan.');
            }
            receipt.publishedRevision = workspace.goalRev + Number(before !== JSON.stringify(board));
          } else {
            receipt.publishedRevision = workspace.goalRev;
          }
        }
        receipt.state = state;
        receipt.result = JSON.parse(encodePayload(result));
        updateReceipt.run(JSON.stringify(receipt), intent.goalId, intent.attemptId, intent.opKey);
        return receipt;
      });
    }

    function claim(session: string, previous?: WorkspaceLease): WorkspaceLease {
      if (!session.trim()) throw new Error('A coordinator session is required.');
      const workspace = edit((board, ws) => {
        checkCoordinatorAdmission(board, ws, previous);
        delete ws.provider;
        delete ws.coordinatorMember;
        ws.coordinator = { session, pid: process.pid };
        ws.runEpoch++;
        return ws;
      }, true);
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
      close() { db.close(); },
      start(goal) {
        if (!goal.trim()) throw new Error('A workspace goal is required.');
        const workspace: WorkspaceState = {
          goalId: crypto.randomUUID(), protocol: PROTOCOL, mode, phase, root, rootIdentity, runEpoch: 0, goalRev: 0,
        };
        db.transaction(() => {
          assertIdentity();
          const previous = decode(latest.get());
          if (previous && !previous.closed) throw new Error('A workspace goal is still open.');
          if (previous) assertNoPendingPublication(previous);
          if (previous?.workspace?.coordinator) throw new Error('Release the coordinator before starting another goal.');
          insert.run(FORMAT, JSON.stringify({ board: { ...emptyBoard(goal.trim()), workspace } }));
        }).immediate();
        bound = workspace;
      },
      assertCoordinatorAdmission(previous) {
        const { board, workspace } = current();
        checkCoordinatorAdmission(board, workspace, previous);
      },
      claimCoordinator(session) { return claim(session); },
      takeoverCoordinator(session, previous) { return claim(session, previous); },
      releaseCoordinator(lease) {
        edit((board, workspace) => {
          checkLease(workspace, lease);
          if (workspace.coordinator!.pid !== process.pid) throw new Error('Only the owning process may release its lease.');
          assertNoPendingPublication(board);
          if (board.tickets.some(ticket => ticket.active)) throw new Error('Resolve active attempts before releasing the lease.');
          if (workspace.provider) throw new Error('Verify provider shutdown before releasing the lease.');
          delete workspace.coordinator;
        }, true);
      },
      assertLease(lease) { checkLease(current().workspace, lease); },
      assertTarget(lease) {
        const { workspace } = current();
        if (lease) checkLease(workspace, lease);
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
            if (receipt.state === 'pending' && receipt.runEpoch === workspace.runEpoch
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
            workspace.targetRef = baseline.targetRef;
          }
          if (receipt?.state === 'pending') {
            receipt.state = 'succeeded';
            receipt.result = baseline.initialization;
            receipt.publishedRevision = workspace.goalRev + Number(!previous);
            updateReceipt.run(JSON.stringify(receipt), receipt.goalId, receipt.attemptId, receipt.opKey);
          }
        }, lease);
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
        if (workspace.coordinator?.session !== actor.actorSid) throw new Error('Initialization lookup requires the current coordinator.');
        const row = readPendingInitialization.get(workspace.goalId);
        return row ? JSON.parse(row.payload) as WorkspaceReceipt : null;
      },
      receipt(actor, attemptId, key) {
        checkKey(attemptId, key);
        const { board, workspace } = current();
        const coordinator = checkReader(board, actor, attemptId);
        const receipt = readIntent(workspace.goalId, attemptId, key);
        return coordinator || (receipt?.actorSid === actor.actorSid && receipt.runEpoch === actor.runEpoch) ? receipt : null;
      },
      applyPlan<T>(actor: WorkspaceActor, key: string, payload: unknown, change: (board: Board, db: Database) => T,
        project?: (value: T, publishedRevision: number) => T): T {
        checkKey('coordinator', key);
        const payloadDigest = createHash('sha256').update(encodePayload(payload)).digest('hex');
        return edit((board, workspace) => {
          checkActor(workspace, actor);
          if (workspace.coordinator?.session !== actor.actorSid) throw new Error('Planning requires the current coordinator.');
          const previous = readIntent(actor.goalId, 'coordinator', key);
          if (previous) {
            if (previous.actorSid !== actor.actorSid || previous.runEpoch !== actor.runEpoch) throw new Error('Receipt belongs to another actor or epoch.');
            if (previous.kind !== 'plan' || previous.payloadDigest !== payloadDigest) throw new Error('KEY_REUSED: Operation key has different content.');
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
      applyHandoff(intent, payload, publish) {
        if (intent.kind !== 'handoff' || typeof publish !== 'function') {
          throw new Error('Atomic handoff requires a handoff intent and report callback.');
        }
        checkKey(intent.attemptId, intent.opKey);
        const encoded = encodePayload(payload);
        const payloadDigest = createHash('sha256').update(encoded).digest('hex');
        return edit((board, workspace) => {
          checkReader(board, intent, intent.attemptId);
          const previous = replayIntent(intent, payloadDigest);
          if (previous) return previous;
          checkWriter(board, intent);
          const before = JSON.stringify(board);
          const result = publish(board, db);
          requireSynchronous(result);
          const receipt: WorkspaceReceipt = {
            ...intent, payload: JSON.parse(encoded), payloadDigest, state: 'succeeded',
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
        return edit((board, workspace) => {
          checkReader(board, intent, intent.attemptId);
          const previous = replayIntent(intent, payloadDigest);
          if (previous) return { created: false, receipt: previous };
          if (intent.kind === 'handoff') throw new Error('Record new handoffs atomically.');
          checkWriter(board, intent);
          if (workspace.goalRev !== intent.expectedRevision) throw new Error('Workspace revision changed.');
          const receipt: WorkspaceReceipt = { ...intent, payload: JSON.parse(encoded), payloadDigest, state: 'pending' };
          if (intent.kind === 'initialization') {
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
        return edit((board, workspace) => {
          checkActor(workspace, intent);
          const receipt = resolveIntent(intent);
          if (workspace.phase !== 'P1' || intent.kind !== 'contribution' || receipt.authRev !== intent.authRev ||
            receipt.mountGeneration !== intent.mountGeneration || receipt.rootIdentity !== intent.rootIdentity) {
            throw new Error('Protected contribution intent is not authorized.');
          }
          if (receipt.payloadDigest !== createHash('sha256').update(encodePayload(payload)).digest('hex')) {
            throw new Error('KEY_REUSED: Operation key has different content.');
          }
          if (receipt.state !== 'pending') return receipt;
          if (authorizeWrite) checkWriter(board, receipt);
          const update = record(board, db);
          if (update.state) receipt.state = update.state;
          receipt.result = JSON.parse(encodePayload(update.result));
          updateReceipt.run(JSON.stringify(receipt), intent.goalId, intent.attemptId, intent.opKey);
          return receipt;
        });
      },
      settleIntent(intent, state, result, publish) {
        return settle(intent, state, result, publish);
      },
      settleContribution(intent, result, publish, verifyOnly) {
        if (intent.kind !== 'contribution' || typeof publish !== 'function') {
          throw new Error('Scoped contribution publication requires a contribution intent and atomic selection check.');
        }
        return settle(intent, 'succeeded', result, publish, true, verifyOnly);
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
