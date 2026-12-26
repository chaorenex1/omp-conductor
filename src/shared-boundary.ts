import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentTool, AgentToolResult } from '@oh-my-pi/pi-agent-core';
import { isArkSchema } from '@oh-my-pi/pi-ai/utils/schema';
import type { AsyncJobManagerApi, AsyncJobRegisterOptions, AsyncJobType } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import type { ExtensionAgentIdentity, ExtensionAsyncJobAccess } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/types';
import type { EditMode } from '@oh-my-pi/pi-coding-agent/tools/details/edit';
import type { ExtensionRunner } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/runner';

type Execute = OmitThisParameter<AgentTool['execute']>;
export type ToolGate = (name: string, cwd: string, execute: Execute, args: Parameters<Execute>, editMode?: EditMode) => Promise<AgentToolResult>;
interface NativeBoundaryState {
  gates: Map<string, { actor: ExtensionAgentIdentity; gate: ToolGate }>;
  active: AsyncLocalStorage<string>;
  sources: Map<string, NonNullable<ExtensionAsyncJobAccess['manager']>>;
}

// OMP loads trusted extensions in a separate module namespace. The preload
// and active extension must share the same authority table in this VM only.
const boundaryKey = Symbol.for('omp-conductor.shared.native-boundary');
const host = globalThis as typeof globalThis & { [boundaryKey]?: NativeBoundaryState };
const { gates, active, sources } = (host[boundaryKey] ??= {
  gates: new Map(), active: new AsyncLocalStorage<string>(), sources: new Map(),
});

export function shellJobKey(id: string, generation: number) {
  return `conductor-p0-shell-parent:${id}/${generation}`;
}

// The native Worker codec preserves toolCallId. Only its shellChild lane uses
// this private marker; ordinary command rows keep their native call IDs.
export function bindNativeShellParent(manager: Pick<AsyncJobManagerApi, 'getJob'>, type: AsyncJobType, options?: AsyncJobRegisterOptions) {
  if (type !== 'bash' || options?.origin !== 'shellChild' || !options.parentJob) return options;
  const parent = manager.getJob(options.parentJob.id);
  return parent?.generation === options.parentJob.generation
    ? { ...options, toolCallId: shellJobKey(parent.id, parent.generation) } : options;
}

export function registerNativeJobs(sid: string, source: ExtensionAsyncJobAccess['manager']) {
  if (source) sources.set(sid, source);
}

export function takeNativeJobs(sid: string) {
  const source = sources.get(sid);
  sources.delete(sid);
  return source;
}

export function installToolGate(sid: string, actor: ExtensionAgentIdentity, gate: ToolGate) {
  if (gates.has(sid)) throw new Error('Shared-workspace tool identity is already bound.');
  const admission = { actor, gate };
  gates.set(sid, admission);
  return () => { if (gates.get(sid) === admission) gates.delete(sid); };
}

// OMP's wrapper retains the native schema, rendering, approval flow and UI.
// Only its actual execute target is interposed, where the final unredacted
// arguments are available after approval and before any native side effect.
export function guardTool<T extends AgentTool>(tool: T, runner: Pick<ExtensionRunner, 'sessionId' | 'cwd'>, delegatedActor?: ExtensionAgentIdentity): T {
  const execute = tool.execute.bind(tool);
  const guarded: Execute = (...args) => {
    const sid = runner.sessionId;
    const admission = gates.get(sid);
    if (!admission) throw new Error('Shared-workspace authorization has not completed for this native tool session.');
    const { actor, gate } = admission;
    if (delegatedActor && (delegatedActor.id !== actor.id || delegatedActor.kind !== actor.kind ||
        delegatedActor.depth !== actor.depth || delegatedActor.name !== actor.name || delegatedActor.parentId !== actor.parentId)) {
      throw new Error('This alternate tool actor has no shared-workspace authorization.');
    }
    if (active.getStore() === sid) {
      throw new Error('Nested native tool execution in a shared-workspace operation is not authorized.');
    }
    const editor = tool.name === 'edit' && 'mode' in tool ? tool as T & { mode: EditMode } : undefined;
    const cwd = runner.cwd;
    const checkedExecute: Execute = (...nativeArgs) => {
      if (runner.cwd !== cwd || runner.sessionId !== sid) throw new Error('Tool session or root changed before native execution.');
      return execute(...nativeArgs);
    };
    return active.run(sid, () => gate(tool.name, cwd, checkedExecute, args, editor?.mode));
  };
  return new Proxy(tool, {
    get(target, key) {
      if (key === 'execute') return guarded;
      const value: unknown = Reflect.get(target, key, target);
      // Native tools use private instance fields in their render and approval methods.
      return typeof value === 'function' && !isArkSchema(value) && typeof value.bind === 'function' ? value.bind(target) : value;
    },
  });
}