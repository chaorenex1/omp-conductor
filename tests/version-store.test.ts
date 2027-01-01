import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { digest } from '../src/baseline/baseline-git.ts';
import { directoryMode } from '../src/baseline/baseline-files.ts';
import { baselineIdentities, overlayTree, setBaselineIdentities, type Tree, type TreeEntry } from '../src/collaboration/contribution-replay.ts';
import { acquireVersionPin, clearStoppedVersionPins, initializeVersionBaseline, prepareRevisionDelta, prepareRevisionDeltas,
  confirmVersionBaseline, prepareVersionStart, releaseVersionPin, stageVersionBaseline, versionPins, visitVersionObjects,
  visitVersionSources } from '../src/storage/version-store.ts';
import { legacyRevisionTree, saveLegacyRevision } from '../src/storage/version-legacy.ts';
import { confirmStagedRevision, discardStagedRevision, insertRevision, prepareRevision, revisionChanges, revisionChildren,
  revisionEntries, revisionEntry, revisionTree, stageRevision, versionChangesSince, type RevisionReference } from '../src/workspace/branch-state.ts';
import { versionRoot } from './scan-background-fixture.ts';
import { tempReplay } from './version-replay-fixture.ts';

const goalId = 'goal';
const file = (path: string, content = path): TreeEntry => ({ path, mode: 0o100644, object: digest(content), size: Buffer.byteLength(content) });
const directory = (path: string, fileId: string): TreeEntry => ({ path, mode: directoryMode, object: null, size: 0, fileId });

function fixture(entries: TreeEntry[]) {
  const tree = digest(JSON.stringify(entries));
  const baseline = { tree, entries, rootIdentity: 'root', workingTree: { tree } };
  const binding = { goalId, baselineTree: tree, workingTree: tree, rootIdentity: baseline.rootIdentity };
  function prepare(revision: string, target: Tree, parent: string, before: Tree) {
    return prepareRevision(baseline, revision, target, { goalId, parent, before, source: { kind: 'fixture', id: revision } });
  }
  return { baseline, binding, prepare };
}

test('indexed delete, type replacement and same-name recreation do not revive descendants', () => {
  using db = new Database(':memory:');
  const { baseline, prepare } = fixture([{ path: 'dir', mode: directoryMode, object: null, size: 0 },
    directory('dir/sub', '2'), file('dir/sub/old'), file('outside')]);
  initializeVersionBaseline(db, baseline, goalId);
  const original = revisionTree(db, baseline, baseline.tree, goalId);
  insertRevision(db, prepare('hydrated', new Map(original).set('dir', directory('dir', '1')), baseline.tree, original));
  expect(revisionChanges(db, baseline, baseline.tree, 'hydrated', goalId)).toEqual([]);
  insertRevision(db, prepare('as-file', new Map([['dir', file('dir')], ['outside', original.get('outside')!]]), baseline.tree, original));
  const replaced = revisionTree(db, baseline, 'as-file', goalId);
  expect(revisionEntry(db, baseline, 'as-file', 'dir/sub/old', goalId)).toBeUndefined();
  expect(revisionChildren(db, baseline, 'as-file', 'dir', goalId)).toEqual([]);
  const rebuilt = new Map(replaced);
  rebuilt.set('dir', directory('dir', '3'));
  rebuilt.set('dir/new', file('dir/new'));
  insertRevision(db, prepare('rebuilt', rebuilt, 'as-file', replaced));
  expect(revisionChildren(db, baseline, 'rebuilt', '', goalId).map(entry => entry.path)).toEqual(['dir', 'outside']);
  expect(revisionChildren(db, baseline, 'rebuilt', 'dir', goalId).map(entry => entry.path)).toEqual(['dir/new']);
  expect(revisionEntry(db, baseline, 'rebuilt', 'dir/sub/old', goalId)).toBeUndefined();
  expect(revisionEntry(db, baseline, baseline.tree, 'dir/sub/old', goalId)?.object).toBe(original.get('dir/sub/old')!.object);
  expect(revisionChanges(db, baseline, baseline.tree, 'rebuilt', goalId, ['dir/sub/old']).map(row => [row.path, row.after?.mode])).toEqual([
    ['dir', directoryMode], ['dir/sub', undefined], ['dir/sub/old', undefined],
  ]);
});

