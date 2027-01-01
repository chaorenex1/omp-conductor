import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import type { FileDelta, Tree, TreeEntry } from '../src/collaboration/contribution-replay.ts';
import { decodePage, isLeaf, liveKey, merklePathRules, originKey, pathStem } from '../src/storage/merkle-page-codec.ts';
import { initializeMerklePages, MerklePages, merklePageTable, type MerkleRow } from '../src/storage/merkle-pages.ts';
import { encode } from '../src/storage/version-record.ts';
import { acquireVersionPin, initializeVersionBaseline, prepareRevisionDelta, prepareVersionStart, releaseVersionPin } from '../src/storage/version-store.ts';
import { confirmStagedRevision, insertRevision, revisionChanges, revisionChildren, revisionEntry, revisionTree,
  stageRevision } from '../src/workspace/branch-state.ts';
import { pageStorage, versionRoot } from './scan-background-fixture.ts';
import { dir, entry, file, sha256, tempReplay } from './version-replay-fixture.ts';

const goalId = 'paged-history';
const parentPath = 'scope';
const byPath = (a: TreeEntry, b: TreeEntry) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

function fixture(db: Database, entries: TreeEntry[]) {
  const tree = sha256('initial paged history');
  const baseline = { tree, workingTree: { tree }, rootIdentity: 'fixture-root', entries };
  initializeVersionBaseline(db, baseline, goalId);
  return baseline;
}

function readPage(db: Database, digest: string, rules = merklePathRules) {
  const stored = db.query<{ body: Uint8Array }, [string]>(`SELECT body FROM ${merklePageTable} WHERE digest=?`).get(digest);
  if (!stored) throw new Error(`Missing fixture page ${digest}`);
  return decodePage(Buffer.from(stored.body), rules);
}

function leafWithKey(db: Database, digest: string, key: string, rules = merklePathRules): string {
  for (;;) {
    const page = readPage(db, digest, rules);
    if (isLeaf(page)) return digest;
    const child = page.items.find(({ min, max }) => min <= key && key <= max);
    if (!child) throw new Error(`Missing fixture key ${JSON.stringify(key)}`);
    digest = child.hash;
  }
}

function image(entries: readonly TreeEntry[]): Tree {
  return new Map(entries.map(value => [value.path, value]));
}

function insertFiles(entries: TreeEntry[]): FileDelta[] {
  return entries.map(after => ({ path: after.path, before: null, after }));
}

test('Git teams share paged paths across an added root rule, empty forks and one-path saves after reopen', () => {
  using temp = tempReplay();
  const location = join(temp.root, 'versions.db');
  const entries = Array.from({ length: 640 }, (_, i) => entry(file(`f-${String(i).padStart(4, '0')}`, `committed ${i}`)));
  const tree = sha256('fixed Git image');
  const baseline = { tree, entries, workingTree: { tree }, rootIdentity: 'fixture-root', gitBaseline: { version: 1 as const } };
  const rule = entry(file('.gitignore', 'dist/\r\n'));
  const effective = sha256('effective Git image');
  const changed = { ...baseline, tree: effective, workingTree: { tree: effective }, entries: [rule, ...entries],
    gitBaseline: { version: 1 as const, overlay: rule } };
  const original = entries[188]!, updated = { ...entry(file(original.path, 'edited')), fileId: 'team-1' };
  {
    using db = new Database(location, { create: true, strict: true });
    initializeVersionBaseline(db, baseline, 'one');
    const base = versionRoot(db, 'one', tree);
    const first = pageStorage(db);
    initializeVersionBaseline(db, baseline, 'two');
    expect(versionRoot(db, 'two', tree).mapping).toBe(base.mapping);
    expect(versionRoot(db, 'two', tree).rootSeal).not.toBe(base.rootSeal);
    expect(pageStorage(db)).toEqual(first);
    initializeVersionBaseline(db, changed, 'three');
    const overlay = versionRoot(db, 'three', effective).mapping;
    const farKey = liveKey(pathStem(entries.at(-1)!.path, merklePathRules));
    expect(leafWithKey(db, overlay, farKey)).toBe(leafWithKey(db, base.mapping, farKey));
    expect(pageStorage(db).pages - first.pages).toBeLessThan(first.pages / 2);
    const beforeFork = pageStorage(db);
    insertRevision(db, prepareRevisionDelta(db, baseline, 'fork', [],
      { goalId: 'one', parent: tree, source: { kind: 'branch', id: 'one-fork' } }));
    expect(versionRoot(db, 'one', 'fork').mapping).toBe(base.mapping);
    expect(pageStorage(db)).toEqual(beforeFork);
    expect(db.query('SELECT count(*) AS paths FROM workspace_version_entries').get()).toEqual({ paths: 0 });
    expect(db.query('SELECT count(*) AS chunks FROM workspace_version_stage_chunks').get()).toEqual({ chunks: 0 });
    insertRevision(db, prepareRevisionDelta(db, baseline, 'saved', [{ path: original.path, before: original, after: updated }],
      { goalId: 'one', parent: 'fork', source: { kind: 'checkpoint', id: 'one-save' } }));
    expect(db.query('SELECT goal_id,revision,path FROM workspace_version_entries').all())
      .toEqual([{ goal_id: 'one', revision: 'saved', path: original.path }]);
    expect(pageStorage(db).pages - beforeFork.pages).toBeLessThan(first.pages / 2);
  }
  using reader = new Database(location, { readonly: true, strict: true });
  expect(revisionTree(reader, baseline, 'saved', 'one')).toEqual(image(entries).set(original.path, updated));
  expect(revisionTree(reader, baseline, 'fork', 'one')).toEqual(image(entries));
  expect(revisionTree(reader, baseline, tree, 'two')).toEqual(image(entries));
  expect(revisionTree(reader, changed, effective, 'three')).toEqual(image(changed.entries));
});

