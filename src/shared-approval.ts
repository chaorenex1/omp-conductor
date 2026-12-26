import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { ExtensionRunner } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/runner';
import type { ExtensionAgentIdentity, ExtensionUIContext } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/types';
import type { Route } from './shared-route.ts';

type Approve = NonNullable<ExtensionUIContext['approve']>;
interface ApprovalHost { approve: Approve; signal: AbortSignal }
interface ApprovalSession {
  actor: ExtensionAgentIdentity;
  cwd: string;
  lifetime: AbortSignal;
  host: ApprovalHost;
  parent?: ApprovalSession;
}

// OMP's preload and trusted extension load in separate module namespaces.
// No cross-VM fallback: a worker without live interactive authority still refuses.
const key = Symbol.for('omp-conductor.shared.approval');
const host = globalThis as typeof globalThis & { [key]?: Map<string, ApprovalSession> };
const sessions = host[key] ??= new Map();

export function registerSharedApproval(ctx: ExtensionContext, route?: Route) {
  const sid = ctx.sessionManager.getSessionId();
  const lifetime = new AbortController();
  const parent = route && sessions.get(route.parentSid);
  let ui: ApprovalHost;
  if (route) {
    if (!parent || parent.actor.id !== route.parent || parent.cwd !== route.parentCwd || parent.lifetime.aborted) return;
    ui = parent.host;
  } else {
    if (ctx.agent.kind !== 'main' || !ctx.hasUI || !ctx.ui.approve) return;
    ui = { approve: ctx.ui.approve.bind(ctx.ui), signal: lifetime.signal };
  }
  if (sessions.has(sid)) throw new Error('Shared workspace approval is already bound to this session.');
  const entry = { actor: ctx.agent, cwd: ctx.cwd, lifetime: lifetime.signal, host: ui, parent };
  sessions.set(sid, entry);
  return () => {
    if (sessions.get(sid) === entry) sessions.delete(sid);
    lifetime.abort(new Error('Shared workspace approval session ended.'));
  };
}

export function withSharedApproval(runner: ExtensionRunner, delegated?: ExtensionAgentIdentity): ExtensionRunner {
  const routed = () => {
    const session = sessions.get(runner.sessionId);
    if (!session?.parent || session.cwd !== runner.cwd || session.lifetime.aborted ||
        session.parent.lifetime.aborted || session.host.signal.aborted) return;
    const actor = session.actor;
    if (delegated && (delegated.id !== actor.id || delegated.kind !== actor.kind || delegated.name !== actor.name ||
        delegated.parentId !== actor.parentId || delegated.depth !== actor.depth)) return;
    return session;
  };
  const approve: Approve = async (prompt, options) => {
    const session = routed();
    if (!session?.parent) throw new Error('The interactive shared workspace approval is no longer available.');
    const signal = AbortSignal.any([session.lifetime, session.parent.lifetime, session.host.signal,
      ...(options?.signal ? [options.signal] : [])]);
    signal.throwIfAborted();
    const scope = `Shared workspace: ${session.actor.id} (${session.cwd})`;
    const answer = await session.host.approve({ ...prompt, full: `${prompt.full}\n${scope}`,
      compact: `${prompt.compact}\n${scope}` }, { ...options, signal });
    signal.throwIfAborted();
    return answer;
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
