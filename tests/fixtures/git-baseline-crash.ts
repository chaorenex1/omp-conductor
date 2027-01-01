import { writeSync } from 'node:fs';
import { inspectRepository } from '../../src/baseline/baseline-git.ts';
import { protectGitCapture } from '../../src/storage/git-protection.ts';
import { openNamedTeam } from '../../src/storage/workspace-store.ts';
import { prepareStartupBaseline } from '../../src/tools/project.ts';
import { git, privateRefs } from './git-baseline.ts';
import { stateDb } from './git-baseline-storage.ts';

const [root, name, phase, replacement] = process.argv.slice(2);
if (!root || !name || !phase) throw new Error('Missing disposable capture fixture arguments.');
const store = openNamedTeam(root, name, 'Interrupt baseline protection without accepting a team');
const lease = store.claimCoordinator(`crash-${name}`);
const refsBefore = privateRefs(root);

function exitAt(evidence: Record<string, unknown>): never {
  writeSync(1, `${JSON.stringify({ phase, goalId: lease.goalId, ...evidence })}\n`);
  process.exit(72);
}

if (phase === 'before-pin') {
  const authority = store.reserveBaselineCapture(lease);
  using db = stateDb(root, false);
  protectGitCapture(db, authority, inspectRepository(root), () => {
    store.assertBaselineCapture(authority);
    if (!db.inTransaction && db.query("SELECT 1 FROM workspace_git_protections WHERE id=? AND phase='pending'").get(authority.id)) {
      exitAt({ id: authority.id, refs: [...privateRefs(root)] });
    }
  });
  throw new Error('Missed the durable intent before Git ref creation.');
}

let protectedRef: string | undefined;
try {
  await prepareStartupBaseline({ root, store, lease }, { onProgress(progress) {
    if (progress.stage !== 'baseline-protected' || protectedRef) return;
    const created = [...privateRefs(root)].filter(([ref]) => !refsBefore.has(ref));
    if (created.length !== 1) throw new Error(`Expected one new protection, got ${JSON.stringify(created)}.`);
    const [ref, oid] = created[0]!;
    protectedRef = ref;
    if (phase === 'after-pin') exitAt({ ref, oid });
    if (phase === 'replace-pin') {
      if (!replacement) throw new Error('Missing replacement commit.');
      git(root, 'update-ref', ref, replacement, oid);
      exitAt({ ref, oid, replacement });
    }
    if (phase === 'revoke') {
      using db = stateDb(root, false);
      const changed = db.run(`UPDATE goals SET snapshot=json_set(snapshot, '$.board.workspace.coordinator.session', ?)
        WHERE json_extract(snapshot, '$.board.workspace.goalId')=?`, [`revoked-${lease.session}`, lease.goalId]);
      if (changed.changes !== 1) throw new Error('Failed to revoke the capture lease.');
    }
  } });
} catch (error) {
  if (phase !== 'revoke' || !protectedRef || store.view().workspace?.baselineId) throw error;
  exitAt({ ref: protectedRef, error: error instanceof Error ? error.message : String(error) });
}
throw new Error(`Capture unexpectedly completed at ${phase}.`);
