import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentTool, AgentToolResult } from '@oh-my-pi/pi-agent-core';
import type { Context } from '@oh-my-pi/pi-ai';
import { isArkSchema } from '@oh-my-pi/pi-ai/utils/schema';
import type { AsyncJob, AsyncJobManagerApi, AsyncJobRegisterOptions, AsyncJobRun, AsyncJobType } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import type { InternalUrl, WriteContext } from '@oh-my-pi/pi-coding-agent/internal-urls/types';
import type { ExtensionAgentIdentity, ExtensionAsyncJobAccess } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/types';
import type { EditMode } from '@oh-my-pi/pi-coding-agent/tools/details/edit';
import type { ExtensionRunner } from '@oh-my-pi/pi-coding-agent/extensibility/extensions/runner';
import type { AgentRef } from '@oh-my-pi/pi-coding-agent/registry/agent-registry';

type Execute = OmitThisParameter<AgentTool['execute']>;
export type ToolGate = (name: string, cwd: string, execute: Execute, args: Parameters<Execute>, editMode?: EditMode,
  enclosingCall?: string, opaque?: boolean) => Promise<AgentToolResult>;
interface NativeOperation { sid: string; member: string; callId: string; evalCallId?: string; skillReadPath?: string; cancellation?: Cancellation }
interface Cancellation {
  live: boolean;
  id: string;
  path: string;
  callId: string;
  cwd: string;
  manager: AsyncJobManagerApi;
  ownerGeneration: number;
  authorize(): AsyncJob;
}
interface NativeBoundaryState {
  localSkillReads?: true;
  procWrites?: true;
  gates: Map<string, { actor: ExtensionAgentIdentity; gate: ToolGate; modelContext?: (cwd: string) => string | undefined }>;
  active: AsyncLocalStorage<NativeOperation>;
  evalCells: Map<string, Map<string, NativeOperation>>;
  sources: Map<string, NonNullable<ExtensionAsyncJobAccess['manager']>>;
  teamRunners: WeakSet<object>;
  irc: AsyncLocalStorage<{ from: string; to: string; generation: number }>;
}

// OMP loads trusted extensions in a separate module namespace. The preload
// and active extension must share the same authority table in this VM only.
const boundaryKey = Symbol.for('omp-conductor.shared.native-boundary');
const host = globalThis as typeof globalThis & { [boundaryKey]?: NativeBoundaryState };
const boundary: NativeBoundaryState = (host[boundaryKey] ??= {
  gates: new Map(), active: new AsyncLocalStorage<NativeOperation>(), evalCells: new Map(), sources: new Map(),
  teamRunners: new WeakSet(), irc: new AsyncLocalStorage(),
});

const { gates, active, evalCells, sources, teamRunners, irc } = boundary;

export function bindNativeSkillProtocol() {
  boundary.localSkillReads = true;
}

export function nativeSkillReadPath() {
  return active.getStore()?.skillReadPath;
}

export function withNativeSkillRead<T>(path: string, execute: () => Promise<T>) {
  const call = active.getStore();
  if (!call || !boundary.localSkillReads) throw new Error('OMP local skill read authorization is unavailable.');
  return active.run({ ...call, skillReadPath: path }, execute);
}

// Native write still resolves the address, applies messaging policy and
// formats the receipt. Carry only the admitted ref generation to its bus send.
export function bindWorkspaceIrc<T>(from: string, to: AgentRef, execute: () => Promise<T>) {
  return irc.run({ from, to: to.id, generation: to.generation }, execute);
}

export function nativeIrcGeneration(from: string, to: string) {
  const authority = irc.getStore();
  if (!authority) return;
  if (authority.from !== from || authority.to !== to) throw new Error('The native IRC address does not match the authorized teammate.');
  return authority.generation;
}

export function bindNativeProcProtocol() {
  boundary.procWrites = true;
}

export function exactNativeJob(manager: AsyncJobManagerApi, id: string, owner: string, ownerGeneration: number) {
  const native = manager as AsyncJobManagerApi & {
    getConductorJob?(id: string, owner: string, ownerGeneration: number): AsyncJob | undefined;
  };
  return native.getConductorJob?.(id, owner, ownerGeneration);
}

export async function withNativeJobCancellation(scope: Omit<Cancellation, 'live'>, execute: () => Promise<AgentToolResult>) {
  const operation = active.getStore();
  if (!operation || !boundary.procWrites || !gates.has(operation.sid)) throw new Error('OMP job cancellation authorization is unavailable.');
  const cancellation = { ...scope, live: true };
  try {
    const result = await active.run({ ...operation, cancellation }, execute);
    if (cancellation.live && !result.isError) throw new Error('OMP did not dispatch the authorized native cancellation.');
    return result;
  } finally {
    cancellation.live = false;
  }
}

