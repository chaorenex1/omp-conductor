import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { ExtensionRunner } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/runner';
import type { ExtensionAgentIdentity, ExtensionUIContext } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/types';
import { prompt } from '../resources/prompts.ts';
import type { Route } from './route.ts';

export type NativeApprovalRelay = NonNullable<ExtensionUIContext['approve']>;
interface ApprovalSession {
  actor: ExtensionAgentIdentity;
  cwd: string;
  lifetime: AbortSignal;
  approve: NativeApprovalRelay;
  routed: boolean;
}

// OMP's preload and trusted extension load in separate module namespaces.
// Worker sessions get only their parent's live approval callback over native RPC.
const key = Symbol.for('omp-conductor.shared.approval');
const host = globalThis as typeof globalThis & { [key]?: Map<string, ApprovalSession> };
const sessions = host[key] ??= new Map();

export function nativeApprovalRelay(route: Route) {
  const parent = sessions.get(route.parentSid);
  if (parent?.actor.id === route.parent && parent.cwd === route.parentCwd && !parent.lifetime.aborted) return parent.approve;
}

export function registerSharedApproval(ctx: ExtensionContext, route?: Route, relay?: NativeApprovalRelay) {
  const sid = ctx.sessionManager.getSessionId();
  const approve = route ? relay ?? nativeApprovalRelay(route) : ctx.agent.kind === 'main' && ctx.hasUI ? ctx.ui.approve?.bind(ctx.ui) : undefined;
  if (!approve) return;
  if (sessions.has(sid)) throw new Error('Shared workspace approval is already bound to this session.');
  const lifetime = new AbortController();
  const entry: ApprovalSession = { actor: ctx.agent, cwd: ctx.cwd, lifetime: lifetime.signal, routed: route !== undefined,
    async approve(request, options) {
      const signal = options?.signal ? AbortSignal.any([lifetime.signal, options.signal]) : lifetime.signal;
      signal.throwIfAborted();
      const answer = await approve(request, { ...options, signal });
      signal.throwIfAborted();
      return answer;
    },
  };
  sessions.set(sid, entry);
  return () => {
    if (sessions.get(sid) === entry) sessions.delete(sid);
    lifetime.abort(new Error('Shared workspace approval session ended.'));
  };
}

export function withSharedApproval(runner: ExtensionRunner, delegated?: ExtensionAgentIdentity): ExtensionRunner {
  const routed = () => {
    const session = sessions.get(runner.sessionId);
    if (!session?.routed || session.cwd !== runner.cwd || session.lifetime.aborted) return;
    const actor = session.actor;
    if (delegated && (delegated.id !== actor.id || delegated.kind !== actor.kind || delegated.name !== actor.name ||
        delegated.parentId !== actor.parentId || delegated.depth !== actor.depth)) return;
    return session;
  };
  const approve: NativeApprovalRelay = async (request, options) => {
    const session = routed();
    if (!session) throw new Error('The interactive shared workspace approval is no longer available.');
    const scope = prompt('events/approval-scope', { member: session.actor.id, cwd: session.cwd });
    return session.approve({ ...request, full: `${request.full}\n${scope}`, compact: `${request.compact}\n${scope}` }, options);
  };
  const hasUI = () => runner.hasUI() || routed() !== undefined;
  const getUIContext = () => {
    const ui = runner.getUIContext();
    return !runner.hasUI() && routed() ? Object.create(ui, { approve: { value: approve } }) : ui;
  };
  // Only the native tool wrapper sees the relayed UI. The child's extension UI,
  // own approval broker, native policy, journal, and tool execution are unchanged.
  return new Proxy(runner, {
    get(target, key) {
      if (key === 'hasUI') return hasUI;
      if (key === 'getUIContext') return getUIContext;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
