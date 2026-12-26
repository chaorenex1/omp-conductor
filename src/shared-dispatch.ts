import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { TaskPendingJobs } from '@oh-my-pi/pi-coding-agent/task/settings';
import type { AgentProgress, SingleResult, TaskToolDetails } from '@oh-my-pi/pi-coding-agent/task/task-details';
import { ContributionError, recoverGroup } from './checkpoints.ts';
import { flushOperations, reconcileTerminalOperations } from './contributions.ts';
import { closeAttempt, planTicket, readyPlan, requireActiveAttempt, reservePlan, startAttempt, type SharedAssignment } from './plan.ts';
import { prompt } from './prompts.ts';
import { reconcileBashJobs, type NativeJobAudit } from './shared-jobs.ts';
import { assertHealthyView, serveProvider } from './shared-provider.ts';
import { delegateRoutes, getExpertJobMode, initializationApproval, type CoordinatorRoute, type ExpertRoute } from './shared-route.ts';
import { mountWorkspace, WorkspaceError, type Workspace } from './workspace.ts';
import type { WorkspaceLease, WorkspaceStore } from './workspace-store.ts';

type Invoke = NonNullable<ExtensionContext['invokeTool']>;
type InvocationOptions = Parameters<Invoke>[1];
type Roles = Record<string, string> | undefined;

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
    task: `Study the current board and plan duties in English. Assign only ready tickets by ID. Use same-group mounted views for collaboration, wait for native jobs, and report previews without claiming delivery. Use ${route.parent} for user direction.\n\n${prompt('coordinator/shared-project')}`,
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
  private readonly children = new Map<string, {
    attempt: SharedAssignment;
    relay: { close(): void };
    revoke?: (member?: string) => void;
    departed?: boolean;
    terminal?: true;
    transferred?: ReadonlySet<string>;
  }>();
  private closing = false;
  private watch?: { ctx: ExtensionContext; timer: ReturnType<ExtensionContext['setInterval']> };
  private reconciling?: Promise<void>;

  constructor(readonly store: WorkspaceStore, readonly root: string, readonly lease: WorkspaceLease,
    readonly member: string, readonly parent: string, readonly approval?: string, private readonly jobMode: TaskPendingJobs = 'block',
    private readonly jobs?: NativeJobAudit) {}

  private async openProvider() {
    this.store.mutate(board => { board.workspace!.provider = { state: 'starting' }; }, this.lease);
    let provider: Workspace;
    try { provider = await mountWorkspace(this.store.baseline(), this.lease.runEpoch); }
    catch (error) {
      // mountWorkspace waits for the failed child to exit before it rejects.
      this.store.mutate(board => { delete board.workspace!.provider; }, this.lease);
      throw error;
    }
    this.provider = provider;
    const status = await provider.status();
    this.store.mutate(board => {
      board.workspace!.provider = { state: 'mounted', pid: status.pid, instance: status.instance };
    }, this.lease);
    return provider;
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
    if (!child || result?.id !== member) return;
    const active = planTicket(this.store.view(), child.attempt.id).active;
    if (!active?.sid) { this.refuse(member); return; }
    if (active.attemptId !== child.attempt.attemptId) { this.forget(member); return; }
    child.terminal = true;
    if (result.handedOffJobs?.length) child.transferred = new Set(result.handedOffJobs.map(job => job.id));
    if (child.transferred) child.departed = true;
  }

  reconcile() {
    if (!this.children.size || !this.provider) return Promise.resolve();
    this.reconciling ??= this.reconcileChildren(this.provider).finally(() => {
      this.reconciling = undefined;
      if (!this.children.size && this.watch) {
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
      const active = planTicket(board, child.attempt.id).active;
      const terminal = this.jobs?.terminalTask(member);
      if (active?.attemptId !== child.attempt.attemptId) { this.forget(member); continue; }
      if (!active.sid) {
        if (terminal) this.refuse(member);
        continue;
      }
      if (!child.departed || (!child.terminal && !terminal)) continue;
      const attempt = requireActiveAttempt(board, active, active.sid);
      try {
        if (this.jobs) await reconcileBashJobs(this.store, provider, attempt, this.jobs, { transferred: child.transferred });
        await flushOperations(this.store, provider, attempt);
        const status = await provider.status();
        assertHealthyView(status, attempt.group);
        this.store.mutate(current => { closeAttempt(current, attempt, 'missing-handoff'); }, this.lease);
        this.forget(member);
      } catch (error) {
        if ((error instanceof ContributionError || error instanceof WorkspaceError) &&
            ['WRITERS_PENDING', 'WORKSPACE_BUSY', 'WORKSPACE_IO_FAULT', 'AUDIT_UNKNOWN', 'PROVIDER_LOST'].includes(error.code)) continue;
        throw error;
      }
    }
  }

  async dispatch(ctx: ExtensionContext, ids: string[], roles: Roles, options: InvocationOptions) {
    const invoke = ctx.invokeTool;
    if (!invoke || this.closing) throw new Error('The coordinator cannot dispatch new duties.');
    await this.reconcile();
    this.store.assertLease(this.lease);
    const current = this.store.view();
    if (!current.workspace?.baselineId) throw new Error('Prepare the verified project baseline before dispatch.');
    const ready = new Set(readyPlan(current, roles).map(ticket => ticket.id));
    if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => !ready.has(id))) {
      throw new Error('Dispatch distinct ready ticket IDs; check board for planning blockers.');
    }
    options?.signal?.throwIfAborted();
    this.store.assertTarget(this.lease);
    this.mounting ??= this.openProvider().catch(error => {
      if (!this.provider) this.mounting = undefined;
      throw error;
    });
    const provider = await this.mounting;
    const groups = [...new Set(ids.map(id => planTicket(current, id).groupId!))];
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
      reserved = this.store.mutate((board, db) => reservePlan(board, db, ids, this.lease.session, roles, this.member), this.lease);
      for (const reservation of reserved) {
        const view = views.get(reservation.group)!;
        const native = status.views[reservation.group];
        if (!native || native.generation !== reservation.generation || native.cwd !== view.cwd || native.rootIdentity !== view.rootIdentity) {
          throw new Error('The mounted branch changed before native dispatch.');
        }
        const attempt = this.store.mutate(board => startAttempt(board, reservation, view.cwd, view.rootIdentity), this.lease);
        const relay = serveProvider(provider, attempt.group, () => {
          this.store.assertLease(this.lease);
          const active = planTicket(this.store.view(), attempt.id).active;
          if (!active || active.attemptId !== attempt.attemptId || active.authRev !== attempt.authRev ||
              active.runEpoch !== attempt.runEpoch || active.generation !== attempt.generation ||
              (active.state !== 'starting' && active.state !== 'active')) throw new Error('The provider relay no longer owns an active attempt.');
        }, () => {
          const child = this.children.get(attempt.member);
          if (child) child.departed = true;
        });
        const route: ExpertRoute = { kind: 'expert', member: attempt.member, parent: this.member, parentSid: this.lease.session, parentCwd: this.root,
          role: attempt.role.toLowerCase(), cwd: view.cwd, attempt, provider: relay.capability, jobMode: this.jobMode };
        routes.push(route);
        this.children.set(route.member, { attempt, relay });
      }
      const revoke = delegateRoutes(routes, (route, result) => this.finish(route.member, result));
      for (const route of routes) this.children.get(route.member)!.revoke = revoke;
      const board = this.store.view();
      this.watch ??= { ctx, timer: ctx.setInterval(() => {
        void this.reconcile().catch(error => {
          if (this.watch) { this.watch.ctx.clearTimer(this.watch.timer); this.watch = undefined; }
          ctx.ui.notify(`Workspace reconciliation failed: ${String(error)}`, 'error');
        });
      }, 150) };
      invoked = true;
      const result = await invoke<TaskToolDetails>({ context: JSON.stringify({ goal: board.goal, coordinator: this.member }),
        tasks: routes.map(({ member, role, attempt }) => {
          const ticket = planTicket(board, attempt.id);
          return { name: member.slice(member.lastIndexOf('.') + 1), agent: role, isolated: false, solutionSpace: ticket.title,
            task: `Work only in your assigned shared workspace. Same-group changes are live: read before replacing files and coordinate overlapping work with native write to agent://<member>. No recursive dispatch. Use handoff with evidence to submit a verified contribution preview or report a blocker.\n${JSON.stringify({ ticket: ticket.id,
              title: ticket.title, group: attempt.group, member, role: attempt.roleLabel ?? role, brief: ticket.brief, criteria: ticket.criteria,
              resources: ticket.resources, access: ticket.access, phase: attempt.phase })}` };
        }) }, options);
      const details = result.details;
      if (details) {
        for (const row of details.results) this.refuse(row.id);
        for (const member of refusedDispatchMembers(details, routes.map(route => route.member))) this.refuse(member);
      }
      await this.reconcile();
      return result;
    } catch (error) {
      if (!invoked) {
        for (const route of routes) this.forget(route.member);
        for (const attempt of reserved) this.settleUnstarted(attempt);
      }
      throw error;
    }
  }

  async drain(ctx: ExtensionContext) {
    this.closing = true;
    if (this.watch) { this.watch.ctx.clearTimer(this.watch.timer); this.watch = undefined; }
    try { await this.reconcile(); } finally { this.jobs?.close(); }
    if (ctx.getAsyncJobSnapshot()?.running.length || this.store.view().tickets.some(t => t.active)) {
      throw new Error('Workspace still owns a live or unresolved attempt or job; its lease was not released.');
    }
    if (this.mounting && !this.provider) await this.mounting;
    if (this.provider) {
      const status = await this.provider.status();
      if (Object.values(status.views).some(view => view.writableHandles)) throw new Error('Workspace still owns writable handles.');
      await this.provider.close();
      this.store.mutate(board => { delete board.workspace!.provider; }, this.lease);
    }
    for (const member of this.children.keys()) this.forget(member);
    this.store.mutate(board => { delete board.workspace!.coordinatorMember; }, this.lease);
    this.store.releaseCoordinator(this.lease);
  }
}