test.each([80, 120])('a root insertion keeps the last live leaf separate from the first listing for %i children', count => {
  using db = new Database(':memory:', { strict: true });
  initializeMerklePages(db);
  const pages = new MerklePages(db);
  const children = Array.from({ length: count }, (_, i) =>
    entry(file(`sources/mod-${String(i).padStart(3, '0')}-retained-source-file.txt`, 'shared body')));
  const rows = [entry(dir('sources')), ...children].map(value => ({ path: value.path, entry: encode(value), origin: null }));
  const root = pages.build(rows);
  const rule = entry(file('.gitignore', 'generated/\n'));
  const next = pages.edit(root, [{ path: rule.path, entry: encode(rule) }]);
  const last = liveKey(pathStem(children.at(-1)!.path, merklePathRules));
  expect(leafWithKey(db, next, last)).toBe(leafWithKey(db, root, last));
  expect(pages.children(next, 'sources')).toEqual(children);
  expect(pages.entry(next, rule.path)).toEqual(rule);
  expect(pages.entry(root, rule.path)).toBeUndefined();
});

test('wide directories split and collapse without changing historical cursors or the comparison of different page layouts', () => {
  using temp = tempReplay();
  const location = join(temp.root, 'versions.db');
  using db = new Database(location, { create: true, strict: true });
  const original = [entry(dir(parentPath, 'old-directory')), entry(file('scope-neighbor', 'retained'))];
  const baseline = fixture(db, original);
  expect(readPage(db, versionRoot(db, goalId, baseline.tree).mapping).level).toBe(0);
  function publish(revision: string, parent: string, files: FileDelta[]) {
    insertRevision(db, prepareRevisionDelta(db, baseline, revision, files, { goalId, parent, source: { kind: 'fixture', id: revision } }));
  }

  const longName = 'é'.repeat(64);
  const wide = Array.from({ length: 140 }, (_, i) => entry(file(`${parentPath}/${String(i).padStart(3, '0')}-${longName}`,
    i === 14 || i === 103 ? 'hardlinked' : `file-${i}`, i === 14 || i === 103 ? 'shared-file-id' : undefined)));
  const nested = entry(dir(`${parentPath}/nested`)), ghost = entry(file(`${nested.path}/old`, 'old descendant'));
  publish('wide', baseline.tree, insertFiles([...wide, nested, ghost]));
  const extra = entry(file(`${parentPath}/!-${longName.repeat(2)}`, 'inserted before the first child'));
  publish('extended', 'wide', insertFiles([extra]));
  const expectedChildren = [...wide, nested, extra].sort(byPath);
  const expected = image([...original, ...expectedChildren, ghost]);
  const extended = versionRoot(db, goalId, 'extended').mapping;
  expect(readPage(db, extended).level).toBeGreaterThan(0);
  insertRevision(db, prepareVersionStart(baseline, 'bulk', expected, goalId, { kind: 'fixture', id: 'bulk' }));
  const bulk = versionRoot(db, goalId, 'bulk').mapping;
  expect(bulk).not.toBe(extended);
  expect(revisionTree(db, baseline, 'bulk', goalId)).toEqual(expected);
  expect(revisionChanges(db, baseline, 'bulk', 'extended', goalId)).toEqual([]);
  expect(revisionChanges(db, baseline, 'bulk', 'extended', goalId, [parentPath])).toEqual([]);
  expect(revisionChanges(db, baseline, 'bulk', 'wide', goalId)).toEqual([{ path: extra.path, before: extra, after: null }]);

  const pin = acquireVersionPin(db, baseline, goalId, 'extended', { purpose: 'selection', range: [parentPath] });
  try {
    using reader = new Database(location, { readonly: true, strict: true });
    const pages = new MerklePages(reader);
    const paged = pages.children(extended, parentPath, undefined, 7);
    expect(paged).toEqual(expectedChildren.slice(0, 7));
    publish('removed', 'extended', [original[0]!, ...expectedChildren, ghost].map(before => ({ path: before.path, before, after: null })));
    expect(readPage(db, versionRoot(db, goalId, 'removed').mapping).level).toBe(0);
    const recreated = entry(dir(parentPath, 'new-directory'));
    const current = entry(file(`${parentPath}/cafe\u0301-🧪`, 'new child', 'shared-file-id'));
    publish('recreated', 'removed', insertFiles([recreated, current]));

    expect(revisionTree(reader, baseline, 'recreated', goalId)).toEqual(image([original[1]!, recreated, current]));
    expect(revisionChildren(reader, baseline, 'recreated', parentPath, goalId)).toEqual([current]);
    expect(revisionEntry(reader, baseline, 'recreated', ghost.path, goalId)).toBeUndefined();
    expect(revisionChildren(reader, baseline, 'removed', parentPath, goalId)).toEqual([]);
    expect(revisionEntry(reader, baseline, 'removed', current.path, goalId)).toBeUndefined();
    expect(revisionTree(reader, baseline, 'extended', goalId)).toEqual(expected);
    expect(revisionEntry(reader, baseline, 'extended', ghost.path, goalId)).toEqual(ghost);
    expect(revisionChildren(reader, baseline, 'extended', parentPath, goalId)).toEqual(expectedChildren);
    expect(revisionTree(reader, baseline, baseline.tree, goalId)).toEqual(image(original));
    const newRoot = versionRoot(reader, goalId, 'recreated').mapping;
    expect([...pages.identity(newRoot, 'shared-file-id')]).toEqual([current]);
    expect([...pages.identity(extended, 'shared-file-id')]).toEqual([wide[14]!, wide[103]!]);
    for (;;) {
      const page = pages.children(extended, parentPath, paged.at(-1)!.path, 7);
      if (!page.length) break;
      expect(page[0]!.path > paged.at(-1)!.path).toBe(true);
      paged.push(...page);
    }
    expect(paged).toEqual(expectedChildren);
  } finally { releaseVersionPin(db, pin); }
});

