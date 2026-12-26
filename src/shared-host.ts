import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { directoryIdentity } from './baseline-git.ts';
import type { Board } from './model.ts';
import { bindAttempt, closeAttempt, planTicket } from './plan.ts';
import { registerPlanTools } from './plan-tools.ts';
import { catalog } from './policy.ts';
import { registerSharedApproval } from './shared-approval.ts';
import { installToolGate, takeNativeJobs, type ToolGate } from './shared-boundary.ts';
import { launchCoordinator, WorkspaceOwner } from './shared-dispatch.ts';
import { registerHandoff, SharedExpert } from './shared-expert.ts';
import { NativeJobAudit } from './shared-jobs.ts';
import { messageTarget, workspaceTools } from './shared-policy.ts';
import { registerProjectTool } from './shared-project.ts';
import { assertHealthyView, connectProvider } from './shared-provider.ts';
import { consumeRoute, grantSpawn } from './shared-route.ts';
import { openWorkspaceStore, type WorkspaceStore } from './workspace-store.ts';

type Session = { store: WorkspaceStore; sid: string; cwd: string; member: string } & (
  { kind: 'main' } | { kind: 'coordinator'; owner: WorkspaceOwner } | { kind: 'expert'; expert: SharedExpert }
);
const common = ['board', 'wait', 'write'];
const coordinatorTools = [...common, 'project', 'group', 'ticket', 'team_todo', 'task'];
const mainTools = [...common, 'task', 'todo'];
const expertTools = [...workspaceTools, 'board', 'wait', 'team_todo', 'handoff', 'yield'];

