import { BroadcastChannel } from 'node:worker_threads';
import type { BaseEntry } from '../baseline/baseline.ts';
import type { RealInputScope } from '../host/real-watch.ts';
import type { RealInputSettlement } from '../publication/external-input.ts';
import type { WorkspaceIntent } from '../storage/workspace-store.ts';
import { isWorkspaceEntryFile, WorkspaceError, type Workspace, type WorkspaceStatus } from './workspace.ts';

type RealSampleRequest = RealInputScope & { intent: WorkspaceIntent };
type RealSampler = (request: RealSampleRequest, signal?: AbortSignal) => Promise<RealInputSettlement>;

declare module './workspace.ts' {
  interface Workspace { sampleRealInputs?: RealSampler }
}

const timeout = 35_000;
type RequestBody =
  | { op: 'status' | 'capture' | 'checkpoint' | 'departed' | 'published' }
  | { op: 'snapshot'; candidate: string; changes: readonly BaseEntry[] }
  | { op: 'switch'; generation: number; expectedSeq: number; changes: readonly (BaseEntry & { fileId?: string })[] }
  | { op: 'inspect'; paths: readonly string[] }
  | ({ op: 'sample-real' } & RealSampleRequest);
type Request = (RequestBody | { op: 'cancel-real' }) & { id: string };
type Reply = { id: string; value: unknown } | { id: string; error: string; code: string };

export function assertHealthyView(status: WorkspaceStatus, group: string) {
  const fault = status.views[group]?.ioFault;
  if (fault) throw new WorkspaceError('WORKSPACE_IO_FAULT',
    `WORKSPACE_IO_FAULT: ${fault.operation} fault in ${group} at workspace sequence ${fault.seq} (status ${fault.status}). The result is unverified.`);
}

// Node's worker_threads BroadcastChannel is process-local. The random channel
// name is a capability transported only in the executor's private route data.
// A capability cannot open another group, replace the mount or close the provider.
function relay(validate: (data: RequestBody) => void, handle: (data: RequestBody, signal?: AbortSignal) => unknown) {
  const capability = `conductor-workspace:${crypto.randomUUID()}`;
  const channel = new BroadcastChannel(capability);
  channel.unref();
  const samples = new Map<string, AbortController>();
  let closed = false;
  channel.onmessage = async ({ data }: { data: Request }) => {
    if (data.op === 'cancel-real') { samples.get(data.id)?.abort(); return; }
    let reply: Reply;
    const sample = data.op === 'sample-real' ? new AbortController() : undefined;
    try {
      validate(data);
      if (sample) samples.set(data.id, sample);
      const value = await handle(data, sample?.signal);
      sample?.signal.throwIfAborted();
      validate(data);
      reply = { id: data.id, value };
    } catch (error) {
      reply = { id: data.id, error: error instanceof Error ? error.message : String(error),
        code: error instanceof WorkspaceError ? error.code : 'WORKSPACE_RELAY' };
    } finally { if (sample) samples.delete(data.id); }
    if (!closed) channel.postMessage(reply);
  };
  return { capability, close() {
    closed = true;
    for (const sample of samples.values()) sample.abort();
    channel.close();
  } };
}

function denied(): never {
  throw new WorkspaceError('WORKSPACE_RELAY', 'Provider relay operation is not authorized.');
}

