import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { TaskPendingJobs } from '@oh-my-pi/pi-coding-agent/task/settings';
import type { AgentProgress, SingleResult, TaskToolDetails } from '@oh-my-pi/pi-coding-agent/task/task-details';
import { ContributionError, ledgerTransaction, recoverGroup, unfinished } from './checkpoints.ts';
import { assertAttemptDrained, assertSelectionSnapshot, flushOperations, reconcileTerminalOperations } from './contributions.ts';
import { attemptContext, attemptSuperseded, confirmControlStopped, controlEntryBlockers, dispatchPlan, type FeedbackRecord } from './control.ts';
import { response } from './dispatch.ts';
import type { Assignment, Board, Ticket } from './model.ts';
import { closeAttempt, logicalGroup, planTicket, readyPlan, requireActiveAttempt, reservePlan, startAttempt, type SharedAssignment } from './plan.ts';
import { prompt, sharedExpertPrompt } from './prompts.ts';
import { reconcileBashJobs, type NativeJobAudit } from './shared-jobs.ts';
import { assertHealthyView, serveProvider, serveReviewProvider } from './shared-provider.ts';
import { pinnedReviewChanges, pinnedReviewContext } from './shared-review.ts';
import { delegateRoutes, getExpertJobMode, initializationApproval, type CoordinatorRoute, type ExpertRoute } from './shared-route.ts';
import { consumerWake, pendingBranches } from './shared-wakes.ts';
import { syncConsumers } from './sync.ts';
import { mountWorkspace, WorkspaceError, type Workspace } from './workspace.ts';
import type { WorkspaceLease, WorkspaceStore } from './workspace-store.ts';

type Invoke = NonNullable<ExtensionContext['invokeTool']>;
type InvocationOptions = Parameters<Invoke>[1];
type Roles = Record<string, string> | undefined;

interface DispatchedChild {
  attempt: SharedAssignment;
  relay: { close(): void };
  revoke?: (member?: string) => void;
  departed?: boolean;
  terminal?: true;
  transferred?: ReadonlySet<string>;
  cancelRequested?: boolean;
}

function handedOffAttempt(ticket: Ticket, child: DispatchedChild) {
  const bound = ticket.active?.attemptId === child.attempt.attemptId ? ticket.active
    : ticket.history.findLast(attempt => attempt.attemptId === child.attempt.attemptId);
  if (bound?.sid && bound.runEpoch === child.attempt.runEpoch && bound.authRev === child.attempt.authRev &&
    bound.generation === child.attempt.generation && bound.group === child.attempt.group && bound.parentSid === child.attempt.parentSid) return bound;
}

export function refusedDispatchMembers(details: Pick<TaskToolDetails, 'results' | 'async'> & {
  progress?: readonly Pick<AgentProgress, 'id' | 'status'>[];
}, members: readonly string[]) {
  if (!details.async && !details.results.length) return members;
  return (details.progress ?? []).filter(row => row.status === 'failed' && members.includes(row.id)).map(row => row.id);
}

