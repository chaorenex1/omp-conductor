import guidance from '../../prompts/guidance.json';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { lstatSync, statSync } from 'node:fs';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, directoryIdentity, fold, identity, inspectRepository, stat } from '../baseline/baseline-git.ts';
import { gitignoreStamp, hashStable } from '../baseline/baseline-files.ts';
import { encodeBaselineRecord, verifyBaselineBinding } from '../baseline/git-manifest.ts';
import type { GitRepository } from '../baseline/baseline-git.ts';
import type { Baseline, BaseEntry, Exclusion } from '../baseline/baseline.ts';
import { baselinePayloadPrefix, baselineSummary, gitBaselineStamp, initializationSummary, readBaselineRecord,
  type AcceptedCapture, type BaselineSummary, type CaptureAuthority,
  type InitializationReport, type StagedBaseline, type StagedReview } from '../baseline/baseline-capture.ts';
import { submissionCheckDefinition } from '../collaboration/submission-check.ts';
import { canConfirmControlStopped, confirmControlStopped, feedbackStatus, receiveFeedback, type FeedbackRecord } from '../planning/control.ts';
import type { Board, Execution, TeamPlan, Ticket } from '../planning/model.ts';
import { roleName } from '../planning/names.ts';
import { assertTeamName, assertWorkNotCancelled, executions, PlanError, recordGoal, requireActiveAttempt, teamMemberName } from '../planning/plan.ts';
import { applyTodo, assertTodoWritable, type TodoOwner, type TodoWrite } from '../planning/team-todo.ts';
import { ContributionError, fragmentHistory, readConfirmedSyncImage, readLedger, unfinished } from '../workspace/checkpoints.ts';
import { mainlineSteps } from '../publication/external-input.ts';
import { nativeWorkspaceGroup, stoppedWorkspaceTail, WorkspaceError } from '../workspace/workspace.ts';
import { assertWorktreePublicationClear } from '../publication/publication-input.ts';
import { assertNoPendingPublication, readPublicationPlan, type PublicationSync } from '../publication/publication-state.ts';
import { processIdentity, processStopped } from './process-identity.ts';
import { discardGitProtection, gitProtectionSchema, prepareGitAcceptance, protectGitCapture, verifyBaselineGit } from './git-protection.ts';
import { verifyGitSources } from './git-blob-sources.ts';
import { adoptLegacyObjects, initializeContentObjects, requireContentObjects, verifyContent } from './content-objects.ts';
import { canDeferFirstObjectCatalog, deferFirstObjectCatalog, ensureBaselineObjectCatalog, finishFirstObjectCatalog, isFirstObjectCatalogDeferred,
  recoverObjectBootstrap } from './object-bootstrap.ts';
import { controlGoal, controlLocation, currentGoalFormat, firstContentObjectsFormat, firstExecutionFormat, firstFullWorkspaceFormat, firstGoalIntentFormat,
  firstInputHistoryFormat, firstVersionGraphFormat, firstWorkspaceFormat, inspectControlFile, isWorkspaceFormat, latestControlGoal, openControlDb,
  readControlBoard, type ControlGoal } from './control-db.ts';
import { ensureExecutionReports, persistExecutionReport } from './execution-reports.ts';
import { ensureInputHistory, initializeInputHistory } from './input-history.ts';
import type { LegacyInputBoard } from '../publication/legacy-input.ts';
import { abandonInputUpgrade, certifyContentCutover, commitInputUpgrade, prepareInputCutover, prepareInputUpgradeBackup,
  reserveInputUpgrade, type InputCertification, type InputUpgrade } from './workspace-input-upgrade.ts';
import { assertBaselineCaptureSettled, assertObjectBootstrapSettled, assertObjectMaintenanceClear,
  assertObjectWritersStopped, maintenanceStopped, ownsObjectMaintenance, readObjectMaintenance, recoverContentSpools, recoverTeamContentSpools,
  reserveObjectMaintenance } from './workspace-object-maintenance.ts';
import { assertLegacyUpgradeReady, legacyRecoveryBlocker, retireStoppedBranchSlots } from './epoch-recovery.ts';
import { migrateGoalIntent, migrateIndependentControl } from './goal-upgrade.ts';
import { migrateRecordExecutions, migrateSharedWorkspace } from './workspace-upgrade.ts';
import { initializeVersionRefs } from './version-refs.ts';
import { confirmVersionBaseline, discardVersionMigration, initializeVersionBaseline, initializeVersionStore } from './version-store.ts';
import { discardStagedRevision, groupAtSyncedRevision } from '../workspace/branch-state.ts';
import { releaseStorageReadCache, storageRead } from './storage-read-cache.ts';
import { announceWorkspaceCommit, initializeWorkspaceSignals, noteWorkspaceSignal, watchWorkspaceSignals,
  workspaceSignalWrites, type WorkspaceSignal } from './workspace-signals.ts';
export type { WorkspaceSignal } from './workspace-signals.ts';

const PROTOCOL = 1;

type Coordinator = { session: string; pid: number; identity?: string; preparing?: true };
type Provider = { state: 'starting'; instance?: string; pid?: number; identity?: string } |
  { state: 'mounted'; instance: string; pid: number; identity?: string; mountRoot?: string; rootIdentity?: string };
type RecoveryOwner = { token: string; pid: number; identity: string };
type Mutation = { publicationRecovery?: true };
type ControlFeedback = { text: string; intent?: FeedbackRecord['intent']; supersedes?: number };
export interface WorkspaceState {
  goalId: string;
  protocol: number;
  /** New teams namespace native journals; historical journals keep their original names. */
  nativeScope?: string;
  /** Original dispatch key for reopening the draft. Use teamNameOf for the current native name. */
  teamName?: string;
  legacyReceiptRevision?: number;
  legacyMainline?: string;
  updatedAt?: number;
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
  gitProtection?: string;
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
  watchSignals(notify: (signal: WorkspaceSignal) => void): () => void;
  read<T>(query: (board: Board, db: Database, format: number) => T, lease?: WorkspaceLease): T;
  readRecovery<T>(query: (board: Board, db: Database, format: number) => T): T | undefined;
  close(): void;
  start(goal: string, projectGoal?: string): void;
  assertCoordinatorAdmission(previous?: WorkspaceLease): void;
  claimCoordinator(session: string, bind?: (board: Board) => void, options?: { preparation: true }): WorkspaceLease;
  bindCoordinator(lease: WorkspaceLease, sid: string): WorkspaceLease;
  settleCoordinatorLaunch(parentSid: string, launchId: string, runEpoch: number, failure?: string): void;
  releaseCoordinator(lease: WorkspaceLease, shutdownDeadline?: number): void;
  clearProvider(lease: WorkspaceLease, instance?: string, shutdownDeadline?: number): void;
  beginShutdownChecks(): () => void;
  assertNoShutdownReservations(lease: WorkspaceLease): void;
  recordCleanupProgress(lease: WorkspaceLease, progress: NonNullable<WorkspaceState['cleanupProgress']>): void;
  recordRealScanProgress(lease: WorkspaceLease, progress: NonNullable<WorkspaceState['realScanProgress']>): void;
  editPreparations<T>(lease: WorkspaceLease, change: (rows: NonNullable<Board['preparations']>) => T): T;
  beginEpochRecovery(verify: (board: Board, db: Database, format: number) => void): WorkspaceLease | null;
  assertRecoveryLease(lease: WorkspaceLease): void;
  finishEpochRecovery(lease: WorkspaceLease, complete: (board: Board, db: Database, format: number) => void): boolean;
  suspendEpochRecovery(lease: WorkspaceLease): void;
  assertLease(lease: WorkspaceLease): void;
  assertProduction(lease: WorkspaceLease): void;
  assertTarget(lease?: WorkspaceLease): void;
  verifyBaselineSources(lease: WorkspaceLease, signal?: AbortSignal): void;
  setBaseline(baseline: Baseline, lease?: WorkspaceLease, intent?: WorkspaceIntent): void;
  reserveBaselineCapture(lease: WorkspaceLease, intent?: WorkspaceIntent, watermark?: number): CaptureAuthority;
  assertBaselineCapture(authority: CaptureAuthority): void;
  acceptBaselineCapture(authority: CaptureAuthority): AcceptedCapture;
  discardBaselineCapture(authority: CaptureAuthority): void;
  baseline(): Baseline;
  baselineReport(offset?: number): BaselineSummary & { exclusions: Exclusion[]; nextDetailOffset?: number };
  initializationReport(offset?: number): InitializationReport;
  pendingInitialization(actor: WorkspaceActor): WorkspaceReceipt | null;
  mutate<T>(change: (board: Board, db: Database) => T, lease?: WorkspaceLease, options?: Mutation): T;
  updateControl(sid: string, request: ControlFeedback): FeedbackRecord;
  applyTodo(actor: WorkspaceActor, callId: string, input: TodoWrite, authorize: (board: Board) => TodoOwner): TeamPlan;
  applyTicketRecord<T>(actor: WorkspaceActor, callId: string, input: unknown, change: (board: Board) => T): T;
  receipt(actor: WorkspaceActor, attemptId: string, key: string): WorkspaceReceipt | null;
  applyPlan<T>(actor: WorkspaceActor, key: string, payload: unknown, change: (board: Board, db: Database) => T,
    project?: (value: T, publishedRevision: number) => T): T;
  applyHandoff(intent: WorkspaceIntent, payload: unknown, publish: (board: Board, db: Database) => unknown,
    options?: { redactPayload: true }): WorkspaceReceipt;
  beginIntent(intent: WorkspaceIntent, payload: unknown): { created: boolean; receipt: WorkspaceReceipt };
  updateHandoff(intent: WorkspaceIntent, payload: unknown,
    record: (board: Board, db: Database) => { state?: 'succeeded' | 'aborted'; result: unknown }): WorkspaceReceipt;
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

function checkTarget(workspace: WorkspaceState, store: WorkspaceStore): void {
  if (!workspace.repository || !workspace.targetRef) throw new Error(guidance.prepareDispatch);
  const actual = inspectRepository(workspace.root);
  if (actual.kind === 'unmanaged' || (actual.kind === 'unborn' && store.baselineReport().head !== null)
    || actual.rootIdentity !== workspace.rootIdentity
    || !isDeepStrictEqual(actual.repository, workspace.repository)) {
    throw new Error('Git worktree or repository mapping changed since the baseline.');
  }
  if (actual.targetRef !== workspace.targetRef) throw new Error(`Git target branch changed: expected ${workspace.targetRef}.`);
}

const validProcessIdentity = (value: unknown): value is string => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);

