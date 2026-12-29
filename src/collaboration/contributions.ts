import guidance from '../../prompts/guidance.json';
import type { Database } from 'bun:sqlite';
import { addAbortListener } from 'node:events';
import { watch } from 'node:fs';
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { directoryMode } from '../baseline/baseline-files.ts';
import { digest } from '../baseline/baseline-git.ts';
import type { Baseline, BaseEntry } from '../baseline/baseline.ts';
import { revisionTree } from '../workspace/branch-state.ts';
import { baselineFileIds, checkedCapture, commitWindows, ContributionError, fragmentHistory, getCall, hasHeldOperation, ledger, ledgerTransaction,
  markUnknown, matches, mountedRoot, normalizedPaths, prepareWindows, putCall, readLedger, readNativeCheckpoint, snapshotDeltas,
  terminalWindowGroups, unfinished, verifyPreimages, verifyRoot,
  windowsOverlap, writeState,
  type CheckpointWorkspace, type DurableCheckpoint, type LedgerTransaction, type OperationJob, type OperationRecord,
  type OperationResult } from '../workspace/checkpoints.ts';
import { contributionObjects, coversPath, overlayTree, pathKey, portableDelta, proveReplay, relatedPaths, treeHash,
  type Fragment, type ReplayProof, type Tree } from './contribution-replay.ts';
import type { Assignment, Board } from '../planning/model.ts';
import { acquireBranchSlot, acquireOperation, branchWakeVersion, releaseOperation, releaseOperationTransaction } from '../workspace/operation-queue.ts';
import { assertWorkNotCancelled, logicalGroup, requireActiveAttempt, type SharedAssignment } from '../planning/plan.ts';
import type { ContentWriteReservation } from '../storage/content-objects.ts';
import { controlLocation } from '../storage/control-db.ts';
import { assertVersionRefs, readVersionRefs, type VersionRefs } from '../storage/version-refs.ts';
import { acquireVersionPin, releaseVersionPin } from '../storage/version-store.ts';
import { sealedSourceIds } from '../publication/publication-state.ts';
import { requireCheckDefinition, runSubmissionChecks, type CheckRequirement, type SubmissionCheckProof } from './submission-check.ts';
import type { Workspace } from '../workspace/workspace.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';

export { recoverGroup } from '../workspace/checkpoints.ts';
export type { OperationResult } from '../workspace/checkpoints.ts';

export interface ContributionSelection {
  id: string;
  attemptId: string;
  cwd: string;
  checkpointId: string;
  head: string;
  main: string;
  versionRefs: VersionRefs;
  workRev: number;
  runEpoch: number;
  generation: number;
  durableSeq: number;
  draftOrder: string[];
  authors: { attemptId: string; authRev: number; version: number }[];
  selected: Fragment[];
  remaining: Fragment[];
  changes: ReplayProof['changes'];
  proof: ReplayProof;
  requirements: CheckRequirement[];
  check?: SubmissionCheckProof;
  additionalChecks?: SubmissionCheckProof[];
}
export type SelectionBinding = Omit<ContributionSelection, 'cwd' | 'check' | 'additionalChecks'>;

export interface SelectionOptions {
  changeIds?: string[];
  beforeChecks?: (selection: SelectionBinding) => Promise<void>;
  check?: (cwd: string) => void | Promise<void>;
  signal?: AbortSignal;
  retryBudget?: SelectionRetryBudget;
  checkCache?: SelectionCheckCache;
}

export class SelectionCheckCache {
  private readonly entries = new Map<string, SubmissionCheckProof[]>();

  async run(requirements: readonly CheckRequirement[], cwd: string, tree: string, signal?: AbortSignal) {
    const key = JSON.stringify([tree, requirements]);
    const previous = this.entries.get(key);
    if (previous) {
      for (const { name, definitionDigest } of requirements) requireCheckDefinition(name, definitionDigest);
      return previous;
    }
    const checked = await runSubmissionChecks(requirements, cwd, tree, signal);
    this.entries.set(key, checked);
    return checked;
  }
}

export class SelectionRetryBudget {
  #retries = 2;
  #queued = false;
  #previewed = false;

