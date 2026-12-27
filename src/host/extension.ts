import guidance from '../../prompts/guidance.json';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { AsyncJobManagerApi } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { AgentLifecycleManager } from '@oh-my-pi/pi-coding-agent/registry/agent-lifecycle';
import type { AgentRef } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import { directoryIdentity } from '../baseline/baseline-git.ts';
import { markFeedbackDelivered, receiveFeedback } from '../planning/control.ts';
import type { Board } from '../planning/model.ts';
import { bindAttempt, closeAttempt, currentGoalContext } from '../planning/plan.ts';
import { registerPlanTools } from '../tools/plan-tools.ts';
import { registerSupervision } from '../tools/supervise.ts';
import { coordinatorMonitor } from '../supervision/monitor.ts';
import { publicOmpTasks } from '../supervision/reports.ts';
import { prompt } from '../resources/prompts.ts';
import { registerSharedApproval } from './approval.ts';
import { bindWorkspaceIrc, installToolGate, nativeEvalCall, takeNativeJobs, type ToolGate } from './boundary.ts';
import { WorkspaceOwner } from './dispatch.ts';
import { registerHandoff, SharedExpert } from '../tools/expert.ts';
import { deliverFeedbackProgress, deliveredWrite, feedbackArguments, submitUserFeedback } from '../tools/feedback.ts';
import { NativeJobAudit } from './jobs.ts';
import { registerSharedPanel } from '../ui/panel.ts';
import { messageTarget } from './policy.ts';
import { prepareStartupBaseline, recoverApprovedStartup, registerProjectTool } from '../tools/project.ts';
import { registerRecoveryCommands } from '../tools/recovery.ts';
import { assertHealthyView, connectProvider } from '../workspace/provider.ts';
import { authorizeNativeTask, bindDelegatedPeer, completeRouteStartup, consumeRoute, discoverNativeRoles, failRouteStartup, findDelegatedPeer,
  getExpertJobMode, initializationApproval, registerNativeDelegate, registerNativeParent, routeSessionAuthority,
  type CoordinatorRoute, type ExpertRoute, type NativeTask } from './route.ts';
import { currentExpertAttempt, delegatedNativeRef, exactNativeRef, nativePeerContext, workspacePeer } from './peer.ts';
import { assertDelegatedOperation } from '../collaboration/contributions.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../storage/workspace-store.ts';
import { workspaceBackend, type Workspace } from '../workspace/workspace.ts';

type Session = { store: WorkspaceStore; sid: string; cwd: string; member: string; tools: ReadonlySet<string>;
  actor: ExtensionContext['agent']; peerMessaging: boolean } & (
  { kind: 'main'; jobs?: AsyncJobManagerApi } |
  { kind: 'coordinator'; owner: WorkspaceOwner; jobs?: NativeJobAudit; rootIdentity: string } |
  { kind: 'expert'; expert: SharedExpert } |
  { kind: 'delegated'; expert: SharedExpert; outerCallId: string }
);
const common = ['board', 'board_query'];
const mainTools = [...common, 'supervise'];
const coordinatorTools = [...mainTools, 'project', 'group', 'ticket', 'team_todo'];
const expertTools = [...common, 'project', 'team_todo', 'handoff'];
const mainNative = ['task', 'wait', 'write', 'todo', 'yield'];
const coordinatorNative = ['task', 'wait', 'write', 'bash', 'yield'];

async function expertMount(store: WorkspaceStore, remote: Pick<Workspace, 'status'>, route: ExpertRoute) {
  const status = await remote.status();
  const view = status.views[route.attempt.group];
  if (status.backend !== workspaceBackend || status.epoch !== route.attempt.runEpoch || !view || view.cwd !== route.cwd ||
      view.rootIdentity !== route.attempt.rootIdentity || view.generation !== route.attempt.generation) {
    throw new Error('The native worker did not enter the authorized mount generation.');
  }
  assertHealthyView(status, route.attempt.group);
  const ws = store.view().workspace;
  if (ws?.coordinator?.session !== route.parentSid || ws.coordinatorMember !== route.parent ||
      ws.provider?.state !== 'mounted' || ws.provider.instance !== status.instance) {
    throw new Error('Expert authorization no longer belongs to the active coordinator and provider.');
  }
  return status.instance;
}

