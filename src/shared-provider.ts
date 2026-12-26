import { BroadcastChannel } from 'node:worker_threads';
import type { BaseEntry } from './baseline.ts';
import { WorkspaceError, type Workspace, type WorkspaceStatus } from './workspace.ts';

const timeout = 35_000;
type RequestBody =
  | { op: 'status' | 'capture' | 'checkpoint' | 'departed' }
  | { op: 'snapshot'; candidate: string; changes: readonly BaseEntry[] }
  | { op: 'inspect'; paths: readonly string[] };
type Request = RequestBody & { id: string };
type Reply = { id: string; value: unknown } | { id: string; error: string; code: string };

export function assertHealthyView(status: WorkspaceStatus, group: string) {
  const fault = status.views[group]?.ioFault;
  if (fault) throw new WorkspaceError('WORKSPACE_IO_FAULT',
    `WORKSPACE_IO_FAULT: ${fault.operation} fault in ${group} at workspace sequence ${fault.seq} (status ${fault.status}). The result is unverified.`);
}

// Node's worker_threads BroadcastChannel is process-local. The random channel
// name is a capability transported only in the executor's private route data.
// The relay cannot open another group, replace the mount or close the provider.
export function serveProvider(workspace: Workspace, group: string, validate: () => void, departed?: () => void) {
  const capability = `conductor-workspace:${crypto.randomUUID()}`;
  const channel = new BroadcastChannel(capability);
  channel.unref();
  let closed = false;
  channel.onmessage = async ({ data }: { data: Request }) => {
    let reply: Reply;
    try {
      validate();
      let value: unknown;
      switch (data.op) {
        case 'status': {
          const status = await workspace.status();
          const view = status.views[group];
          value = { ...status, views: view ? { [group]: view } : {} };
          break;
        }
        case 'departed': departed?.(); break;
        case 'capture': value = await workspace.capture(group); break;
        case 'checkpoint': value = await workspace.checkpoint(group); break;
        case 'inspect':
          if (data.paths.length > 256) throw new WorkspaceError('WORKSPACE_RESOURCE', 'Too many paths in one observation request.');
          value = await workspace.inspect(group, data.paths);
          break;
        case 'snapshot': value = await workspace.snapshot(data.candidate, data.changes); break;
        default: throw new WorkspaceError('WORKSPACE_PROTOCOL', 'Provider relay operation is not authorized.');
      }
      validate();
      reply = { id: data.id, value };
    } catch (error) {
      reply = { id: data.id, error: error instanceof Error ? error.message : String(error),
        code: error instanceof WorkspaceError ? error.code : 'WORKSPACE_RELAY' };
    }
    if (!closed) channel.postMessage(reply);
  };
  return { capability, close() { closed = true; channel.close(); } };
}

export function connectProvider(capability: string, group: string) {
  const channel = new BroadcastChannel(capability);
  channel.unref();
  let closed = false;
  const calls = new Map<string, (response: Reply) => void>();
  channel.onmessage = ({ data }: { data: Reply }) => calls.get(data.id)?.(data);
  function request<T>(params: RequestBody): Promise<T> {
    if (closed) return Promise.reject(new WorkspaceError('PROVIDER_LOST', 'Provider relay is closed.'));
    const id = crypto.randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const timer = setTimeout(() => calls.get(id)?.({ id, code: 'PROVIDER_LOST', error: 'Workspace owner did not answer the provider relay.' }), timeout);
    calls.set(id, reply => {
      clearTimeout(timer);
      calls.delete(id);
      if ('error' in reply) reject(new WorkspaceError(reply.code, reply.error));
      else resolve(reply.value as T);
    });
    channel.postMessage({ ...params, id });
    return promise;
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
    async close() {
      if (closed) return;
      closed = true;
      channel.close();
      for (const id of calls.keys()) calls.get(id)?.({ id, code: 'PROVIDER_LOST', error: 'Provider relay closed with a request in flight.' });
    },
  };
  return workspace;
}