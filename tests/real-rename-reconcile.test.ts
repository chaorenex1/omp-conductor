import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { contributionObjects } from '../src/collaboration/contribution-replay.ts';
import { currentRealTree, reconcileRealInputs } from '../src/publication/external-input.ts';
import { captureRealImages } from '../src/publication/real-files.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { revisionTree } from '../src/workspace/branch-state.ts';

test.each([
  ['local', 'notes'], ['local', 'tmp'], ['isolated', 'notes'], ['isolated', 'tmp'],
] as const)('%s temp-source-only rename from %s verifies the destination without rereading settled siblings', (mode, sourceDir) => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-incomplete-rename-'));
  try {
    const dir = 'notes', path = `${dir}/saved.txt`, temp = `${sourceDir}/.tmp`, sibling = `${dir}/sibling.txt`, unrelated = 'unrelated.txt';
    mkdirSync(join(root, dir));
    if (sourceDir !== dir) mkdirSync(join(root, sourceDir));
    writeFileSync(join(root, path), 'before\n');
    writeFileSync(join(root, sibling), 'keep\n');
    writeFileSync(join(root, unrelated), 'untouched\n');
    git(root, ['init', '-b', 'fixture', '--template=']).check();
    git(root, ['add', '--', path, sibling, unrelated]).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
    const baseline = prepareBaseline(root);
    const store = openWorkspaceStore(root, mode);
    try {
      store.start('Reconcile a partial rename event');
      const lease = store.claimCoordinator('real-rename-reconcile-test');
      store.setBaseline(baseline, lease);
      const event = { lease, paths: [temp], namespaces: [sourceDir] };
      // Windows and Linux can report only the temporary path. Supply exactly that event, not a real watcher or a full scan.
      writeFileSync(join(root, temp), 'after!\n');
      renameSync(join(root, temp), join(root, path));
      reconcileRealInputs(store, event);
      const objects = contributionObjects(root);
      const replacement = store.read((board, db) => {
        expect(board.realInputs?.flatMap(step => step.files.map(file => file.path))).toEqual([path]);
        expect(objects.read(revisionTree(db, baseline, board.workspace!.head!).get(path)!).toString()).toBe('after!\n');
        return board.workspace!.realIdentities![path];
      });
      expect(replacement).not.toBe(baseline.diskIdentities![path]);

      // A second replacement with identical bytes updates the binding but cannot create another input revision or notice.
      writeFileSync(join(root, temp), 'after!\n');
      renameSync(join(root, temp), join(root, path));
      reconcileRealInputs(store, event);
      const board = store.view();
      expect(board.realInputs).toHaveLength(1);
      expect(board.workspace!.realIdentities![path]).not.toBe(replacement);
      const repeated = captureRealImages(baseline, currentRealTree(board, baseline), new Set(), event.paths,
        undefined, undefined, event.namespaces, board.workspace!.realIdentities);
      expect(repeated.issues).toEqual([]);
      expect(repeated.images.has(path)).toBeFalse();
      expect(repeated.images.has(sibling)).toBeFalse();
      expect(repeated.images.has(unrelated)).toBeFalse();
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