function resumeAuthority(root: string, mode: 'local' | 'isolated', route: ExpertRoute, sid: string, diskIdentity: string) {
  return async () => {
    const store = openWorkspaceStore(root, mode);
    const remote = connectProvider(route.provider, route.attempt.group);
    try {
      currentExpertAttempt(store.view(), route.attempt, sid, route.parent);
      await expertMount(store, remote, route);
      if (directoryIdentity(route.cwd) !== diskIdentity) throw new Error('The parked expert mount identity changed.');
      currentExpertAttempt(store.view(), route.attempt, sid, route.parent);
    } finally {
      try { await remote.close(); } finally { store.close(); }
    }
  };
}

export default function registerSharedHost(pi: ExtensionAPI) {
  const root = process.env.OMP_CONDUCTOR_ROOT;
  const mode = process.env.OMP_CONDUCTOR_MODE;
  if (!root || (mode !== 'isolated' && mode !== 'local')) {
    throw new Error(guidance.launcher);
  }
  let session: Session | undefined;
  let disableGate: (() => void) | undefined;
  let disableApproval: (() => void) | undefined;
  let disableSpawning: (() => void) | undefined;
  let removeDelegatedPeer: (() => Promise<unknown>) | undefined;
  let mainInput: string | undefined;
  let sawInputEvent = false;
  let capturedInputEventText: string | undefined;
  let coordinatorStarting = false;
  let startupRoute: CoordinatorRoute | undefined;
  const pendingDirections = new Map<string | undefined, string[]>();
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
        ctx.agent.kind !== item.actor.kind || ctx.agent.depth !== item.actor.depth || ctx.agent.name !== item.actor.name ||
        ctx.agent.parentId !== item.actor.parentId))) {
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
    discoverRoles: () => {
      const item = current();
      if (item.kind !== 'coordinator' || !pi.getActiveTools().includes('task')) {
        throw new Error('The native task tool is unavailable in this coordinator session.');
      }
      return discoverNativeRoles(item.sid);
    },
    authorizeTodo(ctx: ExtensionContext, board: Board) {
      const item = current(ctx);
      if (item.kind === 'main') throw new Error('Main reads team plans through the board.');
      return authorize(ctx, 'read', board);
    },
    nativeTasks(ctx: ExtensionContext, board: Board) {
      const item = current(ctx);
      if (item.kind === 'coordinator') return item.jobs?.manager.getAllJobs({ ownerId: item.member });
      const ws = board.workspace;
      if (item.kind !== 'main' || !item.jobs || board.hostMainSid !== item.sid || board.closed ||
          !ws?.coordinator || !ws.coordinatorMember || ws.recovery) return;
      const parent = item.jobs.getAllJobs({ ownerId: item.member }).findLast(job =>
        job.type === 'task' && job.agentId === ws.coordinatorMember && job.status === 'running');
      if (!parent) return;
      // Child sessions share the native root manager. Exclude retained jobs
      // from any earlier goal that used the same coordinator name.
      return item.jobs.getAllJobs({ ownerId: ws.coordinatorMember }).filter(job => job.startTime >= parent.startTime);
    },
  };

  function queueDirection(goalId: string | undefined, text: string) {
    const waiting = pendingDirections.get(goalId);
    if (waiting) waiting.push(text);
    else pendingDirections.set(goalId, [text]);
  }

  function acknowledgeStartupDirections(item: Session, board: Board) {
    const route = startupRoute;
    const batch = route?.startupFeedback;
    if (!route || !batch || board.workspace?.goalId !== route.goalId || board.workspace.runEpoch !== route.claimEpoch ||
        board.hostMainSid !== item.sid) return;
    if (!batch.texts.every((text, i) => {
      const feedback = board.control?.feedback[batch.offset + i];
      return feedback?.text === text && feedback.intent === 'direction';
    })) return;
    const pending = pendingDirections.get(route.goalId);
    pending?.splice(0, batch.texts.length);
    if (!pending?.length) pendingDirections.delete(route.goalId);
    startupRoute = undefined;
  }

  function recordMainInput(item: Session, text: string) {
    const board = item.store.view();
    const ws = board.workspace;
    if (!ws || board.closed) {
      acknowledgeStartupDirections(item, board);
      if (mainInput === undefined) mainInput = text;
      else queueDirection(undefined, text);
      return;
    }
    queueDirection(ws.goalId, text);
    return flushMainDirections(item, board);
  }

  function flushMainDirections(item: Session, board: Board) {
    acknowledgeStartupDirections(item, board);
    const ws = board.workspace;
    if (!ws?.coordinator || ws.recovery || board.closed || board.hostMainSid !== item.sid || startupRoute?.startupFeedback) return;
    const pending = pendingDirections.get(ws.goalId);
    if (!pending?.length) return;
    const newest = projection(item).mutate(current => {
      if (!current.workspace?.coordinator || current.hostMainSid !== item.sid || current.workspace.goalId !== ws.goalId) {
        throw new Error('Only the current Main session may record user direction.');
      }
      for (const text of pending) receiveFeedback(current, { text });
      return current.control!.feedback.at(-1);
    });
    pendingDirections.delete(ws.goalId);
    return newest;
  }

  async function prepareCoordinator(task: NativeTask) {
    const item = current();
    if (item.kind !== 'main') throw new Error('Only Main may start the coordinator.');
    const before = item.store.view();
    if (!before.closed && before.hostMainSid === item.sid && before.workspace?.coordinatorMember &&
        workspacePeer(before, item.cwd, before.workspace.coordinatorMember)) {
      throw new Error(`The current coordinator is agent://${before.workspace.coordinatorMember}; use its native task and IRC handles.`);
    }
    if (coordinatorStarting) throw new Error('A coordinator is already starting for this session.');
    coordinatorStarting = true;
    try {
      const approval = initializationApproval();
      if (!before.workspace || before.closed) {
        if (!mainInput) throw new Error('The coordinator requires an original user request in Main.');
        item.store.start(mainInput);
        mainInput = undefined;
        const followUps = pendingDirections.get(undefined);
        if (followUps) {
          pendingDirections.delete(undefined);
          pendingDirections.set(item.store.view().workspace!.goalId, followUps);
        }
      } else if (approval) {
        task.signal?.throwIfAborted();
        await recoverApprovedStartup(projection(item), approval);
        task.signal?.throwIfAborted();
      }
      const ready = projection(item);
      ready.assertCoordinatorAdmission();
      const board = ready.view();
      const ws = board.workspace!;
      const waiting = pendingDirections.get(ws.goalId);
      const route: CoordinatorRoute = { kind: 'coordinator', member: task.member, parent: item.member, parentSid: item.sid,
        parentCwd: item.cwd, role: task.role, cwd: item.cwd, approval, goalId: ws.goalId, expectedEpoch: ws.runEpoch,
        claimEpoch: ws.runEpoch + (ws.epochReady ? 0 : 1),
        startupFeedback: waiting?.length ? { offset: board.control?.feedback.length ?? 0, texts: waiting.slice() } : undefined,
        jobMode: getExpertJobMode(), callId: task.callId, itemIndex: task.itemIndex };
      startupRoute = route.startupFeedback ? route : undefined;
      function observe() {
        if (session !== item || !pendingDirections.has(route.goalId)) return;
        try { flushMainDirections(item, item.store.view()); } catch { /* Keep captured directions until a current lease can admit them. */ }
      }
      return { route, observe, terminal() {
        observe();
        startupRoute = undefined;
        coordinatorStarting = false;
      }, revalidate() {
        const store = projection(item);
        const latest = store.view().workspace;
        if (latest?.goalId !== route.goalId || latest.runEpoch !== route.expectedEpoch) {
          throw new Error('The workspace goal or run changed before coordinator admission.');
        }
        store.assertCoordinatorAdmission();
      } };
    } catch (error) {
      coordinatorStarting = false;
      throw error;
    }
  }

  const gate: ToolGate = async (name, cwd, execute, args, editMode, enclosingCall, opaque) => {
    const item = current();
    if (cwd !== item.cwd) throw new Error('The live OMP session directory is not its authorized root.');
    const expertNative = item.kind === 'expert' || item.kind === 'delegated';
    if (!(expertNative ? pi.getActiveTools().includes(name) : item.tools.has(name))) {
      throw new Error(`The native host did not enable ${name} for this workspace session.`);
    }
    if (enclosingCall !== undefined && !expertNative) {
      throw new Error('Nested native tool execution is not authorized in Main or the coordinator.');
    }
    if (item.kind === 'coordinator') item.store.assertLease(item.owner.lease);
    if (name === 'bash' && item.kind === 'coordinator') {
      if (!pi.getActiveTools().includes(name) || directoryIdentity(cwd) !== item.rootIdentity) {
        throw new Error('The native shell is unavailable at the authorized real project root.');
      }
      const board = item.store.view();
      if (!board.workspace?.baselineId) {
        throw new Error('The project has no verified startup Git baseline. First-time initialization needs explicit approval.');
      }
      if (board.paused || board.closed || board.workspace.recovery || board.delivery?.state === 'pending') {
        throw new Error('The native shell cannot start while this project is paused, stopped or recovering.');
      }
    }
    if (opaque && (!expertNative || item.kind === 'expert' && expertTools.includes(name))) {
      throw new Error(`A native tool replaced the authorized Conductor or built-in tool ${name}.`);
    }
    if (name === 'task') authorizeNativeTask(item.sid, args[0], enclosingCall);
    if (name === 'write') {
      const input = args[1] as Record<string, unknown>;
      const target = messageTarget(input.path);
      if (target) {
        if (item.kind !== 'main' && !item.peerMessaging) throw new Error('The native host disabled peer messaging for this session.');
        const board = item.store.view();
        let allowed: AgentRef | undefined;
        if (item.kind === 'main') {
          if (target === board.workspace?.coordinatorMember && board.hostMainSid === item.sid) {
            allowed = workspacePeer(board, item.cwd, target);
          }
        } else if (item.kind === 'coordinator') {
          allowed = target === item.owner.parent && board.hostMainSid
            ? exactNativeRef(target, board.hostMainSid, item.cwd) : workspacePeer(board, item.cwd, target);
        } else {
          const parent = board.workspace?.coordinatorMember;
          if (!parent) throw new Error('The expert no longer has an active coordinator.');
          const expert = item.expert.attempt;
          const expertSid = expert.sid!;
          currentExpertAttempt(board, expert, expertSid, parent);
          if (item.kind === 'expert') {
            allowed = workspacePeer(board, root!, target);
          } else if (target === expert.member) {
            allowed = exactNativeRef(target, expertSid, cwd, parent);
          }
          if (!allowed) {
            const peer = await findDelegatedPeer(item.sid, target);
            const ref = delegatedNativeRef(peer, expertSid, cwd, item.kind === 'delegated' ? item.outerCallId : undefined);
            if (peer && ref) {
              assertDelegatedOperation(item.store, expert, peer.outerCallId);
              allowed = ref;
            }
          }
        }
        const recipient = allowed;
        if (!recipient) throw new Error('Address an exact current OMP teammate.');
        const send = () => bindWorkspaceIrc(item.member, recipient, () => execute(...args));
        if (item.kind === 'delegated') return item.expert.executeDelegated(item.outerCallId, name, cwd, send, args, editMode, opaque);
        if (item.kind === 'expert') return enclosingCall === undefined ? item.expert.execute(name, cwd, send, args, editMode, opaque)
          : item.expert.executeDelegated(enclosingCall, name, cwd, send, args, editMode, opaque);
        const text = typeof input.content === 'string' ? input.content : '';
        const incoming = item.kind === 'main' ? /^Feedback #([1-9]\d*):\s*([\s\S]+)$/.exec(text) : null;
        const outgoing = item.kind === 'coordinator' && target === item.owner.parent && String(input.path).endsWith('?progress')
          ? /^Feedback progress (#\d+(?:,\s*#\d+)*):\s*([\s\S]+)$/.exec(text) : null;
        if (outgoing && item.kind === 'coordinator') {
          const report = { feedbackIds: outgoing[1]!.split(',').map(id => Number(id.trim().slice(1))), text: outgoing[2]! };
          return deliverFeedbackProgress(item.store, item.owner.lease, board, target, report, send);
        }
        const result = await send();
        if (incoming && deliveredWrite(result, target) &&
            board.control?.feedback.some(row => row.feedbackId === Number(incoming[1]) && row.text.trim() === incoming[2]?.trim())) {
          const main = projection(item);
          const seen = main.view().workspace;
          if (seen?.goalId === board.workspace?.goalId && seen?.runEpoch === board.workspace?.runEpoch) main.mutate(state => {
            if (state.hostMainSid === item.sid) markFeedbackDelivered(state, Number(incoming[1]));
          });
        }
        return result;
      }
      if (!expertNative) throw new Error('Production file writes require a mounted view.');
    }
    if (item.kind === 'delegated') return item.expert.executeDelegated(item.outerCallId, name, cwd, execute, args, editMode, opaque);
    if (item.kind === 'expert') return enclosingCall === undefined ? item.expert.execute(name, cwd, execute, args, editMode, opaque)
      : item.expert.executeDelegated(enclosingCall, name, cwd, execute, args, editMode, opaque);
    const result = await execute(...args);
    const input = args[1];
    const action = input && typeof input === 'object' && 'action' in input ? input.action : undefined;
    if (item.kind === 'coordinator' && name !== 'task' && name !== 'team_todo' &&
        !(name === 'board_query' && (action === 'plan' || action === 'plans'))) item.owner.kick();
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
    let verifyResume: (() => Promise<void>) | undefined;
    const { resumeSid, peerMessaging } = routeSessionAuthority();
    try {
      if (session) throw new Error('This extension already owns an OMP session.');
      const route = ctx.agent.kind === 'sub' ? consumeRoute(ctx) : undefined;
      if (!route && (ctx.agent.kind !== 'main' || ctx.agent.depth !== 0 || cwd !== root)) throw new Error('The main session is not at the verified project root.');
      store = openWorkspaceStore(root, mode);
      const project = !route ? mainTools : route.kind === 'coordinator' ? coordinatorTools : route.kind === 'expert' ? expertTools : [];
      const registered = pi.getAllTools();
      const collision = registered.find(tool => (route?.kind === 'delegated' ? expertTools : project).includes(tool.name));
      if (collision) throw new Error(`Native OMP tool ${collision.name} conflicts with a Conductor project tool.`);
      const constrained = !route ? mainNative : route.kind === 'coordinator' ? coordinatorNative : undefined;
      const native = constrained
        ? registered.filter(tool => tool.sourceInfo.source === 'builtin' && constrained.includes(tool.name) && enabled.includes(tool.name))
          .map(tool => tool.name)
        : enabled;
      const tools = new Set([...native, ...project]);
      const hasNativeWrite = native.includes('write') && registered.some(tool => tool.name === 'write' && tool.sourceInfo.source === 'builtin');
      const binding = { store, sid, cwd, member, tools, actor: ctx.agent, peerMessaging: peerMessaging && hasNativeWrite };
      if (!route) admitted = { kind: 'main', ...binding, jobs: source };
      else if (route.kind === 'coordinator') {
        const board = store.view();
        const ws = board.workspace;
        if (!ws || board.closed || ws.goalId !== route.goalId || ws.runEpoch !== route.expectedEpoch || ws.coordinator) {
          throw new Error('The goal or owner changed after the coordinator launch was authorized.');
        }
        const lease = store.claimCoordinator(sid, state => {
          if (state.workspace!.goalId !== route.goalId || state.workspace!.runEpoch !== route.claimEpoch) {
            throw new Error('The workspace goal or epoch changed during coordinator startup.');
          }
          if (route.startupFeedback && (state.control?.feedback.length ?? 0) !== route.startupFeedback.offset) {
            throw new Error('Main feedback changed before the coordinator claimed this run.');
          }
          state.workspace!.coordinatorMember = member;
          const names = state.workspace!.coordinatorNames ??= [];
          if (!names.includes(member)) names.push(member);
          state.hostMainSid = route.parentSid;
          for (const text of route.startupFeedback?.texts ?? []) receiveFeedback(state, { text });
          if (state.supervision) delete state.supervision.final;
        });
        if (source) jobs = new NativeJobAudit(source, member);
        owner = new WorkspaceOwner(store, root, lease, member, route.parent, route.approval, route.jobMode, jobs);
        await prepareStartupBaseline(owner);
        admitted = { kind: 'coordinator', ...binding, owner, jobs, rootIdentity: directoryIdentity(cwd) };
      } else if (route.kind === 'delegated') {
        const { expert, expertSid, outerCallId } = route.delegation;
        remote = connectProvider(expert.provider, expert.attempt.group);
        await expertMount(store, remote, expert);
        const attempt = currentExpertAttempt(store.view(), expert.attempt, expertSid, expert.parent);
        assertDelegatedOperation(store, attempt, outerCallId);
        admitted = { kind: 'delegated', ...binding, outerCallId,
          expert: new SharedExpert(store, remote, attempt, ctx, directoryIdentity(cwd)) };
      } else {
        remote = connectProvider(route.provider, route.attempt.group);
        const instance = await expertMount(store, remote, route);
        const diskIdentity = directoryIdentity(cwd);
        if (source) jobs = new NativeJobAudit(source, member);
        const attempt = resumeSid
          ? currentExpertAttempt(store.view(), route.attempt, sid, route.parent)
          : store.mutate(board => {
              if (board.workspace?.coordinator?.session !== route.parentSid || board.workspace.coordinatorMember !== route.parent ||
                  board.workspace.provider?.state !== 'mounted' || board.workspace.provider.instance !== instance) {
                throw new Error('Expert authorization no longer belongs to the active coordinator and provider.');
              }
              return bindAttempt(board, route.attempt, sid);
            });
        verifyResume = resumeAuthority(root, mode, route, sid, diskIdentity);
        admitted = { kind: 'expert', ...binding,
          expert: new SharedExpert(store, remote, attempt, ctx, diskIdentity, jobs, remote.departed) };
      }
      if (admitted.kind !== 'delegated') {
        const registerTodo = registerPlanTools(pi, planAuthority, admitted.kind);
        if (admitted.kind === 'expert') {
          registerHandoff(pi, () => {
            const item = current();
            if (item.kind !== 'expert') throw new Error('Handoff is available only to an admitted expert.');
            return item.expert;
          });
        } else {
          registerSupervision(pi, context => {
            const item = current(context);
            if (item.kind !== 'main' && item.kind !== 'coordinator') throw new Error('Supervision is private to Main and the coordinator.');
            return { store: projection(item), sid: item.sid, lease: item.kind === 'coordinator' ? item.owner.lease : undefined };
          }, planAuthority.nativeTasks);
        }
        if (admitted.kind !== 'main') {
          registerTodo();
          registerProjectTool(pi, () => {
            const item = current();
            if (item.kind === 'expert') return { store: item.store, attempt: item.expert.attempt, sid: item.sid };
            if (item.kind !== 'coordinator') throw new Error('This session cannot access the project.');
            item.store.assertLease(item.owner.lease);
            return item.owner;
          }, admitted.kind);
        }
        await pi.setActiveTools([...tools]);
        const active = new Set(pi.getActiveTools());
        const missing = [...tools].filter(name => !active.has(name));
        if (missing.length) throw new Error(`OMP did not activate the authorized tools: ${missing.join(', ')}.`);
      }
      ctx.ui.setStatus('conductor', `Conductor · Shared ${workspaceBackend} · ${admitted.kind}`);
      disableApproval = registerSharedApproval(ctx, route);
      const runtime = admitted;
      disableGate = installToolGate(sid, ctx.agent, gate, runtime.kind === 'delegated' ? undefined : liveCwd => {
        if (liveCwd !== runtime.cwd || session !== runtime) throw new Error('The current model request is outside its admitted workspace session.');
        const board = runtime.store.view();
        if (runtime.kind === 'main') return board.workspace && !board.closed ? currentGoalContext(board) : undefined;
        const source = runtime.kind === 'expert' ? runtime.expert.attempt.roleSource : undefined;
        const actor = runtime.kind === 'expert' ? `\nCurrent team expert: ${runtime.member}.` : '';
        const native = source ? `\nExpert role source: ${JSON.stringify(source)}.` : '';
        const peer = nativePeerContext(runtime.peerMessaging, pi.getActiveTools().includes('write') &&
          pi.getAllTools().some(tool => tool.name === 'write' && tool.sourceInfo.source === 'builtin'));
        return `${currentGoalContext(board)}${actor}${native}\n${peer}`;
      });
      session = admitted;
      if (route?.kind === 'expert') disableSpawning = registerNativeDelegate(ctx, route, sid);
      if (route?.kind === 'delegated') {
        const { expert, expertSid, outerCallId } = route.delegation;
        disableSpawning = registerNativeDelegate(ctx, expert, expertSid, route.delegation);
        const ref = exactNativeRef(member, sid, cwd, route.parent);
        if (!ref?.session) throw new Error('The delegated session has no live native agent reference.');
        removeDelegatedPeer = await bindDelegatedPeer({ sid, member, cwd, parent: route.parent, generation: ref.generation, expertSid, outerCallId });
      }
      if (admitted.kind === 'main') {
        disableSpawning = registerNativeParent(ctx, prepareCoordinator, (text, source) => {
          if (source === 'direct' && sawInputEvent) return;
          // RPC may first deliver an inline skill through the normal input
          // hook, then admit the native skill custom prompt for that draft.
          if (source === 'skill' && text === capturedInputEventText) {
            capturedInputEventText = undefined;
            return;
          }
          recordMainInput(current(ctx), text);
        });
        registerSharedPanel(pi, () => projection(current()), (context, board) => {
          const jobs = planAuthority.nativeTasks(context, board);
          return jobs && publicOmpTasks(board, jobs);
        });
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
        const coordinator = admitted;
        disableSpawning = registerNativeParent(ctx, task => coordinator.owner.prepareExpert(task));
        const notice = (text: string, customType = 'conductor-notice') => {
          if (session !== coordinator) return;
          try {
            coordinator.store.assertLease(coordinator.owner.lease);
            const board = coordinator.store.view();
            if (board.closed || board.workspace?.coordinator?.session !== sid || board.workspace.coordinatorMember !== member) return;
            pi.sendMessage({ customType, display: false, content: text }, { triggerTurn: true, deliverAs: 'aside' });
          } catch { /* Delivery is advisory and cannot hold the workspace. */ }
        };
        const seconds = Number(process.env.OMP_CONDUCTOR_REPORT_SECONDS);
        const monitor = coordinatorMonitor(store, coordinator.owner.lease,
          id => notice(prompt('events/supervision-notice', { id: String(id) }), 'conductor-supervision'),
          Date.now(), Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : undefined,
          () => jobs?.manager.getAllJobs({ ownerId: member }));
        coordinator.owner.observe(ctx, feedback =>
          notice(prompt('events/feedback-notice', { id: String(feedback.feedbackId), intent: feedback.intent }), 'conductor-feedback'), monitor, notice);
      }
      if (route) {
        if (resumeSid && route.kind === 'expert') currentExpertAttempt(store.view(), route.attempt, sid, route.parent);
        completeRouteStartup(ctx, verifyResume, admitted.peerMessaging);
      }
    } catch (error) {
      if (ctx.agent.kind === 'sub') failRouteStartup(ctx, error);
      session = undefined;
      disableGate?.();
      disableApproval?.();
      disableSpawning?.();
      try {
        await pi.setActiveTools([]);
        await removeDelegatedPeer?.();
        if (owner) await owner.drain(ctx);
        if (admitted?.kind === 'expert' && !resumeSid) {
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
    current(ctx);
    sawInputEvent = true;
    capturedInputEventText = undefined;
    if (event.text.trimStart().startsWith('/')) {
      const command = /^\/feedback(?:\s+|$)/.exec(event.text);
      if (!command) return;
      const request = feedbackArguments(event.text.slice(command[0].length));
      const receipt = submitUserFeedback(projection(item), item.sid, request.text, request.intent, request.supersedes);
      ctx.ui.notify(`Feedback #${receipt.feedbackId} recorded.`, 'info');
      return { handled: true };
    }
    const receipt = recordMainInput(item, event.text);
    capturedInputEventText = event.text;
    if (receipt) return { text: prompt('events/user-feedback', { id: String(receipt.feedbackId), text: event.text }), images: event.images };
  });
  pi.on('before_subagent_spawn', (event, ctx) => {
    if (!session) return { block: true, reason: 'Workspace delegation requires an admitted actor.' };
    const item = current(ctx);
    if (event.invocationKind === 'task' ||
        (item.kind === 'expert' || item.kind === 'delegated') && nativeEvalCall(item.sid, item.member)) return;
    return { block: true, reason: 'Workspace delegation requires native task or an authenticated expert eval call.' };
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
    disableSpawning?.();
    try {
      if (item?.kind === 'coordinator') await item.owner.drain(ctx);
      if (item?.kind === 'expert') {
        const parking = AgentLifecycleManager.global().isParking(item.member);
        try { await item.expert.shutdown(parking); } finally { await item.expert.workspace.close(); }
      } else if (item?.kind === 'delegated') {
        try { await removeDelegatedPeer?.(); } finally { await item.expert.workspace.close(); }
      }
    } finally {
      mainProjection?.store.close();
      item?.store.close();
    }
  });
}