test('directory identity replacement retains only children present in the new image', () => {
  using db = new Database(':memory:');
  const child = file('dir/keep');
  const { baseline, prepare } = fixture([directory('dir', 'old'), child, file('dir/remove')]);
  initializeVersionBaseline(db, baseline, goalId);
  const before = revisionTree(db, baseline, baseline.tree, goalId);
  const after = new Map([['dir', directory('dir', 'new')], [child.path, child]]);
  insertRevision(db, prepare('replace', after, baseline.tree, before));
  expect(revisionChildren(db, baseline, 'replace', 'dir', goalId)).toEqual([child]);
  expect(revisionEntry(db, baseline, 'replace', child.path, goalId)).toEqual(child);
  expect(revisionEntry(db, baseline, 'replace', 'dir/remove', goalId)).toBeUndefined();
  expect(revisionTree(db, baseline, 'replace', goalId)).toEqual(after);
});

test('dense and scoped diffs preserve exact rename and directory replacement evidence', () => {
  using db = new Database(':memory:');
  const roots: TreeEntry[] = [{ path: 'pkg', mode: directoryMode, object: null, size: 0 },
    file('pkg/gone'), file('pkg-backup'), file('Case.txt'), file('stable.txt')];
  const bulk = Array.from({ length: 320 }, (_, index) => file(`bulk${String(index).padStart(3, '0')}`));
  const { baseline, prepare } = fixture([...roots, ...bulk]);
  initializeVersionBaseline(db, baseline, goalId);
  const initial = revisionTree(db, baseline, baseline.tree, goalId);
  const removed = new Map(initial);
  for (const path of ['pkg', 'pkg/gone', 'Case.txt']) removed.delete(path);
  insertRevision(db, prepare('removed', removed, baseline.tree, initial));

  const latest = new Map(removed);
  const added = [directory('pkg', 'recreated'), file('pkg/new'), { ...file('case.txt'), fileId: 'renamed' }];
  for (const entry of added) latest.set(entry.path, entry);
  latest.set('pkg-backup', file('pkg-backup', 'outside requested scope'));
  for (const { path } of bulk) latest.set(path, file(path, 'bulk update'));
  insertRevision(db, prepare('latest', latest, 'removed', removed));

  const scopedPaths = ['pkg', 'Case.txt', 'case.txt'];
  const expected = ['Case.txt', 'case.txt', 'pkg', 'pkg/gone', 'pkg/new'].map(path =>
    ({ path, before: initial.get(path) ?? null, after: latest.get(path) ?? null }));
  const dense = revisionChanges(db, baseline, baseline.tree, 'latest', goalId);
  expect(dense).toHaveLength(expected.length + bulk.length + 1);
  expect(dense.filter(delta => expected.some(item => item.path === delta.path))).toEqual(expected);
  expect(revisionChanges(db, baseline, baseline.tree, 'latest', goalId, scopedPaths)).toEqual(expected);
  expect(revisionEntry(db, baseline, baseline.tree, 'pkg/gone', goalId)).toEqual(initial.get('pkg/gone'));
  expect(revisionChildren(db, baseline, 'latest', 'pkg', goalId)).toEqual([latest.get('pkg/new')!]);
});

