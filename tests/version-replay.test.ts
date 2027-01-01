import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { mergeContent, overlayTree, type Fragment } from '../src/collaboration/contribution-replay.ts';
import { createPlanGroup } from '../src/planning/plan.ts';
import { listContentObjects } from '../src/storage/content-objects.ts';
import { controlLocation } from '../src/storage/control-db.ts';
import { merklePageTable } from '../src/storage/merkle-pages.ts';
import { advanceVersionRefs, readVersionRefs, realVersionId } from '../src/storage/version-refs.ts';
import { prepareVersionStart, versionChangesSince } from '../src/storage/version-store.ts';
import { confirmStagedRevision, discardStagedRevision, insertRevision, prepareRevision, revisionChanges, revisionChildren, revisionEntry,
  revisionTree, stageRevision } from '../src/workspace/branch-state.ts';
import { fragmentHistory, ledger, readLedger, recordCheckpoint } from '../src/workspace/checkpoints.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { assertTree, dir, directory, editImage, entry, executable, file, interruptedAdditions, saveBodies, seedReplay, sha256, tempReplay, tree,
  type Image, type ImageEntry } from './version-replay-fixture.ts';

const run = (values: ImageEntry[]): Image => new Map(values.map(value => [value.path, value]));
const setup = (root: string, image: Image, capture?: { legacyCapture: true }) => {
  const fixture = seedReplay(root, image, capture);
  const { baseline, lease } = fixture;
  return { ...fixture, scope: { goalId: lease.goalId, baselineTree: baseline.tree, rootIdentity: baseline.rootIdentity } };
};

function changed(before: Image, after: Image): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter(path => {
    const a = before.get(path), b = after.get(path);
    if (!a || !b) return a !== b;
    return a.mode !== b.mode || a.fileId !== b.fileId || a.baseFileId !== b.baseFileId ||
      (a.bytes === null || b.bytes === null ? a.bytes !== b.bytes : !a.bytes.equals(b.bytes));
  }).sort();
}

function versionStorage(db: Database) {
  return {
    versions: db.query(`SELECT revision,parent,source,tree,image,seal,entries,bytes FROM workspace_versions ORDER BY revision`).all(),
    rows: db.query(`SELECT count(*) AS entries FROM workspace_version_entries`).get(),
    roots: db.query('SELECT revision,mapping,seal,parent_seal FROM workspace_version_roots ORDER BY revision').all(),
    pages: db.query(`SELECT count(*) AS pages FROM ${merklePageTable}`).get(),
  };
}