// The native protocol may normalize an address and dispatch to a service or
// agent. Require the exact admitted tool invocation before any such lookup.
export function authorizeNativeProcWrite(url: InternalUrl, id: string, action: string, content: string, ctx?: WriteContext) {
  const session = ctx?.session;
  const sid = session?.sessionManager?.getSessionId?.();
  const operation = active.getStore();
  const cancellation = operation?.cancellation;
  if (!operation && !(sid && gates.has(sid))) return;
  if (!operation || !cancellation?.live || operation.sid !== sid || !gates.has(operation.sid) ||
      ctx?.cwd !== cancellation.cwd || session?.cwd !== cancellation.cwd || session?.getAgentId?.() !== operation.member ||
      session?.asyncJobManager !== cancellation.manager || ctx?.toolCall?.id !== cancellation.callId ||
      url.rawHref !== cancellation.path || id !== cancellation.id || action !== 'kill' || content !== '') {
    throw new Error('This proc write has no authorized native job cancellation.');
  }
  const owner = session.agentRegistry?.get(operation.member);
  const caller = session.getAgentSession?.();
  if (!caller || owner?.session?.instanceKey !== caller.instanceKey || owner.status === 'aborted' ||
      owner.generation !== cancellation.ownerGeneration) {
    throw new Error('The original native cancellation owner is no longer current.');
  }
  ctx?.signal?.throwIfAborted();
  cancellation.live = false;
  const job = cancellation.authorize();
  if (job.id !== id || job.ownerId !== operation.member) throw new Error('The native cancellation target changed.');
  return { job, ownerGeneration: owner.generation };
}

const shellParentPrefix = 'conductor-shell-parent:';
const foregroundCallSeparator = '\0';

export function shellJobKey(id: string, generation: number) {
  return `${shellParentPrefix}${id}/${generation}`;
}

export interface ShellJobParent {
  key: string;
  foreground?: { ownerId: string; callId: string };
}

export function shellJobParent(toolCallId: string | undefined): ShellJobParent | undefined {
  if (!toolCallId?.startsWith(shellParentPrefix)) return;
  const separator = toolCallId.indexOf(foregroundCallSeparator, shellParentPrefix.length);
  if (separator === -1) return { key: toolCallId };
  try {
    const receipt: unknown = JSON.parse(toolCallId.slice(separator + 1));
    if (Array.isArray(receipt) && receipt.length === 2 && typeof receipt[0] === 'string' && typeof receipt[1] === 'string') {
      return { key: toolCallId.slice(0, separator), foreground: { ownerId: receipt[0], callId: receipt[1] } };
    }
  } catch { /* A malformed marker cannot prove an enclosing call. */ }
}

export function openNativeEvalCell(sid: string | undefined, cell: string) {
  if (!sid || !gates.has(sid)) return;
  const operation = active.getStore();
  if (operation?.sid !== sid) throw new Error('The native eval cell has no authorized workspace operation.');
  const cells = evalCells.get(sid) ?? new Map<string, NativeOperation>();
  if (cells.has(cell)) throw new Error('The native eval cell is already active.');
  const scope = { ...operation, evalCallId: cell };
  cells.set(cell, scope);
  evalCells.set(sid, cells);
  return () => {
    if (cells.get(cell) !== scope) return;
    cells.delete(cell);
    if (!cells.size && evalCells.get(sid) === cells) evalCells.delete(sid);
  };
}

export function withNativeEvalCell<T>(sid: string | undefined, cell: string | undefined, run: () => T): T {
  if (!sid) return run();
  const cells = evalCells.get(sid);
  if (!cells && !gates.has(sid)) return run();
  const scope = cell && gates.has(sid) && cells?.get(cell);
  if (!scope) throw new Error('The native eval bridge lost its authorized workspace operation.');
  return active.run(scope, run);
}

export function nativeEvalCall(sid: string, member: string) {
  const scope = active.getStore();
  if (scope?.sid === sid && scope.member === member && scope.evalCallId && gates.has(sid)) {
    return { callId: scope.evalCallId, outerCallId: scope.callId };
  }
}

export function nativeExtensionAgentOperation(sid: string | undefined, ownerId: string) {
  if (!sid || gates.get(sid)?.actor.id !== ownerId) return;
  const operation = active.getStore();
  if (operation?.sid === sid && operation.member === ownerId) return operation.callId;
  throw new Error('An extension agent needs a current authorized workspace operation.');
}

