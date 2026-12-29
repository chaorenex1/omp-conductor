import guidance from '../../prompts/guidance.json';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { AsyncJobManagerApi } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { AgentLifecycleManager } from '@oh-my-pi/pi-coding-agent/registry/agent-lifecycle';
import { isLocalAgentSession } from '@oh-my-pi/pi-coding-agent/session/agent-session-handle';
import type { AgentRef } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import { directoryIdentity } from '../baseline/baseline-git.ts';
import { markFeedbackDelivered, receiveFeedback } from '../planning/control.ts';
import type { Board } from '../planning/model.ts';
import { assertWorkNotCancelled, closeAttempt, currentGoalContext, requireActiveAttempt } from '../planning/plan.ts';
import { registerPlanTools } from '../tools/plan-tools.ts';
import { registerSupervision } from '../tools/supervise.ts';
import { coordinatorMonitor } from '../supervision/monitor.ts';
import { publicOmpTasks } from '../supervision/reports.ts';
import { prompt } from '../resources/prompts.ts';
import { registerSharedApproval } from './approval.ts';
import { bindWorkspaceIrc, exactNativeJob, installToolGate, nativeEvalCall, takeNativeJobs, withNativeJobCancellation, type ToolGate } from './boundary.ts';
import { bindPreparedExpert, WorkspaceOwner } from './dispatch.ts';
import { registerHandoff, SharedExpert } from '../tools/expert.ts';
import { deliverFeedbackProgress, deliveredWrite, feedbackArguments, submitUserFeedback } from '../tools/feedback.ts';
import { NativeJobAudit } from './jobs.ts';
import { registerSharedPanel } from '../ui/panel.ts';
import { jobCancellationTarget, messageTarget, type JobCancellationTarget } from './policy.ts';
import { prepareStartupBaseline, recoverApprovedStartup, registerProjectTool } from '../tools/project.ts';
import { mainStartup, registerRecoveryCommands } from '../tools/recovery.ts';
import { assertHealthyView, connectProvider } from '../workspace/provider.ts';
import type { BackgroundProgress } from '../workspace/background.ts';
import { authorizeNativeTask, bindDelegatedPeer, completeRouteStartup, consumeRoute, discoverNativeRoles, failRouteStartup, findDelegatedPeer,
  getExpertJobMode, initializationApproval, registerNativeDelegate, registerNativeParent, routeSessionAuthority,
  type CoordinatorRoute, type ExpertRoute, type NativeTask } from './route.ts';
import { currentExpertAttempt, delegatedNativeRef, exactNativeRef, nativePeerContext, workspacePeer } from './peer.ts';
import { assertDelegatedOperation } from '../collaboration/contributions.ts';
import { externalRealInputPathPage, realInputCount } from '../storage/input-history.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../storage/workspace-store.ts';
import { formatExternalPaths } from './real-watch.ts';
import { workspaceBackend, type Workspace } from '../workspace/workspace.ts';

