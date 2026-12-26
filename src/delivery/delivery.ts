import guidance from '../../prompts/guidance.json';
import actions from '../../prompts/actions.json';
import { isDeepStrictEqual } from 'node:util';
import { git } from '../baseline/baseline-git.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { discardGitDelivery, executeGitDelivery, recoverGitDelivery, type DeliveryEntry, type GitCallbacks, type GitJournal } from './delivery-git.ts';
import { assertDeliveryFreeze, finishWorkspace, freezeStatus, gitFreezeBindingFor, teamProof, type FreezeRequest } from './freeze.ts';
import { gitFreezeBinding, readGitFreezeInput } from './freeze-git.ts';
import type { Board } from '../planning/model.ts';
import { needsCorrection } from '../supervision/reports.ts';
import { inspectDisk, protectDisk } from '../publication/protected-disk.ts';
import { assertWorktreePublicationClear, existingWorktreePublication, guardWorktreePublication, resumeWorktreePublication,
  type WorktreeMarker, type WorktreePublicationGuard } from '../publication/publication-input.ts';
import type { Workspace } from '../workspace/workspace.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';

type FinishInput = Omit<FreezeRequest, 'signal' | 'selection'> & { action: 'finish' };
type Operation = { freezeId: string; key: string; input: FinishInput; approval?: string };
type Pending = Operation & { state: 'pending'; journal?: GitJournal; reason?: string; retiring?: string };
type Delivered = Operation & { state: 'committed' | 'no_change'; commit: string; parent: string; tree: string;
  startingCommit: string; targetRef: string; repository: string; pushed: false;
  git?: Pick<GitJournal, 'author' | 'committer' | 'path' | 'policy' | 'indexAfter' | 'postHookExit'> };

declare module '../planning/model.ts' {
  interface Board {
    delivery?: Pending | Delivered;
    stagedApproval?: { digest: string; mainRev: string; goalRev: number; epoch: number; userSession: string };
  }
}

function actor(lease: WorkspaceLease) {
  return { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: lease.session };
}

function marker(baseline: Baseline, lease: Pick<WorkspaceLease, 'goalId' | 'runEpoch'>, freezeId: string): WorktreeMarker {
  return { batchId: `delivery:${freezeId}`, goalId: lease.goalId, rootIdentity: baseline.rootIdentity,
    runEpoch: lease.runEpoch, scope: baseline.repository.scope };
}


export function deliveryStatus(board: Board) {
  const result = board.delivery;
  if (!result) return;
  if (result.state === 'pending') return { state: 'recovery_required' as const, key: result.key, stage: result.journal?.stage ?? 'pending',
    candidateCommit: result.journal?.commit, targetRef: board.workspace?.targetRef, reason: result.reason,
    nextAction: actions.reconcileDelivery };
  const { input, ...receipt } = result;
  return { ...receipt, message: input.message.trim(), closed: board.closed, userLayersVerified: true,
    ...(result.state === 'no_change' ? { reason: 'The verified team contribution adds no difference to the actual parent tree.' } : {}) };
}

/** This is an operator decision, not a tool argument or a general permission to consume the index. */
export function approveStagedOverlap(store: WorkspaceStore, userSession: string, digest: string) {
  store.mutate(board => {
    const ws = board.workspace!;
    if (board.hostMainSid !== userSession || board.delivery || board.freeze?.epoch !== ws.runEpoch ||
        board.freeze.state !== 'blocked' || !digest || board.freeze.failure?.approval !== digest || !ws.head) {
      throw new Error('This is not the current Main session and exact staged-overlap proposal.');
    }
    board.stagedApproval = { digest, mainRev: ws.head, goalRev: board.goalPlan?.revision ?? 0, epoch: ws.runEpoch, userSession };
  });
}

function requireResolvedFeedback(board: Board) {
  if (needsCorrection(board)) throw new Error('Resolve the requested correction and obtain Main’s recheck before delivery.');
}

function pending(board: Board, op: Operation) {
  const current = board.delivery;
  if (current?.state !== 'pending' || current.freezeId !== op.freezeId || current.key !== op.key) {
    throw new Error('The Git delivery no longer owns this operation.');
  }
  return current;
}

function checkOutcome(baseline: Baseline, journal?: GitJournal) {
  if (!journal?.commit) return;
  const { worktree } = baseline.repository;
  const ref = git(worktree, ['rev-parse', '--verify', baseline.targetRef]);
  if (ref.code) return 'Target ref cannot be verified.';
  const head = ref.text();
  if (head === journal.commit) return `Commit ${head} is on the target; the index and worktree still require verification.`;
  const reach = git(worktree, ['merge-base', '--is-ancestor', journal.commit, head]);
  return `Current target: ${head}. Candidate ${journal.commit} reachability: ${reach.code === 0 ? 'reachable' : reach.code === 1 ? 'not reachable' : 'unknown'}.`;
}