export function bindNativeJobRun(type: AsyncJobType, options: AsyncJobRegisterOptions | undefined, run: AsyncJobRun): AsyncJobRun {
  const enclosing = active.getStore();
  if (!enclosing || options?.ownerId !== enclosing.member || (type !== 'task' && type !== 'eval' && type !== 'extension')) return run;
  return context => active.run(enclosing, () => run(context));
}

export function nativeShellCall(sid: string | undefined, callId: string) {
  const enclosing = active.getStore();
  if (enclosing && enclosing.sid === sid) return enclosing.callId || callId;
}

// The native Worker codec preserves toolCallId. Only its shellChild lane uses
// this private marker; ordinary command rows keep their native call IDs.
export function bindNativeJob(manager: Pick<AsyncJobManagerApi, 'getJob'>, type: AsyncJobType, options?: AsyncJobRegisterOptions) {
  if (type === 'bash' && options?.origin === 'shellChild' && options.parentJob) {
    const parent = manager.getJob(options.parentJob.id);
    if (parent?.generation !== options.parentJob.generation) return options;
    const key = shellJobKey(parent.id, parent.generation);
    // The exact foreground parent is hidden and may be retired by the time its result names the child.
    const call = parent.type === 'bash' && parent.foreground && options.ownerId !== undefined &&
      options.ownerId === parent.ownerId ? parent.toolCallId : undefined;
    return { ...options, toolCallId: call ? `${key}${foregroundCallSeparator}${JSON.stringify([parent.ownerId, call])}` : key };
  }
  const enclosing = active.getStore();
  if (enclosing && options?.ownerId === enclosing.member && !options.toolCallId &&
      (type === 'task' || type === 'extension' || type === 'bash' && options.origin === 'shellChild')) {
    return { ...options, toolCallId: enclosing.callId };
  }
  return options;
}

export function registerNativeJobs(runner: Pick<ExtensionRunner, 'sessionId'>, source: ExtensionAsyncJobAccess['manager']) {
  teamRunners.add(runner);
  if (source) sources.set(runner.sessionId, source);
}

export function takeNativeJobs(sid: string) {
  const source = sources.get(sid);
  sources.delete(sid);
  return source;
}

export function installToolGate(sid: string, actor: ExtensionAgentIdentity, gate: ToolGate, modelContext?: (cwd: string) => string | undefined) {
  if (gates.has(sid)) throw new Error('Shared-workspace tool identity is already bound.');
  const admission = { actor, gate, modelContext };
  gates.set(sid, admission);
  return () => { if (gates.get(sid) === admission) gates.delete(sid); };
}

export function appendNativeModelContext(sid: string, cwd: string, context: Context): Context {
  const project = gates.get(sid)?.modelContext?.(cwd);
  return project === undefined ? context : { ...context, systemPrompt: [...context.systemPrompt ?? [], project] };
}

// OMP's wrapper retains the native schema, rendering, approval flow and UI.
// Only its actual execute target is interposed, where the final unredacted
// arguments are available after approval and before any native side effect.
export function guardTool<T extends AgentTool>(tool: T, runner: Pick<ExtensionRunner, 'sessionId' | 'cwd'>,
  delegatedActor?: ExtensionAgentIdentity, opaque = false): T {
  const execute = tool.execute.bind(tool);
  const guarded: Execute = (...args) => {
    const sid = runner.sessionId;
    const admission = gates.get(sid);
    if (!admission) {
      if (teamRunners.has(runner)) throw new Error('Shared-workspace authorization has not completed for this native tool session.');
      return execute(...args);
    }
    const { actor, gate } = admission;
    if (delegatedActor && (delegatedActor.id !== actor.id || delegatedActor.kind !== actor.kind ||
        delegatedActor.depth !== actor.depth || delegatedActor.name !== actor.name || delegatedActor.parentId !== actor.parentId)) {
      throw new Error('This alternate tool actor has no shared-workspace authorization.');
    }
    const enclosing = active.getStore();
    const editor = tool.name === 'edit' && 'mode' in tool ? tool as T & { mode: EditMode } : undefined;
    const cwd = runner.cwd;
    const checkedExecute: Execute = (...nativeArgs) => {
      if (runner.cwd !== cwd || runner.sessionId !== sid) throw new Error('Tool session or root changed before native execution.');
      return execute(...nativeArgs);
    };
    if (enclosing?.sid === sid) return gate(tool.name, cwd, checkedExecute, args, editor?.mode, enclosing.callId, opaque);
    return active.run({ sid, member: actor.id, callId: args[0] }, () => gate(tool.name, cwd, checkedExecute, args, editor?.mode, undefined, opaque));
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