test('scoped directory history distinguishes hydration from retirement independently of audit logs', () => {
  using db = new Database(':memory:');
  const originalDirectory = { path: 'dir', mode: directoryMode, object: null, size: 0 };
  const member = file('dir/member');
  const bulk = Array.from({ length: 96 }, (_, i) => file(`other-${String(i).padStart(2, '0')}`));
  const { baseline, binding, prepare } = fixture([originalDirectory, member, ...bulk]);
  initializeVersionBaseline(db, baseline, goalId);
  const initial = revisionTree(db, baseline, baseline.tree, goalId);
  const retired = new Map(initial);
  retired.delete(originalDirectory.path);
  retired.delete(member.path);
  insertRevision(db, prepare('retired', retired, baseline.tree, initial));

  const knownDirectory = directory(originalDirectory.path, 'known-id');
  const edited = file(member.path, 'edited');
  const latest = new Map(initial).set(knownDirectory.path, knownDirectory).set(edited.path, edited);
  for (const { path } of bulk) latest.set(path, file(path, 'unrelated rewrite'));
  insertRevision(db, prepare('hydrated', latest, baseline.tree, initial));
  insertRevision(db, prepare('recreated', latest, 'retired', retired));

  for (const revision of ['hydrated', 'recreated']) {
    db.run(`UPDATE workspace_version_entries SET body=body||' ' WHERE goal_id=? AND revision=? AND path=?`,
      [goalId, revision, bulk[41]!.path]);
  }
  const childChange = { path: member.path, before: member, after: edited };
  const recreation = [{ path: originalDirectory.path, before: originalDirectory, after: knownDirectory }, childChange];
  expect(revisionChanges(db, baseline, baseline.tree, 'hydrated', goalId, [member.path])).toEqual([childChange]);
  expect(revisionChanges(db, baseline, baseline.tree, 'recreated', goalId, [member.path])).toEqual(recreation);
  expect(() => versionChangesSince(db, binding, baseline.tree, 'hydrated', 1)).toThrow('path row digest differs');
  db.run(`UPDATE workspace_version_entries SET body=body||' ' WHERE goal_id=? AND revision=? AND path=?`,
    [goalId, 'retired', originalDirectory.path]);
  expect(revisionChanges(db, baseline, baseline.tree, 'recreated', goalId, [member.path])).toEqual(recreation);
  expect(() => versionChangesSince(db, binding, baseline.tree, 'retired', 1)).toThrow('path row digest differs');
});

test('a current reader cannot use an unregistered baseline, unverifiable parent, or legacy overlay', () => {
  using db = new Database(':memory:');
  const original = file('a');
  const { baseline, prepare } = fixture([original]);
  const before = overlayTree(baseline.entries, []);
  const after = new Map([['a', file('a', 'new')]]);
  saveLegacyRevision(db, baseline, 'archived', after);
  expect(legacyRevisionTree(db, baseline, 'archived')).toEqual(after);
  expect(() => revisionTree(db, baseline, baseline.tree, goalId)).toThrow('UNKNOWN_REVISION');
  initializeVersionBaseline(db, baseline, goalId);
  expect(() => revisionTree(db, baseline, 'archived', goalId)).toThrow('UNKNOWN_REVISION');
  expect(() => insertRevision(db, prepare('bad-parent', after, 'archived', before))).toThrow('UNKNOWN_REVISION');
  expect(() => insertRevision(db, prepare('bad-image', after, baseline.tree, after))).toThrow('prepared parent image differs');
  const authentic = prepare('forged', after, baseline.tree, before);
  const forged = { ...authentic, ref: { ...authentic.ref, tree: '0'.repeat(64) } };
  expect(() => insertRevision(db, forged)).toThrow('version body was not prepared by the canonical encoder');
  expect(() => revisionTree(db, { ...baseline, rootIdentity: 'other-root' }, baseline.tree, goalId)).toThrow('UNKNOWN_REVISION');
  expect(() => revisionTree(db, baseline, baseline.tree, 'another-goal')).toThrow('UNKNOWN_REVISION');
  insertRevision(db, prepareVersionStart(baseline, 'certified', legacyRevisionTree(db, baseline, 'archived'), goalId, { kind: 'legacy', id: 'archived' }));
  expect(revisionTree(db, baseline, 'certified', goalId).get('a')).toEqual(after.get('a'));
});

test('valid pages cannot be transplanted between revisions or goals, and missing roots cannot fall back to logs', () => {
  using db = new Database(':memory:');
  const otherGoal = 'another-goal';
  const { baseline, prepare } = fixture([file('a'), file('b')]);
  initializeVersionBaseline(db, baseline, goalId);
  initializeVersionBaseline(db, baseline, otherGoal);
  const before = revisionTree(db, baseline, baseline.tree, goalId);
  const after = new Map(before).set('a', file('a', 'new'));
  for (const revision of ['next', 'sibling']) insertRevision(db, prepare(revision, after, baseline.tree, before));
  const sibling = versionRoot(db, goalId, 'sibling');
  const other = versionRoot(db, otherGoal, baseline.tree);

  db.run('UPDATE workspace_version_roots SET mapping=?,seal=? WHERE goal_id=? AND revision=?',
    [sibling.mapping, sibling.rootSeal, goalId, 'next']);
  expect(() => revisionEntry(db, baseline, 'next', 'a', goalId)).toThrow('page root binding differs');
  expect(revisionTree(db, baseline, 'sibling', goalId)).toEqual(after);

  db.run('UPDATE workspace_version_roots SET mapping=?,seal=? WHERE goal_id=? AND revision=?',
    [other.mapping, other.rootSeal, goalId, baseline.tree]);
  expect(() => revisionTree(db, baseline, baseline.tree, goalId)).toThrow('page root binding differs');
  expect(() => revisionEntry(db, baseline, 'sibling', 'a', goalId)).toThrow('page root binding differs');
  expect(revisionTree(db, baseline, baseline.tree, otherGoal)).toEqual(before);

  db.run('DELETE FROM workspace_version_roots WHERE goal_id=? AND revision=?', [otherGoal, baseline.tree]);
  expect(() => revisionTree(db, baseline, baseline.tree, otherGoal)).toThrow('missing immutable page root');
});

