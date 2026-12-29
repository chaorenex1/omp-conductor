import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { AsyncJob } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import type { TaskPendingJobs } from '@oh-my-pi/pi-coding-agent/task/settings';
import type { SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';
import { AgentLifecycleManager } from '@oh-my-pi/pi-coding-agent/registry/agent-lifecycle';
import { AgentRegistry } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import { ContributionError, hasRestoreFence, ledgerTransaction, readLedger, recoverGroup, unfinished } from '../workspace/checkpoints.ts';
import { groupAtSyncedRevision } from '../workspace/branch-state.ts';
import { assertAttemptDrained, assertSelectionSnapshot, flushOperations, reconcileTerminalOperations } from '../collaboration/contributions.ts';
import { attemptSuperseded, confirmControlStopped, type FeedbackRecord } from '../planning/control.ts';
import type { Assignment, Board, Execution } from '../planning/model.ts';
import { assertWorkNotCancelled, beginNativeAttempt, bindAttempt, closeAttempt, currentGoalContext, executions, logicalGroup, nativeAttemptGroup, planExecution, requireActiveAttempt,
  startAttempt, type SharedAssignment } from '../planning/plan.ts';
import { reconcileNativeJobs, type NativeJobAudit } from './jobs.ts';
import { addHold, dropHold, preparationClock, Preparations, type PreparationClock, type PreparationJob,
  type WaitingPreparation } from './preparations.ts';
import { assertHealthyView, serveProvider } from '../workspace/provider.ts';
import type { ExpertRoute, NativeTask } from './route.ts';
import { consumerWake, pendingBranches } from './wakes.ts';
import { watchRealInputs, type RealScanProgress, type RealWatcher } from './real-watch.ts';
import { syncConsumers, syncGroup } from '../collaboration/sync.ts';
import { coordinatorNotices } from '../collaboration/collaboration.ts';
import { prompt } from '../resources/prompts.ts';
import { exactNativeRef, hasExpertWakePath } from './peer.ts';
import { mountWorkspace, stoppedWorkspaceTail, WorkspaceError, type Workspace, type WorkspaceStatus } from '../workspace/workspace.ts';
import type { WorkspaceSignal } from '../storage/workspace-signals.ts';
import type { WorkspaceLease, WorkspaceState, WorkspaceStore } from '../storage/workspace-store.ts';

type PreparedGroupView = {
  cwd: string; rootIdentity: string; generation: number; epoch: number;
  instance: string; pid: number; mountRoot: string; mountIdentity: string;
  head: string; syncedRev: string; targetRev: string;
};

type CleanupStage = 'stopping' | 'draining' | 'checking' | 'closing-provider' | 'clearing-provider' | 'releasing' | 'blocked' | 'released';
type CleanupBlocker = { resource: string; reason: string; next: string };

declare module '../storage/workspace-store.ts' {
  interface WorkspaceState {
    realScanProgress?: RealScanProgress & WorkspaceLease;
    cleanupProgress?: {
      goalId: string; runEpoch: number; coordinatorSession: string; updatedAt: number;
      stage: CleanupStage; completed: CleanupStage[]; blockers: CleanupBlocker[];
    };
  }
}

// Return a durable blocked result before OMP 19.8.14 abandons its 2s shutdown handler.
const shutdownBudgetMs = 1_500;
const cleanupTimedOut = Symbol('cleanup timed out');
const nativeProbeMinMs = 50;
const nativeProbeMaxMs = 500;

type SupervisionMonitor = ((board: Board) => void) & { nextDueAt?: (board: Board) => number | undefined };

interface SupervisionWake {
  initial?: true;
  board?: true;
  authority?: true;
  syncAll?: true;
  stopping?: true;
  probe?: true;
  children: Set<string>;
  terminal: Set<string>;
  sync: Set<string>;
  released: Set<string>;
}

function supervisionWake(): SupervisionWake {
  return { children: new Set(), terminal: new Set(), sync: new Set(), released: new Set() };
}

interface DispatchedChild {
  route: ExpertRoute;
  pending: WaitingPreparation;
  relay: { close(): void };
  completion: Promise<void>;
  complete(): void;
  returned?: true;
  cleanupUnverified?: true;
  transferred?: ReadonlySet<string>;
  transferGenerations?: ReadonlyMap<string, number>;
  nativeGeneration?: number;
}

type SyncWakeBinding = { key: string; version?: number; retriedRelease?: true };

interface GroupPreparation {
  provider: Workspace;
  pending: Promise<PreparedGroupView>;
  abort: AbortController;
  waiters: Set<WaitingPreparation>;
  participants: Set<WaitingPreparation>;
  stage: string;
  issued: boolean;
  done: boolean;
}

function matchesGroupMount(board: Board, groupId: string, view: PreparedGroupView) {
  const workspace = board.workspace;
  const provider = workspace?.provider;
  const group = logicalGroup(board, groupId);
  const mounted = group.view;
  return group.state !== 'discarded' && workspace?.runEpoch === view.epoch && provider?.state === 'mounted' &&
    provider.instance === view.instance && provider.pid === view.pid && provider.mountRoot === view.mountRoot &&
    provider.rootIdentity === view.mountIdentity && group.mountGeneration === view.generation &&
    mounted?.epoch === view.epoch && mounted.generation === view.generation &&
    mounted.cwd === view.cwd && mounted.rootIdentity === view.rootIdentity;
}

function preparationForRoute(board: Board, route: ExpertRoute) {
  const row = board.preparations?.find(item => item.id === route.preparationId);
  const expected = route.preparationJob;
  if (!row || row.runEpoch !== route.attempt.runEpoch || row.goalId !== board.workspace?.goalId ||
      board.workspace.runEpoch !== row.runEpoch || board.workspace.coordinator?.session !== row.parentSid ||
      board.workspace.coordinatorMember !== row.ownerId || row.parentSid !== route.parentSid || row.ownerId !== route.parent ||
      row.callId !== route.callId || row.itemIndex !== route.itemIndex || row.member !== route.member || row.role !== route.role ||
      row.group !== route.attempt.group || row.native?.id !== expected?.id ||
      row.native?.ownerId !== expected?.ownerId || row.native?.generation !== expected?.generation) {
    throw new Error('The authenticated child has no current matching preparation.');
  }
  return row;
}

export function bindPreparedExpert(board: Board, route: ExpertRoute, sid: string, at = Date.now(), monotonicAt = preparationClock.now()) {
  const row = preparationForRoute(board, route);
  if (row.admittedAt !== undefined && row.executionId && row.attemptId) {
    const active = planExecution(board, row.executionId).active;
    if (active?.sid === sid && active.attemptId === row.attemptId) return requireActiveAttempt(board, active, sid);
  }
  const view = logicalGroup(board, route.attempt.group).view;
  if (row.phase !== 'preparing' || row.stage !== 'awaiting-child' || row.cancelRequestedAt !== undefined ||
      row.native && (row.native.status !== 'running' || row.native.endTime !== undefined) ||
      board.closed || board.paused || board.control?.mode === 'stopping' || board.workspace?.recovery ||
      view?.epoch !== row.runEpoch || view.generation !== route.attempt.generation || view.cwd !== route.cwd ||
      view.rootIdentity !== route.attempt.rootIdentity ||
      attemptSuperseded(board, { id: route.attempt.id, name: row.name }, route.attempt)) {
    throw new Error('The original preparation no longer authorizes native child admission.');
  }
  const reservation = beginNativeAttempt(board, { name: row.name, member: row.member, parentSid: row.parentSid,
    parentMember: row.ownerId, role: row.role, roleSource: route.attempt.roleSource, callId: row.callId, spawnKey: String(row.itemIndex) });
  if (reservation.state !== 'reserved' || reservation.group !== route.attempt.group ||
      reservation.generation !== route.attempt.generation || reservation.authRev !== route.attempt.authRev) {
    throw new Error('The original preparation no longer matches its authorized mount.');
  }
  const started = startAttempt(board, reservation, route.cwd, route.attempt.rootIdentity!);
  if (row.native) planExecution(board, started.id).active!.nativeJob = { id: row.native.id, generation: row.native.generation };
  const attempt = bindAttempt(board, started, sid);
  row.phase = 'admitted';
  row.stage = 'admitted';
  row.waitEndedAt = row.admittedAt = at;
  if (route.preparationStarted !== undefined) row.waitMs = Math.max(row.waitMs ?? 0, monotonicAt - route.preparationStarted);
  row.progressAt = row.admittedAt;
  row.executionId = attempt.id;
  row.attemptId = attempt.attemptId;
  delete row.blocker;
  delete row.noticeAt;
  return attempt;
}

function handedOffAttempt(execution: Execution, child: DispatchedChild, attemptId: string) {
  const claim = child.route.attempt;
  const bound = execution.active?.attemptId === attemptId ? execution.active
    : execution.history.findLast(attempt => attempt.attemptId === attemptId);
  if (bound?.sid && bound.runEpoch === claim.runEpoch && bound.authRev === claim.authRev &&
    bound.generation === claim.generation && bound.group === claim.group && bound.parentSid === claim.parentSid) return bound;
}

export class WorkspaceOwner {
  provider?: Workspace;
  private mounting?: Promise<Workspace>;
  private readonly views = new Map<string, GroupPreparation>();
  private readonly children = new Map<string, DispatchedChild>();
  private closing = false;
  private watch?: { ctx: ExtensionContext; feedback?: (record: FeedbackRecord) => void; monitor?: SupervisionMonitor;
    notice?: (text: string) => void | Promise<void> };
  private unwatch?: () => void;
  private realWatcher?: RealWatcher;
  private stoppedInputs?: Promise<void>;
  private leaseLost = false;
  private stopping = false;
  private gated = false;
  private reportTimer?: ReturnType<typeof setTimeout>;
  private reportDue?: number;
  private nativeTimer?: ReturnType<typeof setTimeout>;
  private nativeDelay = nativeProbeMinMs;
  private readonly nativeWait = { sync: new Set<string>(), terminal: new Set<string>(), child: new Set<string>(), stop: new Set<string>() };
  private feedbackCursor = 0;
  private goalRevision?: number;
  private noticeCursor?: number;
  private serviceIssue?: string;
  private reconciling?: Promise<void>;
  private pulse?: Promise<void>;
  private servicing = false;
  private authorityQueued = false;
  private queuedWake?: SupervisionWake;
  private readonly consumerPasses = new Set<Promise<void>>();
  private readonly syncWakes = new Map<string, SyncWakeBinding>();
  private readonly preparations = new Set<Promise<unknown>>();
  private readonly dispatches: Preparations;
  private diagnosticIssue?: string;
  private readonly toolCalls = new Set<Promise<unknown>>();
  private readonly stop = new AbortController();
  private draining?: Promise<void>;
  private drainExpired = false;
  private shutdownDeadline?: number;
  private shutdownDbReset?: Promise<void>;
  private leaseReleased = false;
  private verifyClosedViews = false;
  private failedStart?: string;
  private providerClose?: { instance: string; completion: Promise<void> };

  constructor(readonly store: WorkspaceStore, readonly root: string, readonly lease: WorkspaceLease,
    readonly member: string, readonly parent: string, readonly approval?: string, private readonly jobMode: TaskPendingJobs = 'block',
    private readonly jobs?: NativeJobAudit, clock: PreparationClock = preparationClock) {
    this.dispatches = new Preparations(store, lease, member, clock, text => this.notice(text), error => this.preparationFault(error));
  }

  private preparationFault(error: unknown) {
    const issue = String(error);
    if (issue !== this.diagnosticIssue) this.notice(`Native preparation evidence could not be recorded: ${issue}`);
    this.diagnosticIssue = issue;
  }

  private trackPreparation<T>(work: Promise<T>) {
    this.preparations.add(work);
    const done = () => { this.preparations.delete(work); this.wakeStopping(); };
    void work.then(done, done);
    return work;
  }

  private async openProvider() {
    const instance = crypto.randomUUID();
    this.store.mutate(board => {
      if (board.workspace!.provider) throw new WorkspaceError('PROVIDER_LOST', 'The previous provider registration is unresolved.');
      board.workspace!.provider = { state: 'starting', instance };
    }, this.lease);
    let provider: Workspace;
    try {
      provider = await mountWorkspace(this.store.baseline(), this.lease.runEpoch, {
        instance,
        onSpawn: process => this.store.mutate(board => {
          const registered = board.workspace!.provider;
          if (registered?.state !== 'starting' || registered.instance !== instance || registered.pid !== undefined) {
            throw new WorkspaceError('PROVIDER_LOST', 'Provider startup no longer owns its registration.');
          }
          board.workspace!.provider = { state: 'starting', instance, ...process };
        }, this.lease),
      });
    } catch (error) {
      this.failedStart = instance;
      if (!this.drainExpired && (this.shutdownDeadline === undefined || performance.now() < this.shutdownDeadline)) {
        this.store.clearProvider(this.lease, instance, this.shutdownDeadline);
        this.failedStart = undefined;
      }
      throw error;
    }
    this.provider = provider;
    const status = this.drainExpired ? undefined : await provider.status();
    if (!status || this.drainExpired) {
      // A late mount never admitted a view. Stop its exact control channel
      // without changing the registration or lease from a finished shutdown.
      await this.closeProvider(provider, instance);
      throw new Error('The workspace owner is draining.');
    }
    this.store.mutate(board => {
      const registered = board.workspace!.provider;
      if (status.epoch !== this.lease.runEpoch || registered?.pid !== status.pid || registered.instance !== status.instance) {
        throw new WorkspaceError('PROVIDER_LOST', 'Mounted workspace does not match the registered child process.');
      }
      board.workspace!.provider = { state: 'mounted', pid: status.pid, instance: status.instance,
        identity: registered.identity, mountRoot: status.mountRoot, rootIdentity: status.rootIdentity };
    }, this.lease);
    return provider;
  }

  private assertRunning() {
    if (this.closing || this.leaseLost) throw new Error('The workspace owner is draining or no longer owns its lease.');
  }

  async runTool<T>(run: () => Promise<T>): Promise<T> {
    this.assertRunning();
    const work = run();
    this.toolCalls.add(work);
    try { return await work; }
    finally { this.toolCalls.delete(work); this.wakeStopping(); }
  }

  ensureProvider() {
    this.assertRunning();
    this.store.assertProduction(this.lease);
    this.mounting ??= this.openProvider().catch(error => {
      if (!this.provider) this.mounting = undefined;
      throw error;
    });
    return this.mounting;
  }

  observe(ctx: ExtensionContext, feedback?: (record: FeedbackRecord) => void, monitor?: SupervisionMonitor,
    notice?: (text: string) => void | Promise<void>) {
    if (this.watch || this.closing || this.leaseLost) return;
    this.watch = { ctx, feedback, monitor, notice };
    const signals = this.store.watchSignals(signal => this.workspaceChanged(signal));
    const audit = this.jobs;
    const jobs = audit ? audit.onChange(fact => {
      const member = fact.agentId;
      if (member && this.children.has(member)) this.wakeChild(member);
      for (const [id, child] of this.children) {
        if (child.transferGenerations && audit.isTransferred(fact, child.transferGenerations)) this.wakeChild(id);
      }
      this.wakeStopping();
    }) : undefined;
    const agents = AgentRegistry.global().onChange(({ ref }) => {
      if (this.children.has(ref.id)) this.wakeChild(ref.id);
    });
    this.unwatch = () => { try { signals(); } finally { try { jobs?.(); } finally { agents(); } } };
    this.goalRevision = this.store.view().goalPlan?.revision;
    if (notice) {
      try { this.noticeCursor = coordinatorNotices(this.store).nextCursor; }
      catch { /* An unavailable notice stream must not stop supervision. */ }
    }
    this.wake(pending => { pending.initial = true; pending.syncAll = true; pending.authority = true; });
  }

  private workspaceChanged(signal: WorkspaceSignal) {
    if (signal.goalId !== this.lease.goalId || signal.runEpoch < this.lease.runEpoch) return;
    if (signal.runEpoch > this.lease.runEpoch || signal.type === 'authority') {
      this.wake(pending => { pending.authority = true; });
      // A native comparison in flight must not delay revoking an unadmitted
      // waiter or aborting a real-input sample. Their authority is independent
      // of that comparison's terminal result.
      if (this.servicing && !this.authorityQueued) {
        this.authorityQueued = true;
        queueMicrotask(() => {
          this.authorityQueued = false;
          if (!this.watch || this.closing || this.leaseLost) return;
          try {
            const board = this.store.view();
            if (!this.verifyOwner(board)) return;
            this.realWatcher?.refresh(board);
            this.observeAuthority(board);
          } catch (error) { this.supervisionFault(error); }
        });
      }
    } else if (signal.type === 'sync-target') {
      this.wake(pending => { pending.syncAll = true; });
    } else if (signal.type === 'branch-available' && signal.groupId) {
      const group = signal.groupId;
      this.wake(pending => {
        pending.sync.add(group);
        pending.terminal.add(group);
        for (const [id, child] of this.children) if (child.route.attempt.group === group) pending.children.add(id);
      });
    } else if (signal.type === 'branch-terminal' && signal.groupId) {
      const group = signal.groupId;
      this.wake(pending => { pending.terminal.add(group); });
    } else if (signal.type === 'board' && (this.watch?.monitor || this.watch?.notice)) {
      this.wake(pending => { pending.board = true; });
    }
  }

  private wakeChild(member: string) {
    if (this.children.has(member)) this.wake(pending => { pending.children.add(member); });
    else this.wakeStopping();
  }

  private wakeStopping() {
    if (this.stopping) this.wake(pending => { pending.stopping = true; });
  }

  private wake(add: (pending: SupervisionWake) => void) {
    if (!this.watch || this.closing || this.leaseLost) return;
    add(this.queuedWake ??= supervisionWake());
    if (!this.pulse) this.pulse = Promise.resolve().then(async () => {
      while (!this.closing && !this.leaseLost && this.queuedWake) {
        const pending = this.queuedWake;
        this.queuedWake = undefined;
        this.servicing = true;
        try {
          await this.service(pending);
          this.serviceIssue = undefined;
        } catch (error) { this.supervisionFault(error); }
        finally { this.servicing = false; }
      }
    }).finally(() => {
      this.pulse = undefined;
      this.scheduleNativeProbe();
      if (this.queuedWake) this.wake(() => {});
    });
  }

  private stopWatching() {
    this.watch = undefined;
    this.queuedWake = undefined;
    clearTimeout(this.nativeTimer);
    clearTimeout(this.reportTimer);
    this.nativeTimer = this.reportTimer = undefined;
    this.reportDue = undefined;
    const watcher = this.realWatcher;
    this.realWatcher = undefined;
    this.stoppedInputs ??= watcher?.close();
    const detach = this.unwatch;
    this.unwatch = undefined;
    detach?.();
  }

  private supervisionFault(error: unknown) {
    const issue = String(error);
    if (issue !== this.serviceIssue) this.notice(`Workspace supervision failed: ${issue}`);
    this.serviceIssue = issue;
  }

  private verifyOwner(board: Board): boolean {
    if (this.currentOwner(board)) return true;
    this.leaseLost = true;
    this.stop.abort(new Error('Coordinator lease is not current.'));
    this.dispatches.detach(this.stop.signal.reason);
    this.stopWatching();
    return false;
  }

  private currentOwner(board: Board) {
    const workspace = board.workspace;
    return workspace?.goalId === this.lease.goalId && workspace.runEpoch === this.lease.runEpoch &&
      workspace.coordinator?.session === this.lease.session && workspace.coordinator.pid === process.pid;
  }

  private notice(text: string) {
    const handler = this.watch?.notice;
    if (handler) void Promise.resolve().then(() => { if (!this.closing && !this.leaseLost) return handler(text); }).catch(() => {});
  }

  subscribeRealInputs() {
    this.assertRunning();
    return this.realWatcher ??= watchRealInputs(this.store, this.lease, {
      ready: () => this.watch !== undefined,
      wake: () => this.wakeStopping(),
      notice: text => this.notice(text),
      progress: value => this.realProgress(value),
    });
  }

  realProgress(value: RealScanProgress) {
    if (this.closing) return;
    try { this.store.recordRealScanProgress(this.lease, { ...value, ...this.lease }); }
    catch { /* Progress cannot authorize or block real input confirmation. */ }
  }

  private observeRealInputs(board: Board) {
    if (!board.closed && board.workspace?.baselineId && this.watch) this.subscribeRealInputs();
    this.realWatcher?.refresh(board);
  }

  private observeAuthority(board: Board) {
    this.stopping = !board.closed && board.control?.mode === 'stopping';
    if (board.closed || board.delivery?.state === 'pending' || board.workspace?.recovery) return;
    this.revokePreparations(board);
    const revision = board.goalPlan?.revision;
    if (revision !== undefined && revision !== this.goalRevision) {
      this.goalRevision = revision;
      this.notice(prompt('events/goal-revision-notice', { revision: String(revision) }));
    }
    const notify = this.watch?.feedback;
    if (notify) for (const record of board.control?.feedback ?? []) {
      if (record.feedbackId <= this.feedbackCursor) continue;
      if (!record.delivered) notify(record);
      this.feedbackCursor = record.feedbackId;
    }
  }

  private async service(wake: SupervisionWake) {
    if (wake.probe) await this.probeNative(wake);
    if (this.closing || this.leaseLost) return;
    if (!wake.initial && !wake.board && !wake.authority && !wake.syncAll && !wake.stopping &&
        !wake.children.size && !wake.terminal.size && !wake.sync.size) return;
    const board = this.store.view();
    if (!this.verifyOwner(board)) return;
    if (wake.initial || wake.authority || wake.syncAll) this.observeRealInputs(board);
    if (board.delivery?.state === 'pending' || board.workspace?.recovery) {
      this.gated = true;
      for (const groups of Object.values(this.nativeWait)) groups.clear();
      this.scheduleReport();
      return;
    }
    if (this.gated) {
      this.gated = false;
      this.syncWakes.clear();
      wake.initial = wake.authority = wake.syncAll = true;
    }
    if (wake.initial || wake.authority) this.observeAuthority(board);
    if (!board.closed && this.jobs && (wake.authority || wake.children.size)) {
      this.cancelRevokedTransfers(board, wake.authority ? undefined : wake.children);
    }
    if (this.provider && !board.closed && (wake.initial || wake.terminal.size)) {
      const pending = this.nativeWait.terminal;
      if (wake.initial) pending.clear();
      else for (const group of wake.terminal) pending.delete(group);
      await reconcileTerminalOperations(this.store, this.provider, this.lease, wake.initial ? undefined : wake.terminal,
        group => pending.add(group));
    }
    if (this.closing || this.leaseLost) return;
    if (wake.initial || wake.authority || wake.children.size) {
      await this.reconcileCurrent(wake.initial || wake.authority ? undefined : wake.children, false);
    }
    if (this.closing || this.leaseLost) return;
    const ctx = this.watch?.ctx;
    if (ctx && !board.closed && (wake.authority || wake.stopping || wake.children.size ||
        this.stopping && (wake.terminal.size || wake.syncAll))) {
      await this.stopRevoked(ctx);
    }
    if (this.closing || this.leaseLost) return;
    if (board.closed) this.scheduleReport();
    else if (wake.initial || wake.board || wake.authority || wake.syncAll || wake.children.size) {
      const monitor = this.watch?.monitor;
      const latest = monitor && (wake.children.size || wake.authority) ? this.store.view() : board;
      monitor?.(latest);
      this.scheduleReport(monitor?.nextDueAt?.(latest));
      if (this.watch?.notice) {
        try {
          const { items, nextCursor } = coordinatorNotices(this.store, this.noticeCursor);
          this.noticeCursor = nextCursor;
          if (items.length) this.notice(items.map(item => `${item.groupId}: ${item.summary}`).join('\n'));
        } catch { /* The read-only notification projection does not gate sync or dispatch. */ }
      }
    }
    if (!board.closed && (wake.syncAll || wake.sync.size)) {
      void this.trackConsumerPass(this.syncBacklog(wake)).catch(error => this.supervisionFault(error));
    }
  }

  private scheduleReport(at?: number) {
    if (at === this.reportDue) return;
    clearTimeout(this.reportTimer);
    this.reportDue = at;
    this.reportTimer = undefined;
    if (at === undefined || this.closing || this.leaseLost) return;
    this.reportTimer = setTimeout(() => {
      this.reportTimer = undefined;
      this.reportDue = undefined;
      this.wake(pending => { pending.board = true; });
    }, Math.min(2_147_483_647, Math.max(1, at - Date.now())));
    this.reportTimer.unref();
  }

  private scheduleNativeProbe() {
    if (!this.watch || this.closing || this.leaseLost || !this.provider ||
        !Object.values(this.nativeWait).some(groups => groups.size)) {
      clearTimeout(this.nativeTimer);
      this.nativeTimer = undefined;
      this.nativeDelay = nativeProbeMinMs;
      return;
    }
    if (this.nativeTimer) return;
    this.nativeTimer = setTimeout(() => {
      this.nativeTimer = undefined;
      this.wake(pending => { pending.probe = true; });
    }, this.nativeDelay);
    this.nativeTimer.unref();
  }

  private async probeNative(wake: SupervisionWake) {
    const provider = this.provider;
    if (!provider || !Object.values(this.nativeWait).some(groups => groups.size)) return;
    let status: WorkspaceStatus;
    try { status = await provider.status(); }
    catch (error) {
      // Do not repeatedly query a lost provider. Durable holds remain in force.
      for (const groups of Object.values(this.nativeWait)) groups.clear();
      throw error;
    }
    if (this.closing || this.leaseLost) return;
    if (status.epoch !== this.lease.runEpoch) {
      for (const groups of Object.values(this.nativeWait)) groups.clear();
      return;
    }
    let progress = false;
    const check = (pending: Set<string>, release: (group: string) => void) => {
      for (const group of pending) {
        const view = status.views[group];
        if (view?.writableHandles && !view.ioFault) continue;
        pending.delete(group);
        if (view && !view.ioFault) { progress = true; release(group); }
      }
    };
    check(this.nativeWait.sync, group => { wake.sync.add(group); wake.released.add(group); });
    check(this.nativeWait.terminal, group => wake.terminal.add(group));
    check(this.nativeWait.child, group => {
      for (const [id, child] of this.children) if (child.route.attempt.group === group) wake.children.add(id);
    });
    check(this.nativeWait.stop, () => { wake.stopping = true; });
    this.nativeDelay = progress ? nativeProbeMinMs : Math.min(this.nativeDelay * 2, nativeProbeMaxMs);
  }

  private async syncBacklog({ syncAll, sync, released }: SupervisionWake) {
    const scope = syncAll ? undefined : sync;
    const before = consumerWake(this.store, this.lease, scope);
    const available = new Map(before?.available.map(({ groupId, version }) => [groupId, version]));
    const run = new Map<string, SyncWakeBinding>();
    for (const [group, key] of before?.keys ?? []) {
      const last = this.syncWakes.get(group);
      const version = available.get(group);
      if (last?.key !== key || released.has(group) || version !== undefined && version > (last?.version ?? 0)) {
        const request = { key, version, retriedRelease: last?.key === key ? last.retriedRelease : undefined };
        this.syncWakes.set(group, request);
        run.set(group, request);
      }
    }
    const waiting = this.nativeWait.sync;
    for (const group of scope ?? this.syncWakes.keys()) if (!before?.keys.has(group)) {
      this.syncWakes.delete(group);
      waiting.delete(group);
    }
    if (!run.size) return;
    const groups = new Set(run.keys());
    const provider = this.provider;
    await syncConsumers(this.store, provider, { lease: this.lease, waitForSafePoint: false, groups });
    if (this.closing || this.leaseLost) return;
    const after = consumerWake(this.store, this.lease, groups);
    for (const [group, request] of run) {
      if (this.syncWakes.get(group) !== request) continue;
      waiting.delete(group);
      if (!after?.keys.has(group)) this.syncWakes.delete(group);
    }
    if (!provider || this.provider !== provider || !after) return;
    const pending = after.waiting.filter(({ groupId }) => this.syncWakes.get(groupId) === run.get(groupId));
    if (!pending.length) return;
    const status = await provider.status();
    if (this.closing || this.leaseLost || this.provider !== provider || status.epoch !== this.lease.runEpoch) return;
    for (const { groupId } of pending) {
      const last = run.get(groupId)!;
      if (this.syncWakes.get(groupId) !== last) continue;
      const view = status.views[groupId];
      if (view?.writableHandles && !view.ioFault) waiting.add(groupId);
      else if (view && !view.ioFault && !last.retriedRelease) {
        // A writer might have closed just before the first sample for this binding.
        last.retriedRelease = true;
        this.wake(event => { event.sync.add(groupId); event.released.add(groupId); });
      }
    }
  }

  private trackConsumerPass(pass: Promise<void>) {
    this.consumerPasses.add(pass);
    const done = () => {
      this.consumerPasses.delete(pass);
      this.scheduleNativeProbe();
      this.wakeStopping();
    };
    void pass.then(done, done);
    return pass;
  }

  private syncConsumerViews(): Promise<void> {
    if (this.closing || this.leaseLost) return Promise.resolve();
    return this.trackConsumerPass(syncConsumers(this.store, this.provider, { lease: this.lease, waitForSafePoint: false }));
  }

  private cancelTransferred(attempt: Assignment, transferred: ReadonlySet<string>) {
    const audit = this.jobs!;
    const calls = this.store.read((board, db) =>
      unfinished(ledgerTransaction(board, db, attempt.group!), attempt.attemptId)
        .filter(call => call.phase === 'held' && call.attempt.sid === attempt.sid && call.job));
    for (const call of calls) {
      const known = call.job!;
      // The task result identifies transferred IDs; the original ledger window proves which job generation wrote.
      const evidence = audit.operationEvidence(call.callId, { ...known,
        ids: known.ids.filter(id => known.generations?.[id] !== undefined) }, { transferred });
      for (const id of evidence.ids) {
        const job = audit.manager.getJob(id);
        if (job?.status === 'running' && job.ownerId === this.member && evidence.generations?.[id] === job.generation) {
          const filter = { ownerId: this.member, conductorGeneration: job.generation };
          audit.manager.cancel(id, filter);
        }
      }
    }
  }

  private cancelRevokedTransfers(board: Board, members?: ReadonlySet<string>) {
    for (const [member, child] of this.children) {
      if (members && !members.has(member) || !child.transferred) continue;
      const row = preparationForRoute(board, child.route);
      if (!row.executionId || !row.attemptId) continue;
      const execution = planExecution(board, row.executionId);
      const bound = handedOffAttempt(execution, child, row.attemptId);
      if (!bound || board.control?.mode !== 'stopping' && !attemptSuperseded(board, execution, bound)) continue;
      this.store.assertLease(this.lease);
      this.cancelTransferred(bound, child.transferred);
    }
  }

  private revokePreparations(board: Board) {
    for (const row of board.preparations ?? []) {
      const pending = this.dispatches.get(row.id);
      if (!pending || row.admittedAt !== undefined || row.cancelRequestedAt !== undefined ||
          board.control?.mode !== 'stopping' && (!pending.claim || !attemptSuperseded(board, {
            id: pending.claim.id, name: row.name,
          }, pending.claim))) continue;
      const native = row.native;
      if (native && this.requestJobCancellation(native)) {
        const filter = { ownerId: this.member, conductorGeneration: native.generation };
        this.jobs?.manager.cancel(native.id, filter);
      } else this.cancelPreparation(pending);
    }
  }

  private async stopRevoked(ctx: ExtensionContext) {
    const jobs = this.jobs;
    this.store.assertLease(this.lease);
    const before = this.store.view();
    if (before.closed || before.delivery?.state === 'pending' || before.workspace?.recovery ||
        before.control?.mode !== 'stopping' && !executions(before).some(execution =>
          execution.active && this.children.has(execution.active.member) && attemptSuperseded(before, execution, execution.active))) {
      this.nativeWait.stop.clear();
      return;
    }
    const status = await this.provider?.status();
    if (this.closing) return;
    const current = this.store.view();
    if (!this.currentOwner(current) || current.closed || current.delivery?.state === 'pending' || current.workspace?.recovery) return;
    const stopping = current.control?.mode === 'stopping';
    this.nativeWait.stop.clear();
    for (const [member, child] of this.children) {
      const row = preparationForRoute(current, child.route);
      if (!row.executionId || !row.attemptId || row.cancelRequestedAt !== undefined) continue;
      const execution = planExecution(current, row.executionId);
      const active = execution.active;
      if (active?.attemptId !== row.attemptId || current.publicationPending?.sourceGroup === active.group ||
          (!stopping && !attemptSuperseded(current, execution, active))) continue;
      const native = row.native;
      const job = native && jobs?.manager.getJob(native.id);
      const mayCancel = job?.status === 'running' && job.generation === native?.generation;
      const ref = this.childRef(child, active);
      if (!mayCancel && !ref) continue;
      const view = status?.views[active.group!];
      if (view?.writableHandles && !view.ioFault) this.nativeWait.stop.add(active.group!);
      if (!view || view.writableHandles || view.ioFault) continue;
      try { assertAttemptDrained(this.store, active); }
      catch (error) {
        if (error instanceof ContributionError && error.code === 'WRITERS_PENDING') continue;
        throw error;
      }
      if (mayCancel) {
        if (this.requestJobCancellation(job!)) {
          const filter = { ownerId: this.member, conductorGeneration: job!.generation };
          jobs?.manager.cancel(job!.id, filter);
        }
      } else if (ref) {
        this.cancelPreparation(child.pending);
        await AgentLifecycleManager.global().release(member, ref, { tombstone: true });
      }
    }
    if (!stopping || current.publicationPending || this.children.size || this.preparations.size || this.consumerPasses.size ||
        this.dispatches.size || this.realWatcher?.busy ||
        jobs?.manager.getAllJobs({ ownerId: this.member }).some(job => job.endTime === undefined) ||
        ctx.getAsyncJobSnapshot()?.running.length || this.toolCalls.size || pendingBranches(this.store)) return;
    for (const [group, view] of Object.entries(status?.views ?? {})) {
      if (view.writableHandles && !view.ioFault) this.nativeWait.stop.add(group);
    }
    if (Object.values(status?.views ?? {}).some(view => view.writableHandles || view.ioFault)) return;
    this.store.mutate(state => {
      if (state.control?.mode === 'stopping' && !state.publicationPending) confirmControlStopped(state);
    }, this.lease);
  }

  private async getView(provider: Workspace, group: string, pending: WaitingPreparation, signal: AbortSignal): Promise<PreparedGroupView> {
    signal.throwIfAborted();
    let work = this.views.get(group);
    while (work?.abort.signal.aborted && !work.issued) {
      const previous = work;
      // Only a positively withdrawn, not-yet-issued operation permits a new
      // request to prepare the same group once the old promise has really left.
      await this.wait(previous.pending.catch(error => {
        if (error !== previous.abort.signal.reason) throw error;
      }), signal);
      signal.throwIfAborted();
      work = this.views.get(group);
    }
    if (work && work.provider !== provider) {
      throw new ContributionError('STALE_WORKSPACE', 'Another native provider already owns this group preparation.');
    }
    if (!work) {
      this.observeRealInputs(this.store.view());
      const dispatch = { provider, abort: new AbortController(), waiters: new Set<WaitingPreparation>(), participants: new Set<WaitingPreparation>(),
        stage: 'restore:checking-inputs', issued: false, done: false };
      let restoreToken: string | undefined;
      const advance = (stage: string) => {
        if (stage === 'opening') dispatch.issued = true;
        dispatch.stage = stage === 'syncing-view' || stage === 'verifying-view' ? stage : `restore:${stage}`;
        for (const waiter of dispatch.waiters) {
          try { this.dispatches.advance(waiter, row => { row.stage = dispatch.stage; }); }
          catch (error) { this.preparationFault(error); }
        }
      };
      const restored = (async () => {
        await this.realWatcher?.flush(dispatch.abort.signal);
        dispatch.abort.signal.throwIfAborted();
        this.stop.signal.throwIfAborted();
        advance('checking-provider');
        return recoverGroup(this.store, provider, group, {
          signal: dispatch.abort.signal, progress: advance, onReservation: token => { restoreToken = token; },
        });
      })().then(async mounted => {
        dispatch.abort.signal.throwIfAborted();
        this.stop.signal.throwIfAborted();
        if (!dispatch.waiters.size) throw new Error('All waiters withdrew before group synchronization.');
        const before = this.store.view();
        const branch = logicalGroup(before, group);
        let targetRev = before.workspace!.head!;
        let head = branch.head;
        let syncedRev = branch.syncedRev;
        if (!groupAtSyncedRevision(branch, targetRev, this.lease.runEpoch)) {
          advance('syncing-view');
          const result = await syncGroup(this.store, provider, group, { lease: this.lease, signal: this.stop.signal });
          if (result.status === 'pending') throw new ContributionError(result.reason ?? 'SYNC_PENDING',
            'The restored branch cannot yet apply its latest inputs.', result);
          targetRev = result.targetRev;
          head = result.appliedRev;
          syncedRev = result.head;
        }
        this.stop.signal.throwIfAborted();
        if (!dispatch.waiters.size) throw new Error('All waiters withdrew before group admission.');
        advance('verifying-view');
        const status = await provider.status();
        const native = status.views[group];
        assertHealthyView(status, group);
        if (status.epoch !== this.lease.runEpoch || !native || native.cwd !== mounted.cwd || native.rootIdentity !== mounted.rootIdentity ||
            (native.reservation && !native.reservation.released)) {
          throw new ContributionError('STALE_WORKSPACE', 'The provider changed before group admission.');
        }
        return { ...mounted, generation: native.generation, epoch: status.epoch, instance: status.instance, pid: status.pid,
          mountRoot: status.mountRoot, mountIdentity: status.rootIdentity, targetRev, head, syncedRev };
      }).finally(() => {
        dispatch.done = true;
        if (this.views.get(group) === work) this.views.delete(group);
        const token = restoreToken;
        let ownsCheckpoint = token !== undefined;
        if (token) {
          try { ownsCheckpoint = this.store.read((_board, db) => hasRestoreFence(db, this.lease, group, token)); }
          catch (error) { this.preparationFault(error); }
        }
        for (const waiter of dispatch.participants) {
          try {
            if (ownsCheckpoint) this.dispatches.setHold(waiter, 'checkpoint', true);
            this.dispatches.setHold(waiter, 'group-restore', false);
          } catch (error) { this.preparationFault(error); }
        }
        dispatch.participants.clear();
      });
      work = Object.assign(dispatch, { pending: this.trackPreparation(restored) });
      this.views.set(group, work);
    }
    const current = work;
    try {
      this.dispatches.advance(pending, row => { addHold(row, 'group-restore'); row.stage = current.stage; });
    } catch (error) {
      if (!current.issued && !current.waiters.size) current.abort.abort(error);
      throw error;
    }
    current.waiters.add(pending);
    current.participants.add(pending);
    const detach = () => {
      if (current.waiters.delete(pending) && !current.done && !current.issued && !current.waiters.size) {
        current.abort.abort(new Error('All waiters withdrew before the group view open was issued.'));
      }
    };
    signal.addEventListener('abort', detach, { once: true });
    try { return await this.wait(current.pending, signal); }
    finally { detach(); signal.removeEventListener('abort', detach); }
  }

  private startPreparationProvider(pending: WaitingPreparation) {
    try {
      return this.trackPreparation(this.ensureProvider().finally(() => {
        try { this.dispatches.setHold(pending, 'provider-startup', false); }
        catch (error) { this.preparationFault(error); }
      }));
    } catch (error) {
      this.dispatches.setHold(pending, 'provider-startup', false);
      throw error;
    }
  }

  private async wait<T>(work: Promise<T>, signal: AbortSignal) {
    signal.throwIfAborted();
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try { return await Promise.race([work, cancelled.promise]); }
    finally { signal.removeEventListener('abort', abort); }
  }

  private forget(child: DispatchedChild) {
    if (this.children.get(child.route.member) !== child) return;
    child.relay.close();
    this.children.delete(child.route.member);
    this.dispatches.startCleaning(child.pending, 'child');
    this.wakeStopping();
  }

  private childRef(child: DispatchedChild, bound: Assignment) {
    if (!bound.sid || !bound.cwd) return;
    const ref = exactNativeRef(bound.member, bound.sid, bound.cwd, this.member, child.nativeGeneration);
    if (ref) child.nativeGeneration = ref.generation;
    return ref;
  }

  private finish(child: DispatchedChild, result: SingleResult | undefined, invoked: boolean, cleanupError?: unknown) {
    if (this.children.get(child.route.member) !== child || child.returned || result && result.id !== child.route.member) return;
    child.returned = true;
    if (cleanupError !== undefined) {
      child.cleanupUnverified = true;
      try {
        this.dispatches.startCleaning(child.pending, undefined,
          `The native executor could not verify deferred cleanup: ${String(cleanupError).slice(0, 300)}`);
      } catch (error) { this.preparationFault(error); }
      finally { child.complete(); this.wakeChild(child.route.member); }
      return;
    }
    if (result?.handedOffJobs?.length) {
      const generations = new Map<string, number>();
      child.transferred = new Set(result.handedOffJobs.map(job => {
        if ('generation' in job && typeof job.generation === 'number') generations.set(job.id, job.generation);
        return job.id;
      }));
      child.transferGenerations = generations;
    }
    try {
      const transferred = child.transferred;
      if (transferred) this.dispatches.update(child.pending, row => {
        row.transfers = Array.from(transferred, id => ({ id, generation: child.transferGenerations?.get(id) }));
        addHold(row, 'transferred-jobs');
      });
      const row = preparationForRoute(this.store.view(), child.route);
      if (!row.attemptId) {
        this.dispatches.startCleaning(child.pending, undefined, invoked ?
          'The original native executor returned without an authenticated child admission.' : 'The native executor did not enter the workspace.');
        this.forget(child);
      } else if (child.pending.row.cancelRequestedAt !== undefined) {
        this.dispatches.startCleaning(child.pending, undefined);
      }
    } catch (error) { this.preparationFault(error); }
    finally { child.complete(); this.wakeChild(child.route.member); }
  }

  reconcile() {
    if (this.watch || this.closing || this.leaseLost) return this.reconciling ?? Promise.resolve();
    return this.reconcileCurrent();
  }

  private reconcileCurrent(members?: ReadonlySet<string>, terminal = true) {
    if (!this.provider || !terminal && !this.children.size || this.leaseLost) return Promise.resolve();
    this.reconciling ??= this.reconcileChildren(this.provider, members, terminal).finally(() => {
      this.reconciling = undefined;
    });
    return this.reconciling;
  }

  private async reconcileChildren(provider: Workspace, members?: ReadonlySet<string>, terminal = true) {
    const failures: unknown[] = [];
    if (terminal) try {
      this.nativeWait.terminal.clear();
      const board = this.store.view();
      if (!board.closed && board.delivery?.state !== 'pending') await reconcileTerminalOperations(this.store, provider, this.lease,
        undefined, group => this.nativeWait.terminal.add(group));
    } catch (error) {
      if (!this.closing) throw error;
      failures.push(error);
    }
    const selected = members ? Array.from(members, member => [member, this.children.get(member)] as const) : this.children;
    for (const [member, child] of selected) {
      if (this.drainExpired) break;
      if (!child) continue;
      try { await this.reconcileChild(provider, member, child); }
      catch (error) {
        if (!this.closing) throw error;
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Workspace attempt reconciliation could not be verified.');
  }

  private async reconcileChild(provider: Workspace, member: string, child: DispatchedChild) {
    const board = this.store.view();
    const row = preparationForRoute(board, child.route);
    if (!child.returned || child.cleanupUnverified ||
        row.native && (row.native.status === 'running' || row.native.endTime === undefined) ||
        row.cancelledJob && (row.cancelledJob.status === 'running' || row.cancelledJob.endTime === undefined)) return;
    const { executionId, attemptId } = row;
    if (!executionId || !attemptId) { this.forget(child); return; }
    const execution = planExecution(board, executionId);
    const active = execution.active?.attemptId === attemptId ? execution.active : undefined;
    const attempt = active ? requireActiveAttempt(board, active, active.sid!) : handedOffAttempt(execution, child, attemptId);
    if (!attempt) throw new Error('The authenticated child attempt is missing from its execution.');
    const ref = this.childRef(child, attempt);
    // An idle or parked expert keeps its duty only while OMP can wake this
    // exact native generation. Adoption alone does not prove it can resume.
    const retiring = !active || this.closing || row.cancelRequestedAt !== undefined || attemptSuperseded(board, execution, active) || !ref || !hasExpertWakePath(ref);
    if (retiring && row.phase === 'admitted') this.dispatches.startCleaning(child.pending, undefined);
    if (!retiring && !child.transferred) return;
    const running = ref?.status === 'running' && AgentRegistry.global().isRunning(ref);
    if (running && retiring && (active || !this.closing && !board.closed ||
        board.publicationPending?.sourceGroup === attempt.group)) return;
    this.nativeWait.child.delete(attempt.group!);
    try {
      if (retiring) {
        const live = (await provider.status()).views[attempt.group!];
        if (!live) return;
        this.dispatches.setHold(child.pending, 'writable-handles', Boolean(live.writableHandles));
        if (live.writableHandles && !live.ioFault) this.nativeWait.child.add(attempt.group!);
        if (live.writableHandles || live.ioFault) return;
      }
      if (!board.closed) {
        if (this.jobs) await reconcileNativeJobs(this.store, provider, attempt, this.jobs, { transferred: child.transferred });
        if (this.drainExpired) return;
        if (!this.store.view().closed) await flushOperations(this.store, provider, attempt);
      }
      if (this.drainExpired) return;
      // A final delivery may archive the board before a kept-alive native
      // ref is released. Retire only its host resources, not its board.
      if (this.store.view().closed && this.store.read((current, db) =>
        unfinished(ledgerTransaction(current, db, attempt.group!), attemptId).length > 0)) return;
      const status = await provider.status();
      assertHealthyView(status, attempt.group!);
      const live = status.views[attempt.group!];
      if (!live) return;
      this.dispatches.setHold(child.pending, 'writable-handles', Boolean(live.writableHandles));
      if (live.writableHandles) this.nativeWait.child.add(attempt.group!);
      if (live.writableHandles || running && this.store.view().publicationPending?.sourceGroup === attempt.group) return;
      if (child.transferred) for (const id of child.transferred) {
        const generation = child.transferGenerations?.get(id);
        if (generation === undefined || !this.jobs?.settledGeneration(id, generation)) return;
      }
      if (child.transferred && this.store.read((current, db) =>
        unfinished(ledgerTransaction(current, db, attempt.group!), attemptId).length > 0)) return;
      child.transferred = undefined;
      child.transferGenerations = undefined;
      this.dispatches.setHold(child.pending, 'transferred-jobs', false);
      if (!retiring || this.drainExpired) return;
      if (ref) {
        await AgentLifecycleManager.global().release(member, ref);
        if (AgentRegistry.global().get(member) === ref || this.drainExpired) return;
      }
      if (active) this.store.mutate(current => {
        // Recovery needs the live issuer identity, not a live native child.
        if (planExecution(current, executionId).active?.attemptId === attemptId &&
            !current.publicationPending?.issuedAttemptIds?.includes(attemptId)) {
          closeAttempt(current, attempt, 'missing-handoff');
        }
      }, this.lease);
      this.forget(child);
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === 'WRITERS_PENDING') this.nativeWait.child.add(attempt.group!);
      if ((error instanceof ContributionError || error instanceof WorkspaceError) &&
          ['WRITERS_PENDING', 'WORKSPACE_BUSY', 'WORKSPACE_IO_FAULT', 'AUDIT_UNKNOWN', 'PROVIDER_LOST'].includes(error.code)) return;
      throw error;
    }
  }

  requestExpert(task: NativeTask): string {
    this.assertRunning();
    this.store.assertProduction(this.lease);
    const { name, member, role, roleSource, callId, itemIndex } = task;
    const claim = beginNativeAttempt(this.store.view(), { name, member, parentSid: this.lease.session, parentMember: this.member,
      role, roleSource, callId, spawnKey: String(itemIndex) });
    return this.dispatches.request(task, true, task.reportPreparation, claim).id;
  }

  observeExpertJob(requestId: string, job: AsyncJob | undefined) {
    const pending = this.dispatches.get(requestId);
    if (!pending || !pending.row.outstanding.includes('registration')) return;
    if (!job) {
      this.dispatches.startCleaning(pending, 'registration', 'OMP rejected the original task job registration.');
      return;
    }
    const { id, ownerId, generation, status, endTime } = job;
    if (!this.jobs || ownerId !== this.member || job.type !== 'task' || job.agentId !== pending.row.member ||
        job.toolCallId !== pending.row.callId) {
      throw new Error('The native job does not match the original authenticated task request.');
    }
    const native: PreparationJob = { id, ownerId, generation, status, endTime };
    const observe = (current: PreparationJob) => {
      try {
        if (current.status === 'cancelled' && pending.row.cancelRequestedAt === undefined && current.endTime === undefined) {
          this.cancelPreparation(pending);
        }
        if (current.endTime !== undefined && current.status !== 'running') this.dispatches.terminal(pending, current);
        else if (pending.row.native?.status !== current.status) this.dispatches.update(pending, row => { row.native = current; });
      } catch (error) { this.preparationFault(error); }
      finally { this.wakeChild(pending.row.member); }
    };
    pending.detach = this.jobs.watchTask(job, ({ id, ownerId, generation, status, endTime }) => {
      observe({ id, ownerId, generation, status, endTime });
    });
    this.dispatches.advance(pending, row => {
      if (row.cancelRequestedAt === undefined) {
        row.phase = 'preparing';
        row.stage = 'queued';
      }
      row.native = native;
      dropHold(row, 'registration');
      addHold(row, 'native-job');
    });
    if (pending.row.cancelRequestedAt !== undefined && this.requestJobCancellation(job)) {
      const filter = { ownerId: this.member, conductorGeneration: generation };
      this.jobs.manager.cancel(id, filter);
    }
    // The Worker may receive notification after OMP acknowledges the terminal
    // row. Await its original generation independently of the render/event row.
    this.trackPreparation(this.jobs.taskSettlement(job).then(result => {
      if (result) observe(result);
      else if (pending.row.native?.endTime === undefined) {
        this.dispatches.startCleaning(pending, undefined, 'The original native job terminal result could not be verified.');
      }
    }).catch(error => this.preparationFault(error)));
  }

  private cancelPreparation(pending: WaitingPreparation, job?: PreparationJob) {
    this.dispatches.cancel(pending, new Error(`Native preparation ${pending.id} was cancelled.`), job);
  }

  requestJobCancellation(identity: Pick<AsyncJob, 'id' | 'generation' | 'ownerId' | 'agentId'>): boolean {
    this.store.assertLease(this.lease);
    const job = this.jobs?.manager.getJob(identity.id);
    if (!job || job.type !== 'task' || job.ownerId !== this.member || job.ownerId !== identity.ownerId ||
        job.generation !== identity.generation || job.status !== 'running' || job.endTime !== undefined) return false;
    for (const pending of this.dispatches.values()) {
      const native = pending.row.native;
      if (native?.id === job.id && native.generation === job.generation && job.toolCallId === pending.row.callId &&
          job.agentId === pending.row.member) {
        this.cancelPreparation(pending);
        return true;
      }
    }
    // A later native turn is not the original spawn. Require the still
    // admitted child and its exact authenticated registry generation.
    const child = job.agentId && this.children.get(job.agentId);
    if (!child) return false;
    const board = this.store.view();
    const row = preparationForRoute(board, child.route);
    const attempt = row.executionId && planExecution(board, row.executionId).active;
    const ref = attempt && attempt.attemptId === row.attemptId ? this.childRef(child, attempt) : undefined;
    if (!ref || job.toolCallId !== `conductor-wake:${ref.generation}` ||
        row.cancelledJob && (row.cancelledJob.id !== job.id || row.cancelledJob.generation !== job.generation)) return false;
    if (!row.cancelledJob) {
      this.cancelPreparation(child.pending, { id: job.id, ownerId: this.member, generation: job.generation, status: job.status });
      this.trackPreparation(this.jobs!.taskSettlement(job).then(result => {
        if (result) this.dispatches.terminal(child.pending, result);
      }).catch(error => this.preparationFault(error)).finally(() => this.wakeChild(child.route.member)));
    }
    return true;
  }

  private assertPreparation(pending: WaitingPreparation) {
    this.assertRunning();
    pending.abort.signal.throwIfAborted();
    const native = pending.row.native;
    if (!native) return;
    const job = this.jobs?.manager.getJob(native.id);
    if (job?.ownerId !== native.ownerId || job.generation !== native.generation || job.agentId !== pending.row.member ||
        job.toolCallId !== pending.row.callId || job.status !== 'running' || job.endTime !== undefined) {
      throw new Error('The original native job is no longer running under its authenticated generation.');
    }
  }

  async prepareExpert(task: NativeTask) {
    const { member, name, role, roleSource, callId, itemIndex, signal } = task;
    this.assertRunning();
    const pending = task.requestId ? this.dispatches.get(task.requestId) : this.dispatches.request(task, false, task.reportPreparation);
    if (!pending || pending.started || pending.row.member !== member || pending.row.callId !== callId ||
        pending.row.itemIndex !== itemIndex || pending.row.name !== name || pending.row.role !== role ||
        pending.row.outstanding.includes('registration')) throw new Error('The native task no longer belongs to its original request.');
    pending.started = true;
    const cancel = () => {
      if (this.dispatches.get(pending.id)) {
        try { this.cancelPreparation(pending); }
        catch (error) {
          pending.abort.abort(error);
          this.preparationFault(error);
        }
      }
    };
    const preparation = Promise.withResolvers<void>();
    this.trackPreparation(preparation.promise);
    try {
      this.dispatches.setHold(pending, 'waiter', true);
      if (signal?.aborted) cancel();
      else if (signal) {
        signal.addEventListener('abort', cancel, { once: true });
        const detach = pending.detach;
        pending.detach = () => { signal.removeEventListener('abort', cancel); detach?.(); };
      }
      this.assertPreparation(pending);
      this.store.assertProduction(this.lease);
      this.store.assertTarget(this.lease);
      const spawnKey = String(itemIndex);
      const group = this.store.mutate(board => {
        if (executions(board).some(({ spawn }) => spawn?.parentSid === this.lease.session && spawn.callId === callId && spawn.key === spawnKey)) {
          throw new Error('The native spawn was already used.');
        }
        return nativeAttemptGroup(board, name).groupId;
      }, this.lease);
      // This reservation is a private launch claim. The board only creates
      // the execution and attempt in bindPreparedExpert, in the actual child.
      const current = this.store.view();
      const attempt = pending.claim ??= beginNativeAttempt(current, { name, member, parentSid: this.lease.session, parentMember: this.member,
        role, roleSource, callId, spawnKey });
      if (attempt.group !== group || attemptSuperseded(current, { id: attempt.id, name }, attempt)) {
        throw new Error('The original task no longer matches current goal authorization or its group.');
      }
      this.dispatches.advance(pending, row => {
        row.phase = 'preparing';
        row.group = group;
        row.stage = 'provider-startup';
        addHold(row, 'provider-startup');
      });
      const waiting = pending.abort.signal;
      const provider = await this.wait(this.startPreparationProvider(pending), waiting);
      this.assertPreparation(pending);
      const view = await this.getView(provider, group, pending, waiting);
      this.assertPreparation(pending);
      this.store.assertTarget(this.lease);
      const board = this.store.view();
      const branch = logicalGroup(board, group);
      if (this.children.has(member) || !matchesGroupMount(board, group, view) || board.workspace!.head !== view.targetRev ||
          branch.head !== view.head || branch.syncedRev !== view.syncedRev || attemptSuperseded(board, { id: attempt.id, name }, attempt)) {
        throw new Error('The original workspace request or its verified mount changed.');
      }
      attempt.generation = view.generation;
      attempt.cwd = view.cwd;
      attempt.rootIdentity = view.rootIdentity;
      const route: ExpertRoute = { kind: 'expert', member, parent: this.member, parentSid: this.lease.session,
        parentCwd: this.root, role, cwd: view.cwd, attempt, goalContext: currentGoalContext(board), provider: '',
        jobMode: this.jobMode, callId, itemIndex, preparationId: pending.id, preparationJob: pending.row.native, preparationStarted: pending.requested };
      const readRoute = () => {
        this.store.assertLease(this.lease);
        const current = this.store.view();
        const row = preparationForRoute(current, route);
        if (!matchesGroupMount(current, group, view)) throw new Error('The provider relay no longer owns this workspace.');
        return { current, row };
      };
      const validate = (op: string) => {
        const { current, row } = readRoute();
        if (!row.attemptId || !row.executionId) {
          this.assertPreparation(pending);
          if (op === 'status' && row.phase === 'preparing' && row.stage === 'awaiting-child' && row.cancelRequestedAt === undefined) return;
        } else if (!current.closed && current.delivery?.state !== 'pending' && !current.workspace?.recovery) {
          const active = planExecution(current, row.executionId).active;
          if (active?.attemptId === row.attemptId && active.sid) {
            requireActiveAttempt(current, active, active.sid);
            return;
          }
        }
        throw new Error('This provider operation has no authenticated expert attempt.');
      };
      const relay = serveProvider(provider, group, validate, () => this.wake(pending => {
        pending.children.add(member);
        pending.terminal.add(group);
      }), () => this.syncConsumerViews().finally(() => this.wake(pending => { pending.syncAll = true; })), (id, changes) => {
          const { row } = readRoute();
          if (!row.attemptId) throw new Error('The provider snapshot has no authenticated expert attempt.');
          assertSelectionSnapshot(this.store, group, row.attemptId, id, changes);
        }, () => {
          const { current, row } = readRoute();
          if (!row.executionId || !row.attemptId ||
              !handedOffAttempt(planExecution(current, row.executionId), child, row.attemptId)) {
            throw new Error('The provider notification does not belong to an admitted attempt.');
          }
        }, async ({ intent, paths, namespaces }, signal) => {
          const { current, row } = readRoute();
          const attempt = row.executionId && planExecution(current, row.executionId).active;
          if (!attempt || !attempt.sid || attempt.attemptId !== row.attemptId ||
              intent.kind !== 'contribution' || intent.actorSid !== attempt.sid) {
            throw new WorkspaceError('STALE_WORKSPACE', 'The real input request does not belong to an admitted handoff.');
          }
          try {
            const claim = requireActiveAttempt(current, attempt, intent.actorSid, true);
            assertWorkNotCancelled(current, claim);
            if (this.store.receipt(intent, intent.attemptId, intent.opKey)?.state !== 'pending') {
              throw new WorkspaceError('STALE_WORKSPACE', 'The real input request has no pending handoff intent.');
            }
            return await this.subscribeRealInputs().sample({ paths, namespaces, signal, expert: { attempt: claim, intent } });
          } catch (error) {
            if (error instanceof ContributionError) throw new WorkspaceError(error.code, error.message);
            throw error;
          }
        });
      const completion = Promise.withResolvers<void>();
      const child: DispatchedChild = { route, pending, relay, completion: completion.promise, complete: completion.resolve };
      try {
        this.dispatches.advance(pending, row => { row.stage = 'awaiting-child'; addHold(row, 'child'); });
      } catch (error) { relay.close(); throw error; }
      this.children.set(member, child);
      route.provider = relay.capability;
      return { route, terminal: (result: SingleResult | undefined, invoked: boolean, error?: unknown) =>
        this.finish(child, result, invoked, error), revalidate: () => {
        this.assertPreparation(pending);
        this.store.assertProduction(this.lease);
        const { current, row } = readRoute();
        if (current.paused || current.control?.mode === 'stopping' || row.phase !== 'preparing' || row.stage !== 'awaiting-child' ||
            row.cancelRequestedAt !== undefined || logicalGroup(current, group).state === 'discarded' ||
            attemptSuperseded(current, { id: attempt.id, name }, attempt)) {
          throw new Error('The workspace or group changed before native execution.');
        }
        route.goalContext = currentGoalContext(current);
      } };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.dispatches.startCleaning(pending, undefined, pending.abort.signal.aborted ? undefined : reason.slice(0, 400));
      throw error;
    } finally {
      try { this.dispatches.setHold(pending, 'waiter', false); }
      finally { preparation.resolve(); this.wakeStopping(); }
    }
  }

  drain(ctx: ExtensionContext) {
    this.closing = true;
    return this.draining ??= this.shutdown(ctx).catch(error => {
      if (!this.leaseReleased) this.draining = undefined;
      throw error;
    });
  }

  private pendingStoreWork() {
    return [this.shutdownDbReset, this.mounting, this.pulse, this.reconciling, this.providerClose?.completion, this.stoppedInputs,
      ...this.consumerPasses, ...this.preparations, ...this.toolCalls, ...[...this.children.values()].map(child => child.completion)]
      .filter(work => work !== undefined);
  }

  closeStore() {
    const pending = this.pendingStoreWork();
    // An already issued operation may still verify its result under the old
    // lease after the shutdown deadline. It must not use a closed connection.
    if (pending.length) void Promise.allSettled(pending).then(() => this.store.close());
    else this.store.close();
  }

  private closeProvider(provider: Workspace, instance: string) {
    if (!this.providerClose) {
      const completion = Promise.resolve().then(() => provider.close()).catch(error => {
        this.providerClose = undefined;
        throw error;
      });
      this.providerClose = { instance, completion };
    }
    return this.providerClose.completion;
  }

  private async waitForNativeWriters(provider: Workspace, registered: WorkspaceState['provider'], deadline: number,
    observe: (status: WorkspaceStatus) => void, groups?: ReadonlySet<string>) {
    let delay = nativeProbeMinMs;
    while (!this.drainExpired && performance.now() < deadline) {
      const status = await provider.status();
      if (this.drainExpired || performance.now() >= deadline) break;
      if (!registered || registered.instance !== status.instance || status.epoch !== this.lease.runEpoch ||
          registered.pid !== undefined && registered.pid !== status.pid ||
          registered.state === 'mounted' && (registered.rootIdentity !== status.rootIdentity || registered.mountRoot !== status.mountRoot)) {
        throw new Error('Provider identity changed.');
      }
      observe(status);
      const views = groups ? [...groups].map(group => status.views[group]) : Object.values(status.views);
      if (!views.some(view => view?.writableHandles) || views.some(view => view?.ioFault)) return status;
      await Bun.sleep(Math.min(delay, Math.max(0, deadline - performance.now())));
      delay = Math.min(delay * 2, nativeProbeMaxMs);
    }
    throw cleanupTimedOut;
  }

  private async reconcileDrainingChildren(deadline: number, observe: (status: WorkspaceStatus) => void) {
    await this.reconcileCurrent();
    const provider = this.provider;
    const groups = new Set([...this.nativeWait.child, ...this.nativeWait.terminal]);
    if (!provider || !groups.size || this.drainExpired) return;
    const registered = this.store.view().workspace?.provider;
    await this.waitForNativeWriters(provider, registered, deadline, observe, groups);
    if (!this.drainExpired) await this.reconcileCurrent();
  }

  private async shutdown(ctx: ExtensionContext) {
    const blockers = new Map<string, CleanupBlocker>();
    const completed: CleanupStage[] = [];
    const settleNext = 'Let the original work finish, then inspect /reconcile status.';
    const verifyNext = 'Inspect /reconcile status; reconcile only after the recorded owners stop.';
    const block = (resource: string, reason: string, next = verifyNext) => {
      blockers.set(resource, { resource, reason, next });
    };
    let endShutdownChecks: (() => void) | undefined;
    const report = (stage: CleanupStage) => {
      if (!endShutdownChecks) return false;
      // Each active-stage report contains the full evidence so far. A blocked
      // report only explains a failure; it cannot replace the release evidence.
      if (stage !== 'blocked') blockers.delete('diagnostics');
      try {
        const { goalId, runEpoch, session: coordinatorSession } = this.lease;
        this.store.recordCleanupProgress(this.lease, {
          goalId, runEpoch, coordinatorSession, updatedAt: Date.now(), stage, completed, blockers: [...blockers.values()],
        });
        return true;
      } catch {
        block('diagnostics', 'Could not save shutdown evidence for this coordinator.');
        return false;
      }
    };
    const attempt = (resource: string, reason: string, run: () => void) => {
      try { run(); } catch { block(resource, reason); }
    };

    this.drainExpired = false;
    const deadline = this.shutdownDeadline = performance.now() + shutdownBudgetMs;
    const expired = Promise.withResolvers<never>();
    const timer = setTimeout(() => { this.drainExpired = true; expired.reject(cleanupTimedOut); }, shutdownBudgetMs);
    const settle = async (resource: string, reason: string, run: () => Promise<unknown>) => {
      try {
        if (this.drainExpired ||= performance.now() >= deadline) throw cleanupTimedOut;
        await Promise.race([run(), expired.promise]);
        if (this.drainExpired ||= performance.now() >= deadline) throw cleanupTimedOut;
        return true;
      } catch (error) {
        block(resource, error === cleanupTimedOut ? `${reason} Shutdown verification timed out.` : reason, settleNext);
        return false;
      }
    };

    const manager = this.jobs?.manager;
    const owner = { ownerId: this.member };
    let jobsFrozen = false;
    let auditDetached = false;
    const nativeObservation: { latest?: WorkspaceStatus } = {};
    const recordNativeStatus = (status: WorkspaceStatus) => { nativeObservation.latest = status; };
    const detachAudit = () => {
      auditDetached = true;
      attempt('native-job-audit', 'The native job audit subscription could not be removed.', () => this.jobs?.close());
    };
    try {
      attempt('database', 'Could not establish bounded shutdown database access.', () => { endShutdownChecks = this.store.beginShutdownChecks(); });
      report('stopping');
      this.stop.abort();
      attempt('preparations', 'Outstanding waiters could not be revoked for shutdown.', () => {
        const board = this.store.view();
        for (const row of board.preparations ?? []) {
          const waiter = this.dispatches.get(row.id);
          if (!waiter) continue;
          waiter.stopTimer?.();
          if (row.admittedAt === undefined && row.cancelRequestedAt === undefined) this.cancelPreparation(waiter);
        }
      });
      attempt('supervision-listeners', 'A supervision subscription could not be removed.', () => this.stopWatching());
      const stoppedRealInputs = this.stoppedInputs;
      completed.push('stopping');

      if (!endShutdownChecks) throw new Error('Shutdown database access is unverified.');
      report('draining');
      attempt('native-job-cancellation', 'An owned native job could not be asked to stop.', () => {
        if (!manager) return;
        this.store.assertLease(this.lease);
        const pending = this.store.view().publicationPending;
        if (!pending && !this.children.size) {
          // Includes foreground-backed jobs omitted from the visible job list.
          manager.cancelAll(owner);
          return;
        }
        for (const job of manager.getAllJobs(owner)) {
          const current = manager.getJob(job.id);
          if (current?.status !== 'running' || current.generation !== job.generation || current.ownerId !== this.member) continue;
          const child = job.agentId ? this.children.get(job.agentId) : undefined;
          // Do not interrupt a source task to revoke an already issued write.
          if (job.type === 'task' && pending && (!child || child.route.attempt.group === pending.sourceGroup)) continue;
          if (job.type === 'task') this.requestJobCancellation(current);
          attempt('native-job-cancellation', 'An owned native job could not be asked to stop.', () => {
            const filter = { ...owner, conductorGeneration: job.generation };
            manager.cancel(job.id, filter);
          });
        }
      });

      const [prepared, settledCalls, settledJobs, settledRealInputs] = await Promise.all([
        settle('preparations', 'A provider startup or expert preparation has not settled.', () =>
          Promise.allSettled([this.mounting, ...this.preparations])),
        settle('workspace-calls', 'A workspace tool or background sync has not settled.', () =>
          Promise.allSettled([this.pulse, this.reconciling, ...this.consumerPasses, ...this.toolCalls])),
        settle('native-jobs', 'Native jobs or their writing processes have not stopped.', async () => {
          if (manager && !await manager.waitForOwnerJobs(this.member, { timeoutMs: Math.max(0, deadline - performance.now()) })) {
            throw cleanupTimedOut;
          }
        }),
        settle('real-input-watcher', 'The real input watcher or a running sample has not stopped.', async () => stoppedRealInputs),
      ]);
      let reconciled = await settle('attempts', 'Could not verify native attempt and operation cleanup or writable handle release.', () =>
        this.reconcileDrainingChildren(deadline, recordNativeStatus));
      const callbacks = [...this.children.values()].filter(child => !child.returned);
      if (callbacks.length) {
        const terminals = await settle('native-terminals', 'Native executor cleanup has not reached its terminal callback.', () =>
          Promise.all(callbacks.map(child => child.completion)));
        const again = terminals && await settle('attempts', 'Could not verify native attempt and operation cleanup or writable handle release.', () =>
          this.reconcileDrainingChildren(deadline, recordNativeStatus));
        reconciled &&= again;
      }
      if (prepared && settledCalls && settledJobs && settledRealInputs && reconciled && !this.drainExpired) completed.push('draining');

      report('checking');
      let safe = prepared && settledCalls && settledJobs && settledRealInputs && reconciled && !this.drainExpired;
      let publicationPending = false;
      const check = (resource: string, reason: string, verify: () => boolean, next = verifyNext) => {
        let verified = false;
        try { verified = verify(); } catch { /* The resource is unverified. */ }
        if (!verified) { safe = false; block(resource, reason, next); }
      };
      check('native-jobs', 'Native jobs or their cleanup still own this session.', () => {
        if (ctx.getAsyncJobSnapshot()?.running.length) return false;
        manager?.freezeProjectJobs(this.member);
        jobsFrozen = !!manager;
        return true;
      }, settleNext);
      check('preparation-evidence', 'Native preparation evidence remains unverified.', () => {
        if (this.diagnosticIssue) return false;
        for (const waiter of this.dispatches.values()) {
          const { id, member, native, outstanding } = waiter.row;
          block(`preparation:${id}`, `${member}${native ? ` (job ${native.id}, generation ${native.generation})` : ''} still has ${
            outstanding.length ? outstanding.join(', ') : 'an unverified request outcome'}.`, settleNext);
        }
        return this.dispatches.size === 0;
      }, settleNext);
      check('attempts', 'A native child or its attempt has not been retired.', () => {
        this.store.assertLease(this.lease);
        const board = this.store.view();
        publicationPending = !!board.publicationPending;
        const issuers = board.publicationPending?.issuedAttemptIds;
        return !this.children.size && !executions(board).some(execution =>
          execution.active && !issuers?.includes(execution.active.attemptId));
      }, settleNext);
      check('checkpoint', 'A workspace operation or checkpoint fence remains unresolved.', () => !pendingBranches(this.store, true));
      check('branch-reservations', 'Workspace write reservations are still active.', () => {
        this.store.assertNoShutdownReservations(this.lease);
        return true;
      }, settleNext);
      if (safe) {
        const provider = this.provider;
        const registered = this.store.view().workspace?.provider;
        completed.push('checking');
        if (provider) {
          this.verifyClosedViews ||= registered?.pid !== undefined;
          report('closing-provider');
          let instance = this.providerClose?.instance;
          if (!instance) {
            await settle('provider', 'Could not verify the current native provider identity and handles.', async () => {
              const status = await this.waitForNativeWriters(provider, registered, deadline, recordNativeStatus);
              if (Object.values(status.views).some(view => view.ioFault)) {
                block('provider', 'A workspace I/O fault prevents a verified close.');
              } else instance = status.instance;
            });
          }
          const verifiedInstance = instance;
          if (verifiedInstance && await settle('provider', 'The native provider did not confirm a clean unmount and exit.', () => {
            this.store.assertLease(this.lease);
            if (this.store.view().workspace?.provider?.instance !== verifiedInstance) throw new Error('Provider identity changed.');
            return this.closeProvider(provider, verifiedInstance);
          })) {
            completed.push('closing-provider');
            report('clearing-provider');
            attempt('provider-registration', 'Could not clear the matching stopped provider registration.', () => {
              this.store.clearProvider(this.lease, verifiedInstance, deadline);
              this.provider = undefined;
              this.providerClose = undefined;
              this.mounting = undefined;
              completed.push('clearing-provider');
            });
          }
        } else if (!registered) {
          completed.push('closing-provider', 'clearing-provider');
        } else if (registered.state === 'starting' && registered.instance === this.failedStart) {
          report('clearing-provider');
          attempt('provider-registration', 'The failed startup process has not been verified stopped.', () => {
            this.store.clearProvider(this.lease, registered.instance, deadline);
            this.failedStart = undefined;
            completed.push('closing-provider', 'clearing-provider');
          });
        } else block('provider-registration', 'A registered provider has no verified close acknowledgement.');
      }
      if (this.verifyClosedViews && completed.includes('clearing-provider')) {
        check('checkpoint', 'The native tail does not match the database-confirmed checkpoint.', () =>
          this.store.read((board, db) => {
            const { root, baselineId } = board.workspace!;
            if (!baselineId) return false;
            return (board.groups ?? []).every(group => {
              if (group.state === 'discarded' || group.view?.epoch !== this.lease.runEpoch) return true;
              const state = readLedger(board, db, group.groupId)?.state;
              const checkpoint = state?.checkpoint;
              const tail = stoppedWorkspaceTail(root, baselineId, group.groupId);
              return !state?.issue && !!checkpoint && !!tail && !tail.dirty && tail.id === checkpoint.id &&
                tail.seq === checkpoint.seq && tail.generation === group.mountGeneration && checkpoint.generation === group.mountGeneration;
            });
          }));
      }
      if (!this.dispatches.size) detachAudit();
      if (publicationPending) block('publication', 'The original publication still owns its recovery protection.');
      if (this.drainExpired ||= performance.now() >= deadline) {
        block('lease', 'Shutdown verification timed out; the coordinator lease remains protected.');
      } else if (safe && completed.includes('clearing-provider') && !publicationPending && report('releasing')) {
        attempt('lease', 'The coordinator lease could not be verified and released.', () => {
          this.store.releaseCoordinator(this.lease, deadline);
          this.leaseReleased = true;
        });
      } else {
        block('lease', 'The coordinator lease is retained because shutdown is not fully verified.');
      }
    } catch {
      block('lease', 'Shutdown verification could not finish; the coordinator lease remains protected.');
    } finally {
      clearTimeout(timer);
      // A late or failed probe cannot erase the last identity-verified count.
      const writers = Object.entries(nativeObservation.latest?.views ?? {}).flatMap(([group, view]) =>
        view.writableHandles ? [`${group}: ${view.writableHandles}`] : []);
      if (writers.length) {
        block('writable-handles', `Writable handles were still open at the last verified native sample (${writers.join(', ')}).`,
          'Close the writing processes or handles, then inspect /reconcile status.');
      }
      if (!auditDetached) {
        const pending = this.pendingStoreWork();
        if (pending.length) void Promise.allSettled(pending).then(() => this.jobs?.close());
        else detachAudit();
      }
      if (jobsFrozen) {
        attempt('native-job-fence', 'Could not retire the owner-scoped native job fence.', () => manager!.thawProjectJobs(this.member));
      }
      if (!this.leaseReleased) report('blocked');
      if (endShutdownChecks) {
        const pending = this.pendingStoreWork();
        if (pending.length) {
          const resetting = Promise.allSettled(pending).then(endShutdownChecks).finally(() => {
            if (this.shutdownDbReset === resetting) this.shutdownDbReset = undefined;
          });
          this.shutdownDbReset = resetting;
        } else endShutdownChecks();
      }
    }
    if (blockers.size) throw new Error([...blockers.values()].map(({ reason, next }) => `${reason} ${next}`).join(' '));
  }
}