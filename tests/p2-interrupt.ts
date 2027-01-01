import { strict as assert } from 'node:assert';
import { Database } from 'bun:sqlite';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { controlGoal, controlLocation } from '../src/storage/control-db.ts';
import { initializationIntentKey } from '../src/storage/epoch-recovery.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { legacyInitializationPlan, writeLegacyInitialization } from './fixtures/legacy-baseline.ts';

export const initial = 'Original user file\n';

if (import.meta.main) {
  const [, , root, teamId, boundary] = process.argv;
  assert(root && teamId && boundary);
  const store = openWorkspaceStore(root, teamId);
  const lease = store.claimCoordinator('interrupted');
  if (boundary === 'legacy-pending') {
    store.setBaseline(prepareBaseline(root), lease);
    using db = new Database(controlLocation(root).file);
    db.run(`UPDATE goals SET goal_format=5, snapshot=json_set(json_remove(snapshot,'$.board.workspace.inputHistory',
      '$.board.workspace.nativeScope', '$.board.workspace.teamName'),
      '$.board.workspace.coordinatorNames',json_array(json_extract(snapshot,'$.board.workspace.teamName')),
      '$.board.delivery',json(?)) WHERE id=?`, [JSON.stringify({
      state: 'pending', key: 'old-finish', journal: { stage: 'prepared' },
    }), controlGoal(db, teamId)!.id]);
  } else {
    assert(boundary === 'init-no-journal' || boundary === 'init-unsealed' || boundary === 'init-sealed');
    const plan = legacyInitializationPlan(root);
    store.mutate(board => { board.startupInitialization = plan; }, lease);
    store.beginIntent({ goalId: teamId, runEpoch: lease.runEpoch, actorSid: lease.session, kind: 'initialization',
      attemptId: 'coordinator', opKey: initializationIntentKey(plan.digest, lease.runEpoch),
      expectedRevision: store.view().workspace!.goalRev }, { digest: plan.digest });
    if (boundary !== 'init-no-journal') writeLegacyInitialization(plan, { sealed: boundary === 'init-sealed' });
  }
  store.close();
  process.exit(73);
}