test('compact Git stages protect shared pages, reject changed retries and remain independently collectible', () => {
  using db = new Database(':memory:');
  const original = file('shared'), next = file('shared', 'changed');
  const baseline = { ...fixture([original]).baseline, gitBaseline: { version: 1 as const } };
  const first = stageVersionBaseline(db, baseline, goalId);
  const second = stageVersionBaseline(db, baseline, 'other');
  expect(first.root!.mapping).toBe(second.root!.mapping);
  expect(first.root!.seal).not.toBe(second.root!.seal);
  expect(stageVersionBaseline(db, baseline, goalId)).toEqual(first);
  expect(() => stageVersionBaseline(db, { ...baseline, entries: [next] }, goalId)).toThrow('REVISION_REUSED');
  const confirm = db.transaction((receipt: RevisionReference) => confirmVersionBaseline(db, baseline, goalId, receipt));
  expect(() => confirm.immediate({ ...first, root: second.root })).toThrow('missing authenticated stage receipt');
  discardStagedRevision(db, baseline.tree, 'other');
  expect(() => db.run('DELETE FROM workspace_merkle_pages WHERE digest=?', [first.root!.mapping])).toThrow(/sealed/i);
  const staged = new Set<string>();
  visitVersionObjects(db, object => staged.add(object));
  expect(staged).toEqual(new Set([original.object!]));
  confirm.immediate(first);
  expect(() => stageVersionBaseline(db, { ...baseline, entries: [next] }, goalId)).toThrow('REVISION_REUSED');
  expect(revisionEntry(db, baseline, baseline.tree, original.path, goalId)).toEqual(original);
  const inherited = new Map([[original.path, original]]);
  const origins = new Map([['retired', 'private-id']]);
  setBaselineIdentities(inherited, origins);
  const source = { kind: 'fork', id: 'independent' };
  insertRevision(db, prepareVersionStart(baseline, 'branch', inherited, goalId, source));
  expect(baselineIdentities(revisionTree(db, baseline, 'branch', goalId))).toEqual(origins);
  expect(() => insertRevision(db, prepareVersionStart(baseline, 'branch', new Map(inherited), goalId, source))).toThrow('REVISION_REUSED');
  expect(db.query('SELECT path FROM workspace_version_entries').all()).toEqual([]);
  const sources: string[] = [];
  visitVersionSources(db, baseline, goalId, 'branch', (_, source) => { sources.push(source.id); return true; });
  expect(sources).toEqual(['independent']);
});

test('a scoped candidate cannot stage against a different authenticated parent with the same revision and entries', () => {
  using original = new Database(':memory:');
  using replaced = new Database(':memory:');
  const initial = file('a'), prior = file('a', 'prior');
  const { baseline } = fixture([initial]);
  const before = new Map([[initial.path, initial]]), after = new Map([[prior.path, prior]]);
  for (const [db, source] of [[original, 'observed source'], [replaced, 'different source']] as const) {
    initializeVersionBaseline(db, baseline, goalId);
    insertRevision(db, prepareRevision(baseline, 'parent', after,
      { goalId, parent: baseline.tree, before, source: { kind: 'fixture', id: source } }));
  }
  expect(revisionTree(replaced, baseline, 'parent', goalId)).toEqual(after);
  const candidate = prepareRevisionDelta(original, baseline, 'child', [{ path: prior.path, before: prior, after: file('a', 'child') }],
    { goalId, parent: 'parent', source: { kind: 'fixture', id: 'child' } });
  expect(() => insertRevision(replaced, candidate)).toThrow('prepared parent image differs');
  expect(() => revisionEntry(replaced, baseline, 'child', prior.path, goalId)).toThrow('UNKNOWN_REVISION');
  insertRevision(original, candidate);
  expect(revisionEntry(original, baseline, 'child', prior.path, goalId)).toEqual(file('a', 'child'));
});