test('indexed paths, listings and every ancestor interval equal an independent full byte tree', () => {
  using temp = tempReplay();
  const text = 'label: amber / group: ten\n';
  const oldChildren = Array.from({ length: 40 }, (_, i) => file(`pkg/sub/old-${i}`, `old bytes ${i}\n`));
  const start = run([file('line.txt', text), file('empty.bin', ''), file('move.txt', Buffer.from([0, 255, 9])),
    dir('pkg'), dir('pkg/sub'), file('pkg/sub/ghost', 'old\n'), ...oldChildren, dir('pkg/empty')]);
  const { baseline, lease, store, scope } = setup(temp.root, start, { legacyCapture: true });
  try {
    using db = new Database(controlLocation(temp.root).file, { strict: true });
    const merged = mergeContent(Buffer.from(text), Buffer.from('label: lilac / group: ten\n'), Buffer.from('label: amber / group: four\n'));
    if (!('bytes' in merged)) throw new Error(`Unexpected conflicts in disjoint edits: ${JSON.stringify(merged.conflicts)}`);
    expect(merged.bytes).toEqual(Buffer.from('label: lilac / group: four\n'));
    const afterOne = editImage(start, file('line.txt', 'label: lilac / group: four\n'),
      file('empty.bin', Buffer.from([0, 2, 0, 3])));
    const afterTwo = editImage(afterOne, { remove: 'pkg/sub' }, { remove: 'pkg/empty' }, file('pkg/empty', 'now a file'),
      file('line.txt', text, undefined, executable));
    const afterThree = editImage(afterTwo, { remove: 'move.txt' }, file('Move.txt', Buffer.from([0, 255, 9]), 'rename-1'),
      dir('pkg/sub', 'recreated-dir'), file('pkg/sub/brand-new', 'only this child', 'brand-new-file'), file('empty.bin', ''));
    const afterFour = editImage(afterThree, { remove: 'pkg/empty' }, dir('pkg/empty', 'empty-again'), file('line.txt', text));
    const images = [start, afterOne, afterTwo, afterThree, afterFour];
    const ids = [baseline.tree, 'first', 'removed', 'recreated', 'latest'];
    const allPaths = [...new Set(images.flatMap(image => [...image.keys()]))];
    for (let n = 1; n < images.length; n++) {
      saveBodies(temp.root, images[n]!.values());
      insertRevision(db, prepareRevision(baseline, ids[n]!, tree(images[n]!), { goalId: lease.goalId, parent: ids[n - 1]!,
        before: tree(images[n - 1]!), source: { kind: 'shared-input', id: `change-${n}` } }));
    }
    using reader = new Database(controlLocation(temp.root).file, { readonly: true, strict: true });
    for (const [n, id] of ids.entries()) {
      const expected = images[n]!;
      assertTree(temp.root, revisionTree(reader, baseline, id), expected, id);
      for (const path of allPaths) {
        const value = expected.get(path) ?? (process.platform === 'win32'
          ? [...expected.values()].find(candidate => candidate.path.toLowerCase() === path.toLowerCase()) : undefined);
        expect(revisionEntry(reader, baseline, id, path, lease.goalId)).toEqual(value && entry(value));
      }
      for (const path of ['', 'pkg', 'pkg/sub', 'pkg/empty', 'pkg/absent']) {
        const children = [...expected.values()].filter(value => value.path.slice(0, Math.max(0, value.path.lastIndexOf('/'))) === path);
        expect(revisionChildren(reader, baseline, id, path, lease.goalId).sort((a, b) => a.path < b.path ? -1 : 1))
          .toEqual(children.map(entry).sort((a, b) => a.path < b.path ? -1 : 1));
      }
      const touched = new Set<string>();
      for (let ancestor = n; ancestor >= 0; ancestor--) {
        const indexed = versionChangesSince(reader, scope, ids[ancestor]!, id, n - ancestor);
        expect(indexed).toEqual([...touched].sort());
        // Net equality alone must not erase the restoration from the underlying audit interval.
        const original = images[ancestor]!;
        const expectedNet = changed(original, expected).map(path => {
          const before = original.get(path), after = expected.get(path);
          return { path, before: before ? entry(before) : null, after: after ? entry(after) : null };
        });
        expect(revisionChanges(reader, baseline, ids[ancestor]!, id, lease.goalId)).toEqual(expectedNet);
        if (ancestor) for (const path of changed(images[ancestor - 1]!, images[ancestor]!)) touched.add(path);
      }
    }
    expect(versionChangesSince(reader, scope, baseline.tree, ids[4]!)).toContain('line.txt');
    expect(changed(start, afterFour)).not.toContain('line.txt');
    expect(() => versionChangesSince(reader, scope, baseline.tree, ids[4]!, 3)).toThrow(/AUDIT_UNKNOWN/);

    const separate = 'certified-origin-with-identical-bytes';
    insertRevision(db, prepareVersionStart(baseline, separate, tree(afterThree), lease.goalId, { kind: 'legacy-origin', id: 'old-ambiguous-parent' }));
    assertTree(temp.root, revisionTree(reader, baseline, separate), afterThree, separate);
    expect(() => versionChangesSince(reader, scope, separate, ids[4]!)).toThrow(/AUDIT_UNKNOWN/);
    expect(() => versionChangesSince(reader, scope, ids[3]!, separate)).toThrow(/AUDIT_UNKNOWN/);
    expect(revisionChanges(reader, baseline, ids[3]!, separate, lease.goalId)).toEqual([]);
    const sameId = prepareRevision(baseline, ids[4]!, tree(afterFour), { goalId: lease.goalId, parent: ids[3]!,
      before: tree(afterThree), source: { kind: 'shared-input', id: 'another-author' } });
    expect(() => insertRevision(db, sameId)).toThrow(/REVISION_REUSED/);
  } finally { store.close(); }
});

