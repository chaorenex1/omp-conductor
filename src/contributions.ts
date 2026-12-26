import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { directoryMode } from './baseline-files.ts';
import { digest } from './baseline-git.ts';
import { baselineFileIds, checkedCapture, commitWindows, ContributionError, fragmentHistory, getCall, ledger, ledgerTransaction, markUnknown, matches,
  mountedRoot, normalizedPaths, prepareWindows, putCall, snapshotDeltas, terminalWindowGroups, unfinished, verifyPreimages, verifyRoot,
  windowsOverlap, writeState,
  type LedgerTransaction, type OperationJob, type OperationRecord, type OperationResult } from './checkpoints.ts';
import { contributionObjects, coversPath, overlayTree, proveReplay, type Fragment, type ReplayProof } from './contribution-replay.ts';
import type { Assignment, Board } from './model.ts';
import { acquireOperation, releaseOperation, releaseOperationTransaction } from './operation-queue.ts';
import { logicalGroup, planTicket, requireActiveAttempt } from './plan.ts';
import { runSubmissionChecks, type SubmissionCheckProof } from './submission-check.ts';
import type { Workspace } from './workspace.ts';
import type { WorkspaceLease, WorkspaceStore } from './workspace-store.ts';

export { recoverGroup } from './checkpoints.ts';
export type { OperationResult } from './checkpoints.ts';

export interface ContributionSelection {
  id: string;
  cwd: string;
  checkpointId: string;
  head: string;
  main: string;
  workRev: number;
  runEpoch: number;
  generation: number;
  durableSeq: number;
  authors: { attemptId: string; authRev: number; version: number }[];
  selected: Fragment[];
  remaining: Fragment[];
  changes: ReplayProof['changes'];
  proof: ReplayProof;
  check?: SubmissionCheckProof;
  additionalChecks?: SubmissionCheckProof[];
}
export interface SelectionOptions { changeIds?: string[]; check?: (cwd: string) => void | Promise<void>; signal?: AbortSignal; }

interface SelectionRun { pinned?: string[]; joint?: boolean; checkedTree?: string; checks?: SubmissionCheckProof[]; }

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