test('a confirmation receipt cannot publish a restaged chain with a different parent result', () => {
  using db = new Database(':memory:');
  const x = file('x', 'original'), firstX = file('x', 'first pending'), secondX = file('x', 'replacement'), y = file('y');
  const { baseline } = fixture([x]);
  initializeVersionBaseline(db, baseline, goalId);
  const signal = new AbortController().signal;
  function stageParent(after: TreeEntry) {
    const prepared = prepareRevisionDelta(db, baseline, 'parent', [{ path: x.path, before: x, after }],
      { goalId, parent: baseline.tree, source: { kind: 'fixture', id: 'same-parent-operation' } });
    return stageRevision(db, prepared, signal, () => {});
  }
  function stageChild() {
    const prepared = prepareRevisionDelta(db, baseline, 'child', [{ path: y.path, before: null, after: y }],
      { goalId, parent: 'parent', source: { kind: 'fixture', id: 'same-child-operation' } });
    return stageRevision(db, prepared, signal, () => {});
  }
  stageParent(firstX);
  const first = stageChild();
  discardStagedRevision(db, 'child', goalId);
  discardStagedRevision(db, 'parent', goalId);
  const parent = stageParent(secondX);
  const second = stageChild();
  const confirm = db.transaction((child: RevisionReference) => {
    confirmStagedRevision(db, parent);
    confirmStagedRevision(db, child);
  });

  expect(() => confirm.immediate(first)).toThrow('missing authenticated stage receipt');
  for (const revision of ['parent', 'child']) expect(() => revisionTree(db, baseline, revision, goalId)).toThrow('UNKNOWN_REVISION');
  confirm.immediate(second);
  expect(revisionTree(db, baseline, 'child', goalId)).toEqual(new Map([[x.path, secondX], [y.path, y]]));
  expect(() => confirm.immediate(first)).toThrow('REVISION_REUSED');
  confirm.immediate(second);
  expect(revisionEntry(db, baseline, 'child', x.path, goalId)).toEqual(secondX);
});

test('a sealed staged root survives rollback without becoming visible or accepting a different source', () => {
  using temp = tempReplay();
  const control = join(temp.root, 'versions.db');
  const { baseline, prepare } = fixture([]);
  const target = new Map(Array.from({ length: 70 }, (_, i) => {
    const entry = file(`f${String(i).padStart(4, '0')}`);
    return [entry.path, entry] as const;
  }));
  const prepared = prepare('candidate', target, baseline.tree, new Map());
  let receipt: RevisionReference;
  {
    using db = new Database(control, { create: true });
    initializeVersionBaseline(db, baseline, goalId);
    receipt = stageRevision(db, prepared, new AbortController().signal, () => {});
    expect(() => db.exec(`DELETE FROM workspace_version_entries WHERE revision='candidate' AND position=0`)).toThrow('sealed version stage');
    const reject = { ...receipt, source: { kind: 'fixture', id: 'another-operation' } };
    expect(() => db.transaction(() => confirmStagedRevision(db, reject)).immediate()).toThrow(/AUDIT_UNKNOWN/);
    expect(() => db.transaction(() => {
      confirmStagedRevision(db, receipt);
      expect(revisionTree(db, baseline, 'candidate', goalId)).toEqual(target);
      throw new Error('control rolled back');
    }).immediate()).toThrow('control rolled back');
    expect(() => revisionTree(db, baseline, 'candidate', goalId)).toThrow('UNKNOWN_REVISION');
  }
  {
    using db = new Database(control, { readwrite: true });
    expect(() => revisionTree(db, baseline, 'candidate', goalId)).toThrow('UNKNOWN_REVISION');
    expect(revisionChildren(db, baseline, baseline.tree, '', goalId)).toEqual([]);
    db.transaction(() => confirmStagedRevision(db, receipt)).immediate();
    expect(revisionTree(db, baseline, 'candidate', goalId)).toEqual(target);
  }
});