test('an interrupted multi-chunk version cannot publish a partial root after reopen', () => {
  using temp = tempReplay();
  const initial = run([file('root.txt', 'prior\n')]);
  const { baseline, lease, store, scope } = setup(temp.root, initial);
  try {
    const target = editImage(initial, ...interruptedAdditions());
    saveBodies(temp.root, target.values());
    const revision = 'target';
    const worker = fileURLToPath(new URL('./version-replay-interrupt.ts', import.meta.url));
    const stopped = Bun.spawnSync([process.execPath, worker, temp.root, revision], { stdout: 'pipe', stderr: 'pipe' });
    expect({ exitCode: stopped.exitCode, stderr: stopped.stderr.toString() }).toEqual({ exitCode: 73, stderr: '' });
    using db = new Database(controlLocation(temp.root).file, { strict: true });
    const staged = db.query<{ entries: number }, [string, string]>(
      'SELECT count(*) AS entries FROM workspace_version_entries WHERE goal_id=? AND revision=?').get(lease.goalId, revision)!;
    expect(staged.entries).toBeGreaterThan(0);
    expect(staged.entries).toBeLessThan(target.size - initial.size);
    const candidate = prepareRevision(baseline, revision, tree(target), { goalId: lease.goalId, parent: baseline.tree,
      before: tree(initial), source: { kind: 'shared-input', id: revision } });
    expect(() => db.transaction(() => confirmStagedRevision(db, candidate.ref)).immediate()).toThrow(/AUDIT_UNKNOWN/);
    expect(() => revisionTree(db, baseline, revision, lease.goalId)).toThrow(/UNKNOWN_REVISION/);
    assertTree(temp.root, revisionTree(db, baseline, baseline.tree), initial, 'baseline despite interrupted stage');

    discardStagedRevision(db, revision, lease.goalId);
    insertRevision(db, candidate);
    assertTree(temp.root, revisionTree(db, baseline, revision), target, 'restarted candidate');
    expect(versionChangesSince(db, scope, baseline.tree, revision, 1)).toEqual(changed(initial, target));
  } finally { store.close(); }
});

test('returning to an empty mapping does not inherit removed files', () => {
  using temp = tempReplay();
  const empty: Image = new Map();
  const { baseline, lease, store, scope } = setup(temp.root, empty);
  try {
    using db = new Database(controlLocation(temp.root).file, { strict: true });
    const populated = editImage(empty, file('zero-byte', ''));
    saveBodies(temp.root, populated.values());
    for (const [revision, parent, before, after] of [
      ['nonempty', baseline.tree, empty, populated],
      ['empty-again', 'nonempty', populated, empty],
    ] as const) {
      insertRevision(db, prepareRevision(baseline, revision, tree(after), { goalId: lease.goalId, parent, before: tree(before),
        source: { kind: 'shared-input', id: revision } }));
      assertTree(temp.root, revisionTree(db, baseline, revision), after, revision);
    }
    expect(revisionChildren(db, baseline, 'empty-again', '', lease.goalId)).toEqual([]);
    expect(revisionEntry(db, baseline, 'empty-again', 'zero-byte', lease.goalId)).toBeUndefined();
    expect(versionChangesSince(db, scope, baseline.tree, 'empty-again', 2)).toEqual(['zero-byte']);
    expect(revisionChanges(db, baseline, baseline.tree, 'empty-again', lease.goalId)).toEqual([]);
  } finally { store.close(); }
});