  get canRetry(): boolean { return this.#retries > 0 && !this.#queued; }
  get hasPreview(): boolean { return this.#previewed; }

  markPreview(): void { this.#previewed = true; }

  retry(): boolean {
    if (!this.canRetry) return false;
    this.#retries--;
    return true;
  }

  safePoint(): boolean {
    if (this.#queued) return false;
    this.#queued = true;
    return true;
  }
}

interface SelectionRun {
  pinned?: string[];
  revisions?: Map<string, number>;
  checkedInput?: string;
  checks?: SubmissionCheckProof[];
  finalize?: (wait: boolean) => Promise<ContributionSelection>;
  budget: SelectionRetryBudget;
}

function keys(attempt: Assignment, callId?: string) {
  if (!attempt.group || !attempt.attemptId || (callId !== undefined && !callId.trim())) {
    throw new ContributionError('INVALID_OPERATION', 'A shared workspace attempt and operation key are required.');
  }
  return { groupId: attempt.group, attemptId: attempt.attemptId };
}

function writeClaim(tx: LedgerTransaction, attempt: Assignment) {
  return requireActiveAttempt(tx.board, attempt, attempt.sid ?? '', true);
}

function assertCallOwner(record: OperationRecord, attempt: Assignment) {
  const original = record.attempt;
  if (original.id !== attempt.id || original.attemptId !== attempt.attemptId || original.member !== attempt.member ||
    original.group !== attempt.group || original.authRev !== attempt.authRev || original.runEpoch !== attempt.runEpoch ||
    original.generation !== attempt.generation || original.sid !== attempt.sid || original.parentSid !== attempt.parentSid ||
    original.rootIdentity !== attempt.rootIdentity || original.cwd !== attempt.cwd || original.version !== attempt.version) {
    throw new ContributionError('STALE_WORKSPACE', 'That operation belongs to a different attempt or generation.');
  }
}

/** Nested native execution shares the outer writer's proof, never a second author or write window. */
export function assertDelegatedOperation(store: WorkspaceStore, attempt: Assignment, callId: string, writing = false): void {
  const { groupId, attemptId } = keys(attempt, callId);
  store.read((board, db) => {
    const tx = readLedger(board, db, groupId);
    const call = tx && getCall(tx, attemptId, callId);
    if (!tx || !call || call.paths !== null || (call.phase !== 'running' && call.phase !== 'held')) {
      throw new ContributionError('STALE_WORKSPACE', 'The enclosing native operation no longer owns the mounted view.');
    }
    const claim = requireActiveAttempt(board, attempt, attempt.sid ?? '', writing);
    if (writing) assertWorkNotCancelled(board, claim);
    assertCallOwner(call, claim);
    mountedRoot(tx, claim);
  });
}

function busy(tx: LedgerTransaction) {
  if (tx.state.fence) throw new ContributionError('WORKSPACE_BUSY', 'The group is reaching a durable checkpoint or restoring a view.');
  if (tx.state.issue) throw new ContributionError('AUDIT_UNKNOWN', 'The group contains an unattributed change before operation admission.', tx.state.issue);
}

function requireSettled(calls: OperationRecord[]) {
  if (calls.length) throw new ContributionError('WRITERS_PENDING', 'Operations are not yet terminal and durably attributed.',
    calls.map(call => ({ callId: call.callId, attemptId: call.attempt.attemptId, phase: call.phase, paths: call.paths })));
}

export function assertAttemptDrainedTransaction(board: Board, db: Database, attempt: Assignment): void {
  const { groupId, attemptId } = keys(attempt);
  const tx = ledgerTransaction(board, db, groupId);
  mountedRoot(tx, attempt);
  requireSettled(unfinished(tx, attemptId));
}

export function assertAttemptDrained(store: WorkspaceStore, attempt: Assignment) {
  store.mutate((board, db) => assertAttemptDrainedTransaction(board, db, attempt));
}

function parentReservation(baseline: Baseline, groupId: string, paths: readonly string[]) {
  const parents = new Set<string>();
  for (const raw of paths) {
    const path = pathKey(raw);
    for (let end = path.indexOf('/'); end >= 0; end = path.indexOf('/', end + 1)) parents.add(path.slice(0, end));
  }
  if (!parents.size) return;
  const baselineDirs = new Set<string>();
  for (const entry of baseline.entries) if (entry.mode === directoryMode) {
    const path = pathKey(entry.path);
    if (parents.has(path)) baselineDirs.add(path);
  }
  let previousId: string | undefined;
  let previous: string[] | undefined;
  return (board: Board, db: Database) => {
    const id = logicalGroup(board, groupId).checkpointId;
    if (previous && id === previousId) return previous;
    const changed = new Map<string, number>();
    if (id) for (const entry of readLedger(board, db, groupId)!.state.checkpoint!.changes) {
      const path = pathKey(entry.path);
      // A case-only rename can have both a tombstone and a live name.
      if (parents.has(path) && (entry.mode || !changed.has(path))) changed.set(path, entry.mode);
    }
    const roots: string[] = [];
    for (const path of parents) {
      const mode = changed.get(path);
      if ((mode === undefined ? !baselineDirs.has(path) : mode !== directoryMode) &&
          !roots.some(root => coversPath(root, path))) roots.push(path);
    }
    previousId = id;
    return previous = roots;
  };
}

export async function beginOperation(store: WorkspaceStore, workspace: Workspace, attempt: Assignment, callId: string,
  paths: string[] | null, signal?: AbortSignal): Promise<void> {
  const { groupId, attemptId } = keys(attempt, callId);
  const scope = paths === null ? null : normalizedPaths(paths);
  const baseline = store.baseline();
  // Only queue ownership expands: newly created ancestors can bind both files
  // into one fragment, while their existence must be proven by a checkpoint.
  const reserveParents = scope ? parentReservation(baseline, groupId, scope) : undefined;
  await acquireOperation(store, attempt, callId, scope, signal, () => settleWindows(store, workspace, groupId), reserveParents);
  try {
    for (let i = 0; i < 3; i++) {
      signal?.throwIfAborted();
      const before = ledger(store, groupId, tx => {
        const claim = writeClaim(tx, attempt);
        assertWorkNotCancelled(tx.board, claim);
        busy(tx);
        const prior = getCall(tx, attemptId, callId);
        if (prior) {
          assertCallOwner(prior, claim);
          if (!isDeepStrictEqual(prior.paths, scope)) throw new ContributionError('OPERATION_KEY_REUSED', 'The same operation cannot change its write scope.');
          throw new ContributionError('OPERATION_REPLAY', 'This operation key already has a ledger entry; do not run it again.', prior.result);
        }
        const calls = unfinished(tx);
        if (calls.some(call => windowsOverlap(call.paths, scope))) {
          throw new ContributionError('WORKSPACE_BUSY', 'A window with overlapping write scope remains unresolved.');
        }
        return { epoch: tx.epoch, root: mountedRoot(tx, claim), checkpoint: tx.state.checkpoint, calls };
      });
      const capture = await checkedCapture(workspace, groupId, before.epoch, before.root, false);
      signal?.throwIfAborted();
      const unowned = snapshotDeltas(baseline, before.checkpoint, capture).filter(file => !before.calls.some(call => matches(call, file)));
      if (!scope && !unowned.length) verifyPreimages(baseline, capture);
      signal?.throwIfAborted();
      const recorded = ledger(store, groupId, tx => {
        const claim = writeClaim(tx, attempt);
        assertWorkNotCancelled(tx.board, claim);
        mountedRoot(tx, claim);
        if (tx.state.fence || tx.state.checkpoint?.id !== before.checkpoint?.id ||
          !isDeepStrictEqual(unfinished(tx), before.calls)) return { retry: true } as const;
        busy(tx);
        if (unowned.length) return { issue: markUnknown(tx, capture, unowned) } as const;
        putCall(tx, { callId, attempt: claim, paths: scope,
          start: { id: capture.id, seq: capture.seq }, phase: 'running' });
        return { begun: true } as const;
      });
      if ('issue' in recorded) throw new ContributionError('AUDIT_UNKNOWN', 'Unowned changes already exist before this operation.', recorded.issue);
      if ('begun' in recorded) return;
    }
    throw new ContributionError('WORKSPACE_BUSY', 'The workspace changed repeatedly during operation admission.');
  } catch (error) {
    releaseOperation(store, attempt, callId);
    throw error;
  }
}

function isWritersPending(error: unknown) {
  return error instanceof Error && ('code' in error ? error.code === 'WRITERS_PENDING' : /^WRITERS_PENDING\b/.test(error.message));
}

async function settleWindows(store: WorkspaceStore, workspace: CheckpointWorkspace, groupId: string, lease?: WorkspaceLease,
  onWritersPending?: (groupId: string) => void): Promise<void> {
  const window = ledger(store, groupId, tx => {
    const calls = unfinished(tx);
    if (!calls.length || calls.some(call => call.phase !== 'terminal') || tx.state.fence) return;
    const token = crypto.randomUUID();
    const root = mountedRoot(tx);
    tx.state.fence = { token, epoch: tx.epoch, kind: 'checkpoint' };
    writeState(tx);
    return { calls, token, root, epoch: tx.epoch, key: tx.key, previous: tx.state.checkpoint, history: fragmentHistory(tx) };
  }, lease);
  if (!window) return;
  try {
    const baseline = store.baseline();
    const capture = await checkedCapture(workspace, groupId, window.epoch, window.root, true);
    const finished = prepareWindows(window.key, baseline, window.previous, window.history, capture, window.calls);
    ledger(store, groupId, tx => {
      mountedRoot(tx);
      if (tx.state.fence?.token !== window.token) throw new ContributionError('STALE_WORKSPACE', 'Operation checkpoint was superseded.');
      if (window.calls.some(call => capture.seq < call.start.seq)) {
        throw new ContributionError('AUDIT_UNKNOWN', 'Checkpoint sequence precedes a recorded operation preimage.');
      }
      commitWindows(tx, capture, finished);
      for (const call of window.calls) releaseOperationTransaction(tx.board, tx.db, call.attempt, call.callId);
    }, lease);
  } catch (error) {
    if (!isWritersPending(error)) throw error;
    ledger(store, groupId, tx => {
      if (tx.state.fence?.token === window.token) { delete tx.state.fence; writeState(tx); }
    }, lease);
    onWritersPending?.(groupId);
  }
}

export async function reconcileTerminalOperations(store: WorkspaceStore, workspace: Workspace, lease: WorkspaceLease,
  groups?: ReadonlySet<string>, onWritersPending?: (groupId: string) => void): Promise<void> {
  for (const groupId of terminalWindowGroups(store, lease, groups)) {
    try {
      await settleWindows(store, workspace, groupId, lease, onWritersPending);
    } catch (error) {
      // Unverified groups retain their holds without stopping the coordinator from draining others.
      if (!(error instanceof Error && 'code' in error && (error.code === 'WORKSPACE_IO_FAULT' ||
        error.code === 'AUDIT_UNKNOWN' || error.code === 'STALE_WORKSPACE' || error.code === 'WRITERS_PENDING' ||
        error.code === 'WORKSPACE_BUSY'))) throw error;
    }
  }
}

export async function flushOperations(store: WorkspaceStore, workspace: Workspace, attempt: Assignment) {
  const { groupId } = keys(attempt);
  ledger(store, groupId, tx => { mountedRoot(tx, attempt); });
  await settleWindows(store, workspace, groupId);
  assertAttemptDrained(store, attempt);
}

export function branchBusy(store: WorkspaceStore, groupId: string, lease?: WorkspaceLease, releasedSlot = false): ContributionError {
  return ledger(store, groupId, tx => {
    const version = branchWakeVersion(tx.board, tx.db, groupId);
    return new ContributionError('BUSY', `Group ${groupId} could not reach a stable safe point.`, {
      groupId, mainRev: tx.board.workspace!.head, head: tx.group.head, workRev: tx.group.workRev,
      blockers: unfinished(tx).map(call => ({ callId: call.callId, attemptId: call.attempt.attemptId, paths: call.paths })),
      fence: tx.state.fence?.kind,
      ...(releasedSlot && { releasedSlot }),
      wakeOn: { type: 'branch-available', goalId: tx.key.goalId, groupId, after: version },
    });
  }, lease);
}

const nonTeamViewCall = 'verified-nonteam-view';

export function isNonTeamViewFragment(fragment: Fragment): boolean {
  return fragment.attemptId === null && fragment.status === 'eligible' && fragment.callId === nonTeamViewCall;
}

export interface BranchFence {
  token: string;
  head: string;
  workRev: number;
  checkpoint?: DurableCheckpoint;
  release(keepFence?: boolean): void;
}

export async function acquireBranchFence(store: WorkspaceStore, workspace: CheckpointWorkspace, groupId: string,
  options: { wait?: boolean; signal?: AbortSignal; lease?: WorkspaceLease } = {}): Promise<BranchFence> {
  const { lease, signal } = options;
  const releaseQueue = await acquireBranchSlot(store, groupId, { ...options, onWait: () => settleWindows(store, workspace, groupId, lease) });
  if (!releaseQueue) throw branchBusy(store, groupId, lease);
  const token = crypto.randomUUID();
  const release = (keepFence = false) => {
    try {
      if (!keepFence) ledger(store, groupId, tx => {
        if (tx.state.fence?.token === token) {
          delete tx.state.fence;
          writeState(tx);
        }
      }, lease);
    } finally { releaseQueue(!keepFence); }
  };
  try {
    signal?.throwIfAborted();
    const pinned = ledger(store, groupId, tx => {
      if (tx.state.issue) throw new ContributionError('AUDIT_UNKNOWN', 'The branch contains an unattributed change.', tx.state.issue);
      if (tx.state.fence || unfinished(tx).length) return;
      const root = tx.group.view?.epoch === tx.epoch ?
        { ...mountedRoot(tx), instance: tx.board.workspace!.provider?.instance } : undefined;
      const { head, workRev } = tx.group;
      const checkpoint = tx.state.checkpoint;
      if (root && !checkpoint) throw new ContributionError('AUDIT_UNKNOWN', 'The mounted branch has no confirmed checkpoint.');
      tx.state.fence = { token, epoch: tx.epoch, kind: 'advance', generation: root?.generation };
      writeState(tx);
      return { head, workRev, epoch: tx.epoch, checkpoint, root };
    }, lease);
    if (!pinned) throw branchBusy(store, groupId, lease);
    if (pinned.root) {
      const capture = await checkedCapture(workspace, groupId, pinned.epoch, pinned.root, false);
      if (capture.seq !== pinned.checkpoint!.seq) {
        const baseline = store.baseline();
        const files = snapshotDeltas(baseline, pinned.checkpoint, capture);
        const issue = ledger(store, groupId, tx => {
          if (tx.state.fence?.token !== token) throw new ContributionError('STALE_SELECTION', 'The safe point was superseded.');
          return markUnknown(tx, capture, files);
        }, lease);
        throw new ContributionError('AUDIT_UNKNOWN', 'The mounted view contains an unconfirmed change sequence.', issue);
      }
      if (capture.id !== pinned.checkpoint!.id) {
        throw new ContributionError('AUDIT_UNKNOWN', 'The mounted view differs from its confirmed checkpoint.');
      }
    }
    signal?.throwIfAborted();
    const { head, workRev, checkpoint } = pinned;
    return { token, head, workRev, checkpoint, release };
  } catch (error) {
    release();
    throw isWritersPending(error) || (error instanceof ContributionError && error.code === 'BUSY') ?
      branchBusy(store, groupId, lease, true) : error;
  }
}

function mergeJob(previous: OperationJob | undefined, next: OperationJob, fallbackOwner?: string): OperationJob {
  const generations = new Map(Object.entries(previous?.generations ?? {}));
  for (const [id, generation] of Object.entries(next.generations ?? {})) {
    const existing = generations.get(id);
    if (existing !== undefined && existing !== generation) {
      throw new ContributionError('OPERATION_KEY_REUSED', `The generation for job ${id} cannot be replaced.`);
    }
    generations.set(id, generation);
  }
  const terminal = new Map(previous?.terminal?.map(fact => [fact.id, fact]));
  for (const fact of next.terminal ?? []) {
    const existing = terminal.get(fact.id);
    if (existing && !isDeepStrictEqual(existing, fact)) {
      throw new ContributionError('OPERATION_KEY_REUSED', `The terminal result for job ${fact.id} cannot be replaced.`);
    }
    terminal.set(fact.id, fact);
  }
  if (previous?.foregroundSuccess !== undefined && next.foregroundSuccess !== undefined &&
    previous.foregroundSuccess !== next.foregroundSuccess) {
    throw new ContributionError('OPERATION_KEY_REUSED', 'The foreground job result cannot be replaced.');
  }
  return { ids: [...new Set([...(previous?.ids ?? []), ...next.ids])],
    owner: next.owner ?? previous?.owner ?? fallbackOwner,
    foregroundSuccess: previous?.foregroundSuccess ?? next.foregroundSuccess,
    generations: generations.size ? Object.fromEntries(generations) : undefined,
    terminal: terminal.size ? [...terminal.values()] : undefined };
}

export async function endOperation(store: WorkspaceStore, workspace: Workspace, attempt: Assignment, callId: string,
  success: boolean, held = false, job?: OperationJob): Promise<OperationResult> {
  const { groupId, attemptId } = keys(attempt, callId);
  let terminalSeq: number | undefined;
  if (!held) {
    const boundary = ledger(store, groupId, tx => {
      const call = getCall(tx, attemptId, callId);
      if (!call) throw new ContributionError('UNKNOWN_OPERATION', 'No admitted operation has this key.');
      assertCallOwner(call, attempt);
      const root = mountedRoot(tx, attempt);
      return call.phase === 'running' || call.phase === 'held' ? { epoch: tx.epoch, root } : undefined;
    });
    if (boundary) {
      const { live } = await verifyRoot(workspace, groupId, boundary.epoch, boundary.root);
      // An open writer delays settlement; it does not extend the tool's attribution window.
      terminalSeq = live.seq;
    }
  }
  const previous = ledger(store, groupId, tx => {
    const call = getCall(tx, attemptId, callId);
    if (!call) throw new ContributionError('UNKNOWN_OPERATION', 'No admitted operation has this key.');
    assertCallOwner(call, attempt);
    mountedRoot(tx, attempt);
    if (call.phase === 'abandoned') throw new ContributionError('STALE_WORKSPACE', 'This operation was abandoned during recovery.');
    if ((call.phase === 'terminal' || call.phase === 'settled') && !held && success !== call.success) {
      throw new ContributionError('OPERATION_KEY_REUSED', 'A terminal result cannot be replaced.');
    }
    if (call.phase === 'settled') return call.result!;
    if (call.phase !== 'terminal') putCall(tx, {
      ...call, phase: held ? 'held' : 'terminal', success: held ? undefined : success, terminalSeq,
      job: job ? mergeJob(call.job, job, attempt.sid) : call.job,
    });
  });
  if (previous) return previous;
  if (!held) await settleWindows(store, workspace, groupId);
  return ledger(store, groupId, tx => getCall(tx, attemptId, callId)?.result ?? { status: 'pending', changes: [], anomalies: [] });
}

const foregroundAttributionMs = 1_500;

/** Await attribution of this already-terminal foreground call; never re-enter its native tool. */
export async function awaitOperationAttribution(store: WorkspaceStore, attempt: Assignment, callId: string,
  signal?: AbortSignal): Promise<OperationResult> {
  const { groupId, attemptId } = keys(attempt, callId);
  const read = (stop: boolean) => store.read((board, db) => {
    const tx = readLedger(board, db, groupId);
    const call = tx && getCall(tx, attemptId, callId);
    if (!tx || !call) throw new ContributionError('UNKNOWN_OPERATION', 'No admitted operation has this key.');
    assertCallOwner(call, attempt);
    mountedRoot(tx, attempt);
    if (call.phase === 'abandoned') throw new ContributionError('STALE_WORKSPACE', 'This operation was abandoned during recovery.');
    if (call.phase === 'settled') return call.result!;
    if (stop || call.phase !== 'terminal' || hasHeldOperation(tx)) {
      return { status: 'pending', changes: [], anomalies: [] } satisfies OperationResult;
    }
  });
  const initial = read(signal?.aborted === true);
  if (initial) return initial;

  const { file, directory } = controlLocation(store.view().workspace!.root);
  const dbName = basename(file);
  const walName = `${dbName}-wal`;
  // SQLite connections in other experts commit to the same WAL. Notifications are hints;
  // only the settled row establishes that this call's attribution and events committed.
  let wake = Promise.withResolvers<void>();
  let watchError: Error | undefined;
  const watcher = watch(directory, (_type, filename) => {
    if (filename === dbName || filename === walName || filename === null) wake.resolve();
  });
  watcher.on('error', error => { watchError = error; wake.resolve(); });
  const deadline = AbortSignal.timeout(foregroundAttributionMs);
  const stop = signal ? AbortSignal.any([deadline, signal]) : deadline;
  using cancellation = addAbortListener(stop, () => wake.resolve());
  try {
    for (;;) {
      // Recheck after registering the watcher and once on timeout to cover coalesced notifications.
      const result = read(stop.aborted);
      if (result) return result;
      if (watchError) throw watchError;
      await wake.promise;
      wake = Promise.withResolvers<void>();
    }
  } finally { watcher.close(); }
}

function selectionAuthors(claim: SharedAssignment, selected: readonly Fragment[]): ContributionSelection['authors'] {
  for (const change of selected) {
    if (change.attemptId !== claim.attemptId || change.ticketId !== claim.id ||
        change.specRev !== claim.version || change.member !== claim.member) {
      throw new ContributionError('INVALID_SELECTION', `Fragment ${change.id} does not belong to this execution attempt.`);
    }
  }
  return selected.length ? [{ attemptId: claim.attemptId, authRev: claim.authRev, version: claim.version }] : [];
}

export function selectionRequirements(board: Board, claim: Assignment) {
  return (board.requiredChecks ?? []).filter(check => (!check.ticketId || check.ticketId === claim.id) &&
    (check.ticketVersion === undefined || check.ticketVersion === claim.version));
}

function assertSelectionBinding(board: Board, attempt: Assignment, selection: SelectionBinding, verifyOnly: boolean) {
  // Live confirmation still requires the exact issuing identity even if
  // writes are paused. Retired issuers are verified by the journal recovery path.
  const claim = requireActiveAttempt(board, attempt, attempt.sid ?? '', !verifyOnly);
  const group = logicalGroup(board, claim.group);
  if (claim.attemptId !== selection.attemptId || group.checkpointId !== selection.checkpointId || group.workRev !== selection.workRev ||
    group.head !== selection.head || board.workspace!.head !== selection.main ||
    board.workspace!.runEpoch !== selection.runEpoch || group.mountGeneration !== selection.generation ||
    !isDeepStrictEqual(selection.authors, selectionAuthors(claim, selection.selected)) ||
    (!verifyOnly && !isDeepStrictEqual(selection.requirements, selectionRequirements(board, claim)))) {
    throw new ContributionError('STALE_SELECTION', 'The checkpoint, mainline, group head or view generation changed; select again.');
  }
}

export function assertSelectionBoard(board: Board, attempt: Assignment, selection: ContributionSelection) {
  assertSelectionBinding(board, attempt, selection, false);
}

/** Verify-only settlement is for an already applied, protected write, not authorization to enter production. */
export function assertSelectionTransaction(board: Board, db: Database, attempt: Assignment, selection: SelectionBinding,
  fenceToken?: string, verifyOnly = false) {
  assertSelectionLedger(ledgerTransaction(board, db, attempt.group!), attempt, selection, fenceToken, verifyOnly);
}

function assertSelectionLedger(tx: LedgerTransaction, attempt: Assignment, selection: SelectionBinding,
  fenceToken?: string, verifyOnly = false) {
  assertSelectionBinding(tx.board, attempt, selection, verifyOnly);
  assertVersionRefs(tx.db, tx.board, selection.versionRefs, 'STALE_SELECTION');
  mountedRoot(tx, attempt);
  const { checkpoint, fence } = tx.state;
  if (checkpoint?.seq !== selection.durableSeq || fence?.token !== fenceToken ||
    (fenceToken && (fence?.kind !== 'advance' || fence.epoch !== tx.epoch || fence.generation !== tx.group.mountGeneration)) ||
    (verifyOnly && !fenceToken) || tx.state.issue || unfinished(tx).length) {
    throw new ContributionError('STALE_SELECTION', 'New operations or an audit issue appeared before receipt publication.');
  }
}

export function assertSelectionCurrent(store: WorkspaceStore, attempt: Assignment, selection: ContributionSelection) {
  const { groupId } = keys(attempt);
  ledger(store, groupId, tx => {
    assertSelectionBoard(tx.board, attempt, selection);
    assertVersionRefs(tx.db, tx.board, selection.versionRefs, 'STALE_SELECTION');
    busy(tx);
    requireSettled(unfinished(tx));
  });
}

export async function selectContribution(store: WorkspaceStore, workspace: Workspace, attempt: Assignment,
  paths?: string[], options: SelectionOptions = {}): Promise<ContributionSelection> {
  if (paths && options.changeIds) throw new ContributionError('INVALID_SELECTION', guidance.chooseSelection);
  const scope = paths?.length ? normalizedPaths(paths) : paths;
  const run: SelectionRun = { pinned: options.changeIds?.slice(), budget: options.retryBudget ?? new SelectionRetryBudget() };
  for (;;) {
    try {
      return await selectAtCheckpoint(store, workspace, attempt, scope, options, run);
    } catch (error) {
      // No preview exists until the initial writers have drained; do not spend the contention budget on admission.
      if (!selectionContention(error) || !run.revisions) throw error;
      if (run.budget.retry()) continue;
      if (run.finalize && run.budget.safePoint()) {
        try {
          return await run.finalize(true);
        } catch (finalError) {
          if (!selectionContention(finalError)) throw finalError;
        }
      }
      throw branchBusy(store, keys(attempt).groupId);
    }
  }
}

function selectionContention(error: unknown): boolean {
  return error instanceof ContributionError && ['STALE_SELECTION', 'BUSY', 'WORKSPACE_BUSY', 'WRITERS_PENDING'].includes(error.code);
}

type SnapshotBinding = Pick<SelectionBinding, 'attemptId' | 'runEpoch' | 'generation' | 'changes'>;

export function assertSelectionSnapshot(store: WorkspaceStore, groupId: string, attemptId: string, id: string, changes: readonly BaseEntry[]): void {
  ledger(store, groupId, tx => {
    const row = tx.db.query<{ payload: string }, [string, string, string]>(`SELECT payload FROM workspace_proof_selections
      WHERE goal_id=? AND group_id=? AND selection_id=?`).get(tx.key.goalId, groupId, id);
    const proof: SnapshotBinding | undefined = row ? JSON.parse(row.payload) : undefined;
    if (!proof || proof.attemptId !== attemptId || proof.runEpoch !== tx.epoch || proof.generation !== tx.group.mountGeneration ||
      !isDeepStrictEqual(proof.changes, JSON.parse(JSON.stringify(changes)))) {
      throw new ContributionError('INVALID_SELECTION', 'That immutable snapshot is not an authorized candidate for this attempt.');
    }
  });
}

function saveSnapshot(tx: LedgerTransaction, binding: SelectionBinding) {
  const { attemptId, runEpoch, generation, changes } = binding;
  const proof: SnapshotBinding = { attemptId, runEpoch, generation, changes };
  tx.db.run(`INSERT INTO workspace_proof_selections VALUES (?,?,?,?) ON CONFLICT(goal_id,group_id,selection_id)
    DO NOTHING`, [tx.key.goalId, tx.key.groupId, binding.id, JSON.stringify(proof)]);
}

function bindSelection(groupId: string, checkpoint: DurableCheckpoint, versionRefs: VersionRefs, attemptId: string, authors: ContributionSelection['authors'],
  selected: Fragment[], remaining: Fragment[], changes: ReplayProof['changes'], proof: ReplayProof, draftOrder: string[],
  requirements: CheckRequirement[]): SelectionBinding {
  const { epoch: runEpoch, head, generation, workRev, seq: durableSeq, id: checkpointId } = checkpoint;
  const main = versionRefs.shared.revision;
  const id = digest(JSON.stringify([groupId, attemptId, runEpoch, generation, versionRefs, head, checkpointId, workRev,
    selected.map(change => [change.id, change.revision]), authors, proof.candidateTree, requirements]));
  return { id, attemptId, checkpointId, head, main, versionRefs, workRev, runEpoch, generation, durableSeq, draftOrder,
    authors, selected, remaining, changes, proof, requirements };
}

function resultWithChecks(binding: SelectionBinding, cwd: string, checks: SubmissionCheckProof[] | undefined): ContributionSelection {
  const result: ContributionSelection = { ...binding, cwd };
  if (checks?.[0]) {
    result.check = checks[0];
    if (checks.length > 1) result.additionalChecks = checks.slice(1);
  }
  return result;
}

function extendSelection(tx: LedgerTransaction, binding: SelectionBinding, baseline: Baseline,
  protection: ContentWriteReservation['protection'], previousWork?: Tree) {
  const checkpoint = tx.state.checkpoint!;
  if (checkpoint.id === binding.checkpointId && checkpoint.workRev === binding.workRev) return binding;
  const selected = new Map(binding.selected.map(fragment => [fragment.id, fragment]));
  const prior = new Map([...binding.selected, ...binding.remaining].map(fragment => [fragment.id, fragment]));
  const pending = fragmentHistory(tx);
  const suffix = pending.slice(prior.size);
  if (pending.length < prior.size || binding.draftOrder.some((id, i) => pending[i]?.id !== id ||
    !isDeepStrictEqual(pending[i], prior.get(id)))) {
    if (pending.filter(fragment => selected.has(fragment.id)).length !== selected.size ||
      pending.some(fragment => selected.has(fragment.id) && !isDeepStrictEqual(fragment, selected.get(fragment.id)))) {
      throw new ContributionError('STALE_FRAGMENT', 'A selected fragment changed; review the latest fragment before submitting again.');
    }
    throw new ContributionError('STALE_SELECTION', 'Existing drafts changed while preparing the candidate.');
  }
  const paths = binding.selected.flatMap(fragment => fragment.files.map(file => file.path));
  if (suffix.some(fragment => fragment.status === 'unknown' ||
    fragment.files.some(file => paths.some(path => relatedPaths(path, file.path))))) {
    throw new ContributionError('STALE_SELECTION', 'The changed paths overlap the selected input or have no verified author.');
  }
  const entries = selectionEntries(tx, baseline, binding.selected, checkpoint);
  const previous = previousWork ? undefined : readNativeCheckpoint(tx.db, tx.key, binding.checkpointId);
  if (!previousWork && !previous) throw new ContributionError('AUDIT_UNKNOWN', 'The selection preimage is missing.');
  const work = previousWork ?? overlayTree(entries, previous!.changes);
  const latest = overlayTree(entries, checkpoint.changes);
  const extra = proveReplay(work, latest, suffix, new Set(), contributionObjects(baseline.root), {
    reservation: { db: tx.db, goalId: tx.key.goalId, runEpoch: tx.epoch, coordinator: tx.board.workspace!.coordinator!.session, protection },
  });
  const proof = { ...binding.proof, workTree: extra.workTree, remainder: [...binding.proof.remainder, ...extra.remainder] };
  return bindSelection(tx.key.groupId, checkpoint, binding.versionRefs, binding.attemptId, binding.authors, binding.selected,
    [...binding.remaining, ...suffix], binding.changes, proof, pending.map(fragment => fragment.id), binding.requirements);
}

function assertSelectionInput(tx: LedgerTransaction, attempt: Assignment, binding: SelectionBinding) {
  const claim = writeClaim(tx, attempt);
  mountedRoot(tx, claim);
  assertVersionRefs(tx.db, tx.board, binding.versionRefs, 'STALE_SELECTION');
  if (claim.attemptId !== binding.attemptId || tx.epoch !== binding.runEpoch || tx.group.mountGeneration !== binding.generation ||
    tx.group.head !== binding.head || tx.board.workspace!.head !== binding.main ||
    !isDeepStrictEqual(binding.authors, selectionAuthors(claim, binding.selected)) ||
    !isDeepStrictEqual(binding.requirements, selectionRequirements(tx.board, claim))) {
    throw new ContributionError('STALE_SELECTION', 'The selection input or authorization changed before the safe point.');
  }
}

export function refreshSelection(store: WorkspaceStore, attempt: Assignment, selection: ContributionSelection,
  fence: BranchFence): ContributionSelection {
  const baseline = store.baseline();
  return ledger(store, keys(attempt).groupId, tx => {
    if (tx.state.fence?.token !== fence.token) throw new ContributionError('STALE_SELECTION', 'The branch safe point was released.');
    assertSelectionInput(tx, attempt, selection);
    const updated = extendSelection(tx, selection, baseline, { groupId: tx.key.groupId, fence: fence.token });
    if (updated !== selection) saveSnapshot(tx, updated);
    const result = updated === selection ? selection : { ...selection, ...updated };
    assertSelectionTransaction(tx.board, tx.db, attempt, result, fence.token);
    return result;
  });
}

function selectionEntries(tx: LedgerTransaction, baseline: Baseline, selected: readonly Fragment[], checkpoint: DurableCheckpoint) {
  const rebuilt = new Set<string>();
  for (const piece of selected) for (const { path, after } of piece.files) {
    if (after?.mode === directoryMode && after.baseFileId && after.fileId !== after.baseFileId) rebuilt.add(`${path}/`);
  }
  if (!rebuilt.size) return baseline.entries;
  const paths = new Set<string>();
  for (const entry of baseline.entries) for (const prefix of rebuilt) if (entry.path.startsWith(prefix)) {
    paths.add(entry.path);
    break;
  }
  const ids = baselineFileIds(tx, checkpoint, paths);
  return baseline.entries.map(entry => {
    const fileId = ids.get(entry.path);
    return fileId ? { ...entry, fileId } : entry;
  });
}

async function selectAtCheckpoint(store: WorkspaceStore, workspace: Workspace, attempt: Assignment,
  scope: string[] | undefined, { beforeChecks, check, checkCache, signal }: SelectionOptions, run: SelectionRun): Promise<ContributionSelection> {
  signal?.throwIfAborted();
  const { groupId, attemptId } = keys(attempt);
  await settleWindows(store, workspace, groupId);
  const baseline = store.baseline();
  const before = ledger(store, groupId, tx => {
    const claim = writeClaim(tx, attempt);
    busy(tx);
    requireSettled(unfinished(tx));
    const checkpoint = tx.state.checkpoint;
    if (!checkpoint || checkpoint.head !== tx.group.head) {
      throw new ContributionError('STALE_WORKSPACE', 'No verified checkpoint against the group input is available.');
    }
    const versionRefs = readVersionRefs(tx.db, tx.board);
    mountedRoot(tx, claim);
    const all = fragmentHistory(tx);
    const sealed = sealedSourceIds(tx.board, groupId);
    const available = all.filter(change => change.attemptId === attemptId && !sealed.has(change.id));
    const known = new Set(run.pinned);
    const pieces = run.pinned ? available.filter(change => known.has(change.id)) : available.filter(change =>
      !scope || change.files.some(file => scope.some(path => coversPath(path, file.path))));
    if (run.pinned && (known.size !== run.pinned.length || pieces.length !== known.size)) {
      throw new ContributionError(run.revisions ? 'STALE_FRAGMENT' : 'INVALID_SELECTION', 'Expected unique, unsealed pending fragment IDs from this attempt.');
    }
    const rejected = pieces.find(change => change.status !== 'eligible');
    if (rejected) throw new ContributionError('UNSELECTABLE_CHANGE', `Fragment ${rejected.id} is not eligible (${rejected.status}).`, {
      changeId: rejected.id, revision: rejected.revision, status: rejected.status,
      paths: rejected.files.map(file => file.path),
    });
    const ids = new Set(pieces.map(change => change.id));
    for (const change of pieces) for (const dependency of change.prerequisites) if (!ids.has(dependency)) {
      const required = all.find(piece => piece.id === dependency);
      throw new ContributionError('NEEDS_INPUT', `Fragment ${change.id} requires ${dependency} from ${required?.member ?? 'an unknown author'}.`, {
        paths: change.files.map(file => file.path), changeId: change.id, revision: change.revision,
        ranges: change.files.map(file => ({ path: file.path, spans: file.spans })),
        ...(required && { required: { changeId: required.id, revision: required.revision,
          ticketId: required.ticketId, attemptId: required.attemptId, member: required.member } }),
      });
    }
    if (run.revisions && pieces.some(piece => run.revisions!.get(piece.id) !== piece.revision)) {
      throw new ContributionError('STALE_FRAGMENT', 'A selected fragment changed; review the latest fragment before submitting again.');
    }
    const authors = selectionAuthors(claim, pieces);
    return { checkpoint, versionRefs, all, pieces, ids, authors, requirements: selectionRequirements(tx.board, claim),
      base: revisionTree(tx.db, baseline, checkpoint.head, tx.key.goalId), entries: selectionEntries(tx, baseline, pieces, checkpoint),
      pin: acquireVersionPin(tx.db, baseline, tx.key.goalId, checkpoint.head, { purpose: 'selection' }) };
  });
  using protection = { [Symbol.dispose]: () => releaseVersionPin(baseline.root, before.pin) };
  const objects = contributionObjects(baseline.root);
  const { entries } = before;
  if (entries !== baseline.entries) for (const [i, entry] of entries.entries()) {
    if (before.base.get(entry.path) === baseline.entries[i]) before.base.set(entry.path, entry);
  }
  run.budget.markPreview();
  const work = overlayTree(entries, before.checkpoint.changes);
  const base = before.base;
  const proof = proveReplay(base, work, before.all, before.ids, objects, { retainSelected: true });
  const selected = before.pieces, remaining = before.all.filter(change => !before.ids.has(change.id));
  run.pinned ??= selected.map(change => change.id);
  run.revisions ??= new Map(selected.map(change => [change.id, change.revision]));
  const changes = before.checkpoint.head === baseline.tree ? proof.changes :
    portableDelta(overlayTree(entries, []), overlayTree([...base.values()], proof.changes, base));
  // Checks and publication reopen this exact V0-relative view, including corrections that omit a restored V0 entry.
  proof.candidateTree = treeHash(overlayTree(baseline.entries, changes));
  const preview = bindSelection(groupId, before.checkpoint, before.versionRefs, attemptId, before.authors, selected, remaining, changes, proof,
    before.all.map(fragment => fragment.id), before.requirements);
  const binding = ledger(store, groupId, tx => {
    assertSelectionInput(tx, attempt, preview);
    busy(tx);
    requireSettled(unfinished(tx));
    const current = extendSelection(tx, preview, baseline, { revision: before.checkpoint.head, pin: before.pin }, work);
    saveSnapshot(tx, current);
    return current;
  });
  const { id, requirements } = binding;
  if (beforeChecks) await beforeChecks(binding);
  const cwd = await workspace.snapshot(id, binding.changes);
  const checkedInput = JSON.stringify([proof.candidateTree, requirements]);
  if ((check || requirements.length) && run.checkedInput !== checkedInput) {
    ledger(store, groupId, tx => {
      assertSelectionInput(tx, attempt, binding);
      if (tx.group.workRev !== binding.workRev) {
        const current = new Map(fragmentHistory(tx).map(fragment => [fragment.id, fragment]));
        if (binding.selected.some(fragment => !isDeepStrictEqual(fragment, current.get(fragment.id)))) {
          throw new ContributionError('STALE_FRAGMENT', 'The selected fragments changed before the candidate check.');
        }
      }
    });
    run.checks = requirements.length ? await (checkCache ? checkCache.run(requirements, cwd, proof.candidateTree, signal) :
      runSubmissionChecks(requirements, cwd, proof.candidateTree, signal)) : undefined;
    await check?.(cwd);
    // The provider revalidates the frozen view's own fault latch on reacquisition.
    if (await workspace.snapshot(id, binding.changes) !== cwd) {
      throw new ContributionError('STALE_WORKSPACE', 'The verified snapshot root changed during checks.');
    }
    run.checkedInput = checkedInput;
  }
  // Candidate checks always run without a write fence. Only validation and an unrelated suffix proof run under it.
  const checks = run.checks;
  const finalize = run.finalize = async (wait: boolean) => {
    const fence = await acquireBranchFence(store, workspace, groupId, { wait, signal });
    try {
      const latest = ledger(store, groupId, tx => {
        assertSelectionInput(tx, attempt, binding);
        const updated = extendSelection(tx, binding, baseline, { groupId, fence: fence.token }, binding === preview ? work : undefined);
        if (updated !== binding) saveSnapshot(tx, updated);
        assertSelectionLedger(tx, attempt, updated, fence.token);
        return updated;
      });
      return resultWithChecks(latest, cwd, checks);
    } finally { fence.release(); }
  };
  return await finalize(false);
}