type Session = { store: WorkspaceStore; sid: string; cwd: string; member: string; tools: ReadonlySet<string>;
  actor: ExtensionContext['agent']; peerMessaging: boolean; nativeJobs?: AsyncJobManagerApi; jobWatermark?: number } & (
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
  let ending = false;
  const sessionLifetime = new AbortController();
  let disableGate: (() => void) | undefined;
  let disableApproval: (() => void) | undefined;
  let disableSpawning: (() => void) | undefined;
  let stopExpertNotices: (() => void) | undefined;
  let removeDelegatedPeer: (() => Promise<unknown>) | undefined;
  let mainInput: string | undefined;
  let sawInputEvent = false;
  let capturedInputEventText: string | undefined;
  let coordinatorStarting = false;
  let mainJobGeneration = 0;
  let startupRoute: CoordinatorRoute | undefined;
  const pendingDirections = new Map<string | undefined, string[]>();
  let mainProjection: { goalId: string; epoch: number; store: WorkspaceStore } | undefined;

  function mainWriteStore(item: Session, ws = item.store.view().workspace) {
    if (item.kind !== 'main' || !ws) return item.store;
    if (mainProjection?.goalId !== ws.goalId || mainProjection.epoch !== ws.runEpoch) {
      const store = openWorkspaceStore(root!, mode as 'isolated' | 'local');
      try {
        const live = store.view().workspace;
        if (live?.goalId !== ws.goalId || live.runEpoch !== ws.runEpoch) {
          throw new Error('The workspace goal or run changed. Read the current board before retrying.');
        }
        mainProjection?.store.close();
      } catch (error) {
        store.close();
        throw error;
      }
      mainProjection = { goalId: ws.goalId, epoch: ws.runEpoch, store };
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

  function recoveryStore(ctx: ExtensionContext) {
    const item = current(ctx);
    if (item.kind !== 'main') throw new Error('Only Main can inspect workspace recovery.');
    return item.store;
  }

  function requireMainBinding(item: Extract<Session, { kind: 'main' }>) {
    const board = item.store.view();
    if (!board.workspace || board.hostMainSid !== item.sid) throw new Error(mainStartup(board, coordinatorStarting).nextStep);
    return board.workspace;
  }

  function revokeAdmission() {
    const errors: unknown[] = [];
    for (const revoke of [disableSpawning, disableGate, disableApproval, stopExpertNotices]) {
      try { revoke?.(); } catch (error) { errors.push(error); }
    }
    disableSpawning = disableGate = disableApproval = stopExpertNotices = undefined;
    return errors;
  }

  async function finishTeardown(errors: unknown[], steps: (() => unknown)[]) {
    for (const step of steps) {
      try { await step(); } catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Multiple workspace cleanup steps failed.');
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

  const planAuthority = { store: (ctx: ExtensionContext) => current(ctx).store, recoveryStore, authorize,
    mainStarting: () => coordinatorStarting,
    reportIssueAvailable(ctx: ExtensionContext, board?: Board) {
      const active = pi.getActiveTools();
      if (active.includes('report_issue')) return true;
      const item = current(ctx);
      if (!item.tools.has('bash') || !active.includes('bash')) return false;
      if (item.kind === 'coordinator' && (!board?.workspace?.baselineId || board.closed || board.paused ||
          board.workspace.recovery || board.delivery?.state === 'pending')) return false;
      const ref = exactNativeRef(item.member, item.sid, item.cwd, item.actor.parentId)?.session;
      return !!(ref && isLocalAgentSession(ref) && ref.getToolCommandEntries().some(command => command.name === 'report_issue'));
    },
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
    const newest = mainWriteStore(item, ws).mutate(current => {
      if (!current.workspace?.coordinator || current.workspace.recovery || current.closed || current.hostMainSid !== item.sid ||
          current.workspace.goalId !== ws.goalId || current.workspace.runEpoch !== ws.runEpoch) {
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
      const job = item.jobs?.getAllJobs({ ownerId: item.member }).find(candidate => candidate.type === 'task' &&
        candidate.agentId === task.member && candidate.toolCallId === task.callId);
      if (job) mainJobGeneration = Math.max(mainJobGeneration, job.generation);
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
        await recoverApprovedStartup(mainWriteStore(item, before.workspace), approval, { signal: task.signal });
        task.signal?.throwIfAborted();
      }
      if (session !== item) throw new Error('Main ended before coordinator admission.');
      const ready = item.store;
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
        if (session !== item) throw new Error('Main ended before coordinator admission.');
        const store = item.store;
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

  function cancelNativeJob(item: Session, target: JobCancellationTarget,
    execute: Parameters<ToolGate>[2], args: Parameters<ToolGate>[3], enclosingCall?: string) {
    const manager = item.nativeJobs;
    const owner = exactNativeRef(item.member, item.sid, item.cwd, item.actor.parentId);
    const initial = manager && owner?.session && exactNativeJob(manager, target.id, item.member, owner.generation);
    if (!manager || !owner?.session || !initial || item.jobWatermark === undefined || initial.generation <= item.jobWatermark) {
      throw new Error('No exact current native job is owned by this session. Refresh the current native job list.');
    }
    const { generation } = initial;
    const initialRun = item.store.view().workspace;
    const check = () => {
      args[2]?.throwIfAborted();
      if (current() !== item || !pi.getActiveTools().includes('write')) throw new Error('Native job control is no longer authorized.');
      const board = item.store.view();
      const ws = board.workspace;
      if (ws?.goalId !== initialRun?.goalId || ws?.runEpoch !== initialRun?.runEpoch) {
        throw new Error('The workspace run changed before native cancellation.');
      }
      const job = exactNativeJob(manager, target.id, item.member, owner.generation);
      if (!job || job.generation !== generation) throw new Error('The original native job is no longer current.');
      if (item.kind === 'coordinator') {
        item.store.assertLease(item.owner.lease);
        if (board.preparations?.some(row => row.native?.id === job.id &&
            (row.goalId !== ws?.goalId || row.runEpoch !== ws?.runEpoch))) {
          throw new Error('This bare address was already used in a different workspace run.');
        }
      } else if (item.kind === 'expert' || item.kind === 'delegated') {
        item.expert.assertCancellationAuthority(board, item.sid, item.kind === 'delegated' ? item.outerCallId : enclosingCall);
      } else if (job.type !== 'task' || (ws?.coordinatorMember
          ? board.hostMainSid !== item.sid || job.agentId !== ws.coordinatorMember
          : generation < mainJobGeneration || manager.getAllJobs({ ownerId: item.member })
            .some(other => other.type === 'task' && other.generation > generation))) {
        throw new Error('Main may only cancel its current coordinator job.');
      }
      return job;
    };
    check();
    return withNativeJobCancellation({ ...target, cwd: item.cwd, manager, callId: args[0], ownerGeneration: owner.generation, authorize() {
      const job = check();
      if (item.kind === 'coordinator' && job.type === 'task' && job.status === 'running' &&
          !item.owner.requestJobCancellation(job)) {
        const terminal = check();
        if (terminal.status !== 'running') return terminal;
        throw new Error('This native task does not match a current workspace dispatch.');
      }
      return job;
    } }, () => execute(...args));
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
      const cancellation = !opaque && jobCancellationTarget(input);
      if (cancellation) return cancelNativeJob(item, cancellation, execute, args, enclosingCall);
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
          const main = mainWriteStore(item, board.workspace);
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
    let verifyResume: (() => Promise<void>) | undefined;
    let expertInputStart: { goalId: string; ordinal: number } | undefined;
    const { resumeSid, peerMessaging } = routeSessionAuthority();
    try {
      if (session || ending) throw new Error('This extension cannot admit another OMP session.');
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
      const binding = { store, sid, cwd, member, tools, actor: ctx.agent, peerMessaging: peerMessaging && hasNativeWrite,
        nativeJobs: source, jobWatermark: source?.latestGeneration };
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
        const coordinator = owner = new WorkspaceOwner(store, root, lease, member, route.parent, route.approval, route.jobMode, jobs);
        const { watermark } = coordinator.subscribeRealInputs();
        let lastProgressAt = -Infinity;
        let lastStage: string | undefined;
        const progress = (value: BackgroundProgress) => {
          const now = performance.now();
          if (value.stage === lastStage && now - lastProgressAt < 250) return;
          lastStage = value.stage;
          lastProgressAt = now;
          coordinator.realProgress({ ...value, watermark, updatedAt: Date.now() });
          ctx.ui.setStatus('conductor', `Conductor · ${value.stage} · ${value.files} files · ${value.bytes} bytes`);
        };
        await prepareStartupBaseline(coordinator, { signal: sessionLifetime.signal, onProgress: progress, watermark });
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
        const trackInputs = (board: Board) => {
          expertInputStart = { goalId: board.workspace!.goalId, ordinal: realInputCount(board) };
        };
        const attempt = resumeSid
          ? store.read(board => {
              const current = currentExpertAttempt(board, route.attempt, sid, route.parent);
              trackInputs(board);
              return current;
            })
          : store.mutate(board => {
              if (board.workspace?.coordinator?.session !== route.parentSid || board.workspace.coordinatorMember !== route.parent ||
                  board.workspace.provider?.state !== 'mounted' || board.workspace.provider.instance !== instance) {
                throw new Error('Expert authorization no longer belongs to the active coordinator and provider.');
              }
              const bound = bindPreparedExpert(board, route, sid);
              trackInputs(board);
              return route.attempt = bound;
            });
        verifyResume = resumeAuthority(root, mode, route, sid, diskIdentity);
        admitted = { kind: 'expert', ...binding,
          expert: new SharedExpert(store, remote, attempt, ctx, diskIdentity, jobs, remote.departed) };
      }
      if (ending) throw new Error('The OMP session ended before workspace admission.');
      if (admitted.kind !== 'delegated') {
        const registerTodo = registerPlanTools(pi, planAuthority, admitted.kind);
        if (admitted.kind === 'expert') {
          registerHandoff(pi, () => {
            const item = current();
            if (item.kind !== 'expert') throw new Error('Handoff is available only to an admitted expert.');
            return item.expert;
          });
        } else {
          registerSupervision(pi, (context, action) => {
            const item = current(context);
            if (item.kind === 'main') {
              const ws = requireMainBinding(item);
              return { store: action === 'inspect' ? item.store : mainWriteStore(item, ws), sid: item.sid };
            }
            if (item.kind !== 'coordinator') throw new Error('Supervision is private to Main and the coordinator.');
            return { store: item.store, sid: item.sid, lease: item.owner.lease };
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
      if (ending) throw new Error('The OMP session ended before workspace admission.');
      ctx.ui.setStatus('conductor', `Conductor · Shared ${workspaceBackend} · ${admitted.kind}`);
      disableApproval = registerSharedApproval(ctx, route);
      const runtime = admitted;
      disableGate = installToolGate(sid, ctx.agent,
        runtime.kind === 'coordinator' ? (...args) => runtime.owner.runTool(() => gate(...args)) : gate,
        runtime.kind === 'delegated' ? undefined : liveCwd => {
          if (liveCwd !== runtime.cwd || session !== runtime) throw new Error('The current model request is outside its admitted workspace session.');
          const board = runtime.store.view();
          if (runtime.kind === 'main') return board.hostMainSid === runtime.sid && board.workspace && !board.closed ? currentGoalContext(board) : undefined;
          const source = runtime.kind === 'expert' ? runtime.expert.attempt.roleSource : undefined;
          const actor = runtime.kind === 'expert' ? `\nCurrent team expert: ${runtime.member}.` : '';
          const native = source ? `\nExpert role source: ${JSON.stringify(source)}.` : '';
          const peer = nativePeerContext(runtime.peerMessaging, pi.getActiveTools().includes('write') &&
            pi.getAllTools().some(tool => tool.name === 'write' && tool.sourceInfo.source === 'builtin'));
          return `${currentGoalContext(board)}${actor}${native}\n${peer}`;
        });
      if (route?.kind === 'expert') disableSpawning = registerNativeDelegate(ctx, route, sid);
      if (route?.kind === 'delegated') {
        const { expert, expertSid, outerCallId } = route.delegation;
        disableSpawning = registerNativeDelegate(ctx, expert, expertSid, route.delegation);
        const ref = exactNativeRef(member, sid, cwd, route.parent);
        if (!ref?.session) throw new Error('The delegated session has no live native agent reference.');
        removeDelegatedPeer = await bindDelegatedPeer({ sid, member, cwd, parent: route.parent, generation: ref.generation, expertSid, outerCallId });
        if (ending) throw new Error('The OMP session ended before workspace admission.');
      }
      session = admitted;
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
        const manager = admitted.jobs;
        registerSharedPanel(pi, context => current(context).store, {
          tasks(context, board) {
            const jobs = planAuthority.nativeTasks(context, board);
            return jobs && publicOmpTasks(board, jobs);
          },
          watchJobs: manager && (refresh => manager.onJobsChanged(refresh)),
          lifetime: sessionLifetime.signal,
          reportIssueAvailable: () => pi.getActiveTools().includes('report_issue'),
          mainStarting: planAuthority.mainStarting,
        });
        registerRecoveryCommands(pi, context => {
          const main = current(context);
          if (main.kind !== 'main') throw new Error('Only Main can reconcile or export the workspace.');
          return mainWriteStore(main);
        }, recoveryStore);
        pi.registerCommand('feedback', { description: prompt('commands/feedback'),
          async handler(args, ctx) {
            const main = current(ctx);
            if (main.kind !== 'main') throw new Error('Only Main can receive user feedback.');
            const request = feedbackArguments(args);
            const receipt = submitUserFeedback(mainWriteStore(main, requireMainBinding(main)), main.sid, request.text, request.intent, request.supersedes);
            ctx.ui.notify(`Feedback #${receipt.feedbackId} recorded.`, 'info');
          } });
      }
      if (admitted.kind === 'coordinator') {
        const coordinator = admitted;
        disableSpawning = registerNativeParent(ctx, task => coordinator.owner.prepareExpert(task), undefined,
          task => coordinator.owner.requestExpert(task), (requestId, job) => coordinator.owner.observeExpertJob(requestId, job));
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
        if (route.kind === 'expert' && admitted.kind === 'expert' && expertInputStart) {
          const watch = admitted;
          const claim = watch.expert.attempt;
          const { goalId, ordinal } = expertInputStart;
          const cursor = { ordinal, position: Number.MAX_SAFE_INTEGER };
          let lastRevision = claim.revokedByGoalRevision ?? 0;
          let queued: ReturnType<typeof setImmediate> | undefined;
          let closed = false;
          const wake = () => {
            if (queued || closed || watch !== session) return;
            queued = setImmediate(() => {
              queued = undefined;
              if (closed || watch !== session) return;
              try {
                const fresh = watch.store.read((state, db) => {
                  const ws = state.workspace!;
                  if (ws.goalId !== goalId || state.closed || ws.recovery) return;
                  const active = requireActiveAttempt(state, claim, watch.sid);
                  const rev = active.revokedByGoalRevision;
                  if (rev !== undefined) return { rev };
                  currentExpertAttempt(state, active, watch.sid, route.parent);
                  assertWorkNotCancelled(state, active);
                  const through = realInputCount(state);
                  if (through <= cursor.ordinal && cursor.position === Number.MAX_SAFE_INTEGER) return;
                  return { changes: externalRealInputPathPage(db, state, cursor, through, 128), through };
                });
                if (fresh?.rev !== undefined && fresh.rev > lastRevision) {
                  lastRevision = fresh.rev;
                  pi.sendMessage({ customType: 'conductor-goal-revision', display: false,
                    content: prompt('events/expert-goal-revision-notice', { revision: String(fresh.rev) }) },
                  { triggerTurn: true, deliverAs: 'aside' });
                }
                if (fresh?.changes) {
                  const { changes, through } = fresh;
                  const tail = changes.at(-1);
                  const more = changes.length === 128 && tail;
                  cursor.ordinal = more ? tail.ordinal : through;
                  cursor.position = more ? tail.position : Number.MAX_SAFE_INTEGER;
                  if (tail) pi.sendMessage({ customType: 'conductor-external-input', display: false,
                    content: formatExternalPaths(changes.map(change => change.path)) }, { triggerTurn: true, deliverAs: 'aside' });
                  if (more) wake();
                }
              } catch { /* An advisory notice cannot hold the workspace or outlive the attempt. */ }
            });
          };
          const detach = watch.store.watchSignals(signal => {
            if (signal.goalId === goalId && signal.runEpoch === claim.runEpoch &&
                (signal.type === 'authority' || signal.type === 'sync-target')) wake();
          });
          stopExpertNotices = () => {
            closed = true;
            clearImmediate(queued);
            detach();
          };
          wake();
        }
        if (route.kind === 'expert') {
          const board = store.view();
          if (board.preparations?.find(row => row.id === route.preparationId)?.cancelRequestedAt !== undefined) {
            throw new Error('The original expert job received a cancellation request before session startup completed.');
          }
          if (resumeSid) currentExpertAttempt(board, route.attempt, sid, route.parent);
        }
        completeRouteStartup(ctx, verifyResume, admitted.peerMessaging);
      }
    } catch (error) {
      if (ctx.agent.kind === 'sub') failRouteStartup(ctx, error);
      if (session && session !== admitted) throw error;
      session = undefined;
      const errors = [error, ...revokeAdmission()];
      await finishTeardown(errors, [
        () => owner?.drain(ctx),
        () => removeDelegatedPeer?.(),
        () => {
          if (admitted?.kind === 'expert' && !resumeSid) {
            const { expert } = admitted;
            expert.store.mutate(board => {
              closeAttempt(board, expert.attempt, 'interrupt', 'The authenticated session did not complete startup; no native tools were admitted.');
            });
          }
        },
        () => { if (!owner) jobs?.close(); },
        () => remote?.close(),
        () => owner ? owner.closeStore() : store?.close(),
        () => pi.setActiveTools([]),
      ]);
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
      const receipt = submitUserFeedback(mainWriteStore(item, requireMainBinding(item)), item.sid, request.text, request.intent, request.supersedes);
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
    if (ending) return;
    ending = true;
    sessionLifetime.abort();
    const item = session;
    session = undefined;
    const errors = revokeAdmission();
    const projection = mainProjection;
    mainProjection = undefined;
    await finishTeardown(errors, [
      () => {
        if (item?.kind === 'coordinator') return item.owner.drain(ctx);
        if (item?.kind === 'expert') return item.expert.shutdown(AgentLifecycleManager.global().isParking(item.member));
        if (item?.kind === 'delegated') return removeDelegatedPeer?.();
      },
      () => {
        if (item?.kind === 'expert' || item?.kind === 'delegated') return item.expert.workspace.close();
      },
      () => projection?.store.close(),
      () => item?.kind === 'coordinator' ? item.owner.closeStore() : item?.store.close(),
    ]);
  });
}