import guidance from '../../prompts/guidance.json';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { findScopedSettings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { cfgTaskMaxConcurrency } from '@oh-my-pi/pi-coding-agent/task/settings';
import { directoryIdentity } from '../baseline/baseline-git.ts';
import { collaborationBoard } from '../collaboration/collaboration.ts';
import { markFeedbackDelivered } from '../planning/control.ts';
import type { Board } from '../planning/model.ts';
import { assertTeamName, bindAttempt, closeAttempt, planTicket } from '../planning/plan.ts';
import { registerPlanTools } from '../tools/plan-tools.ts';
import { registerSupervision } from '../tools/supervise.ts';
import { coordinatorMonitor, mainMonitor } from '../supervision/monitor.ts';
import { prompt } from '../resources/prompts.ts';
import { registerSharedApproval } from './approval.ts';
import { installToolGate, takeNativeJobs, type ToolGate } from './boundary.ts';
import { launchCoordinator, WorkspaceOwner } from './dispatch.ts';
import { registerHandoff, registerReviewCheck, SharedExpert } from '../tools/expert.ts';
import { deliverFeedbackProgress, deliveredWrite, feedbackArguments, submitUserFeedback } from '../tools/feedback.ts';
import { NativeJobAudit } from './jobs.ts';
import { registerSharedPanel } from '../ui/panel.ts';
import { toolDisplay } from '../ui/tool-renderer.ts';
import { messageTarget, workspaceTools, workspaceWriteTools } from './policy.ts';
import { registerProjectTool } from '../tools/project.ts';
import { registerRecoveryCommands } from '../tools/recovery.ts';
import { assertHealthyView, connectProvider } from '../workspace/provider.ts';
import { completeRouteStartup, consumeRoute, failRouteStartup, grantSpawn } from './route.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../storage/workspace-store.ts';
import { workspaceBackend } from '../workspace/workspace.ts';

type Session = { store: WorkspaceStore; sid: string; cwd: string; member: string } & (
  { kind: 'main' } | { kind: 'coordinator'; owner: WorkspaceOwner } | { kind: 'expert'; expert: SharedExpert }
);
const common = ['board', 'board_query', 'supervise', 'wait', 'write'];
const coordinatorTools = [...common, 'project', 'group', 'ticket', 'team_todo', 'task'];
const mainTools = [...common, 'task', 'todo'];
const expertTools = [...workspaceTools, 'board', 'board_query', 'wait', 'team_todo', 'handoff', 'yield'];

export default function registerSharedHost(pi: ExtensionAPI) {
  const root = process.env.OMP_CONDUCTOR_ROOT;
  const mode = process.env.OMP_CONDUCTOR_MODE;
  if (!root || (mode !== 'isolated' && mode !== 'local')) {
    throw new Error(guidance.launcher);
  }
  let session: Session | undefined;
  let disableGate: (() => void) | undefined;
  let disableApproval: (() => void) | undefined;
  let stopWatching: (() => void) | undefined;
  let initialInbox = false;
  let mainProjection: { goalId: string; epoch: number; store: WorkspaceStore } | undefined;

  function projection(item: Session) {
    if (item.kind !== 'main') return item.store;
    const ws = item.store.view().workspace;
    if (!ws) return item.store;
    if (mainProjection?.goalId !== ws.goalId || mainProjection.epoch !== ws.runEpoch) {
      mainProjection?.store.close();
      mainProjection = { goalId: ws.goalId, epoch: ws.runEpoch, store: openWorkspaceStore(root!, mode as 'isolated' | 'local') };
    }
    return mainProjection.store;
  }

  function current(ctx?: ExtensionContext) {
    const item = session;
    if (!item || (ctx && (ctx.sessionManager.getSessionId() !== item.sid || ctx.cwd !== item.cwd || ctx.agent.id !== item.member ||
        ctx.agent.kind !== (item.kind === 'main' ? 'main' : 'sub') || ctx.agent.depth !== (item.kind === 'main' ? 0 : item.kind === 'coordinator' ? 1 : 2)))) {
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

  const planAuthority = { store: (ctx: ExtensionContext) => projection(current(ctx)), authorize,
    workspace(ctx: ExtensionContext) {
      const item = current(ctx);
      return item.kind === 'coordinator' ? item.owner.provider : item.kind === 'expert' ? item.expert.workspace : undefined;
    },
    lease(ctx: ExtensionContext) {
      const item = current(ctx);
      if (item.kind !== 'coordinator') throw new Error('Only the coordinator owns the workspace lease.');
      item.store.assertLease(item.owner.lease);
      return item.owner.lease;
    },
  };
  registerPlanTools(pi, planAuthority);
  registerSupervision(pi, ctx => {
    const item = current(ctx);
    if (item.kind === 'expert') throw new Error('Supervision is private to Main and the coordinator.');
    return { store: projection(item), sid: item.sid, lease: item.kind === 'coordinator' ? item.owner.lease : undefined };
  });
  function notice(event: 'report' | 'adjust', id: number) {
    pi.sendMessage({ customType: `conductor-${event}`, display: false,
      content: prompt(`events/supervision-${event}`, { id: String(id) }) }, { triggerTurn: true, deliverAs: 'aside' });
  }
  registerProjectTool(pi, () => {
    const item = current();
    if (item.kind !== 'coordinator') throw new Error('Only the claimed coordinator may prepare the workspace.');
    item.store.assertLease(item.owner.lease);
    return item.owner;
  });
  const expert = () => {
    const item = current();
    if (item.kind !== 'expert') throw new Error('Handoff is available only to an admitted expert.');
    return item.expert;
  };
  registerHandoff(pi, expert);
  registerReviewCheck(pi, expert);

  const z = pi.zod;
  const parameters = z.object({ name: z.string().optional(), goal: z.string().optional(), resume: z.boolean().optional(), ids: z.array(z.string()).optional(),
    auto: z.literal(true).optional() }).strict();
  function registerTask() {
    pi.registerTool<typeof parameters>({
      name: 'task', label: prompt('tools/task-label'), loadMode: 'essential', approval: 'exec', strict: false, parameters,
      description: prompt('tools/task'),
      ...toolDisplay('task'),
      async execute(_call, input, signal, onUpdate, ctx) {
        const item = current(ctx);
        if (item.kind === 'main' && input.ids === undefined && !input.auto) {
          if (!input.name) throw new Error(guidance.coordinatorGoal);
          return launchCoordinator(ctx, item.store, item.cwd, { ...input, name: input.name }, { signal, onUpdate });
        }
        if (item.kind === 'coordinator' && (input.ids !== undefined || input.auto) && !(input.ids && input.auto) &&
          input.goal === undefined && input.resume === undefined && input.name === undefined) {
          const settings = findScopedSettings(ctx.cwd);
          if (!settings) throw new Error('Cannot determine current native dispatch capacity.');
          return item.owner.startScheduling(ctx, input.ids, () => cfgTaskMaxConcurrency.get(settings) || Number.MAX_SAFE_INTEGER, { signal, onUpdate });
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
      const allowed = item.kind === 'main'
        ? target === board.workspace?.coordinatorMember && board.workspace?.coordinator && board.hostMainSid === item.sid
        : target === item.owner.parent || board.tickets.some(t => t.active?.member === target && t.active?.sid && t.active.state === 'active');
      if (!target || !allowed) throw new Error('Address an exact live team member; production file writes require a mounted view.');
      const text = typeof input.content === 'string' ? input.content : '';
      const incoming = item.kind === 'main' ? /^Feedback #([1-9]\d*):\s*([\s\S]+)$/.exec(text) : null;
      const outgoing = item.kind === 'coordinator' && target === item.owner.parent && String(input.path).endsWith('?progress')
        ? /^Feedback progress (#\d+(?:,\s*#\d+)*):\s*([\s\S]+)$/.exec(text) : null;
      if (incoming && !board.control?.feedback.some(row => row.feedbackId === Number(incoming[1]) && row.text === incoming[2]?.trim())) {
        throw new Error('A feedback delivery must quote the exact received user text.');
      }
      if (outgoing && item.kind === 'coordinator') {
        const report = { feedbackIds: outgoing[1]!.split(',').map(id => Number(id.trim().slice(1))), text: outgoing[2]! };
        return deliverFeedbackProgress(item.store, item.owner.lease, board, target, report, () => execute(...args));
      }
      const result = await execute(...args);
      if (incoming && deliveredWrite(result, target)) {
        const main = projection(item);
        const seen = main.view().workspace;
        if (seen?.goalId === board.workspace?.goalId && seen?.runEpoch === board.workspace?.runEpoch) main.mutate(state => {
          if (state.hostMainSid === item.sid) markFeedbackDelivered(state, Number(incoming[1]));
        });
      }
      return result;
    }
    const result = await execute(...args);
    if (item.kind === 'coordinator' && name !== 'task') item.owner.kick();
    return result;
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
      if (!route && (ctx.agent.kind !== 'main' || ctx.agent.depth !== 0 || cwd !== root)) throw new Error('The main session is not at the verified project root.');
      store = openWorkspaceStore(root, mode);
      if (!route) admitted = { kind: 'main', store, sid, cwd, member };
      else if (route.kind === 'coordinator') {
        const board = store.view();
        const ws = board.workspace;
        if (!ws || board.closed || ws.goalId !== route.goalId || ws.runEpoch !== route.expectedEpoch || ws.coordinator) {
          throw new Error('The goal or owner changed after the coordinator launch was authorized.');
        }
        const lease = store.claimCoordinator(sid);
        if (source) jobs = new NativeJobAudit(source, member);
        owner = new WorkspaceOwner(store, root, lease, member, route.parent, route.approval, route.jobMode, jobs);
        if (ws.baselineId) store.assertTarget(lease);
        store.mutate(state => {
          assertTeamName(state, member);
          state.workspace!.coordinatorMember = member;
          (state.workspace!.coordinatorNames ??= []).push(member);
          state.hostMainSid = route.parentSid;
          if (state.supervision) delete state.supervision.final;
        }, lease);
        admitted = { kind: 'coordinator', store, sid, cwd, member, owner };
      } else {
        remote = connectProvider(route.provider, route.attempt.group);
        const status = await remote.status();
        const view = status.views[route.attempt.group];
        if (status.backend !== workspaceBackend || status.epoch !== route.attempt.runEpoch || !view || view.cwd !== cwd ||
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
      if (admitted.kind !== 'expert') registerTask();
      const produces = admitted.kind === 'expert' && planTicket(store.view(), admitted.expert.attempt.id).access === 'produce';
      const tools = admitted.kind === 'main' ? mainTools : admitted.kind === 'coordinator' ? coordinatorTools
        : [...expertTools.filter(name => (!workspaceTools.includes(name) || enabled.includes(name) || name === 'write') &&
          (produces || !Object.hasOwn(workspaceWriteTools, name))),
          'group', ...(admitted.expert.attempt.review ? ['review_check'] : [])];
      await pi.setActiveTools(tools);
      ctx.ui.setStatus('conductor', `Conductor · Shared ${workspaceBackend} · ${admitted.kind}`);
      disableApproval = registerSharedApproval(ctx, route);
      disableGate = installToolGate(sid, ctx.agent, gate);
      session = admitted;
      if (admitted.kind === 'main') {
        registerSharedPanel(pi, () => projection(current()));
        const observe = store.watchExternalChanges(mainMonitor(sid, id => notice('report', id)));
        const timer = ctx.setInterval(() => {
          if (session?.kind !== 'main') return;
          try { observe(); }
          catch (error) {
            stopWatching?.();
            ctx.ui.notify(`Report monitoring stopped: ${String(error)}`, 'error');
          }
        }, 500);
        stopWatching = () => ctx.clearTimer(timer);
        registerRecoveryCommands(pi, context => {
          const main = current(context);
          if (main.kind !== 'main') throw new Error('Only Main can reconcile or export the workspace.');
          return projection(main);
        });
        pi.registerCommand('feedback', { description: prompt('commands/feedback'),
          async handler(args, ctx) {
            const main = current(ctx);
            if (main.kind !== 'main') throw new Error('Only Main can receive user feedback.');
            const request = feedbackArguments(args);
            const receipt = submitUserFeedback(projection(main), main.sid, request.text, request.intent, request.supersedes);
            ctx.ui.notify(`Feedback #${receipt.feedbackId} recorded.`, 'info');
          } });
      }
      if (admitted.kind === 'coordinator') {
        const seconds = Number(process.env.OMP_CONDUCTOR_REPORT_SECONDS);
        const monitor = coordinatorMonitor(store, admitted.owner.lease, id => notice('adjust', id),
          Date.now(), Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : undefined);
        admitted.owner.observe(ctx, feedback => {
          pi.sendMessage({ customType: 'conductor-feedback', display: false,
            content: prompt('events/feedback-notice', { id: String(feedback.feedbackId), intent: feedback.intent }) },
          { triggerTurn: true, deliverAs: 'aside' });
        }, monitor);
      }
      if (route) completeRouteStartup(ctx);
    } catch (error) {
      if (ctx.agent.kind === 'sub') failRouteStartup(ctx, error);
      session = undefined;
      stopWatching?.();
      disableGate?.();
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

  pi.on('input', (event, ctx) => {
    const item = session;
    if (item?.kind !== 'main' || event.source === 'extension' || !event.text.trim()) return;
    const board = item.store.view();
    if (board.closed || !board.workspace?.coordinator || board.hostMainSid !== current(ctx).sid) return;
    if (event.text.startsWith('/')) {
      const command = /^\/feedback(?:\s+|$)/.exec(event.text);
      if (!command) return;
      const request = feedbackArguments(event.text.slice(command[0].length));
      const receipt = submitUserFeedback(projection(item), item.sid, request.text, request.intent, request.supersedes);
      ctx.ui.notify(`Feedback #${receipt.feedbackId} recorded.`, 'info');
      return { handled: true };
    }
    const receipt = submitUserFeedback(projection(item), item.sid, event.text);
    return { text: prompt('events/user-feedback', { id: String(receipt.feedbackId), text: event.text }), images: event.images };
  });
  pi.on('before_agent_start', (_event, ctx) => {
    const item = session;
    if (initialInbox || item?.kind !== 'expert' || item.expert.attempt.review) return;
    current(ctx);
    const board = item.store.view();
    if (planTicket(board, item.expert.attempt.id).active?.attemptId !== item.expert.attempt.attemptId) return;
    const { attempt } = item.expert.identity(ctx, board);
    const inbox = collaborationBoard(item.store, { attempt, limit: 12 });
    initialInbox = true;
    if (inbox.items.length) return { message: { customType: 'conductor-continuation', display: false,
      content: prompt('events/branch-inbox', { inbox: JSON.stringify(inbox) }) } };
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
    stopWatching?.();
    disableGate?.();
    disableApproval?.();
    try {
      if (item?.kind === 'coordinator') await item.owner.drain(ctx);
      if (item?.kind === 'expert') {
        try { await item.expert.shutdown(); } finally { await item.expert.workspace.close(); }
      }
    } finally {
      mainProjection?.store.close();
      item?.store.close();
    }
  });
}