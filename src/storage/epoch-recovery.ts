import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Baseline } from '../baseline/baseline.ts';
import { digest, inspectRepository, optionalFile } from '../baseline/baseline-git.ts';
import { initializationJournal } from '../baseline/baseline-init.ts';
import { assertWorktreePublicationClear } from '../publication/publication-input.ts';
import { ContributionError, readLedger, readNativeCheckpoint, unfinished } from '../workspace/checkpoints.ts';
import type { Assignment, Board, Ticket } from '../planning/model.ts';
import { closeAttempt, executions, teamMemberName } from '../planning/plan.ts';
import { processStopped } from './process-identity.ts';
import { prompt } from '../resources/prompts.ts';
import { stoppedWorkspaceTail, WorkspaceError, type WorkspaceTail } from '../workspace/workspace.ts';
import type { WorkspaceLease, WorkspaceReceipt, WorkspaceStore } from './workspace-store.ts';
import { currentGoalFormat, firstExecutionFormat, latestControlGoal } from './control-db.ts';

const branchSafePoint = 'branch-safe-point';

export function initializationIntentKey(digest: string, runEpoch: number): string {
  return `initialize:${digest}:${runEpoch}`;
}

export function initializationReceiptDigest(receipt: WorkspaceReceipt): string | undefined {
  const { payload } = receipt;
  const approval = payload && typeof payload === 'object' && 'digest' in payload ? payload.digest : undefined;
  if (typeof approval !== 'string' || !/^[0-9a-f]{64}$/.test(approval) ||
      receipt.kind !== 'initialization' || receipt.attemptId !== 'coordinator' ||
      !Number.isSafeInteger(receipt.runEpoch) || receipt.runEpoch < 1) return;
  if (receipt.opKey === initializationIntentKey(approval, receipt.runEpoch) || receipt.opKey === `initialize:${approval}`) return approval;
}

function hasTable(db: Database, name: string) {
  return db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name) !== null;
}

function unsettledPublication(db: Database, goalId: string) {
  return hasTable(db, 'workspace_publication_plans') && db.query(`SELECT 1 FROM workspace_publication_plans
    WHERE goal_id=? AND COALESCE(json_extract(payload,'$.state'),'') NOT IN ('published','aborted','aborted_partial') LIMIT 1`).get(goalId);
}

/** Only for epochs whose original writers have been positively stopped and reconciled. */
export function retireStoppedBranchSlots(board: Board, db: Database, stoppedEpoch?: number): void {
  if (!hasTable(db, 'workspace_operation_queue')) return;
  const ws = board.workspace!;
  const retire = db.query(`UPDATE workspace_operation_queue
    SET state=CASE state WHEN 'held' THEN 'released' ELSE 'cancelled' END
    WHERE goal_id=? AND epoch=? AND attempt_id=? AND ticket_id='' AND state IN ('waiting','offered','held')`);
  if (stoppedEpoch !== undefined) retire.run(ws.goalId, stoppedEpoch, branchSafePoint);
  else for (const recovered of ws.recoveries ?? []) {
    if (recovered.epoch < ws.runEpoch) retire.run(ws.goalId, recovered.epoch, branchSafePoint);
  }
}

