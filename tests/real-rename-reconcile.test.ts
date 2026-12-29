import { expect, test } from 'bun:test';
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { contributionObjects } from '../src/collaboration/contribution-replay.ts';
import { currentRealTree, reconcileRealInputs } from '../src/publication/external-input.ts';
import { externalInputs, realIdentities, realInputs } from '../src/storage/input-history.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { revisionTree } from '../src/workspace/branch-state.ts';
import { assertProjection, enumerate, pathIndexRepository } from './path-index-fixture.ts';

test.each([
  ['local', 'notes'], ['local', 'tmp'], ['isolated', 'notes'], ['isolated', 'tmp'],
] as const)('%s temp-source-only rename from %s verifies the destination without rereading settled siblings', async (mode, sourceDir) => {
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
      await reconcileRealInputs(store, { lease });
      const event = { lease, paths: [temp], namespaces: [sourceDir] };
      // Windows and Linux can report only the temporary path. Supply exactly that event, not a real watcher or a full scan.
      writeFileSync(join(root, temp), 'after!\n');
      renameSync(join(root, temp), join(root, path));
      const changed = await reconcileRealInputs(store, event);
      expect(changed.scanStats).toMatchObject({ filesHashed: 1, bytesHashed: Buffer.byteLength('after!\n'), objectsWritten: 1 });
      const objects = contributionObjects(root);
      const replacement = store.read((board, db) => {
        expect(realInputs(db, board).flatMap(step => step.files.map(file => file.path))).toEqual([path]);
        expect(objects.read(revisionTree(db, baseline, board.workspace!.head!).get(path)!).toString()).toBe('after!\n');
        return realIdentities(db, board, [path])[path];
      });
      expect(replacement).not.toBe(baseline.diskIdentities![path]);

      // A second replacement with identical bytes updates the binding but cannot create another input revision or notice.
      writeFileSync(join(root, temp), 'after!\n');
      renameSync(join(root, temp), join(root, path));
      const identical = await reconcileRealInputs(store, event);
      const identity = store.read((board, db) => {
        expect(realInputs(db, board)).toHaveLength(1);
        return realIdentities(db, board, [path])[path];
      });
      expect(identity).not.toBe(replacement);
      expect(identical.scanStats).toMatchObject({ filesHashed: 1, objectsReused: 1, objectsWritten: 0 });
      const repeated = await reconcileRealInputs(store, event);
      expect(repeated.scanStats).toMatchObject({ filesHashed: 0, bytesHashed: 0, objectsWritten: 0 });
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('one visible hard-link arrival does not hide a second arrival outside the event namespace', async () => {
  using repo = pathIndexRepository({ 's/a': 'same physical bytes\n', 'd/kept': 'untouched\n' });
  const { root } = repo;
  linkSync(join(root, 's/a'), join(root, 's/b'));
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Reconcile both moves of a hard-linked file');
    const lease = store.claimCoordinator('test');
    store.setBaseline(prepareBaseline(root), lease);
    await reconcileRealInputs(store, { lease });

    renameSync(join(root, 's/a'), join(root, 's/c'));
    renameSync(join(root, 's/b'), join(root, 'd/e'));
    await reconcileRealInputs(store, { lease, paths: ['s/a', 's/b', 's/c'], namespaces: ['s'] });

    assertProjection(root, store, enumerate(root, { bytes: true }), { reverseIdentities: true });
    store.read((board, db) => {
      for (const steps of [realInputs(db, board), externalInputs(db, board)]) {
        expect(steps.map(step => step.files.map(file => file.path).sort())).toEqual([['d/e', 's/a', 's/b', 's/c']]);
      }
    });
    repo.checkGit();
  } finally { store.close(); }
});

test.each(['source', 'destination', 'case-only'] as const)('indexed %s directory event confirms both complete subtrees', async endpoint => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-indexed-subtree-'));
  try {
    const from = 'old/Notes';
    const to = endpoint === 'case-only' ? 'old/notes' : 'new/Moved';
    mkdirSync(join(root, from, 'nested'), { recursive: true });
    mkdirSync(join(root, 'new'));
    writeFileSync(join(root, from, 'nested/data.txt'), 'original bytes\n');
    writeFileSync(join(root, 'new', 'sibling.txt'), 'keep\n');
    git(root, ['init', '-b', 'fixture', '--template=']).check();
    git(root, ['add', '.']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
    const baseline = prepareBaseline(root);
    const store = openWorkspaceStore(root, 'local');
    try {
      store.start('Observe an indexed directory move');
      const lease = store.claimCoordinator('test');
      store.setBaseline(baseline, lease);
      await reconcileRealInputs(store, { lease });

      if (endpoint === 'case-only') {
        renameSync(join(root, from), join(root, 'old/temporary'));
        renameSync(join(root, 'old/temporary'), join(root, to));
      } else renameSync(join(root, from), join(root, to));
      writeFileSync(join(root, to, 'nested/data.txt'), 'new inside the moved directory\n');
      const event = endpoint === 'source' ? from : to;
      const sampled = await reconcileRealInputs(store, { lease, paths: [event], namespaces: [event.split('/')[0]!] });
      const tree = store.read((board, db) => currentRealTree(db, board, baseline));
      expect(tree.has(`${from}/nested/data.txt`)).toBeFalse();
      expect(contributionObjects(root).read(tree.get(`${to}/nested/data.txt`)!).toString()).toBe('new inside the moved directory\n');
      expect(sampled.scanStats.filesHashed).toBe(1);
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