export function launchCoordinator(ctx: ExtensionContext, store: WorkspaceStore, root: string, input: { goal?: string; resume?: boolean }, options: InvocationOptions) {
  const invoke = ctx.invokeTool;
  if (!invoke || ctx.agent.kind !== 'main') throw new Error('The main session needs the native task implementation.');
  const { goal, resume } = input;
  const before = store.view();
  if (input.resume ? goal !== undefined : !goal?.trim()) throw new Error('Specify a goal, or only resume:true for an existing goal.');
  if (resume ? !before.workspace || before.closed : before.workspace && !before.closed) {
    throw new Error(resume ? 'No open goal can be resumed.' : 'Resume or complete the existing goal instead of replacing it.');
  }
  const previous = resume && before.workspace?.coordinator ? {
    goalId: before.workspace.goalId, runEpoch: before.workspace.runEpoch, session: before.workspace.coordinator.session,
  } : undefined;
  if (resume) {
    store.assertCoordinatorAdmission(previous);
    if (before.workspace?.baselineId) store.assertTarget();
  }
  options?.signal?.throwIfAborted();
  if (!resume) {
    store.start(goal!);
    store.assertCoordinatorAdmission();
  }
  const ws = resume ? before.workspace! : store.view().workspace!;
  const route: CoordinatorRoute = { kind: 'coordinator', member: `Coordinator-${crypto.randomUUID().slice(0, 8)}`,
    parent: ctx.agent.id, parentSid: ctx.sessionManager.getSessionId(), parentCwd: root, role: 'task', cwd: root, approval: initializationApproval(),
    goalId: ws.goalId, expectedEpoch: ws.runEpoch, resume: resume === true, jobMode: getExpertJobMode() };
  const revoke = delegateRoutes([route], undefined, () => {
    const current = store.view().workspace;
    if (!current || current.goalId !== route.goalId || current.runEpoch !== route.expectedEpoch) {
      throw new Error('The workspace owner or run changed before coordinator launch.');
    }
    store.assertCoordinatorAdmission(previous);
  });
  return invoke<TaskToolDetails>({ context: 'Coordinate the current shared-workspace goal.', tasks: [{
    name: route.member, agent: 'task', isolated: false, solutionSpace: 'Plan and coordinate shared workspace duties.',
    task: `Study the current board and plan duties in English. ${ws.p2
      ? 'Dispatch planned duties by ID or task(auto:true). Handoffs publish to disk; finish commits to the local branch after verification. Check feedback before publication or finish.'
      : ws.phase === 'P1'
      ? 'Dispatch planned duties by ID or use task(auto:true) to start ranked scheduling. Handoff publishes verified contributions; finish only verifies a Git candidate. Read pending user feedback from the board before further publication or finish.'
      : 'Assign only ready tickets by ID. Use same-group mounted views for collaboration, wait for native jobs, and report previews without claiming delivery.'} Use ${route.parent} for user direction.\n\n${prompt(ws.phase === 'P1' ? 'coordinator/shared-project-p1' : 'coordinator/shared-project')}`,
  }] }, options).then(result => {
    if (!result.details?.async) revoke();
    return result;
  }, error => {
    revoke();
    throw error;
  });
}

export class WorkspaceOwner {
  provider?: Workspace;
  private mounting?: Promise<Workspace>;
  private readonly views = new Map<string, Promise<{ cwd: string; rootIdentity: string }>>();
  private readonly children = new Map<string, DispatchedChild>();
  private closing = false;
  private watch?: { ctx: ExtensionContext; timer: ReturnType<ExtensionContext['setInterval']>; feedback?: (record: FeedbackRecord) => void };
  private feedbackCursor = 0;
  private reconciling?: Promise<void>;
  private pulse?: Promise<void>;
  private queuedPulse = false;
  private unwatchJobs?: () => void;
  private syncCursor?: string;
  private readonly syncWakes = new Map<string, number>();
  private scheduling?: { ctx: ExtensionContext; roles: Roles; capacity: () => number; previous?: string; observed?: string };
  private dispatching = 0;
  private readonly refused = new Map<string, number>();

  constructor(readonly store: WorkspaceStore, readonly root: string, readonly lease: WorkspaceLease,
    readonly member: string, readonly parent: string, readonly approval?: string, private readonly jobMode: TaskPendingJobs = 'block',
    private readonly jobs?: NativeJobAudit) {}

  private async openProvider() {
    const instance = this.store.view().workspace?.p2 ? crypto.randomUUID() : undefined;
    this.store.mutate(board => { board.workspace!.provider = { state: 'starting', instance }; }, this.lease);
    let provider: Workspace;
    try {
      provider = await mountWorkspace(this.store.baseline(), this.lease.runEpoch, instance ? {
        instance,
        onSpawn: process => this.store.mutate(board => {
          board.workspace!.provider = { state: 'starting', instance, ...process };
        }, this.lease),
      } : undefined);
    } catch (error) {
      this.store.clearProvider(this.lease, instance);
      throw error;
    }
    this.provider = provider;
    const status = await provider.status();
    this.store.mutate(board => {
      const registered = board.workspace!.provider;
      if (instance && (registered?.pid !== status.pid || registered.instance !== status.instance)) {
        throw new WorkspaceError('PROVIDER_LOST', 'Mounted workspace does not match the registered child process.');
      }
      board.workspace!.provider = { state: 'mounted', pid: status.pid, instance: status.instance,
        ...(instance && { identity: registered?.identity, mountRoot: status.mountRoot, rootIdentity: status.rootIdentity }) };
    }, this.lease);
    return provider;
  }