function unpreparedSettlements(board: Board, db: Database, format: number, stoppingEpoch?: number,
  allowInitialization = false): WorkspaceReceipt[] | undefined {
  const { goalId, runEpoch, goalRev, recoveries, rootIdentity, coordinator } = board.workspace!;
  const rows = db.query<{ attempt_id: string; key: string; payload: string }, [string, number]>(`
    SELECT attempt_id,key,payload FROM workspace_receipts WHERE goal_id=?
      AND COALESCE(json_extract(payload,'$.state'),'') NOT IN ('succeeded','aborted')
      AND (?=0 OR COALESCE(json_extract(payload,'$.kind'),'') <> 'initialization')`).all(goalId, Number(allowInitialization));
  if (!rows.length) return;
  const journal = hasTable(db, 'workspace_publication_plans') ? db.query(`SELECT 1 FROM workspace_publication_plans WHERE goal_id=?
    AND json_extract(payload,'$.intent.attemptId')=? AND json_extract(payload,'$.intent.opKey')=? LIMIT 1`) : undefined;
  return rows.map(row => {
    const receipt = JSON.parse(row.payload) as WorkspaceReceipt;
    const epoch = receipt.runEpoch;
    const stopping = epoch === stoppingEpoch && stoppingEpoch === runEpoch;
    // The old launcher durably recorded stopped owners but could retire them
    // before closing a receipt that never reached publication preparation.
    const stopped = stopping || (epoch < runEpoch && recoveries?.some(recovered => recovered.epoch === epoch));
    const matches = (attempt: Assignment) => attempt.attemptId === row.attempt_id && attempt.runEpoch === epoch;
    let origin: Assignment | undefined;
    for (const execution of format < firstExecutionFormat ? board.tickets as Ticket[] : executions(board)) {
      origin = stopping && execution.active && matches(execution.active) ? execution.active : execution.history.find(matches);
      if (origin) break;
    }
    const contributionOwner = receipt.kind === 'contribution' && origin?.sid && origin.sid === receipt.actorSid &&
      origin.authRev === receipt.authRev && origin.generation === receipt.mountGeneration && origin.rootIdentity &&
      origin.rootIdentity === receipt.rootIdentity;
    const originalCoordinator = stopping ? coordinator : recoveries?.find(run => run.epoch === epoch)?.coordinator;
    const writebackOwner = format < firstExecutionFormat && receipt.kind === 'writeback' && receipt.attemptId === 'coordinator' &&
      receipt.rootIdentity === rootIdentity && originalCoordinator?.session === receipt.actorSid;
    // Preparation records progress and the journal in one transaction before any worktree effect.
    if (receipt.state !== 'pending' || receipt.result !== undefined || !Number.isSafeInteger(epoch) || epoch < 1 || !stopped ||
        receipt.goalId !== goalId || receipt.attemptId !== row.attempt_id || receipt.opKey !== row.key ||
        !Number.isSafeInteger(receipt.expectedRevision) || receipt.expectedRevision < 0 || receipt.expectedRevision > goalRev ||
        (!contributionOwner && !writebackOwner) || journal?.get(goalId, row.attempt_id, row.key)) {
      throw new ContributionError('RECOVERY_REQUIRED', `Cannot prove that ${receipt.kind} ${row.attempt_id}/${row.key} stopped before publication.`);
    }
    return { ...receipt, state: 'aborted', result: { disposition: 'aborted',
      reason: 'Stopped before durable preparation; no worktree publication was issued.' } };
  });
}

function unsettledDraftRepair(board: Board, db: Database) {
  return (board.tickets as Ticket[]).some(ticket => ticket.pendingCancellation) || (hasTable(db, 'workspace_draft_cancellations') &&
    db.query(`SELECT 1 FROM workspace_draft_cancellations
      WHERE goal_id=? AND COALESCE(json_extract(payload,'$.outcome.state'),'') NOT IN ('cancelled','retired','blocked') LIMIT 1`)
      .get(board.workspace!.goalId) !== null);
}

