import type { AsyncJob } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import type { Board } from '../planning/model.ts';
import { teamMemberName, type SharedAssignment } from '../planning/plan.ts';
import { processIdentity, processOwnerState } from '../storage/process-identity.ts';
import type { WorkspaceLease, WorkspaceStore } from '../storage/workspace-store.ts';

export type PreparationJob = Pick<AsyncJob, 'id' | 'generation' | 'status' | 'endTime'> & { ownerId: string };
type Phase = 'requested' | 'preparing' | 'admitted' | 'cleaning' | 'settled';
type Blocker = { reason: string; next: string; at: number; kind?: 'timeout' };
type Hold = 'registration' | 'native-job' | 'waiter' | 'provider-startup' | 'group-restore' | 'view-status' | 'child' |
  'checkpoint' | 'writable-handles' | 'transferred-jobs';

export interface PreparationRecord {
  id: string;
  goalId: string;
  runEpoch: number;
  parentSid: string;
  ownerId: string;
  callId: string;
  member: string;
  itemIndex: number;
  name: string;
  role: string;
  group?: string;
  phase: Phase;
  stage: string;
  native?: PreparationJob;
  cancelledJob?: PreparationJob;
  transfers?: { id: string; generation?: number }[];
  requestedAt: number;
  progressAt: number;
  noticeAt?: number;
  cancelRequestedAt?: number;
  admittedAt?: number;
  plannedExecutionId?: string;
  plannedAttemptId?: string;
  executionId?: string;
  attemptId?: string;
  settledAt?: number;
  blocker?: Blocker;
  waitEndedAt?: number;
  waitMs?: number;
  events?: { at: number; kind: 'waiting' | 'blocked'; stage?: string; waitMs?: number }[];
  outstanding: Hold[];
}

declare module '../planning/model.ts' {
  interface Board { preparations?: PreparationRecord[] }
}

export interface PreparationView extends Omit<PreparationRecord, 'waitMs' | 'blocker'> {
  waitMs: number | null;
  next: string;
  needsVerification: boolean;
  cancelPending: boolean;
  blocker?: Blocker;
  lastFailure?: Blocker;
}

export interface PreparationProjection {
  items: PreparationView[];
  counts: { preparing: number; admitted: number; cancelPending: number; cleaning: number };
  blockers: PreparationView[];
}

function sameRun(board: Board, row: PreparationRecord) {
  const ws = board.workspace;
  return ws?.goalId === row.goalId && ws.runEpoch === row.runEpoch && ws.coordinator?.session === row.parentSid &&
    ws.coordinatorMember === row.ownerId;
}

export type PreparationOwnerState = 'none' | 'active' | 'stopped' | 'unknown';

export function preparationOwnerState(board: Board): PreparationOwnerState {
  const coordinator = board.workspace?.coordinator;
  if (!coordinator) return 'none';
  if (coordinator.pid === process.pid && coordinator.identity) {
    // The coordinator monitor can verify its own identity without reopening an OS handle.
    try { if (processIdentity(process.pid) === coordinator.identity) return 'active'; }
    catch { return 'unknown'; }
  }
  return processOwnerState(coordinator.pid, coordinator.identity);
}

export function projectPreparations(board: Board, owner: PreparationOwnerState, include?: (job: PreparationView) => boolean): PreparationProjection {
  const items: PreparationView[] = [];
  const blockers: PreparationView[] = [];
  const counts = { preparing: 0, admitted: 0, cancelPending: 0, cleaning: 0 };
  const cleanup = board.workspace?.cleanupProgress;
  for (const record of board.preparations ?? []) {
    const current = owner === 'active' && sameRun(board, record);
    const stoppedUnverified = cleanup?.stage === 'blocked' && cleanup.goalId === record.goalId &&
      cleanup.runEpoch === record.runEpoch && cleanup.coordinatorSession === record.parentSid;
    const needsVerification = record.phase !== 'settled' && (!current || Boolean(board.workspace?.recovery) || stoppedUnverified);
    const cancelPending = !needsVerification && record.cancelRequestedAt !== undefined &&
      (record.cancelledJob ?? record.native)?.endTime === undefined && record.outstanding.includes('native-job');
    const waiting = record.phase === 'requested' || record.phase === 'preparing';
    const { blocker: recordedBlocker, ...facts } = record;
    const blocker = !needsVerification && !cancelPending && record.phase !== 'settled' &&
      (waiting || recordedBlocker?.kind !== 'timeout') ? recordedBlocker : undefined;
    const lastFailure = recordedBlocker !== blocker && recordedBlocker?.kind !== 'timeout' ? recordedBlocker : undefined;
    const next = needsVerification ? 'Inspect /reconcile status to verify the original owner and outstanding resources.' :
      cancelPending ? 'Wait for the exact native job to confirm its terminal result.' :
      blocker?.next ?? (record.phase === 'settled' ? 'No preparation work remains.' :
        record.phase === 'cleaning' ? (record.outstanding.includes('checkpoint')
          ? 'Inspect /reconcile status for the outstanding checkpoint protection.' :
            'Wait for the remaining resources to drain.') :
        record.phase === 'admitted' ? 'Inspect the exact native job and execution for progress.' :
        record.native ? 'Inspect the original job or cancel it as its owner.' : 'Inspect the original task call; do not dispatch it again while its result is unknown.');
    const item: PreparationView = { ...facts, name: teamMemberName(record.member), waitMs: record.waitMs ?? null,
      needsVerification, cancelPending, blocker, lastFailure, next };
    if (include && !include(item)) continue;
    items.push(item);
    if (item.phase !== 'settled' && (item.blocker || needsVerification)) blockers.push(item);
    if (needsVerification || item.phase === 'settled') continue;
    if (cancelPending) counts.cancelPending++;
    else if (waiting) counts.preparing++;
    else if (item.phase === 'admitted') counts.admitted++;
    else counts.cleaning++;
  }
  return { items, counts, blockers };
}

