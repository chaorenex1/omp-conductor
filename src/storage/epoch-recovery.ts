import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { readBaselineRecord } from '../baseline/baseline-capture.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { digest, inspectRepository, optionalFile } from '../baseline/baseline-git.ts';
import { initializationJournal } from '../baseline/baseline-legacy.ts';
import { projectPreparations } from '../host/preparations.ts';
import { assertWorktreePublicationClear } from '../publication/publication-input.ts';
import { ContributionError, readLedger, readNativeCheckpoint, settleStoppedRestore, stoppedRestoreDisposition, stoppedRestoreRequest,
  unfinished, type LedgerTransaction } from '../workspace/checkpoints.ts';
import { verifyMount, type StoppedBranchProof, type StoppedRestoreProof } from '../workspace/mount-verification.ts';
import type { Assignment, Board, Ticket } from '../planning/model.ts';
import { closeAttempt, executions, teamMemberName, type LogicalGroup } from '../planning/plan.ts';
import { processOwnerState } from './process-identity.ts';
import { prompt } from '../resources/prompts.ts';
import { nativeWorkspaceGroup, stoppedWorkspaceTail, WorkspaceError, type WorkspaceTail } from '../workspace/workspace.ts';
import { teamNameOf, type WorkspaceLease, type WorkspaceReceipt, type WorkspaceState, type WorkspaceStore } from './workspace-store.ts';
import { currentGoalFormat, firstExecutionFormat, firstGoalIntentFormat } from './control-db.ts';
import { acquireVersionPin, releaseVersionPin } from './version-store.ts';
import { objectMaintenanceBlocker } from './workspace-object-maintenance.ts';
import { settleStoppedBranch, stoppedBranchRecoverable, stoppedBranchRequest } from '../workspace/branch-state.ts';

const branchSafePoint = 'branch-safe-point';

export function initializationIntentKey(digest: string, runEpoch: number): string {
  return `initialize:${digest}:${runEpoch}`;
}

interface PendingInitializationStatus { key: string; state: 'pending'; digest: string }

