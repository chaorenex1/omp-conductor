import { writeSync } from 'node:fs';
import { reconcileRealInputs } from '../src/publication/external-input.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';

if (import.meta.main) {
  const root = process.argv[2];
  if (!root) throw new Error('The crash fixture requires a prepared repository.');
  const store = openWorkspaceStore(root, 'local');
  try {
    const lease = store.claimCoordinator('interrupted-scan');
    await reconcileRealInputs(store, { lease, onProgress(progress) {
      if (progress.stage !== 'stage') return;
      // Keep the host from confirming a real SQLite chunk before the driver kills its process.
      writeSync(1, 'scan chunk staged\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000);
      throw new Error('The driver did not terminate the interrupted scan.');
    } });
  } finally { store.close(); }
}