export interface PreparationClock {
  now(): number;
  wall(): number;
  schedule(callback: () => void, delayMs: number): () => void;
}

export const preparationClock: PreparationClock = {
  // The dispatching coordinator and the admitting Worker use the same
  // monotonic clock, independent of their JavaScript performance time origins.
  now: () => Number(process.hrtime.bigint() / 1_000_000n), wall: () => Date.now(),
  schedule(callback, delayMs) {
    const timer = setTimeout(callback, delayMs);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

export interface WaitingPreparation {
  id: string;
  abort: AbortController;
  row: PreparationRecord;
  requested: number;
  progress: number;
  warned: boolean;
  blocked: boolean;
  stopTimer?: () => void;
  detach?: () => void;
  announce?: (text: string) => void;
  started?: boolean;
  claim?: SharedAssignment;
}

export type PreparationIdentity = Pick<PreparationRecord, 'callId' | 'member' | 'itemIndex' | 'name' | 'role'>;

export class Preparations {
  private readonly live = new Map<string, WaitingPreparation>();

  constructor(private readonly store: WorkspaceStore, private readonly lease: WorkspaceLease, private readonly ownerId: string,
    private readonly clock: PreparationClock, private readonly notice: (text: string) => void,
    private readonly failed: (error: unknown) => void) {}

  values() { return this.live.values(); }
  get size() { return this.live.size; }
  get(id: string) { return this.live.get(id); }

  detach(reason: unknown) {
    for (const pending of this.live.values()) {
      pending.stopTimer?.();
      pending.detach?.();
      pending.abort.abort(reason);
    }
  }

  request(task: PreparationIdentity, registration: boolean, announce?: (text: string) => void) {
    const at = this.clock.wall();
    const requested = this.clock.now();
    const { callId, member, itemIndex, name, role } = task;
    const row: PreparationRecord = { callId, member, itemIndex, name, role, id: crypto.randomUUID(), goalId: this.lease.goalId, runEpoch: this.lease.runEpoch,
      parentSid: this.lease.session, ownerId: this.ownerId, phase: 'requested', stage: 'awaiting-native',
      requestedAt: at, progressAt: at, waitMs: 0, outstanding: registration ? ['registration'] : [] };
    this.store.editPreparations(this.lease, rows => {
      for (const old of rows) {
        if (old.runEpoch !== row.runEpoch || old.parentSid !== row.parentSid) continue;
        if (old.callId === row.callId && old.itemIndex === row.itemIndex) {
          throw new Error('The native task request was already used. Inspect the original preparation.');
        }
        if (old.name === row.name && old.phase !== 'settled') {
          throw new Error(`Expert ${name} already has a live preparation.`);
        }
      }
      rows.push(row);
    });
    const pending: WaitingPreparation = { id: row.id, row, abort: new AbortController(), requested, progress: requested,
      warned: false, blocked: false, announce };
    this.live.set(row.id, pending);
    this.arm(pending);
    return pending;
  }

  update(pending: WaitingPreparation, change: (record: PreparationRecord) => void) {
    if (this.live.get(pending.id) !== pending) return;
    const row = this.store.editPreparations(this.lease, rows => {
      const record = rows.find(item => item.id === pending.id);
      if (!record || record.runEpoch !== this.lease.runEpoch || record.parentSid !== this.lease.session || record.ownerId !== this.ownerId) {
        throw new Error('The original preparation no longer belongs to this workspace owner.');
      }
      if (record.waitEndedAt === undefined) {
        record.waitMs = Math.max(record.waitMs ?? 0, this.clock.now() - pending.requested);
      }
      change(record);
      return record;
    });
    pending.row = row;
    if (row.phase === 'settled') {
      pending.stopTimer?.();
      pending.detach?.();
      this.live.delete(row.id);
    }
  }

  advance(pending: WaitingPreparation, change: (record: PreparationRecord) => void) {
    this.update(pending, row => {
      change(row);
      row.progressAt = this.clock.wall();
      if (row.blocker?.kind === 'timeout') delete row.blocker;
      delete row.noticeAt;
    });
    pending.progress = this.clock.now();
    pending.warned = pending.blocked = false;
    this.arm(pending);
  }

  startCleaning(pending: WaitingPreparation, hold: Hold | undefined, reason?: string, next?: string) {
    this.update(pending, row => {
      if (hold) dropHold(row, hold);
      row.phase = 'cleaning';
      row.stage = 'draining';
      const at = this.clock.wall();
      this.endWait(row, at);
      if (reason) row.blocker = { reason, at, next: next ?? 'Inspect the exact original request and /reconcile status.' };
      this.settleIfDrained(row);
    });
    pending.stopTimer?.();
  }

  setHold(pending: WaitingPreparation, hold: Hold, present: boolean) {
    if (pending.row.outstanding.includes(hold) === present) return;
    this.update(pending, row => {
      if (present) addHold(row, hold);
      else dropHold(row, hold);
      this.settleIfDrained(row);
    });
  }

  cancel(pending: WaitingPreparation, reason: Error, job?: PreparationJob) {
    this.update(pending, row => {
      row.cancelRequestedAt ??= this.clock.wall();
      if (job) {
        row.cancelledJob = job;
        addHold(row, 'native-job');
      }
      this.endWait(row, row.cancelRequestedAt);
      row.phase = 'cleaning';
      row.stage = 'draining';
      this.settleIfDrained(row);
    });
    pending.stopTimer?.();
    pending.abort.abort(reason);
  }

  terminal(pending: WaitingPreparation, native: PreparationJob) {
    if (native.status === 'running' || native.endTime === undefined || !pending.row.outstanding.includes('native-job')) return;
    this.update(pending, row => {
      if (row.native?.id === native.id && row.native.generation === native.generation) row.native = native;
      if (row.cancelledJob?.id === native.id && row.cancelledJob.generation === native.generation) row.cancelledJob = native;
      if ((!row.native || row.native.endTime !== undefined && row.native.status !== 'running') &&
          (!row.cancelledJob || row.cancelledJob.endTime !== undefined && row.cancelledJob.status !== 'running')) {
        dropHold(row, 'native-job');
      }
      this.endWait(row, this.clock.wall());
      // Admitted peers may be parked with their original wake path. Do not
      // assume task-job completion retired the child or closed its handles.
      if (row.phase !== 'admitted') {
        row.phase = 'cleaning';
        row.stage = 'draining';
      }
      this.settleIfDrained(row);
    });
    pending.stopTimer?.();
  }

  private endWait(row: PreparationRecord, at: number) {
    row.waitEndedAt ??= at;
    if (row.blocker?.kind === 'timeout') delete row.blocker;
    delete row.noticeAt;
  }

  private settleIfDrained(row: PreparationRecord) {
    if (row.phase !== 'cleaning' || row.outstanding.length) return;
    row.phase = 'settled';
    row.stage = 'settled';
    row.settledAt = this.clock.wall();
  }

  private arm(pending: WaitingPreparation) {
    pending.stopTimer?.();
    if (pending.row.phase !== 'requested' && pending.row.phase !== 'preparing' || pending.blocked) return;
    const threshold = pending.warned ? 30_000 : 5_000;
    const left = threshold - (this.clock.now() - pending.progress);
    const stopTimer = this.clock.schedule(() => {
      if (this.live.get(pending.id) !== pending || pending.stopTimer !== stopTimer) return;
      try {
        if (this.clock.now() - pending.progress < threshold) { this.arm(pending); return; }
        const blocked = threshold === 30_000;
        this.update(pending, row => {
          if (row.phase !== 'requested' && row.phase !== 'preparing') return;
          const at = this.clock.wall();
          const events = row.events ??= [];
          if (events.length === 16) events.shift();
          events.push({ kind: blocked ? 'blocked' : 'waiting', at, stage: row.stage, waitMs: row.waitMs });
          if (blocked) row.blocker = { at, kind: 'timeout', reason: `No verified preparation progress for 30 seconds (${row.stage}).`,
            next: 'Inspect this original request in board_query or /reconcile status. Its owner may cancel the native job; do not reissue it.' };
          else row.noticeAt = at;
        });
        if (pending.row.phase !== 'requested' && pending.row.phase !== 'preparing') return;
        pending.warned = true;
        pending.blocked = blocked;
        const { id, member, stage, native } = pending.row;
        const text = `${member} preparation ${blocked ? 'blocked' : 'still waiting'} (${stage}); request ${id}${native ? `, proc://${native.id} generation ${native.generation}` : ''}. Inspect the original request; it has not been reissued.`;
        this.notice(text);
        pending.announce?.(text);
        this.arm(pending);
      } catch (error) { this.failed(error); }
    }, Math.max(0, left));
    pending.stopTimer = stopTimer;
  }
}

export function addHold(row: PreparationRecord, hold: Hold) {
  if (!row.outstanding.includes(hold)) row.outstanding.push(hold);
}

export function dropHold(row: PreparationRecord, hold: Hold) {
  const index = row.outstanding.indexOf(hold);
  if (index !== -1) row.outstanding.splice(index, 1);
}