function checkProvider(workspace: WorkspaceState, historical = false): void {
  const provider = workspace.provider;
  if (provider !== undefined) {
    if (!workspace.coordinator || !provider || (provider.state !== 'starting' && provider.state !== 'mounted')) {
      throw new Error('Invalid workspace provider state.');
    }
    if (typeof provider.instance !== 'string' || !provider.instance ||
        (provider.pid === undefined ? provider.identity !== undefined
          : !Number.isSafeInteger(provider.pid) || provider.pid < 1 || !validProcessIdentity(provider.identity)) ||
        (provider.state === 'mounted' && (provider.pid === undefined || typeof provider.mountRoot !== 'string' ||
          !isAbsolute(provider.mountRoot) || resolve(provider.mountRoot) !== provider.mountRoot || provider.mountRoot === workspace.root ||
          (provider.mountRoot === parse(provider.mountRoot).root &&
            !(historical && workspace.nativeScope === undefined && process.platform === 'win32' && /^[A-Z]:\\$/i.test(provider.mountRoot))) ||
          typeof provider.rootIdentity !== 'string' || !provider.rootIdentity.startsWith(`${provider.instance}:`)))) {
      throw new Error('Invalid workspace provider identity.');
    }
    // A stopped mount may have disappeared; require a directory only when registering a new mount.
    if (provider.state === 'mounted' && !historical &&
        !statSync(provider.mountRoot!, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('The workspace provider mount is not a directory.');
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
  if (board.workspaceRemoved) return undefined;
  if (row.format === 1) {
    if (board.workspace !== undefined) throw new Error('Invalid legacy workspace protocol.');
    if (!board.closed) throw new Error(guidance.closeLegacy);
    return undefined;
  }
  const workspace = board.workspace as (WorkspaceState & { phase?: unknown; p2?: unknown; mode?: unknown }) | undefined;
  if (!workspace || workspace.protocol !== PROTOCOL || typeof workspace.goalId !== 'string' || !workspace.goalId
    || !Number.isSafeInteger(workspace.runEpoch) || workspace.runEpoch < 0
    || !Number.isSafeInteger(workspace.goalRev) || workspace.goalRev < 0
    || (workspace.updatedAt !== undefined && (!Number.isSafeInteger(workspace.updatedAt) || workspace.updatedAt < 0))
    || (workspace.nativeScope !== undefined && workspace.nativeScope !== workspace.goalId)
    || (workspace.teamName !== undefined && (typeof workspace.teamName !== 'string' || !workspace.teamName))
    || (workspace.legacyReceiptRevision !== undefined && (!Number.isSafeInteger(workspace.legacyReceiptRevision) ||
      workspace.legacyReceiptRevision < 0 || workspace.legacyReceiptRevision > workspace.goalRev))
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
      || workspace.coordinator.pid < 1 || !workspace.runEpoch || !validProcessIdentity(workspace.coordinator.identity)
      || (workspace.coordinator.preparing !== undefined && workspace.coordinator.preparing !== true)))
    || (workspace.recovery !== undefined && (!workspace.coordinator || !workspace.recovery
      || (workspace.recovery.owner !== undefined && (!workspace.recovery.owner
        || !Number.isSafeInteger(workspace.recovery.owner.pid) || workspace.recovery.owner.pid < 1
        || !validProcessIdentity(workspace.recovery.owner.identity) || !workspace.recovery.owner.token))))
    || (workspace.epochReady !== undefined && (workspace.epochReady !== true || !!workspace.coordinator))) {
    throw new Error('Invalid or unsupported conductor workspace protocol.');
  }
  checkProvider(workspace, true);
  delete workspace.mode;
  if (row.format === currentGoalFormat && workspace.nativeScope === undefined && workspace.legacyReceiptRevision === undefined) {
    for (const group of board.groups ?? []) group.legacyDraft = true;
    for (const batch of board.sealedBatches ?? []) batch.historical = true;
  }
  if (workspace.root !== root || workspace.rootIdentity !== rootIdentity) throw new Error('Workspace root identity mismatch.');
  if (!!workspace.baselineId !== !!workspace.repository || (!!workspace.baselineId &&
    (typeof workspace.targetRef !== 'string' || !workspace.targetRef.startsWith('refs/heads/')))) {
    throw new Error('Invalid workspace baseline identity.');
  }
  if (workspace.repository) checkRepositoryIdentity(workspace.repository, root, rootIdentity);
  if (row.format >= firstInputHistoryFormat) checkCompactHistory(board);
  return board;
}

const validHistoryCount = (n: number) => Number.isSafeInteger(n) && n >= 0;
function checkCompactHistory(board: Board): void {
  const workspace = board.workspace!;
  const ref = workspace.inputHistory;
  if (!ref || typeof ref.batch !== 'string' || !ref.batch ||
      !validHistoryCount(ref.realCount) || !validHistoryCount(ref.externalCount) || !validHistoryCount(ref.identitySequence) ||
      Object.hasOwn(board, 'realInputs') || Object.hasOwn(board, 'externalInputs') || Object.hasOwn(workspace, 'realIdentities')) {
    throw new Error('Invalid compact input history reference.');
  }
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

export function listTeams(cwd: string): Board[] {
  const { root, file } = controlLocation(cwd);
  const rootIdentity = directoryIdentity(root);
  const teams: Board[] = [];
  inspectControlFile(file, row => {
    const board = boardAt(row, root, rootIdentity);
    if (board) teams.push(board);
  }, { all: true });
  return teams;
}

function legacyTeamNames(board: Board): string[] {
  const workspace = board.workspace;
  if (!workspace || workspace.nativeScope !== undefined) return [];
  const names = new Set<string>();
  const add = (member?: string) => {
    if (!member) return;
    const name = teamMemberName(member);
    // Only strip the persisted hierarchy. A counter or generated suffix is
    // not evidence of the originally requested name.
    if (/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(name) && !/\d$|[a-f0-9]{8,}$/i.test(name)) names.add(name);
  };
  for (const name of workspace.coordinatorNames ?? []) add(name);
  if (!names.size) add(workspace.coordinatorMember ?? board.coordinator?.member);
  if (!names.size) {
    add(board.supervision?.current?.coordinator);
    for (const report of board.supervision?.history ?? []) add(report.coordinator);
  }
  return [...names];
}

export function teamNameOf(board: Board): string | undefined {
  const workspace = board.workspace;
  if (workspace?.teamName) {
    const member = workspace.coordinatorMember ?? workspace.coordinatorLaunch?.member;
    return member ? teamMemberName(member) : workspace.teamName;
  }
  const names = legacyTeamNames(board);
  return names.length === 1 ? names[0] : undefined;
}

function recordedTeamNames(board: Board): string[] {
  return board.workspace?.teamName ? [teamNameOf(board)!] : legacyTeamNames(board);
}

/** Public selectors identify the current coordinator, not earlier occupants of the workspace. */
export function teamByName(boards: readonly Board[], name: string): Board {
  let current: Board | undefined;
  let archived: Board | undefined;
  let multipleArchives = false;
  for (const board of boards) {
    const names = recordedTeamNames(board);
    if (!names.includes(name)) continue;
    if (board.closed) {
      multipleArchives ||= !!archived || names.length !== 1;
      archived = board;
    } else {
      if (current || names.length !== 1) throw new Error(`Ambiguous retained team name: ${name}.`);
      current = board;
    }
  }
  if (current) return current;
  if (multipleArchives) throw new Error(`Multiple closed teams share the name ${name}. Inspect /workspace.`);
  if (archived) return archived;
  throw new Error(`No team named ${JSON.stringify(name)}. Use the exact case-sensitive name from the project board.`);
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

function checkWriter(board: Board, intent: WorkspaceIntent, admittingContribution = false): Execution | undefined {
  const workspace = board.workspace!;
  checkActor(workspace, intent);
  assertProductionOpen(board);
  if (!workspace.coordinator || board.closed || board.paused) throw new Error('Workspace writes are not open.');
  checkCoordinatorProcess(workspace);
  if (intent.kind === 'initialization' && intent.attemptId === 'coordinator' && intent.actorSid === workspace.coordinator.session) return;
  if (intent.kind !== 'handoff' && intent.kind !== 'contribution') throw new Error('Workspace write access denied.');
  const execution = executions(board).find(record => record.active?.attemptId === intent.attemptId);
  const attempt = execution?.active;
  if (!attempt || attempt.authRev !== intent.authRev || attempt.generation !== intent.mountGeneration ||
      !attempt.rootIdentity || attempt.rootIdentity !== intent.rootIdentity ||
      !board.groups?.find(group => group.groupId === attempt.group)?.members.some(duty =>
        duty.attemptId === attempt.attemptId && duty.ticketId === attempt.id && duty.member === attempt.member &&
        duty.phase === attempt.phase && duty.leftSeq === undefined)) throw new Error('Workspace write access denied.');
  const claim = requireActiveAttempt(board, attempt, intent.actorSid, true);
  if (admittingContribution && intent.kind === 'contribution') assertWorkNotCancelled(board, claim);
  return execution;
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

function historicalFileReceipt(workspace: WorkspaceState, receipt: WorkspaceReceipt): boolean {
  return workspace.nativeScope === undefined && receipt.state !== 'pending' &&
    (receipt.kind === 'contribution' || receipt.kind === 'handoff' || receipt.kind === 'publication' || receipt.kind === 'writeback') &&
    (receipt.publishedRevision ?? receipt.expectedRevision) <= (workspace.legacyReceiptRevision ?? workspace.goalRev);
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

function authorityKey(board: Board, workspace: WorkspaceState): string {
  const attempts = [];
  for (const { active } of board.executions ?? []) if (active) {
    attempts.push([active.attemptId, active.authRev, active.state, active.revokedByGoalRevision, active.sid]);
  }
  return JSON.stringify([workspace.runEpoch, workspace.coordinator?.session, board.hostMainSid, workspace.coordinatorMember,
    Boolean(workspace.recovery), board.paused, board.closed, board.control?.revision, board.goalPlan?.revision,
    board.groups?.map(group => [group.groupId, group.state, group.mountGeneration]), attempts]);
}

function syncTargetKey(board: Board, workspace: WorkspaceState): string {
  return JSON.stringify([workspace.runEpoch, workspace.head, workspace.realRev, workspace.provider?.state, workspace.provider?.instance,
    Boolean(workspace.recovery), board.closed, board.paused, board.delivery?.state === 'pending',
    board.publicationPending?.batchId, board.publicationPending?.state, board.publicationReservationVersion]);
}

function syncBranchKey(group: NonNullable<Board['groups']>[number]): string {
  return JSON.stringify([group.syncedRev, group.head, group.workRev, group.state, group.checkpointId,
    group.mountGeneration, group.view?.epoch, group.view?.generation, group.view?.rootIdentity]);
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

export function openWorkspaceStore(cwd: string, teamId?: string): WorkspaceStore {
  return openStore(cwd, teamId);
}

function startDispatch(board: Board, assignment: string, projectGoal: string) {
  const ws = board.workspace!;
  const previous = board.goalPlan;
  if (ws.runEpoch) {
    const launch = ws.coordinatorLaunch;
    const runEpoch = launch?.runEpoch ?? ws.runEpoch;
    const history = board.dispatchHistory ??= [];
    // Only mutable records need a snapshot. Attempts, plans and reports already carry their epoch.
    history.push({ runEpoch, teamName: teamNameOf(board), teamTask: board.goal,
      projectGoal: board.projectGoal ?? board.goal, goalRevision: previous?.revision,
      snapshot: {
        updatedAt: ws.updatedAt, head: ws.head, realRev: ws.realRev, coordinator: ws.coordinatorMember ?? launch?.member,
        role: launch?.role, failure: launch?.failure, feedbackCount: board.control?.feedback.length ?? 0,
        tickets: history.length ? board.tickets.filter(ticket => ticket.recordEpoch === runEpoch) : board.tickets,
        groups: board.groups?.map(({ groupId, name, kind, head, purpose }) => ({ groupId, name, kind, head, purpose })),
        delivery: board.teamDelivery && !history.some(item => item.snapshot?.delivery?.id === board.teamDelivery!.id)
          ? board.teamDelivery : undefined,
      } });
  }
  if (board.supervision?.current) {
    board.supervision.history.push(board.supervision.current);
    delete board.supervision.current;
  }
  board.goal = assignment;
  board.projectGoal = projectGoal;
  if (previous) {
    const revision = previous.revision + 1;
    recordGoal(board, { text: assignment, revision, intentRevision: revision, constraints: previous.constraints,
      exclusions: previous.exclusions, conditions: previous.conditions }, { kind: 'startup', text: assignment });
  }
}

type TeamName = string | { generated: string } | { requested: string };

export function openNamedTeam(cwd: string, name: TeamName, assignment: string, projectGoal?: string): WorkspaceStore {
  if (typeof name === 'string') assertTeamName(emptyBoard(), name.replace(/(?<=Team)(?:-\d+)+$/, ''));
  return openStore(cwd, undefined, { name, assignment, projectGoal: projectGoal?.trim() ? projectGoal : assignment });
}

function openStore(cwd: string, teamId?: string, named?: { name: TeamName; assignment: string; projectGoal: string }): WorkspaceStore {
  const { root, directory } = controlLocation(cwd);
  const rootIdentity = directoryIdentity(root);
  const decode = (row: ControlGoal | null) => boardAt(row, root, rootIdentity);
  const { db, file } = openControlDb(root, row => {
    if (!decode(row) && teamId !== undefined) throw new Error(`Workspace team is archival only: ${teamId}`);
  }, { teamId });
  try {
    const databaseIdentity = controlIdentity(file);
    const latest = latestControlGoal(db);
    let selectedTeam = teamId;
    const currentRow = () => selectedTeam === undefined ? latest.get() : controlGoal(db, selectedTeam);
    const assertIdentity = () => {
      if (directoryIdentity(root) !== rootIdentity || controlLocation(root).file !== file || controlIdentity(file) !== databaseIdentity) {
        throw new Error('Workspace or control database identity changed.');
      }
    };
    let bound: Pick<WorkspaceState, 'goalId' | 'runEpoch'> | undefined = named ? undefined : decode(currentRow())?.workspace;
    selectedTeam ??= bound?.goalId;
    db.transaction(() => {
      assertIdentity();
      const row = currentRow();
      decode(row);
      if (row?.format === currentGoalFormat &&
          db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_execution_reports'").get()) {
        ensureExecutionReports(db);
      }
      initializeWorkspaceSignals(db);
      db.exec(gitProtectionSchema);
      db.exec(`CREATE TABLE IF NOT EXISTS workspace_baselines (
        goal_id TEXT PRIMARY KEY, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspace_baseline_payloads (
        id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspace_baseline_captures (
        id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, owner TEXT NOT NULL, authority TEXT NOT NULL,
        metadata TEXT, payload TEXT, UNIQUE(goal_id, owner)
      );
      CREATE TABLE IF NOT EXISTS workspace_baseline_reviews (
        goal_id TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL, payload TEXT,
        PRIMARY KEY(goal_id, kind)
      );
      CREATE TABLE IF NOT EXISTS workspace_receipts (
        goal_id TEXT NOT NULL, attempt_id TEXT NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(goal_id, attempt_id, key)
      );`);
    }).immediate();
    const insert = db.query('INSERT INTO goals (goal_format, snapshot) VALUES (?, ?)');
    const save = db.query('UPDATE goals SET goal_format = ?, snapshot = ? WHERE id = ?');
    const saveField = (field: string) => db.query(`UPDATE goals SET snapshot = json_set(
      json_remove(snapshot, '$.board.workspace.mode'), '$.board.${field}', json(?), '$.board.workspace.updatedAt',
      MAX(COALESCE(json_extract(snapshot,'$.board.workspace.updatedAt'),0),?)) WHERE id = ?`);
    const saveCleanup = saveField('workspace.cleanupProgress');
    const saveLaunch = saveField('workspace.coordinatorLaunch');
    const saveRealScan = saveField('workspace.realScanProgress');
    const savePreparations = saveField('preparations');
    const saveTodos = saveField('todos');
    const saveTickets = saveField('tickets');
    const writeBaseline = db.query('INSERT INTO workspace_baselines (goal_id, payload) VALUES (?, ?)');
    const discardBaselinePayload = db.query(`DELETE FROM workspace_baseline_payloads WHERE id=? AND goal_id=?
      AND NOT EXISTS (SELECT 1 FROM workspace_baselines b WHERE b.goal_id=workspace_baseline_payloads.goal_id
        AND b.payload='${baselinePayloadPrefix}' || workspace_baseline_payloads.id)`);
    const hasBaseline = db.query('SELECT 1 FROM workspace_baselines WHERE goal_id=?');
    const stagedCapture = db.query<{ metadata: string | null }, [string, string]>(
      'SELECT metadata FROM workspace_baseline_captures WHERE id=? AND authority=?');
    const reviewSummary = db.query<{ summary: string }, [string, string]>(
      'SELECT summary FROM workspace_baseline_reviews WHERE goal_id=? AND kind=?');
    const detailLimit = 8;
    const baselineDetails = db.query<{ value: string }, [string, number, number]>(`
      SELECT detail.value FROM workspace_baselines b
      LEFT JOIN workspace_baseline_payloads p ON p.goal_id=b.goal_id
        AND substr(b.payload,1,${baselinePayloadPrefix.length})='${baselinePayloadPrefix}'
        AND p.id=substr(b.payload,${baselinePayloadPrefix.length + 1})
      JOIN json_each(COALESCE(p.payload,b.payload), '$.workingTree.exclusions') AS detail
      WHERE b.goal_id=? LIMIT ? OFFSET ?`);
    const initializationDetails = db.query<{ value: string }, [string, string, number, number]>(`
      SELECT detail.value FROM workspace_baseline_reviews, json_each(payload, ?) AS detail
      WHERE goal_id=? AND kind='proposal' LIMIT ? OFFSET ?`);
    const legacyBaselineSummary = db.query<{ summary: string }, [string]>(`
      SELECT json_object('state','prepared','root',json_extract(payload,'$.root'),
        'repository',json_extract(payload,'$.repository.worktree'),'scope',json_extract(payload,'$.repository.scope'),
        'targetRef',json_extract(payload,'$.targetRef'),'head',json_extract(payload,'$.head'),
        'headTree',json_extract(payload,'$.headTree.tree'),'index',json_extract(payload,'$.index.fingerprint'),
        'tree',json_extract(payload,'$.workingTree.tree'),'initialization',json_extract(payload,'$.initialization'),
        'exclusionCount',json_array_length(payload,'$.workingTree.exclusions')) AS summary
      FROM workspace_baselines WHERE goal_id=?`);
    const readReceipt = db.query<{ payload: string }, [string, string, string]>(
      'SELECT payload FROM workspace_receipts WHERE goal_id = ? AND attempt_id = ? AND key = ?');
    const readPendingInitialization = db.query<{ payload: string }, [string]>(`
      SELECT payload FROM workspace_receipts WHERE goal_id = ? AND attempt_id = 'coordinator'
        AND json_extract(payload, '$.kind') = 'initialization' AND json_extract(payload, '$.state') = 'pending'
      LIMIT 1`);
    const insertReceipt = db.query('INSERT INTO workspace_receipts (goal_id, attempt_id, key, payload) VALUES (?, ?, ?, ?)');
    const updateReceipt = db.query('UPDATE workspace_receipts SET payload = ? WHERE goal_id = ? AND attempt_id = ? AND key = ?');

    const subscriptions = new Set<() => void>();
    function commit<T>(change: () => T): T {
      const before = workspaceSignalWrites(db);
      const value = db.transaction(change).immediate();
      if (!db.inTransaction && workspaceSignalWrites(db) !== before) announceWorkspaceCommit(file);
      return value;
    }

    function selected() {
      assertIdentity();
      const row = currentRow();
      const board = decode(row);
      if (!row || !board) {
        if (selectedTeam !== undefined) throw new Error(`Workspace team not found: ${selectedTeam}`);
        return;
      }
      const workspace = board.workspace!;
      selectedTeam ??= workspace.goalId;
      bound ??= { goalId: workspace.goalId, runEpoch: workspace.runEpoch };
      return { row, board, workspace };
    }

    function current() {
      const state = selected();
      if (!state) throw new Error(guidance.startWorkspace);
      return state;
    }

    function readIntent(goalId: string, attemptId: string, key: string): WorkspaceReceipt | null {
      const row = readReceipt.get(goalId, attemptId, key);
      return row ? JSON.parse(row.payload) as WorkspaceReceipt : null;
    }

    function replayIntent(workspace: WorkspaceState, intent: WorkspaceIntent, payloadDigest: string): WorkspaceReceipt | null {
      const previous = readIntent(intent.goalId, intent.attemptId, intent.opKey);
      if (previous) {
        if (previous.actorSid !== intent.actorSid || previous.runEpoch !== intent.runEpoch) throw new Error('Receipt belongs to another actor or epoch.');
        if (previous.payloadDigest !== payloadDigest || previous.kind !== intent.kind) throw new Error('KEY_REUSED: Operation key has different content.');
        if (previous.legacy || historicalFileReceipt(workspace, previous)) {
          throw new Error('The operation belongs to read-only migration history.');
        }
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

    function baselineCaptureVersion(metadata: string | null | undefined): string | undefined {
      if (!metadata) return;
      const review = JSON.parse(metadata) as StagedReview;
      return review.kind === 'baseline' ? review.baseline.tree : review.kind === 'version-stage' ? review.tree : undefined;
    }

    function requireCaptureOwner(ws: WorkspaceState, authority: CaptureAuthority) {
      if (authority.bootstrapIdentity) {
        if (ws.goalId !== authority.goalId || ws.coordinator || ws.runEpoch || authority.runEpoch ||
            authority.coordinatorPid !== process.pid || authority.bootstrapIdentity !== processIdentity(process.pid)) {
          throw new Error('Initial baseline reservation is no longer owned by this process.');
        }
      } else {
        assertLeaseAccess(ws, authority);
        if (ws.coordinator?.pid !== authority.coordinatorPid || ws.recovery?.owner?.token !== authority.recoveryToken) {
          throw new Error('Baseline capture owner changed.');
        }
      }
    }

    function requireBaselineCapture(board: Board, authority: CaptureAuthority) {
      const ws = board.workspace!;
      requireCaptureOwner(ws, authority);
      const pending = stagedCapture.get(authority.id, JSON.stringify(authority));
      if (!pending || board.closed || ws.goalRev !== authority.revision || ws.baselineId ||
          ws.head !== authority.head || ws.realRev !== authority.realRev ||
          ws.root !== authority.root || ws.rootIdentity !== authority.rootIdentity || databaseIdentity !== authority.databaseIdentity) {
        throw new Error('Baseline capture authorization or reservation changed.');
      }
      return pending;
    }

    function reserveCapture(lease?: WorkspaceLease, intent?: WorkspaceIntent, watermark = 0) {
      if (db.inTransaction) throw new Error('A baseline capture requires a durable reservation.');
      return db.transaction(() => {
        const { board, workspace: ws } = current();
        assertObjectMaintenanceClear(db);
        if (lease) assertLeaseAccess(ws, lease);
        else if (ws.runEpoch || ws.coordinator || intent) throw new Error('A current coordinator lease is required.');
        assertBaselineCaptureSettled(db, ws.goalId);
        if (!intent && readPendingInitialization.get(ws.goalId)) {
          throw new Error('The pending initialization receipt must be published with the baseline.');
        }
        if (board.closed || ws.baselineId || (ws.recovery && !intent) ||
            (intent && (intent.goalId !== ws.goalId || intent.kind !== 'initialization' || intent.attemptId !== 'coordinator' ||
              (!ws.recovery && (intent.runEpoch !== ws.runEpoch || intent.actorSid !== lease!.session || intent.expectedRevision !== ws.goalRev)) ||
              resolveIntent(intent).state !== 'pending'))) {
          throw new Error('Baseline capture requires its active coordinator and initialization intent.');
        }
        const id = crypto.randomUUID();
        const authority: CaptureAuthority = { goalId: ws.goalId, runEpoch: ws.runEpoch, session: lease?.session ?? id, id, root,
          rootIdentity, database: file, databaseIdentity, revision: ws.goalRev, watermark, head: ws.head, realRev: ws.realRev,
          coordinatorPid: ws.coordinator?.pid ?? process.pid, bootstrapIdentity: lease ? undefined : processIdentity(process.pid),
          recoveryToken: ws.recovery?.owner?.token, intent };
        db.run('INSERT INTO workspace_baseline_captures (id,goal_id,owner,authority) VALUES (?,?,?,?)',
          [authority.id, authority.goalId, authority.recoveryToken ?? authority.session, JSON.stringify(authority)]);
        return authority;
      }).immediate();
    }

    // A direct pre-launch install can stop before the first coordinator ever exists.
    function recoverInitialCapture() {
      const { workspace: ws } = current();
      if (ws.runEpoch || ws.coordinator || ws.baselineId) return;
      const record = db.query<{ authority: string }, [string]>(
        'SELECT authority FROM workspace_baseline_captures WHERE goal_id=?').get(ws.goalId);
      if (!record) return;
      const owner = JSON.parse(record.authority) as CaptureAuthority;
      const stopped = () => {
        const { workspace } = current();
        if (workspace.goalId !== owner.goalId || workspace.runEpoch || workspace.coordinator || workspace.baselineId ||
            !owner.bootstrapIdentity || !processStopped(owner.coordinatorPid, owner.bootstrapIdentity) ||
            !stagedCapture.get(owner.id, record.authority)) throw new Error('Initial baseline capture is not proven stopped.');
      };
      discardGitProtection(db, ws.goalId, owner.id, stopped);
      db.transaction(() => {
        stopped();
        db.run('DELETE FROM workspace_baseline_captures WHERE id=? AND authority=?', [owner.id, record.authority]);
      }).immediate();
    }

    function acceptBaseline(board: Board, baseline: Omit<StagedBaseline, 'gitStamp'>, previous: boolean,
      install: () => void, confirmVersion: () => void, lease?: WorkspaceLease, intent?: WorkspaceIntent, catalogIdentity?: string) {
      if (baseline.root !== root || baseline.rootIdentity !== rootIdentity ||
          (baseline.head === null ? baseline.headTree !== null : !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseline.head) || !baseline.headTree) ||
          !/^[0-9a-f]{64}$/.test(baseline.tree) || !baseline.targetRef.startsWith('refs/heads/')) {
        throw new Error('Baseline does not identify a real target in this workspace.');
      }
      const workspace = board.workspace!;
      let receipt: WorkspaceReceipt | undefined;
      if (ownsRecovery(workspace) && !intent) throw new Error('Recovery may only resolve the original initialization intent.');
      if (intent) {
        if (!lease || intent.goalId !== workspace.goalId || intent.kind !== 'initialization' ||
            intent.attemptId !== 'coordinator' || intent.runEpoch > lease.runEpoch ||
            (intent.runEpoch === lease.runEpoch && intent.actorSid !== lease.session)) {
          throw new Error('A current coordinator lease and matching initialization intent are required.');
        }
        receipt = resolveIntent(intent);
        if (receipt.state === 'aborted') throw new Error('The initialization intent is aborted.');
        const proof = baseline.initialization;
        if (!proof || proof.plan !== initializationDigest(receipt.payload) || proof.targetRef !== baseline.targetRef ||
            proof.head !== baseline.head || proof.tree !== baseline.headTree) {
          throw new Error('Git initialization proof does not match the approved intent and baseline.');
        }
        if (receipt.state === 'pending' && receipt.runEpoch === workspace.runEpoch && !ownsRecovery(workspace) &&
            receipt.expectedRevision !== workspace.goalRev) throw new Error('Workspace revision changed.');
      } else if (readPendingInitialization.get(workspace.goalId)) {
        throw new Error('The pending initialization receipt must be published with the baseline.');
      }
      if (!previous) {
        checkRepositoryIdentity(baseline.repository, root, rootIdentity);
        install();
        workspace.repository = baseline.repository;
        workspace.baselineId = baseline.tree;
        workspace.head = baseline.tree;
        const format = currentRow()!.format;
        if (!ownsRecovery(workspace) || format >= firstGoalIntentFormat) workspace.realRev = baseline.tree;
        workspace.targetRef = baseline.targetRef;
        if (format >= firstVersionGraphFormat) {
          confirmVersion();
          initializeVersionRefs(db, board);
        }
        finishFirstObjectCatalog(db, workspace.goalId, catalogIdentity);
      }
      if (receipt?.state === 'pending') {
        receipt.state = 'succeeded';
        receipt.result = baseline.initialization;
        receipt.publishedRevision = workspace.goalRev + Number(!previous);
        updateReceipt.run(JSON.stringify(receipt), receipt.goalId, receipt.attemptId, receipt.opKey);
      }
    }

    const pendingReceipt = db.query(`SELECT 1 FROM workspace_receipts WHERE goal_id = ?
      AND COALESCE(json_extract(payload, '$.state'), '') NOT IN ('succeeded','aborted') LIMIT 1`);

    function unresolved(board: Board, workspace: WorkspaceState, final = true): boolean {
      return !!(board.publicationPending || (board.teamDeliveryPending && board.teamDeliveryPending.state !== 'resume') ||
        board.delivery?.state === 'pending' ||
        readPendingInitialization.get(workspace.goalId) ||
        (final && pendingReceipt.get(workspace.goalId)));
    }

    const hasTable = db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
    function hasLiveReservations({ goalId, runEpoch }: WorkspaceState): boolean {
      return !!hasTable.get('workspace_operation_queue') &&
        !!db.query(`SELECT 1 FROM workspace_operation_queue WHERE goal_id=? AND epoch=?
          AND state IN ('waiting','offered','held') LIMIT 1`).get(goalId, runEpoch);
    }

    let shutdownChecks = 0;
    let regularBusyTimeout = 0;
    function beginShutdownChecks() {
      if (!shutdownChecks) {
        regularBusyTimeout = db.query<{ timeout: number }, []>('PRAGMA busy_timeout').get()!.timeout;
        // SQLite's busy handler blocks this thread, including the host timeout.
        // Use no wait on this connection while retiring this owner and its callbacks.
        db.exec('PRAGMA busy_timeout = 0');
      }
      shutdownChecks++;
      return () => {
        if (!--shutdownChecks) db.exec(`PRAGMA busy_timeout = ${regularBusyTimeout}`);
      };
    }

    function verifyShutdownDeadline(deadline: number): void {
      if (performance.now() >= deadline) throw new Error('The shutdown verification deadline elapsed.');
    }

    function hasPendingPublication(goalId: string): boolean {
      return !!hasTable.get('workspace_publication_plans') &&
        !!db.query(`SELECT 1 FROM workspace_publication_plans WHERE goal_id=?
          AND COALESCE(json_extract(payload,'$.state'),'') NOT IN ('published','aborted','aborted_partial') LIMIT 1`).get(goalId);
    }

    function archiveReady(board: Board, workspace: WorkspaceState): boolean {
      const revision = board.goalPlan?.revision;
      if (revision === undefined || !board.goalCompletions?.some(completion => completion.revision === revision) ||
          board.paused || feedbackStatus(board).some(feedback => !feedback.executed)) return false;
      const goalId = workspace.goalId;
      // Completion of a plan is not permission to retire mounted branches or their saved work.
      if (board.teamDeliveryPending || board.groups?.some(group => group.kind && group.state !== 'discarded') ||
          hasLiveReservations(workspace)) return false;
      if (hasPendingPublication(goalId)) return false;
      try {
        for (const group of board.groups ?? []) {
          if (group.state === 'discarded') continue;
          const ledger = readLedger(board, db, group.groupId);
          if (ledger && (ledger.state.fence || ledger.state.issue || unfinished(ledger).length || fragmentHistory(ledger).length)) return false;
          if (workspace.baselineId && (group.view || group.checkpointId || ledger?.state.restoreCheckpointId)) {
            const tail = stoppedWorkspaceTail(workspace.root, workspace.baselineId, nativeWorkspaceGroup(group.groupId, workspace.nativeScope));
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
      assertObjectMaintenanceClear(db);
      const blocker = legacyRecoveryBlocker(board, db, format);
      if (blocker) throw new ContributionError('RECOVERY_REQUIRED', blocker);
      checkCoordinatorAdmission(board, workspace, previous);
      if ((format < firstExecutionFormat ? board.tickets as Ticket[] : executions(board)).some(execution => execution.active)) {
        throw new Error(guidance.resolveAttempts);
      }
      if (unresolved(board, workspace, format >= firstGoalIntentFormat)) {
        throw new ContributionError('RECOVERY_REQUIRED', guidance.resolvePreparation);
      }
      if (format < currentGoalFormat) {
        const row = readBaselineRecord(db, workspace.goalId);
        return assertLegacyUpgradeReady(board, db, format, row ? JSON.parse(row.payload) as Baseline : undefined);
      }
    }

    function writeRecord<T>(actor: WorkspaceActor, callId: string, input: unknown,
      authorize: (board: Board, rowId: number) => { key: string; change: () => T }): T {
      if (!callId.trim()) throw new Error('A record operation key is required.');
      const digest = createHash('sha256').update(encodePayload(input)).digest('hex');
      return commit(() => {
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
      });
    }

    function mutate<T>(change: (board: Board, db: Database) => T, lease?: WorkspaceLease,
      options?: Mutation & { initializationRecovery?: true }): T {
      return edit((board, workspace) => {
        if (board.closed) throw new Error('The workspace goal is archived.');
        if (lease) assertLeaseAccess(workspace, lease);
        if ((workspace.recovery || options?.publicationRecovery) && !lease) {
          throw new Error('A current coordinator lease is required.');
        }
        if (options?.publicationRecovery && (!workspace.recovery || (!board.publicationPending && !board.teamDeliveryPending))) {
          throw new Error('Publication recovery requires its active old-epoch lease and pending batch.');
        }
        if (workspace.recovery && !options?.publicationRecovery &&
          !(options?.initializationRecovery && readPendingInitialization.get(workspace.goalId))) assertProductionOpen(board);
        if (board.delivery?.state === 'pending') assertProductionOpen(board);
        return change(board, db);
      });
    }

    type PreparedClaim = { row: ControlGoal; board: Board; verify: () => void; upgrade: InputUpgrade; certification: InputCertification };
    function edit<T>(change: (board: Board, workspace: WorkspaceState, format: number) => T,
      leaseChange?: 'claim' | 'bind' | 'recovery' | 'release' | 'control', shutdownDeadline?: number, prepared?: PreparedClaim): T {
      if (shutdownDeadline !== undefined) verifyShutdownDeadline(shutdownDeadline);
      return commit(() => {
        if (shutdownDeadline !== undefined) verifyShutdownDeadline(shutdownDeadline);
        if (leaseChange === 'claim' || leaseChange === 'recovery') assertObjectMaintenanceClear(db);
        prepared?.verify();
        const { row, board, workspace } = prepared ? { ...prepared, workspace: prepared.board.workspace! } : current();
        bound ??= { goalId: workspace.goalId, runEpoch: workspace.runEpoch };
        if (bound.goalId !== workspace.goalId || bound.runEpoch !== workspace.runEpoch) {
          throw new Error('Workspace goal or run epoch changed.');
        }
        if (row.format < currentGoalFormat && leaseChange !== 'claim' && leaseChange !== 'recovery' && !ownsRecovery(workspace)) {
          throw new ContributionError('RECOVERY_REQUIRED', 'Resume the goal with a new coordinator, or use /reconcile to settle its original stopped run.');
        }
        if (!leaseChange && workspace.runEpoch && !workspace.coordinator) throw new Error('Coordinator lease has been released.');
        if (!leaseChange && workspace.recovery && !ownsRecovery(workspace)) throw new Error('Coordinator lease is restricted to the recovering process.');
        const before = JSON.stringify({ board });
        const { goalId, runEpoch, root, rootIdentity, protocol, coordinator, goalRev, nativeScope, teamName, updatedAt } = workspace;
        const inputBatch = workspace.inputHistory?.batch;
        const provider = workspace.provider;
        const savedProvider = provider && JSON.stringify(provider);
        const session = coordinator?.session;
        const pid = coordinator?.pid;
        const identity = coordinator?.identity;
        const preparing = coordinator?.preparing;
        const recovery = workspace.recovery && JSON.stringify(workspace.recovery);
        const epochReady = workspace.epochReady;
        const wasClosed = board.closed;
        let format = row.format;
        if (leaseChange === 'claim') {
          if (prepared) {
            checkCoordinatorAdmission(board, workspace);
            commitInputUpgrade(db, prepared.upgrade, board);
            if (workspace.baselineId && row.format < firstVersionGraphFormat) {
              workspace.realRev ??= prepared.certification.realRev;
              initializeVersionRefs(db, board, prepared.certification.sequences);
            }
            db.exec('DROP TRIGGER IF EXISTS workspace_operation_queue_pause');
            format = currentGoalFormat;
          } else {
            if (format !== currentGoalFormat) throw new Error('The source changed; request a new coordinator claim.');
            assertAdmission(board, workspace, format);
            assertBaselineCaptureSettled(db, workspace.goalId);
            if (workspace.baselineId || !isFirstObjectCatalogDeferred(db, workspace.goalId)) requireContentObjects(root);
          }
          if (workspace.nativeScope === undefined && workspace.legacyReceiptRevision === undefined) {
            // Older formats are only projected as historical after their original
            // migration has interpreted the existing workflow records.
            if (prepared) {
              for (const group of board.groups ?? []) group.legacyDraft = true;
              for (const batch of board.sealedBatches ?? []) batch.historical = true;
            }
            workspace.legacyReceiptRevision = goalRev;
            workspace.legacyMainline = workspace.head;
          }
        }
        const { legacyReceiptRevision, legacyMainline, preUpgradeReceiptRevision: receiptBoundary } = workspace;
        const beforeAuthority = authorityKey(board, workspace);
        const beforeTarget = syncTargetKey(board, workspace);
        let beforeBranches: Map<string, string> | undefined;
        if (workspace.head) for (const group of board.groups ?? []) {
          if (group.state !== 'discarded' && !groupAtSyncedRevision(group, workspace.head, workspace.runEpoch)) {
            (beforeBranches ??= new Map()).set(group.groupId, syncBranchKey(group));
          }
        }
        const result = change(board, workspace, row.format);
        requireSynchronous(result);
        if (workspace !== board.workspace || workspace.goalId !== goalId || workspace.protocol !== protocol
          || workspace.root !== root || workspace.rootIdentity !== rootIdentity || workspace.nativeScope !== nativeScope
          || workspace.updatedAt !== updatedAt || workspace.teamName !== teamName || workspace.legacyMainline !== legacyMainline
          || workspace.legacyReceiptRevision !== legacyReceiptRevision || Object.hasOwn(workspace, 'mode')
          || workspace.goalRev !== goalRev || workspace.preUpgradeReceiptRevision !== receiptBoundary || workspace.inputHistory?.batch !== inputBatch
          || ((!leaseChange || leaseChange === 'control') && (workspace.runEpoch !== runEpoch
            || workspace.epochReady !== epochReady || (workspace.recovery && JSON.stringify(workspace.recovery)) !== recovery
            || (workspace.recovery && (workspace.provider && JSON.stringify(workspace.provider)) !== savedProvider)
            || workspace.coordinator?.session !== session || workspace.coordinator?.pid !== pid
            || workspace.coordinator?.identity !== identity || workspace.coordinator?.preparing !== preparing))) {
          throw new Error('Workspace identity and epoch can only be changed by the store.');
        }
        checkProvider(workspace, workspace.provider === provider && (workspace.provider && JSON.stringify(workspace.provider)) === savedProvider);
        if (format >= firstInputHistoryFormat) checkCompactHistory(board);
        if (prepared || JSON.stringify({ board }) !== before) {
          workspace.goalRev++;
          workspace.updatedAt = Math.max(updatedAt ?? 0, Date.now());
          save.run(format, JSON.stringify({ board }), row.id);
          noteWorkspaceSignal(db, workspace, 'board');
          if (beforeAuthority !== authorityKey(board, workspace)) noteWorkspaceSignal(db, workspace, 'authority');
          if (beforeTarget !== syncTargetKey(board, workspace)) noteWorkspaceSignal(db, workspace, 'sync-target');
          else if (workspace.head) {
            for (const group of board.groups ?? []) {
              const prior = beforeBranches?.get(group.groupId);
              if (group.state === 'discarded' || groupAtSyncedRevision(group, workspace.head, workspace.runEpoch)) {
                if (prior !== undefined) noteWorkspaceSignal(db, workspace, 'branch-available', group.groupId);
              } else if (prior !== syncBranchKey(group)) noteWorkspaceSignal(db, workspace, 'branch-available', group.groupId);
              beforeBranches?.delete(group.groupId);
            }
            if (beforeBranches?.size) for (const groupId of beforeBranches.keys()) {
              noteWorkspaceSignal(db, workspace, 'branch-available', groupId);
            }
          }
          if (!wasClosed && board.closed && format === currentGoalFormat) {
            db.run('DELETE FROM workspace_record_receipts WHERE goal_id=?', [goalId]);
          }
        }
        if (shutdownDeadline !== undefined) verifyShutdownDeadline(shutdownDeadline);
        return result;
      });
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

    function prepareClaim(catalogueAdopted = false): PreparedClaim | undefined {
      const preview = db.transaction(() => {
        const { row, board, workspace } = current();
        if (row.format >= currentGoalFormat) return;
        if (bound && (bound.goalId !== workspace.goalId || bound.runEpoch !== workspace.runEpoch)) {
          throw new Error('Workspace goal or run epoch changed.');
        }
        const settlements = assertAdmission(board, workspace, row.format);
        const capture = readBaselineRecord(db, workspace.goalId);
        const baseline = capture ? JSON.parse(capture.payload) as Baseline : undefined;
        return { row, board: board as LegacyInputBoard, baseline, settlements };
      }).deferred();
      if (!preview) return;
      const { row, board, baseline, settlements } = preview;
      const assertSource = () => {
        assertIdentity();
        assertObjectMaintenanceClear(db);
        assertBaselineCaptureSettled(db, board.workspace!.goalId);
        // Team authority and version references change through this snapshot.
        // Writes by other teams are not changes to the certified source.
        const current = currentRow();
        if (current?.id !== row.id || current.format !== row.format || current.snapshot !== row.snapshot) {
          throw new Error('The migration source changed; request a new coordinator claim.');
        }
        if (baseline) {
          checkRepositoryIdentity(baseline.repository, root, rootIdentity);
          assertWorktreePublicationClear(baseline);
        }
      };
      const predecessor = row.format < firstGoalIntentFormat;
      const upgrade = reserveInputUpgrade(db, directory, row, board, predecessor ? firstGoalIntentFormat : currentGoalFormat, assertSource);
      try {
        if (row.format >= firstContentObjectsFormat) requireContentObjects(root);
        else if (!catalogueAdopted) adoptLegacyObjects(root);
        if (!predecessor) {
          initializeVersionStore(db);
          if (row.format < firstVersionGraphFormat) discardVersionMigration(db, board.workspace!.goalId);
        }
        const backup = prepareInputUpgradeBackup(db, directory, upgrade, board, baseline, assertSource);
        const verify = () => { assertSource(); backup.verify(); };
        if (!predecessor) {
          const certification = backup.certification;
          if (!certification) throw new Error('The upgrade source has no verified input and version history.');
          if (row.format < firstInputHistoryFormat) {
            db.transaction(() => {
              ensureInputHistory(db);
              ensureExecutionReports(db);
            }).immediate();
            prepareInputCutover(db, upgrade, board, certification);
          } else certifyContentCutover(db, upgrade, board, certification);
          return { row, board, verify, upgrade, certification };
        }
        // Earlier migrations change receipts and ledgers in one transaction.
        // Commit their valid predecessor without claiming or advancing its epoch.
        commit(() => {
          verify();
          if (settlements) for (const receipt of settlements) {
            updateReceipt.run(JSON.stringify(receipt), receipt.goalId, receipt.attemptId, receipt.opKey);
          }
          for (let format = row.format; format < firstGoalIntentFormat; format++) {
            const migrate = goalUpgrades[format];
            if (!migrate) throw new Error(`No upgrade from conductor format ${format}.`);
            migrate(board, db, row, baseline);
          }
          commitInputUpgrade(db, upgrade, board);
          board.workspace!.updatedAt = Date.now();
          save.run(firstGoalIntentFormat, JSON.stringify({ board }), row.id);
          noteWorkspaceSignal(db, board.workspace!, 'board');
        });
      } catch (error) {
        abandonInputUpgrade(db, upgrade);
        throw error;
      }
      return prepareClaim(true);
    }

    function claim(session: string, bind?: (board: Board) => void, options?: { preparation: true }): WorkspaceLease {
      if (!session.trim()) throw new Error('A coordinator session is required.');
      recoverInitialCapture();
      const prepared = prepareClaim();
      let workspace: WorkspaceState;
      try {
        workspace = edit((board, ws) => {
          if (named && options?.preparation) startDispatch(board, named.assignment, named.projectGoal);
          delete ws.provider;
          delete ws.cleanupProgress;
          delete ws.coordinatorMember;
          ws.coordinator = { session, pid: process.pid, identity: processIdentity(process.pid), ...(options && { preparing: true }) };
          if (ws.epochReady) delete ws.epochReady;
          else ws.runEpoch++;
          // A trusted launcher definition cannot override an existing digest.
          for (const check of board.requiredChecks ?? []) if (check.awaitingDefinition && check.definitionDigest === undefined) {
            const definition = submissionCheckDefinition(check.name);
            if (!definition) continue;
            check.definitionDigest = definition.digest;
            delete check.awaitingDefinition;
          }
          requireSynchronous(bind?.(board));
          if (named && options?.preparation) {
            const actual = teamNameOf(board)!;
            if (actual !== ws.teamName) {
              const other = retainedTeam(actual);
              if (other && (other === 'ambiguous' || other.workspace.goalId !== ws.goalId)) {
                throw new Error(`Coordinator ${actual} already names another workspace. Choose a different task name.`);
              }
            }
          }
          return ws;
        }, 'claim', undefined, prepared);
      } catch (error) {
        if (prepared) abandonInputUpgrade(db, prepared.upgrade);
        throw error;
      }
      bound = workspace;
      return { goalId: workspace.goalId, runEpoch: workspace.runEpoch, session };
    }

    function retainedTeam(name: string) {
      let match: { row: ControlGoal; workspace: WorkspaceState } | undefined;
      // Closed teams retain their name for history, but don't reserve it for new work.
      const rows = db.query<ControlGoal, [string, string]>(`SELECT id,goal_format AS format,snapshot FROM goals
        WHERE json_valid(snapshot) AND json_extract(snapshot,'$.board.closed')=0 AND
          (json_extract(snapshot,'$.board.workspace.teamName')=? OR json_type(snapshot,'$.board.workspace.teamName') IS NULL
          OR coalesce(json_extract(snapshot,'$.board.workspace.coordinatorMember'),
            json_extract(snapshot,'$.board.workspace.coordinatorLaunch.member')) LIKE ?)`);
      for (const row of rows.iterate(name, `%${name}`)) {
        const board = readControlBoard(row);
        const names = recordedTeamNames(board);
        if (board.workspace?.teamName !== name && !names.includes(name)) continue;
        if (match || names.length > 1) return 'ambiguous';
        const workspace = decode(row)?.workspace;
        if (workspace) match = { row, workspace };
      }
      return match;
    }

    function namedTeam(name: string): WorkspaceState | undefined {
      const match = retainedTeam(name);
      if (match === 'ambiguous') throw new Error(`Ambiguous retained team name: ${name}. Inspect the matching teams with /workspace.`);
      if (!match) return;
      const { row, workspace } = match;
      if (workspace.teamName === undefined) {
        workspace.teamName = name;
        db.run("UPDATE goals SET snapshot=json_set(snapshot,'$.board.workspace.teamName',?) WHERE id=?", [name, row.id]);
        noteWorkspaceSignal(db, workspace, 'board');
      }
      return workspace;
    }

    // OMP allocates per session. Never give a generated job a different public name or reopen another Main's draft.
    function freshTeamName(candidate: string): string {
      const name = roleName(candidate, 'Team');
      if (retainedTeam(name)) throw new Error(`Coordinator ${name} already names a retained workspace. Choose a different task name.`);
      return name;
    }

    function start(goal: string, projectGoal?: string, requested?: TeamName): void {
      if (!goal.trim()) throw new Error('A workspace goal is required.');
      if (projectGoal !== undefined && !projectGoal.trim()) throw new Error('A project goal is required.');
      const explicit = typeof requested === 'object' && 'requested' in requested ? requested.requested : undefined;
      const canonical = explicit !== undefined ? roleName(explicit, 'Team') : typeof requested === 'string' ? requested : undefined;
      const retained = () => (explicit && explicit !== canonical ? namedTeam(explicit) : undefined) ??
        (canonical ? namedTeam(canonical) : undefined);
      function publish(deferred: boolean) {
        const name = typeof requested === 'object' && 'generated' in requested ? freshTeamName(requested.generated) : canonical;
        const goalId = crypto.randomUUID();
        const workspace: WorkspaceState = {
          goalId, nativeScope: goalId, ...(name !== undefined && { teamName: name }),
          protocol: PROTOCOL, root, rootIdentity, runEpoch: 0, goalRev: 0, updatedAt: Date.now(),
        };
        if (deferred) deferFirstObjectCatalog(db, goalId);
        else requireContentObjects(root);
        createRecordReceipts(db);
        ensureInputHistory(db);
        ensureExecutionReports(db);
        initializeVersionStore(db);
        const board: Board = { ...emptyBoard(goal), ...(projectGoal !== undefined && { projectGoal }), workspace };
        initializeInputHistory(db, board);
        insert.run(currentGoalFormat, JSON.stringify({ board }));
        noteWorkspaceSignal(db, workspace, 'board');
        return workspace;
      }
      const preparation = commit(() => {
        assertIdentity();
        const existing = retained();
        if (existing) return { workspace: existing };
        const row = latest.get();
        const pending = readObjectMaintenance(db);
        if (pending?.kind === 'adoption' && maintenanceStopped(pending)) {
          db.run('DELETE FROM workspace_object_maintenance WHERE token=?', [pending.token]);
        } else if (pending) assertObjectMaintenanceClear(db);
        if (!row) {
          // This row and its first-catalogue reservation must become visible at once.
          if (canDeferFirstObjectCatalog(root, db)) return { workspace: publish(true) };
          return { empty: true };
        }
        if (row.format >= firstContentObjectsFormat) return {};
        assertObjectWritersStopped(db);
        const token = crypto.randomUUID();
        reserveObjectMaintenance(db, 'adoption', token, '{}');
        return { token };
      });
      let chosen = preparation.workspace;
      if (!chosen) {
        try {
          if (preparation.token) adoptLegacyObjects(root);
          else if (preparation.empty) initializeContentObjects(root);
          else ensureBaselineObjectCatalog(root);
          chosen = commit(() => {
            assertIdentity();
            if (preparation.token) {
              if (!ownsObjectMaintenance(readObjectMaintenance(db), 'adoption', preparation.token)) {
                throw new Error('The object catalogue preparation changed.');
              }
              db.run('DELETE FROM workspace_object_maintenance WHERE token=?', [preparation.token]);
            } else assertObjectMaintenanceClear(db);
            return retained() ?? publish(false);
          });
        } catch (error) {
          if (preparation.token) db.run(`UPDATE workspace_object_maintenance SET owner_pid=NULL,owner_identity=NULL
            WHERE token=? AND owner_pid=? AND owner_identity=?`, [preparation.token, process.pid, processIdentity(process.pid)]);
          throw error;
        }
      }
      selectedTeam = chosen.goalId;
      bound = chosen;
      recoveryToken = undefined;
    }

    const store: WorkspaceStore = {
      view() {
        return selected()?.board ?? emptyBoard();
      },
      watchExternalChanges(notify) {
        const version = db.query<{ seq: number }, [string | null]>(
          "SELECT MAX(seq) AS seq FROM workspace_signals WHERE type='board' AND goal_id=?");
        let last: number | undefined;
        let lastTeam: string | undefined;
        return () => {
          const board = selectedTeam === undefined ? this.view() : undefined;
          const seq = version.get(selectedTeam ?? null)?.seq ?? 0;
          if (last === seq && lastTeam === selectedTeam) return;
          notify(board ?? this.view());
          last = seq;
          lastTeam = selectedTeam;
        };
      },
      watchSignals(notify) {
        const unsubscribe = watchWorkspaceSignals(file, signal => {
          if (signal.goalId === selectedTeam) notify(signal);
        });
        const stop = () => { subscriptions.delete(stop); unsubscribe(); };
        subscriptions.add(stop);
        return stop;
      },
      read<T>(query: (board: Board, db: Database, format: number) => T, lease?: WorkspaceLease): T {
        const read = () => {
          const { row, board, workspace } = current();
          bound ??= { goalId: workspace.goalId, runEpoch: workspace.runEpoch };
          if (bound.goalId !== workspace.goalId || bound.runEpoch !== workspace.runEpoch) {
            throw new Error('Workspace goal or run epoch changed.');
          }
          if (lease) assertLeaseAccess(workspace, lease);
          const value = query(board, db, row.format);
          requireSynchronous(value);
          return value;
        };
        return db.inTransaction ? db.transaction(read).deferred() : storageRead(db, read);
      },
      readRecovery<T>(query: (board: Board, db: Database, format: number) => T): T | undefined {
        const read = () => {
          const source = selected();
          if (!source) return;
          const value = query(source.board, db, source.row.format);
          requireSynchronous(value);
          return value;
        };
        return db.inTransaction ? db.transaction(read).deferred() : storageRead(db, read);
      },
      updateControl(sid, request) {
        return edit((board, workspace) => {
          const launch = workspace.coordinatorLaunch;
          const launchPending = launch?.runEpoch === workspace.runEpoch && launch.phase !== 'settled';
          if (!sid) throw new Error('Only the current Main session for this team can record user feedback.');
          if (board.hostMainSid !== sid) {
            const { goalId } = workspace;
            // The host authenticates Main. Only explicit resume of a released
            // named team can transfer control to a fresh Main session.
            if (request.intent !== 'resume' || teamId !== goalId || !workspace.teamName || board.control?.mode !== 'stopped' ||
                workspace.coordinator || workspace.provider || workspace.recovery || launchPending || unresolved(board, workspace) ||
                hasLiveReservations(workspace) || hasPendingPublication(goalId) || executions(board).some(execution => execution.active)) {
              throw new Error('Only the current Main session for this team can record user feedback.');
            }
            assertBaselineCaptureSettled(db, goalId);
            if (hasTable.get('workspace_proof_state') && db.query(`SELECT 1 FROM workspace_proof_state WHERE goal_id=?
              AND (json_type(payload,'$.branchInstall') IS NOT NULL OR json_type(payload,'$.fence') IS NOT NULL) LIMIT 1`).get(goalId)) {
              throw new Error('The stopped team still owns a branch install or restore operation.');
            }
            board.hostMainSid = sid;
          }
          assertProductionOpen(board);
          const feedback = receiveFeedback(board, request);
          if (request.intent === 'stop' && !workspace.coordinator && !workspace.provider && !launchPending &&
              !unresolved(board, workspace) && canConfirmControlStopped(board)) confirmControlStopped(board);
          return feedback;
        }, 'control');
      },
      close() {
        for (const stop of subscriptions) stop();
        releaseStorageReadCache(db);
        db.close();
      },
      start(goal, projectGoal) { start(goal, projectGoal); },
      assertCoordinatorAdmission(previous) {
        const { row, board, workspace } = current();
        assertAdmission(board, workspace, row.format, previous);
      },
      claimCoordinator: claim,
      bindCoordinator(lease, sid) {
        if (!sid.trim() || sid === lease.session) throw new Error('A different coordinator session is required.');
        return edit((board, workspace) => {
          assertLeaseAccess(workspace, lease);
          if (!workspace.coordinator?.preparing || workspace.recovery || board.closed ||
              board.control?.mode === 'stopping' || board.control?.mode === 'stopped') {
            throw new Error('The coordinator lease is not a pending preparation.');
          }
          assertBaselineCaptureSettled(db, lease.goalId);
          workspace.coordinator.session = sid;
          delete workspace.coordinator.preparing;
          return { ...lease, session: sid };
        }, 'bind');
      },
      settleCoordinatorLaunch(parentSid, launchId, runEpoch, failure) {
        commit(() => {
          assertIdentity();
          if (!parentSid || !bound || bound.runEpoch !== runEpoch) return;
          const row = currentRow();
          if (row?.format !== currentGoalFormat) return;
          const board = decode(row);
          const workspace = board?.workspace;
          const launch = workspace?.coordinatorLaunch;
          if (!board || !workspace || workspace.goalId !== bound.goalId || workspace.runEpoch !== runEpoch || board.hostMainSid !== parentSid ||
              launch?.id !== launchId || launch.runEpoch !== runEpoch || launch.phase === 'settled') return;

          if (workspace.coordinator || workspace.provider || workspace.recovery) {
            const reason = failure ?? launch.failure ??
              'The native coordinator ended before its workspace release was confirmed. Inspect /reconcile.';
            if (launch.phase === 'cleaning' && launch.failure === reason) return;
            launch.phase = 'cleaning';
            launch.failure = reason;
          } else {
            launch.phase = 'settled';
            launch.settledAt = Date.now();
            if (failure !== undefined) launch.failure = failure;
          }
          const at = Date.now();
          if (launch.phase === 'settled' && !board.closed && canConfirmControlStopped(board) &&
              !unresolved(board, workspace) && !hasPendingPublication(workspace.goalId) && !hasLiveReservations(workspace)) {
            confirmControlStopped(board);
            workspace.goalRev++;
            workspace.updatedAt = Math.max(workspace.updatedAt ?? 0, at);
            save.run(row.format, JSON.stringify({ board }), row.id);
            noteWorkspaceSignal(db, workspace, 'authority');
          } else saveLaunch.run(JSON.stringify(launch), at, row.id);
          noteWorkspaceSignal(db, workspace, 'board');
        });
      },
      beginShutdownChecks,
      assertNoShutdownReservations(lease) {
        const { workspace } = current();
        assertLeaseAccess(workspace, lease);
        if (hasLiveReservations(workspace)) throw new Error('Workspace write reservations are still active.');
      },
      editPreparations(lease, change) {
        return commit(() => {
          const { row, board, workspace } = current();
          assertLeaseAccess(workspace, lease);
          if (row.format !== currentGoalFormat || workspace.recovery || workspace.coordinator!.pid !== process.pid) {
            throw new Error('Preparation diagnostics require the current owning coordinator.');
          }
          const rows = board.preparations ?? [];
          const before = JSON.stringify(rows);
          const cancelled = (records: typeof rows) => JSON.stringify(records.filter(entry => entry.cancelRequestedAt !== undefined)
            .map(entry => [entry.id, entry.attemptId, entry.cancelRequestedAt]));
          const beforeCancellation = cancelled(rows);
          const result = change(rows);
          requireSynchronous(result);
          const after = JSON.stringify(rows);
          if (before !== after) {
            savePreparations.run(after, Date.now(), row.id);
            noteWorkspaceSignal(db, workspace, 'board');
            if (beforeCancellation !== cancelled(rows)) noteWorkspaceSignal(db, workspace, 'authority');
          }
          return result;
        });
      },
      // Shutdown diagnostics do not advance the production revision, including
      // while an issued publication or pending delivery still owns its intent.
      recordCleanupProgress(lease, progress) {
        commit(() => {
          const { row, workspace } = current();
          assertLeaseAccess(workspace, lease);
          if (workspace.recovery || workspace.coordinator!.pid !== process.pid ||
              progress.goalId !== lease.goalId || progress.runEpoch !== lease.runEpoch || progress.coordinatorSession !== lease.session) {
            throw new Error('Cleanup progress requires the current owning coordinator.');
          }
          if (!isDeepStrictEqual(progress, workspace.cleanupProgress)) {
            saveCleanup.run(JSON.stringify(progress), Date.now(), row.id);
            noteWorkspaceSignal(db, workspace, 'board');
          }
        });
      },
      recordRealScanProgress(lease, progress) {
        // An advisory update must not wait behind an input worker's staging write.
        const { timeout } = db.query<{ timeout: number }, []>('PRAGMA busy_timeout').get()!;
        db.exec('PRAGMA busy_timeout = 0');
        try {
          commit(() => {
            const { row, board, workspace } = current();
            assertLeaseAccess(workspace, lease);
            if (board.closed || workspace.recovery || workspace.coordinator!.pid !== process.pid ||
                progress.goalId !== lease.goalId || progress.runEpoch !== lease.runEpoch || progress.session !== lease.session) {
              throw new Error('Scan progress requires the current owning coordinator.');
            }
            if (!isDeepStrictEqual(progress, workspace.realScanProgress)) {
              saveRealScan.run(JSON.stringify(progress), Date.now(), row.id);
              noteWorkspaceSignal(db, workspace, 'board');
            }
          });
        } finally { db.exec(`PRAGMA busy_timeout = ${timeout}`); }
      },
      releaseCoordinator(lease, shutdownDeadline) {
        if (shutdownDeadline !== undefined && !shutdownChecks) throw new Error('Shutdown release requires bounded database checks.');
        edit((board, workspace) => {
          assertLeaseAccess(workspace, lease);
          if (workspace.recovery || workspace.coordinator!.pid !== process.pid) throw new Error('Only the owning coordinator may release its lease.');
          assertNoPendingPublication(board);
          assertObjectBootstrapSettled(db, workspace.goalId);
          assertBaselineCaptureSettled(db, workspace.goalId);
          if (unresolved(board, workspace)) throw new Error(guidance.pendingGit);
          if (executions(board).some(execution => execution.active)) throw new Error(guidance.releaseAttempts);
          if (workspace.provider) throw new Error(guidance.providerShutdown);
          if (shutdownDeadline !== undefined && hasLiveReservations(workspace)) throw new Error('Workspace write reservations are still active.');
          if (workspace.baselineId && workspace.nativeScope === undefined && workspace.legacyReceiptRevision === undefined) {
            const stored = readBaselineRecord(db, workspace.goalId);
            if (!stored) throw new ContributionError('AUDIT_UNKNOWN', 'The original workspace baseline is missing.');
            assertWorktreePublicationClear(JSON.parse(stored.payload) as Baseline);
          }
          if (!board.closed && archiveReady(board, workspace)) board.closed = true;
          const cleanup = workspace.cleanupProgress;
          if (cleanup?.stage === 'releasing' && cleanup.goalId === lease.goalId && cleanup.runEpoch === lease.runEpoch &&
              cleanup.coordinatorSession === lease.session) {
            cleanup.stage = cleanup.blockers.length ? 'blocked' : 'released';
            cleanup.updatedAt = Date.now();
            cleanup.completed.push('releasing', 'released');
          }
          delete workspace.coordinatorMember;
          delete workspace.coordinator;
        }, 'release', shutdownDeadline);
      },
      clearProvider(lease, instance, shutdownDeadline) {
        if (shutdownDeadline !== undefined && !shutdownChecks) throw new Error('Shutdown provider cleanup requires bounded database checks.');
        edit((_board, workspace) => {
          assertLeaseAccess(workspace, lease);
          if (workspace.recovery || workspace.coordinator!.pid !== process.pid || !workspace.provider ||
            workspace.provider.instance !== instance ||
            (workspace.provider.pid !== undefined &&
              !processStopped(workspace.provider.pid, workspace.provider.identity!))) {
            throw new Error(guidance.verifyShutdown);
          }
          delete workspace.provider;
        }, undefined, shutdownDeadline);
      },
      beginEpochRecovery(verify) {
        recoverInitialCapture();
        const token = crypto.randomUUID();
        const lease = edit((board, workspace, format) => {
          const coordinator = workspace.coordinator;
          if (!coordinator) {
            requireSynchronous(verify(board, db, format));
            if (unresolved(board, workspace, format >= firstGoalIntentFormat)) {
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
          requireSynchronous(verify(board, db, format));
          // The coordinator and any previous recovery worker owner are proven stopped.
          workspace.recovery = { owner: { token, pid: process.pid, identity: processIdentity(process.pid) } };
          return { goalId: workspace.goalId, runEpoch: workspace.runEpoch, session: coordinator.session };
        }, 'recovery');
        if (lease) {
          recoveryToken = token;
          try {
            const { row: { format }, workspace } = current();
            recoverTeamContentSpools(root, db, lease.goalId);
            if (!recoverObjectBootstrap(root, db, undefined, lease.goalId)) assertObjectBootstrapSettled(db, lease.goalId);
            const captures = db.query<{ id: string; metadata: string | null }, [string]>(
              'SELECT id,metadata FROM workspace_baseline_captures WHERE goal_id=?').all(lease.goalId);
            if (captures.length) {
              // Keep the only cleanup anchor until all independently committed stage deletions have completed.
              if (format >= firstVersionGraphFormat) for (const { metadata } of captures) {
                const revision = baselineCaptureVersion(metadata);
                if (revision) discardStagedRevision(db, revision, lease.goalId);
              }
              for (const { id } of captures) {
                discardGitProtection(db, lease.goalId, id, () => requireRecovery(current().workspace, lease));
              }
              db.transaction(() => {
                requireRecovery(current().workspace, lease);
                for (const { id } of captures) discardBaselinePayload.run(id, lease.goalId);
                db.run('DELETE FROM workspace_baseline_captures WHERE goal_id=?', [lease.goalId]);
              }).immediate();
            }
            if (format < firstContentObjectsFormat) {
              adoptLegacyObjects(root);
            } else if (workspace.baselineId || !isFirstObjectCatalogDeferred(db, workspace.goalId)) requireContentObjects(root);
            if (workspace.baselineId && format >= firstContentObjectsFormat) this.verifyBaselineSources(lease);
          } catch (error) {
            this.suspendEpochRecovery(lease);
            throw error;
          }
        }
        return lease;
      },
      assertRecoveryLease(lease) { requireRecovery(current().workspace, lease); },
      finishEpochRecovery(lease, complete) {
        const finished = edit((board, workspace, format) => {
          requireRecovery(workspace, lease);
          if (unresolved(board, workspace, false)) return false;
          requireSynchronous(complete(board, db, format));
          if (unresolved(board, workspace, format >= firstGoalIntentFormat) ||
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
        checkTarget(workspace, store);
      },
      verifyBaselineSources(lease, signal) {
        signal?.throwIfAborted();
        const { workspace } = current();
        assertLeaseAccess(workspace, lease);
        const baseline = this.baseline();
        verifyBaselineGit(db, workspace, baseline, () => {
          const overlay = baseline.gitBaseline?.overlay;
          if (overlay?.object) verifyContent(root, overlay.object, overlay.size, { signal });
          verifyGitSources(root, baseline.repository, baseline.headTree.entries, signal);
        }, () => {
          signal?.throwIfAborted();
          assertLeaseAccess(current().workspace, lease);
        });
      },
      mutate,
      setBaseline(baseline, lease, intent) {
        if (baseline.gitBaseline && !lease) recoverInitialCapture();
        const authority = baseline.gitBaseline && !current().workspace.baselineId ? reserveCapture(lease, intent) : undefined;
        try {
          let confirm: ((workspace: WorkspaceState) => void) | undefined;
          let gitStamp: string | undefined, ignoreStamp: string | undefined;
          if (authority) {
            const state = inspectRepository(root);
            if (state.kind === 'unmanaged' || state.head !== baseline.head || state.targetRef !== baseline.targetRef ||
                !isDeepStrictEqual(state.repository, baseline.repository)) throw new Error('Git repository or reference changed before baseline confirmation.');
            protectGitCapture(db, authority, state, () => this.assertBaselineCapture(authority));
            gitStamp = gitBaselineStamp(state.repository, state.targetRef);
            const index = stat(state.repository.indexPath);
            if (index && !index.isFile() || (index ? hashStable(state.repository.indexPath, index).object : null) !== baseline.index.fingerprint) {
              throw new Error('Git index changed before baseline confirmation.');
            }
            ignoreStamp = gitignoreStamp(root);
            const path = join(root, '.gitignore'), info = stat(path);
            if (info) {
              if (!info.isFile() || hashStable(path, info).object !== baseline.entries.find(entry => fold(entry.path) === '.gitignore')?.object) {
                throw new Error('.gitignore changed before baseline confirmation.');
              }
            } else if (baseline.gitBaseline?.overlay) throw new Error('.gitignore disappeared before baseline confirmation.');
            const overlay = baseline.gitBaseline?.overlay;
            if (overlay?.object) verifyContent(root, overlay.object, overlay.size);
            verifyGitSources(root, state.repository, baseline.headTree.entries);
            // A branch can advance while the private ref is being created, before the first stamp.
            if (!isDeepStrictEqual(inspectRepository(root), state)) {
              throw new Error('Git repository or reference changed before baseline confirmation.');
            }
            confirm = prepareGitAcceptance(db, authority, baseline);
          }
          mutate(board => {
            const ws = board.workspace!, goalId = ws.goalId;
            if (authority) {
              requireBaselineCapture(board, authority);
              if (gitBaselineStamp(baseline.repository, baseline.targetRef) !== gitStamp || gitignoreStamp(root) !== ignoreStamp) {
                throw new Error('Git index, reference or .gitignore changed before baseline confirmation.');
              }
            } else assertBaselineCaptureSettled(db, goalId);
            const previous = readBaselineRecord(db, goalId);
            if (previous && !isDeepStrictEqual(JSON.parse(previous.payload), JSON.parse(JSON.stringify(baseline)))) {
              throw new Error('The workspace baseline is already fixed.');
            }
            acceptBaseline(board, { ...baseline, headTree: baseline.headTree.tree }, !!previous, () => {
              if (baseline.gitBaseline && !authority) throw new Error('The baseline reservation changed.');
              confirm?.(ws);
              if (currentRow()!.format < firstVersionGraphFormat) writeBaseline.run(goalId, JSON.stringify(baseline));
              else {
                const id = authority?.id ?? crypto.randomUUID();
                db.run('INSERT INTO workspace_baseline_payloads (id,goal_id,payload) VALUES (?,?,?)', [id, goalId, encodeBaselineRecord(db, baseline, goalId)]);
                writeBaseline.run(goalId, baselinePayloadPrefix + id);
                db.run('INSERT INTO workspace_baseline_reviews (goal_id,kind,summary) VALUES (?,?,?)',
                  [goalId, 'baseline', JSON.stringify(baselineSummary(baseline))]);
              }
            }, () => initializeVersionBaseline(db, baseline, goalId), lease, intent);
            if (authority) db.run('DELETE FROM workspace_baseline_captures WHERE id=?', [authority.id]);
          }, lease, { initializationRecovery: true });
        } finally {
          if (authority) this.discardBaselineCapture(authority);
        }
      },
      reserveBaselineCapture: reserveCapture,
      assertBaselineCapture(authority) { requireBaselineCapture(current().board, authority); },
      acceptBaselineCapture(authority) {
        const staged = requireBaselineCapture(current().board, authority);
        if (!staged.metadata) throw new Error('Baseline capture was not staged.');
        const review = JSON.parse(staged.metadata) as StagedReview;
        if (review.kind === 'version-stage') throw new Error('Baseline capture was not staged.');
        const baseline = review.baseline;
        const confirm = authority.intent ? undefined : prepareGitAcceptance(db, authority, baseline);
        return mutate<AcceptedCapture>(board => {
          if (requireBaselineCapture(board, authority).metadata !== staged.metadata) throw new Error('Baseline capture changed before confirmation.');
          if (!authority.intent && (baseline.ignoreStamp === undefined || gitignoreStamp(root) !== baseline.ignoreStamp)) {
            throw new Error('.gitignore changed before baseline confirmation.');
          }
          if (hasBaseline.get(authority.goalId) || gitBaselineStamp(baseline.repository, baseline.targetRef) !== baseline.gitStamp) {
            throw new Error('Git index or reference changed before baseline confirmation.');
          }
          acceptBaseline(board, baseline, false, () => {
            confirm?.(board.workspace!);
            if (currentRow()!.format < firstVersionGraphFormat) {
              db.run(`INSERT INTO workspace_baselines (goal_id,payload)
                SELECT goal_id,payload FROM workspace_baseline_captures WHERE id=?`, [authority.id]);
            } else {
              const binding = db.query<{ payload: string }, [string, string]>(`SELECT ${authority.intent ? "''" : 'payload'} AS payload
                FROM workspace_baseline_payloads WHERE id=? AND goal_id=?`).get(authority.id, authority.goalId);
              if (!binding || (!authority.intent && digest(binding.payload) !== review.bindingDigest)) {
                throw new Error('The staged baseline payload is missing or changed.');
              }
              if (!authority.intent) verifyBaselineBinding(db, binding.payload, authority.goalId);
              writeBaseline.run(authority.goalId, baselinePayloadPrefix + authority.id);
            }
            db.run('INSERT INTO workspace_baseline_reviews (goal_id,kind,summary) VALUES (?,?,?)',
              [authority.goalId, 'baseline', JSON.stringify(review.summary)]);
          }, () => { confirmVersionBaseline(db, { ...baseline, workingTree: { tree: baseline.tree } }, authority.goalId, review.version); },
          authority, authority.intent, review.catalogIdentity);
          if (currentRow()!.format >= firstVersionGraphFormat) {
            db.run('DELETE FROM workspace_baseline_captures WHERE id=?', [authority.id]);
          }
          return { state: 'prepared', initialization: baseline.initialization };
        }, authority, { initializationRecovery: true });
      },
      discardBaselineCapture(authority) {
        const { row, workspace } = current();
        if (authority.goalId !== workspace.goalId) return;
        const request = JSON.stringify(authority);
        const staged = stagedCapture.get(authority.id, request);
        if (!staged) return;
        requireCaptureOwner(workspace, authority);
        if (!recoverContentSpools(root, db, authority.id) || !recoverObjectBootstrap(root, db, authority.id)) return;
        discardGitProtection(db, authority.goalId, authority.id, () => requireCaptureOwner(current().workspace, authority));
        if (row.format >= firstVersionGraphFormat) {
          const version = baselineCaptureVersion(staged.metadata);
          if (version) discardStagedRevision(db, version, authority.goalId);
        }
        db.transaction(() => {
          if (!stagedCapture.get(authority.id, request)) return;
          requireCaptureOwner(current().workspace, authority);
          // Discard only the unaccepted stage. Sources are content-addressed and
          // can already belong to older revisions; collection decides reachability.
          discardBaselinePayload.run(authority.id, authority.goalId);
          db.run('DELETE FROM workspace_baseline_captures WHERE id=? AND authority=?', [authority.id, request]);
        }).immediate();
      },
      baseline() {
        const { workspace } = current();
        const row = readBaselineRecord(db, workspace.goalId);
        if (!row) throw new Error('The workspace baseline is not fixed.');
        return JSON.parse(row.payload) as Baseline;
      },
      baselineReport(offset = 0) {
        const { workspace } = current();
        if (!workspace.baselineId) throw new Error('The workspace baseline is not fixed.');
        const row = reviewSummary.get(workspace.goalId, 'baseline') ?? legacyBaselineSummary.get(workspace.goalId);
        if (!row) throw new Error('The workspace baseline is missing.');
        const summary = JSON.parse(row.summary) as BaselineSummary;
        if (summary.initialization === null) delete summary.initialization;
        return { ...summary, exclusions: offset < summary.exclusionCount
          ? baselineDetails.all(workspace.goalId, detailLimit, offset).map(item => JSON.parse(item.value) as Exclusion) : [],
          ...(offset + detailLimit < summary.exclusionCount ? { nextDetailOffset: offset + detailLimit } : {}) };
      },
      initializationReport(offset) {
        const { board, workspace } = current();
        const plan = board.startupInitialization;
        if (!plan) throw new Error('There is no startup initialization proposal.');
        const legacy = 'include' in plan;
        const summary = legacy ? initializationSummary(plan) : plan;
        const length = Math.max(summary.includeCount, summary.excludeCount, summary.blockerCount);
        if (offset === undefined) return { ...summary, ...(length ? { nextDetailOffset: 0 } : {}) };
        const end = offset + detailLimit;
        const page = (path: '$.include' | '$.exclude' | '$.blockers') =>
          initializationDetails.all(path, workspace.goalId, detailLimit, offset);
        return { ...summary,
          include: legacy ? plan.include.slice(offset, end) : page('$.include').map(item => JSON.parse(item.value) as BaseEntry),
          exclude: legacy ? plan.exclude.slice(offset, end) : page('$.exclude').map(item => JSON.parse(item.value) as Exclusion),
          blockers: legacy ? plan.blockers.slice(offset, end) : page('$.blockers').map(item => item.value),
          ...(end < length ? { nextDetailOffset: end } : {}) };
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
            if (!alreadyInitialized) {
              saveTodos.run(JSON.stringify(board.todos), Date.now(), rowId);
              noteWorkspaceSignal(db, board.workspace!, 'board');
            }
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
            const before = JSON.stringify(board.tickets);
            const result = change(board);
            const after = JSON.stringify(board.tickets);
            if (before !== after) {
              saveTickets.run(after, Date.now(), rowId);
              noteWorkspaceSignal(db, workspace, 'board');
            }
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
        if (historicalFileReceipt(workspace, receipt) || (receipt.state !== 'pending' && (row.format === firstWorkspaceFormat ||
          (receipt.publishedRevision ?? receipt.expectedRevision) <= (workspace.preUpgradeReceiptRevision ?? -1)))) {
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
          const previous = replayIntent(workspace, intent, payloadDigest);
          if (previous) return previous;
          const execution = checkWriter(board, intent)!;
          const before = JSON.stringify(board);
          const result = publish(board, db);
          requireSynchronous(result);
          const attempt = execution.history.at(-1);
          if (attempt?.attemptId === intent.attemptId && attempt.report && !attempt.report.detail) {
            persistExecutionReport(db, board, execution, attempt);
          }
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
          const previous = replayIntent(workspace, intent, payloadDigest);
          if (previous) return { created: false, receipt: previous };
          checkWriter(board, intent, true);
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
      updateHandoff(intent, payload, record) {
        if (intent.kind !== 'handoff') throw new Error('A branch handoff intent is required.');
        checkKey(intent.attemptId, intent.opKey);
        return edit((board, workspace, format) => {
          if (format !== currentGoalFormat || workspace.recovery) throw new Error('Handoff requires the live issuing epoch.');
          checkReader(board, intent, intent.attemptId, false, format);
          const receipt = resolveIntent(intent);
          if (receipt.authRev !== intent.authRev || receipt.mountGeneration !== intent.mountGeneration ||
              receipt.rootIdentity !== intent.rootIdentity) throw new Error('Handoff intent is not authorized.');
          assertReceiptPayload(receipt, payload);
          if (receipt.state !== 'pending') return receipt;
          const execution = checkWriter(board, intent)!;
          const before = JSON.stringify(board);
          const update = record(board, db);
          requireSynchronous(update);
          if (update.state === 'succeeded') {
            const attempt = execution.history.at(-1);
            if (attempt?.attemptId === intent.attemptId && attempt.report && !attempt.report.detail) {
              persistExecutionReport(db, board, execution, attempt);
            }
            receipt.publishedRevision = workspace.goalRev + Number(before !== JSON.stringify(board));
          }
          if (update.state) receipt.state = update.state;
          receipt.result = JSON.parse(encodePayload(update.result));
          updateReceipt.run(JSON.stringify(receipt), receipt.goalId, receipt.attemptId, receipt.opKey);
          return receipt;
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
          let installed: PublicationSync = synchronization;
          if (synchronization.status !== 'failed') {
            const published = plan.settlementRev ?? plan.treeRef;
            const reached = new Set([published]);
            for (const step of mainlineSteps(db, board, published, workspace.head!)) {
              reached.add('batchId' in step ? step.publishedRev : step.revision);
            }
            const groups = (board.groups ?? []).filter(group => group.state !== 'discarded' &&
              (!reached.has(group.syncedRev) || !readConfirmedSyncImage(board, db, group))).map(group => group.groupId);
            installed = groups.length ? { status: 'pending', groups } : { status: 'synchronized' };
          }
          if (isDeepStrictEqual(previous, installed)) return receipt;
          receipt.result = JSON.parse(encodePayload({ ...result, synchronization: installed }));
          updateReceipt.run(JSON.stringify(receipt), receipt.goalId, receipt.attemptId, receipt.opKey);
          noteWorkspaceSignal(db, workspace, 'board');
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
    if (named) start(named.assignment, named.projectGoal, named.name);
    return store;
  } catch (error) {
    db.close();
    throw error;
  }
}
