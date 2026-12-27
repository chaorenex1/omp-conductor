import { strict as assert } from 'node:assert';
import { Database } from 'bun:sqlite';
import { analyzeProject, prepareBaseline } from '../src/baseline/baseline.ts';
import { controlLocation } from '../src/storage/control-db.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { prepareStartupBaseline } from '../src/tools/project.ts';

export const initial = 'Original user file\n';

if (import.meta.main) await interrupt(...process.argv.slice(2) as [string, string, string]);

export async function interrupt(root: string, mode: string, boundary: string) {
  assert(mode === 'local' || mode === 'isolated');
  const store = openWorkspaceStore(root, mode);
  store.start('Preserve the working files');
  const lease = store.claimCoordinator('interrupted');
  if (boundary === 'legacy-pending') {
    store.setBaseline(prepareBaseline(root), lease);
    store.close();
    using db = new Database(controlLocation(root).file);
    db.run(`UPDATE goals SET format=5, snapshot=json_set(snapshot,'$.board.delivery',json(?))`, [JSON.stringify({
      state: 'pending', key: 'old-finish', journal: { stage: 'prepared' },
    })]);
    process.exit(73);
  }
  assert(['initialize', 'initialized', 'init-before-ref', 'init-after-ref'].includes(boundary));
  if (boundary === 'initialize') {
    const beginIntent = store.beginIntent.bind(store);
    store.beginIntent = (...args) => {
      beginIntent(...args);
      process.exit(73);
    };
  }
  if (boundary === 'initialized') store.setBaseline = () => process.exit(73);
  const approval = analyzeProject(root).initialization!.digest;
  await prepareStartupBaseline({ root, store, lease, approval });
  throw new Error(`Missed initialization boundary ${boundary}`);
}