test('empty group creation shares the version index; historical fragments and private checkpoints retain their original groups after reopen', () => {
  using temp = tempReplay();
  const shared = run([file('same.txt', 'shared\n'), file('other.txt', 'other\n'), dir('docs'), file('docs/old.txt', 'old\n')]);
  const { baseline, lease, store } = setup(temp.root, shared);
  let active: WorkspaceStore | undefined = store;
  try {
    const initial = store.read((_board, db) => versionStorage(db));
    const objects = listContentObjects(temp.root);
    const groupNames = ['App', 'Cloud', 'Data', 'Edge', 'Field', 'Graph', 'Ingest', 'Media', 'Search', 'Web'].flatMap(area =>
      ['Build', 'Docs', 'Events', 'Index', 'Models', 'Policy', 'Quality', 'Release', 'Service', 'Tests'].map(role => area + role));
    let created = 0;
    for (const target of [1, 10, 100]) {
      store.mutate(board => {
        for (; created < target; created++) createPlanGroup(board, groupNames[created]!);
      }, lease);
      expect(store.read((_board, db) => versionStorage(db))).toEqual(initial);
      expect(listContentObjects(temp.root)).toEqual(objects);
      expect(store.view().groups?.map(group => [group.head, group.syncedRev, group.workRev, group.checkpointId, group.view]))
        .toEqual(Array.from({ length: target }, () => [baseline.tree, baseline.tree, 0, undefined, undefined]));
    }
    const a = file('same.txt', 'Shared\n', 'alex-same');
    const b = [file('same.txt', 'shareD\n', 'blair-same'), file('other.txt', 'second group\n', 'blair-other'),
      { remove: 'docs' }, dir('archive', 'blair-archive'), file('archive/old.txt', 'moved by second group\n', 'blair-document')];
    const variants = [editImage(shared, a), editImage(shared, ...b)];
    const results: { groupId: string; image: Image; fragment: Fragment; checkpoint: string }[] = [];
    for (const [index, image] of variants.entries()) {
      const groupId = groupNames[index]!, member = index ? 'Blair' : 'Alex';
      const files = changed(shared, image).map(path => {
        const old = shared.get(path), next = image.get(path);
        return { path, before: old ? entry(old) : null, after: next ? entry(next) : null };
      });
      const fragment: Fragment = { id: `fragment-${index}`, attemptId: `attempt-${member}`, callId: `edit-${member}`, ticketId: 'ticket',
        member, revision: 1, seq: 2, status: 'eligible', prerequisites: [], files, specRev: 3 };
      saveBodies(temp.root, image.values());
      const checkpoint = sha256(`point-${index}`);
      const changes = files.map(({ path, after }) => ({ ...(after ?? { path, mode: 0, size: 0, object: null }),
        fileId: after?.fileId ?? `original-${path}`, revision: '2' }));
      const revisions = changes.map(({ path, revision }) => ({ path, revision }));
      ledger(store, groupId, tx => {
        tx.db.run('INSERT INTO workspace_proof_fragments(goal_id,group_id,change_id,payload) VALUES (?,?,?,?)',
          [lease.goalId, groupId, fragment.id, JSON.stringify(fragment)]);
        recordCheckpoint(tx, { id: checkpoint, seq: 2, changes, revisions }, true, []);
      }, lease);
      results.push({ groupId, image, fragment, checkpoint });
    }
    expect(store.read((_board, db) => versionStorage(db))).toEqual(initial);
    const expectedObjects = new Set([a.bytes, ...b.flatMap(change => 'bytes' in change && change.bytes ? [change.bytes] : [])].map(bytes => sha256(bytes!)));
    expect(listContentObjects(temp.root).filter(row => !objects.some(previous => previous.digest === row.digest))
      .map(row => row.digest).sort()).toEqual([...expectedObjects].sort());
    store.close();
    active = undefined;
    active = openWorkspaceStore(temp.root, lease.goalId);
    active.read((board, db) => {
      const sharedTree = revisionTree(db, baseline, baseline.tree);
      assertTree(temp.root, sharedTree, shared, 'shared excludes both unreleased drafts');
      for (const { groupId, image, checkpoint, fragment } of results) {
        const view = readLedger(board, db, groupId)!;
        expect(view.group).toMatchObject({ head: baseline.tree, syncedRev: baseline.tree, workRev: 1, checkpointId: checkpoint });
        expect(fragmentHistory(view)).toEqual([fragment]);
        assertTree(temp.root, overlayTree([...sharedTree.values()], view.state.checkpoint!.changes), image, groupId);
      }
      expect(readLedger(board, db, groupNames[2]!)?.state.checkpoint).toBeUndefined();
    });
  } finally { active?.close(); }
});