  ensureProvider() {
    this.store.assertProduction(this.lease);
    if (this.closing) throw new Error('The workspace owner is draining.');
    this.mounting ??= this.openProvider().catch(error => {
      if (!this.provider) this.mounting = undefined;
      throw error;
    });
    return this.mounting;
  }

  observe(ctx: ExtensionContext, feedback?: (record: FeedbackRecord) => void) {
    if (this.watch) return;
    this.watch = { ctx, timer: ctx.setInterval(() => {
      if (!this.pulse) this.kick();
    }, 150), feedback };
    if (this.store.view().workspace?.phase === 'P1') {
      this.unwatchJobs = this.jobs?.manager.onJobsChanged(() => this.kick());
      this.kick();
    }
  }

  kick() {
    const ctx = this.watch?.ctx;
    if (!ctx || this.closing) return;
    if (this.pulse) { this.queuedPulse = true; return; }
    this.pulse = this.service(ctx).catch(error => {
      ctx.ui.notify(`Workspace supervision failed: ${String(error)}`, 'error');
    }).finally(() => {
      this.pulse = undefined;
      if (this.queuedPulse) {
        this.queuedPulse = false;
        this.kick();
      }
    });
  }

  private async service(ctx: ExtensionContext) {
    const beforeDrain = this.store.view();
    if (beforeDrain.delivery?.state === 'pending' || beforeDrain.workspace?.recovery) return;
    if (beforeDrain.workspace?.phase === 'P1' && !beforeDrain.closed && this.jobs) this.cancelRevokedTransfers(ctx, beforeDrain);
    await this.reconcile();
    const board = this.store.view();
    if (this.closing || board.closed || board.workspace?.phase !== 'P1' || board.delivery?.state === 'pending') return;
    const notify = this.watch?.feedback;
    if (notify) for (const record of board.control?.feedback ?? []) {
      if (record.feedbackId <= this.feedbackCursor) continue;
      if (!record.delivered && !record.decisions.length) notify(record);
      this.feedbackCursor = record.feedbackId;
    }
    if (board.tickets.some(ticket => ticket.active && attemptSuperseded(board, ticket, ticket.active)) || board.control?.mode === 'stopping') {
      await this.stopRevoked(ctx, board.control?.mode === 'stopping');
    }
    const wake = consumerWake(this.store, this.lease);
    const changed = wake?.key !== this.syncCursor;
    this.syncCursor = wake?.key;
    if (!wake) this.syncWakes.clear();
    else if (changed || wake.available.some(item => item.version > (this.syncWakes.get(item.groupId) ?? 0))) {
      for (const item of wake.available) this.syncWakes.set(item.groupId, item.version);
      await syncConsumers(this.store, await this.ensureProvider(), { lease: this.lease });
    }
    const scheduling = this.scheduling;
    if (!scheduling || this.dispatching || this.closing) return;
    const current = this.store.view();
    const capacity = scheduling.capacity();
    const observed = `${current.workspace?.goalRev}/${capacity}`;
    if (observed === scheduling.observed) return;
    scheduling.observed = observed;
    const { ids, occupied } = dispatchPlan(current, scheduling.roles, capacity, ticket => this.refused.get(ticket.id) !== ticket.version);
    const key = JSON.stringify([ids.map(id => {
      const ticket = planTicket(current, id);
      const group = logicalGroup(current, ticket.groupId!);
      return [id, ticket.version, group.syncedRev, group.workRev, group.mountGeneration];
    }), occupied, current.control?.revision]);
    if (!ids.length || scheduling.previous === key) return;
    scheduling.previous = key;
    await this.dispatch(scheduling.ctx, ids, scheduling.roles, { signal: new AbortController().signal, onUpdate: () => {} }, capacity);
  }

  private cancelTransferred(ctx: ExtensionContext, attempt: Assignment, transferred: ReadonlySet<string>) {
    const audit = this.jobs!;
    const calls = this.store.read((board, db) =>
      unfinished(ledgerTransaction(board, db, attempt.group!), attempt.attemptId)
        .filter(call => call.phase === 'held' && call.attempt.sid === attempt.sid && call.job));
    for (const call of calls) {
      const known = call.job!;
      // The task result identifies transferred IDs; the original ledger window proves which job generation wrote.
      const evidence = audit.bashEvidence(call.callId, { ...known,
        ids: known.ids.filter(id => known.generations?.[id] !== undefined) }, { transferred });
      for (const id of evidence.ids) {
        const job = audit.manager.getJob(id);
        if (job?.type === 'bash' && job.status === 'running' && job.ownerId === this.member &&
            evidence.generations?.[id] === job.generation) ctx.cancelAsyncJob(id);
      }
    }
  }