export default function registerSharedHost(pi: ExtensionAPI) {
  const root = process.env.OMP_CONDUCTOR_ROOT;
  const mode = process.env.OMP_CONDUCTOR_MODE;
  if (process.env.OMP_CONDUCTOR_P0 !== '1' || !root || (mode !== 'isolated' && mode !== 'local')) {
    throw new Error('Use the formal Conductor P0 launcher.');
  }
  let session: Session | undefined;
  let disableGate: (() => void) | undefined;
  let disableApproval: (() => void) | undefined;
  let roles: Record<string, string> | undefined;

  function current(ctx?: ExtensionContext) {
    const item = session;
    if (!item || (ctx && (ctx.sessionManager.getSessionId() !== item.sid || ctx.cwd !== item.cwd || ctx.agent.id !== item.member))) {
      throw new Error('Shared workspace session is not authorized.');
    }
    return item;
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

  registerPlanTools(pi, { store: ctx => current(ctx).store, authorize, roles: () => roles });
  registerProjectTool(pi, () => {
    const item = current();
    if (item.kind !== 'coordinator') throw new Error('Only the claimed coordinator may prepare the workspace.');
    item.store.assertLease(item.owner.lease);
    return item.owner;
  });
  registerHandoff(pi, () => {
    const item = current();
    if (item.kind !== 'expert') throw new Error('Handoff is available only to an admitted expert.');
    return item.expert;
  });

  const z = pi.zod;
  const parameters = z.object({ goal: z.string().optional(), resume: z.boolean().optional(), ids: z.array(z.string()).optional() }).strict();
  function registerTask() {
    pi.registerTool<typeof parameters>({
      name: 'task', label: 'Launch authorized workspace duties', loadMode: 'essential', approval: 'exec', parameters,
      description: 'Main: start with {goal} or {resume:true}. Claimed coordinator: dispatch ready tickets with {ids:[...]}. Native tools run only in their approved shared roots.',
      async execute(_call, input, signal, onUpdate, ctx) {
        const item = current(ctx);
        if (item.kind === 'main' && input.ids === undefined) return launchCoordinator(ctx, item.store, item.cwd, input, { signal, onUpdate });
        if (item.kind === 'coordinator' && input.ids && input.goal === undefined && input.resume === undefined) {
          return item.owner.dispatch(ctx, input.ids, roles, { signal, onUpdate });
        }
        throw new Error('This session cannot dispatch that native task.');
      },
    });
  }

  const gate: ToolGate = async (name, cwd, execute, args, editMode) => {
    const item = current();
    if (cwd !== item.cwd) throw new Error('The live OMP session directory is not its authorized root.');
    if (item.kind === 'expert') return item.expert.execute(name, cwd, execute, args, editMode);
    if (!(item.kind === 'main' ? mainTools : coordinatorTools).includes(name)) {
      throw new Error('The coordinator and Main do not execute production tools outside branch views.');
    }
    const board = item.store.view();
    if (item.kind === 'coordinator') item.store.assertLease(item.owner.lease);
    if (name === 'task' && !parameters.safeParse(args[1]).success) throw new Error('Only the workspace task dispatcher may invoke the native task tool.');
    if (name === 'write') {
      const input = args[1] as Record<string, unknown>;
      const target = messageTarget(input.path);
      const allowed = item.kind === 'main' ? target === board.workspace?.coordinatorMember && board.workspace?.coordinator
        : target === item.owner.parent || board.tickets.some(t => t.active?.member === target && t.active?.sid && t.active.state === 'active');
      if (!target || !allowed) throw new Error('Address an exact live team member; production file writes require a mounted view.');
    }
    return execute(...args);
  };

  pi.on('session_start', async (_event, ctx) => {
    const sid = ctx.sessionManager.getSessionId();
    const member = ctx.agent.id;
    const cwd = ctx.cwd;
    const enabled = pi.getActiveTools();
    let admitted: Session | undefined;
    let owner: WorkspaceOwner | undefined;
    let store: WorkspaceStore | undefined;
    let remote: ReturnType<typeof connectProvider> | undefined;
    const source = takeNativeJobs(sid);
    let jobs: NativeJobAudit | undefined;
    try {
      if (session) throw new Error('This extension already owns an OMP session.');
      const route = ctx.agent.kind === 'sub' ? consumeRoute(ctx) : undefined;
      if (!route && (ctx.agent.depth !== 0 || cwd !== root)) throw new Error('The main session is not at the verified project root.');
      store = openWorkspaceStore(root, mode);
      if (!route) admitted = { kind: 'main', store, sid, cwd, member };
      else if (route.kind === 'coordinator') {
        const board = store.view();
        const ws = board.workspace;
        if (!ws || board.closed || ws.goalId !== route.goalId || ws.runEpoch !== route.expectedEpoch || (ws.coordinator && !route.resume)) {
          throw new Error('The goal or owner changed after the coordinator launch was authorized.');
        }
        const lease = ws.coordinator ? store.takeoverCoordinator(sid, { goalId: ws.goalId, runEpoch: ws.runEpoch, session: ws.coordinator.session })
          : store.claimCoordinator(sid);
        if (source) jobs = new NativeJobAudit(source, member);
        owner = new WorkspaceOwner(store, root, lease, member, route.parent, route.approval, route.jobMode, jobs);
        if (ws.baselineId) store.assertTarget(lease);
        store.mutate(state => { state.workspace!.coordinatorMember = member; }, lease);
        admitted = { kind: 'coordinator', store, sid, cwd, member, owner };
      } else {
        remote = connectProvider(route.provider, route.attempt.group);
        const status = await remote.status();
        const view = status.views[route.attempt.group];
        if (status.backend !== 'winfsp' || status.epoch !== route.attempt.runEpoch || !view || view.cwd !== cwd ||
            view.rootIdentity !== route.attempt.rootIdentity || view.generation !== route.attempt.generation) {
          throw new Error('The native worker did not enter the authorized mount generation.');
        }
        assertHealthyView(status, route.attempt.group);
        const diskIdentity = directoryIdentity(cwd);
        if (source) jobs = new NativeJobAudit(source, member);
        const attempt = store.mutate(board => {
          if (board.workspace?.coordinator?.session !== route.parentSid || board.workspace.coordinatorMember !== route.parent ||
              board.workspace.provider?.state !== 'mounted' || board.workspace.provider.instance !== status.instance) {
            throw new Error('Expert authorization no longer belongs to the active coordinator and provider.');
          }
          return bindAttempt(board, route.attempt, sid);
        });
        admitted = { kind: 'expert', store, sid, cwd, member,
          expert: new SharedExpert(store, remote, attempt, ctx, diskIdentity, jobs, remote.departed) };
      }
      if (admitted.kind !== 'expert') {
        roles = catalog(pi.getAllTools().find(t => t.name === 'task')?.description ?? '');
        registerTask();
      }
      const produces = admitted.kind === 'expert' && planTicket(store.view(), admitted.expert.attempt.id).access === 'produce';
      const tools = admitted.kind === 'main' ? mainTools : admitted.kind === 'coordinator' ? coordinatorTools
        : expertTools.filter(name => (!workspaceTools.includes(name) || enabled.includes(name) || name === 'write') &&
          (produces || (name !== 'edit' && name !== 'ast_edit' && name !== 'bash')));
      await pi.setActiveTools(tools);
      ctx.ui.setStatus('conductor', `Conductor · Shared WinFsp P0 · ${admitted.kind}`);
      disableApproval = registerSharedApproval(ctx, route);
      disableGate = installToolGate(sid, ctx.agent, gate);
      session = admitted;
    } catch (error) {
      disableApproval?.();
      try {
        await pi.setActiveTools([]);
        if (owner) await owner.drain(ctx);
        if (admitted?.kind === 'expert') {
          const { expert } = admitted;
          expert.store.mutate(board => {
            closeAttempt(board, expert.attempt, 'interrupt', 'The authenticated session did not complete startup; no native tools were admitted.');
          });
        }
      } finally {
        jobs?.close();
        try { await remote?.close(); } finally { store?.close(); }
      }
      throw error;
    }
  });

  pi.on('before_subagent_spawn', (event, ctx) => {
    const item = session;
    if (!item || item.kind === 'expert') return { block: true, reason: 'No recursive or unclaimed workspace task authorization.' };
    return grantSpawn(ctx, event);
  });
  pi.on('tool_call', (_event, ctx) => {
    if (!session || session.sid !== ctx.sessionManager.getSessionId() || session.cwd !== ctx.cwd) {
      return { block: true, reason: 'Workspace admission has not completed for this session and root.' };
    }
  });
  pi.on('turn_end', async () => {
    if (session?.kind === 'coordinator') await session.owner.reconcile();
    if (session?.kind === 'expert') await session.expert.reconcile();
  });
  pi.on('session_shutdown', async (_event, ctx) => {
    const item = session;
    session = undefined;
    disableGate?.();
    disableApproval?.();
    try {
      if (item?.kind === 'coordinator') await item.owner.drain(ctx);
      if (item?.kind === 'expert') {
        try { await item.expert.shutdown(); } finally { await item.expert.workspace.close(); }
      }
    } finally { item?.store.close(); }
  });
}