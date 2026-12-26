import type { Database } from 'bun:sqlite';
import { digest } from '../baseline/baseline-git.ts';
import { ContributionError, readLedger, unfinished } from '../workspace/checkpoints.ts';
import type { Board } from '../planning/model.ts';
import { closeAttempt, teamMemberName } from '../planning/plan.ts';
import { processStopped } from './process-identity.ts';
import { prompt } from '../resources/prompts.ts';
import { stoppedWorkspaceTail, WorkspaceError, type WorkspaceTail } from '../workspace/workspace.ts';
import type { WorkspaceLease, WorkspaceStore } from './workspace-store.ts';

function inspect(board: Board, db: Database, includeNative = true) {
  const workspace = board.workspace!;
  const { coordinator, provider, runEpoch, goalId } = workspace;
  const blockers: string[] = [];
  const restorationBlockers: string[] = [];
  const attempts = board.tickets.flatMap(ticket => ticket.active ? [{ ticketId: ticket.id, ...ticket.active }] : []);
  const choices = (board.groups ?? []).map(group => {
    const tx = readLedger(board, db, group.groupId);
    const state = tx?.state;
    const operations = tx ? unfinished(tx).map(call => {
      const { job } = call;
      if (job ? !job.ids.length || job.ids.some(id => job.generations?.[id] === undefined || !job.terminal?.some(row => row.id === id))
        : call.phase === 'held' || call.phase === 'running' && call.paths === null) {
        blockers.push(`Cannot prove job termination for ${teamMemberName(call.attempt.member)}/${call.callId}.`);
      }
      return { attemptId: call.attempt.attemptId, ticketId: call.attempt.id, member: call.attempt.member,
        phase: call.phase, callId: call.callId, paths: call.paths, job, start: call.start, terminalSeq: call.terminalSeq };
    }) : [];
    const restorable = !board.closed && group.state !== 'discarded';
    let tail: WorkspaceTail | null = null;
    const checkpoint = state?.checkpoint?.id ?? state?.restoreCheckpointId;
    if (includeNative && restorable && workspace.baselineId) {
      try {
        tail = stoppedWorkspaceTail(workspace.root, workspace.baselineId, group.groupId);
        if ((checkpoint && !tail) || (tail && (tail.generation > Math.max(group.mountGeneration, state?.triedGeneration ?? 0)
          || (state?.checkpoint && tail.seq < state.checkpoint.seq)))) {
          restorationBlockers.push(`The native tail for ${group.groupId} cannot be tied to its durable recovery point.`);
        }
      } catch (error) {
        if (!(error instanceof WorkspaceError)) throw error;
        restorationBlockers.push(error.message);
      }
    }
    return { groupId: group.groupId, head: group.head, workRev: group.workRev, generation: group.mountGeneration,
      checkpointId: checkpoint, view: group.view, tail, operations, issue: state?.issue, fence: state?.fence,
      gap: restorable && !!(operations.length || state?.issue || state?.fence || tail?.dirty || (tail && (checkpoint ?? '') !== tail.id)) };
  });
  const gaps = choices.filter(choice => choice.gap);
  const discardApproval = coordinator && !restorationBlockers.length && includeNative && gaps.length
    ? digest(JSON.stringify({ goalId, runEpoch, coordinator, provider, gaps })) : undefined;
  // Bind approval to original evidence but show names, not routing IDs, in the recovery report.
  for (const attempt of attempts) attempt.member = teamMemberName(attempt.member);
  for (const branch of choices) for (const operation of branch.operations) {
    operation.member = teamMemberName(operation.member);
  }
  const initialization = db.query<{ key: string; state: 'pending'; digest: string }, [string]>(`SELECT key,
    json_extract(payload, '$.state') state, json_extract(payload, '$.payload.digest') digest FROM workspace_receipts
    WHERE goal_id=? AND attempt_id='coordinator' AND json_extract(payload,'$.kind')='initialization'
    AND json_extract(payload,'$.state')='pending' LIMIT 1`).get(goalId);
  const delivery = board.delivery;
  return { goalId, runEpoch, coordinator, provider, recovering: !!workspace.recovery, recoveries: workspace.recoveries ?? [],
    closed: board.closed, attempts, branches: choices, blockers, restorationBlockers, discardApproval,
    publication: board.publicationPending, initialization, delivery: delivery && {
      state: delivery.state, key: delivery.key, target: workspace.targetRef,
      stage: delivery.state === 'pending' ? delivery.journal?.stage : undefined,
      commit: delivery.state === 'pending' ? delivery.journal?.commit : delivery.commit,
    } };
}