test('two live teams keep independent mainlines, branch versions and retries for the same paths and IDs', () => {
  using temp = tempReplay();
  const image = run([file('same.txt', 'first capture\n')]);
  const { baseline, lease: first, store } = setup(temp.root, image);
  const second = openWorkspaceStore(temp.root);
  try {
    second.start('Second team');
    const other = second.claimCoordinator(first.session);
    second.setBaseline(baseline, other);
    const teams = [{ store, lease: first, label: 'Alpha' }, { store: second, lease: other, label: 'Beta' }];
    const commit = (label: string, branch: string) => file('same.txt', `${label} ${branch}\n`);
    for (const { store: team, lease, label } of teams) {
      const actor = { ...lease, actorSid: lease.session };
      const operation = { path: 'same.txt' };
      const files = ['shared', 'One', 'Two'].map(branch => commit(label, branch));
      saveBodies(temp.root, files);
      const result = team.applyPlan(actor, 'same operation key', operation, (board, db) => {
        const refs = readVersionRefs(db, board);
        for (const [index, revision] of ['same-main', 'same-first-fork', 'same-second-fork'].entries()) {
          const after = editImage(image, files[index]!);
          insertRevision(db, prepareRevision(baseline, revision, tree(after), { goalId: lease.goalId,
            parent: baseline.tree, before: tree(image), source: { kind: 'shared-input', id: revision } }));
          if (index === 0) advanceVersionRefs(db, board, refs, { shared: revision });
          else {
            const group = createPlanGroup(board, index === 1 ? 'One' : 'Two');
            group.head = revision;
            group.source.head = baseline.tree;
          }
        }
        return label;
      });
      expect(result).toBe(label);
    }
    for (const { lease, label } of teams) {
      const reopened = openWorkspaceStore(temp.root, lease.goalId);
      try {
        const actor = { ...lease, actorSid: lease.session };
        expect(reopened.receipt(actor, 'coordinator', 'same operation key')).toMatchObject({ result: label, state: 'succeeded' });
        expect(reopened.applyPlan<string>(actor, 'same operation key', { path: 'same.txt' }, () => {
          throw new Error('Committed operation should not run again.');
        })).toBe(label);
        reopened.read((board, db) => {
          const refs = readVersionRefs(db, board);
          expect(refs.real.revision).toBe(baseline.tree);
          assertTree(temp.root, revisionTree(db, baseline, refs.shared.revision, lease.goalId),
            editImage(image, commit(label, 'shared')), label);
          for (const group of board.groups ?? []) {
            expect(group.source.head).toBe(baseline.tree);
            assertTree(temp.root, revisionTree(db, baseline, group.head, lease.goalId),
              editImage(image, commit(label, group.groupId)), `${label}:${group.groupId}`);
          }
        });
      } finally { reopened.close(); }
    }
  } finally {
    second.close();
    store.close();
  }
});

