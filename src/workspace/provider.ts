import { BroadcastChannel } from 'node:worker_threads';
import type { BaseEntry } from '../baseline/baseline.ts';
import { WorkspaceError, type Workspace, type WorkspaceStatus } from './workspace.ts';

const timeout = 35_000;
type RequestBody =
  | { op: 'status' | 'capture' | 'checkpoint' | 'departed' | 'published' }
  | { op: 'snapshot'; candidate: string; changes: readonly BaseEntry[] }
  | { op: 'switch'; generation: number; expectedSeq: number; changes: readonly (BaseEntry & { fileId?: string })[] }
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
// A capability cannot open another group, replace the mount or close the provider.
function relay(validate: (data: RequestBody) => void, handle: (data: RequestBody) => unknown) {
  const capability = `conductor-workspace:${crypto.randomUUID()}`;
  const channel = new BroadcastChannel(capability);
  channel.unref();
  let closed = false;
  channel.onmessage = async ({ data }: { data: Request }) => {
    let reply: Reply;
    try {
      validate(data);
      const value = await handle(data);
      validate(data);
      reply = { id: data.id, value };
    } catch (error) {
      reply = { id: data.id, error: error instanceof Error ? error.message : String(error),
        code: error instanceof WorkspaceError ? error.code : 'WORKSPACE_RELAY' };
    }
    if (!closed) channel.postMessage(reply);
  };
  return { capability, close() { closed = true; channel.close(); } };
}

function denied(): never {
  throw new WorkspaceError('WORKSPACE_RELAY', 'Provider relay operation is not authorized.');
}

export function serveProvider(workspace: Workspace, group: string, validate: () => void, departed?: () => void,
  onPublished?: () => void, authorizeSnapshot?: (id: string, changes: readonly BaseEntry[]) => void,
  validateNotification = validate) {
  return relay(data => {
    if (data.op === 'published' || data.op === 'departed') validateNotification();
    else validate();
  }, async data => {
    switch (data.op) {
      case 'status': {
        const status = await workspace.status();
        const view = status.views[group];
        return { ...status, views: view ? { [group]: view } : {} };
      }
      case 'departed': return departed?.();
      case 'capture': return workspace.capture(group);
      case 'checkpoint': return workspace.checkpoint(group);
      case 'inspect':
        if (data.paths.length > 256) throw new WorkspaceError('WORKSPACE_RESOURCE', 'Too many paths in one observation request.');
        return workspace.inspect(group, data.paths);
      case 'snapshot':
        authorizeSnapshot?.(data.candidate, data.changes);
        return workspace.snapshot(data.candidate, data.changes);
      case 'switch':
        if (!onPublished || !workspace.switchView) return denied();
        return workspace.switchView(group, data.generation, data.expectedSeq, data.changes);
      case 'published':
        if (!onPublished) return denied();
        // Enqueue only; the publishing expert never waits for consumer work.
        setImmediate(() => {
          // Revocation between the response and the scheduled wake has no
          // effect on the already durable publication receipt.
          try { validateNotification(); } catch { return; }
          onPublished();
        });
        return;
      default: return denied();
    }
  });
}

export async function serveReviewProvider(workspace: Workspace, group: string, id: string, changes: readonly BaseEntry[],
  validate: () => void, departed?: () => void) {
  if (!workspace.snapshotRoot || !workspace.snapshotStatus || !workspace.inspectSnapshot) return denied();
  validate();
  const root = await workspace.snapshotRoot(id, changes);
  validate();
  const provider = relay(validate, async data => {
    switch (data.op) {
      case 'status': {
        const status = await workspace.status();
        const seen = await workspace.snapshotStatus!(id);
        if (seen.cwd !== root.cwd || seen.rootIdentity !== root.rootIdentity)
          throw new WorkspaceError('PROVIDER_LOST', 'The immutable review root changed.');
        return { ...status, views: { [group]: { ...root, generation: 0, seq: 0, writableHandles: 0 } } };
      }
      case 'inspect': return workspace.inspectSnapshot!(id, data.paths);
      case 'departed': return departed?.();
      default: return denied();
    }
  });
  return { root, ...provider };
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
    async switchView(id, generation, expectedSeq, changes) {
      if (id !== group) throw new WorkspaceError('WORKSPACE_RELAY', 'Attempt is not authorized for this group.');
      return request({ op: 'switch', generation, expectedSeq, changes });
    },
    notifyPublished() { return request({ op: 'published' }); },
    async close() {
      if (closed) return;
      closed = true;
      channel.close();
      for (const id of calls.keys()) calls.get(id)?.({ id, code: 'PROVIDER_LOST', error: 'Provider relay closed with a request in flight.' });
    },
  };
  return workspace;
}