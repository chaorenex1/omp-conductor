import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type * as Executor from '@oh-my-pi/pi-coding-agent/task/executor';
import type { TaskPendingJobs } from '@oh-my-pi/pi-coding-agent/task/settings';
import type { SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';
import type { SharedAssignment } from '../planning/plan.ts';

interface BaseRoute { member: string; parent: string; parentSid: string; parentCwd: string; role: string; cwd: string }
export interface CoordinatorRoute extends BaseRoute {
  kind: 'coordinator';
  goalId: string;
  expectedEpoch: number;
  resume: boolean;
  approval?: string;
  jobMode: TaskPendingJobs;
}
export interface ExpertRoute extends BaseRoute { kind: 'expert'; attempt: SharedAssignment; provider: string; jobMode: TaskPendingJobs }
export type Route = CoordinatorRoute | ExpertRoute;
type Options = Executor.ExecutorOptions & { conductorRoute?: Route };

interface Grant {
  route: Route;
  terminal?: (result: SingleResult | undefined) => void;
  revalidate?: () => void;
}
interface RouteDelivery {
  route: Route;
  used: boolean;
  admittedSid?: string;
  startupFailure?: unknown;
  refused?: boolean;
}
interface RouteState {
  delivery: AsyncLocalStorage<RouteDelivery>;
  starting: Map<string, RouteDelivery>;
  delegated: Map<string, Grant>;
  pending: Map<string, Grant & { callId: string }>;
  approvedInitialization?: string;
  expertJobMode: TaskPendingJobs;
}

// The trusted extension loader and executor preload share grants in one VM.
// A Worker gets its own table and receives only the routed native request.
const routeKey = Symbol.for('omp-conductor.shared.routing');
const host = globalThis as typeof globalThis & { [routeKey]?: RouteState };
const state: RouteState = (host[routeKey] ??= {
  delivery: new AsyncLocalStorage(), starting: new Map(), delegated: new Map(), pending: new Map(), expertJobMode: 'block',
});
const { delivery, starting, delegated, pending } = state;

async function deliver<T>(route: Route, run: () => Promise<T>) {
  const item: RouteDelivery = { route, used: false };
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
    throw new Error('OMP_CONDUCTOR_P0_INIT_APPROVAL must be an exact SHA-256 proposal digest.');
  }
  state.approvedInitialization = approval;
}

export function initializationApproval() { return state.approvedInitialization; }

// Register only the native task invocation produced by our approved tool body.
export function delegateRoutes(routes: Route[], terminal?: (route: Route, result: SingleResult | undefined) => void, revalidate?: (route: Route) => void) {
  for (const route of routes) {
    if (delegated.has(route.member) || pending.has(route.member)) throw new Error('Duplicate workspace spawn grant.');
  }
  for (const route of routes) delegated.set(route.member, {
    route, terminal: terminal && (result => terminal(route, result)), revalidate: revalidate && (() => revalidate(route)),
  });
  return (member?: string) => {
    for (const route of routes) if (!member || route.member === member) {
      if (delegated.get(route.member)?.route === route) delegated.delete(route.member);
      if (pending.get(route.member)?.route === route) pending.delete(route.member);
    }
  };
}

export function grantSpawn(ctx: ExtensionContext, event: { invocationKind: string; spawnKey?: string; parentToolCallId?: string; agent: string }) {
  const grant = event.spawnKey ? delegated.get(event.spawnKey) : undefined;
  const route = grant?.route;
  if (event.invocationKind !== 'task' || !route || !event.parentToolCallId || pending.has(route.member) ||
      route.parent !== ctx.agent.id || route.parentSid !== ctx.sessionManager.getSessionId() || route.parentCwd !== ctx.cwd ||
      route.role !== event.agent) {
    return { block: true, reason: 'No matching one-time workspace task authorization.' };
  }
  delegated.delete(route.member);
  try { grant?.revalidate?.(); }
  catch (error) { return { block: true, reason: error instanceof Error ? error.message : String(error) }; }
  pending.set(route.member, { ...grant, route, callId: event.parentToolCallId });
}