test.each(['missing', 'damaged'] as const)('a %s child fails affected reads without walking unrelated subtrees on a scoped write', failure => {
  using db = new Database(':memory:', { strict: true });
  const point = entry(file('a-local', 'before'));
  const late = entry(file('z-remote', 'remote'));
  const middle = Array.from({ length: 160 }, (_, i) => entry(file(`middle-${String(i).padStart(3, '0')}`, `bytes ${i}`)));
  const baseline = fixture(db, [point, ...middle, late]);
  const root = versionRoot(db, goalId, baseline.tree).mapping;
  const badLeaf = leafWithKey(db, root, liveKey(pathStem(late.path, merklePathRules)));
  expect(badLeaf).not.toBe(leafWithKey(db, root, liveKey(pathStem(point.path, merklePathRules))));
  expect(revisionEntry(db, baseline, baseline.tree, late.path, goalId)).toEqual(late);
  if (failure === 'missing') db.run(`DELETE FROM ${merklePageTable} WHERE digest=?`, [badLeaf]);
  else db.run(`UPDATE ${merklePageTable} SET body=? WHERE digest=?`, [Buffer.from('not the authenticated body'), badLeaf]);

  const message = failure === 'missing' ? 'missing Merkle page' : 'Merkle page digest differs';
  expect(() => revisionEntry(db, baseline, baseline.tree, late.path, goalId)).toThrow(message);
  expect(revisionEntry(db, baseline, baseline.tree, point.path, goalId)).toEqual(point);
  const after = entry(file(point.path, 'edited'));
  const files = [{ path: point.path, before: point, after }];
  insertRevision(db, prepareRevisionDelta(db, baseline, 'local-only', files,
    { goalId, parent: baseline.tree, source: { kind: 'fixture', id: 'local-only' } }));
  expect(revisionEntry(db, baseline, 'local-only', point.path, goalId)).toEqual(after);
  expect(revisionChanges(db, baseline, baseline.tree, 'local-only', goalId, [point.path])).toEqual(files);
  expect(() => revisionTree(db, baseline, 'local-only', goalId)).toThrow(message);
});

