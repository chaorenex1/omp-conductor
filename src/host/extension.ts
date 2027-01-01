import guidance from '../../prompts/guidance.json';
import { providerPath } from '../../bin/workspace-component.mjs';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { AsyncJob, AsyncJobManagerApi } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { AgentRegistry } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import type { SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';
import { directoryIdentity } from '../baseline/baseline-git.ts';
import { markFeedbackDelivered } from '../planning/control.ts';
import type { Board } from '../planning/model.ts';
import { mainBranchId, roleName } from '../planning/names.ts';
import { closeAttempt, currentGoalContext, executionMemberName, teamMemberName } from '../planning/plan.ts';
import { worktreeCapabilities } from '../publication/worktree-capabilities.ts';
import { prompt, rolePrompt } from '../resources/prompts.ts';
import { processIdentity } from '../storage/process-identity.ts';
import { assertWorkspaceProtocol, listTeams, openNamedTeam, openWorkspaceStore, teamByName,
  type WorkspaceLease, type WorkspaceStore } from '../storage/workspace-store.ts';
import { publicOmpTasks } from '../supervision/reports.ts';
import { directoryTeam } from '../tools/directory.ts';
import { registerHandoff, SharedExpert } from '../tools/expert.ts';
import { feedbackArguments, submitUserFeedback } from '../tools/feedback.ts';
import { registerMountedSearchHealth } from '../tools/mounted-search.ts';
import { registerPlanTools } from '../tools/plan-tools.ts';
import { prepareStartupBaseline, registerProjectTool } from '../tools/project.ts';
import { registerRecoveryCommands } from '../tools/recovery.ts';
import { registerSharedPanel } from '../ui/panel.ts';
import { ContributionError } from '../workspace/contribution-error.ts';
import { assertHealthyView, connectCoordinatorProvider, connectProvider, serveCoordinatorProvider, type ProviderRelay } from '../workspace/provider.ts';
import { assertWorkspaceAvailable, WorkspaceError, workspaceBackend, type Workspace, type WorkspaceStatus } from '../workspace/workspace.ts';
import { registerSharedApproval } from './approval.ts';
import { takeNativeJobs } from './boundary.ts';
import { bindPreparedExpert, WorkspaceOwner } from './dispatch.ts';
import { NativeJobAudit } from './jobs.ts';
import { retainMountedLanguageSession } from './mounted-lsp.ts';
import { currentExpertAttempt, exactNativeRef } from './peer.ts';
import { RuntimeAlerts, sendRuntimeAlert } from './runtime-alerts.ts';
import { bindDelegatedPeer, completeRouteStartup, consumeRoute, discoverNativeRoles, failRouteStartup, nativeWorkspaceResourceDisposer,
  registerNativeDelegate, registerNativeParent, routeSessionAuthority, type CoordinatorRoute, type ExpertRoute, type NativeTask } from './route.ts';

interface CoordinatorLaunch {
  id: string;
  runEpoch: number;
  parent: string;
  member: string;
  role?: string;
  callId: string;
  itemIndex: number;
  controller?: { pid: number; identity: string };
  phase: 'preparing' | 'ready' | 'admitted' | 'cleaning' | 'settled';
  job?: Pick<AsyncJob, 'id' | 'generation'>;
  cwd?: string;
  failure?: string;
  settledAt?: number;
}

declare module '../storage/workspace-store.ts' {
  interface WorkspaceState { coordinatorLaunch?: CoordinatorLaunch }
}

type Session = { sid: string; cwd: string; member: string; actor: ExtensionContext['agent'] } & (
  { kind: 'main'; instructions: string; manager: ExtensionContext['sessionManager']; jobs?: AsyncJobManagerApi } |
  { kind: 'coordinator'; store: WorkspaceStore; owner: WorkspaceOwner; jobs?: NativeJobAudit } |
  { kind: 'expert'; store: WorkspaceStore; expert: SharedExpert } |
  { kind: 'delegated'; store: WorkspaceStore; workspace: Workspace }
);
interface Startup {
  parentSid: string;
  member: string;
  name: string;
  callId: string;
  itemIndex: number;
  job?: Pick<AsyncJob, 'id' | 'generation'>;
  updateJob?: (job: NonNullable<CoordinatorLaunch['job']>) => void;
  teamId?: string;
  started?: true;
  ready?: true;
  done?: Promise<void>;
}
const common = ['board', 'board_query'];
const mainTools = [...common, 'reconcile'];
const coordinatorTools = [...common, 'project', 'group', 'ticket', 'team_todo'];
const expertTools = [...common, 'project', 'team_todo', 'handoff'];

type MountedViewIdentity = { cwd: string; rootIdentity: string; generation: number };

function matchingMountedView(status: WorkspaceStatus, epoch: number, group: string, expected: MountedViewIdentity) {
  const view = status.views[group];
  if (status.backend === workspaceBackend && status.epoch === epoch && view?.cwd === expected.cwd &&
      view.rootIdentity === expected.rootIdentity && view.generation === expected.generation) return view;
}

function mountedView(status: WorkspaceStatus, epoch: number, group: string, expected: MountedViewIdentity) {
  if (!matchingMountedView(status, epoch, group, expected)) {
    throw new Error('The native session did not enter the authorized mount generation.');
  }
  assertHealthyView(status, group);
}

function providerMatches(board: Board, status: WorkspaceStatus) {
  const ws = board.workspace;
  return ws?.runEpoch === status.epoch && ws.provider?.state === 'mounted' && ws.provider.instance === status.instance &&
    ws.provider.pid === status.pid && ws.provider.rootIdentity === status.rootIdentity && ws.provider.mountRoot === status.mountRoot;
}

async function expertMount(store: WorkspaceStore, remote: Pick<Workspace, 'status'>, route: ExpertRoute) {
  const status = await remote.status();
  mountedView(status, route.attempt.runEpoch, route.attempt.group, {
    cwd: route.cwd, rootIdentity: route.attempt.rootIdentity!, generation: route.attempt.generation!,
  });
  const board = store.view();
  const ws = board.workspace;
  if (!providerMatches(board, status) || ws?.coordinator?.session !== route.parentSid || ws.coordinatorMember !== route.parent) {
    throw new Error('Expert authorization no longer belongs to the active coordinator and provider.');
  }
  return status.instance;
}

// Reload replaces the extension API, not the runner. In-flight task items still
// refer to the original parent, so transfer the live host, not just its job IDs.
type RebindMain = (api: ExtensionAPI, ctx: ExtensionContext) => Promise<void>;
const reloadKey = Symbol.for('omp-conductor.shared.main-reload');
const host = globalThis as typeof globalThis & { [reloadKey]?: WeakMap<ExtensionContext['sessionManager'], RebindMain> };
const reloading = host[reloadKey] ??= new WeakMap();

export default function registerSharedHost(pi: ExtensionAPI) {
  if (!process.env.OMP_CONDUCTOR_ROOT) throw new Error(guidance.launcher);
  let started = false;
  pi.on('session_start', async (_event, ctx) => {
    if (started) throw new Error('This extension cannot admit another OMP session.');
    started = true;
    const rebind = ctx.agent.kind === 'main' && reloading.get(ctx.sessionManager);
    if (rebind) {
      providerPath();
      return rebind(pi, ctx);
    }
    await startHost(pi, ctx);
  });
}

function startHost(pi: ExtensionAPI, initial: ExtensionContext) {
  let projectRoot: string;
  let projectStore: WorkspaceStore | undefined;
  let session: Session | undefined;
  const lifetime = new AbortController();
  let unregisterParent: (() => void) | undefined;
  let unregisterApproval: (() => void) | undefined;
  let stopExpertNotices: (() => void) | undefined;
  let releaseMountedLanguage: (() => Promise<void>) | undefined;
  let unregisterPeer: (() => Promise<void>) | undefined;
  let detachCoordinator: (() => void) | undefined;
  const teams = new Map<string, { store: WorkspaceStore; epoch: number }>();
  const launches = new Map<string, Startup>();
  const pendingUnmounts = new Map<string, {
    owner: WorkspaceOwner; parentSid: string; launchId: string; running?: Promise<void>;
    detach: () => void; wake: () => void; released: boolean;
  }>();

  function sameHost(item: Session, ctx: ExtensionContext) {
    return ctx.cwd === item.cwd && ctx.agent.id === item.member && ctx.agent.kind === item.actor.kind &&
      ctx.agent.depth === item.actor.depth && ctx.agent.parentId === item.actor.parentId &&
      (item.kind !== 'main' || ctx.sessionManager === item.manager);
  }

  function current(ctx?: ExtensionContext) {
    const item = session;
    if (!item || (ctx && (!sameHost(item, ctx) || ctx.sessionManager.getSessionId() !== item.sid))) {
      throw new Error('Conductor session is not authorized.');
    }
    return item;
  }

  function selected(ctx: ExtensionContext, teamId?: string) {
    const item = current(ctx);
    if (item.kind !== 'main') {
      if (teamId !== undefined && teamId !== item.store.view().workspace?.goalId) throw new Error('This session belongs to a different team.');
      return item.store;
    }
    if (teamId === undefined) return projectStore ??= openWorkspaceStore(projectRoot);
    const known = teams.get(teamId);
    if (known && known.epoch === known.store.view().workspace?.runEpoch) return known.store;
    const store = openWorkspaceStore(projectRoot, teamId);
    try {
      teams.set(teamId, { store, epoch: store.view().workspace!.runEpoch });
    } catch (error) {
      store.close();
      throw error;
    }
    known?.store.close();
    return store;
  }

  function mainStore(ctx: ExtensionContext, teamId?: string) {
    if (current(ctx).kind !== 'main') throw new Error('Only Main can manage team workspaces.');
    return selected(ctx, teamId);
  }

  function authorize(ctx: ExtensionContext, access: 'read' | 'write', board: Board) {
    const item = current(ctx);
    if (item.kind === 'coordinator') {
      item.store.assertLease(item.owner.lease);
      return { actorSid: item.sid, member: item.member };
    }
    if (access === 'write') throw new Error('Only the workspace coordinator can change the plan.');
    if (item.kind === 'expert') return item.expert.identity(ctx, board);
    return { actorSid: item.sid };
  }

  function directory(ctx: ExtensionContext, teamName?: string) {
    const item = current(ctx);
    let mainSid = item.sid;
    if (item.kind !== 'main') {
      if (item.kind === 'delegated') throw new Error('A project member is required.');
      const own = item.store.view();
      if (item.kind === 'coordinator') item.store.assertLease(item.owner.lease);
      else currentExpertAttempt(own, item.expert.attempt, item.sid, item.actor.parentId!);
      if (!own.hostMainSid) throw new Error('No active Main for this team.');
      mainSid = own.hostMainSid;
    }
    const boards = listTeams(projectRoot);
    return (teamName ? [teamByName(boards, teamName)] : boards).map(board => directoryTeam(board, mainSid));
  }

  const planAuthority = {
    store: selected,
    directory,
    recoveryStore: mainStore,
    teams(ctx: ExtensionContext) { mainStore(ctx); return listTeams(projectRoot); },
    mainStarting(teamId?: string) {
      for (const launch of launches.values()) {
        if (launch.parentSid === session?.sid && !launch.ready && !launch.done && (teamId === undefined || launch.teamId === teamId)) return true;
      }
      return false;
    },
    authorize,
    reportIssueAvailable: () => pi.getActiveTools().includes('report_issue'),
    discoverRoles: () => discoverNativeRoles(current().sid),
    authorizeTodo(ctx: ExtensionContext, board: Board) {
      if (current(ctx).kind === 'main') throw new Error('Main reads team plans through the board.');
      return authorize(ctx, 'read', board);
    },
    nativeTasks(ctx: ExtensionContext, board: Board) {
      const item = current(ctx);
      if (item.kind === 'coordinator') return item.jobs?.manager.getAllJobs({ ownerId: item.member });
      const ws = board.workspace;
      const launch = ws?.coordinatorLaunch;
      if (item.kind !== 'main' || !item.jobs || board.hostMainSid !== item.sid || !ws?.coordinator ||
          !launch?.job || launch.runEpoch !== ws.runEpoch || launch.phase !== 'admitted' || launch.parent !== item.member) return;
      const parent = item.jobs.getJob(launch.job.id);
      if (parent?.generation !== launch.job.generation || parent.type !== 'task' || parent.ownerId !== item.member ||
          parent.agentId !== launch.member || parent.status !== 'running') return;
      return item.jobs.getAllJobs({ ownerId: launch.member }).filter(job => job.startTime >= parent.startTime);
    },
  };

  async function teardown(steps: (() => unknown)[], errors: unknown[] = []) {
    for (const step of steps) {
      try { await step(); } catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, errors.map(error => error instanceof Error ? error.message : String(error)).join('\n'));
  }

  async function retryUnmount(teamId: string, parentSid: string) {
    const pending = pendingUnmounts.get(teamId);
    if (!pending || pending.parentSid !== parentSid) return false;
    const { owner, launchId } = pending;
    const { store, lease } = owner;
    pending.running ??= (async () => {
      pending.released = false;
      const board = store.view();
      const launch = board.workspace?.coordinatorLaunch;
      if (board.hostMainSid !== parentSid || launch?.id !== launchId || launch.runEpoch !== lease.runEpoch ||
          launch.phase !== 'cleaning') throw new ContributionError('RECOVERY_REQUIRED', 'The original cleanup owner changed.');
      store.assertLease(lease);
      try { await owner.drain(); }
      catch (error) {
        const blocker = store.view().workspace?.cleanupProgress?.blockers.find(item => item.code === 'VIEWS_BUSY');
        if (blocker) throw new ContributionError('VIEWS_BUSY', blocker.reason);
        throw error;
      }
      store.settleCoordinatorLaunch(parentSid, launchId, lease.runEpoch);
      pending.detach();
      pendingUnmounts.delete(teamId);
      owner.closeStore();
    })().catch(error => {
      if (!(error instanceof ContributionError && error.code === 'VIEWS_BUSY')) {
        pending.detach();
        pending.released = false;
      }
      throw error;
    }).finally(() => {
      pending.running = undefined;
      // The last Close can race the VIEWS_BUSY reply on the same pipe.
      if (pending.released) pending.wake();
    });
    await pending.running;
    return true;
  }

  function requestCoordinator(task: NativeTask) {
    const id = crypto.randomUUID();
    launches.set(id, { parentSid: current().sid, member: task.member, name: task.name, callId: task.callId, itemIndex: task.itemIndex });
    return id;
  }

  async function prepareCoordinator(task: NativeTask, ctx: ExtensionContext) {
    const main = current(ctx);
    if (main.kind !== 'main') throw new Error('Only Main may start a coordinator.');
    const id = task.requestId ?? requestCoordinator(task);
    const launch = launches.get(id);
    if (!launch || launch.parentSid !== main.sid || launch.member !== task.member || launch.name !== task.name || launch.callId !== task.callId ||
        launch.itemIndex !== task.itemIndex) throw new Error('The native coordinator request is no longer registered.');
    launch.started = true;
    const signal = task.signal ? AbortSignal.any([task.signal, lifetime.signal]) : lifetime.signal;
    let store: WorkspaceStore | undefined;
    let owner: WorkspaceOwner | undefined;
    let relay: ProviderRelay | undefined;
    let detach: (() => void) | undefined;

    function warnCleanup(name: string, error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      const retry = error instanceof ContributionError && error.code === 'VIEWS_BUSY'
        ? ` Release the handles for automatic cleanup. If still blocked, use /reconcile recover ${name} in the original Main.` : '';
      ctx.ui.notify(`Team ${name} cleanup: ${detail}${retry}`, 'warning');
    }

    function terminal(failure?: unknown, cleanupVerified = true) {
      detach?.();
      return launch!.done ??= (async () => {
        try {
          if (!owner || !store) return;
          const { lease } = owner;
          const board = store.view();
          const ws = board.workspace;
          if (ws?.runEpoch !== lease.runEpoch || ws.coordinatorLaunch?.id !== id) return;
          await teardown([
            async () => {
              // After transfer, only the bound owner can stop its workers and release the lease.
              if (ws.coordinator?.session === lease.session) {
                try { await owner!.drain(); }
                catch (error) { failure ??= error; throw error; }
              }
            },
            () => store!.settleCoordinatorLaunch(main.sid, id, lease.runEpoch,
              failure === undefined ? undefined : failure instanceof Error ? failure.message : String(failure)),
          ]);
          // Only this launch still holds the native control pipe after its worker exits.
          // Retry only after job drain and reservation checks; drain rechecks writers and checkpoints.
          const progress = ws.cleanupProgress;
          if (cleanupVerified && !lifetime.signal.aborted && owner.provider && ws.coordinator && board.hostMainSid === main.sid &&
              ws.coordinatorMember === task.member && progress?.stage === 'blocked' && progress.goalId === lease.goalId &&
              progress.runEpoch === lease.runEpoch && progress.coordinatorSession === ws.coordinator.session &&
              progress.completed.includes('checking') && progress.blockers.some(item => item.code === 'VIEWS_BUSY')) {
            const cleanup = new WorkspaceOwner(store, projectRoot, { ...lease, session: progress.coordinatorSession }, task.member, main.member);
            const provider = owner.provider;
            cleanup.attachProvider(provider);
            const name = teamMemberName(task.member);
            const wake = () => {
              const entry = pendingUnmounts.get(lease.goalId);
              if (lifetime.signal.aborted || entry?.owner !== cleanup) return;
              if (entry.running) { entry.released = true; return; }
              void retryUnmount(lease.goalId, main.sid).then(released => {
                if (released && !lifetime.signal.aborted) ctx.ui.notify(`Team ${name} cleanup: workspace unmounted.`, 'info');
              }, error => {
                if (!lifetime.signal.aborted && !(error instanceof ContributionError && error.code === 'VIEWS_BUSY'))
                  warnCleanup(name, error);
              });
            };
            // A writer can block checkpointing before the provider gets a close request.
            const detachIdle = provider.onHandlesReleased?.(wake);
            const detachWriters = provider.onWritersReleased?.(wake);
            pendingUnmounts.set(lease.goalId, { owner: cleanup, parentSid: main.sid, launchId: id, wake, released: false,
              detach() { detachIdle?.(); detachWriters?.(); } });
            owner = undefined;
            store = undefined;
            await retryUnmount(lease.goalId, main.sid);
          }
        } finally {
          relay?.close();
          if (owner) owner.closeStore();
          else store?.close();
          launches.delete(id);
        }
      })();
    }

    try {
      task.onPrepared?.(id);
      signal.throwIfAborted();
      assertWorkspaceProtocol(projectRoot);
      const { issue, volume } = worktreeCapabilities(projectRoot);
      const required = process.platform === 'win32' ? 'NTFS' : process.platform === 'darwin' ? 'apfs' : undefined;
      if (issue || !volume || (required && volume.fileSystem !== required))
        throw new Error(`Workspace publication requires a verifiable ${required ?? 'POSIX'} root. ${issue?.reason ?? volume?.fileSystem ?? ''}`);
      await assertWorkspaceAvailable();
      signal.throwIfAborted();
      if (current(ctx) !== main) throw new Error('The Main session changed during workspace preparation.');
      store = openNamedTeam(projectRoot, task.generatedName ? { generated: task.name } : { requested: task.name }, task.assignment, task.context);
      const { goalId } = store.view().workspace!;
      launch.teamId = goalId;
      const controller = { pid: process.pid, identity: processIdentity(process.pid) };
      const lease = store.claimCoordinator(crypto.randomUUID(), board => {
        const ws = board.workspace!;
        ws.coordinatorMember = task.member;
        board.hostMainSid = main.sid;
        ws.coordinatorLaunch = { id, runEpoch: ws.runEpoch, parent: main.member, member: task.member, role: task.role,
          callId: task.callId, itemIndex: task.itemIndex, controller, job: launch.job, phase: 'preparing' };
      }, { preparation: true });
      const team = store;
      if (task.onPrepared) launch.updateJob = job => team.mutate(board => {
        const row = board.workspace?.coordinatorLaunch;
        if (row?.id === id && row.runEpoch === lease.runEpoch && row.parent === main.member) row.job = job;
      });
      owner = new WorkspaceOwner(team, projectRoot, lease, task.member, main.member);
      const stopped = new AbortController();
      const preparationSignal = AbortSignal.any([signal, stopped.signal]);
      const check = () => {
        preparationSignal.throwIfAborted();
        team.assertLease(lease);
        const board = team.view();
        if (board.closed || board.control?.mode === 'stopping' || board.control?.mode === 'stopped') {
          throw new Error('The team was stopped before coordinator admission.');
        }
      };
      detach = team.watchSignals(event => {
        if (event.goalId !== lease.goalId || event.runEpoch !== lease.runEpoch) return;
        try { check(); } catch (error) { stopped.abort(error); }
      });
      await prepareStartupBaseline(owner, { signal: preparationSignal });
      check();
      const view = await owner.prepareCoordinator(preparationSignal);
      check();
      const status = await owner.provider!.status();
      check();
      mountedView(status, lease.runEpoch, mainBranchId(team.view()), view);
      if (!providerMatches(team.view(), status)) throw new Error('The prepared mainline provider no longer matches its registration.');
      const diskIdentity = directoryIdentity(view.cwd);
      relay = serveCoordinatorProvider(owner.provider!, () => {
        const board = team.view();
        const ws = board.workspace;
        if (ws?.goalId !== lease.goalId || ws.coordinatorLaunch?.id !== id || !ws.coordinator || !providerMatches(board, status)) {
          throw new Error('The coordinator provider capability no longer belongs to this team run.');
        }
      });
      team.mutate(board => {
        const row = board.workspace!.coordinatorLaunch!;
        row.cwd = view.cwd;
        row.phase = 'ready';
      }, lease);
      const route: CoordinatorRoute = { kind: 'coordinator', member: task.member, parent: main.member, parentSid: main.sid,
        parentCwd: main.cwd, role: task.role, callId: task.callId, itemIndex: task.itemIndex,
        goalId: lease.goalId, lease, provider: relay.capability, diskIdentity, ...view };
      detach();
      detach = undefined;
      launch.ready = true;
      return { route, alerts: runtimeAlerts(ctx, route), revalidate: check, terminal(result: SingleResult | undefined, invoked: boolean, cleanupError?: unknown) {
        const failure = cleanupError ?? (!invoked ? 'The native coordinator never entered its directory.' :
          result && result.exitCode !== 0 ? result.stderr || `Native coordinator exited with code ${result.exitCode}.` : undefined);
        void terminal(failure, cleanupError === undefined).catch(error => warnCleanup(teamMemberName(task.member), error));
      } };
    } catch (error) {
      await teardown([() => terminal(error)], [error]);
      throw error;
    }
  }

  function watchExpert(item: Extract<Session, { kind: 'expert' }>) {
    const { attempt } = item.expert;
    const goalId = item.store.view().workspace!.goalId;
    let revision = attempt.revokedByGoalRevision ?? 0;
    return item.store.watchSignals(signal => {
      if (session !== item || signal.type !== 'authority' || signal.goalId !== goalId || signal.runEpoch !== attempt.runEpoch) return;
      const active = item.store.view().executions?.find(execution => execution.id === attempt.id)?.active;
      const next = active?.revokedByGoalRevision;
      if (active?.attemptId !== attempt.attemptId || next === undefined || next <= revision) return;
      revision = next;
      pi.sendMessage({ customType: 'conductor-goal-revision', display: false,
        content: prompt('events/expert-goal-revision-notice', { revision: String(next) }) }, { triggerTurn: true, deliverAs: 'aside' });
    });
  }

  function runtimeAlerts(ctx: ExtensionContext, route: CoordinatorRoute | ExpertRoute) {
    const parent = session;
    const currentParent = () => session === parent && parent?.sid === route.parentSid &&
      parent.member === route.parent && ctx.sessionManager.getSessionId() === route.parentSid;
    async function notify(text: string, irc: boolean) {
      if (!currentParent()) return;
      let handoff = '';
      if (route.kind === 'expert' && parent?.kind === 'coordinator') {
        const board = parent.store.view();
        if (board.workspace?.runEpoch !== route.attempt.runEpoch || board.workspace.coordinator?.session !== parent.sid ||
            board.control?.mode === 'stopping' || board.control?.mode === 'stopped' ||
            board.preparations?.some(row => row.id === route.preparationId && row.cancelRequestedAt !== undefined)) return;
        const execution = board.executions?.find(row => row.id === route.attempt.id);
        const report = execution?.history.find(row => row.attemptId === route.attempt.attemptId)?.report;
        handoff = `; final handoff: ${report?.outcome ?? 'not recorded'}`;
      }
      const body = `[Conductor runtime] ${route.member}: ${text}${handoff}`;
      await sendRuntimeAlert(route.member, route.parent, body, irc, () => {
        if (currentParent()) pi.sendMessage({ customType: 'conductor-runtime', display: false, content: body },
          { triggerTurn: true, deliverAs: 'aside' });
      });
    }
    return (irc: boolean) => new RuntimeAlerts(text => {
      void notify(text, irc).catch(() => {
        if (currentParent()) ctx.ui.notify(`Runtime notice delivery failed for ${route.member}: ${text}`, 'warning');
      });
    });
  }

  function registerMainParent(ctx: ExtensionContext) {
    return registerNativeParent(ctx, task => prepareCoordinator(task, ctx),
      requestCoordinator, (id, job) => {
        const launch = launches.get(id);
        if (!launch) return;
        // A rejected or queued spawn may never reach prepareCoordinator. Once
        // preparation begins, only terminal() can release its resources.
        const retireUnstarted = () => { if (!launch.started) launches.delete(id); };
        if (!job) return retireUnstarted();
        if (job.type !== 'task' || job.ownerId !== ctx.agent.id || job.agentId !== launch.member || job.toolCallId !== launch.callId) {
          retireUnstarted();
          throw new Error('The native job does not match the original coordinator request.');
        }
        launch.job = { id: job.id, generation: job.generation };
        if (!launch.started) void job.promise.then(retireUnstarted, retireUnstarted);
        if (!launch.done) launch.updateJob?.(launch.job);
      });
  }

  // OMP keeps the runner and its tools when it switches transcripts. Only a
  // lifecycle event from that runner may replace Main's session binding.
  function switchMain(_event: unknown, ctx: ExtensionContext) {
    const previous = session;
    if (previous?.kind !== 'main') return;
    if (!sameHost(previous, ctx)) throw new Error('Conductor session is not authorized.');
    const sid = ctx.sessionManager.getSessionId();
    if (sid !== previous.sid) {
      const release = registerMainParent(ctx);
      let stopApproval;
      try { stopApproval = registerSharedApproval(ctx); }
      catch (error) { release(); throw error; }
      unregisterParent?.();
      unregisterApproval?.();
      unregisterParent = release;
      unregisterApproval = stopApproval;
      // In-flight cleanup must still settle under the original Main SID.
      session = { ...previous, sid };
    }
    ctx.ui.setStatus('conductor', 'Conductor · Main');
  }

  async function registerMainTools(jobs: AsyncJobManagerApi | undefined) {
    const native = pi.getActiveTools();
    registerPlanTools(pi, planAuthority, 'main', true);
    const registerReconcile = registerRecoveryCommands(pi, mainStore,
      (context, teamId) => retryUnmount(teamId, current(context).sid));
    registerReconcile();
    await pi.setActiveTools([...new Set([...native, ...mainTools])]);
    registerSharedPanel(pi, mainStore, {
      teams: planAuthority.teams,
      directoryTeam: board => directoryTeam(board, current().sid),
      tasks(context, board) {
        const jobs = planAuthority.nativeTasks(context, board);
        return jobs && publicOmpTasks(board, jobs);
      },
      watchJobs(refresh) {
        const stopJobs = jobs?.onJobsChanged(refresh);
        const stopMembers = AgentRegistry.global().onChange(event => {
          if (event.type !== 'metadata_changed') refresh();
        });
        return () => { stopMembers(); stopJobs?.(); };
      },
      lifetime: lifetime.signal,
      reportIssueAvailable: planAuthority.reportIssueAvailable,
      mainStarting: planAuthority.mainStarting,
    });
    pi.registerCommand('feedback', { description: prompt('commands/feedback'), async handler(args, context) {
      recordFeedback(args, context);
    } });
  }

  async function start(ctx: ExtensionContext) {
    const sid = ctx.sessionManager.getSessionId();
    const { cwd } = ctx;
    const member = ctx.agent.id;
    const { resumeSid, routed, approval, peerMessaging } = routeSessionAuthority();
    if (ctx.agent.kind === 'sub' && !routed) return;
    let admitted: Session | undefined;
    let workspace: Workspace | undefined;
    let disconnectCoordinator: (() => void) | undefined;
    let owner: WorkspaceOwner | undefined;
    let store: WorkspaceStore | undefined;
    let audit: NativeJobAudit | undefined;
    let boundExpert: ExpertRoute | undefined;
    let diskIdentity: string | undefined;
    let verifyResume: (() => Promise<void>) | undefined;
    try {
      lifetime.signal.throwIfAborted();
      const route = ctx.agent.kind === 'sub' ? consumeRoute(ctx) : undefined;
      if (!route && (ctx.agent.kind !== 'main' || ctx.agent.depth !== 0)) throw new Error('Expected a main session.');
      // Verify the installed binary before any database upgrade, including offline recovery without a mount.
      providerPath();
      // ACP and restored sessions can open a different project from the launch directory.
      projectRoot = !route ? cwd : route.kind === 'coordinator' ? route.parentCwd :
        route.kind === 'expert' ? route.projectRoot : route.delegation.expert.projectRoot;
      const teamId = route?.kind === 'coordinator' ? route.goalId : route?.kind === 'expert' ? route.teamId : route?.delegation.expert.teamId;
      const binding = { sid, cwd, member, actor: ctx.agent };
      const jobs = takeNativeJobs(sid);
      if (!route) admitted = { kind: 'main', ...binding, instructions: rolePrompt('main'), manager: ctx.sessionManager, jobs };
      else if (route.kind === 'coordinator') {
        store = openWorkspaceStore(projectRoot, teamId);
        const pending = (board: Board) => {
          const ws = board.workspace;
          const row = ws?.coordinatorLaunch;
          if (ws?.goalId !== route.goalId || ws.runEpoch !== route.lease.runEpoch || ws.coordinatorMember !== member ||
              board.hostMainSid !== route.parentSid || row?.phase !== 'ready' || row.parent !== route.parent || row.cwd !== cwd ||
              row.callId !== route.callId || row.itemIndex !== route.itemIndex || board.closed || board.control?.mode === 'stopping' ||
              board.control?.mode === 'stopped') throw new Error('The original coordinator launch no longer owns admission.');
        };
        const team = store;
        team.assertLease(route.lease);
        pending(team.view());
        const remote = connectCoordinatorProvider(route.provider);
        disconnectCoordinator = remote.disconnect;
        const status = await remote.status();
        lifetime.signal.throwIfAborted();
        mountedView(status, route.lease.runEpoch, mainBranchId(team.view()), route);
        diskIdentity = directoryIdentity(cwd);
        if (!providerMatches(team.view(), status) || diskIdentity !== route.diskIdentity) {
          throw new Error('The coordinator mount changed before admission.');
        }
        pending(team.view());
        const lease = team.bindCoordinator(route.lease, sid);
        audit = jobs && new NativeJobAudit(jobs, member);
        owner = new WorkspaceOwner(team, projectRoot, lease, member, route.parent, audit);
        owner.attachProvider(remote);
        detachCoordinator = remote.disconnect;
        admitted = { kind: 'coordinator', ...binding, store, owner, jobs: audit };
      } else if (route.kind === 'delegated') {
        store = openWorkspaceStore(projectRoot, teamId);
        const { expert, expertSid } = route.delegation;
        const remote = connectProvider(expert.provider, expert.attempt.group);
        workspace = remote;
        await expertMount(store, remote, expert);
        currentExpertAttempt(store.view(), expert.attempt, expertSid, expert.parent);
        admitted = { kind: 'delegated', ...binding, store, workspace };
      } else {
        store = openWorkspaceStore(projectRoot, teamId);
        const team = store;
        const remote = connectProvider(route.provider, route.attempt.group);
        workspace = remote;
        const instance = await expertMount(team, remote, route);
        const expertDiskIdentity = diskIdentity = directoryIdentity(cwd);
        lifetime.signal.throwIfAborted();
        const attempt = resumeSid ? currentExpertAttempt(team.view(), route.attempt, sid, route.parent) : team.mutate(board => {
          if (board.workspace?.coordinator?.session !== route.parentSid || board.workspace.coordinatorMember !== route.parent ||
              board.workspace.provider?.instance !== instance) throw new Error('The expert provider changed before admission.');
          return route.attempt = bindPreparedExpert(board, route, sid);
        });
        if (!resumeSid) boundExpert = route;
        verifyResume = async () => {
          const resumed = openWorkspaceStore(projectRoot, route.teamId);
          const provider = connectProvider(route.provider, attempt.group);
          try {
            await expertMount(resumed, provider, route);
            if (directoryIdentity(cwd) !== expertDiskIdentity) throw new Error('The parked expert mount identity changed.');
            currentExpertAttempt(resumed.view(), attempt, sid, route.parent);
          } finally { try { await provider.close(); } finally { resumed.close(); } }
        };
        admitted = { kind: 'expert', ...binding, store, expert: new SharedExpert(team, remote, attempt, ctx, expertDiskIdentity, remote.departed) };
      }
      lifetime.signal.throwIfAborted();
      session = admitted;
      if (route && admitted.kind !== 'main') {
        const item = admitted;
        const mountedRoute = route.kind === 'delegated' ? route.delegation.expert : route;
        const mainline = mountedRoute.kind === 'coordinator';
        const group = mainline ? mainBranchId(item.store.view()) : mountedRoute.attempt.group;
        const epoch = mainline ? mountedRoute.lease.runEpoch : mountedRoute.attempt.runEpoch;
        const expected = mainline ? mountedRoute : { cwd, rootIdentity: mountedRoute.attempt.rootIdentity!,
          generation: mountedRoute.attempt.generation! };
        const provider = item.kind === 'coordinator' ? item.owner.provider! :
          item.kind === 'expert' ? item.expert.workspace : item.workspace;
        releaseMountedLanguage = await retainMountedLanguageSession(sid, { ...expected, epoch, diskIdentity: diskIdentity ?? directoryIdentity(cwd) });
        registerMountedSearchHealth(pi, async caller => {
          if (session !== item || !sameHost(item, caller) || caller.sessionManager.getSessionId() !== sid) return;
          // This read-only observation must not add a tool approval or veto.
          const status = await provider.status(AbortSignal.timeout(5_000)).catch((error: unknown) => {
            if (!(error instanceof WorkspaceError) && !(error instanceof DOMException && error.name === 'TimeoutError')) throw error;
          });
          if (session === item) return status ? matchingMountedView(status, epoch, group, expected) ?? null : null;
        });
      }
      unregisterApproval = registerSharedApproval(ctx, route, approval);
      if (admitted.kind === 'main') await registerMainTools(jobs);
      else if (admitted.kind !== 'delegated') {
        const native = pi.getActiveTools();
        const role = admitted.kind;
        const project = role === 'coordinator' ? coordinatorTools : expertTools;
        const registerTodo = registerPlanTools(pi, planAuthority, role, peerMessaging);
        if (role === 'expert') registerHandoff(pi, () => {
          const item = current();
          if (item.kind !== 'expert') throw new Error('Handoff requires an admitted expert.');
          return item.expert;
        });
        registerTodo();
        registerProjectTool(pi, () => {
          const item = current();
          if (item.kind === 'expert') return { store: item.store, attempt: item.expert.attempt, sid: item.sid };
          if (item.kind !== 'coordinator') throw new Error('This session cannot access the project.');
          const { owner } = item;
          owner.store.assertLease(owner.lease);
          return { root: projectRoot, store: owner.store, lease: owner.lease, workspace: owner.provider!, runTool: owner.runTool.bind(owner) };
        }, role, peerMessaging);
        await pi.setActiveTools([...new Set([...native, ...project])]);
      }
      lifetime.signal.throwIfAborted();
      if (admitted.kind === 'main') {
        unregisterParent = registerMainParent(ctx);
      } else if (admitted.kind === 'coordinator') {
        const { owner } = admitted;
        const expertTask = (task: NativeTask) => {
          const name = task.name;
          if (name.endsWith('Expert')) return task;
          const prior = owner.store.view().executions?.find(row => (row.active || row.history.at(-1)?.state === 'interrupted') &&
            (row.name === name || executionMemberName(row) === name));
          return { ...task, name: prior?.name ?? roleName(name, 'Expert') };
        };
        unregisterParent = registerNativeParent(ctx, async task => {
          const grant = await owner.prepareExpert(expertTask(task));
          return { ...grant, alerts: runtimeAlerts(ctx, grant.route) };
        }, task => owner.requestExpert(expertTask(task)), (id, job) => owner.observeExpertJob(id, job));
        const notice = (text: string, customType = 'conductor-notice') => {
          if (session !== admitted) return false;
          owner.store.assertLease(owner.lease);
          pi.sendMessage({ customType, display: false, content: text }, { triggerTurn: true, deliverAs: 'aside' });
          return true;
        };
        owner.store.mutate(board => {
          const row = board.workspace!.coordinatorLaunch!;
          if (row.phase !== 'ready' || board.closed || board.control?.mode === 'stopping' || board.control?.mode === 'stopped') {
            throw new Error('The original coordinator was stopped before admission completed.');
          }
          row.phase = 'admitted';
        }, owner.lease);
        owner.observe(ctx, feedback => {
          if (notice(prompt('events/user-feedback', { id: String(feedback.feedbackId), text: feedback.text }), 'conductor-feedback')) {
            owner.store.mutate(board => markFeedbackDelivered(board, feedback.feedbackId), owner.lease);
          }
        }, text => { notice(text); });
      } else if (route?.kind === 'expert' && admitted.kind === 'expert') {
        unregisterParent = registerNativeDelegate(ctx, route, sid);
        stopExpertNotices = watchExpert(admitted);
        const board = admitted.store.view();
        if (route.preparationId !== undefined && board.preparations?.some(row =>
          row.id === route.preparationId && row.cancelRequestedAt !== undefined)) {
          throw new Error('The original expert job received a cancellation request before session admission completed.');
        }
        currentExpertAttempt(board, route.attempt, sid, route.parent);
      } else if (route?.kind === 'delegated') {
        const { expert, expertSid, outerCallId } = route.delegation;
        unregisterParent = registerNativeDelegate(ctx, expert, expertSid, route.delegation);
        const ref = exactNativeRef(member, sid, cwd, route.parent);
        if (!ref?.session) throw new Error('The delegated session has no live native agent reference.');
        unregisterPeer = await bindDelegatedPeer({ sid, member, cwd, parent: route.parent, generation: ref.generation, expertSid, outerCallId });
      }
      ctx.ui.setStatus('conductor', admitted.kind === 'main' ? 'Conductor · Main' : `Conductor · ${workspaceBackend} · ${admitted.kind}`);
      if (route) completeRouteStartup(ctx, verifyResume);
    } catch (error) {
      if (ctx.agent.kind === 'sub') failRouteStartup(ctx, error);
      if (session && session !== admitted) throw error;
      session = undefined;
      await teardown([
        () => unregisterParent?.(),
        () => unregisterApproval?.(),
        () => stopExpertNotices?.(),
        () => unregisterPeer?.(),
        () => boundExpert && store?.mutate(board => closeAttempt(board, boundExpert!.attempt, 'interrupt', 'Native session admission failed.')),
        () => owner ? owner.drain(ctx, releaseMountedLanguage) : releaseMountedLanguage?.(),
        () => { if (!owner) audit?.close(); },
        () => disconnectCoordinator?.(),
        () => workspace?.close(),
        () => owner ? owner.closeStore() : store?.close(),
      ], [error]);
    }
  }

  function recordFeedback(args: string, ctx: ExtensionContext) {
    const main = current(ctx);
    if (main.kind !== 'main') throw new Error('Only Main can receive user feedback.');
    const selector = /^\s*(\S+)\s+/.exec(args);
    if (!selector) throw new Error(guidance.feedbackUsage);
    const name = selector[1]!;
    const request = feedbackArguments(args.slice(selector[0].length));
    const team = teamByName(listTeams(projectRoot), name);
    const receipt = submitUserFeedback(mainStore(ctx, team.workspace!.goalId), main.sid, request.text, request.intent, request.supersedes);
    ctx.ui.notify(`Team ${name} · feedback #${receipt.feedbackId} recorded.`, 'info');
  }

  async function rebindMain(api: ExtensionAPI, ctx: ExtensionContext) {
    const item = current(ctx);
    if (item.kind !== 'main') throw new Error('Only Main can reload the team host.');
    reloading.delete(item.manager);
    pi = api;
    bindEvents();
    item.instructions = rolePrompt('main');
    await registerMainTools(item.jobs);
    ctx.ui.setStatus('conductor', 'Conductor · Main');
  }

  function bindEvents() {
    pi.on('session_switch', switchMain);
    pi.on('session_branch', switchMain);
    pi.on('input', (event, ctx) => {
      if (session?.kind !== 'main' || event.source === 'extension' || !event.text.trim()) return;
      current(ctx);
      const feedback = /^\s*\/feedback(?:\s+|$)/.exec(event.text);
      if (feedback) {
        recordFeedback(event.text.slice(feedback[0].length), ctx);
        return { handled: true };
      }
    });
    pi.on('before_agent_start', (event, ctx) => {
      if (!session || session.kind === 'delegated') return;
      const item = current(ctx);
      const instructions = item.kind === 'main' ? item.instructions : currentGoalContext(item.store.view());
      return { systemPrompt: [...event.systemPrompt, instructions] };
    });
    pi.on('turn_end', async () => {
      if (session?.kind === 'coordinator') await session.owner.reconcile();
    });
    pi.on('session_shutdown', (event, ctx) => {
      if (lifetime.signal.aborted) return;
      if (event.reason === 'reload' && session?.kind === 'main') {
        current(ctx);
        reloading.set(session.manager, rebindMain);
        return;
      }
      return shutdown(ctx);
    });
  }

  async function shutdown(ctx: ExtensionContext) {
    lifetime.abort();
    const item = session;
    const disposeNativeResources = item?.kind === 'coordinator' ? nativeWorkspaceResourceDisposer(ctx) : undefined;
    session = undefined;
    await teardown([
      () => unregisterParent?.(),
      () => unregisterApproval?.(),
      () => stopExpertNotices?.(),
      () => unregisterPeer?.(),
      () => {
        if (item?.kind === 'coordinator') return item.owner.drain(ctx, async () => {
          await disposeNativeResources?.();
          await releaseMountedLanguage?.();
        });
        if (item?.kind === 'expert') return item.expert.shutdown();
        if (item?.kind === 'main' && item.jobs) for (const launch of launches.values()) {
          if (!launch.job) continue;
          const job = item.jobs.getJob(launch.job.id);
          if (job?.type === 'task' && job.status === 'running' && job.generation === launch.job.generation &&
              job.ownerId === item.member && job.agentId === launch.member) {
            const filter = { ownerId: item.member, conductorGeneration: job.generation };
            item.jobs.cancel(job.id, filter);
          }
        }
      },
      () => detachCoordinator?.(),
      () => {
        if (item?.kind === 'expert') return item.expert.workspace.close();
        if (item?.kind === 'delegated') return item.workspace.close();
      },
      async () => {
        try {
          await teardown([...pendingUnmounts].map(([id, entry]) => () => retryUnmount(id, entry.parentSid)));
        } finally {
          for (const { owner, detach } of pendingUnmounts.values()) {
            detach();
            owner.closeStore();
          }
          pendingUnmounts.clear();
          for (const { store } of teams.values()) store.close();
          teams.clear();
        }
      },
      () => projectStore?.close(),
      () => {
        if (item?.kind === 'coordinator') item.owner.closeStore();
        else if (item && item.kind !== 'main') item.store.close();
      },
    ]);
  }

  bindEvents();
  return start(initial);
}