test('Unicode paths and exact lineage distinguish A → B → A from no work', () => {
  using db = new Database(':memory:');
  const supplementary = '\u{10000}.txt', bmp = '\uE000.txt';
  const { baseline, binding, prepare } = fixture([file(bmp), file(supplementary)]);
  initializeVersionBaseline(db, baseline, goalId);
  const a = overlayTree(baseline.entries, []);
  const b = new Map(a).set(bmp, { ...file(bmp, 'edited'), baseFileId: '20' }).set(supplementary, file(supplementary, 'second'));
  setBaselineIdentities(b, new Map([[bmp, '20']]));
  insertRevision(db, prepare('step-B', b, baseline.tree, a));
  const revived = prepareRevision(baseline, 'step-A', a, { goalId, parent: 'step-B', before: b,
    source: { kind: 'fixture', id: 'restore' }, exactOrigins: true });
  insertRevision(db, revived);
  expect(revisionChildren(db, baseline, 'step-B', '', goalId)).toEqual([b.get(supplementary)!, b.get(bmp)!]);
  expect(baselineIdentities(revisionTree(db, baseline, 'step-B', goalId))?.get(bmp)).toBe('20');
  const restored = revisionTree(db, baseline, 'step-A', goalId);
  expect(baselineIdentities(restored)).toBeUndefined();
  expect(restored).toEqual(a);
  expect(revisionChanges(db, baseline, baseline.tree, 'step-A', goalId)).toEqual([]);
  expect(versionChangesSince(db, binding, baseline.tree, 'step-A', 2)).toEqual([supplementary, bmp]);
  expect(() => versionChangesSince(db, binding, baseline.tree, 'step-A', 0)).toThrow('AUDIT_UNKNOWN');
  expect(() => versionChangesSince(db, binding, 'step-A', 'step-B')).toThrow('AUDIT_UNKNOWN');
  expect(() => insertRevision(db, prepare('step-A', a, baseline.tree, a))).toThrow('REVISION_REUSED');
});

test('paired scoped writes preserve distinct parent content and origins across a directory reset', () => {
  using db = new Database(':memory:');
  const root = 'dir', kept = `${root}/\u{10000}.txt`, removed = `${root}/old`, updated = `${root}/\uE000.txt`;
  const added = `${root}/café.txt`, retiredOrigin = `${root}/absent`, outside = 'outside';
  const { baseline, prepare } = fixture([directory(root, 'old-directory'), file(kept), file(removed), file(updated), file(outside)]);
  initializeVersionBaseline(db, baseline, goalId);
  const physical = revisionTree(db, baseline, baseline.tree, goalId);
  const shared = new Map(physical).set(kept, { ...file(kept, 'shared child'), baseFileId: '31' }).set(outside, file(outside, 'shared only'));
  const priorOrigins = new Map([[kept, '31'], [retiredOrigin, '32']]);
  setBaselineIdentities(shared, priorOrigins);
  insertRevision(db, prepare('shared-parent', shared, baseline.tree, physical));

  const nextDirectory = directory(root, 'new-directory');
  const nextFile = { ...file(updated, 'updated in both images'), baseFileId: '41' };
  const newChild = file(added);
  const origins = new Map([[updated, '41']]);
  function target(revision: string, parent: string, before: Tree, exactOrigins?: true) {
    const after = new Map(before);
    after.delete(removed);
    after.set(root, nextDirectory).set(updated, nextFile).set(added, newChild);
    setBaselineIdentities(after, exactOrigins ? origins : new Map([...(baselineIdentities(before) ?? []), ...origins]));
    const files = [removed, root, updated, added].map(path =>
      ({ path, before: before.get(path) ?? null, after: after.get(path) ?? null }));
    return { after, input: { revision, files, origins, parent: { goalId, parent, exactOrigins, source: { kind: 'fixture', id: revision } } } };
  }

  const real = target('physical-next', baseline.tree, physical);
  const main = target('shared-next', 'shared-parent', shared, true);
  const pair = prepareRevisionDeltas(db, baseline, real.input, main.input);
  for (const [index, next] of [real, main].entries()) {
    const { revision, parent } = next.input;
    const before = index === 0 ? physical : shared;
    insertRevision(db, pair[index]!);
    const replayed = revisionTree(db, baseline, revision, goalId);
    expect(replayed).toEqual(next.after);
    expect(baselineIdentities(replayed)).toEqual(baselineIdentities(next.after));
    expect(revisionChildren(db, baseline, revision, root, goalId).map(entry => entry.path)).toEqual([added, kept, updated]);
    expect(revisionEntry(db, baseline, revision, kept, goalId)).toEqual(before.get(kept));
    expect(revisionEntry(db, baseline, revision, removed, goalId)).toBeUndefined();
    expect(revisionEntry(db, baseline, parent.parent, removed, goalId)).toEqual(before.get(removed));
  }
  expect(baselineIdentities(revisionTree(db, baseline, 'shared-parent', goalId))).toEqual(priorOrigins);
});

