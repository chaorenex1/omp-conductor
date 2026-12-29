import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { contributionObjects, describeDelta } from '../src/collaboration/contribution-replay.ts';
import { assertRealPreimages, currentRealPaths, currentRealTree, publicationIdentities, reconcileRealInputs,
  recordRealPublication } from '../src/publication/external-input.ts';
import { protectDisk } from '../src/publication/protected-disk.ts';
import { realIdentities, realInputs } from '../src/storage/input-history.ts';
import { advanceVersionRefs, readVersionRefs, realVersionId } from '../src/storage/version-refs.ts';
import { insertRevision, prepareRevision } from '../src/workspace/branch-state.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';

const path = 'source.txt';
const protectedDisk = test.skipIf(!['win32', 'linux', 'darwin'].includes(process.platform));

protectedDisk('only the verified effect is eligible for a physical receipt; stale and duplicate witnesses cannot settle', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'conductor-handoff-receipt-')));
  let store: ReturnType<typeof openWorkspaceStore> | undefined;
  try {
    git(root, ['init', '-b', 'fixture']).check();
    const original = join(root, path);
    writeFileSync(original, 'old\n');
    git(root, ['add', '--', path]).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture']).check();
    const baseline = prepareBaseline(root);
    const control = store = openWorkspaceStore(root, 'local');
    control.start('Verify worktree receipt');
    const lease = control.claimCoordinator('fixture');
    control.setBaseline(baseline, lease);
    const objects = contributionObjects(root);
    const readReal = () => control.read((board, db) => currentRealPaths(db, board, baseline, [path]).get(path)!);
    const before = readReal();
    const bytes = Buffer.from('landed\n');
    const after = { ...before, object: objects.write(bytes), size: bytes.length };
    const delta = describeDelta({ path, before, after }, objects);
    writeFileSync(original, 'external\n');
    await reconcileRealInputs(control, { lease, paths: [path] });
    expect(() => control.read((board, db) => assertRealPreimages(db, board, baseline, [delta]))).toThrow('STALE_REAL_INPUT');
    expect(readFileSync(original, 'utf8')).toBe('external\n');

    const fresh = readReal();
    const files = [describeDelta({ path, before: fresh, after }, objects)];
    const index = readFileSync(baseline.repository.indexPath);
    const identities = control.read((board, db) => publicationIdentities(db, board, files));
    const disk = await protectDisk(baseline, files, { identities });
    try {
      const receipt = await disk.apply(0);
      disk.verify();
      const batch = { batchId: 'exact-batch', files, fragments: [], diskReceipts: [receipt] };
      const refs = control.read((board, db) => readVersionRefs(db, board));
      expect(() => control.mutate((board, db) => recordRealPublication(db, board, baseline,
        { ...batch, diskReceipts: [{ ...receipt, afterFingerprint: receipt.beforeFingerprint }] }, refs.real.revision), lease)).toThrow('RECOVERY_REQUIRED');
      expect(() => control.mutate((board, db) => recordRealPublication(db, board, baseline,
        { ...batch, diskReceipts: [receipt, receipt] }, refs.real.revision), lease)).toThrow('RECOVERY_REQUIRED');
      expect(control.read((board, db) => realInputs(db, board).map(input => input.writebackId))).toEqual([undefined]);
      control.mutate((board, db) => {
        const before = currentRealTree(db, board, baseline);
        insertRevision(db, prepareRevision(baseline, realVersionId(baseline.tree, batch.batchId), new Map(before).set(path, after),
          { goalId: refs.goalId, parent: realVersionId(baseline.tree, refs.real.revision), before,
            source: { kind: 'fixture', id: batch.batchId } }));
        recordRealPublication(db, board, baseline, batch, refs.real.revision);
        advanceVersionRefs(db, board, refs, { real: batch.batchId });
      }, lease);
      expect(() => control.mutate((board, db) => recordRealPublication(db, board, baseline, batch, refs.real.revision), lease))
        .toThrow('STALE_REAL_INPUT');
      control.read((board, db) => {
        const steps = realInputs(db, board);
        expect(steps.map(input => input.writebackId)).toEqual([undefined, batch.batchId]);
        expect(steps.at(-1)).toMatchObject({ writebackId: batch.batchId, files });
        expect(realIdentities(db, board, [path])[path]).toBe(receipt.afterIdentity);
      });
    } finally { await disk.close(); }
    expect(readFileSync(original)).toEqual(bytes);
    expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(baseline.head);
  } finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
});