export function legacyRecoveryBlocker(board: Board, db: Database, format: number): string | undefined {
  if (format >= currentGoalFormat) return;
  const workspace = board.workspace!;
  const { goalId } = workspace;
  const scope = board.delivery?.state === 'pending' ? `Git delivery ${board.delivery.key}` :
    board.publicationPending ? `worktree publication ${board.publicationPending.batchId}` :
    unsettledPublication(db, goalId) ? 'an unsettled worktree publication journal' :
    unsettledDraftRepair(board, db) ? 'the unfinished draft repair' :
    board.closed && board.workspace!.coordinator ? 'the archived delivery and its stopped owner' : undefined;
  if (scope) return `Settle ${scope} with /reconcile under its original format ${format} before using this version.`;
  const initialization = db.query<{ key: string; payload: string }, [string]>(`
    SELECT key,payload FROM workspace_receipts WHERE goal_id=? AND attempt_id='coordinator'
      AND json_extract(payload,'$.kind')='initialization' AND json_extract(payload,'$.state')='pending' LIMIT 1`).get(goalId);
  if (initialization) {
    const action = `Settle Git initialization with /reconcile under its original format ${format} before using this version.`;
    try {
      const receipt = JSON.parse(initialization.payload) as WorkspaceReceipt;
      const approval = initializationReceiptDigest(receipt);
      if (!approval || receipt.opKey !== initialization.key || receipt.goalId !== goalId ||
          receipt.runEpoch !== workspace.runEpoch || receipt.actorSid !== workspace.coordinator?.session) return action;
      const state = inspectRepository(workspace.root);
      const journal = initializationJournal(state);
      if (!journal) {
        // A later epoch cannot retry this approval from the digest alone.
        // Keep the original recovery path if no startup proposal was saved.
        const proposal = board.startupInitialization;
        if (proposal?.digest !== approval || proposal.root !== state.root || proposal.rootIdentity !== state.rootIdentity) {
          return `No verified startup proposal was saved for this pre-journal intent. ${action}`;
        }
      } else {
        const proof = journal.receipt;
        const candidate = journal.candidate;
        if (!proof || !candidate || journal.plan.digest !== approval || proof.plan !== approval ||
            state.kind !== 'existing' || !state.repository || state.repository.gitIdentity !== journal.gitIdentity ||
            state.head !== proof.head || state.targetRef !== proof.targetRef || candidate.head !== proof.head || candidate.tree !== proof.tree) return action;
        const index = optionalFile(state.repository.indexPath);
        if (!index || digest(index) !== candidate.index) return action;
      }
    } catch (error) {
      return `${error instanceof Error ? error.message : String(error)} ${action}`;
    }
  }
  const baseline = db.query<{ payload: string }, [string]>('SELECT payload FROM workspace_baselines WHERE goal_id=?').get(goalId);
  try {
    if (baseline) assertWorktreePublicationClear(JSON.parse(baseline.payload) as Baseline);
    // Classify the original receipts before acquiring a recovery lease. A
    // progress row without its compatible journal isn't ours to settle.
    unpreparedSettlements(board, db, format, workspace.coordinator ? workspace.runEpoch : undefined, true);
  } catch (error) {
    if (!(error instanceof ContributionError)) throw error;
    return `${error.message} Use /reconcile under its original format ${format} before using this version.`;
  }
}

/** Admission runs this under the migration's write lock as well as at dispatch preflight. */
export function assertLegacyUpgradeReady(board: Board, db: Database, format: number, baseline: Baseline | undefined): WorkspaceReceipt[] | undefined {
  const ws = board.workspace!;
  const unresolved = (reason: string): never => {
    throw new ContributionError('RECOVERY_REQUIRED', `Cannot upgrade the open goal: ${reason} Settle it with /reconcile under its original format ${format} first.`);
  };
  if (board.delivery && board.delivery.state !== 'pending' && !board.closed) {
    unresolved(`Terminal delivery ${board.delivery.key} has no matching closed goal.`);
  }
  if (unsettledPublication(db, ws.goalId)) {
    unresolved('The goal still has an unsettled publication journal.');
  }
  if (unsettledDraftRepair(board, db)) {
    unresolved('The goal still has an unsettled draft repair.');
  }
  for (const group of board.groups ?? []) {
    try {
      const ledger = readLedger(board, db, group.groupId);
      const restore = ledger?.state.restoreCheckpointId;
      if (ledger && restore && readNativeCheckpoint(db, ledger.key, restore)?.id !== restore) {
        throw new ContributionError('AUDIT_UNKNOWN', 'The pending restore checkpoint is missing or mismatched.');
      }
    } catch (error) {
      if (!(error instanceof ContributionError)) throw error;
      unresolved(`The durable checkpoint for ${group.groupId} is not verifiable: ${error.message}`);
    }
  }
  // Explicit old-epoch reconciliation may leave a stopped tail for later
  // restoration from a checked checkpoint. Keep that proof and its native data.
  function settledTail(groupId: string, epoch: number): boolean {
    const disposition = ws.epochDiscards?.[groupId];
    return !!disposition && epoch <= disposition.epoch && disposition.epoch < ws.runEpoch
      && !!ws.recoveries?.some(entry => entry.epoch === disposition.epoch);
  }
  if (hasTable(db, 'workspace_proof_calls')) {
    for (const entry of db.query<{ group_id: string; epoch: number }, [string]>(`
      SELECT group_id, json_extract(payload,'$.attempt.runEpoch') AS epoch FROM workspace_proof_calls
      WHERE goal_id=? AND phase IN ('running','held','terminal')`).iterate(ws.goalId)) {
      if (!Number.isSafeInteger(entry.epoch) || !settledTail(entry.group_id, entry.epoch)) {
        unresolved(`Operation termination has not been settled for ${entry.group_id}.`);
      }
    }
  }
  if (hasTable(db, 'workspace_proof_state')) {
    for (const entry of db.query<{ group_id: string; epoch: number | null }, [string]>(`
      SELECT group_id, json_extract(payload,'$.fence.epoch') AS epoch FROM workspace_proof_state
      WHERE goal_id=? AND (json_type(payload,'$.fence')='object' OR json_type(payload,'$.issue')='object')`).iterate(ws.goalId)) {
      if (!settledTail(entry.group_id, entry.epoch ?? ws.epochDiscards?.[entry.group_id]?.epoch ?? ws.runEpoch)) {
        unresolved(`The stopped checkpoint has not been settled for ${entry.group_id}.`);
      }
    }
  }
  if (hasTable(db, 'workspace_operation_queue')) {
    for (const entry of db.query<{ group_id: string; epoch: number; attempt_id: string; ticket_id: string }, [string]>(`
      SELECT group_id,epoch,attempt_id,ticket_id FROM workspace_operation_queue WHERE goal_id=? AND state='held'`).iterate(ws.goalId)) {
      // An old launcher may have proved the epoch stopped without releasing a
      // branch comparator's queue slot. It is separate from the native tail.
      const retired = entry.attempt_id === branchSafePoint && entry.ticket_id === '' && entry.epoch < ws.runEpoch
        && ws.recoveries?.some(recovered => recovered.epoch === entry.epoch);
      if (!retired && !settledTail(entry.group_id, entry.epoch)) unresolved(`A write reservation remains held for ${entry.group_id}.`);
    }
  }
  if (ws.baselineId && !baseline) unresolved('The original baseline is missing.');
  if (baseline) {
    if (baseline.root !== ws.root || baseline.rootIdentity !== ws.rootIdentity || baseline.tree !== ws.baselineId ||
        baseline.targetRef !== ws.targetRef || !isDeepStrictEqual(baseline.repository, ws.repository)) {
      unresolved('The baseline does not match the original workspace identity and target.');
    }
  }
  try {
    return unpreparedSettlements(board, db, format);
  } catch (error) {
    if (!(error instanceof ContributionError)) throw error;
    return unresolved(error.message);
  }
}