test('real and shared reference CAS rejects stale alias and exact ABA without publishing staged rows or receipts', () => {
  using temp = tempReplay();
  const image = run([file('file.txt', 'A\n')]);
  const { baseline, lease, store } = setup(temp.root, image);
  try {
    using db = new Database(controlLocation(temp.root).file, { strict: true });
    const read = () => store.read((board, db) => readVersionRefs(db, board));
    const start = read();
    const actor = { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: lease.session };
    const changedImage = editImage(image, file('file.txt', 'B\n'));
    saveBodies(temp.root, changedImage.values());
    const ids = { real: realVersionId(baseline.tree, 'B'), shared: 'B' };
    const aliases = { real: realVersionId(baseline.tree, 'alias-A'), shared: 'alias-A' };
    const first = (['real', 'shared'] as const).map(kind => prepareRevision(baseline, ids[kind], tree(changedImage),
      { goalId: lease.goalId, parent: baseline.tree, before: tree(image), source: { kind, id: `${kind}-B` } }));
    const alias = (['real', 'shared'] as const).map(kind => prepareRevision(baseline, aliases[kind], tree(image),
      { goalId: lease.goalId, parent: ids[kind], before: tree(changedImage), source: { kind, id: `${kind}-alias-A` } }));
    const signal = new AbortController().signal;
    const noProgress = () => {};
    const firstReceipts = first.map(version => stageRevision(db, version, signal, noProgress));
    const aliasReceipts = alias.map(version => stageRevision(db, version, signal, noProgress));
    const payload = { real: 'B', shared: 'B' };
    const result = store.applyPlan(actor, 'publish-B', payload, (board, db) => {
      for (const receipt of firstReceipts) confirmStagedRevision(db, receipt);
      advanceVersionRefs(db, board, start, payload);
      return { result: 'advanced', revisions: ids };
    });
    expect(read()).toMatchObject({ real: { revision: 'B', seq: 1 }, shared: { revision: 'B', seq: 1 } });
    const wasB = read();
    store.mutate((board, db) => {
      for (const receipt of aliasReceipts) confirmStagedRevision(db, receipt);
      advanceVersionRefs(db, board, wasB, { real: 'alias-A', shared: 'alias-A' });
    }, lease);
    const atAlias = read();
    expect(atAlias).toMatchObject({ real: { revision: 'alias-A', seq: 2 }, shared: { revision: 'alias-A', seq: 2 } });
    for (const key of ['real', 'shared'] as const) {
      assertTree(temp.root, revisionTree(db, baseline, ids[key]), changedImage, `${key}: B`);
      assertTree(temp.root, revisionTree(db, baseline, aliases[key]), image, `${key}: aliased A`);
    }
    expect(() => store.mutate((board, db) => advanceVersionRefs(db, board, start, { real: 'B', shared: 'B' }), lease))
      .toThrow(/STALE_REAL_INPUT/);
    store.mutate((board, db) => advanceVersionRefs(db, board, atAlias, { real: baseline.tree, shared: baseline.tree }), lease);
    const returned = read();
    expect(returned).toEqual({ ...start, real: { ...start.real, seq: 3 }, shared: { ...start.shared, seq: 3 } });
    expect(() => store.mutate((board, db) => advanceVersionRefs(db, board, returned, { real: 'B', shared: 'missing' }), lease))
      .toThrow(/UNKNOWN_REVISION/);
    expect(read()).toEqual(returned);

    const candidate = prepareRevision(baseline, 'stale-candidate', tree(changedImage), { goalId: lease.goalId, parent: baseline.tree,
      before: tree(image), source: { kind: 'shared', id: 'prepared-before-ABA' } });
    const stale = stageRevision(db, candidate, signal, noProgress);
    expect(() => store.applyPlan(actor, 'stale-write', { version: stale.revision }, (board, db) => {
      confirmStagedRevision(db, stale);
      advanceVersionRefs(db, board, start, { shared: stale.revision });
    })).toThrow(/STALE_REAL_INPUT/);
    expect(read()).toEqual(returned);
    expect(() => revisionTree(db, baseline, stale.revision)).toThrow(/UNKNOWN_REVISION/);
    expect(store.receipt(actor, 'coordinator', 'stale-write')).toBeNull();
    expect(store.applyPlan<typeof result>(actor, 'publish-B', payload, () => { throw new Error('duplicate side effect'); })).toEqual(result);
    expect(read()).toEqual(returned);
    expect(store.receipt(actor, 'coordinator', 'publish-B')).toMatchObject({ state: 'succeeded', result });
  } finally { store.close(); }
});