export function pendingInitializationStatus(db: Database, goalId: string): PendingInitializationStatus | null {
  return db.query<PendingInitializationStatus, [string]>(`SELECT key,
    json_extract(payload, '$.state') state, json_extract(payload, '$.payload.digest') digest FROM workspace_receipts
    WHERE goal_id=? AND attempt_id='coordinator' AND json_extract(payload,'$.kind')='initialization'
    AND json_extract(payload,'$.state')='pending' LIMIT 1`).get(goalId);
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
  const { goalId, runEpoch, goalRev, recoveries, rootIdentity, coordinator, nativeScope, legacyReceiptRevision } = board.workspace!;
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
    const branchHandoff = receipt.kind === 'handoff' && format === currentGoalFormat &&
      (nativeScope !== undefined || legacyReceiptRevision !== undefined);
    const contributionOwner = (receipt.kind === 'contribution' || branchHandoff) && origin?.sid && origin.sid === receipt.actorSid &&
      origin.authRev === receipt.authRev && origin.generation === receipt.mountGeneration && origin.rootIdentity &&
      origin.rootIdentity === receipt.rootIdentity;
    const originalCoordinator = stopping ? coordinator : recoveries?.find(run => run.epoch === epoch)?.coordinator;
    const writebackOwner = format < firstExecutionFormat && receipt.kind === 'writeback' && receipt.attemptId === 'coordinator' &&
      receipt.rootIdentity === rootIdentity && originalCoordinator?.session === receipt.actorSid;
    // Preparation records progress and the journal in one transaction before any worktree effect.
    if (receipt.state !== 'pending' || (!branchHandoff && receipt.result !== undefined) || !Number.isSafeInteger(epoch) || epoch < 1 || !stopped ||
        receipt.goalId !== goalId || receipt.attemptId !== row.attempt_id || receipt.opKey !== row.key ||
        !Number.isSafeInteger(receipt.expectedRevision) || receipt.expectedRevision < 0 || receipt.expectedRevision > goalRev ||
        (!contributionOwner && !writebackOwner) || journal?.get(goalId, row.attempt_id, row.key)) {
      throw new ContributionError('RECOVERY_REQUIRED', `Cannot prove that ${receipt.kind} ${row.attempt_id}/${row.key} stopped before publication.`);
    }
    const progress = branchHandoff && receipt.result && typeof receipt.result === 'object' && !Array.isArray(receipt.result) ? receipt.result : {};
    return { ...receipt, state: 'aborted', result: { ...progress, disposition: 'aborted',
      reason: branchHandoff ? 'The issuing run stopped before finalizing the handoff. Saved branch revisions are retained.'
        : 'Stopped before durable preparation; no worktree publication was issued.' } };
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
  const baseline = readBaselineRecord(db, goalId);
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

/** Inspect source eligibility before preparation; cutover revalidates the same source and owners. */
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

type OwnerState = 'none' | 'active' | 'stopped' | 'unknown';
type RestoreSettlement = 'unchanged' | 'confirmable' | 'branch';
type NativeObservation = 'not_sampled' | 'unknown' | 'absent' | 'observed';
type CleanupEvidence = Pick<NonNullable<WorkspaceState['cleanupProgress']>, 'stage' | 'updatedAt' | 'completed' | 'blockers'>;

interface RecoveryBranch {
  groupId: string;
  head: string;
  workRev: number;
  generation: number;
  checkpointId?: string;
  view?: LogicalGroup['view'];
  tail: WorkspaceTail | null;
  gap: boolean;
}

interface DiscardScope {
  groupId: string;
  head: string;
  workRev: number;
  paths: string[];
  unknown: boolean;
  operations: { callId: string; attemptId?: string; phase: string; paths: string[] | null }[];
}

interface BranchEvidence {
  branch: RecoveryBranch;
  checkpoint?: LedgerTransaction['state']['checkpoint'];
  progress?: LedgerTransaction['state']['restoreProgress'];
  reservation?: Pick<NonNullable<LedgerTransaction['state']['fence']>, 'kind' | 'epoch' | 'generation'>;
  hasIssue: boolean;
  settlement?: RestoreSettlement;
  dispositionRecorded: boolean;
  nativeObservation: NativeObservation;
  restorable: boolean;
  reasons: string[];
  unprovenJobs: number;
  unsettledOperations: number;
  queued?: { waiting: number; held: number };
  restoreWaiters?: number;
}

export interface EpochRecoveryStatus {
  goalId: string;
  teamName?: string;
  format: number;
  runEpoch: number;
  coordinator?: WorkspaceState['coordinator'];
  provider?: WorkspaceState['provider'];
  recovering: boolean;
  closed: boolean;
  attempts: { attemptId?: string; member: string }[];
  branches: RecoveryBranch[];
  branchEvidence: BranchEvidence[];
  blockers: string[];
  restorationBlockers: string[];
  discardApproval?: string;
  discardScopes: DiscardScope[];
  publication?: Board['publicationPending'];
  teamDelivery?: Board['teamDeliveryPending'];
  initialization: PendingInitializationStatus | null;
  delivery?: { state: NonNullable<Board['delivery']>['state']; stage?: string };
  sampledAt: number;
  owner: { state: OwnerState; retained: boolean };
  providerOwner: { state: OwnerState; retained?: 'starting' | 'mounted' };
  recoveryOwner: { state: OwnerState; retained: boolean };
  orphanedLaunch?: { id: string; state: Exclude<OwnerState, 'none'> };
  legacyBlocker?: string;
  cleanup?: CleanupEvidence;
  realScan?: Omit<NonNullable<WorkspaceState['realScanProgress']>, keyof WorkspaceLease>;
}

function inspect(board: Board, db: Database, format: number, includeNative: boolean, verifyRestoreSource = true) {
  const workspace = board.workspace!;
  const { coordinator, provider, runEpoch, goalId } = workspace;
  const blockers: string[] = [];
  const restorationBlockers: string[] = [];
  const lineage = format < firstExecutionFormat ? board.tickets as Ticket[] : executions(board);
  const attempts = lineage.flatMap(({ active }) => active ? [{ attemptId: active.attemptId, member: teamMemberName(active.member) }] : []);
  if (!coordinator && attempts.length) {
    blockers.push('An active attempt has no verified coordinator. Verify the original run before resuming.');
  }
  const reservations = new Map<string, { waiting: number; held: number }>();
  if (hasTable(db, 'workspace_operation_queue')) {
    for (const { group, waiting, held } of db.query<{ group: string; waiting: number; held: number }, [string, number]>(`
      SELECT group_id AS "group", sum(state IN ('waiting','offered')) AS waiting, sum(state='held') AS held
      FROM workspace_operation_queue WHERE goal_id=? AND epoch=? AND state IN ('waiting','offered','held') GROUP BY group_id
    `).all(goalId, runEpoch)) reservations.set(group, { waiting, held });
  }
  // Keep the digest's raw evidence private, and separate from the changing diagnostic fields.
  const approvalGaps: unknown[] = [];
  const discardScopes: DiscardScope[] = [];
  const branches: BranchEvidence[] = (board.groups ?? []).map(group => {
    const { groupId } = group;
    const reasons: string[] = [];
    let tx: LedgerTransaction | undefined;
    const calls = (() => {
      try {
        tx = readLedger(board, db, groupId);
        return tx ? unfinished(tx) : [];
      } catch (error) {
        if (!(error instanceof ContributionError || error instanceof SyntaxError)) throw error;
        const reason = `The durable checkpoint or operation ledger for ${groupId} cannot be verified.`;
        reasons.push(reason);
        restorationBlockers.push(reason);
        return [];
      }
    })();
    const state = tx?.state;
    let unprovenJobs = 0;
    for (const { job, phase, paths } of calls) {
      if (job ? !job.ids.length || job.ids.some(id => job.generations?.[id] === undefined || !job.terminal?.some(row => row.id === id))
        : phase === 'held' || phase === 'running' && paths === null) unprovenJobs++;
    }
    if (unprovenJobs) {
      const reason = `Cannot prove job termination for ${unprovenJobs} operation(s) in ${groupId}.`;
      reasons.push(reason);
      blockers.push(reason);
    }
    const restorable = !board.closed && group.state !== 'discarded';
    let tail: WorkspaceTail | null = null;
    let nativeObservation: NativeObservation = 'not_sampled';
    let settlement: RestoreSettlement | undefined;
    const checkpoint = state?.checkpoint?.id ?? state?.restoreCheckpointId;
    if (includeNative && restorable && workspace.baselineId) {
      try {
        tail = stoppedWorkspaceTail(workspace.root, workspace.baselineId, nativeWorkspaceGroup(groupId, workspace.nativeScope));
        nativeObservation = tail ? 'observed' : 'absent';
        if ((checkpoint && !tail) || (tail && (tail.generation > Math.max(group.mountGeneration, state?.triedGeneration ?? 0)
          || (state?.checkpoint && tail.seq < state.checkpoint.seq)))) {
          const reason = `The native tail for ${groupId} cannot be tied to its durable recovery point.`;
          reasons.push(reason);
          restorationBlockers.push(reason);
        } else if (coordinator && tx) settlement = stoppedRestoreDisposition(tx, tail, verifyRestoreSource);
      } catch (error) {
        if (!(error instanceof WorkspaceError || error instanceof ContributionError ||
              error instanceof Error && 'code' in error)) throw error;
        if (nativeObservation === 'not_sampled') nativeObservation = 'unknown';
        const reason = error instanceof ContributionError && error.code === 'RESTORE_SOURCE_INVALID' ? error.message
          : `The stopped native tail or restore evidence for ${groupId} could not be read or verified.`;
        reasons.push(reason);
        restorationBlockers.push(reason);
      }
    }
    const gap = restorable && !!(calls.length || state?.issue || state?.fence || state?.branchInstall ||
      tail?.dirty || (tail && (checkpoint ?? '') !== tail.id));
    if (coordinator && includeNative && gap && !settlement && tx && !calls.length && !state?.issue && !reasons.length) {
      try {
        if (stoppedBranchRecoverable(tx, tail)) settlement = 'branch';
      } catch (error) {
        if (!(error instanceof WorkspaceError || error instanceof ContributionError ||
              error instanceof Error && 'code' in error)) throw error;
        const reason = `The stopped branch checkpoint for ${groupId} could not be verified.`;
        reasons.push(reason);
        restorationBlockers.push(reason);
      }
      if (!settlement && state?.branchInstall && !reasons.length) {
        const reason = `The interrupted push into ${groupId} has an unverified native effect at ${state.branchInstall.paths.join(', ')}.`;
        reasons.push(reason);
        restorationBlockers.push(reason);
      }
    }
    const approved = workspace.epochDiscards?.[groupId];
    const dispositionRecorded = approved && approved.epoch < runEpoch &&
      workspace.recoveries?.some(entry => entry.epoch === approved.epoch) &&
      approved.head === group.head && approved.workRev === group.workRev && approved.generation === group.mountGeneration &&
      (nativeObservation === 'absent' || nativeObservation === 'observed') && approved.tail === (tail?.fingerprint ?? null);
    const position = { groupId, head: group.head, workRev: group.workRev, generation: group.mountGeneration,
      checkpointId: checkpoint, view: group.view, tail };
    const fence = state?.fence;
    if (coordinator && includeNative && gap && !settlement) {
      const operations = calls.map(call => ({ attemptId: call.attempt.attemptId, ticketId: call.attempt.id,
        member: call.attempt.member, phase: call.phase, callId: call.callId, paths: call.paths, job: call.job,
        start: call.start, terminalSeq: call.terminalSeq }));
      const paths = new Set<string>();
      for (const file of state?.issue?.files ?? []) paths.add(file.path);
      for (const anomaly of state?.issue?.anomalies ?? []) paths.add(anomaly.path);
      const progress = state?.restoreProgress;
      if (fence?.kind === 'restore' && progress && progress.epoch === fence.epoch && progress.generation === fence.generation) {
        for (const path of progress.scope?.paths ?? progress.paths ?? []) paths.add(path);
      }
      // Paths observed in ledgers are evidence, not a complete inventory of an
      // unattributed native tail or of operations with an unknown scope.
      let unknown = !!(fence || tail?.dirty || tail && tail.id !== (checkpoint ?? '') || state?.issue && !paths.size);
      for (const call of calls) {
        if (call.paths === null) unknown = true;
        else for (const path of call.paths) paths.add(path);
      }
      const scope: DiscardScope = { groupId, head: group.head, workRev: group.workRev, paths: [...paths].sort(), unknown,
        operations: operations.map(({ callId, attemptId, phase, paths }) => ({ callId, attemptId, phase, paths })) };
      discardScopes.push(scope);
      approvalGaps.push({ ...position, operations, issue: state?.issue, fence, gap, scope,
        verifiedScope: progress?.scope && { count: progress.scope.count, digest: progress.scope.digest } });
    }
    return { branch: { ...position, gap }, checkpoint: state?.checkpoint, progress: state?.restoreProgress,
      reservation: fence && { kind: fence.kind, epoch: fence.epoch, generation: fence.generation },
      hasIssue: !!state?.issue, settlement, dispositionRecorded: !!dispositionRecorded,
      nativeObservation, restorable, reasons, unprovenJobs, unsettledOperations: calls.length, queued: reservations.get(groupId) };
  });
  if (!coordinator && (branches.some(entry => entry.branch.gap && !entry.dispositionRecorded) || reservations.size)) {
    blockers.push('Group recovery protections remain without a verified previous owner.');
  }
  const discardApproval = !blockers.length && !restorationBlockers.length && approvalGaps.length
    ? digest(JSON.stringify({ goalId, runEpoch, coordinator, provider, gaps: approvalGaps })) : undefined;
  const initialization = pendingInitializationStatus(db, goalId);
  const delivery = board.delivery;
  const launch = workspace.coordinatorLaunch;
  const orphanedLaunch = !coordinator && launch?.runEpoch === runEpoch && launch.phase !== 'settled' ? {
    id: launch.id, state: launch.controller ? processOwnerState(launch.controller.pid, launch.controller.identity) : 'unknown' as const,
  } : undefined;
  return { goalId, teamName: teamNameOf(board), format, runEpoch, coordinator, provider, recovering: !!workspace.recovery, orphanedLaunch,
    closed: board.closed, attempts, branches: branches.map(({ branch }) => branch), branchEvidence: branches, blockers,
    restorationBlockers, discardApproval, discardScopes: discardApproval ? discardScopes : [],
    publication: board.publicationPending, teamDelivery: board.teamDeliveryPending, initialization, delivery: delivery && {
      state: delivery.state, stage: delivery.state === 'pending' ? delivery.journal?.stage : undefined,
    } };
}

function ownerState(owner?: { pid?: number; identity?: string }): OwnerState {
  return owner?.pid === undefined ? 'none' : processOwnerState(owner.pid, owner.identity);
}

export function epochRecoveryStatus(store: WorkspaceStore): EpochRecoveryStatus | undefined {
  return store.readRecovery((current, db, format) => {
    const ws = current.workspace!;
    const owner = { state: ownerState(ws.coordinator), retained: !!ws.coordinator };
    const providerOwner = { state: ownerState(ws.provider), retained: ws.provider?.state };
    const recoveryOwner = { state: ownerState(ws.recovery?.owner), retained: !!ws.recovery?.owner };
    const blockers: string[] = [];
    for (const [name, { state }] of [['coordinator', owner], ['provider', providerOwner], ['recovery owner', recoveryOwner]] as const) {
      if (state === 'active') blockers.push(`The previous ${name} is active.`);
      if (state === 'unknown') blockers.push(`The previous ${name} status is unknown; it could not be verified as stopped.`);
    }
    const legacyBlocker = legacyRecoveryBlocker(current, db, format);
    if (legacyBlocker) blockers.push(legacyBlocker);
    const objectBlocker = objectMaintenanceBlocker(db);
    if (objectBlocker) blockers.push(objectBlocker);
    if (ws.gitProtection && (!hasTable(db, 'workspace_git_protections') || !db.query(
      "SELECT 1 FROM workspace_git_protections WHERE goal_id=? AND id=? AND phase='accepted'").get(ws.goalId, ws.gitProtection))) {
      blockers.push('The retained Git baseline protection record is missing or mismatched; do not rebuild it from current HEAD.');
    }
    if (!ws.coordinator && (current.publicationPending || (current.teamDeliveryPending && current.teamDeliveryPending.state !== 'resume') ||
        current.delivery?.state === 'pending' ||
        unsettledPublication(db, ws.goalId) || unsettledDraftRepair(current, db) || format >= firstGoalIntentFormat &&
        db.query(`SELECT 1 FROM workspace_receipts WHERE goal_id=?
          AND COALESCE(json_extract(payload,'$.state'),'') NOT IN ('succeeded','aborted') LIMIT 1`).get(ws.goalId))) {
      blockers.push('Pending work has no verified previous owner.');
    }
    const writersStopped = [owner.state, providerOwner.state, recoveryOwner.state].every(state => state === 'none' || state === 'stopped');
    const status = inspect(current, db, format, writersStopped);
    if (current.preparations && owner.state === 'active') {
      const waiting = new Map<string, number>();
      const { items } = projectPreparations(current, owner.state, row =>
        row.runEpoch === ws.runEpoch && row.phase === 'preparing' && row.cancelRequestedAt === undefined &&
        !row.needsVerification && row.stage.startsWith('restore:') && row.outstanding.includes('group-restore'));
      for (const { group } of items) {
        if (group) waiting.set(group, (waiting.get(group) ?? 0) + 1);
      }
      for (const entry of status.branchEvidence) entry.restoreWaiters = waiting.get(entry.branch.groupId) ?? 0;
    }
    if (blockers.length) {
      status.blockers.unshift(...blockers);
      status.discardApproval = undefined;
      status.discardScopes = [];
    }
    const progress = ws.cleanupProgress;
    const cleanup = progress && progress.goalId === ws.goalId && progress.runEpoch === ws.runEpoch &&
      (ws.coordinator ? progress.coordinatorSession === ws.coordinator.session : progress.completed.includes('released'))
      ? { stage: progress.stage, updatedAt: progress.updatedAt, completed: progress.completed, blockers: progress.blockers } : undefined;
    const scan = ws.realScanProgress;
    const realScan = scan && scan.goalId === ws.goalId && scan.runEpoch === ws.runEpoch && scan.session === ws.coordinator?.session
      ? { stage: scan.stage, files: scan.files, bytes: scan.bytes, batches: scan.batches, errors: scan.errors,
        watermark: scan.watermark, updatedAt: scan.updatedAt } : undefined;
    return { ...status, sampledAt: Date.now(), owner, providerOwner, recoveryOwner, legacyBlocker, cleanup, realScan };
  });
}

export function publicRecoveryStatus(status: EpochRecoveryStatus | undefined, groupId?: string) {
  if (!status) return { state: 'no_goal' as const, sampledAt: Date.now(), owner: { state: 'none', retained: false },
    providerOwner: { state: 'none', retained: undefined }, recoveryOwner: { state: 'none', retained: false },
    branches: [], blockers: [], restorationBlockers: [], nextStep: 'No recorded goal. Start a goal from this project.' };
  const { goalId, teamName, format, runEpoch, closed, recovering, sampledAt, owner, providerOwner, recoveryOwner, orphanedLaunch, cleanup, realScan, legacyBlocker,
    blockers, restorationBlockers, branchEvidence, provider, publication, teamDelivery, initialization, delivery, discardApproval } = status;
  const owners = [owner, providerOwner, recoveryOwner, orphanedLaunch];
  const active = owners.some(evidence => evidence?.state === 'active');
  const unknown = owners.some(evidence => evidence?.state === 'unknown');
  const state = active ? 'owner_active' : unknown ? 'owner_unknown'
    : blockers.length || restorationBlockers.length ? 'recovery_required'
    : owner.retained || orphanedLaunch ? 'ready_to_reconcile' : closed ? 'closed' : 'ready_to_resume';
  const busy = cleanup?.blockers.find(item => item.code === 'VIEWS_BUSY');
  const nextStep = active ? busy?.next ?? 'Let the recorded owner and its jobs finish; recheck before attempting recovery.'
    : unknown ? 'Verify the recorded owners and jobs have stopped. Do not take over while their state is unknown.'
    : legacyBlocker ? `Use /reconcile under the original format ${format}.`
    : state === 'recovery_required' ? 'Resolve the reported protections, then recheck recovery status. Do not discard or relaunch blindly.'
    : !teamName && state === 'ready_to_reconcile' ? 'Inspect /reconcile status for this historical workspace without a verified team name.'
    : discardApproval ? `Review the unconfirmed tail scope returned by reconcile({teamName:${JSON.stringify(teamName)}}) or /reconcile status ${teamName}. Discard requires user confirmation.`
    : state === 'ready_to_reconcile' ? `Use reconcile({teamName:${JSON.stringify(teamName)}}) to settle the stopped epoch.`
    : closed ? 'The goal is closed; no recovery is needed.'
    : teamName ? `Resume this team with the coordinator short name ${JSON.stringify(teamName)} in native task.`
    : 'This historical team has no verified coordinator short name. Inspect the original team evidence before resuming.';
  const branches = (groupId ? branchEvidence.filter(({ branch }) => branch.groupId === groupId) : branchEvidence).map(entry => {
    const { branch, checkpoint: confirmed, progress, reservation, hasIssue, restorable, reasons, settlement,
      nativeObservation, dispositionRecorded, unprovenJobs, unsettledOperations, queued, restoreWaiters } = entry;
    const { groupId, head, workRev, generation, checkpointId, view, tail, gap } = branch;
    const currentRestore = restorable && reservation?.kind === 'restore' && reservation.epoch === runEpoch &&
      progress && progress.epoch === reservation.epoch && progress.generation === reservation.generation ? progress : undefined;
    const phase = !restorable ? 'inactive' : currentRestore?.phase ??
      (gap || reasons.length || queued?.held ? 'protected' : confirmed ? 'confirmed' : 'idle');
    const failure = progress?.failure && { effect: progress.failure.effect, reason: progress.failure.effect === 'not_issued'
      ? 'Restore stopped before issuing a native effect.' : 'The native effect of the restore could not be established.' };
    const protection = [
      ...reasons,
      ...(reservation ? [`A ${reservation.kind} reservation from run ${reservation.epoch} is retained.`] : []),
      ...(hasIssue ? ['Unattributed draft changes are retained.'] : []),
      ...(currentRestore && failure ? [failure.reason] : []),
      ...(queued?.held ? [`${queued.held} write reservation(s) remain held.`] : []),
      ...(tail && (tail.dirty || tail.id !== (checkpointId ?? '')) ? ['The stopped native tail differs from the confirmed recovery point.'] : []),
    ];
    const requiresDiscardReview = !!discardApproval && gap && !settlement;
    const branchNext = reasons.length ? 'Resolve the unverified evidence before continuing.'
      : state === 'ready_to_resume' && dispositionRecorded ? 'The previous recovery disposition is recorded. Resume through the normal coordinator path.'
      : state === 'ready_to_reconcile' && settlement ? 'Use reconcile({teamName}) to verify the stopped restore against its original reservation.'
      : requiresDiscardReview ? 'Review this group’s exact unconfirmed tail scope with reconcile({teamName}) or /reconcile status before deciding whether to discard it.'
      : !restorable ? 'No group recovery is needed.' : nextStep;
    const restore = progress && { phase: progress.phase, epoch: progress.epoch, generation: progress.generation, head: progress.head,
      workRev: progress.workRev, lastProgressAt: progress.lastProgressAt,
      matchesRegisteredProvider: provider ? provider.instance === progress.providerInstance : null,
      previous: progress.previous && { id: progress.previous.id, seq: progress.previous.seq },
      opened: progress.opened && { generation: progress.generation, seq: progress.native?.seq,
        source: progress.native?.source && { id: progress.native.source.id, seq: progress.native.source.seq } },
      candidate: progress.pending && { id: progress.pending.id, seq: progress.pending.seq },
      installed: progress.installed && { id: progress.installed.id, seq: progress.installed.seq }, timingsMs: progress.timingsMs,
      verifiedObjects: progress.verifiedObjects, verifiedPaths: progress.verifiedPaths,
      verifiedObjectBytes: progress.verifiedObjectBytes, verifiedPathBytes: progress.verifiedPathBytes,
      pendingSync: progress.pendingSync, failure, settled: progress.settled };
    return { groupId, runEpoch, generation, viewEpoch: view?.epoch, head, workRev, checkpointId, phase, gap,
      confirmed: confirmed && { id: confirmed.id, seq: confirmed.seq, epoch: confirmed.epoch, generation: confirmed.generation },
      pending: currentRestore ? restore : undefined, lastRestore: currentRestore ? undefined : restore,
      lastProgressAt: progress?.epoch === runEpoch ? progress.lastProgressAt : null,
      native: { state: nativeObservation, tail: tail && { id: tail.id, seq: tail.seq, generation: tail.generation, dirty: tail.dirty } },
      settlement, dispositionRecorded, requiresDiscardReview, protection,
      resources: { unsettledOperations, unverifiedJobs: unprovenJobs, waitingWriteReservations: queued?.waiting ?? 0,
        heldWriteReservations: queued?.held ?? 0, restoreWaiters: restoreWaiters ?? null }, nextStep: branchNext };
  });
  const publicBlockers = legacyBlocker ? blockers.map(reason => reason === legacyBlocker
    ? `${initialization ? 'Git initialization' : delivery?.state === 'pending' ? 'Git delivery'
      : publication ? 'Worktree publication' : 'Interrupted work'} requires /reconcile under the original format ${format}.` : reason) : blockers;
  return { state, sampledAt, goalId, teamName, format, runEpoch, closed, recovering, owner, providerOwner, recoveryOwner, orphanedLaunch, cleanup, realScan,
    branches, activeAttempts: status.attempts.length, blockers: publicBlockers, restorationBlockers, nextStep,
    publication: publication && { state: publication.state },
    teamDelivery,
    initialization: initialization && { state: initialization.state },
    delivery: delivery && { state: delivery.state, stage: delivery.stage } };
}

function assertDiscardApproval(expected: string | undefined, supplied: string | undefined) {
  if (expected !== supplied) {
    const message = expected ? prompt('events/approve-recovery-discard')
      : 'The stopped tail scope changed. Inspect /reconcile status and run /reconcile again without the old approval.';
    throw new ContributionError('UNCONFIRMED_TAIL', message);
  }
}

async function verifyInterruptedRestores(store: WorkspaceStore, lease: WorkspaceLease, discardApproval?: string) {
  store.assertRecoveryLease(lease);
  const { requests, format } = store.read((board, db, format) => {
    const status = inspect(board, db, format, true, false);
    if (status.blockers.length || status.restorationBlockers.length) {
      throw new ContributionError('RECOVERY_REQUIRED', [...status.blockers, ...status.restorationBlockers].join(' '));
    }
    assertDiscardApproval(status.discardApproval, discardApproval);
    return { format, requests: status.branchEvidence.flatMap(({ branch, settlement }) => {
      if (!settlement) return [];
      const tx = readLedger(board, db, branch.groupId);
      if (!tx) throw new ContributionError('RECOVERY_REQUIRED', `Missing stopped restore for ${branch.groupId}.`);
      return [settlement === 'branch' ? stoppedBranchRequest(tx, branch.tail) : stoppedRestoreRequest(tx, branch.tail)];
    }) };
  });
  const proofs = { restores: new Map<string, StoppedRestoreProof>(), branches: new Map<string, StoppedBranchProof>() };
  for (const request of requests) {
    store.assertRecoveryLease(lease);
    const { ref } = request;
    const pin = format === currentGoalFormat ? store.read((_board, db) =>
      acquireVersionPin(db, { tree: ref.baseline, rootIdentity: ref.rootIdentity }, ref.goalId, ref.head, { purpose: 'stopped-mount' })) : undefined;
    try {
      if (request.op === 'stopped_branch') {
        proofs.branches.set(ref.groupId, await verifyMount<StoppedBranchProof>(request));
      } else {
        proofs.restores.set(ref.groupId, await verifyMount<StoppedRestoreProof>(request));
      }
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'RESTORE_SOURCE_INVALID') {
        throw new ContributionError('RECOVERY_REQUIRED', error.message, 'evidence' in error ? error.evidence : undefined);
      }
      throw error;
    } finally {
      if (pin) releaseVersionPin(ref.root, pin);
    }
  }
  return proofs;
}