  private cancelRevokedTransfers(ctx: ExtensionContext, board: Board) {
    for (const child of this.children.values()) {
      if (!child.transferred) continue;
      const ticket = planTicket(board, child.attempt.id);
      const bound = handedOffAttempt(ticket, child);
      if (!bound || board.control?.mode !== 'stopping' && !attemptSuperseded(board, ticket, bound)) continue;
      this.store.assertLease(this.lease);
      this.cancelTransferred(ctx, bound, child.transferred);
    }
  }

  private async stopRevoked(ctx: ExtensionContext, stopping: boolean) {
    const jobs = this.jobs;
    if (!jobs) return;
    this.store.assertLease(this.lease);
    const status = await this.provider?.status();
    const current = this.store.view();
    const jobsNow = jobs.manager.getAllJobs({ ownerId: this.member });
    for (const [member, child] of this.children) {
      const ticket = planTicket(current, child.attempt.id);
      const active = ticket.active;
      if (active?.attemptId !== child.attempt.attemptId || child.terminal || child.cancelRequested ||
          ticket.pendingCancellation || current.publicationPending?.sourceGroup === active.group ||
          (!stopping && !attemptSuperseded(current, ticket, active))) continue;
      const job = jobsNow.find(row => row.type === 'task' && row.status === 'running' && row.agentId === member);
      if (!job) continue;
      if (active.sid && !active.review) {
        const view = status?.views[active.group!];
        if (!view || view.writableHandles || view.ioFault) continue;
        try { assertAttemptDrained(this.store, active); }
        catch (error) {
          if (error instanceof ContributionError && error.code === 'WRITERS_PENDING') continue;
          throw error;
        }
      }
      if (ctx.cancelAsyncJob(job.id)) child.cancelRequested = true;
    }
    if (!stopping || current.publicationPending || current.tickets.some(ticket => ticket.pendingCancellation) ||
        this.children.size || this.dispatching || jobs.manager.getAllJobs({ ownerId: this.member }).some(job => job.endTime === undefined) ||
        ctx.getAsyncJobSnapshot()?.running.length ||
        Object.values(status?.views ?? {}).some(view => view.writableHandles || view.ioFault) || pendingBranches(this.store)) return;
    this.store.mutate(state => { confirmControlStopped(state); }, this.lease);
  }

  async startScheduling(ctx: ExtensionContext, ids: string[] | undefined, roles: Roles, capacity: () => number, options: InvocationOptions) {
    if (!ctx.invokeTool || this.closing) throw new Error('The coordinator cannot dispatch new duties.');
    this.store.assertProduction(this.lease);
    const board = this.store.view();
    if (!board.workspace?.baselineId) throw new Error('Prepare the verified project baseline before dispatch.');
    const slots = capacity();
    const plan = dispatchPlan(board, roles, slots, ids ? undefined : ticket => this.refused.get(ticket.id) !== ticket.version);
    if (ids) {
      const ready = new Set(readyPlan(board, roles).map(ticket => ticket.id));
      if (!ids.length || new Set(ids).size !== ids.length || ids.length > plan.available || ids.some(id => !ready.has(id))) {
        throw new Error('Dispatch distinct ready ticket IDs within the free native capacity.');
      }
    }
    for (const id of ids ?? []) this.refused.delete(id);
    this.scheduling = { ctx, roles, capacity };
    const next = ids ?? plan.ids;
    if (!next.length) return response({ ...plan, ids: next });
    const result = await this.dispatch(ctx, next, roles, options, slots);
    this.kick();
    return result;
  }

  private getView(provider: Workspace, group: string) {
    let view = this.views.get(group);
    if (!view) {
      view = recoverGroup(this.store, provider, group).catch(error => {
        this.views.delete(group);
        throw error;
      });
      this.views.set(group, view);
    }
    return view;
  }

  private settleUnstarted(attempt: SharedAssignment) {
    const ticket = planTicket(this.store.view(), attempt.id);
    const active = ticket.active;
    if (active?.attemptId !== attempt.attemptId || active.sid) return;
    this.store.mutate(board => {
      closeAttempt(board, attempt, 'refused', 'Native task did not start an authorized expert session.');
    }, this.lease);
    if (this.scheduling) this.refused.set(attempt.id, attempt.version);
  }