test('a sealed multi-page stage prevents deletion or mutation of its newly written leaf', () => {
  using db = new Database(':memory:', { strict: true });
  const original = entry(file('a-local', 'original'));
  const siblings = Array.from({ length: 96 }, (_, i) => entry(file(`sibling-${String(i).padStart(2, '0')}`, `bytes ${i}`)));
  const baseline = fixture(db, [original, ...siblings]);
  const revision = 'staged';
  const updated = entry(file(original.path, 'new staged body'));
  const prepared = prepareRevisionDelta(db, baseline, revision, [{ path: original.path, before: original, after: updated }],
    { goalId, parent: baseline.tree, source: { kind: 'fixture', id: revision } });
  const receipt = stageRevision(db, prepared, new AbortController().signal, () => {});
  const parent = versionRoot(db, goalId, baseline.tree).mapping;
  const root = versionRoot(db, goalId, revision).mapping;
  const key = liveKey(pathStem(original.path, merklePathRules));
  const leaf = leafWithKey(db, root, key), parentLeaf = leafWithKey(db, parent, key);
  expect(leaf).not.toBe(root);
  expect(leaf).not.toBe(parentLeaf);
  expect(() => db.run(`DELETE FROM ${merklePageTable} WHERE digest=?`, [leaf])).toThrow(/sealed/i);
  expect(() => db.run(`UPDATE ${merklePageTable} SET body=? WHERE digest=?`, [Buffer.from('damaged leaf'), leaf])).toThrow(/sealed/i);
  expect(() => db.run(`UPDATE OR REPLACE ${merklePageTable} SET digest=? WHERE digest=?`, [leaf, parentLeaf])).toThrow(/sealed/i);
  expect(() => revisionEntry(db, baseline, revision, original.path, goalId)).toThrow('UNKNOWN_REVISION');
  expect(revisionEntry(db, baseline, baseline.tree, original.path, goalId)).toEqual(original);

  db.transaction(() => confirmStagedRevision(db, receipt)).immediate();
  expect(revisionEntry(db, baseline, revision, original.path, goalId)).toEqual(updated);
});

test('ordered appends of long paths keep an independent origin listing and logarithmic page height', () => {
  using db = new Database(':memory:', { strict: true });
  initializeMerklePages(db);
  const pages = new MerklePages(db);
  const prefix = Array(8).fill('p'.repeat(198)).join('/');
  const expected: MerkleRow[] = Array.from({ length: 64 }, (_, i) => ({
    path: `${prefix}/f${String(i).padStart(3, '0')}`, entry: null, origin: `origin-${i}`,
  }));
  let root = pages.build([]), historical = root;
  const midpoint = expected.length / 2;
  for (const [i, row] of expected.entries()) {
    root = pages.edit(root, [row]);
    if (i + 1 === midpoint) historical = root;
  }
  expect(readPage(db, root).level).toBeLessThanOrEqual(Math.ceil(Math.log2(expected.length)));
  expect([...pages.rows(root, prefix)]).toEqual(expected);
  expect([...pages.rows(historical, prefix)]).toEqual(expected.slice(0, midpoint));
  expect(pages.origin(root, expected.at(-1)!.path)).toBe(expected.at(-1)!.origin);
  expect([...pages.diff(pages.build(expected), root)]).toEqual([]);
});

test('an exact folded-origin cursor skips consumed leaves and still emits a later live spelling', () => {
  using db = new Database(':memory:', { strict: true });
  initializeMerklePages(db);
  const rules = 'ascii-fold-v1';
  const pages = new MerklePages(db, { rules });
  const prefix = 'retained';
  const spellings = Array.from({ length: 256 }, (_, mask) =>
    [...prefix].map((letter, bit) => mask & (1 << bit) ? letter.toUpperCase() : letter).join('')).sort();
  const live = entry(file(spellings[225]!, 'live contents'));
  const rows: MerkleRow[] = spellings.map((path, i) => path === live.path
    ? { path, entry: encode(live), origin: null }
    : { path, entry: null, origin: `origin-${i}` });
  const root = pages.build(rows);
  const stem = pathStem(prefix, rules), consumed = spellings[96]!, continuation = 221;
  const skippedLeaf = leafWithKey(db, root, originKey(stem, consumed), rules);
  expect(skippedLeaf).not.toBe(leafWithKey(db, root, liveKey(stem), rules));
  expect(skippedLeaf).not.toBe(leafWithKey(db, root, originKey(stem, spellings[continuation + 1]!), rules));
  db.run(`DELETE FROM ${merklePageTable} WHERE digest=?`, [skippedLeaf]);

  expect(() => pages.origin(root, consumed)).toThrow('missing Merkle page');
  expect([...pages.range(root, { prefix, after: spellings[continuation], limit: 7 })])
    .toEqual(rows.slice(continuation + 1, continuation + 8));
});