function failBeforeUpdate(store: WorkspaceStore, lease: WorkspaceLease, op: Operation, reason: string) {
  return store.applyPlan(actor(lease), op.key, { tool: 'project', input: op.input }, board => {
    pending(board, op);
    delete board.delivery;
    delete board.stagedApproval;
    if (board.freeze?.id === op.freezeId) {
      board.freeze.state = 'blocked';
      board.freeze.failure = { code: 'GIT_DELIVERY_BLOCKED', reason, nextAction: actions.verifyGit };
    }
    return freezeStatus(board);
  }, (status, revision) => ({ ...status, revision, receipt: { attemptId: 'coordinator', key: op.key } }), { delivery: true });
}

function retirePreparation(store: WorkspaceStore, lease: WorkspaceLease, op: Operation, baseline: Baseline,
  guard: WorktreePublicationGuard | undefined, reason: string) {
  // A crash while dropping a pre-update lock must not turn a rejected candidate into a fresh commit.
  const journal = store.mutate(board => {
    const intent = pending(board, op);
    intent.retiring = reason;
    return intent.journal;
  }, lease, { delivery: true });
  if (journal) discardGitDelivery(baseline, journal);
  guard?.release();
  return failBeforeUpdate(store, lease, op, reason);
}

/** Keep real-worktree serialization through the final SQLite receipt, including on re-entry. */
async function transact(store: WorkspaceStore, lease: WorkspaceLease, op: Operation, entries?: DeliveryEntry[], signal?: AbortSignal) {
  const baseline = store.baseline();
  const { binding, proof } = store.read((board, db) => ({ binding: assertDeliveryFreeze(board, db, op.freezeId),
    proof: teamProof(board, db, baseline) }));
  // Pin published objects read-only. For a deletion pin its absence, not the retired original file.
  const disk = await inspectDisk(baseline, proof.files.map(({ path, before, after }) =>
    ({ path, before: proof.main.get(path) ?? null, after: after ? null : before })), {
    identities: Object.fromEntries([...proof.physical].map(([path, item]) => [path, item.afterIdentity])),
  });
  const owner = marker(baseline, lease, op.freezeId);
  let guard: WorktreePublicationGuard | undefined;
  const verify: GitCallbacks['verify'] = stage => {
    if (stage === 'before') signal?.throwIfAborted();
    const actual = gitFreezeBinding(readGitFreezeInput(baseline, proof.files));
    if (actual.workFingerprint !== binding.workFingerprint ||
        (stage === 'before' && !isDeepStrictEqual(actual, gitFreezeBindingFor(binding)))) {
      throw new ContributionError('STALE_GIT_INPUT', 'The real Git inputs or working files changed after verification.');
    }
    disk.verify();
    guard?.assertHeld();
    store.assertLease(lease);
    store.read((board, db) => assertDeliveryFreeze(board, db, op.freezeId));
  };
  const callbacks: GitCallbacks = { verify, save(journal) {
    guard!.assertHeld();
    store.mutate(board => { pending(board, op).journal = journal; }, lease, { delivery: true });
  } };
  try {
    let commit: string;
    if (entries) {
      assertWorktreePublicationClear(baseline);
      if ((binding.parentTree === binding.tree) !== !entries.length) throw new Error('The delivery selection does not match the verified tree.');
      if (entries.length) {
        store.mutate((board, db) => {
          assertDeliveryFreeze(board, db, op.freezeId);
          requireResolvedFeedback(board);
          if (board.delivery) throw new Error('A Git delivery already owns the worktree.');
          board.delivery = { ...op, state: 'pending' };
        }, lease);
        guard = guardWorktreePublication(baseline, owner, () => false);
        commit = executeGitDelivery(baseline, binding, op.input.message.trim(), entries, callbacks).commit!;
      } else {
        verify('before');
        commit = binding.parent;
      }
    } else {
      const { journal } = pending(store.view(), op);
      if (!journal || journal.stage === 'intent') throw new Error('No prepared Git commit to continue.');
      if (!isDeepStrictEqual(journal.binding, binding) || journal.message !== op.input.message.trim()) {
        throw new Error('The recorded Git operation does not match the verified candidate.');
      }
      guard = resumeWorktreePublication(baseline, owner);
      commit = recoverGitDelivery(baseline, journal, callbacks).commit!;
    }
    const result = store.applyPlan(actor(lease), op.key, { tool: 'project', input: op.input }, (board, db) => {
      assertDeliveryFreeze(board, db, op.freezeId);
      const changed = binding.tree !== binding.parentTree;
      let git: Delivered['git'];
      if (changed) {
        const journal = pending(board, op).journal;
        if (!commit || journal?.stage !== 'verified' || journal.commit !== commit) throw new Error('Missing final Git verification.');
        const { author, committer, path, policy, indexAfter, postHookExit } = journal;
        git = { author, committer, path, policy, indexAfter, postHookExit };
      } else if (board.delivery || commit !== binding.parent) throw new Error('Unexpected Git outcome for a no-change candidate.');
      if (!changed) requireResolvedFeedback(board);
      guard?.assertHeld();
      disk.verify();
      board.delivery = { ...op, git, state: changed ? 'committed' : 'no_change', startingCommit: baseline.head,
        parent: binding.parent, tree: binding.tree, targetRef: binding.targetRef, commit, repository: baseline.repository.worktree, pushed: false };
      delete board.stagedApproval;
      board.closed = true;
      return { ...deliveryStatus(board), freeze: freezeStatus(board) };
    }, (value, revision) => ({ ...value, revision, receipt: { attemptId: 'coordinator', key: op.key } }), { delivery: true });
    guard?.release();
    return result;
  } catch (error) {
    const current = store.view().delivery;
    if (current?.state !== 'pending' || current.freezeId !== op.freezeId) throw error;
    const journal = current.journal;
    let message = error instanceof Error ? error.message : String(error);
    if ((entries && (!journal || journal.stage === 'intent')) || (guard && journal?.stage === 'prepared')) {
      try {
        return retirePreparation(store, lease, op, baseline, guard, message);
      } catch (blocked) { message += ` Cannot retire preparation: ${String(blocked)}`; }
    }
    const reason = [message, checkOutcome(baseline, journal)].filter(Boolean).join(' ');
    return store.mutate(board => {
      pending(board, op).reason = reason;
      return deliveryStatus(board);
    }, lease, { delivery: true });
  } finally { await disk.close(); }
}

