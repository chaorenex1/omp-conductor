import { BroadcastChannel } from 'node:worker_threads';
import type { BaseEntry } from '../baseline/baseline.ts';
import type { BranchPushResult } from './branch-state.ts';
import { WorkspaceError, type Workspace, type WorkspaceStats, type WorkspaceStatus } from './workspace.ts';

export type PushFromBranch = (opKey: string, signal?: AbortSignal) => Promise<BranchPushResult>;
export type CoordinatorProvider = Workspace & { stats(): Promise<WorkspaceStats>; disconnect(): void };
export interface ProviderRelay { capability: string; close(): void }

declare module './workspace.ts' {
  interface Workspace {
    pushFromBranch?: PushFromBranch;
    protectBranchSave?(opKey: string): Promise<void>;
  }
}

type WriterRelease = { groupId: string; generation: number };
type Request = { id: string; op: string; args: unknown[] };
type Reply = { id: string; value: unknown } | { id: string; error: string; code: string };
type Event = { released: WriterRelease };

export function assertHealthyView(status: WorkspaceStatus, group: string) {
  const fault = status.views[group]?.ioFault;
  if (fault) throw new WorkspaceError('WORKSPACE_IO_FAULT',
    `WORKSPACE_IO_FAULT: ${fault.operation} fault in ${group} at workspace sequence ${fault.seq} (status ${fault.status}). The result is unverified.`);
}

function denied(): never {
  throw new WorkspaceError('WORKSPACE_RELAY', 'Provider relay operation is not authorized.');
}

// Worker BroadcastChannel names are capabilities passed only in authenticated route data.
function serve(workspace: Workspace, validate: (op: string) => void, handle: (request: Request, signal?: AbortSignal) => unknown,
  group?: string): ProviderRelay {
  const capability = `conductor-workspace:${crypto.randomUUID()}`;
  const channel = new BroadcastChannel(capability);
  channel.unref();
  const pendingPushes = new Map<string, AbortController>();
  let closed = false;
  const detach = workspace.onWritersReleased?.(released => {
    if (!closed && (!group || group === released.groupId)) channel.postMessage({ released } satisfies Event);
  });
  channel.onmessage = async ({ data }: { data: Request }) => {
    if (!data || typeof data.id !== 'string' || typeof data.op !== 'string' || !Array.isArray(data.args)) return;
    if (data.op === 'cancel') { pendingPushes.get(data.id)?.abort(); return; }
    const controller = data.op === 'push' ? new AbortController() : undefined;
    let response: Reply;
    try {
      validate(data.op);
      if (controller) pendingPushes.set(data.id, controller);
      const value = await handle(data, controller?.signal);
      response = { id: data.id, value };
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : 'WORKSPACE_RELAY';
      response = { id: data.id, error: error instanceof Error ? error.message : String(error), code };
    } finally { if (controller) pendingPushes.delete(data.id); }
    if (!closed) channel.postMessage(response);
  };
  return { capability, close() {
    if (closed) return;
    closed = true;
    detach?.();
    for (const controller of pendingPushes.values()) controller.abort();
    channel.close();
  } };
}

const coordinatorOperations = { openView: true, status: true, stats: true, inspect: true, capture: true, checkpoint: true,
  snapshot: true, snapshotRoot: true, snapshotStatus: true, inspectSnapshot: true, switchView: true, installRestoreView: true,
  restoreBaseIds: true, releaseRestoreView: true, protectPaths: true, close: true } satisfies Partial<Record<keyof Workspace, true>>;

export function serveCoordinatorProvider(workspace: Workspace, validate: () => void) {
  return serve(workspace, validate, ({ op, args }) => {
    if (!Object.hasOwn(coordinatorOperations, op)) return denied();
    const fn = workspace[op as keyof Workspace];
    if (typeof fn !== 'function') return denied();
    return Reflect.apply(fn, workspace, args);
  });
}

export function serveProvider(workspace: Workspace, group: string, validate: (operation: string) => void,
  controls: { departed?: () => void; push?: PushFromBranch; protectSave?: (opKey: string) => Promise<void> } = {}) {
  return serve(workspace, validate, async ({ op, args }, signal) => {
    switch (op) {
      case 'status': {
        const status = await workspace.status();
        const live = status.views[group];
        if (!live) return { ...status, views: {} };
        const { proof: _proof, reservation: _reservation, ...view } = live;
        return { ...status, views: { [group]: view } };
      }
      case 'departed': return controls.departed?.();
      case 'capture': return workspace.capture(group, args[0] as readonly string[] | undefined);
      case 'checkpoint': return workspace.checkpoint(group, args[0] as readonly string[] | undefined);
      case 'inspect': return workspace.inspect(group, args[0] as readonly string[]);
      case 'protectSave':
        if (!controls.protectSave || args.length !== 1 || typeof args[0] !== 'string') return denied();
        return controls.protectSave(args[0]);
      case 'push':
        if (!controls.push || typeof args[0] !== 'string') return denied();
        return controls.push(args[0], signal);
      default: return denied();
    }
  }, group);
}