export async function beginOperation(store: WorkspaceStore, workspace: Workspace, attempt: Assignment, callId: string,
  paths: string[] | null, signal?: AbortSignal): Promise<void> {
  const { groupId, attemptId } = keys(attempt, callId);
  const scope = paths === null ? null : normalizedPaths(paths);
  const queueScope = scope?.some(path => /[^\x00-\x7f]/.test(path)) ? null : scope;
  await acquireOperation(store, attempt, callId, queueScope, signal, () => settleWindows(store, workspace, groupId));
  try {
    const baseline = store.baseline();
    for (let i = 0; i < 3; i++) {
      signal?.throwIfAborted();
      const before = ledger(store, groupId, tx => {
        const claim = writeClaim(tx, attempt);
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
        const { resources, generated = [] } = planTicket(tx.board, claim.id);
        if (scope?.some(path => !resources.some(grant => coversPath(grant, path)) && !generated.some(grant => coversPath(grant, path)))) {
          throw new ContributionError('OUTSIDE_RESOURCES', 'The operation declares a path outside its authorized resources.', scope);
        }
        return { epoch: tx.epoch, root: mountedRoot(tx, claim), checkpoint: tx.state.checkpoint, calls, resources, generated };
      });
      const capture = await checkedCapture(workspace, groupId, before.epoch, before.root, false);
      signal?.throwIfAborted();
      const unowned = snapshotDeltas(baseline, before.checkpoint, capture).filter(file => !before.calls.some(call => matches(call, file.path)));
      if (!scope && !unowned.length) verifyPreimages(baseline, capture);
      signal?.throwIfAborted();
      const recorded = ledger(store, groupId, tx => {
        const claim = writeClaim(tx, attempt);
        mountedRoot(tx, claim);
        if (tx.state.fence || tx.state.checkpoint?.id !== before.checkpoint?.id ||
          !isDeepStrictEqual(unfinished(tx), before.calls)) return { retry: true } as const;
        busy(tx);
        if (unowned.length) return { issue: markUnknown(tx, capture, unowned) } as const;
        putCall(tx, { callId, attempt: claim, paths: scope, resources: before.resources, generated: before.generated,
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

async function settleWindows(store: WorkspaceStore, workspace: Workspace, groupId: string, lease?: WorkspaceLease): Promise<void> {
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
    const finished = prepareWindows(window.key, baseline, window.previous, window.history, capture, window.calls, window.root.cwd);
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
    return;
  }
}

export async function reconcileTerminalOperations(store: WorkspaceStore, workspace: Workspace, lease: WorkspaceLease): Promise<void> {
  for (const groupId of terminalWindowGroups(store, lease)) {
    try {
      await settleWindows(store, workspace, groupId, lease);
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

function selectionAuthors(board: Board, selected: readonly Fragment[]): ContributionSelection['authors'] {
  const authors: ContributionSelection['authors'] = [];
  for (const id of new Set(selected.map(change => change.attemptId))) {
    const active = board.tickets.find(ticket => ticket.active?.attemptId === id)?.active;
    if (!active) throw new ContributionError('NEEDS_CONFIRMATION', `Selected author ${id} no longer has the original production attempt.`);
    const claim = requireActiveAttempt(board, active, active.sid ?? '', true);
    authors.push({ attemptId: claim.attemptId, authRev: claim.authRev, version: claim.version });
  }
  return authors;
}

export function assertSelectionBoard(board: Board, attempt: Assignment, selection: ContributionSelection) {
  const claim = requireActiveAttempt(board, attempt, attempt.sid ?? '', true);
  const group = logicalGroup(board, claim.group);
  if (group.checkpointId !== selection.checkpointId || group.workRev !== selection.workRev ||
    group.head !== selection.head || board.workspace!.head !== selection.main ||
    board.workspace!.runEpoch !== selection.runEpoch || group.mountGeneration !== selection.generation ||
    !isDeepStrictEqual(selection.authors, selectionAuthors(board, selection.selected))) {
    throw new ContributionError('STALE_SELECTION', 'The checkpoint, mainline, group head or view generation changed; select again.');
  }
}

export function assertSelectionTransaction(board: Board, db: Database, attempt: Assignment, selection: ContributionSelection) {
  assertSelectionBoard(board, attempt, selection);
  const row = db.query(`SELECT 1 FROM workspace_proof_calls WHERE goal_id=? AND group_id=?
    AND phase IN ('running','held','terminal') LIMIT 1`).get(board.workspace!.goalId, attempt.group!);
  const record = db.query<{ payload: string }, [string, string]>(
    'SELECT payload FROM workspace_proof_state WHERE goal_id=? AND group_id=?',
  ).get(board.workspace!.goalId, attempt.group!);
  const state: { fence?: unknown; issue?: unknown } | undefined = record && JSON.parse(record.payload);
  if (row || !state || state.fence || state.issue) {
    throw new ContributionError('STALE_SELECTION', 'New operations or an audit issue appeared before receipt publication.');
  }
}

export function assertSelectionCurrent(store: WorkspaceStore, attempt: Assignment, selection: ContributionSelection) {
  const { groupId } = keys(attempt);
  ledger(store, groupId, tx => {
    assertSelectionBoard(tx.board, attempt, selection);
    busy(tx);
    requireSettled(unfinished(tx));
  });
}

export async function selectContribution(store: WorkspaceStore, workspace: Workspace, attempt: Assignment,
  paths?: string[], options: SelectionOptions = {}): Promise<ContributionSelection> {
  if (paths && options.changeIds) throw new ContributionError('INVALID_SELECTION', 'Choose either paths or explicit fragment IDs.');
  const scope = paths?.length ? normalizedPaths(paths) : paths;
  const run: SelectionRun = { pinned: options.changeIds?.slice() };
  for (let retry = 0; ; retry++) {
    try {
      return await selectAtCheckpoint(store, workspace, attempt, scope, options, run);
    } catch (error) {
      if (!(error instanceof ContributionError) || error.code !== 'STALE_SELECTION' || run.joint) throw error;
      if (retry === 2) throw new ContributionError('WORKSPACE_BUSY', 'The group checkpoint changed repeatedly during the selection.', error);
    }
  }
}

async function selectAtCheckpoint(store: WorkspaceStore, workspace: Workspace, attempt: Assignment,
  scope: string[] | undefined, { check, signal }: SelectionOptions, run: SelectionRun): Promise<ContributionSelection> {
  signal?.throwIfAborted();
  const { groupId, attemptId } = keys(attempt);
  await settleWindows(store, workspace, groupId);
  const callId = `selection/${crypto.randomUUID()}`;
  const baseline = store.baseline();
  const before = ledger(store, groupId, tx => {
    const claim = writeClaim(tx, attempt);
    busy(tx);
    requireSettled(unfinished(tx));
    const checkpoint = tx.state.checkpoint;
    if (!checkpoint || checkpoint.head !== tx.group.head || (tx.group.head !== baseline.tree && tx.group.head !== baseline.head)) {
      throw new ContributionError('STALE_WORKSPACE', 'No verified checkpoint against the group input is available.');
    }
    const all = fragmentHistory(tx);
    const main = tx.board.workspace!.head!;
    const known = new Set(run.pinned ?? []);
    if (run.pinned && (known.size !== run.pinned.length || all.filter(change => known.has(change.id)).length !== known.size)) {
      throw new ContributionError('INVALID_SELECTION', 'Expected unique, known fragment IDs.');
    }
    const pieces = run.pinned ? all.filter(change => known.has(change.id)) : all.filter(change => change.attemptId === attemptId &&
      change.status !== 'generated' && (!scope || change.files.some(file => scope.some(path => coversPath(path, file.path)))));
    if (pieces.length && !pieces.some(change => change.attemptId === attemptId)) {
      throw new ContributionError('INVALID_SELECTION', 'An author may only confirm a selection containing their own work.');
    }
    const rejected = pieces.find(change => change.status !== 'eligible');
    if (rejected) throw new ContributionError('UNSELECTABLE_CHANGE', `Fragment ${rejected.id} requires review (${rejected.status}).`, rejected);
    const unknown = all.find(change => change.status === 'unknown');
    if (unknown) throw new ContributionError('AUDIT_UNKNOWN', 'Checkpoint contains a change with no unique operation owner.', unknown);
    const ids = new Set(pieces.map(change => change.id));
    for (const change of pieces) for (const dependency of change.prerequisites) if (!ids.has(dependency)) {
      const required = all.find(piece => piece.id === dependency);
      throw new ContributionError('NEEDS_INPUT', `Fragment ${change.id} requires ${dependency} from ${required?.member ?? 'unknown author'}.`, required);
    }
    return { claim, checkpoint, main, root: mountedRoot(tx, claim), all, pieces, ids, authors: selectionAuthors(tx.board, pieces) };
  });
  const objects = contributionObjects(baseline.root);
  const rebuilt = new Set<string>();
  for (const piece of before.pieces) for (const { path, after } of piece.files) {
    if (after?.mode === directoryMode && after.baseFileId && after.fileId !== after.baseFileId) rebuilt.add(`${path}/`);
  }
  let entries = baseline.entries;
  if (rebuilt.size) {
    const paths = new Set<string>();
    for (const entry of entries) for (const prefix of rebuilt) if (entry.path.startsWith(prefix)) {
      paths.add(entry.path);
      break;
    }
    const ids = ledger(store, groupId, tx => baselineFileIds(tx, before.checkpoint, paths));
    entries = entries.map(entry => {
      const fileId = ids.get(entry.path);
      return fileId ? { ...entry, fileId } : entry;
    });
  }
  const base = overlayTree(entries, []);
  const work = overlayTree(entries, before.checkpoint.changes);
  const proof = proveReplay(base, work, before.all, before.ids, objects);
  const selected = before.pieces, remaining = before.all.filter(change => !before.ids.has(change.id));
  run.pinned ??= selected.map(change => change.id);
  run.joint = before.authors.length > 1;
  const id = digest(JSON.stringify([groupId, before.claim.runEpoch, before.root.generation, before.main,
    before.checkpoint.head, before.checkpoint.id, selected.map(change => [change.id, change.revision]), before.authors, proof.candidateTree]));
  const binding = { id, checkpointId: before.checkpoint.id, head: before.checkpoint.head, main: before.main,
    workRev: before.checkpoint.workRev, runEpoch: before.claim.runEpoch, generation: before.root.generation,
    durableSeq: before.checkpoint.seq, authors: before.authors, selected, remaining, changes: proof.changes, proof };
  const authors = before.authors.map(author => author.attemptId);
  const confirmation = ledger(store, groupId, tx => {
    assertSelectionBoard(tx.board, attempt, { ...binding, cwd: '' });
    busy(tx);
    requireSettled(unfinished(tx));
    const stored = tx.db.query<{ payload: string }, [string, string, string]>(`SELECT payload FROM workspace_proof_selections
      WHERE goal_id=? AND group_id=? AND selection_id=?`).get(tx.key.goalId, groupId, id);
    const record: { confirmations: string[] } | undefined = stored && JSON.parse(stored.payload);
    const confirmations = record?.confirmations ?? [];
    if (authors.includes(attemptId) && !confirmations.includes(attemptId)) confirmations.push(attemptId);
    tx.db.run(`INSERT INTO workspace_proof_selections VALUES (?,?,?,?) ON CONFLICT(goal_id,group_id,selection_id)
      DO UPDATE SET payload=excluded.payload`, [tx.key.goalId, groupId, id, JSON.stringify({ ...binding, confirmations })]);
    const missing = authors.filter(author => !confirmations.includes(author));
    const ticket = planTicket(tx.board, attempt.id);
    const checkTickets = ticket.submissionCheck === undefined ? [] : [ticket];
    if (authors.length > 1) for (const coauthor of tx.board.tickets) {
      if (coauthor !== ticket && coauthor.submissionCheck !== undefined && coauthor.active?.attemptId &&
        authors.includes(coauthor.active.attemptId)) checkTickets.push(coauthor);
    }
    return { missing, checkTickets };
  });
  if (confirmation.missing.length) throw new ContributionError('NEEDS_CONFIRMATION', 'Every author must confirm the same checkpoint and fragment list.', {
    id, selected: selected.map(change => change.id), missing: confirmation.missing,
  });
  const cwd = await workspace.snapshot(id, binding.changes);
  if ((check || confirmation.checkTickets.length) && run.checkedTree !== proof.candidateTree) {
    if (confirmation.checkTickets.length) run.checks = await runSubmissionChecks(confirmation.checkTickets, cwd, proof.candidateTree, signal);
    await check?.(cwd);
    // The provider revalidates the frozen view's own fault latch on reacquisition.
    if (await workspace.snapshot(id, binding.changes) !== cwd) {
      throw new ContributionError('STALE_WORKSPACE', 'The verified snapshot root changed during checks.');
    }
    run.checkedTree = proof.candidateTree;
  }
  // Check the live root at a short safe point after computing the immutable candidate. Never hold it while running a check.
  await acquireOperation(store, attempt, callId, null, signal, () => settleWindows(store, workspace, groupId));
  try {
    const result: ContributionSelection = { ...binding, cwd };
    if (run.checks?.[0]) {
      result.check = run.checks[0];
      if (run.checks.length > 1) result.additionalChecks = run.checks.slice(1);
    }
    assertSelectionCurrent(store, attempt, result);
    const capture = await checkedCapture(workspace, groupId, result.runEpoch, before.root, false);
    const deltas = snapshotDeltas(baseline, before.checkpoint, capture);
    if (deltas.length) {
      const issue = ledger(store, groupId, tx => {
        assertSelectionBoard(tx.board, attempt, result);
        requireSettled(unfinished(tx));
        return markUnknown(tx, capture, deltas);
      });
      throw new ContributionError('AUDIT_UNKNOWN', 'The mounted view differs from the confirmed checkpoint.', issue);
    }
    await verifyRoot(workspace, groupId, result.runEpoch, before.root);
    assertSelectionCurrent(store, attempt, result);
    return result;
  } finally {
    releaseOperation(store, attempt, callId);
  }
}
