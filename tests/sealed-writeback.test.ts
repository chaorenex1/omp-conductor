import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { contributionObjects, describeDelta } from '../src/collaboration/contribution-replay.ts';
import { assertRealPreimages, currentRealTree, reconcileRealInputs, recordRealPublication } from '../src/publication/external-input.ts';
import { protectDisk } from '../src/publication/protected-disk.ts';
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
    const before = currentRealTree(control.view(), baseline).get(path)!;
    const bytes = Buffer.from('landed\n');
    const after = { ...before, object: objects.write(bytes), size: bytes.length };
    const delta = describeDelta({ path, before, after }, objects);
    writeFileSync(original, 'external\n');
    reconcileRealInputs(control, { lease, paths: [path] });
    expect(() => assertRealPreimages(control.view(), baseline, [delta])).toThrow('STALE_REAL_INPUT');
    expect(readFileSync(original, 'utf8')).toBe('external\n');

    const fresh = currentRealTree(control.view(), baseline).get(path)!;
    const files = [describeDelta({ path, before: fresh, after }, objects)];
    const index = readFileSync(baseline.repository.indexPath);
    const disk = await protectDisk(baseline, files, { identities: control.view().workspace!.realIdentities });
    try {
      const receipt = await disk.apply(0);
      disk.verify();
      const batch = { batchId: 'exact-batch', files, fragments: [], diskReceipts: [receipt] };
      expect(() => control.mutate(board => recordRealPublication(board, baseline,
        { ...batch, diskReceipts: [{ ...receipt, afterFingerprint: receipt.beforeFingerprint }] }), lease)).toThrow('RECOVERY_REQUIRED');
      expect(() => control.mutate(board => recordRealPublication(board, baseline,
        { ...batch, diskReceipts: [receipt, receipt] }), lease)).toThrow('RECOVERY_REQUIRED');
      expect(control.view().realInputs?.map(input => input.writebackId)).toEqual([undefined]);
      control.mutate(board => recordRealPublication(board, baseline, batch), lease);
      expect(control.view().realInputs?.at(-1)).toMatchObject({ writebackId: batch.batchId, files });
      expect(control.view().workspace?.realIdentities?.[path]).toBe(receipt.afterIdentity);
    } finally { await disk.close(); }
    expect(readFileSync(original)).toEqual(bytes);
    expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(baseline.head);
  } finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
});
