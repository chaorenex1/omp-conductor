import { Database } from 'bun:sqlite';
import { controlLocation } from '../src/storage/control-db.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { prepareRevision, revisionTree, stageRevision } from '../src/workspace/branch-state.ts';
import { entry, interruptedAdditions } from './version-replay-fixture.ts';

const [, , root, revision] = process.argv;
if (!root || !revision) throw new Error('Expected a disposable replay fixture and target revision.');
const store = openWorkspaceStore(root, 'local');
try {
  const baseline = store.baseline();
  const goalId = store.view().workspace!.goalId;
  using db = new Database(controlLocation(root).file, { strict: true });
  const before = revisionTree(db, baseline, baseline.tree, goalId);
  const after = new Map(before);
  for (const value of interruptedAdditions()) after.set(value.path, entry(value));
  const candidate = prepareRevision(baseline, revision, after, { goalId, parent: baseline.tree, before,
    source: { kind: 'shared-input', id: revision } });
  // Exit after the first durable chunk without sealing the stage.
  stageRevision(db, candidate, new AbortController().signal, () => process.exit(73));
} finally { store.close(); }
throw new Error('The version did not reach a durable chunk.');
