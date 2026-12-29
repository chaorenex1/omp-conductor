import { AsyncLocalStorage } from 'node:async_hooks';
import type { AsyncJob } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type * as Executor from '@oh-my-pi/pi-coding-agent/task/executor';
import type { TaskPendingJobs } from '@oh-my-pi/pi-coding-agent/task/settings';
import type { AgentProgress, SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';
import type { EffectiveSubagentPolicy, StructuredSubagentRequest } from '@oh-my-pi/pi-coding-agent/task/structured-subagent';
import type { AgentReviver } from '@oh-my-pi/pi-coding-agent/registry/agent-lifecycle';
import type { AsyncJobManagerApi } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import type { AgentRef } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';
import type { EffectiveExtensionRoots } from '@oh-my-pi/pi-coding-agent/capability/types';
import type { AgentDefinition } from '@oh-my-pi/pi-coding-agent/task/types';
import type { ToolSession } from '@oh-my-pi/pi-coding-agent/tools/registry';
import { checkRegistry } from '../collaboration/check-registry.ts';
import type { Assignment } from '../planning/model.ts';
import type { SharedAssignment } from '../planning/plan.ts';
import { sharedCoordinatorPrompt, sharedExpertPrompt } from '../resources/prompts.ts';
import { nativeEvalCall } from './boundary.ts';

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
  role: string;
  callId: string;
  itemIndex: number;
  roleSource?: Assignment['roleSource'];
  outerCallId?: string;
  signal?: AbortSignal;
  requestId?: string;
  reportPreparation?: (text: string) => void;
}
export interface CoordinatorRoute extends BaseRoute {
  kind: 'coordinator';
  goalId: string;
  expectedEpoch: number;
  claimEpoch: number;
  startupFeedback?: { offset: number; texts: readonly string[] };
  approval?: string;
  jobMode: TaskPendingJobs;
}
export interface ExpertRoute extends BaseRoute {
  kind: 'expert';
  attempt: SharedAssignment;
  preparationId?: string;
  preparationJob?: Pick<AsyncJob, 'id' | 'ownerId' | 'generation'>;
  preparationStarted?: number;
  provider: string;
  jobMode: TaskPendingJobs;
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
  revalidatePolicy?: () => Promise<void>;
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
type RoleSource = NonNullable<Assignment['roleSource']>;
type RoleSelection = { roleSource: RoleSource; definitionDigest: string };
type Options = Executor.ExecutorOptions & {
  conductorParent?: { sid: string; name?: string; member: string; callId: string; index: number; key: string;
    selection: RoleSelection; generation: string; revalidatePolicy?: () => Promise<void> };
  conductorRoute?: Route;
  conductorPeers?: DelegatedPeers;
  conductorPoolWorker?: boolean;
  conductorChecks?: Record<string, unknown>;
  conductorPeerMessaging?: boolean;
};

interface Grant {
  route: Route;
  terminal?: (result: SingleResult | undefined, invoked: boolean, cleanupError?: unknown) => void;
  revalidate?: () => void;
  observe?: () => void;
}
interface NativeCall {
  claimed: Set<number>;
  requests?: Map<number, { member: string; id: string }>;
  reportPreparation?: NativeTask['reportPreparation'];
  roles?: RoleSelection[];
  outerCallId?: string;
}
interface NativeParent {
  generation: string;
  member: string;
  cwd: string;
  depth: number;
  calls: Map<string, NativeCall>;
  prepare: (task: NativeTask) => Grant | Promise<Grant>;
  captureInput?: (text: string, source: 'direct' | 'skill') => void;
  request?: (task: NativeTask) => string;
  registered?: (requestId: string, job: AsyncJob | undefined) => void;
  delegatedPeers?: DelegatedPeers;
}
type RoleSession = Pick<ToolSession, 'cwd' | 'settings' | 'taskDepth' | 'getSessionAgents' | 'getSessionSpawns' | 'effectiveExtensionRoots'>;
interface RouteDelivery {
  route: Route;
  used: boolean;
  promptReady?: boolean;
  admittedSid?: string;
  resumeSid?: string;
  peerMessaging: boolean;
  delegatedPeers?: DelegatedPeers;
  revalidatePolicy?: () => Promise<void>;
  pooled?: boolean;
  revalidateResume?: () => Promise<void>;
  startupFailure?: unknown;
  refused?: boolean;
}
interface RouteState {
  delivery: AsyncLocalStorage<RouteDelivery>;
  starting: Map<string, RouteDelivery>;
  parents: Map<string, NativeParent | null>;
  roleSessions: Map<string, WeakRef<RoleSession>>;
  approvedInitialization?: string;
  expertJobMode: TaskPendingJobs;
}

// The trusted extension loader and executor preload share grants in one VM.
// A Worker gets its own table and receives only the routed native request.
const routeKey = Symbol.for('omp-conductor.shared.routing');
const host = globalThis as typeof globalThis & { [routeKey]?: RouteState };
const state: RouteState = (host[routeKey] ??= {
  delivery: new AsyncLocalStorage(), starting: new Map(), parents: new Map(), roleSessions: new Map(), expertJobMode: 'block',
});
const { delivery, starting, parents, roleSessions } = state;

async function deliver<T>(route: Route, run: () => Promise<T>, peerMessaging: boolean, resumeSid?: string, options?: Options) {
  const item: RouteDelivery = { route, used: false, peerMessaging, resumeSid, delegatedPeers: options?.conductorPeers,
    revalidatePolicy: options?.conductorParent?.revalidatePolicy, pooled: options?.conductorPoolWorker };
  if (starting.has(route.member)) throw new Error('A native workspace session is already starting for this member.');
  starting.set(route.member, item);
  try { return await delivery.run(item, run); }
  finally { starting.delete(route.member); }
}

export function setExpertJobMode(mode: TaskPendingJobs) { state.expertJobMode = mode; }
export function getExpertJobMode() { return state.expertJobMode; }
const sharedExtension = fileURLToPath(new URL('./extension.ts', import.meta.url));

export function setInitializationApproval(approval: string | undefined) {
  if (approval !== undefined && !/^[a-f0-9]{64}$/.test(approval)) {
    throw new Error('--approve-init requires the exact SHA-256 proposal digest.');
  }
  state.approvedInitialization = approval;
}

export function initializationApproval() { return state.approvedInitialization; }

export function registerNativeParent(ctx: ExtensionContext, prepare: NativeParent['prepare'], captureInput?: NativeParent['captureInput'],
  request?: NativeParent['request'], registered?: NativeParent['registered']) {
  const sid = ctx.sessionManager.getSessionId();
  if (parents.has(sid) && (parents.get(sid) !== null || delivery.getStore()?.resumeSid !== sid)) {
    throw new Error('This native parent session is already bound.');
  }
  const parent = { generation: crypto.randomUUID(), member: ctx.agent.id, cwd: ctx.cwd, depth: ctx.agent.depth,
    calls: new Map<string, NativeCall>(), prepare, captureInput, request, registered };
  parents.set(sid, parent);
  return () => {
    if (parents.get(sid) !== parent) return;
    parents.set(sid, null);
    roleSessions.delete(sid);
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
  await directory({ add: { ...peer, revalidatePolicy: item.revalidatePolicy, pooled: item.pooled } });
  return async () => { await directory({ remove: peer }); };
}

export function findDelegatedPeer(sid: string, member: string) {
  return parents.get(sid)?.delegatedPeers?.({ lookup: member });
}

export async function validateNativePoolWorker(sid: string | undefined, owner: string, worker: string) {
  if (!sid) return;
  const parent = parents.get(sid);
  if (!parent?.delegatedPeers) return;
  const operation = nativeEvalCall(sid, owner);
  const peer = await parent.delegatedPeers({ lookup: worker });
  if (!operation || !peer?.pooled || peer.parent !== owner || peer.outerCallId !== operation.outerCallId) {
    throw new Error('This pooled child no longer belongs to the current workspace operation.');
  }
  await peer.revalidatePolicy?.();
  return peer.generation;
}

export function bindNativePoolDrain(sid: string | undefined, owner: string, manager: Pick<AsyncJobManagerApi, 'cancelAndReapOwnerJobs'>) {
  if (!sid) return;
  const directory = parents.get(sid)?.delegatedPeers;
  if (!directory) return;
  const operation = nativeEvalCall(sid, owner);
  if (!operation) throw new Error('The native workpool needs an authenticated eval operation.');
  // The aggregate job may drain after the expert gate has closed.
  return async (workers: Iterable<string>) => {
    // Native registry services load only after the preload hooks are installed.
    const { AgentLifecycleManager } = await import('@oh-my-pi/pi-coding-agent/registry/agent-lifecycle');
    const { exactNativeRef } = await import('./peer.ts');
    await Promise.all(Array.from(workers, async member => {
      const peer = await directory({ lookup: member, draining: true });
      if (peer?.parent !== owner || peer.outerCallId !== operation.outerCallId) return;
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
  if (sid && (delivery.getStore() || session.cwd === process.env.OMP_CONDUCTOR_ROOT)) roleSessions.set(sid, new WeakRef(session));
}

export function managedNativeTask(sid: string | undefined) {
  return sid !== undefined && (parents.has(sid) || roleSessions.has(sid));
}

function digestDefinition(definition: AgentDefinition) {
  return createHash('sha256').update(JSON.stringify(definition, (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value)).digest('hex');
}

async function discoveredRoles(cwd: string, roots: EffectiveExtensionRoots | undefined, sessionAgents?: readonly AgentDefinition[]) {
  // OMP modules must load after the preload's native hooks have been installed.
  const { discoverAgents } = await import('@oh-my-pi/pi-coding-agent/task/discovery');
  const { agents } = await discoverAgents(cwd, undefined, roots);
  const roles = new Map(agents.map(agent => [agent.name, agent]));
  for (const agent of sessionAgents ?? []) if (!roles.has(agent.name)) roles.set(agent.name, agent);
  return roles;
}

export async function discoverNativeRoles(sid: string) {
  const session = roleSessions.get(sid)?.deref();
  if (!session) throw new Error('The native task tool is unavailable in this coordinator session.');
  // Loading native policy here preserves the preload's hook installation order.
  const { cfgTaskDisabledAgents } = await import('@oh-my-pi/pi-coding-agent/task/settings');
  const { spawnDenial } = await import('@oh-my-pi/pi-coding-agent/task/spawn-policy');
  const roles = await discoveredRoles(session.cwd, session.effectiveExtensionRoots?.(), session.getSessionAgents?.());
  const disabled = cfgTaskDisabledAgents.get(session.settings);
  return [...roles.values()]
    .filter(agent => !disabled.includes(agent.name) && !spawnDenial(session, agent.name))
    .map(agent => ({ name: agent.name, source: agent.source, digest: digestDefinition(agent),
      tools: agent.tools, spawns: Array.isArray(agent.spawns) ? agent.spawns : undefined }));
}

export function pinNativeRoles(sid: string | undefined, callId: string, raw: unknown,
  policies: readonly { agent: AgentDefinition; effectiveAgent: AgentDefinition }[], reportPreparation?: NativeTask['reportPreparation']) {
  if (!sid || !parents.has(sid)) return;
  const parent = parents.get(sid);
  const call = parent?.calls.get(callId);
  if (!parent || !call || call.roles) throw new Error('Only the authenticated native task call may pin its role selection.');
  if (parent.request) call.reportPreparation = reportPreparation;
  const input = raw as { tasks?: { agent?: string }[]; agent?: string } | undefined;
  const items = Array.isArray(input?.tasks) ? input.tasks : [input];
  call.roles = policies.map(({ agent, effectiveAgent }, index) => {
    const requested = items[index]?.agent;
    if (requested !== undefined && requested.trim() !== agent.name ||
        requested === undefined && parent.depth === 1 && (agent.name !== 'task' || agent.source !== 'bundled')) {
      throw new Error('Native task role selection did not resolve the requested Agent or bundled temporary task.');
    }
    return { roleSource: { kind: requested === undefined && agent.name === 'task' && agent.source === 'bundled' ? 'task' : 'agent',
      name: agent.name, source: agent.source, digest: digestDefinition(effectiveAgent) },
      definitionDigest: digestDefinition(agent) };
  });
}

// Private host metadata on a parsed and rendered skill draft. A symbol is
// intentionally omitted from OMP's persisted/transmitted transcript details.
export const nativeSkillInput = Symbol('conductor-native-skill-input');

export function captureNativeInput(sid: string, text: string, source: 'direct' | 'skill' = 'direct') {
  if (!text.trim() || source === 'direct' && text.trimStart().startsWith('/')) return;
  parents.get(sid)?.captureInput?.(text, source);
}

export function authorizeNativeTask(sid: string, callId: string, outerCallId?: string) {
  const parent = parents.get(sid);
  if (!parent || !callId || parent.calls.has(callId)) throw new Error('The native workspace task call is not new or has no authorized parent.');
  parent.calls.set(callId, { claimed: new Set(), outerCallId });
}

// Called by the pinned host after it has resolved the role and allocated the
// actual member id. Only the approved tool call may claim that item once.
export function identifyNativeTask(options: Options, sid: string | undefined, kind: string, isolated: boolean, name?: string,
  definition?: AgentDefinition) {
  if (!sid || !parents.has(sid)) return;
  const parent = parents.get(sid);
  const evalCall = kind === 'eval' && parent?.delegatedPeers && nativeEvalCall(sid, parent.member);
  const callId = kind === 'task' ? options.parentToolCallId : evalCall ? evalCall.callId : undefined;
  if (!parent || !callId) throw new Error('Only an authenticated native task or expert eval call may spawn a child.');
  if (isolated) throw new Error('OMP task isolation cannot be nested inside a Conductor-managed workspace view.');
  const key = evalCall ? `${callId}\0${options.id}` : callId;
  if (evalCall && definition) {
    if (parent.calls.has(key)) throw new Error('This native eval child already has an authenticated dispatch.');
    const roles: RoleSelection[] = [];
    roles[options.index] = { roleSource: { kind: 'agent', name: definition.name, source: definition.source,
      digest: digestDefinition(options.agent) }, definitionDigest: digestDefinition(definition) };
    parent.calls.set(key, { claimed: new Set(), roles, outerCallId: evalCall.outerCallId });
    options.parentToolCallId = callId;
  }
  const call = parent.calls.get(key);
  if (!call) throw new Error('Only an authenticated native task call may spawn a team member.');
  const selection = call.roles?.[options.index];
  if (!selection || !definition || selection.definitionDigest !== digestDefinition(definition) ||
      selection.roleSource.digest !== digestDefinition(options.agent)) {
    throw new Error(`The selected OMP Agent definition changed or was not pinned for ${options.agent.name}; no substitute was launched.`);
  }
  options.conductorParent = { sid, name, member: options.id, callId, index: options.index, key, selection, generation: parent.generation };
}

export async function bindNativeRolePolicy(options: Options, request: StructuredSubagentRequest, policy: EffectiveSubagentPolicy,
  resolve: (request: StructuredSubagentRequest) => Promise<EffectiveSubagentPolicy>, preflight?: EffectiveSubagentPolicy) {
  const proof = options.conductorParent;
  if (!proof) return;
  if (preflight && (digestDefinition(preflight.agent) !== proof.selection.definitionDigest ||
      digestDefinition(preflight.effectiveAgent) !== proof.selection.roleSource.digest)) {
    throw new Error(`The selected OMP Agent definition changed after native preflight: ${options.agent.name}.`);
  }
  // Loaded during admission, after the native preload's hooks are installed.
  const { cfgTaskAgentMcp, cfgTaskMaxRecursionDepth, cfgTaskPeerMessaging } = await import('@oh-my-pi/pi-coding-agent/task/settings');
  const { session, invocationKind, agent, blockedAgent, assignment, model, perCallModel, isolation, enableIrc, enableLsp, structured, schemaMode } = request;
  const source = new WeakRef(session);
  const input = { invocationKind, agent, blockedAgent, assignment, model, perCallModel, isolation, enableIrc, enableLsp, structured, schemaMode,
    ...(Object.hasOwn(request, 'outputSchema') ? { outputSchema: request.outputSchema } : {}) };
  const name = options.agent.name;
  const authority = parents.get(proof.sid);
  const capabilities = (live: ToolSession, selected: EffectiveSubagentPolicy) => JSON.stringify([
    selected.planMode || live.restrictToolNames === true, live.allowRestrictedExtensionTools === true,
    live.enableMCP !== false, live.mcpServers, cfgTaskAgentMcp.get(live.settings)[name],
    selected.enableLsp, selected.enableIrc, cfgTaskPeerMessaging.get(live.settings), cfgTaskMaxRecursionDepth.get(live.settings),
  ]);
  const expected = capabilities(session, policy);
  proof.revalidatePolicy = async () => {
    const live = source.deref();
    if (!live || parents.get(proof.sid) !== authority) throw new Error('The native role policy owner is no longer active.');
    await live.settings.reloadFromDisk({ includeParents: true });
    const current = await resolve({ ...input, session: live });
    if (digestDefinition(current.agent) !== proof.selection.definitionDigest ||
        digestDefinition(current.effectiveAgent) !== proof.selection.roleSource.digest ||
        capabilities(live, current) !== expected || current.isIsolated) {
      throw new Error(`The live OMP Agent definition or capability policy changed: ${name}. Dispatch a new attempt.`);
    }
  };
}

export function nativeTaskJobCall(sid: string | undefined, callId: string) {
  const call = sid ? parents.get(sid)?.calls.get(callId) : undefined;
  if (call) return { toolCallId: call.outerCallId ?? callId };
}

// The pinned native tool calls this after member allocation, before registering
// its job. Only that registration can attach a native generation to the request.
export function prepareNativeTaskJob(sid: string | undefined, callId: string, member: string, name: string | undefined,
  itemIndex: number) {
  const parent = sid ? parents.get(sid) : undefined;
  if (!parent?.request || !parent.registered) return;
  const call = parent.calls.get(callId);
  const selection = call?.roles?.[itemIndex];
  if (!call || !selection || call.requests?.has(itemIndex)) throw new Error('The native job has no unused authenticated task item.');
  const id = parent.request({ member, name: name?.trim() || member.slice(parent.member.length + 1),
    role: selection.roleSource.name, roleSource: selection.roleSource, callId, itemIndex, reportPreparation: call.reportPreparation });
  (call.requests ??= new Map()).set(itemIndex, { member, id });
  return (job: AsyncJob | undefined) => { parent.registered!(id, job); };
}

function routeDepth(route: Route) {
  return route.kind === 'delegated' ? route.depth : route.kind === 'coordinator' ? 1 : 2;
}

function checkOptions(options: Options, route: Route, anchored: boolean) {
  if (options.id !== route.member || options.parentAgentId !== route.parent || options.agent.name !== route.role ||
      options.conductorParent?.sid !== route.parentSid || options.parentToolCallId !== route.callId || options.index !== route.itemIndex ||
      options.taskDepth !== routeDepth(route) - 1 || options.worktree !== undefined ||
      options.cwd !== (anchored ? route.cwd : route.parentCwd) || options.additionalDirectories?.length) {
    throw new Error('Native child identity, role, or workspace route did not match the authorization.');
  }
  const { selection, member, callId, index } = options.conductorParent;
  const attemptRole = route.kind === 'expert' && route.attempt.roleSource;
  if (!selection || member !== options.id || callId !== options.parentToolCallId || index !== options.index ||
      selection.roleSource.digest !== digestDefinition(options.agent) || attemptRole && (
      attemptRole.kind !== selection.roleSource.kind || attemptRole.name !== selection.roleSource.name ||
      attemptRole.source !== selection.roleSource.source || attemptRole.digest !== selection.roleSource.digest)) {
    throw new Error(`The routed OMP Agent definition changed for ${options.agent.name}; no substitute was launched.`);
  }
}

export async function routeSubprocess(run: typeof Executor.runSubprocess, options: Options) {
  if (options.conductorRoute) throw new Error('Unexpected pre-routed native task.');
  const proof = options.conductorParent;
  if (!proof) return run(options);
  const parent = parents.get(proof.sid);
  const callId = options.parentToolCallId;
  const items = parent?.calls.get(proof.key);
  if (!parent || proof.generation !== parent.generation || !callId || !items || items.claimed.has(options.index) ||
      proof.selection !== items.roles?.[options.index] || proof.member !== options.id || proof.callId !== callId ||
      options.parentAgentId !== parent.member || options.cwd !== parent.cwd || options.taskDepth !== parent.depth ||
      options.worktree !== undefined || options.additionalDirectories?.length) {
    throw new Error('Native task item does not belong to its current authenticated parent and call.');
  }
  items.claimed.add(options.index);
  const requested = items.requests?.get(options.index);
  if (requested && requested.member !== options.id) throw new Error('The allocated native member differs from the original task request.');
  if (!parent.request) options.signal?.throwIfAborted();
  const grant = await parent.prepare({ member: options.id, name: proof.name?.trim() || options.id.slice(parent.depth ? parent.member.length + 1 : 0),
    role: options.agent.name, roleSource: proof.selection.roleSource, callId, outerCallId: items.outerCallId,
    itemIndex: options.index, signal: options.signal, requestId: requested?.id, reportPreparation: items.reportPreparation });
  const { route } = grant;
  let result: SingleResult | undefined;
  let cleanup: Promise<void> | undefined;
  let invoked = false;
  try {
    checkOptions(options, route, false);
    let settings = options.settings;
    let peerMessaging = options.enableIrc !== false && (options.agent.tools === undefined || options.agent.tools.includes('write'));
    if (settings) {
      // Keep the preload free of runtime OMP imports until its hooks are installed.
      const { cfgTaskPeerMessaging, cfgTaskPendingJobs } = await import('@oh-my-pi/pi-coding-agent/task/settings');
      peerMessaging &&= cfgTaskPeerMessaging.get(settings);
      if (route.kind !== 'coordinator') {
        settings = settings.overlay();
        cfgTaskPendingJobs.override(settings, route.kind === 'delegated' ? 'block' : route.jobMode);
      }
    }
    await proof.revalidatePolicy?.();
    if (parents.get(proof.sid) !== parent) throw new Error('The native task parent ended before child admission.');
    options.signal?.throwIfAborted();
    grant.revalidate?.();
    const routed: Options = { ...options, settings, cwd: route.cwd, conductorRoute: route, additionalDirectories: undefined,
      conductorChecks: checkRegistry.current, conductorPeerMessaging: peerMessaging,
      conductorPeers: route.kind === 'delegated' ? parent.delegatedPeers : undefined,
      onCleanupDeferred(completion) { cleanup = completion; options.onCleanupDeferred?.(completion); },
      ...(grant.observe && { onProgress(progress: AgentProgress) {
        options.onProgress?.(progress);
        grant.observe?.();
      } }),
      keepAlive: options.keepAlive !== false && (route.kind === 'expert' && peerMessaging ||
        route.kind === 'delegated' && options.conductorPoolWorker === true),
      noContextFiles: true, contextFiles: [], workspaceTree: undefined,
      preloadedExtensionPaths: options.preloadedExtensionPaths?.includes(sharedExtension)
        ? options.preloadedExtensionPaths : [...options.preloadedExtensionPaths ?? [], sharedExtension] };
    result = await deliver(route, () => {
      invoked = true;
      return run(routed);
    }, peerMessaging, undefined, routed);
    return result;
  } finally {
    // A delegated native job owns the outer expert's write window. It must
    // not report completion while its executor still owns a deferred cleanup.
    if (cleanup && route.kind === 'delegated') await cleanup;
    else if (cleanup) void cleanup.then(() => grant.terminal?.(result, invoked),
      error => grant.terminal?.(result, invoked, error ?? new Error('Native deferred cleanup failed.')));
    else grant.terminal?.(result, invoked);
  }
}

export function routeWorker(run: typeof Executor.runSubagentRunRequest, request: Executor.SubagentRunRequest) {
  const options: Options = request.options;
  const route = options.conductorRoute;
  if (!route) {
    if (options.conductorParent) throw new Error('Worker received an unbound team task.');
    return run(request);
  }
  checkOptions(options, route, true);
  checkRegistry.current = options.conductorChecks;
  return deliver(route, async () => {
    await options.conductorParent?.revalidatePolicy?.();
    options.signal?.throwIfAborted();
    return run(request);
  }, options.conductorPeerMessaging !== false, undefined, options);
}

const nativeTodoBan = 'No TODO tracking, no progress updates.';
const nativeTeamBoundary = 'Do not use native personal TODO tracking or routine progress updates. Use the project planning and reporting tools as specified below.';
const nativePrewalkBoundary = 'Use native TODO only for the OMP prewalk handoff. Track the project separately with the project planning and reporting tools below.';
const nativePeerLimits = '- Messages: only a question that blocks you or a blocker/decision report, sent directly to the one agent that can answer. Short; never long-form content.\n- NEVER send FYI, progress, or "editing <file>" announcements.';
const teamPeerLimits = '- For team work, discuss changes, questions, blockers, and useful results directly with the affected members. Use their exact current project addresses.';
// OMP 19.8.14: only the unrendered template is changed. Native role
// instructions and delegator-provided task text are not rewritten.
const nativeTemplateDigest = '508707c9198d380b7893a7ac33bcc9f1777bcadbbb50e50d1831f06351e628f0';
let verifiedTemplate: { source: string; team: string; prewalk: string } | undefined;

function nativePromptDigest(text: string) {
  return createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex');
}

export function routedPrompt(member: string, cwd: string, template: string, nativeTodoRequired = false) {
  const item = starting.get(member);
  if (!item) return;
  if (item !== delivery.getStore() || item.refused || item.route.cwd !== cwd) {
    throw new Error('The native system prompt could not be bound to the authorized team session.');
  }
  if (item.route.kind === 'delegated') {
    item.promptReady = true;
    return;
  }
  if (nativeTodoRequired && item.route.kind === 'coordinator') {
    throw new Error('OMP prewalk requires a native TODO tool unavailable to the Conductor coordinator. Select a role without prewalk for the coordinator.');
  }
  if (verifiedTemplate?.source !== template) {
    if (nativePromptDigest(template) !== nativeTemplateDigest) {
      throw new Error('Unsupported OMP subagent system prompt; the team launch cannot safely enable project planning.');
    }
    const team = template.replace(nativePeerLimits, teamPeerLimits)
      .replace('Message Main only for questions, blockers, or decisions — never progress or completion reports.',
        'Report project outcomes as described in the Conductor instructions.');
    verifiedTemplate = { source: template, team: team.replaceAll(nativeTodoBan, nativeTeamBoundary),
      prewalk: team.replaceAll(nativeTodoBan, nativePrewalkBoundary) };
  }
  const { route } = item;
  const instructions = route.kind === 'coordinator' ? sharedCoordinatorPrompt() : sharedExpertPrompt();
  item.promptReady = true;
  return { template: nativeTodoRequired ? verifiedTemplate.prewalk : verifiedTemplate.team, instructions };
}

// Only the original native warm reviver gets this route; there is no persisted
// permission to reopen a team mount through a detached or cold task entry.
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
      await options?.conductorParent?.revalidatePolicy?.();
      await revalidateResume();
      signal?.throwIfAborted();
      return revive(ref, signal);
    }, item.peerMessaging, admittedSid);
  };
}

export function routeSessionAuthority() {
  const item = delivery.getStore();
  return { resumeSid: item?.resumeSid, peerMessaging: item?.peerMessaging ?? false };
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

// OMP isolates extension load and session_start failures and may otherwise
// prompt with its native tool list even when the trusted extension never ran.
export function guardRouteStartup(member: string) {
  // Observation only: losing the async context must not turn off the guard,
  // and only the original async context may claim or complete the admission.
  const item = starting.get(member);
  if (!item) return;
  return (sid: string) => {
    if (item.admittedSid === sid && item.promptReady) return;
    item.refused = true;
    roleSessions.delete(sid);
    const failure = item.startupFailure;
    const reason = failure instanceof Error ? failure.message : failure !== undefined ? String(failure)
      : item.admittedSid === sid ? 'The known OMP team system prompt was not built.'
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