function inspect(board: Board, db: Database, format: number, includeNative = true) {
  const workspace = board.workspace!;
  const { coordinator, provider, runEpoch, goalId } = workspace;
  const blockers: string[] = [];
  const restorationBlockers: string[] = [];
  const lineage = format < firstExecutionFormat ? board.tickets as Ticket[] : executions(board);
  const attempts = lineage.flatMap(execution => execution.active ? [{ executionId: execution.id, ...execution.active }] : []);
  if (!coordinator && attempts.length) {
    blockers.push('An active attempt has no verified coordinator. Verify the original run before resuming.');
  }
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
  return { goalId, format, runEpoch, coordinator, provider, recovering: !!workspace.recovery, recoveries: workspace.recoveries ?? [],
    closed: board.closed, attempts, branches: choices, blockers, restorationBlockers, discardApproval,
    publication: board.publicationPending, initialization, delivery: delivery && {
      state: delivery.state, key: delivery.key, target: workspace.targetRef,
      stage: delivery.state === 'pending' ? delivery.journal?.stage : undefined,
      commit: delivery.state === 'pending' ? delivery.journal?.commit : delivery.state === 'not_committed' ? undefined : delivery.commit,
    } };
}

export function epochRecoveryStatus(store: WorkspaceStore) {
  if (!store.view().workspace) return;
  return store.read((current, db) => {
    const { coordinator, provider } = current.workspace!;
    const blockers: string[] = [];
    if (coordinator && !processStopped(coordinator.pid, coordinator.identity!)) blockers.push('The previous coordinator may still be active.');
    if (provider?.pid !== undefined && !processStopped(provider.pid, provider.identity!)) blockers.push('The previous provider may still be active.');
    const format = latestControlGoal(db).get()!.format;
    const legacyBlocker = legacyRecoveryBlocker(current, db, format);
    if (legacyBlocker) blockers.push(legacyBlocker);
    if (!coordinator && format === currentGoalFormat && (current.publicationPending || current.delivery?.state === 'pending' ||
        db.query(`SELECT 1 FROM workspace_receipts WHERE goal_id=?
          AND COALESCE(json_extract(payload,'$.state'),'') NOT IN ('succeeded','aborted') LIMIT 1`).get(current.workspace!.goalId))) {
      blockers.push('Pending work has no verified previous owner.');
    }
    const status = inspect(current, db, format, blockers.length === 0);
    if (blockers.length) status.blockers.unshift(...blockers);
    return status;
  });
}