  private forget(member: string) {
    const child = this.children.get(member);
    if (!child) return;
    child.revoke?.(member);
    child.relay.close();
    this.children.delete(member);
  }

  private refuse(member: string) {
    const child = this.children.get(member);
    if (!child || planTicket(this.store.view(), child.attempt.id).active?.sid) return;
    this.settleUnstarted(child.attempt);
    this.forget(member);
  }

  private finish(member: string, result: SingleResult | undefined) {
    const child = this.children.get(member);
    if (!child || result && result.id !== member) return;
    const active = planTicket(this.store.view(), child.attempt.id).active;
    if (result) {
      child.terminal = true;
      if (result.handedOffJobs?.length) {
        child.transferred = new Set([...child.transferred ?? [], ...result.handedOffJobs.map(job => job.id)]);
        child.departed = true;
      }
    }
    if (active?.attemptId !== child.attempt.attemptId) {
      if (child.transferred) this.kick();
      else if (result) this.forget(member);
      return;
    }
    if (!active.sid) {
      if (result && (result.exitCode !== 0 || result.aborted)) this.refuse(member);
      else if (active.state === 'starting') this.store.mutate(board => {
        closeAttempt(board, child.attempt, 'unknown', 'Native start did not return a verifiable admission receipt.');
      }, this.lease);
      return;
    }
    if (!result) return;
    this.kick();
  }

  reconcile() {
    if (!this.children.size || !this.provider) return Promise.resolve();
    this.reconciling ??= this.reconcileChildren(this.provider).finally(() => {
      this.reconciling = undefined;
      if (!this.children.size && this.watch && this.store.view().workspace?.phase !== 'P1') {
        this.watch.ctx.clearTimer(this.watch.timer);
        this.watch = undefined;
      }
    });
    return this.reconciling;
  }

  private async reconcileChildren(provider: Workspace) {
    await reconcileTerminalOperations(this.store, provider, this.lease);
    this.jobs?.refresh();
    for (const [member, child] of this.children) {
      const board = this.store.view();
      const ticket = planTicket(board, child.attempt.id);
      const active = ticket.active?.attemptId === child.attempt.attemptId ? ticket.active : undefined;
      const terminal = this.jobs?.terminalTask(member);
      if (!active && !child.transferred) {
        if (board.workspace?.phase !== 'P1' || child.terminal) this.forget(member);
        else if (terminal) {
          const bound = handedOffAttempt(ticket, child);
          if (!bound || this.store.read((current, db) =>
            unfinished(ledgerTransaction(current, db, child.attempt.group), child.attempt.attemptId).length === 0)) this.forget(member);
        }
        continue;
      }
      if (active && !active.sid) {
        if (terminal) this.refuse(member);
        continue;
      }
      if (!child.departed || (!child.terminal && !terminal)) continue;
      const attempt = active ? requireActiveAttempt(board, active, active.sid!) : handedOffAttempt(ticket, child);
      if (!attempt) continue;
      try {
        if (!attempt.review) {
          if (this.jobs) await reconcileBashJobs(this.store, provider, attempt, this.jobs, { transferred: child.transferred });
          await flushOperations(this.store, provider, attempt);
          const status = await provider.status();
          assertHealthyView(status, child.attempt.group);
          if (board.workspace?.phase === 'P1' && child.transferred && this.jobs && [...child.transferred].some(id => {
            const job = this.jobs!.manager.getJob(id);
            return job?.ownerId === this.member && job.type === 'bash' && job.endTime === undefined;
          })) continue;
        }
        if (active) this.store.mutate(current => {
          if (planTicket(current, attempt.id).active?.attemptId === attempt.attemptId) closeAttempt(current, attempt, 'missing-handoff');
        }, this.lease);
        this.forget(member);
      } catch (error) {
        if ((error instanceof ContributionError || error instanceof WorkspaceError) &&
            ['WRITERS_PENDING', 'WORKSPACE_BUSY', 'WORKSPACE_IO_FAULT', 'AUDIT_UNKNOWN', 'PROVIDER_LOST'].includes(error.code)) continue;
        throw error;
      }
    }
  }