export function serveProvider(workspace: Workspace, group: string, validate: (operation: RequestBody['op']) => void, departed?: () => void,
  onPublished?: () => void | Promise<void>, authorizeSnapshot?: (id: string, changes: readonly BaseEntry[]) => void,
  validateNotification = validate, sampleRealInputs?: RealSampler) {
  return relay(data => {
    if (data.op === 'published' || data.op === 'departed') validateNotification(data.op);
    else validate(data.op);
  }, async (data, signal) => {
    switch (data.op) {
      case 'status': {
        const status = await workspace.status();
        const live = status.views[group];
        if (!live) return { ...status, views: {} };
        // The expert relay exposes observations, not the owner's restore token.
        const { proof: _proof, reservation: _reservation, ...view } = live;
        return { ...status, views: { [group]: view } };
      }
      case 'departed': return departed?.();
      case 'sample-real':
        if (!sampleRealInputs) return denied();
        if ((data.paths?.length ?? 0) + (data.namespaces?.length ?? 0) > 256) {
          throw new WorkspaceError('WORKSPACE_RESOURCE', 'Too many paths in one real input request.');
        }
        return sampleRealInputs(data, signal);
      case 'capture': return workspace.capture(group);
      case 'checkpoint': return workspace.checkpoint(group);
      case 'inspect':
        if (data.paths.length > 256) throw new WorkspaceError('WORKSPACE_RESOURCE', 'Too many paths in one observation request.');
        return workspace.inspect(group, data.paths);
      case 'snapshot':
        authorizeSnapshot?.(data.candidate, data.changes);
        return workspace.snapshot(data.candidate, data.changes);
      case 'switch':
        if (!onPublished || !workspace.switchView || !Array.isArray(data.changes)) return denied();
        return workspace.switchView(group, data.generation, data.expectedSeq, data.changes);
      case 'published':
        if (!onPublished) return denied();
        return onPublished();
      default: return denied();
    }
  });
}

export function connectProvider(capability: string, group: string) {
  const channel = new BroadcastChannel(capability);
  channel.unref();
  let closed = false;
  const calls = new Map<string, (response: Reply) => void>();
  channel.onmessage = ({ data }: { data: Reply }) => calls.get(data.id)?.(data);
  async function request<T>(params: RequestBody, signal?: AbortSignal): Promise<T> {
    if (closed) throw new WorkspaceError('PROVIDER_LOST', 'Provider relay is closed.');
    signal?.throwIfAborted();
    const id = crypto.randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const cancelSample = () => {
      if (params.op === 'sample-real' && !closed) channel.postMessage({ op: 'cancel-real', id });
    };
    const cancelled = () => { cancelSample(); reject(signal!.reason); };
    const timer = setTimeout(() => {
      cancelSample();
      reject(new WorkspaceError('PROVIDER_LOST', 'Workspace owner did not answer the provider relay.'));
    }, timeout);
    signal?.addEventListener('abort', cancelled, { once: true });
    calls.set(id, reply => {
      if ('error' in reply) reject(new WorkspaceError(reply.code, reply.error));
      else resolve(reply.value as T);
    });
    try {
      channel.postMessage({ ...params, id });
      return await promise;
    } finally {
      clearTimeout(timer);
      calls.delete(id);
      signal?.removeEventListener('abort', cancelled);
    }
  }
  const workspace: Workspace & { departed(): Promise<void> } = {
    async openView() { throw new WorkspaceError('WORKSPACE_RELAY', 'Only the workspace owner may open or restore views.'); },
    status() { return request({ op: 'status' }); },
    departed() { return request({ op: 'departed' }); },
    capture(id) {
      if (id !== group) throw new WorkspaceError('WORKSPACE_RELAY', 'Attempt is not authorized for this group.');
      return request({ op: 'capture' });
    },
    checkpoint(id) {
      if (id !== group) throw new WorkspaceError('WORKSPACE_RELAY', 'Attempt is not authorized for this group.');
      return request({ op: 'checkpoint' });
    },
    inspect(id, paths) {
      if (id !== group) throw new WorkspaceError('WORKSPACE_RELAY', 'Attempt is not authorized for this group.');
      return request({ op: 'inspect', paths });
    },
    snapshot(candidate, changes) { return request({ op: 'snapshot', candidate, changes }); },
    async switchView(id, generation, expectedSeq, changes) {
      if (id !== group) throw new WorkspaceError('WORKSPACE_RELAY', 'Attempt is not authorized for this group.');
      if (isWorkspaceEntryFile(changes)) return denied();
      return request({ op: 'switch', generation, expectedSeq, changes });
    },
    notifyPublished() { return request({ op: 'published' }); },
    sampleRealInputs(input, signal) { return request({ op: 'sample-real', ...input }, signal); },
    async close() {
      if (closed) return;
      closed = true;
      for (const [id, settle] of calls) {
        channel.postMessage({ op: 'cancel-real', id });
        settle({ id, code: 'PROVIDER_LOST', error: 'Provider relay closed with a request in flight.' });
      }
      channel.close();
    },
  };
  return workspace;
}