function connect(capability: string) {
  const channel = new BroadcastChannel(capability);
  channel.unref();
  const calls = new Map<string, (response: Reply) => void>();
  const writers = new Set<(event: WriterRelease) => void>();
  let closed = false;
  channel.onmessage = ({ data }: { data: Reply | Event }) => {
    if ('released' in data) for (const listener of writers) listener(data.released);
    else calls.get(data.id)?.(data);
  };
  async function request<T>(op: string, args: unknown[] = [], signal?: AbortSignal): Promise<T> {
    if (closed) throw new WorkspaceError('PROVIDER_LOST', 'Provider relay is closed.');
    signal?.throwIfAborted();
    const id = crypto.randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const cancel = () => { if (!closed && op === 'push') channel.postMessage({ op: 'cancel', args: [], id } satisfies Request); };
    const aborted = () => { cancel(); reject(signal!.reason); };
    const timer = setTimeout(() => {
      cancel();
      reject(new WorkspaceError('PROVIDER_LOST', 'Workspace owner did not answer the provider relay.'));
    }, 35_000);
    signal?.addEventListener('abort', aborted, { once: true });
    calls.set(id, reply => {
      if ('error' in reply) reject(new WorkspaceError(reply.code, reply.error));
      else resolve(reply.value as T);
    });
    try {
      channel.postMessage({ op, args, id } satisfies Request);
      return await promise;
    } finally {
      clearTimeout(timer);
      calls.delete(id);
      signal?.removeEventListener('abort', aborted);
    }
  }
  function disconnect() {
    if (closed) return;
    closed = true;
    for (const [id, settle] of calls) {
      channel.postMessage({ op: 'cancel', args: [], id } satisfies Request);
      settle({ id, code: 'PROVIDER_LOST', error: 'Provider relay closed with a request in flight.' });
    }
    writers.clear();
    channel.close();
  }
  return { request, disconnect, onWritersReleased(listener: (event: WriterRelease) => void) {
    writers.add(listener);
    return () => { writers.delete(listener); };
  } };
}

export function connectCoordinatorProvider(capability: string): CoordinatorProvider {
  const { request, onWritersReleased, disconnect } = connect(capability);
  return {
    openView: (...args) => request('openView', args),
    status: signal => request('status', [], signal),
    stats: () => request('stats'),
    inspect: (...args) => request('inspect', args),
    capture: (...args) => request('capture', args),
    checkpoint: (...args) => request('checkpoint', args),
    snapshot: (...args) => request('snapshot', args),
    snapshotRoot: (...args) => request('snapshotRoot', args),
    snapshotStatus: (...args) => request('snapshotStatus', args),
    inspectSnapshot: (...args) => request('inspectSnapshot', args),
    switchView: (...args) => request('switchView', args),
    installRestoreView: (...args) => request('installRestoreView', args),
    restoreBaseIds: (...args) => request('restoreBaseIds', args),
    releaseRestoreView: (...args) => request('releaseRestoreView', args),
    protectPaths: (...args) => request('protectPaths', args),
    onWritersReleased,
    disconnect,
    async close() { await request('close'); disconnect(); },
  };
}

export function connectProvider(capability: string, group: string): Workspace & { departed(): Promise<void> } {
  const { request, onWritersReleased, disconnect } = connect(capability);
  const check = (id: string) => { if (id !== group) denied(); };
  return {
    async openView() { return denied(); },
    status: signal => request('status', [], signal),
    departed: () => request('departed'),
    capture(id, paths) { check(id); return request('capture', [paths]); },
    checkpoint(id, paths) { check(id); return request('checkpoint', [paths]); },
    inspect(id, paths) { check(id); return request('inspect', [paths]); },
    async snapshot(_candidate: string, _changes: readonly BaseEntry[]) { return denied(); },
    pushFromBranch: (key, signal) => request('push', [key], signal),
    protectBranchSave: key => request('protectSave', [key]),
    onWritersReleased,
    async close() { disconnect(); },
  };
}