export async function deliverProject(store: WorkspaceStore, workspace: Workspace, lease: WorkspaceLease, key: string,
  input: FinishInput, signal?: AbortSignal) {
  const board = store.view();
  const ws = board.workspace!;
  const current = board.delivery;
  if (current) {
    if (current.key === key && !isDeepStrictEqual(input, current.input)) throw new Error('KEY_REUSED: Operation key has different content.');
    return deliveryStatus(board);
  }
  requireResolvedFeedback(board);
  const grant = board.stagedApproval;
  const approval = grant && grant.epoch === ws.runEpoch && grant.userSession === board.hostMainSid && grant.mainRev === ws.head &&
    grant.goalRev === (board.goalPlan?.revision ?? 0) ? grant.digest : undefined;
  const entries: DeliveryEntry[] = [];
  const status = await finishWorkspace(store, workspace, lease, { ...input, signal, selection: { entries, approval } });
  if (status.state !== 'verified') {
    return store.applyPlan(actor(lease), key, { tool: 'project', input }, state => {
      if (status.state === 'blocked' && state.stagedApproval?.digest === approval) delete state.stagedApproval;
      return status;
    }, (value, revision) => ({ ...value, revision, receipt: { attemptId: 'coordinator', key } }));
  }
  return transact(store, lease, { key, input, freezeId: status.id, approval }, entries, signal);
}

export async function reconcileDelivery(store: WorkspaceStore, lease: WorkspaceLease) {
  store.assertRecoveryLease(lease);
  const board = store.view();
  const current = board.delivery;
  if (current?.state !== 'pending') return deliveryStatus(board);
  const { key, input, freezeId, approval } = current;
  try {
    if (!current.journal || current.journal.stage === 'intent' || current.retiring) {
      const baseline = store.baseline();
      const lock = await protectDisk(baseline, []);
      try {
        const guard = existingWorktreePublication(baseline, marker(baseline, lease, freezeId));
        return retirePreparation(store, lease, { key, input, freezeId, approval }, baseline, guard,
          current.retiring ?? guidance.recheckRef);
      } finally { await lock.close(); }
    }
    return await transact(store, lease, { key, input, freezeId, approval });
  } catch (error) {
    // Physical proof can fail even before a guard can be acquired. Keep the
    // original effect pending and expose the observed ref, never retry a commit.
    const reason = [String(error), checkOutcome(store.baseline(), current.journal)].filter(Boolean).join(' ');
    return store.mutate(state => {
      pending(state, current).reason = reason;
      return deliveryStatus(state);
    }, lease, { delivery: true });
  }
}

/** A crash between the receipt transaction and marker unlink leaves a closed, not a pending, goal. */
export async function clearDeliveryGuard(store: WorkspaceStore) {
  const board = store.view();
  const { delivery, workspace } = board;
  if (!board.closed || delivery?.state !== 'committed' || !workspace) return;
  const baseline = store.baseline();
  const lock = await protectDisk(baseline, []);
  try {
    const owner = marker(baseline, workspace, delivery.freezeId);
    existingWorktreePublication(baseline, owner)?.release();
  } finally { await lock.close(); }
}