test.each(['same', 'distinct'] as const)('equal prepared images keep separate revision IDs and sources with %s parents', kind => {
  using db = new Database(':memory:');
  const { baseline, prepare } = fixture([file('a')]);
  initializeVersionBaseline(db, baseline, goalId);
  const initial = revisionTree(db, baseline, baseline.tree, goalId);
  const before = { ...initial.get('a')!, baseFileId: '20' };
  const parent = new Map(initial).set('a', before);
  const origins = new Map([['a', '20'], ['retired', '19']]);
  setBaselineIdentities(parent, origins);
  insertRevision(db, prepare('parent-a', parent, baseline.tree, initial));
  if (kind === 'distinct') insertRevision(db, prepare('parent-b', parent, baseline.tree, initial));
  const after = { ...file('a', 'new image'), baseFileId: '20' };
  const tree = new Map(parent).set('a', after);
  const files = [{ path: 'a', before, after }];
  const first = { revision: 'first', files, parent: { goalId, parent: 'parent-a', source: { kind: 'real', id: 'physical' } } };
  const second = { revision: 'second', files, parent: { goalId, parent: kind === 'same' ? 'parent-a' : 'parent-b',
    source: { kind: 'external', id: 'shared' } } };
  expect(() => prepareRevisionDelta(db, baseline, 'stale', [{ path: 'a', before: { ...before, mode: 0o100755 }, after }], first.parent))
    .toThrow('STALE_REAL_INPUT');
  const pair = prepareRevisionDeltas(db, baseline, first, second);
  const roots = [first, second].map(({ revision, parent }, index) => {
    insertRevision(db, pair[index]!);
    const replayed = revisionTree(db, baseline, revision, goalId);
    expect(replayed).toEqual(tree);
    expect(baselineIdentities(replayed)).toEqual(origins);
    const root = versionRoot(db, goalId, revision);
    expect(root.parentRootSeal).toBe(versionRoot(db, goalId, parent.parent).rootSeal);
    const reuse = prepareRevisionDelta(db, baseline, revision, files, { ...parent, source: { kind: parent.source.kind, id: 'different-source' } });
    expect(() => insertRevision(db, reuse)).toThrow('REVISION_REUSED');
    return root;
  });
  expect(roots[0]!.mapping).toBe(roots[1]!.mapping);
  expect(roots[0]!.rootSeal).not.toBe(roots[1]!.rootSeal);
});

test.skipIf(process.platform !== 'win32')('retired casing and origin-only changes do not hide the live Windows spelling', () => {
  using db = new Database(':memory:');
  const { baseline, prepare } = fixture([directory('D', 'directory'), file('D/file', 'contents')]);
  initializeVersionBaseline(db, baseline, goalId);
  const before = revisionTree(db, baseline, baseline.tree, goalId);
  const dir = directory('d', 'directory'), child = file('d/file', 'contents');
  const renamed = new Map([['d', dir], ['d/file', child]]);
  setBaselineIdentities(renamed, new Map([['D', 'old-id']]));
  insertRevision(db, prepare('renamed', renamed, baseline.tree, before));
  const clear = prepareRevisionDelta(db, baseline, 'cleared', [], {
    goalId, parent: 'renamed', exactOrigins: true, source: { kind: 'fixture', id: 'clear-origins' },
  });
  insertRevision(db, clear);

  function assertReaders(revision: string, origin?: string) {
    expect(revisionEntry(db, baseline, revision, 'd', goalId)).toEqual(dir);
    expect(revisionEntry(db, baseline, revision, 'd/file', goalId)).toEqual(child);
    const batch = revisionEntries(db, baseline, revision, ['D', 'd', 'd/file'], goalId, true);
    expect(batch.get('d')).toEqual(dir);
    expect(batch.get('d/file')).toEqual(child);
    expect(baselineIdentities(batch)?.get('D')).toBe(origin);
    expect(revisionChildren(db, baseline, revision, '', goalId)).toEqual([dir]);
    expect(revisionChildren(db, baseline, revision, 'd', goalId)).toEqual([child]);
    const replayed = revisionTree(db, baseline, revision, goalId);
    expect(replayed).toEqual(renamed);
    expect(baselineIdentities(replayed)?.get('D')).toBe(origin);
  }

  assertReaders('cleared');
  assertReaders('renamed', 'old-id');
  expect(revisionEntry(db, baseline, baseline.tree, 'd/file', goalId)).toEqual(before.get('D/file'));
});