function checkOptions(options: Options, route: Route, anchored: boolean) {
  if (options.id !== route.member || options.parentAgentId !== route.parent || options.agent.name.toLowerCase() !== route.role ||
      options.taskDepth !== (route.kind === 'coordinator' ? 0 : 1) || options.worktree !== undefined ||
      options.cwd !== (anchored ? route.cwd : route.parentCwd) || options.additionalDirectories?.length ||
      ((route.kind === 'coordinator' || route.attempt.roleSource === 'temporary') && options.agent.source !== 'bundled')) {
    throw new Error('Native child identity, role, or workspace route did not match the authorization.');
  }
}

export async function routeSubprocess(run: typeof Executor.runSubprocess, options: Options) {
  const grant = pending.get(options.id);
  if (!grant || grant.callId !== options.parentToolCallId || options.conductorRoute !== undefined) {
    throw new Error('Unrouted native task execution is disabled in a shared workspace.');
  }
  pending.delete(options.id);
  const { route } = grant;
  let result: SingleResult | undefined;
  let cleanup: Promise<void> | undefined;
  try {
    checkOptions(options, route, false);
    grant.revalidate?.();
    let settings = options.settings;
    if (settings && route.kind === 'expert') {
      // Keep the preload free of runtime OMP imports until its hooks are installed.
      const { cfgTaskPendingJobs } = await import('@oh-my-pi/pi-coding-agent/task/settings');
      settings = settings.overlay();
      cfgTaskPendingJobs.override(settings, route.jobMode);
    }
    const routed: Options = { ...options, settings, cwd: route.cwd, conductorRoute: route, additionalDirectories: undefined,
      onCleanupDeferred(completion) { cleanup = completion; options.onCleanupDeferred?.(completion); },
      keepAlive: false, enableMCP: false, noContextFiles: true, contextFiles: [], workspaceTree: undefined,
      preloadedExtensionPaths: [sharedExtension], preloadedPreparedExtensions: undefined, preloadedCustomToolPaths: [], customTools: undefined,
      extensionRoots: () => ({ mode: 'explicit-only', explicit: [sharedExtension], configured: [], configuredLevel: 'user' }) };
    result = await deliver(route, () => run(routed));
    return result;
  } finally {
    if (cleanup) void cleanup.then(() => grant.terminal?.(result), () => grant.terminal?.(undefined));
    else grant.terminal?.(result);
  }
}

export function routeWorker(run: typeof Executor.runSubagentRunRequest, request: Executor.SubagentRunRequest) {
  const options: Options = request.options;
  const route = options.conductorRoute;
  if (!route) throw new Error('Worker cannot start a session without a workspace route.');
  checkOptions(options, route, true);
  return deliver(route, () => run(request));
}

// A persisted/detached entry has no fresh executor context. Same name, role
// and directory cannot re-create this one-time admission.
export function consumeRoute(ctx: ExtensionContext) {
  const item = delivery.getStore();
  const a = ctx.agent;
  if (!item || item.used || item.refused || a.kind !== 'sub' || a.id !== item.route.member || a.parentId !== item.route.parent ||
      a.name !== item.route.role || a.depth !== (item.route.kind === 'coordinator' ? 1 : 2) || ctx.cwd !== item.route.cwd) {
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
    if (item.admittedSid === sid) return;
    item.refused = true;
    const failure = item.startupFailure;
    const reason = failure === undefined ? 'The trusted workspace extension did not finish startup.'
      : failure instanceof Error ? failure.message : String(failure);
    throw new Error(`Workspace session admission failed for ${member}: ${reason}`);
  };
}

export function completeRouteStartup(ctx: ExtensionContext) {
  const item = delivery.getStore();
  if (!item?.used || item.route.member !== ctx.agent.id || item.refused) {
    throw new Error('The native session stopped waiting for workspace admission.');
  }
  item.admittedSid = ctx.sessionManager.getSessionId();
}

export function failRouteStartup(ctx: ExtensionContext, error: unknown) {
  const item = starting.get(ctx.agent.id);
  if (!item || item.route.cwd !== ctx.cwd || item.route.parent !== ctx.agent.parentId) return;
  item.startupFailure = error;
  item.admittedSid = undefined;
}