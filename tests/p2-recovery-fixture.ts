import { processStopped } from '../src/storage/process-identity.ts';
import type { Workspace } from '../src/workspace/workspace.ts';
import type { WorkspaceStore } from '../src/storage/workspace-store.ts';

export const posixP2 = (process.platform === 'linux' || process.platform === 'darwin') &&
  (process.arch === 'x64' || process.arch === 'arm64');

export async function waitForReleasedWriters(workspace: Workspace, group: string) {
  if (!posixP2) return;
  // A synchronous close in the fixture can return before FUSE delivers RELEASE.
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