/** Resolve original effects under the original epoch, then atomically retire its production authority. */
export async function reconcileEpoch<T>(store: WorkspaceStore, resolve: (lease: WorkspaceLease) => Promise<T>,
  discardApproval?: string) {
  const lease = store.beginEpochRecovery((board, db, format) => {
    const legacyBlocker = legacyRecoveryBlocker(board, db, format);
    if (legacyBlocker) throw new ContributionError('RECOVERY_REQUIRED', legacyBlocker);
    // An ownerless run can retain a disposition for its predecessor's exact
    // stopped tail. Validate that evidence before treating the gap as unsettled.
    // beginEpochRecovery verifies recorded process identities before invoking this callback.
    const status = inspect(board, db, format, !board.workspace!.coordinator || discardApproval !== undefined, false);
    if (status.blockers.length || status.restorationBlockers.length) {
      throw new ContributionError('RECOVERY_REQUIRED', [...status.blockers, ...status.restorationBlockers].join(' '));
    }
    if (discardApproval !== undefined) assertDiscardApproval(status.discardApproval, discardApproval);
  });
  if (!lease) {
    const epoch = epochRecoveryStatus(store);
    return { state: epoch?.blockers.length || epoch?.restorationBlockers.length ? 'recovery_required' : 'not_needed', epoch };
  }
  let rotated = false;
  let result: T;
  try {
    result = await resolve(lease);
    // A durable receipt may be present while its external guard still needs settlement.
    const unsettled = result && typeof result === 'object' && 'state' in result && result.state === 'recovery_required';
    const proofs = unsettled ? undefined : await verifyInterruptedRestores(store, lease, discardApproval);
    if (proofs) rotated = store.finishEpochRecovery(lease, (board, db, format) => {
      const status = inspect(board, db, format, true, false);
      if (status.blockers.length || status.restorationBlockers.length) {
        throw new ContributionError('RECOVERY_REQUIRED', [...status.blockers, ...status.restorationBlockers].join(' '));
      }
      assertDiscardApproval(status.discardApproval, discardApproval);
      // Candidates are only observations; authenticate the original reservation
      // and all native evidence before recording any completion in this transaction.
      for (const { branch, settlement } of status.branchEvidence) {
        if (!settlement) continue;
        const tx = readLedger(board, db, branch.groupId);
        if (settlement === 'branch') {
          const proof = proofs.branches.get(branch.groupId);
          if (!tx || !proof || !settleStoppedBranch(tx, branch.tail, proof)) {
            throw new ContributionError('RECOVERY_REQUIRED', `The stopped branch ${branch.groupId} could not be verified.`);
          }
          proofs.branches.delete(branch.groupId);
          continue;
        }
        const proof = proofs.restores.get(branch.groupId);
        if (!tx || !proof || !settleStoppedRestore(tx, branch.tail, proof)) {
          throw new ContributionError('RECOVERY_REQUIRED', `The stopped restore for ${branch.groupId} could not be verified.`);
        }
        proofs.restores.delete(branch.groupId);
      }
      if (proofs.restores.size || proofs.branches.size)
        throw new ContributionError('RECOVERY_REQUIRED', 'The set of interrupted restores changed during verification.');
      if (status.discardApproval) for (const { branch, settlement } of status.branchEvidence) {
        if (!branch.gap || settlement) continue;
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
  } finally {
    if (!rotated) store.suspendEpochRecovery(lease);
  }
  if (rotated) return { state: 'rotated', runEpoch: lease.runEpoch + 1, result };
  return { state: 'recovery_required', result, epoch: epochRecoveryStatus(store) };
}