/** Resolve original effects under the original epoch, then atomically retire its production authority. */
export async function reconcileEpoch(store: WorkspaceStore, resolve: (lease: WorkspaceLease) => Promise<unknown>,
  discardApproval?: string): Promise<unknown> {
  const lease = store.beginEpochRecovery((board, db) => {
    const format = latestControlGoal(db).get()!.format;
    const legacyBlocker = legacyRecoveryBlocker(board, db, format);
    if (legacyBlocker) throw new ContributionError('RECOVERY_REQUIRED', legacyBlocker);
    const status = inspect(board, db, format, false);
    if (status.blockers.length) throw new ContributionError('RECOVERY_REQUIRED', status.blockers.join(' '), status);
  });
  if (!lease) {
    const epoch = epochRecoveryStatus(store);
    return { state: epoch?.blockers.length || epoch?.restorationBlockers.length ? 'recovery_required' : 'not_needed', epoch };
  }
  let rotated = false;
  try {
    const result = await resolve(lease);
    // A durable receipt may be present while its external guard still needs settlement.
    if (result && typeof result === 'object' && 'state' in result && result.state === 'recovery_required') {
      return { state: 'recovery_required', result, epoch: epochRecoveryStatus(store) };
    }
    rotated = store.finishEpochRecovery(lease, (board, db) => {
      const format = latestControlGoal(db).get()!.format;
      const status = inspect(board, db, format);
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
      if (unsettledPublication(db, lease.goalId)) {
        throw new ContributionError('RECOVERY_REQUIRED', 'An unsettled publication journal still needs its original recovery.');
      }
      const settlements = unpreparedSettlements(board, db, format, lease.runEpoch);
      if (settlements) {
        if (board.workspace!.baselineId) assertWorktreePublicationClear(store.baseline());
        const update = db.query('UPDATE workspace_receipts SET payload=? WHERE goal_id=? AND attempt_id=? AND key=?');
        for (const receipt of settlements) {
          update.run(JSON.stringify(receipt), receipt.goalId, receipt.attemptId, receipt.opKey);
        }
      }
      retireStoppedBranchSlots(board, db, lease.runEpoch);
      // Retain each old attempt and its previously delivered receipts; a new
      // attempt receives a fresh epoch, root, reservation and write authority.
      const reason = prompt('events/inspect-recovered-branch');
      if (format < firstExecutionFormat) {
        for (const ticket of board.tickets as Ticket[]) {
          const attempt = ticket.active;
          if (!attempt) continue;
          if (attempt.runEpoch !== lease.runEpoch || attempt.parentSid !== lease.session || !attempt.attemptId || attempt.id !== ticket.id) {
            throw new ContributionError('RECOVERY_REQUIRED', `Cannot establish the stopped owner of ${ticket.id}; use /reconcile under its original format ${format}.`);
          }
          const duty = board.groups?.find(group => group.groupId === attempt.group)?.members.find(member =>
            member.attemptId === attempt.attemptId && member.ticketId === ticket.id && member.member === attempt.member);
          if (duty && duty.leftSeq === undefined) duty.leftSeq = board.planSeq = (board.planSeq ?? 0) + 1;
          ticket.history.push({ ...attempt, state: attempt.sid ? 'interrupted' : 'released', reason });
          ticket.status = attempt.sid ? 'rework' : 'pending';
          ticket.reason = reason;
          delete ticket.active;
        }
      } else {
        for (const execution of executions(board)) if (execution.active) {
          closeAttempt(board, execution.active, execution.active.sid ? 'missing-handoff' : 'refused', reason);
        }
      }
    });
    if (rotated) return { state: 'rotated', runEpoch: lease.runEpoch + 1, result };
    return { state: 'recovery_required', result, epoch: epochRecoveryStatus(store) };
  } finally {
    if (!rotated) store.suspendEpochRecovery(lease);
  }
}