test('GC traversal retains historical, staged and pinned objects across shared roots', () => {
  using db = new Database(':memory:');
  const original = file('a'), landed = file('a', 'landed'), pending = file('a', 'pending');
  const { baseline, prepare } = fixture([original]);
  initializeVersionBaseline(db, baseline, goalId);
  const initial = revisionTree(db, baseline, baseline.tree, goalId);
  const next = new Map([['a', landed]]);
  insertRevision(db, prepare('landed', next, baseline.tree, initial));
  insertRevision(db, prepare('restored', initial, 'landed', next));
  const token = acquireVersionPin(db, baseline, goalId, 'landed', { purpose: 'archive', range: ['a'] });
  stageRevision(db, prepare('pending', new Map([['a', pending]]), 'restored', initial), new AbortController().signal, () => {});
  const marked = new Set<string>();
  visitVersionObjects(db, object => marked.add(object));
  expect(marked).toEqual(new Set([original.object!, landed.object!, pending.object!]));
  expect(clearStoppedVersionPins(db)).toBe(0);
  expect(versionPins(db).map(pin => [pin.token, pin.revision, pin.range])).toEqual([[token, 'landed', '["a"]']]);
  releaseVersionPin(db, token);
  expect(versionPins(db)).toEqual([]);
});

test('reads and scoped writes use the mapping, but an audit interval still verifies the original changes', () => {
  using db = new Database(':memory:');
  const original = file('a'), first = file('a', 'first edit'), second = file('a', 'second edit');
  const { baseline, binding, prepare } = fixture([original]);
  initializeVersionBaseline(db, baseline, goalId);
  const before = new Map([[original.path, original]]);
  const after = new Map([[first.path, first]]);
  insertRevision(db, prepare('first', after, baseline.tree, before));
  db.run(`UPDATE workspace_version_entries SET body=body||' ' WHERE goal_id=? AND revision=? AND path=?`, [goalId, 'first', first.path]);

  expect(revisionEntry(db, baseline, 'first', first.path, goalId)).toEqual(first);
  expect(revisionTree(db, baseline, 'first', goalId)).toEqual(after);
  expect(revisionChanges(db, baseline, baseline.tree, 'first', goalId)).toEqual([{ path: first.path, before: original, after: first }]);
  insertRevision(db, prepareRevisionDelta(db, baseline, 'second', [{ path: first.path, before: first, after: second }], {
    goalId, parent: 'first', source: { kind: 'fixture', id: 'second' },
  }));
  expect(revisionChildren(db, baseline, 'second', '', goalId)).toEqual([second]);
  expect(versionChangesSince(db, binding, 'first', 'second', 1)).toEqual([first.path]);
  expect(() => versionChangesSince(db, binding, baseline.tree, 'second', 2)).toThrow('path row digest differs');

  db.run(`UPDATE workspace_versions SET source=? WHERE goal_id=? AND revision=?`,
    [JSON.stringify({ kind: 'fixture', id: 'tampered' }), goalId, 'first']);
  expect(() => revisionEntry(db, baseline, 'second', first.path, goalId)).toThrow(/AUDIT_UNKNOWN.*first/);
  db.run('DELETE FROM workspace_versions WHERE goal_id=? AND revision=?', [goalId, 'first']);
  expect(() => revisionTree(db, baseline, 'second', goalId)).toThrow(/UNKNOWN_REVISION.*first/);
});
