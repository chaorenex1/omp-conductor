import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { AsyncJob, AsyncJobManagerApi } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import type { AgentRef } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import type { AgentReviver } from '@oh-my-pi/pi-coding-agent/registry/agent-lifecycle';
import type * as Executor from '@oh-my-pi/pi-coding-agent/task/executor';
import type { EffectiveSubagentPolicy, StructuredSubagentRequest } from '@oh-my-pi/pi-coding-agent/task/structured-subagent';
import type { AgentProgress, SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';
import type { AgentDefinition } from '@oh-my-pi/pi-coding-agent/task/types';
import type { ToolSession } from '@oh-my-pi/pi-coding-agent/tools/registry';
import { checkRegistry } from '../collaboration/check-registry.ts';
import type { Assignment } from '../planning/model.ts';
import type { SharedAssignment } from '../planning/plan.ts';
import { roleName } from '../planning/names.ts';
import { prompt, rolePrompt } from '../resources/prompts.ts';
import type { WorkspaceLease } from '../storage/workspace-store.ts';
import { nativeApprovalRelay, type NativeApprovalRelay } from './approval.ts';
import type { RuntimeAlerts } from './runtime-alerts.ts';

export interface NativeRouteContext extends Pick<ExtensionContext, 'agent' | 'cwd'> {
  sessionManager: Pick<ExtensionContext['sessionManager'], 'getSessionId'>;
}

type NativeLaunchRequest = Pick<StructuredSubagentRequest, 'invocationKind' | 'identity' | 'assignment'> & {
  session: { sessionManager?: Pick<NonNullable<ToolSession['sessionManager']>, 'getSessionId'> };
};

interface BaseRoute {
  member: string;
  parent: string;
  parentSid: string;
  parentCwd: string;
  role: string;
  cwd: string;
  callId: string;
  itemIndex: number;
}
export interface NativeTask {
  member: string;
  name: string;
  generatedName?: boolean;
  role: string;
  callId: string;
  itemIndex: number;
  assignment: string;
  context?: string;
  roleSource?: Assignment['roleSource'];
  outerCallId?: string;
  signal?: AbortSignal;
  requestId?: string;
  onPrepared?: (id: string) => void;
  reportPreparation?: (text: string) => void;
}
export interface CoordinatorRoute extends BaseRoute {
  kind: 'coordinator';
  goalId: string;
  lease: WorkspaceLease;
  rootIdentity: string;
  diskIdentity: string;
  generation: number;
  provider: string;
}
export interface ExpertRoute extends BaseRoute {
  kind: 'expert';
  projectRoot: string;
  teamId: string;
  attempt: SharedAssignment;
  preparationId?: string;
  preparationJob?: Pick<AsyncJob, 'id' | 'ownerId' | 'generation'>;
  preparationStarted?: number;
  speculative?: boolean;
  provider: string;
  goalContext?: string;
}
type Delegation = { expert: ExpertRoute; expertSid: string; outerCallId: string };
export interface DelegatedPeer {
  sid: string;
  member: string;
  parent: string;
  cwd: string;
  generation: number;
  outerCallId: string;
  expertSid: string;
  pooled?: boolean;
  retired?: boolean;
}
type PeerChange = { add: DelegatedPeer } | { remove: DelegatedPeer } | { forget: DelegatedPeer } |
  { lookup: string; draining?: boolean };
type DelegatedPeers = (change: PeerChange) => Promise<DelegatedPeer | undefined>;
export interface DelegatedRoute extends BaseRoute {
  kind: 'delegated';
  depth: number;
  delegation: Delegation;
}
export type Route = CoordinatorRoute | ExpertRoute | DelegatedRoute;

interface Grant {
  route: Route;
  terminal?: (result: SingleResult | undefined, invoked: boolean, cleanupError?: unknown) => void;
  revalidate?: () => void;
  alerts?: (irc: boolean) => RuntimeAlerts;
}
interface NativeParent {
  member: string;
  cwd: string;
  depth: number;
  prepare: (task: NativeTask) => Grant | Promise<Grant>;
  request?: (task: NativeTask) => string;
  registered?: (requestId: string, job: AsyncJob | undefined) => void;
  delegatedPeers?: DelegatedPeers;
}
type RoleSession = Pick<ToolSession, 'cwd' | 'settings' | 'taskDepth' | 'getSessionAgents' | 'getSessionSpawns' | 'effectiveExtensionRoots'>;
interface TaskItem {
  name?: string;
  task?: string;
  agent?: string;
}
interface NativeItem {
  parent: NativeParent;
  sid: string;
  callId: string;
  itemIndex: number;
  name: string | undefined;
  assignment: string;
  context?: string;
  reportPreparation?: NativeTask['reportPreparation'];
  requestedAgent: boolean;
  roleSource: NonNullable<Assignment['roleSource']>;
  request?: { member: string; id: string };
  speculative?: { id?: string; job?: AsyncJob };
  claimed?: boolean;
}
interface Options extends Executor.ExecutorOptions {
  conductorRoute?: Route;
  conductorPeers?: DelegatedPeers;
  conductorApproval?: NativeApprovalRelay;
  conductorPoolWorker?: boolean;
  conductorChecks?: Record<string, unknown>;
  conductorPeerMessaging?: boolean;
}
interface Launch {
  sid: string;
  parent: NativeParent;
  task: NativeTask;
  claimed?: boolean;
}
interface RouteDelivery {
  route: Route;
  used: boolean;
  admittedSid?: string;
  resumeSid?: string;
  peerMessaging: boolean;
  delegatedPeers?: DelegatedPeers;
  approval?: NativeApprovalRelay;
  pooled?: boolean;
  revalidateResume?: () => Promise<void>;
  startupFailure?: unknown;
  refused?: boolean;
}
interface NativeWorkspaceShutdown {
  sid: string;
  owner: NativeParent;
  dispose: () => Promise<void>;
}
interface RouteState {
  delivery: AsyncLocalStorage<RouteDelivery>;
  shutdown: AsyncLocalStorage<NativeWorkspaceShutdown>;
  starting: Map<string, RouteDelivery>;
  parents: Map<string, NativeParent>;
  roleSessions: Map<string, WeakRef<RoleSession>>;
  roleFinalizer: FinalizationRegistry<{ sid: string; ref: WeakRef<RoleSession> }>;
  nativeItems: WeakMap<object, NativeItem>;
  launches: WeakMap<Executor.ExecutorOptions, Launch>;
}

// The trusted extension and executor preload share authority only within their VM.
const routeKey = Symbol.for('omp-conductor.shared.routing');
const host = globalThis as typeof globalThis & { [routeKey]?: RouteState };
const state: RouteState = (host[routeKey] ??= {
  delivery: new AsyncLocalStorage(), shutdown: new AsyncLocalStorage(), starting: new Map(), parents: new Map(), roleSessions: new Map(),
  roleFinalizer: new FinalizationRegistry(({ sid, ref }) => {
    if (state.roleSessions.get(sid) === ref) state.roleSessions.delete(sid);
  }),
  nativeItems: new WeakMap(), launches: new WeakMap(),
});
const { delivery, shutdown, starting, parents, roleSessions, roleFinalizer, nativeItems, launches } = state;
const sharedExtension = fileURLToPath(new URL('./extension.ts', import.meta.url));

async function deliver<T>(route: Route, run: () => Promise<T>, peerMessaging: boolean, options?: Options, resumeSid?: string) {
  const item: RouteDelivery = { route, used: false, peerMessaging, resumeSid, delegatedPeers: options?.conductorPeers,
    approval: options?.conductorApproval, pooled: options?.conductorPoolWorker };
  if (starting.has(route.member)) throw new Error('A native workspace session is already starting for this member.');
  starting.set(route.member, item);
  try { return await delivery.run(item, run); }
  finally { starting.delete(route.member); }
}

export function registerNativeParent(ctx: NativeRouteContext, prepare: NativeParent['prepare'],
  request?: NativeParent['request'], registered?: NativeParent['registered']) {
  const sid = ctx.sessionManager.getSessionId();
  if (parents.has(sid)) throw new Error('This native parent session is already bound.');
  const parent = { member: ctx.agent.id, cwd: ctx.cwd, depth: ctx.agent.depth, prepare, request, registered };
  parents.set(sid, parent);
  return () => {
    if (parents.get(sid) !== parent) return;
    parents.delete(sid);
  };
}

export function registerNativeDelegate(ctx: ExtensionContext, expert: ExpertRoute, expertSid: string, inherited?: Delegation) {
  const sid = ctx.sessionManager.getSessionId();
  const inheritedPeers = inherited && delivery.getStore()?.delegatedPeers;
  if (inherited && !inheritedPeers) throw new Error('The delegated session has no authenticated expert peer directory.');
  const release = registerNativeParent(ctx, task => ({ route: {
    kind: 'delegated', member: task.member, parent: ctx.agent.id, parentSid: sid,
    parentCwd: ctx.cwd, cwd: expert.cwd, role: task.role, callId: task.callId, itemIndex: task.itemIndex,
    depth: ctx.agent.depth + 1, delegation: inherited ?? { expert, expertSid, outerCallId: task.outerCallId ?? task.callId },
  } }));
  const bound = parents.get(sid)!;
  if (inheritedPeers) {
    bound.delegatedPeers = inheritedPeers;
  } else {
    const peers = new Map<string, DelegatedPeer>();
    bound.delegatedPeers = async change => {
      const live = parents.get(sid) === bound;
      if ('lookup' in change) {
        const peer = peers.get(change.lookup);
        if (change.draining || live && !peer?.retired) return peer;
        return;
      }
      const peer = 'add' in change ? change.add : 'remove' in change ? change.remove : change.forget;
      if (peer.expertSid !== expertSid || peer.cwd !== expert.cwd) throw new Error('The delegated peer belongs to a different expert.');
      if ('add' in change) {
        if (!live) throw new Error('The original expert ended before its delegated peer was admitted.');
        peers.set(peer.member, peer);
      } else {
        const known = peers.get(peer.member);
        if (known?.generation !== peer.generation) return;
        if ('remove' in change && known.pooled) known.retired = true;
        else peers.delete(peer.member);
      }
    };
  }
  return release;
}

export async function bindDelegatedPeer(peer: DelegatedPeer) {
  const item = delivery.getStore();
  const route = item?.route;
  const directory = item?.delegatedPeers;
  if (!item?.used || route?.kind !== 'delegated' || !directory || peer.member !== route.member || peer.parent !== route.parent ||
      peer.expertSid !== route.delegation.expertSid || peer.outerCallId !== route.delegation.outerCallId || peer.cwd !== route.cwd) {
    throw new Error('The delegated session has no matching authenticated expert peer directory.');
  }
  await directory({ add: { ...peer, pooled: item.pooled } });
  return async () => { await directory({ remove: peer }); };
}

export function findDelegatedPeer(sid: string, member: string) {
  return parents.get(sid)?.delegatedPeers?.({ lookup: member });
}

export async function validateNativePoolWorker(sid: string | undefined, owner: string, worker: string) {
  const directory = sid ? parents.get(sid)?.delegatedPeers : undefined;
  if (!directory) return;
  const peer = await directory({ lookup: worker });
  if (!peer?.pooled || peer.parent !== owner) throw new Error('This pooled child no longer belongs to its workspace owner.');
  return peer.generation;
}

export function bindNativePoolDrain(sid: string | undefined, owner: string, manager: Pick<AsyncJobManagerApi, 'cancelAndReapOwnerJobs'>) {
  const directory = sid ? parents.get(sid)?.delegatedPeers : undefined;
  if (!directory) return;
  return async (workers: Iterable<string>) => {
    // These modules consume preload hooks; loading them eagerly bypasses the hooks.
    const { AgentLifecycleManager } = await import('@oh-my-pi/pi-coding-agent/registry/agent-lifecycle');
    const { exactNativeRef } = await import('./peer.ts');
    await Promise.all(Array.from(workers, async member => {
      const peer = await directory({ lookup: member, draining: true });
      if (peer?.parent !== owner || !peer.pooled) return;
      const ref = exactNativeRef(member, peer.sid, peer.cwd, owner, peer.generation);
      if (ref) {
        const reap = await manager.cancelAndReapOwnerJobs(member, Date.now());
        try { await AgentLifecycleManager.global().release(member, ref, { tombstone: true }); }
        finally { await reap.completion; }
      }
      await directory({ forget: peer });
    }));
  };
}

export function rememberNativeRoleSession(sid: string | undefined, session: RoleSession) {
  if (!sid || roleSessions.get(sid)?.deref() === session) return;
  if (!delivery.getStore() && (session.taskDepth || !session.effectiveExtensionRoots?.().explicit.includes(sharedExtension))) return;
  // An already-created native task must not fall back to unmanaged execution once its parent closes.
  const ref = new WeakRef(session);
  roleSessions.set(sid, ref);
  roleFinalizer.register(session, { sid, ref });
}

export function managedNativeTask(sid: string | undefined) {
  return sid !== undefined && (parents.has(sid) || roleSessions.has(sid));
}

export function conductorRoutesIsolation(sid: string | undefined, kind: 'task' | 'eval') {
  if (kind === 'task') return managedNativeTask(sid);
  const parent = sid ? parents.get(sid) : undefined;
  return parent !== undefined && parent.depth > 0;
}

export async function discoverNativeRoles(sid: string) {
  const session = roleSessions.get(sid)?.deref();
  if (!session) throw new Error('The native task tool is unavailable in this coordinator session.');
  // Resolve against the live native registry, after its preload hooks are installed.
  const { discoverAgents } = await import('@oh-my-pi/pi-coding-agent/task/discovery');
  const { cfgTaskDisabledAgents } = await import('@oh-my-pi/pi-coding-agent/task/settings');
  const { spawnDenial } = await import('@oh-my-pi/pi-coding-agent/task/spawn-policy');
  const { agents } = await discoverAgents(session.cwd, undefined, session.effectiveExtensionRoots?.());
  const roles = new Map<string, AgentDefinition>(agents.map(agent => [agent.name, agent]));
  for (const agent of session.getSessionAgents?.() ?? []) if (!roles.has(agent.name)) roles.set(agent.name, agent);
  const disabled = cfgTaskDisabledAgents.get(session.settings);
  return [...roles.values()].filter(agent => !disabled.includes(agent.name) && !spawnDenial(session, agent.name))
    .map(agent => ({ name: agent.name, source: agent.source }));
}

function roleSource(agent: AgentDefinition, requested: boolean): NativeItem['roleSource'] {
  return { kind: requested ? 'agent' : 'task', name: agent.name, source: agent.source };
}

// Both final dispatch and authorized streamed launches pass native preflight.
// Weak keys follow the parsed item and spawn parameters, not a reused call ID.
export function stageNativeTaskItems(sid: string | undefined, callId: string, items: readonly TaskItem[],
  policies: readonly Pick<EffectiveSubagentPolicy, 'agent'>[], assignment: (item: TaskItem) => string,
  reportPreparation?: NativeTask['reportPreparation'], streamedIndex?: number, context?: string): undefined {
  if (!sid) return;
  const parent = parents.get(sid);
  if (!parent) {
    if (managedNativeTask(sid)) throw new Error('The workspace task parent is not active.');
    return;
  }
  for (const [index, item] of items.entries()) {
    const requestedAgent = !!item.agent?.trim();
    nativeItems.set(item, { parent, sid, callId, itemIndex: streamedIndex ?? index, name: item.name, assignment: item.task ?? assignment(item),
      context, requestedAgent, roleSource: roleSource(policies[index]!.agent, requestedAgent), reportPreparation,
      speculative: streamedIndex === undefined ? undefined : {} });
  }
}

export function carryNativeTaskItem(source: object, target: object) {
  const item = nativeItems.get(source);
  if (item) nativeItems.set(target, item);
}

export function nativeDispatchName(sid: string | undefined, name: string): string {
  const parent = sid && parents.get(sid);
  if (!parent || parent.depth > 1) return name;
  return roleName(name, parent.depth === 0 ? 'Team' : 'Expert');
}

function taskName(parent: NativeParent, id: string, name?: string) {
  return name?.trim() || (id.startsWith(`${parent.member}.`) ? id.slice(parent.member.length + 1) : id);
}

function itemTask(item: NativeItem, member: string, source = item.roleSource): NativeTask {
  return { member, name: taskName(item.parent, member, item.name), generatedName: !item.name?.trim(), role: source.name, roleSource: source,
    callId: item.callId, itemIndex: item.itemIndex, assignment: item.assignment, context: item.context, reportPreparation: item.reportPreparation };
}

export function prepareNativeTaskJob(params: object, member: string, adoptedRun?: object) {
  const item = nativeItems.get(adoptedRun ?? params);
  if (!item) return;
  const { parent } = item;
  if (parents.get(item.sid) !== parent || item.request) throw new Error('The native job has no current unused task item.');
  if (!parent.request || !parent.registered) return;
  const early = item.speculative;
  if (early) {
    // Job registration and the first workspace request may occur in either order.
    return (job: AsyncJob | undefined) => {
      if (!job) return;
      if (job.agentId !== member || job.ownerId !== parent.member || job.toolCallId !== item.callId || early.job)
        throw new Error('The adopted native job does not match its streamed task.');
      early.job = job;
      if (early.id) parent.registered!(early.id, job);
    };
  }
  const id = parent.request(itemTask(item, member));
  item.request = { member, id };
  return (job: AsyncJob | undefined) => { parent.registered!(id, job); };
}

export function identifyNativeTask(options: Options, request: NativeLaunchRequest, policy: Pick<EffectiveSubagentPolicy, 'agent'>,
  nativeParams?: object, pooled?: boolean) {
  const sid = request.session.sessionManager?.getSessionId?.();
  if (!sid) return;
  const parent = parents.get(sid);
  const item = nativeParams && nativeItems.get(nativeParams);
  if (request.invocationKind === 'task') {
    if (!parent && !item && !managedNativeTask(sid)) return;
    if (!parent || !item || item.parent !== parent || item.sid !== sid || item.claimed ||
        item.callId !== options.parentToolCallId || item.itemIndex !== options.index ||
        item.request && item.request.member !== options.id) {
      throw new Error('The native task item no longer belongs to its authenticated dispatch.');
    }
    item.claimed = true;
    const task = itemTask(item, options.id, roleSource(policy.agent, item.requestedAgent));
    task.requestId = item.request?.id;
    const early = item.speculative;
    if (early && parent.registered) task.onPrepared = id => {
      early.id = id;
      if (early.job) parent.registered!(id, early.job);
    };
    launches.set(options, { sid, parent, task });
  } else {
    if (!parent?.delegatedPeers) return;
    const callId = options.parentToolCallId ?? `eval:${options.id}`;
    options.parentToolCallId = callId;
    options.conductorPoolWorker = pooled;
    launches.set(options, { sid, parent, task: { member: options.id, name: taskName(parent, options.id, request.identity?.label),
      role: policy.agent.name, roleSource: roleSource(policy.agent, true), callId, itemIndex: options.index,
      assignment: request.assignment } });
  }
}

function routeDepth(route: Route) {
  return route.kind === 'delegated' ? route.depth : route.kind === 'coordinator' ? 1 : 2;
}

function checkOptions(options: Options, route: Route, cwd: string) {
  if (options.id !== route.member || options.parentAgentId !== route.parent || options.agent.name !== route.role ||
      options.parentToolCallId !== route.callId || options.index !== route.itemIndex ||
      options.taskDepth !== routeDepth(route) - 1 || options.worktree !== undefined || options.cwd !== cwd) {
    throw new Error('Native child identity or workspace route did not match its authorized task.');
  }
}

export async function routeSubprocess(run: typeof Executor.runSubprocess, options: Options) {
  if (options.conductorRoute) throw new Error('Unexpected pre-routed native task.');
  const launch = launches.get(options);
  if (!launch) return run(options);
  const { sid, parent, task } = launch;
  if (launch.claimed || parents.get(sid) !== parent || options.id !== task.member || options.parentAgentId !== parent.member ||
      options.cwd !== parent.cwd || options.taskDepth !== parent.depth || options.worktree !== undefined ||
      options.parentToolCallId !== task.callId || options.index !== task.itemIndex) {
    throw new Error('Native task item does not belong to its current authenticated parent and call.');
  }
  launch.claimed = true;
  if (!task.requestId) options.signal?.throwIfAborted();
  const grant = await parent.prepare({ ...task, signal: options.signal });
  const { route } = grant;
  let result: SingleResult | undefined;
  let cleanup: Promise<void> | undefined;
  let invoked = false;
  try {
    if (route.parentSid !== sid || route.parentCwd !== parent.cwd) throw new Error('The route belongs to a different native parent.');
    checkOptions(options, route, parent.cwd);
    const agent = route.kind === 'coordinator' && options.agent.source === 'bundled' && options.agent.name === 'task'
      ? { ...options.agent, systemPrompt: prompt('coordinator/role') } : options.agent;
    let irc = options.enableIrc !== false;
    if (irc && options.settings) {
      // Do not load native settings from this preload until its hooks are installed.
      const { cfgTaskPeerMessaging } = await import('@oh-my-pi/pi-coding-agent/task/settings');
      irc = cfgTaskPeerMessaging.get(options.settings);
    }
    const peerMessaging = irc && (!agent.tools || agent.tools.includes('write'));
    if (parents.get(sid) !== parent) throw new Error('The native task parent ended before child admission.');
    options.signal?.throwIfAborted();
    grant.revalidate?.();
    const alerts = grant.alerts?.(irc);
    const routed: Options = { ...options, agent, cwd: route.cwd, conductorRoute: route,
      conductorChecks: checkRegistry.current, conductorPeerMessaging: peerMessaging,
      conductorPeers: route.kind === 'delegated' ? parent.delegatedPeers : undefined,
      conductorApproval: nativeApprovalRelay(route),
      onCleanupDeferred(completion) { cleanup = completion; options.onCleanupDeferred?.(completion); },
      ...(alerts && { onProgress(progress: AgentProgress) {
        if (progress.id === route.member && !options.signal?.aborted) alerts.progress(progress);
        options.onProgress?.(progress);
      } }),
      ...(alerts && route.kind === 'expert' && peerMessaging && { onWakeJob(update: Executor.WakeJobUpdate) {
        if (update.progress.id === route.member) alerts.wake(update);
        options.onWakeJob?.(update);
      } }),
      keepAlive: options.keepAlive !== false && (route.kind === 'expert' && peerMessaging ||
        route.kind === 'delegated' && options.conductorPoolWorker === true),
      preloadedExtensionPaths: options.preloadedExtensionPaths?.includes(sharedExtension)
        ? options.preloadedExtensionPaths : [...options.preloadedExtensionPaths ?? [], sharedExtension] };
    try {
      result = await deliver(route, () => {
        invoked = true;
        return run(routed);
      }, peerMessaging, routed);
    } catch (error) {
      if (invoked) alerts?.finish(undefined, error, options.signal);
      throw error;
    }
    if (result.id === route.member) alerts?.finish(result, undefined, options.signal);
    return result;
  } finally {
    if (cleanup && route.kind === 'delegated') await cleanup;
    else if (cleanup) void cleanup.then(() => grant.terminal?.(result, invoked),
      error => grant.terminal?.(result, invoked, error ?? new Error('Native deferred cleanup failed.')));
    else grant.terminal?.(result, invoked);
  }
}

export function routeWorker(run: typeof Executor.runSubagentRunRequest, request: Executor.SubagentRunRequest) {
  const options: Options = request.options;
  const route = options.conductorRoute;
  if (!route) return run(request);
  checkOptions(options, route, route.cwd);
  checkRegistry.current = options.conductorChecks;
  return deliver(route, () => {
    options.signal?.throwIfAborted();
    return run(request);
  }, options.conductorPeerMessaging !== false, options);
}

export function routedPrompt(member: string, cwd: string) {
  const item = starting.get(member);
  if (!item) return;
  if (item !== delivery.getStore() || item.refused || item.route.cwd !== cwd) {
    throw new Error('The native system prompt could not be bound to its workspace directory.');
  }
  return item.route.kind === 'delegated' ? undefined : rolePrompt(item.route.kind);
}

// Only the original native warm reviver gets a route; cold task replay cannot reopen a mount.
export function bindRouteReviver(revive: AgentReviver, original: AgentRef | undefined, options?: Options): AgentReviver | null {
  const item = delivery.getStore();
  if (!item) return revive;
  const { route } = item;
  if (route.kind !== 'expert' || !item.peerMessaging || !original?.sessionFile) return null;
  const { generation, sessionFile: file } = original;
  return async (ref, signal) => {
    const { admittedSid, revalidateResume } = item;
    if (!item.peerMessaging || !admittedSid || !revalidateResume ||
      ref.id !== route.member || ref.kind !== 'sub' || ref.parentId !== route.parent ||
      ref.generation !== generation || ref.sessionFile !== file || ref.status !== 'parked' || ref.session) {
      throw new Error('The parked native session is not the original admitted expert.');
    }
    return deliver(route, async () => {
      signal?.throwIfAborted();
      await revalidateResume();
      signal?.throwIfAborted();
      return revive(ref, signal);
    }, item.peerMessaging, options, admittedSid);
  };
}

// Native disposal has already stopped accepting new session work. Only the
// coordinator handling this shutdown can release the session-owned resources.
export function withNativeWorkspaceShutdown<T>(sid: string, dispose: () => Promise<void>, emit: () => Promise<T>) {
  const owner = parents.get(sid);
  return owner?.depth === 1 ? shutdown.run({ sid, owner, dispose }, emit) : emit();
}

export function nativeWorkspaceResourceDisposer(ctx: NativeRouteContext) {
  const scope = shutdown.getStore();
  if (scope?.sid === ctx.sessionManager.getSessionId() && parents.get(scope.sid) === scope.owner &&
      scope.owner.member === ctx.agent.id && scope.owner.cwd === ctx.cwd) return scope.dispose;
}

export function routeSessionAuthority() {
  const item = delivery.getStore();
  return { routed: item !== undefined, resumeSid: item?.resumeSid, peerMessaging: item?.peerMessaging ?? false, approval: item?.approval };
}
export function consumeRoute(ctx: ExtensionContext) {
  const item = delivery.getStore();
  const a = ctx.agent;
  if (!item || item.used || item.refused || a.kind !== 'sub' || a.id !== item.route.member || a.parentId !== item.route.parent ||
      a.name !== item.route.role || a.depth !== routeDepth(item.route) || ctx.cwd !== item.route.cwd ||
      item.resumeSid !== undefined && ctx.sessionManager.getSessionId() !== item.resumeSid) {
    throw new Error('Unverified or resumed subagent session is not authorized for workspace tools.');
  }
  item.used = true;
  return item.route;
}

// OMP isolates extension failures; a routed session may not run without mount admission.
export function guardRouteStartup(member: string) {
  const item = starting.get(member);
  if (!item) return;
  return (sid: string) => {
    if (item.admittedSid === sid) return;
    item.refused = true;
    roleSessions.delete(sid);
    const failure = item.startupFailure;
    const reason = failure instanceof Error ? failure.message : failure !== undefined ? String(failure)
      : 'The trusted workspace extension did not finish startup.';
    throw new Error(`Workspace session admission failed for ${member}: ${reason}`);
  };
}

export function completeRouteStartup(ctx: ExtensionContext, revalidateResume?: () => Promise<void>, peerMessaging?: boolean) {
  const item = delivery.getStore();
  if (!item?.used || item.route.member !== ctx.agent.id || item.refused) {
    throw new Error('The native session stopped waiting for workspace admission.');
  }
  item.admittedSid = ctx.sessionManager.getSessionId();
  if (peerMessaging !== undefined) item.peerMessaging &&= peerMessaging;
  item.revalidateResume = revalidateResume;
}

export function failRouteStartup(ctx: ExtensionContext, error: unknown) {
  const item = starting.get(ctx.agent.id);
  if (!item || item.route.cwd !== ctx.cwd || item.route.parent !== ctx.agent.parentId) return;
  item.startupFailure = error;
  item.admittedSid = undefined;
}
