import { controlLocation } from '../storage/control-db.ts';
import { openWorkspaceStore } from '../storage/workspace-store.ts';
import { serveBackground } from '../workspace/background.ts';
import type { ResumeRequest } from './baseline-capture.ts';
import { directoryIdentity, identity, stat } from './baseline-git.ts';

serveBackground<ResumeRequest, void>(({ root, rootIdentity, lease, databaseIdentity, baselineId, gitProtection }, { signal, progress }) => {
  signal.throwIfAborted();
  const file = stat(controlLocation(root).file);
  if (!file?.isFile() || identity(file) !== databaseIdentity || directoryIdentity(root) !== rootIdentity) {
    throw new Error('Workspace or control database identity changed before source verification.');
  }
  const store = openWorkspaceStore(root, lease.goalId);
  try {
    const ws = store.view().workspace;
    if (ws?.baselineId !== baselineId || ws?.gitProtection !== gitProtection) {
      throw new Error('The retained Git baseline changed before source verification.');
    }
    progress({ stage: 'verifying-baseline-sources', files: 0, bytes: 0, batches: 0, errors: 0 });
    store.verifyBaselineSources(lease, signal);
    progress({ stage: 'baseline-sources-verified', files: 0, bytes: 0, batches: 1, errors: 0 });
  } finally { store.close(); }
});