export function epochRecoveryStatus(store: WorkspaceStore) {
  if (!store.view().workspace) return;
  return store.read((current, db) => {
    const { coordinator, provider } = current.workspace!;
    const blockers: string[] = [];
    if (coordinator && !processStopped(coordinator.pid, coordinator.identity!)) blockers.push('The previous coordinator may still be active.');
    if (provider?.pid !== undefined && !processStopped(provider.pid, provider.identity!)) blockers.push('The previous provider may still be active.');
    const status = inspect(current, db, blockers.length === 0);
    if (blockers.length) status.blockers.unshift(...blockers);
    return status;
  });
}

/** Resolve original effects under the original epoch, then atomically retire its production authority. */
export async function reconcileEpoch(store: WorkspaceStore, resolve: (lease: WorkspaceLease) => Promise<unknown>,
  discardApproval?: string): Promise<unknown> {
  const lease = store.beginEpochRecovery((board, db) => {
    const status = inspect(board, db, false);
    if (status.blockers.length) throw new ContributionError('RECOVERY_REQUIRED', status.blockers.join(' '), status);
  });
  if (!lease) return { state: 'no_stopped_owner', epoch: epochRecoveryStatus(store) };
  let rotated = false;
  try {
    const result = await resolve(lease);
    // A durable receipt may be present while its external guard still needs settlement.
    if (result && typeof result === 'object' && 'state' in result && result.state === 'recovery_required') {
      return { state: 'recovery_required', result, epoch: epochRecoveryStatus(store) };
    }
    rotated = store.finishEpochRecovery(lease, (board, db) => {
      const status = inspect(board, db);
      if (status.blockers.length || status.restorationBlockers.length) {
        throw new ContributionError('RECOVERY_REQUIRED', [...status.blockers, ...status.restorationBlockers].join(' '), status);
      }
      if (status.discardApproval && status.discardApproval !== discardApproval) {
        throw new ContributionError('UNCONFIRMED_TAIL', prompt('events/approve-recovery-discard'), status);
      }
      if (status.discardApproval) for (const branch of status.branches) {
        if (!branch.gap) continue;
        (board.workspace!.epochDiscards ??= Object.create(null))[branch.groupId] = {
          epoch: lease.runEpoch, tail: branch.tail?.fingerprint ?? null, head: branch.head, workRev: branch.workRev, generation: branch.generation,
        };
      }
      // Retain each old attempt and its previously delivered receipts; a new
      // attempt receives a fresh epoch, root, reservation and write authority.
      for (const ticket of board.tickets) if (ticket.active) {
        closeAttempt(board, ticket.active, ticket.active.sid ? 'missing-handoff' : 'refused', prompt('events/inspect-recovered-branch'));
      }
      if (!board.closed && board.freeze) {
        board.freeze.state = 'blocked';
        board.freeze.failure = { code: 'STALE_FREEZE', reason: 'The original verification window ended with its coordinator.',
          nextAction: prompt('events/renew-verification-after-recovery') };
      }
    });
    if (rotated) return { state: 'rotated', runEpoch: lease.runEpoch + 1, result };
    return { state: 'recovery_required', result, epoch: epochRecoveryStatus(store) };
  } finally {
    if (!rotated) store.suspendEpochRecovery(lease);
  }
}
