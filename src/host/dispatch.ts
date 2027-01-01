import { join } from 'node:path';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { AsyncJob } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import type { SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';
import { AgentLifecycleManager } from '@oh-my-pi/pi-coding-agent/registry/agent-lifecycle';
import { AgentRegistry } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import { attemptSuperseded, canConfirmControlStopped, confirmControlStopped, type FeedbackRecord } from '../planning/control.ts';
import type { Assignment, Board, Execution } from '../planning/model.ts';
import { mainBranchId } from '../planning/names.ts';
import { assertWorkNotCancelled, beginNativeAttempt, bindAttempt, closeAttempt, currentGoalContext, ensureMainBranch, executions,
  logicalGroup, planExecution, requireActiveAttempt, reserveNativeBranch, startAttempt } from '../planning/plan.ts';
import { prompt } from '../resources/prompts.ts';
import { prepareGitDeltaGrant } from '../storage/git-protection.ts';
import type { WorkspaceSignal } from '../storage/workspace-signals.ts';
import type { WorkspaceLease, WorkspaceState, WorkspaceStore } from '../storage/workspace-store.ts';
import { protectSavedBranch, pushBranch } from '../workspace/branch-state.ts';
import { checkpointBranch, ContributionError, hasRestoreFence, readLedger, recoverGroup } from '../workspace/checkpoints.ts';
import type { RealScanProgress } from '../workspace/background.ts';
import { assertHealthyView, serveProvider } from '../workspace/provider.ts';
import { mountWorkspace, nativeWorkspaceGroup, stoppedWorkspaceTail, WorkspaceError, type Workspace, type WorkspaceStatus } from '../workspace/workspace.ts';
import type { NativeJobAudit } from './jobs.ts';
import { exactNativeRef, hasExpertWakePath } from './peer.ts';
import { addHold, dropHold, preparationClock, Preparations, type PreparationClock, type PreparationJob, type WaitingPreparation } from './preparations.ts';
import type { ExpertRoute, NativeTask } from './route.ts';
import { pendingBranches } from './wakes.ts';

type MountedView = { cwd: string; rootIdentity: string; generation: number };
type PreparedView = MountedView & { instance: string; pid: number; mountRoot: string; mountIdentity: string; epoch: number };
type CleanupStage = 'stopping' | 'draining' | 'checking' | 'closing-provider' | 'clearing-provider' | 'releasing' | 'blocked' | 'released';
type CleanupBlocker = { resource: string; reason: string; next: string; code?: string };

declare module '../storage/workspace-store.ts' {
  interface WorkspaceState {
    /** Read-only metadata retained for legacy workspaces. */
    realScanProgress?: RealScanProgress & WorkspaceLease;
    cleanupProgress?: {
      goalId: string; runEpoch: number; coordinatorSession: string; updatedAt: number;
      stage: CleanupStage; completed: CleanupStage[]; blockers: CleanupBlocker[];
    };
  }
}

// Report a durable blocked result before OMP abandons its shutdown handler.
const shutdownBudgetMs = 1_500;
const cleanupTimedOut = Symbol('cleanup timed out');
type Wake = { authority?: true; stop?: true; children: Set<string> };

interface Child {
  route: ExpertRoute;
  pending: WaitingPreparation;
  relay: { close(): void };
  completion: Promise<void>;
  complete(): void;
  returned?: true;
  cleanupUnverified?: true;
  transfers?: Map<string, number | undefined>;
  nativeGeneration?: number;
}

function providerMatches(registration: WorkspaceState['provider'], status: WorkspaceStatus, epoch: number) {
  return registration?.state === 'mounted' && status.epoch === epoch && registration.instance === status.instance &&
    registration.pid === status.pid && registration.mountRoot === status.mountRoot && registration.rootIdentity === status.rootIdentity;
}

function matchesMount(board: Board, groupId: string, view: PreparedView) {
  const ws = board.workspace;
  const provider = ws?.provider;
  const group = logicalGroup(board, groupId);
  const mounted = group.view;
  return group.state !== 'discarded' && ws?.runEpoch === view.epoch && provider?.state === 'mounted' &&
    provider.instance === view.instance && provider.pid === view.pid && provider.mountRoot === view.mountRoot &&
    provider.rootIdentity === view.mountIdentity && group.mountGeneration === view.generation &&
    mounted?.epoch === view.epoch && mounted.generation === view.generation && mounted.cwd === view.cwd && mounted.rootIdentity === view.rootIdentity;
}

function preparationForRoute(board: Board, route: ExpertRoute) {
  // A streamed run can be admitted before OMP creates its job. The original
  // preparation ID binds that run; only its owner can attach the job later.
  const expected = route.preparationJob;
  const attempt = route.attempt;
  const row = board.preparations?.find(item => item.id === route.preparationId);
  const ws = board.workspace;
  if (!row || row.goalId !== route.teamId || ws?.goalId !== row.goalId || ws.runEpoch !== row.runEpoch || row.runEpoch !== attempt.runEpoch ||
      ws.coordinator?.session !== row.parentSid || ws.coordinatorMember !== row.ownerId || row.parentSid !== route.parentSid ||
      row.ownerId !== route.parent || row.callId !== route.callId || row.itemIndex !== route.itemIndex || row.member !== route.member ||
      row.role !== route.role || row.group !== attempt.group || row.plannedExecutionId !== attempt.id || row.plannedAttemptId !== attempt.attemptId ||
      ((!route.speculative || expected) && (row.native?.id !== expected?.id || row.native?.ownerId !== expected?.ownerId ||
        row.native?.generation !== expected?.generation))) {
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
      view.rootIdentity !== route.attempt.rootIdentity || attemptSuperseded(board, { id: route.attempt.id, name: row.name }, route.attempt)) {
    throw new Error('The original preparation no longer authorizes native child admission.');
  }
  const reservation = beginNativeAttempt(board, { name: row.name, member: row.member, parentSid: row.parentSid,
    parentMember: row.ownerId, role: row.role, roleSource: route.attempt.roleSource, callId: row.callId, spawnKey: String(row.itemIndex) }, route.attempt);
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

function childAttempt(execution: Execution, child: Child, attemptId: string) {
  const claim = child.route.attempt;
  const bound = execution.active?.attemptId === attemptId ? execution.active : execution.history.findLast(attempt => attempt.attemptId === attemptId);
  if (bound?.sid && bound.runEpoch === claim.runEpoch && bound.authRev === claim.authRev && bound.generation === claim.generation &&
      bound.group === claim.group && bound.parentSid === claim.parentSid) return bound;
}

function wait<T>(work: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  return Promise.race([work, cancelled.promise]).finally(() => signal.removeEventListener('abort', abort));
}

export class WorkspaceOwner {
  provider?: Workspace;
  private mounting?: Promise<Workspace>;
  private mainMount?: Promise<MountedView>;
  private readonly children = new Map<string, Child>();
  private readonly dispatches: Preparations;
  private readonly preparations = new Set<Promise<unknown>>();
  private readonly toolCalls = new Set<Promise<unknown>>();
  private readonly stop = new AbortController();
  private watch?: { ctx: ExtensionContext; feedback?: (record: FeedbackRecord) => void;
    notice?: (text: string) => void | Promise<void> };
  private detachWatch?: () => void;
  private detachWriters?: () => void;
  private queuedWake?: Wake;
  private pulse?: Promise<void>;
  private reconciling?: Promise<void>;
  private feedbackCursor = 0;
  private goalRevision?: number;
  private diagnosticIssue?: string;
  private serviceIssue?: string;
  private closing = false;
  private lost = false;
  private stopping = false;
  private draining?: Promise<void>;
  private shutdownDeadline?: number;
  private shutdownReset?: Promise<void>;
  private drainExpired = false;
  private leaseReleased = false;
  private verifyClosedViews = false;
  private failedStart?: string;
  private providerClose?: { instance: string; completion: Promise<void> };

  constructor(readonly store: WorkspaceStore, readonly root: string, readonly lease: WorkspaceLease,
    readonly member: string, readonly parent: string, private readonly jobs?: NativeJobAudit, clock: PreparationClock = preparationClock) {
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

  private assertRunning() {
    if (this.closing || this.lost) throw new Error('The workspace owner is draining or no longer owns its lease.');
    try { this.store.assertLease(this.lease); }
    catch (error) { throw new Error('The workspace owner no longer owns its lease.', { cause: error }); }
  }

  async runTool<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.assertRunning();
    const work = run(this.stop.signal);
    this.toolCalls.add(work);
    try { return await work; }
    finally { this.toolCalls.delete(work); this.wakeStopping(); }
  }

  private setProvider(provider: Workspace) {
    this.provider = provider;
    this.detachWriters = provider.onWritersReleased?.(({ groupId, generation }) => {
      this.wake(wake => {
        for (const [member, { route }] of this.children) {
          if (route.attempt.group === groupId && route.attempt.generation === generation) wake.children.add(member);
        }
        if (this.stopping) wake.stop = true;
      });
    });
  }

  /** Attach the already registered provider after binding the coordinator session. */
  attachProvider(provider: Workspace) {
    this.assertRunning();
    if (this.mounting || this.provider) throw new Error('This workspace owner already has a provider.');
    this.setProvider(provider);
    this.mounting = Promise.resolve(provider);
  }

  private async openProvider(signal: AbortSignal) {
    let startup: AbortSignal | undefined;
    if (process.platform === 'win32') {
      startup = signal === this.stop.signal ? signal : AbortSignal.any([signal, this.stop.signal]);
      startup.throwIfAborted();
    }
    const instance = crypto.randomUUID();
    const { teamId, goalId, gitProtection } = this.store.mutate(board => {
      const workspace = board.workspace!;
      if (workspace.provider) throw new WorkspaceError('PROVIDER_LOST', 'The previous provider registration is unresolved.');
      workspace.provider = { state: 'starting', instance };
      return { teamId: workspace.nativeScope, goalId: workspace.goalId, gitProtection: workspace.gitProtection };
    }, this.lease);
    let provider: Workspace;
    try {
      const baseline = this.store.baseline();
      const gitDeltaGrant = prepareGitDeltaGrant(baseline, goalId, gitProtection);
      this.store.assertProduction(this.lease);
      provider = await mountWorkspace(baseline, this.lease.runEpoch, { instance, teamId, gitDeltaGrant, signal: startup,
        onSpawn: child => this.store.mutate(board => {
          const registered = board.workspace!.provider;
          if (registered?.state !== 'starting' || registered.instance !== instance || registered.pid !== undefined) {
            throw new WorkspaceError('PROVIDER_LOST', 'Provider startup no longer owns its registration.');
          }
          board.workspace!.provider = { state: 'starting', instance, ...child };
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
    this.setProvider(provider);
    try {
      const status = await provider.status();
      startup?.throwIfAborted();
      if (this.drainExpired) throw new Error('The workspace owner is draining.');
      this.store.mutate(board => {
        const registered = board.workspace!.provider;
        if (status.epoch !== this.lease.runEpoch || registered?.pid !== status.pid || registered.instance !== status.instance) {
          throw new WorkspaceError('PROVIDER_LOST', 'Mounted workspace does not match the registered child process.');
        }
        board.workspace!.provider = { state: 'mounted', pid: status.pid, instance, identity: registered.identity,
          mountRoot: status.mountRoot, rootIdentity: status.rootIdentity };
      }, this.lease);
      return provider;
    } catch (error) {
      // A late mount has admitted no view. Close this exact channel, not a replacement.
      await this.closeProvider(provider, instance);
      throw error;
    }
  }

  ensureProvider(signal = this.stop.signal) {
    this.assertRunning();
    this.store.assertProduction(this.lease);
    this.mounting ??= this.openProvider(signal).catch(error => {
      if (!this.provider) this.mounting = undefined;
      throw error;
    });
    return this.mounting;
  }

  private beginView(provider: Workspace, groupId: string, waiting: AbortSignal, pending?: WaitingPreparation) {
    waiting.throwIfAborted();
    this.stop.signal.throwIfAborted();
    let issued = false;
    let token: string | undefined;
    const abort = new AbortController();
    const withdraw = () => {
      if (issued) return;
      // recoverGroup coalesces simultaneous opens. A departing member cannot cancel a peer's mount.
      if (pending && !this.stop.signal.aborted) {
        for (const other of this.dispatches.values()) {
          if (other !== pending && other.row.group === groupId && !other.abort.signal.aborted) return;
        }
      }
      abort.abort(waiting.reason ?? this.stop.signal.reason);
    };
    waiting.addEventListener('abort', withdraw, { once: true });
    this.stop.signal.addEventListener('abort', withdraw, { once: true });
    if (pending) this.dispatches.advance(pending, row => { addHold(row, 'group-restore'); row.stage = 'restore:checking-provider'; });
    return this.trackPreparation(recoverGroup(this.store, provider, groupId, {
      signal: abort.signal, onReservation: value => { token = value; }, progress: stage => {
        if (stage === 'opening') issued = true;
        if (pending && !waiting.aborted) this.dispatches.advance(pending, row => { row.stage = `restore:${stage}`; });
      },
    }).then(async mounted => {
      if (pending && !waiting.aborted) this.dispatches.advance(pending, row => { row.stage = 'verifying-view'; });
      const status = await provider.status();
      const live = status.views[groupId];
      assertHealthyView(status, groupId);
      const board = this.store.view();
      if (!live || !providerMatches(board.workspace?.provider, status, this.lease.runEpoch) || live.cwd !== mounted.cwd ||
          live.rootIdentity !== mounted.rootIdentity || (live.reservation && !live.reservation.released)) {
        throw new WorkspaceError('STALE_WORKSPACE', 'The native provider changed before branch admission.');
      }
      const view = { ...mounted, generation: live.generation, epoch: status.epoch, instance: status.instance, pid: status.pid,
        mountRoot: status.mountRoot, mountIdentity: status.rootIdentity };
      this.store.assertLease(this.lease);
      if (!matchesMount(board, groupId, view)) throw new WorkspaceError('STALE_WORKSPACE', 'The branch lost its verified mount.');
      return view;
    }).finally(() => {
      waiting.removeEventListener('abort', withdraw);
      this.stop.signal.removeEventListener('abort', withdraw);
      if (!pending) return;
      try {
        if (token && this.store.read((_board, db) => hasRestoreFence(db, this.lease, groupId, token!))) {
          this.dispatches.setHold(pending, 'checkpoint', true);
        }
        this.dispatches.setHold(pending, 'group-restore', false);
      } catch (error) { this.preparationFault(error); }
    }));
  }

  /** The dispatcher must return this actual mounted root, never the real project directory. */
  async prepareCoordinator(signal: AbortSignal = this.stop.signal): Promise<MountedView> {
    this.assertRunning();
    signal.throwIfAborted();
    if (!this.mainMount) {
      const main = this.store.mutate(ensureMainBranch, this.lease);
      this.mainMount = this.trackPreparation(this.ensureProvider(signal).then(provider => this.beginView(provider, main.groupId, signal)))
        .catch(error => { this.mainMount = undefined; throw error; });
    }
    const view = await wait(this.mainMount, signal);
    this.assertRunning();
    return { cwd: view.cwd, rootIdentity: view.rootIdentity, generation: view.generation };
  }

  observe(ctx: ExtensionContext, feedback?: (record: FeedbackRecord) => void,
    notice?: (text: string) => void | Promise<void>) {
    if (this.watch || this.closing || this.lost) return;
    this.watch = { ctx, feedback, notice };
    const signals = this.store.watchSignals(signal => this.workspaceChanged(signal));
    const jobs = this.jobs?.onChange(fact => {
      this.wake(wake => {
        if (fact.agentId && this.children.has(fact.agentId)) wake.children.add(fact.agentId);
        for (const [member, child] of this.children) if (child.transfers?.get(fact.id) === fact.generation) wake.children.add(member);
        if (this.stopping) wake.stop = true;
      });
    });
    const agents = AgentRegistry.global().onChange(({ ref }) => this.wakeChild(ref.id));
    this.detachWatch = () => { try { signals(); } finally { try { jobs?.(); } finally { agents(); } } };
    this.goalRevision = this.store.view().goalPlan?.revision;
    this.wake(wake => { wake.authority = true; });
  }

  private workspaceChanged(signal: WorkspaceSignal) {
    if (signal.goalId !== this.lease.goalId || signal.runEpoch < this.lease.runEpoch) return;
    if (signal.runEpoch > this.lease.runEpoch || signal.type === 'authority') this.wake(wake => { wake.authority = true; });
  }

  private wakeChild(member: string) {
    if (this.children.has(member)) this.wake(wake => { wake.children.add(member); });
    else this.wakeStopping();
  }

  private wakeStopping() {
    if (this.stopping) this.wake(wake => { wake.stop = true; });
  }

  private wake(add: (wake: Wake) => void) {
    if (!this.watch || this.closing || this.lost) return;
    add(this.queuedWake ??= { children: new Set() });
    this.pulse ??= Promise.resolve().then(async () => {
      while (this.watch && !this.closing && this.queuedWake) {
        const wake = this.queuedWake;
        this.queuedWake = undefined;
        try { await this.service(wake); this.serviceIssue = undefined; }
        catch (error) {
          const issue = String(error);
          if (issue !== this.serviceIssue) this.notice(`Workspace supervision failed: ${issue}`);
          this.serviceIssue = issue;
        }
      }
    }).finally(() => { this.pulse = undefined; if (this.queuedWake) this.wake(() => {}); });
  }

  private stopWatching() {
    this.watch = undefined;
    this.queuedWake = undefined;
    const watch = this.detachWatch;
    const writers = this.detachWriters;
    this.detachWatch = this.detachWriters = undefined;
    try { watch?.(); } finally { writers?.(); }
  }

  private currentOwner(board: Board) {
    const ws = board.workspace;
    return ws?.goalId === this.lease.goalId && ws.runEpoch === this.lease.runEpoch && ws.coordinator?.session === this.lease.session &&
      ws.coordinator.pid === process.pid;
  }

  private notice(text: string) {
    const notify = this.watch?.notice;
    if (notify) void Promise.resolve().then(() => { if (!this.closing && !this.lost) return notify(text); }).catch(() => {});
  }

  private async service(wake: Wake) {
    if (!wake.authority && !wake.stop && !wake.children.size) return;
    const board = this.store.view();
    if (!this.currentOwner(board)) {
      this.lost = true;
      this.stop.abort(new Error('Coordinator lease is not current.'));
      this.dispatches.detach(this.stop.signal.reason);
      this.stopWatching();
      return;
    }
    if (board.workspace?.recovery) return;
    if (wake.authority) {
      this.stopping = !board.closed && board.control?.mode === 'stopping';
      this.revokePreparations(board);
      await this.stopRevoked(board);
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
    if (this.closing || this.lost) return;
    if (wake.authority || wake.children.size) await this.reconcileCurrent(wake.authority ? undefined : wake.children);
    if (this.closing || this.lost) return;
    if (this.stopping && (wake.authority || wake.stop || wake.children.size)) await this.confirmStopped();
  }

  private revokePreparations(board: Board) {
    for (const row of board.preparations ?? []) {
      const pending = this.dispatches.get(row.id);
      if (!pending || row.admittedAt !== undefined || row.cancelRequestedAt !== undefined) continue;
      const claim = pending.claim;
      if (!board.closed && !board.paused && !this.stopping && (!claim || !attemptSuperseded(board, { id: claim.id, name: row.name }, claim))) continue;
      if (row.native && this.requestJobCancellation(row.native)) this.cancelNative(row.native);
      else this.cancelPreparation(pending);
    }
  }

  private cancelNative(native: Pick<PreparationJob, 'id' | 'generation'>) {
    const manager = this.jobs?.manager;
    const job = manager?.getJob(native.id);
    if (manager && job?.status === 'running' && job.ownerId === this.member && job.generation === native.generation) {
      const filter = { ownerId: this.member, conductorGeneration: job.generation };
      manager.cancel(job.id, filter);
    }
  }

  private async stopRevoked(board: Board) {
    if (board.closed) return;
    for (const child of this.children.values()) {
      const row = preparationForRoute(board, child.route);
      if (!row.attemptId || !row.executionId) continue;
      const execution = planExecution(board, row.executionId);
      const active = execution.active;
      if (!this.stopping && (!active || !attemptSuperseded(board, execution, active))) continue;
      for (const [id, generation] of child.transfers ?? []) if (generation !== undefined) this.cancelNative({ id, generation });
      if (!active || row.cancelRequestedAt !== undefined) continue;
      const ref = this.childRef(child, active);
      const job = row.native && this.jobs?.manager.getJob(row.native.id);
      if (job && job.generation === row.native?.generation && this.requestJobCancellation(job)) this.cancelNative(job);
      else if (ref) {
        const later = this.jobs?.manager.getAllJobs({ ownerId: this.member }).find(job => job.type === 'task' && job.agentId === active.member &&
          job.toolCallId === `conductor-wake:${ref.generation}` && job.status === 'running');
        if (later && this.requestJobCancellation(later)) this.cancelNative(later);
        else {
          this.cancelPreparation(child.pending);
          await AgentLifecycleManager.global().release(active.member, ref, { tombstone: true });
        }
      }
    }
    if (this.stopping) for (const job of this.jobs?.manager.getAllJobs({ ownerId: this.member }) ?? []) {
      // Non-task jobs can be real writers too; stop the exact owned process, never attribute its edits.
      if (job.type !== 'task') this.cancelNative(job);
    }
  }

  private async confirmStopped() {
    if (this.children.size || this.preparations.size || this.dispatches.size || this.toolCalls.size ||
        this.jobs?.manager.getAllJobs({ ownerId: this.member }).some(job => job.endTime === undefined) ||
        this.watch?.ctx.getAsyncJobSnapshot()?.running.length || pendingBranches(this.store)) return;
    const provider = this.provider;
    if (provider) {
      const status = await provider.status();
      if (!providerMatches(this.store.view().workspace?.provider, status, this.lease.runEpoch) ||
          Object.values(status.views).some(view => view.writableHandles || view.ioFault)) return;
      await this.checkpointViews(provider, status);
    }
    if (this.closing) return;
    this.store.mutate(board => {
      if (canConfirmControlStopped(board)) confirmControlStopped(board);
    }, this.lease);
  }

  private forget(child: Child) {
    if (this.children.get(child.route.member) !== child) return;
    child.relay.close();
    this.children.delete(child.route.member);
    this.dispatches.startCleaning(child.pending, 'child');
    this.wakeStopping();
  }

  private childRef(child: Child, bound: Assignment) {
    if (!bound.sid || !bound.cwd) return;
    const ref = exactNativeRef(bound.member, bound.sid, bound.cwd, this.member, child.nativeGeneration);
    if (ref) child.nativeGeneration = ref.generation;
    return ref;
  }

  private finish(child: Child, result: SingleResult | undefined, invoked: boolean, cleanupError?: unknown) {
    if (this.children.get(child.route.member) !== child || child.returned || result && result.id !== child.route.member) return;
    child.returned = true;
    try {
      if (cleanupError !== undefined) {
        child.cleanupUnverified = true;
        this.dispatches.startCleaning(child.pending, undefined,
          `The native executor could not verify deferred cleanup: ${String(cleanupError).slice(0, 300)}`);
        return;
      }
      if (result?.handedOffJobs?.length) child.transfers = new Map(result.handedOffJobs.map(job =>
        [job.id, 'generation' in job && typeof job.generation === 'number' ? job.generation : undefined]));
      if (child.transfers) this.dispatches.update(child.pending, row => {
        row.transfers = Array.from(child.transfers!, ([id, generation]) => ({ id, generation }));
        addHold(row, 'transferred-jobs');
      });
      const row = preparationForRoute(this.store.view(), child.route);
      if (!row.attemptId && !child.transfers) {
        this.dispatches.startCleaning(child.pending, undefined, invoked ?
          'The original native executor returned without an authenticated child admission.' : 'The native executor did not enter the workspace.');
        this.forget(child);
      } else if (row.cancelRequestedAt !== undefined) this.dispatches.startCleaning(child.pending, undefined);
    } catch (error) { this.preparationFault(error); }
    finally { child.complete(); this.wakeChild(child.route.member); }
  }

  reconcile() {
    if (this.watch || this.closing || this.lost) return this.reconciling ?? Promise.resolve();
    return this.reconcileCurrent();
  }

  private reconcileCurrent(members?: ReadonlySet<string>) {
    const provider = this.provider;
    if (!provider || !this.children.size || this.lost) return Promise.resolve();
    this.reconciling ??= (async () => {
      for (const [member, child] of this.children) {
        if (this.drainExpired) break;
        if (!members || members.has(member)) await this.reconcileChild(provider, child);
      }
    })().finally(() => { this.reconciling = undefined; });
    return this.reconciling;
  }

  private async reconcileChild(provider: Workspace, child: Child) {
    const board = this.store.view();
    const row = preparationForRoute(board, child.route);
    if (!child.returned || child.cleanupUnverified || row.outstanding.includes('native-job')) return;
    if (child.transfers) {
      for (const [id, generation] of child.transfers) {
        if (generation === undefined || !this.jobs?.settledGeneration(id, generation)) return;
      }
      child.transfers = undefined;
      this.dispatches.setHold(child.pending, 'transferred-jobs', false);
    }
    const { executionId, attemptId } = row;
    if (!executionId || !attemptId) { this.forget(child); return; }
    const execution = planExecution(board, executionId);
    const active = execution.active?.attemptId === attemptId ? execution.active : undefined;
    const attempt = childAttempt(execution, child, attemptId);
    if (!attempt) throw new Error('The authenticated child attempt is missing from its execution.');
    const ref = this.childRef(child, attempt);
    // The task's terminal result can leave the same native session wakeable.
    if (active && !this.closing && !board.closed && row.cancelRequestedAt === undefined &&
        !attemptSuperseded(board, execution, active) && ref && hasExpertWakePath(ref)) return;
    if (row.phase === 'admitted') this.dispatches.startCleaning(child.pending, undefined);
    if (ref?.status === 'running' && AgentRegistry.global().isRunning(ref)) return;
    const groupId = child.route.attempt.group;
    const status = await provider.status();
    if (!providerMatches(board.workspace?.provider, status, this.lease.runEpoch)) throw new Error('The mounted provider identity changed.');
    const live = status.views[groupId];
    if (!live || live.generation !== attempt.generation || live.cwd !== attempt.cwd || live.rootIdentity !== attempt.rootIdentity) {
      throw new Error('The original expert view no longer matches the admitted mount.');
    }
    this.dispatches.setHold(child.pending, 'writable-handles', Boolean(live.writableHandles));
    if (live.writableHandles || live.ioFault) return;
    try {
      await checkpointBranch(this.store, provider, this.lease, groupId);
    } catch (error) {
      if ((error instanceof ContributionError || error instanceof WorkspaceError) && error.code === 'WRITERS_PENDING') return;
      throw error;
    }
    if (this.drainExpired || this.children.get(child.route.member) !== child) return;
    if (ref) {
      await AgentLifecycleManager.global().release(child.route.member, ref);
      if (AgentRegistry.global().get(child.route.member) === ref || this.drainExpired) return;
    }
    if (active) this.store.mutate(current => {
      if (planExecution(current, executionId).active?.attemptId === attemptId) closeAttempt(current, attempt, 'missing-handoff');
    }, this.lease);
    this.forget(child);
  }

  requestExpert(task: NativeTask): string {
    this.assertRunning();
    this.store.assertProduction(this.lease);
    return this.dispatches.request(task, true, task.reportPreparation).id;
  }

  observeExpertJob(requestId: string, job: AsyncJob | undefined) {
    const pending = this.dispatches.get(requestId);
    if (!pending || pending.row.native) return;
    const registering = pending.row.outstanding.includes('registration');
    if (!registering && (!pending.started || !job)) return;
    if (!job) {
      this.dispatches.startCleaning(pending, 'registration', 'OMP rejected the original task job registration.');
      return;
    }
    const { id, ownerId, generation, status, endTime } = job;
    if (!this.jobs || ownerId !== this.member || job.type !== 'task' || job.agentId !== pending.row.member || job.toolCallId !== pending.row.callId) {
      throw new Error('The native job does not match the original authenticated task request.');
    }
    const observe = (native: PreparationJob) => {
      try {
        if (native.status === 'cancelled' && pending.row.cancelRequestedAt === undefined && native.endTime === undefined) {
          this.cancelPreparation(pending);
        }
        if (native.endTime !== undefined && native.status !== 'running') this.dispatches.terminal(pending, native);
        else if (pending.row.native?.status !== native.status) this.dispatches.update(pending, row => { row.native = native; });
      } catch (error) { this.preparationFault(error); }
      finally { this.wakeChild(pending.row.member); }
    };
    const detach = pending.detach;
    const unwatch = this.jobs.watchTask(job, observe);
    pending.detach = () => { unwatch(); detach?.(); };
    const attach = (row: WaitingPreparation['row']) => {
      if (registering && row.cancelRequestedAt === undefined) { row.phase = 'preparing'; row.stage = 'queued'; }
      row.native = { id, ownerId, generation, status, endTime };
      if (registering) dropHold(row, 'registration');
      addHold(row, 'native-job');
    };
    if (registering) this.dispatches.advance(pending, attach);
    else {
      this.dispatches.update(pending, attach);
      const { executionId, attemptId } = pending.row;
      if (executionId && attemptId) this.store.mutate(board => {
        const active = planExecution(board, executionId).active;
        if (active?.attemptId === attemptId) active.nativeJob = { id, generation };
      }, this.lease);
    }
    if (pending.row.cancelRequestedAt !== undefined && this.requestJobCancellation(job)) this.cancelNative(job);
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
      if (native?.id === job.id && native.generation === job.generation && job.toolCallId === pending.row.callId && job.agentId === pending.row.member) {
        this.cancelPreparation(pending);
        return true;
      }
    }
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
    if (!pending || pending.started || pending.row.member !== member || pending.row.callId !== callId || pending.row.itemIndex !== itemIndex ||
        pending.row.name !== name || pending.row.role !== role ||
        pending.row.outstanding.includes('registration')) throw new Error('The native task no longer belongs to its original request.');
    pending.started = true;
    const cancel = () => {
      if (!this.dispatches.get(pending.id)) return;
      try { this.cancelPreparation(pending); }
      catch (error) { pending.abort.abort(error); this.preparationFault(error); }
    };
    const preparation = Promise.withResolvers<void>();
    this.trackPreparation(preparation.promise);
    try {
      this.dispatches.setHold(pending, 'waiter', true);
      task.onPrepared?.(pending.id);
      if (signal?.aborted) cancel();
      else if (signal) {
        signal.addEventListener('abort', cancel, { once: true });
        const detach = pending.detach;
        pending.detach = () => { signal.removeEventListener('abort', cancel); detach?.(); };
      }
      this.assertPreparation(pending);
      this.store.assertProduction(this.lease);
      const attempt = pending.claim = this.store.mutate(board =>
        reserveNativeBranch(board, { name, member, parentSid: this.lease.session, parentMember: this.member, role, roleSource,
          callId, spawnKey: String(itemIndex) }), this.lease);
      const group = attempt.group;
      this.dispatches.advance(pending, row => {
        row.phase = 'preparing';
        row.group = group;
        row.plannedExecutionId = attempt.id;
        row.plannedAttemptId = attempt.attemptId;
        row.stage = 'provider-startup';
        addHold(row, 'provider-startup');
      });
      const waiting = pending.abort.signal;
      const mounting = Promise.resolve().then(() => this.ensureProvider()).finally(() => {
        try { this.dispatches.setHold(pending, 'provider-startup', false); }
        catch (error) { this.preparationFault(error); }
      });
      const provider = await wait(this.trackPreparation(mounting), waiting);
      this.assertPreparation(pending);
      const view = await wait(this.beginView(provider, group, waiting, pending), waiting);
      this.assertPreparation(pending);
      const board = this.store.view();
      const main = logicalGroup(board, mainBranchId(board)).view;
      if (this.children.has(member) || main?.epoch !== this.lease.runEpoch || !matchesMount(board, group, view) || board.paused ||
          board.control?.mode === 'stopping' || attemptSuperseded(board, { id: attempt.id, name }, attempt)) {
        throw new Error('The original workspace request or its verified mount changed.');
      }
      attempt.task = task.assignment;
      if (task.context?.trim()) attempt.context = task.context;
      attempt.generation = view.generation;
      attempt.cwd = view.cwd;
      attempt.rootIdentity = view.rootIdentity;
      const route: ExpertRoute = { kind: 'expert', teamId: this.lease.goalId, member, parent: this.member, parentSid: this.lease.session,
        projectRoot: this.root, parentCwd: main.cwd, role, cwd: view.cwd, attempt, goalContext: currentGoalContext(board), provider: '', callId, itemIndex,
        preparationId: pending.id, preparationJob: pending.row.native, preparationStarted: pending.requested,
        speculative: !!task.onPrepared };
      const readRoute = () => {
        this.store.assertLease(this.lease);
        const current = this.store.view();
        if (!matchesMount(current, group, view)) throw new Error('The provider relay no longer owns this workspace.');
        return { current, row: preparationForRoute(current, route) };
      };
      const validate = (op: string, board?: Board) => {
        const { current, row } = board ? { current: board, row: preparationForRoute(board, route) } : readRoute();
        if (board && !matchesMount(board, group, view)) throw new Error('The provider relay no longer owns this workspace.');
        if (row.executionId && row.attemptId) {
          const execution = planExecution(current, row.executionId);
          if (op === 'departed' && childAttempt(execution, child, row.attemptId)) return;
          const active = execution.active;
          if (active?.attemptId === row.attemptId && active.sid && !current.closed && !current.workspace?.recovery) {
            const claim = requireActiveAttempt(current, active, active.sid, op === 'push');
            if (op === 'push') assertWorkNotCancelled(current, claim);
            return;
          }
        } else if (op === 'status' && row.phase === 'preparing' && row.stage === 'awaiting-child') {
          this.assertPreparation(pending);
          return;
        }
        throw new Error('This provider operation has no authenticated expert attempt.');
      };
      const relay = serveProvider(provider, group, validate, { departed: () => this.wakeChild(member),
        push: (opKey, signal) => this.runTool(() => pushBranch(this.store, provider, this.lease, group, opKey, signal,
          board => validate('push', board), async (cwd, changes) => {
            // Loading OMP's LSP client before a live install primes Bun's package
            // resolver with the source checkout's OMP instead of the candidate.
            const { notifyWorkspaceWatchedFiles } = await import('@oh-my-pi/pi-coding-agent/lsp/client');
            const { FileChangeType } = await import('@oh-my-pi/pi-coding-agent/lsp/types');
            await notifyWorkspaceWatchedFiles(cwd, changes.map(({ path, kind }) => ({ filePath: join(cwd, path),
              type: kind === 'created' ? FileChangeType.Created : kind === 'deleted' ? FileChangeType.Deleted : FileChangeType.Changed })));
          })),
        protectSave: opKey => this.runTool(() => protectSavedBranch(this.store, provider, this.lease, group, opKey, board => {
          validate('protectSave', board);
          const { attemptId } = preparationForRoute(board, route);
          const key: unknown = JSON.parse(opKey);
          if (!Array.isArray(key) || key.length !== 2 || key[0] !== attemptId || typeof key[1] !== 'string') {
            throw new Error('The save protection request does not belong to this expert attempt.');
          }
        })) });
      const completion = Promise.withResolvers<void>();
      const child: Child = { route, pending, relay, completion: completion.promise, complete: completion.resolve };
      try { this.dispatches.advance(pending, row => { row.stage = 'awaiting-child'; addHold(row, 'child'); }); }
      catch (error) { relay.close(); throw error; }
      this.children.set(member, child);
      route.provider = relay.capability;
      return { route, terminal: (result: SingleResult | undefined, invoked: boolean, error?: unknown) => this.finish(child, result, invoked, error),
        revalidate: () => {
          this.assertPreparation(pending);
          this.store.assertProduction(this.lease);
          const { current, row } = readRoute();
          if (current.paused || current.control?.mode === 'stopping' || row.phase !== 'preparing' || row.stage !== 'awaiting-child' ||
              row.cancelRequestedAt !== undefined || attemptSuperseded(current, { id: attempt.id, name }, attempt)) {
            throw new Error('The workspace changed before native execution.');
          }
          route.goalContext = currentGoalContext(current);
        } };
    } catch (error) {
      this.dispatches.startCleaning(pending, undefined, pending.abort.signal.aborted ? undefined : String(error).slice(0, 400));
      throw error;
    } finally {
      try { this.dispatches.setHold(pending, 'waiter', false); }
      finally { preparation.resolve(); this.wakeStopping(); }
    }
  }

  drain(ctx?: ExtensionContext, disposeNativeResources?: () => void | Promise<void>) {
    this.closing = true;
    return this.draining ??= this.shutdown(ctx, disposeNativeResources).catch(error => {
      if (!this.leaseReleased) this.draining = undefined;
      throw error;
    });
  }

  private pendingStoreWork() {
    return [this.shutdownReset, this.mounting, this.pulse, this.reconciling, this.providerClose?.completion,
      ...this.preparations, ...this.toolCalls, ...[...this.children.values()].map(child => child.completion)];
  }

  closeStore() {
    void Promise.allSettled(this.pendingStoreWork()).then(() => this.store.close());
  }

  private closeProvider(provider: Workspace, instance: string) {
    this.providerClose ??= { instance, completion: Promise.resolve().then(() => provider.close()).catch(error => {
      this.providerClose = undefined;
      throw error;
    }) };
    return this.providerClose.completion;
  }

  private async idleViews(provider: Workspace, deadline: AbortSignal, observe: (status: WorkspaceStatus, handles?: string) => void) {
    let released = Promise.withResolvers<void>();
    const detach = provider.onWritersReleased?.(() => released.resolve());
    try {
      for (;;) {
        deadline.throwIfAborted();
        const wake = released.promise;
        const status = await provider.status();
        const registered = this.store.view().workspace?.provider;
        if (!providerMatches(registered, status, this.lease.runEpoch)) throw new Error('Provider identity changed.');
        observe(status);
        for (const group of Object.keys(status.views)) assertHealthyView(status, group);
        if (!Object.values(status.views).some(view => view.writableHandles)) return status;
        if (provider.watchHandles) observe(status, await provider.watchHandles());
        await wait(wake, deadline);
        released = Promise.withResolvers<void>();
      }
    } finally { detach?.(); }
  }

  private async checkpointViews(provider: Workspace, status: WorkspaceStatus, signal?: AbortSignal) {
    const board = this.store.view();
    for (const [id, view] of Object.entries(status.views)) {
      signal?.throwIfAborted();
      const record = logicalGroup(board, id).view;
      if (record?.epoch !== status.epoch || record.generation !== view.generation || record.rootIdentity !== view.rootIdentity ||
          record.cwd !== view.cwd || (view.reservation && !view.reservation.released)) {
        throw new Error(`The live branch ${id} has no matching confirmed mount.`);
      }
      await checkpointBranch(this.store, provider, this.lease, id, signal);
    }
  }

  private async shutdown(ctx?: ExtensionContext, disposeNativeResources?: () => void | Promise<void>) {
    const blockers = new Map<string, CleanupBlocker>();
    const completed: CleanupStage[] = [];
    const next = 'Inspect board_query({action:"recovery",teamName}); reconcile only after the recorded owners stop.';
    const retry = 'Release open handles or mappings for automatic cleanup. If still blocked after the task ends, retry with reconcile({teamName}) in the original Main.';
    const block = (resource: string, reason: string) => blockers.set(resource, { resource, reason, next });
    // Listener failure is diagnostic: subscriptions no longer authorize work once closing starts.
    const safe = () => !blockers.size || blockers.size === 1 && blockers.has('supervision-listeners');
    const controller = new AbortController();
    const deadline = this.shutdownDeadline = performance.now() + shutdownBudgetMs;
    this.drainExpired = false;
    const timer = setTimeout(() => { this.drainExpired = true; controller.abort(cleanupTimedOut); }, shutdownBudgetMs);
    let reset: (() => void) | undefined;
    let frozen = false;
    const manager = this.jobs?.manager;
    const report = (stage: CleanupStage) => this.store.recordCleanupProgress(this.lease, {
      goalId: this.lease.goalId, runEpoch: this.lease.runEpoch, coordinatorSession: this.lease.session,
      updatedAt: Date.now(), stage, completed, blockers: [...blockers.values()],
    });
    const work = new Set<Promise<unknown>>();
    const observed: { status?: WorkspaceStatus; handles?: string } = {};
    const observe = (status: WorkspaceStatus, handles?: string) => { observed.status = status; observed.handles = handles; };
    const settle = async (resource: string, reason: string, run: () => Promise<unknown>) => {
      if (this.drainExpired || performance.now() >= deadline) { block(resource, `${reason} Shutdown verification timed out.`); return false; }
      const task = Promise.resolve().then(run);
      work.add(task);
      void task.then(() => work.delete(task), () => work.delete(task));
      try { await wait(task, controller.signal); return true; }
      catch (error) {
        if (resource === 'provider' && error instanceof WorkspaceError && error.code === 'VIEWS_BUSY') {
          blockers.set(resource, { resource, code: error.code, reason: `${reason} ${error.message}`, next: retry });
        } else block(resource, error === cleanupTimedOut ? `${reason} Shutdown verification timed out.` : `${reason} ${String(error)}`);
        return false;
      }
    };
    try {
      this.stop.abort(new Error('The workspace owner is draining.'));
      reset = this.store.beginShutdownChecks();
      try { this.stopWatching(); }
      catch (error) { block('supervision-listeners', `A supervision subscription could not be removed. ${String(error)}`); }
      report('stopping');
      for (const pending of this.dispatches.values()) {
        pending.stopTimer?.();
        if (pending.row.admittedAt === undefined && pending.row.cancelRequestedAt === undefined) this.cancelPreparation(pending);
      }
      this.store.assertLease(this.lease);
      if (manager && !this.store.view().publicationPending) manager.cancelAll({ ownerId: this.member });
      completed.push('stopping');
      report('draining');
      await Promise.all([
        settle('preparations', 'A provider startup or expert preparation has not settled.', () => Promise.allSettled([this.mounting, ...this.preparations])),
        settle('workspace-calls', 'A workspace operation has not settled.', () => Promise.allSettled([this.pulse, this.reconciling, ...this.toolCalls])),
        settle('native-jobs', 'The coordinator’s native jobs have not stopped.', async () => {
          if (manager && !await manager.waitForOwnerJobs(this.member, { timeoutMs: Math.max(0, deadline - performance.now()) })) throw cleanupTimedOut;
        }),
        settle('native-terminals', 'Native executor cleanup did not report a terminal result.', () =>
          Promise.all([...this.children.values()].map(child => child.completion))),
      ]);
      if (safe()) {
        if (ctx?.getAsyncJobSnapshot()?.running.length) block('native-jobs', 'Native jobs still own this coordinator session.');
        else if (manager) { manager.freezeProjectJobs(this.member); frozen = true; }
      }
      // The host's shutdown event precedes its normal eval and shell disposal.
      // A quiescent runtime can still hold the mounted directory as its cwd.
      if (safe() && disposeNativeResources) await settle('native-resources', 'The coordinator’s native session resources did not release.',
        async () => disposeNativeResources());
      if (safe()) {
        const provider = this.provider;
        await settle('attempts', 'Could not verify native attempt cleanup or writable handle release.', async () => {
          if (provider && this.children.size) await this.idleViews(provider, controller.signal, observe);
          await this.reconcileCurrent();
        });
      }
      if (safe()) completed.push('draining');
      report('checking');
      for (const { row } of this.dispatches.values()) {
        block(`preparation:${row.id}`, `${row.member} still has ${row.outstanding.join(', ') || 'an unverified request outcome'}.`);
      }
      if (this.diagnosticIssue) block('preparation-evidence', 'Native preparation evidence remains unverified.');
      const board = this.store.view();
      if (board.publicationPending) block('publication', 'The original publication still owns its recovery protection.');
      if (this.children.size || executions(board).some(execution => execution.active)) block('attempts', 'A native child or attempt has not been retired.');
      if (pendingBranches(this.store)) block('checkpoint', 'A workspace operation or checkpoint fence remains unresolved.');
      try { this.store.assertNoShutdownReservations(this.lease); }
      catch (error) { block('branch-reservations', String(error)); }
      if (safe() && !this.drainExpired) {
        completed.push('checking');
        const provider = this.provider;
        const registered = board.workspace?.provider;
        const instance = registered?.instance;
        if (provider && registered && instance) {
          report('closing-provider');
          const checkpointed = this.providerClose || await settle('provider', 'Could not verify the native provider and its checkpoints.', async () => {
            const status = await this.idleViews(provider, controller.signal, observe);
            await this.checkpointViews(provider, status, controller.signal);
          });
          const closed = checkpointed && await settle('provider', 'The native provider did not confirm a clean unmount and exit.', () => {
            this.store.assertLease(this.lease);
            this.verifyClosedViews ||= registered.state === 'mounted';
            return this.closeProvider(provider, instance);
          });
          if (closed) {
            completed.push('closing-provider');
            report('clearing-provider');
            this.store.clearProvider(this.lease, instance, deadline);
            this.provider = undefined;
            this.mounting = undefined;
            this.providerClose = undefined;
            completed.push('clearing-provider');
          }
        } else if (registered?.state === 'starting' && instance && instance === this.failedStart) {
          this.store.clearProvider(this.lease, instance, deadline);
          this.failedStart = undefined;
          completed.push('closing-provider', 'clearing-provider');
        } else if (registered) block('provider-registration', 'A registered provider has no verified close acknowledgement.');
        else completed.push('closing-provider', 'clearing-provider');
      }
      if (this.verifyClosedViews && completed.includes('clearing-provider') && !this.confirmClosedCheckpoints()) {
        block('checkpoint', 'The native tail does not match the confirmed checkpoint.');
      }
      if (safe() && completed.includes('clearing-provider') && !this.drainExpired) {
        report('releasing');
        this.store.releaseCoordinator(this.lease, deadline);
        this.leaseReleased = true;
      } else block('lease', 'The coordinator lease is retained because shutdown is not fully verified.');
    } catch (error) { block('lease', `Shutdown verification could not finish; the coordinator lease remains protected. ${String(error)}`); }
    finally {
      clearTimeout(timer);
      const writers = Object.entries(observed.status?.views ?? {}).flatMap(([group, view]) =>
        view.writableHandles ? [`${group}: ${view.writableHandles}`] : []);
      if (writers.length) {
        const reason = `Writable handles were still open (${writers.join(', ')}). ${observed.handles || 'Close the writing processes or handles.'}`;
        if (completed.includes('checking')) blockers.set('writable-handles', { resource: 'writable-handles', code: 'VIEWS_BUSY', reason, next: retry });
        else block('writable-handles', reason);
      }
      if (frozen) manager!.thawProjectJobs(this.member);
      if (!this.leaseReleased && reset) try { report('blocked'); } catch { block('diagnostics', 'Could not save shutdown evidence.'); }
      const pending = [...this.pendingStoreWork(), ...work];
      if (!this.dispatches.size) this.jobs?.close();
      else void Promise.allSettled(pending).then(() => this.jobs?.close());
      if (reset) {
        const finish = reset;
        const resetting = Promise.allSettled(pending).then(finish).finally(() => {
          if (this.shutdownReset === resetting) this.shutdownReset = undefined;
        });
        this.shutdownReset = resetting;
      }
    }
    if (blockers.size) throw new Error([...blockers.values()].map(({ reason, next }) => `${reason} ${next}`).join(' '));
  }

  private confirmClosedCheckpoints() {
    return this.store.read((board, db) => {
      const { root, baselineId, nativeScope } = board.workspace!;
      if (!baselineId) return false;
      return (board.groups ?? []).every(group => {
        if (group.state === 'discarded' || group.view?.epoch !== this.lease.runEpoch) return true;
        const state = readLedger(board, db, group.groupId)?.state;
        const point = state?.checkpoint;
        const tail = stoppedWorkspaceTail(root, baselineId, nativeWorkspaceGroup(group.groupId, nativeScope));
        return !state?.issue && !!point && !!tail && !tail.dirty && tail.id === point.id && tail.seq === point.seq &&
          tail.generation === group.mountGeneration && point.generation === group.mountGeneration;
      });
    }, this.lease);
  }
}
