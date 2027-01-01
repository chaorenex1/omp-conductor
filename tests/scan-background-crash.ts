import { writeSync } from 'node:fs';
import { withNativeCollector } from '../src/baseline/native-collector.ts';
import { reconcileRealInputs } from '../src/publication/external-input.ts';
import { beginObjectBootstrap } from '../src/storage/object-bootstrap.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { generated, largePath } from './scan-background-fixture.ts';

if (import.meta.main) {
  const [root, mode] = process.argv.slice(2);
  if (!root) throw new Error('The crash fixture requires a prepared repository.');
  const store = openWorkspaceStore(root);
  try {
    if (mode === 'catalog-install') {
      const lease = store.claimCoordinator('lost-catalog-receipt');
      const authority = store.reserveBaselineCapture(lease);
      const assertAuthority = () => store.assertBaselineCapture(authority);
      const candidate = beginObjectBootstrap(root, authority.id, assertAuthority);
      if (!candidate) throw new Error('Could not reserve a first catalog for the interruption fixture.');
      try {
        const entries = await withNativeCollector(root, { operation: authority.id, assertAuthority, database: candidate.database,
          databaseIdentity: candidate.databaseIdentity, onSpawn: candidate.enroll }, async collector => {
          const [result] = await collector.read([{ path: largePath }]);
          if (!result?.ok) throw new Error(result?.message ?? 'No native result for the catalog fixture.');
          return new Map([[result.value.object, result.value.size]]);
        });
        if (!candidate.publish({ entries })) throw new Error('The fixture did not install its private catalog.');
      } finally { candidate.close(); }
    } else {
      const lease = store.claimCoordinator('interrupted-scan');
      await reconcileRealInputs(store, { lease, paths: [generated], onProgress(progress) {
        if (progress.stage !== 'stage') return;
        // Keep the host from confirming a real SQLite chunk before the driver kills its process.
        writeSync(1, 'scan chunk staged\n');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000);
        throw new Error('The driver did not terminate the interrupted scan.');
      } });
    }
  } finally { store.close(); }
}
