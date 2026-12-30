import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import type { Database } from 'bun:sqlite';
import type { Baseline } from '../src/baseline/baseline.ts';
import type { Board } from '../src/planning/model.ts';
import { advanceVersionRefs, readVersionRefs, realVersionId } from '../src/storage/version-refs.ts';
import { insertRevision, prepareRevision, revisionTree } from '../src/workspace/branch-state.ts';
import { processStopped } from '../src/storage/process-identity.ts';
import type { Workspace } from '../src/workspace/workspace.ts';
import type { WorkspaceStore } from '../src/storage/workspace-store.ts';
import { registerRecoveryCommands } from '../src/tools/recovery.ts';

export const posixP2 = (process.platform === 'linux' || process.platform === 'darwin') &&
  (process.arch === 'x64' || process.arch === 'arm64');

/** Exercise version-ID ABA without changing any bytes, input receipts or path-index watermark. */
export function cycleWorkspaceRefs(db: Database, board: Board, baseline: Baseline) {
  const refs = readVersionRefs(db, board);
  const id = crypto.randomUUID();
  for (const kind of ['real', 'shared'] as const) {
    const parent = kind === 'real' ? realVersionId(baseline.tree, refs.real.revision) : refs.shared.revision;
    const revision = kind === 'real' ? realVersionId(baseline.tree, id) : id;
    const tree = revisionTree(db, baseline, parent, refs.goalId);
    insertRevision(db, prepareRevision(baseline, revision, tree,
      { goalId: refs.goalId, parent, before: tree, source: { kind: 'fixture', id } }));
  }
  advanceVersionRefs(db, board, refs, { real: id, shared: id });
  advanceVersionRefs(db, board, readVersionRefs(db, board), { real: refs.real.revision, shared: refs.shared.revision });
}

/** Settle native I/O before entering Bun's matcher, which can starve subprocess pipes. */
export async function rejectedOperation(operation: Promise<unknown>) {
  try { await operation; }
  catch (error) {
    if (error instanceof Error) return error;
    throw new Error('Expected the operation to reject with an Error.', { cause: error });
  }
  throw new Error('Expected the operation to reject, but it completed.');
}

export async function recoveryCommand(store: WorkspaceStore, root: string, args?: string) {
  type Handler = Parameters<ExtensionAPI['registerCommand']>[1]['handler'];
  let handler: Handler | undefined;
  const { goalId, teamName } = store.view().workspace!;
  registerRecoveryCommands({ registerCommand(name, command) {
    if (name === 'reconcile') handler = command.handler;
  } } as Pick<ExtensionAPI, 'registerCommand'> as ExtensionAPI, (_ctx, teamId) => {
    if (teamId !== undefined && teamId !== goalId) throw new Error(`Unexpected recovery workspace: ${teamId}`);
    return store;
  });
  const notices: { text: string; kind: string }[] = [];
  const confirmations: { title: string; scope: string }[] = [];
  await handler!(args ?? (teamName ? `status ${teamName}` : 'status'), { cwd: root, hasUI: true, ui: {
    notify(text: string, kind: string) { notices.push({ text, kind }); },
    confirm(title: string, scope: string) { confirmations.push({ title, scope }); return false; },
  } } as unknown as Parameters<Handler>[1]);
  return { notices, confirmations };
}

export async function waitForReleasedWriters(workspace: Pick<Workspace, 'onWritersReleased'> & {
  status(): Promise<{ views: Record<string, { writableHandles: number }> }>;
}, group: string) {
  if (workspace.onWritersReleased) {
    const deadline = AbortSignal.timeout(5_000);
    const released = Promise.withResolvers<void>();
    const timeout = () => released.reject(new Error(`Fixture writers did not release ${group}.`));
    const unsubscribe = workspace.onWritersReleased(event => { if (event.groupId === group) released.resolve(); });
    try {
      if (!(await workspace.status()).views[group]!.writableHandles) return;
      deadline.addEventListener('abort', timeout, { once: true });
      if (deadline.aborted) timeout();
      await released.promise;
    } finally {
      deadline.removeEventListener('abort', timeout);
      unsubscribe();
    }
    return;
  }
  if (!posixP2) return;
  // Older installed providers do not expose a release event.
  const deadline = performance.now() + 5_000;
  while ((await workspace.status()).views[group]!.writableHandles) {
    if (performance.now() >= deadline) throw new Error(`Fixture writers did not release ${group}.`);
    await Bun.sleep(10);
  }
}

export async function waitForStoppedProvider(store: WorkspaceStore) {
  if (!posixP2) return;
  const provider = store.view().workspace?.provider;
  if (!provider?.pid) return;
  // The crashed coordinator closes the control pipe; the native provider exits separately.
  const deadline = performance.now() + 5_000;
  while (!processStopped(provider.pid, provider.identity!)) {
    if (performance.now() >= deadline) throw new Error('The fixture provider did not exit after the coordinator stopped.');
    await Bun.sleep(10);
  }
}