  async dispatch(ctx: ExtensionContext, ids: string[], roles: Roles, options: InvocationOptions, capacity?: number) {
    this.dispatching++;
    try { return await this.dispatchBatch(ctx, ids, roles, options, capacity); }
    finally { this.dispatching--; }
  }

  private async dispatchBatch(ctx: ExtensionContext, ids: string[], roles: Roles, options: InvocationOptions, capacity?: number) {
    const invoke = ctx.invokeTool;
    if (!invoke || this.closing) throw new Error('The coordinator cannot dispatch new duties.');
    await this.reconcile();
    this.store.assertProduction(this.lease);
    const current = this.store.view();
    if (!current.workspace?.baselineId) throw new Error('Prepare the verified project baseline before dispatch.');
    const ready = new Set(readyPlan(current, roles).map(ticket => ticket.id));
    if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => !ready.has(id))) {
      throw new Error('Dispatch distinct ready ticket IDs; check board for planning blockers.');
    }
    options?.signal?.throwIfAborted();
    this.store.assertTarget(this.lease);
    const provider = await this.ensureProvider();
    const duties = ids.map(id => planTicket(current, id));
    const groups = [...new Set(duties.filter(ticket => !ticket.review).map(ticket => ticket.groupId!))];
    // Recovery may advance a stale group's generation. Reserve only afterwards.
    const roots = await Promise.all(groups.map(async group => [group, await this.getView(provider, group)] as const));
    const views = new Map(roots);
    options?.signal?.throwIfAborted();
    const routes: ExpertRoute[] = [];
    let reserved: SharedAssignment[] = [];
    let invoked = false;
    try {
      const status = await provider.status();
      for (const group of groups) assertHealthyView(status, group);
      this.store.assertTarget(this.lease);
      options?.signal?.throwIfAborted();
      const p1 = current.workspace.phase === 'P1';
      reserved = this.store.mutate((board, db) => reservePlan(board, db, ids, this.lease.session, roles, this.member, capacity), this.lease);
      for (const reservation of reserved) {
        const validate = () => {
          this.store.assertLease(this.lease);
          const board = this.store.view();
          if (board.closed || board.delivery?.state === 'pending') throw new Error('The provider relay cannot access a closed or recovering run.');
          const active = planTicket(board, reservation.id).active;
          if (active?.attemptId !== reservation.attemptId || active.authRev !== reservation.authRev ||
              active.runEpoch !== reservation.runEpoch || active.generation !== reservation.generation ||
              (active.state !== 'reserved' && active.state !== 'starting' && active.state !== 'active' && active.state !== 'unknown')) {
            throw new Error('The provider relay no longer owns an active attempt.');
          }
        };
        const departed = () => {
          const child = this.children.get(reservation.member);
          if (child) child.departed = true;
          this.kick();
        };
        const notification = () => {
          this.store.assertLease(this.lease);
          const ticket = planTicket(this.store.view(), reservation.id);
          if (![ticket.active, ...ticket.history].some(entry => entry?.attemptId === reservation.attemptId &&
            entry.runEpoch === reservation.runEpoch && entry.authRev === reservation.authRev && entry.member === reservation.member && entry.sid)) {
            throw new Error('The provider notification does not belong to an admitted attempt.');
          }
        };
        const group = reservation.group;
        const pinned = reservation.review && await serveReviewProvider(provider, group, reservation.review.snapshotId,
          pinnedReviewChanges(this.store, reservation.review), validate, departed);
        const view = pinned ? pinned.root : views.get(group)!;
        if (!pinned) {
          const native = status.views[group];
          if (!native || native.generation !== reservation.generation || native.cwd !== view.cwd || native.rootIdentity !== view.rootIdentity) {
            throw new Error('The mounted branch changed before native dispatch.');
          }
        }
        let attempt: SharedAssignment;
        try { attempt = this.store.mutate(board => startAttempt(board, reservation, view.cwd, view.rootIdentity), this.lease); }
        catch (error) { pinned?.close(); throw error; }
        const relay = pinned || serveProvider(provider, group, validate, departed,
          p1 ? () => this.kick() : undefined,
          p1 ? (id, changes) => assertSelectionSnapshot(this.store, group, id, changes) : undefined,
          p1 ? notification : undefined);
        const route: ExpertRoute = { kind: 'expert', member: attempt.member, parent: this.member, parentSid: this.lease.session, parentCwd: this.root,
          role: attempt.role.toLowerCase(), cwd: view.cwd, attempt, provider: relay.capability, jobMode: this.jobMode };
        routes.push(route);
        this.children.set(route.member, { attempt, relay });
      }
      const revoke = delegateRoutes(routes, (route, result) => this.finish(route.member, result), p1 ? route => {
        if (route.kind !== 'expert') throw new Error('Expected an expert route.');
        this.store.assertProduction(this.lease);
        const board = this.store.view();
        const ticket = planTicket(board, route.attempt.id);
        if (board.closed || board.paused || ticket.active?.attemptId !== route.attempt.attemptId ||
          logicalGroup(board, route.attempt.group).state !== 'active' || controlEntryBlockers(board, ticket, ticket.active).length) {
          throw new Error('The assigned duty changed before native execution.');
        }
      } : undefined);
      for (const route of routes) this.children.get(route.member)!.revoke = revoke;
      const board = this.store.view();
      this.observe(ctx);
      const tasks = routes.map(({ member, role, attempt }) => {
        const ticket = planTicket(board, attempt.id);
        const instructions = p1 ? sharedExpertPrompt(attempt, ticket.access)
          : 'Work only in your assigned shared workspace. Same-group changes are live: read before replacing files and coordinate overlapping work with native write to agent://<member>. No recursive dispatch. Use handoff with evidence to submit a verified contribution preview or report a blocker.';
        const continuation = p1 ? attemptContext(board, ticket.id) : undefined;
        const pin = attempt.review && pinnedReviewContext(board, attempt.review.snapshotId);
        if (attempt.review && !pin) throw new Error('The pinned review bindings changed before dispatch.');
        const review = attempt.review && pin && { snapshotId: attempt.review.snapshotId, tree: attempt.review.tree,
          proof: { criteria: pin.criteria, checks: pin.checks.map(({ criterion, check }) => ({ criterion, check })), repairOwners: pin.repairOwners } };
        return { name: member.slice(member.lastIndexOf('.') + 1), agent: role, isolated: false, solutionSpace: ticket.title,
          task: `${instructions}\n${JSON.stringify({ ticket: ticket.id, title: ticket.title, group: attempt.group, member,
            role: attempt.roleLabel ?? role, brief: ticket.brief, criteria: ticket.criteria, resources: ticket.resources,
            access: ticket.access, phase: attempt.phase, inputs: p1 ? ticket.inputs : undefined, outputs: p1 ? ticket.outputs : undefined,
            review, continuation })}` };
      });
      invoked = true;
      const result = await invoke<TaskToolDetails>({ context: JSON.stringify({ goal: board.goal, coordinator: this.member }), tasks }, options);
      const details = result.details;
      if (details) {
        for (const row of details.results) this.finish(row.id, row);
        for (const member of refusedDispatchMembers(details, routes.map(route => route.member))) this.refuse(member);
      } else if (p1) {
        for (const route of routes) this.finish(route.member, undefined);
      }
      await this.reconcile();
      return result;
    } catch (error) {
      if (!invoked) {
        for (const route of routes) this.forget(route.member);
        for (const attempt of reserved) this.settleUnstarted(attempt);
      } else if (current.workspace.phase === 'P1') {
        for (const route of routes) this.finish(route.member, undefined);
      }
      throw error;
    }
  }

  async drain(ctx: ExtensionContext) {
    this.closing = true;
    if (this.watch) { this.watch.ctx.clearTimer(this.watch.timer); this.watch = undefined; }
    this.unwatchJobs?.();
    try {
      await this.pulse;
      await this.reconcile();
    } finally { this.jobs?.close(); }
    const board = this.store.view();
    if (ctx.getAsyncJobSnapshot()?.running.length || board.tickets.some(t => t.active) ||
        (board.workspace?.phase === 'P1' && (this.children.size || pendingBranches(this.store)))) {
      throw new Error('Workspace still owns a live or unresolved attempt or job; its lease was not released.');
    }
    if (this.mounting && !this.provider) await this.mounting;
    if (this.provider) {
      const status = await this.provider.status();
      if (Object.values(status.views).some(view => view.writableHandles)) throw new Error('Workspace still owns writable handles.');
      await this.provider.close();
      this.store.clearProvider(this.lease, status.instance);
    }
    for (const member of this.children.keys()) this.forget(member);
    this.store.releaseCoordinator(this.lease);
  }
}