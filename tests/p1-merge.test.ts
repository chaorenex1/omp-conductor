import { expect, test } from 'bun:test';
import { digest } from '../src/baseline/baseline-git.ts';
import { describeDelta, diffSpans, fragmentPrerequisites, overlayTree, portableDelta, proveReplay, provenSpans, treeDeltas, type FileDelta,
  type Fragment, type Tree, type TreeEntry } from '../src/collaboration/contribution-replay.ts';
import { mergeBranchTrees, mergeTrees, rebaseDrafts } from '../src/collaboration/merge.ts';

function fixture() {
  const stored = new Map<string, Buffer>();
  const objects = {
    read(entry: TreeEntry) { return stored.get(entry.object!)!; },
    write(bytes: Buffer) { const id = digest(bytes); stored.set(id, bytes); return id; },
  };
  const file = (path: string, fileId: string | undefined, content: string | Buffer, revision = '1'): TreeEntry => {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    return { path, fileId, revision, mode: 0o100644, size: bytes.length, object: objects.write(bytes) };
  };
  const dir = (path: string, fileId: string): TreeEntry => ({ path, fileId, mode: 0o040000, size: 0, object: null });
  const tree = (...entries: TreeEntry[]) => overlayTree(entries, []);
  const bytes = (state: Tree, path = 'x') => objects.read(state.get(path)!);
  const add = (history: Fragment[], id: string, before: Tree, after: Tree, deltas: FileDelta[] = treeDeltas(before, after)) => {
    const fragment: Fragment = { id, attemptId: `${id}-attempt`, member: id, ticketId: `${id}-ticket`, callId: id,
      files: deltas.map(file => describeDelta(file, objects)), revision: 1, specRev: 1, seq: history.length + 1, status: 'eligible', prerequisites: [] };
    fragment.prerequisites = fragmentPrerequisites(history, fragment);
    history.push(fragment);
    return fragment;
  };
  return { objects, file, dir, tree, bytes, add };
}

test('virtual merges preserve disjoint byte changes and reject a replaced identity without author history', () => {
  const { objects, file, tree, bytes } = fixture();
  const base = tree(file('x', '2', 'left=0; right=0'));
  const ours = tree(file('x', '2', 'left=1; right=0'));
  const theirs = tree(file('x', '2', 'left=0; right=2'));
  const merged = mergeBranchTrees(base, ours, theirs, objects);
  expect(bytes(merged.tree).toString()).toBe('left=1; right=2');
  const replaced = tree(file('x', '3', 'left=0; right=0'));
  const refused = mergeBranchTrees(base, ours, replaced, objects);
  expect(refused.files).toEqual([]);
  expect(refused.conflicts).toMatchObject([{ path: 'x', kind: 'identity', theirs: { fileId: '3' } }]);
});

for (const physicalPaths of [false, true]) test(`${physicalPaths ? 'physical' : 'virtual'} merges share fresh directories and keep target identities at every depth`, () => {
  const { objects, dir, file, tree, bytes } = fixture();
  const base = tree();
  const ours = tree(dir('d/sub', '3'), dir('d', '2'), file('d/sub/a', '4', 'ours'));
  const theirs = tree(dir('d', '5'), dir('d/sub', '6'), file('d/sub/b', '7', 'theirs'));
  const merged = mergeBranchTrees(base, ours, theirs, objects, { physicalPaths });
  expect(merged.conflicts).toEqual([]);
  expect(merged.files.map(row => row.path)).toEqual(['d/sub/a']);
  expect(merged.tree.get('d')?.fileId).toBe('5');
  expect(merged.tree.get('d/sub')?.fileId).toBe('6');
  expect(bytes(merged.tree, 'd/sub/a').toString()).toBe('ours');
  expect(bytes(merged.tree, 'd/sub/b').toString()).toBe('theirs');
  expect(ours.get('d/sub')?.fileId).toBe('3');
  expect(mergeTrees(base, ours, theirs, objects).conflicts[0]?.kind).toBe('occupied');
});

for (const physicalPaths of [false, true]) test(`${physicalPaths ? 'physical' : 'virtual'} directory joins reject file collisions, replacements and moves`, () => {
  const { objects, dir, file, tree } = fixture();
  const ours = tree(dir('d', '2'), file('d/x', '3', 'same'), file('d/y', '4', 'independent'));
  const theirs = tree(dir('d', '5'), file('d/x', '6', 'same'));
  const collision = mergeBranchTrees(tree(), ours, theirs, objects, { physicalPaths });
  expect(collision.files).toEqual([]);
  expect(collision.conflicts).toMatchObject([{ path: 'd/x', kind: 'occupied' }]);
  for (const [base, left, right] of [
    [tree(), tree(dir('d', '2')), tree(file('d', '5', 'file'))],
    [tree(dir('d', '1')), tree(dir('d', '2')), tree(dir('d', '5'))],
    [tree(dir('old', '2')), tree(dir('d', '2')), tree(dir('old', '2'), dir('d', '5'))],
    [tree(), tree(dir('d', '2')), tree(dir('other', '2'), dir('d', '5'))],
  ] as const) {
    for (const result of [mergeBranchTrees(base, left, right, objects, { physicalPaths }),
      mergeBranchTrees(base, right, left, objects, { physicalPaths })]) {
      expect(result.files).toEqual([]);
      expect(result.conflicts[0]?.kind).toBe('occupied');
    }
  }
});

test('physical merge compares in-place edits only when no contradictory identity is supplied', () => {
  const { objects, file, tree, bytes } = fixture();
  const base = tree(file('x', '2', 'left=0; right=0'));
  const ours = tree(file('x', '2', 'left=1; right=0'));
  const disk = tree(file('x', undefined, 'left=0; right=2'));
  const merged = mergeBranchTrees(base, ours, disk, objects, { physicalPaths: true });
  expect(bytes(merged.tree).toString()).toBe('left=1; right=2');
  const replacement = tree(file('x', '3', 'left=0; right=2'));
  expect(mergeBranchTrees(base, ours, replacement, objects, { physicalPaths: true }).conflicts)
    .toMatchObject([{ kind: 'identity', theirs: { fileId: '3' } }]);
});

test('canonical text merge preserves original UTF-8 and line endings and returns target byte coordinates', () => {
  const { objects, file, tree, bytes } = fixture();
  const base = tree(file('x', '2', '旧稿\r\nsep\r\nbottom=old\r\n'));
  const ours = tree(file('x', '2', '旧稿\r\nsep\r\nbottom=new\r\n'));
  const theirs = tree(file('x', '2', '先前\r\n新增\r\nsep\r\nbottom=old\r\n'));
  const result = mergeTrees(base, ours, theirs, objects);
  const expected = '先前\r\n新增\r\nsep\r\nbottom=new\r\n';
  expect(result.conflicts).toEqual([]);
  expect(bytes(result.tree)).toEqual(Buffer.from(expected));
  const at = Buffer.byteLength('先前\r\n新增\r\nsep\r\nbottom=');
  expect(result.files[0]!.spans).toEqual([{ start: at, end: at + 3, outputStart: at, outputEnd: at + 3 }]);
  const reversed = mergeTrees(base, theirs, ours, objects);
  expect(bytes(reversed.tree)).toEqual(Buffer.from(expected));
  expect(bytes(theirs).toString()).toContain('bottom=old');
});

test('conflicts expose the relevant causal chain, not a later unrelated edit', () => {
  const { objects, add, file, tree, bytes } = fixture();
  const base = tree(file('x', '2', 'head=zero\nanchor\nlast=zero\n'), file('y', '3', 'old y\n'));
  const first = tree(file('x', '2', 'head=one\nanchor\nlast=zero\n'), base.get('y')!);
  const second = tree(file('x', '2', 'head=two\nanchor\nlast=zero\n'), base.get('y')!);
  const theirs = tree(file('x', '2', 'head=two\nanchor\nlast=tail\n'), base.get('y')!);
  const ours = tree(file('x', '2', 'head=own\nanchor\nlast=zero\n'), file('y', '3', 'new y\n'));
  const incoming: Fragment[] = [], local: Fragment[] = [];
  add(incoming, 'A', base, first);
  add(incoming, 'B', first, second);
  add(incoming, 'C', second, theirs);
  add(local, 'D', base, ours);
  const result = mergeTrees(base, ours, theirs, objects, { ours: local, theirs: incoming });
  expect(result.files).toEqual([]);
  expect(bytes(result.tree, 'y').toString()).toBe('old y\n');
  const [conflict] = result.conflicts;
  expect(conflict).toMatchObject({ kind: 'ambiguous', path: 'x', fileId: '2',
    coordinates: [{ ours: { start: 5, end: 9 }, theirs: { start: 5, end: 9, outputEnd: 8 } }] });
  expect(conflict?.contributors.map(author => [author.side, author.id])).toEqual([['ours', 'D'], ['theirs', 'A'], ['theirs', 'B']]);
});

test('a later save with no recorded ranges does not get credit for an earlier conflicting edit', () => {
  const { objects, file, tree, add } = fixture();
  const view = (value: string) => tree(file('x', '2', value));
  const base = view('a=0|b=0'), first = view('a=1|b=0'), remote = view('a=1|b=2'), local = view('a=3|b=0');
  const theirs: Fragment[] = [];
  add(theirs, 'overlap', base, first);
  const opaque = add(theirs, 'unrelated save', first, remote);
  delete opaque.files[0]!.spans;
  const result = mergeTrees(base, local, remote, objects, { theirs });
  expect(result.conflicts[0]?.contributors.map(row => row.id)).toEqual(['overlap']);
});

test('a partially overlapping replacement reports only the provable shared byte range', () => {
  const { objects, file, tree, bytes, add } = fixture();
  const base = tree(file('x', '2', '[0123456789]'));
  const work = tree(file('x', '2', '[01AB456789]'));
  const target = tree(file('x', '2', '[012CDE6789]'));
  const ours: Fragment[] = [], theirs: Fragment[] = [];
  add(ours, 'local', base, work);
  add(theirs, 'incoming', base, target);
  const result = mergeTrees(base, work, target, objects, { ours, theirs });
  const range = { start: 4, end: 5, outputStart: 4, outputEnd: 5 };
  expect(result.conflicts).toMatchObject([{ kind: 'overlap', coordinates: [{ ours: range, theirs: range }],
    contributors: [{ id: 'local', side: 'ours' }, { id: 'incoming', side: 'theirs' }] }]);
  expect(result.files).toEqual([]);
  expect(bytes(result.tree).toString()).toBe('[012CDE6789]');
});

test('atomic failures distinguish binary, competing insertions and repeated alignment', () => {
  const { objects, file, tree } = fixture();
  for (const [seed, local, incoming, kind] of [
    [Buffer.from([0, 1]), Buffer.from([0, 2]), Buffer.from([0, 3]), 'binary'],
    ['a#b', 'aX#b', 'aY#b', 'overlap'],
    ['dup\ndup\nend\n', 'dup\nend\n', 'other\ndup\nend\n', 'ambiguous'],
  ] as const) {
    const base = tree(file('x', '2', seed), file('y', '3', 'keep'));
    const ours = tree(file('x', '2', local), file('y', '3', 'do not apply'));
    const theirs = tree(file('x', '2', incoming), base.get('y')!);
    const result = mergeTrees(base, ours, theirs, objects);
    expect(result.conflicts[0]).toMatchObject({ path: 'x', kind });
    expect(result.tree).toBe(theirs);
    expect(result.files).toEqual([]);
  }
  const base = tree(file('x', '2', Buffer.from([0, 1])));
  const ours = tree(file('x', '2', Buffer.from([0, 2])));
  expect(mergeTrees(base, ours, new Map(ours), objects).files).toEqual([]);
});

test('moving a baseline object uses its journal identity and requires each author at the projected destination', () => {
  const { objects, file, dir, tree, bytes, add } = fixture();
  const original = file('src/x', undefined, 'before\n');
  const entries = [dir('src', '8'), dir('vendor', '9'), original, file('y', '12', 'old\n')];
  const base = tree(...entries);
  const edited = file('src/x', '2', 'edited\n');
  const ours = overlayTree(entries, [{ ...edited, baseFileId: '2' }, file('y', '12', 'new\n')]);
  const theirs = overlayTree(entries, [
    { path: 'src/x', mode: 0, object: null, size: 0, fileId: '2', baseFileId: '2' },
    { ...original, path: 'vendor/x', fileId: '2' },
  ]);
  const history: Fragment[] = [];
  add(history, 'x-author', base, ours, treeDeltas(base, ours).filter(file => file.path === 'src/x'));
  add(history, 'y-author', base, ours, treeDeltas(base, ours).filter(file => file.path === 'y'));
  const denied = mergeTrees(base, ours, theirs, objects, { ours: history, authorize: (fragment, write) =>
    fragment.member === 'y-author' || !write.paths.includes('vendor/x') });
  expect(denied.conflicts[0]).toMatchObject({ kind: 'authority', paths: ['src/x', 'vendor/x'] });
  expect(denied.tree).toBe(theirs);
  expect(denied.files).toEqual([]);
  const permitted = mergeTrees(base, ours, theirs, objects, { ours: history, authorize: () => true });
  expect(permitted.tree.has('src/x')).toBe(false);
  expect(bytes(permitted.tree, 'vendor/x').toString()).toBe('edited\n');
  expect(permitted.provenance.find(write => write.path === 'vendor/x')).toMatchObject({ fromPath: 'src/x', toPath: 'vendor/x', fileId: '2',
    writes: [{ path: 'vendor/x', establishedParentId: '9', beforeParentId: '9', afterParentId: '9' }] });
  const moving = mergeTrees(base, theirs, base, objects);
  expect(moving.files.find(file => file.path === 'src/x')?.before?.fileId).toBe('2');
  const saved = portableDelta(base, moving.tree);
  expect(saved.find(entry => entry.path === 'src/x')).toMatchObject({ mode: 0, fileId: '2' });
  const reopened = overlayTree(entries, saved);
  expect(bytes(mergeTrees(base, ours, reopened, objects).tree, 'vendor/x').toString()).toBe('edited\n');
  const moved: Fragment[] = [];
  add(moved, 'move', base, theirs);
  const proof = proveReplay(base, theirs, moved, new Set(['move']), objects);
  expect(proof.changes.find(entry => entry.path === 'src/x')).toMatchObject({ mode: 0, fileId: '2' });
  const candidate = overlayTree(entries, proof.changes, base);
  expect(bytes(mergeTrees(base, ours, candidate, objects).tree, 'vendor/x').toString()).toBe('edited\n');
  const draft = rebaseDrafts(base, ours, theirs, history, objects, { authorize: () => true });
  expect(draft.conflicts).toEqual([]);
  expect(draft.fragments.map(fragment => [fragment.member, fragment.files[0]?.path])).toEqual([['x-author', 'vendor/x'], ['y-author', 'y']]);
});

test('a proved rename keeps independently selectable byte drafts from both authors', () => {
  const { objects, file, tree, bytes, add } = fixture();
  const base = tree(file('x', '2', 'x=0|y=0'));
  const first = tree(file('x', '2', 'x=1|y=0'));
  const work = tree(file('x', '2', 'x=1|y=2'));
  const target = tree({ ...base.get('x')!, path: 'renamed' });
  const drafts: Fragment[] = [];
  add(drafts, 'first', base, first);
  add(drafts, 'second', first, work);
  const result = rebaseDrafts(base, work, target, drafts, objects, { authorize: () => true });
  expect(result.conflicts).toEqual([]);
  expect(result.fragments.map(fragment => [fragment.files[0]?.path, fragment.files[0]?.spans]))
    .toEqual(drafts.map(fragment => ['renamed', fragment.files[0]?.spans]));
  expect(bytes(result.tree, 'renamed').toString()).toBe('x=1|y=2');
  const selected = proveReplay(target, result.tree, result.fragments, new Set(['second']), objects);
  expect(objects.read(selected.changes[0]!).toString()).toBe('x=0|y=2');
  expect(selected.remainder.map(fragment => fragment.id)).toEqual(['first']);
});

test('directory moves relocate edits and insertions, while recreated directories and divergent moves conflict', () => {
  const { objects, dir, file, tree, bytes } = fixture();
  const base = tree(dir('d', '3'), file('d/x', '2', 'start'));
  const ours = tree(dir('d', '3'), file('d/x', '2', 'local'), file('d/y', '9', 'new child'));
  const theirs = tree(dir('moved', '3'), file('moved/x', '2', 'start'));
  const result = mergeTrees(base, ours, theirs, objects);
  expect(result.conflicts).toEqual([]);
  expect(bytes(result.tree, 'moved/x').toString()).toBe('local');
  expect(bytes(result.tree, 'moved/y').toString()).toBe('new child');
  expect(mergeTrees(base, ours, tree(dir('d', '8'), base.get('d/x')!), objects).conflicts[0]?.kind).toBe('identity');
  expect(mergeTrees(base, theirs, tree(dir('elsewhere', '3'), file('elsewhere/x', '2', 'start')), objects).conflicts[0]?.kind).toBe('move');
  const occupied = tree(base.get('d')!, base.get('d/x')!, dir('moved', '10'));
  expect(mergeTrees(base, theirs, occupied, objects).conflicts[0]?.kind).toBe('occupied');
});

test.skipIf(process.platform !== 'win32')('Windows ordinal names conflict without conflating valid distinct Unicode names', () => {
  const { objects, file, tree, add } = fixture();
  const base = tree();
  const local = tree(file('Ä.txt', '2', 'local'));
  const target = tree(file('ä.txt', '3', 'incoming'));
  const ours: Fragment[] = [], theirs: Fragment[] = [];
  add(ours, 'local', base, local);
  add(theirs, 'incoming', base, target);
  const result = mergeTrees(base, local, target, objects, { ours, theirs });
  expect(result.conflicts).toMatchObject([{ kind: 'occupied', paths: ['Ä.txt', 'ä.txt'],
    contributors: [{ id: 'local', paths: ['Ä.txt'] }, { id: 'incoming', paths: ['ä.txt'] }] }]);

  const otherLocal = tree(file('straße.txt', '4', 'sharp s'), file('\u00e9.txt', '6', 'composed'));
  const otherTarget = tree(file('STRASSE.txt', '5', 'plain double s'), file('e\u0301.txt', '7', 'decomposed'));
  const distinct = mergeTrees(base, otherLocal, otherTarget, objects);
  expect(distinct.conflicts).toEqual([]);
  expect([...distinct.tree.keys()].sort()).toEqual([...otherLocal.keys(), ...otherTarget.keys()].sort());
});

test('independent same-byte creations, delete/recreate versus edit, and missing ancestry do not merge', () => {
  const { objects, dir, file, tree } = fixture();
  for (const [base, ours, theirs] of [
    [tree(), tree(file('x', '2', 'same')), tree(file('x', '3', 'same'))],
    [tree(file('x', '2', 'old')), tree(file('x', '3', 'old')), tree(file('x', '2', 'edit'))],
    [tree(), tree(file('x', '2', 'local')), tree(dir('x', '3'))],
    [tree(file('x', undefined, 'old')), tree(file('x', undefined, 'same')), tree(file('x', undefined, 'same'))],
  ] as const) {
    expect(mergeTrees(base, ours, theirs, objects).files).toEqual([]);
    expect(mergeTrees(base, ours, theirs, objects).conflicts.length).toBeGreaterThan(0);
  }
});

test('the net equivalent 0→1→2 chain retires without replaying 1 and preserves a separate draft author', () => {
  const { objects, file, tree, bytes, add } = fixture();
  const base = tree(file('x', '2', '0'), file('y', '3', 'before'));
  const first = tree(file('x', '2', '1'), base.get('y')!);
  const published = tree(file('x', '2', '2'), base.get('y')!);
  const work = tree(published.get('x')!, file('y', '3', 'still Y'));
  const pending: Fragment[] = [];
  add(pending, 'A', base, first);
  add(pending, 'B', first, published);
  add(pending, 'Y', published, work);
  const writes: string[] = [];
  const result = rebaseDrafts(base, work, published, pending, objects, { authorize: fragment => { writes.push(fragment.id); return true; } });
  expect(result.conflicts).toEqual([]);
  expect(result.equivalent).toEqual(['A', 'B']);
  expect(result.fragments.map(fragment => [fragment.id, fragment.member])).toEqual([['Y', 'Y']]);
  expect(writes).toEqual(['Y']);
  expect(bytes(result.tree, 'y').toString()).toBe('still Y');
  expect(proveReplay(published, result.tree, result.fragments, new Set(['Y']), objects).changes.map(entry => entry.path)).toEqual(['y']);
  expect(rebaseDrafts(base, work, published, pending.slice(0, 1), objects).conflicts[0]?.kind).toBe('replay');
});

test('successive published saves preserve an equivalent insertion at an adjacent replacement boundary', () => {
  const { objects, file, tree, bytes, add } = fixture();
  for (const keepDraft of [false, true]) {
    const tail = keepDraft ? '\nanchor\nremaining=0\n' : '';
    const base = tree(file('x', '2', `ab${tail}`));
    const inserted = tree(file('x', '2', `ab!${tail}`));
    const target = tree(file('x', '2', `ac!${tail}`));
    const work = keepDraft ? tree(file('x', '2', 'ab!\nanchor\nremaining=1\n')) : inserted;
    const incoming: Fragment[] = [], pending: Fragment[] = [];
    add(incoming, 'publish insertion', base, inserted);
    add(incoming, 'publish adjacent edit', inserted, target);
    add(pending, 'duplicate insertion', base, inserted);
    if (keepDraft) add(pending, 'remaining draft', inserted, work);
    const result = rebaseDrafts(base, work, target, pending, objects, { theirs: incoming });
    expect(result.conflicts).toEqual([]);
    expect(result.equivalent).toEqual(['duplicate insertion']);
    expect(result.fragments.map(fragment => fragment.id)).toEqual(keepDraft ? ['remaining draft'] : []);
    expect(bytes(result.tree).toString()).toBe(keepDraft ? 'ac!\nanchor\nremaining=1\n' : 'ac!');
  }
});

test('commuted V0 publication keeps the insertion proof so an equivalent consumer draft retires', () => {
  const { objects, file, tree, bytes, add } = fixture();
  const original = file('x', undefined, 'ab');
  const base = tree(original);
  const view = (text: string) => overlayTree([original], [{ ...file('x', '2', text), baseFileId: '2' }]);
  const privatePrefix = view('private\nab');
  const inserted = view('private\nab!');
  const work = view('private\nac!');
  const source: Fragment[] = [];
  add(source, 'private prepend', base, privatePrefix);
  add(source, 'published insertion', privatePrefix, inserted);
  add(source, 'published replacement', inserted, work);

  const proof = proveReplay(base, work, source, new Set(['published insertion', 'published replacement']), objects,
    { retainSelected: true });
  const target = overlayTree([original], proof.changes, base);
  expect(bytes(target).toString()).toBe('ac!');
  expect(proof.remainder.map(fragment => fragment.id)).toEqual(['private prepend']);

  const theirs = proof.selected!.map(replayed => ({ ...source.find(fragment => fragment.id === replayed.id)!, files: replayed.files }));
  const consumer = view('ab!');
  const pending: Fragment[] = [];
  add(pending, 'consumer insertion', base, consumer);
  const rebased = rebaseDrafts(base, consumer, target, pending, objects, { theirs });
  expect(rebased.conflicts).toEqual([]);
  expect(rebased.equivalent).toEqual(['consumer insertion']);
  expect(rebased.fragments).toEqual([]);
  expect(bytes(rebased.tree).toString()).toBe('ac!');
  expect(theirs[0]?.files[0]?.before).toMatchObject({ fileId: '2', object: original.object });
});

test('a widened insertion envelope still conflicts with an insertion at either endpoint', () => {
  const { objects, file, tree } = fixture();
  const base = tree(file('x', '2', 'abc'));
  const duplicate = tree(file('x', '2', 'abbc'));
  for (const inserted of ['aXbc', 'abXc']) {
    const incoming = tree(file('x', '2', inserted));
    for (const [ours, theirs] of [[duplicate, incoming], [incoming, duplicate]] as const) {
      const result = mergeTrees(base, ours, theirs, objects);
      expect(result.conflicts[0]).toMatchObject({ kind: 'ambiguous', path: 'x' });
      expect(result.tree).toBe(theirs);
      expect(result.files).toEqual([]);
    }
  }
});

test('destination collisions carry the actual movers from both sides, independent of baseline order', () => {
  const { objects, file, tree, add } = fixture();
  const x = file('x', '2', 'original x'), y = file('y', '3', 'original y');
  for (const seed of [[x, y], [y, x]]) {
    const base = tree(...seed);
    const local = tree(x, { ...y, path: 'z' });
    const target = tree(y, { ...x, path: 'z' });
    const ours: Fragment[] = [], theirs: Fragment[] = [];
    add(ours, 'move y', base, local);
    add(theirs, 'move x', base, target);
    const [conflict] = mergeTrees(base, local, target, objects, { ours, theirs }).conflicts;
    expect(conflict).toMatchObject({ kind: 'occupied', path: 'z', ours: { fileId: '3' }, theirs: { fileId: '2' } });
    expect(conflict?.paths.toSorted()).toEqual(['x', 'y', 'z']);
    expect(conflict?.contributors.map(author => [author.side, author.id]))
      .toEqual([['ours', 'move y'], ['theirs', 'move x']]);
  }
});

test('partial equivalence keeps only the traceable independent hunk and rejects inseparable intermediate ranges', () => {
  const { objects, file, tree, bytes, add } = fixture();
  const base = tree(file('x', '2', 'one=0\nanchor\ntwo=0\n'));
  const first = tree(file('x', '2', 'one=1\nanchor\ntwo=1\n'));
  const both = tree(file('x', '2', 'one=2\nanchor\ntwo=1\n'));
  const main = tree(file('x', '2', 'one=2\nanchor\ntwo=0\n'));
  const pending: Fragment[] = [];
  add(pending, 'A', base, first);
  add(pending, 'B', first, both);
  const result = rebaseDrafts(base, both, main, pending, objects);
  expect(result.conflicts).toEqual([]);
  expect(result.equivalent).toEqual(['B']);
  expect(result.fragments.map(fragment => [fragment.id, fragment.files[0]?.spans])).toEqual([['A', [{ start: 17, end: 18, outputStart: 17, outputEnd: 18 }]]]);
  expect(bytes(result.tree).toString()).toBe('one=2\nanchor\ntwo=1\n');
  const bare = tree(file('x', undefined, 'one=0\nanchor\ntwo=0\n'));
  const overlay = (snapshot: Tree) => overlayTree([...bare.values()], [{ ...snapshot.get('x')!, baseFileId: '2' }]);
  const v0History: Fragment[] = [];
  add(v0History, 'A', bare, overlay(first));
  add(v0History, 'B', overlay(first), overlay(both));
  const v0Result = rebaseDrafts(bare, overlay(both), overlay(main), v0History, objects);
  expect(v0Result.fragments.map(fragment => fragment.id)).toEqual(['A']);
  expect(v0Result.equivalent).toEqual(['B']);
  const opaque: Fragment[] = [];
  const compound = add(opaque, 'wide', base, first);
  delete compound.files[0]!.spans;
  add(opaque, 'B', first, both);
  const refused = rebaseDrafts(base, both, main, opaque, objects);
  expect(refused.conflicts[0]?.kind).toBe('overlap');
  expect(refused.tree).toBe(both);
  expect(refused.equivalent).toEqual([]);
});

test('T-A66: a late save preserves both independent edits on the same UTF-8 line', () => {
  const { objects, file, bytes, tree, add } = fixture();
  const base = tree(file('x', '2', '甲|乙|丙|丁\r\n'));
  const work = tree(file('x', '2', '𠮷|乙|M|丁\r\n'));
  const incoming = tree(file('x', '2', '甲|🦊|丙|丁\r\n'));
  const history: Fragment[] = [];
  add(history, 'late', base, work);
  const result = rebaseDrafts(base, work, incoming, history, objects, { preferTheirs: true });
  expect(result.conflicts).toEqual([]);
  expect(result.superseded).toEqual([]);
  expect(bytes(result.tree).toString()).toBe('𠮷|🦊|M|丁\r\n');
  const [draft] = result.fragments;
  expect(draft).toMatchObject({ id: 'late', member: 'late', files: [{ spans: [
    { start: 0, end: 3, outputStart: 0, outputEnd: 4 },
    { start: 9, end: 12, outputStart: 10, outputEnd: 11 },
  ] }] });
  expect(provenSpans(bytes(incoming), bytes(result.tree), draft!.files[0]!.spans!)).toBe(true);
});

test('successive comparison inputs preserve two independent same-line draft authors', () => {
  const { objects, file, bytes, tree, add } = fixture();
  const view = (text: string) => tree(file('x', '2', text));
  const base = view('head=0|middle=0|tail=0\r\n');
  const first = view('head=0|middle=1|tail=0\r\n');
  const work = view('head=0|middle=1|tail=2\r\n');
  const intermediate = view('head=9|middle=0|tail=0\r\n');
  const reverted = view('head=0|middle=0|tail=0\r\n');
  const history: Fragment[] = [];
  const middle = add(history, 'middle', base, first);
  const tail = add(history, 'tail', first, work);

  const replay = rebaseDrafts(base, work, intermediate, history, objects, { preferTheirs: true });
  expect(replay.conflicts).toEqual([]);
  expect(bytes(replay.tree).toString()).toBe('head=9|middle=1|tail=2\r\n');
  const result = rebaseDrafts(intermediate, replay.tree, reverted, replay.fragments, objects, { preferTheirs: true });
  expect(result.conflicts).toEqual([]);
  expect(result.superseded).toEqual([]);
  expect(result.fragments.map(fragment => [fragment.id, fragment.attemptId]))
    .toEqual([[middle.id, middle.attemptId], [tail.id, tail.attemptId]]);
  expect(bytes(result.tree)).toEqual(bytes(work));
  const selected = proveReplay(reverted, result.tree, result.fragments, new Set([tail.id]), objects);
  expect(objects.read(selected.changes[0]!).toString()).toBe('head=0|middle=0|tail=2\r\n');
  expect(selected.remainder.map(piece => piece.author)).toEqual([middle.attemptId]);
});

test('T-A72: user overlap clips the team replacement and preserves the original residual author', () => {
  const { objects, file, bytes, tree, add } = fixture();
  const base = tree(file('x', '2', '0123456789'));
  const first = tree(file('x', '2', '01ABCD6789'));
  const work = tree(file('x', '2', '01ABCD678!'));
  const incoming = tree(file('x', '2', '🔑0123WXYZ89'));
  const history: Fragment[] = [];
  add(history, 'clipped', base, first);
  add(history, 'tail', first, work);
  const result = rebaseDrafts(base, work, incoming, history, objects, { preferTheirs: true });
  expect(result.conflicts).toEqual([]);
  expect(result.superseded).toEqual(['clipped']);
  expect(result.equivalent).toEqual([]);
  expect(result.fragments.map(fragment => [fragment.id, fragment.files[0]?.spans])).toEqual([
    ['clipped', [{ start: 6, end: 8, outputStart: 6, outputEnd: 8 }]],
    ['tail', [{ start: 13, end: 14, outputStart: 13, outputEnd: 14 }]],
  ]);
  expect(bytes(result.tree).toString()).toBe('🔑01ABWXYZ8!');
  const replay = proveReplay(incoming, result.tree, result.fragments, new Set(['clipped']), objects);
  expect(objects.read(replay.changes[0]!).toString()).toBe('🔑01ABWXYZ89');
  expect(replay.remainder.map(fragment => fragment.author)).toEqual(['tail-attempt']);

  const exact = tree(file('x', '2', '0123WXYZ89'));
  expect(bytes(mergeTrees(base, first, exact, objects, { preferTheirs: true }).tree).toString()).toBe('01ABWXYZ89');
  expect(mergeTrees(base, first, exact, objects).conflicts[0]?.kind).toBe('overlap');
});

test('T-A72: positional cuts use scalars, and adjacency and unique boundary insertions commute', () => {
  const { objects, file, bytes, tree } = fixture();
  const view = (text: string) => tree(file('x', '2', text));
  for (const [seed, team, user, expected] of [
    ['甲乙丙丁', 'A𠮷é丁', '甲乙🦊丁', 'A𠮷🦊丁'],
    ['甲乙丙丁', '旧写丙丁', '甲乙新录', '旧写新录'],
    ['甲乙丙', '甲 team 乙丙', '甲 team 乙END', '甲 team 乙END'],
    ['甲乙丙', '甲 team 乙END', '甲 user 乙丙', '甲 user 乙END'],
    ['a#b', 'ab', 'aY#b', 'aYb'],
    ['abcdef', 'abf', 'abcWef', 'abWf'],
    ['abcdef', 'abf', 'abcWdef', 'abWf'],
  ] as const) {
    const result = mergeTrees(view(seed), view(team), view(user), objects, { preferTheirs: true });
    expect(result.conflicts).toEqual([]);
    expect(bytes(result.tree).toString()).toBe(expected);
  }
  expect(mergeTrees(view('a#b'), view('ab'), view('aY#b'), objects).conflicts).toEqual([]);
});

test('T-A68: proved deletion and competing names retain verified user objects only', () => {
  const { objects, file, tree, bytes, add } = fixture();
  for (const [base, work, incoming] of [
    [tree(file('x', '2', 'original')), tree(file('x', '2', 'draft')), tree()],
    [tree(), tree(file('x', '2', 'team')), tree(file('x', '3', 'user'))],
    [tree(file('x', '2', 'original')), tree(file('team', '2', 'original')), tree(file('user', '2', 'user edit'))],
  ] as const) {
    const history: Fragment[] = [];
    add(history, 'draft', base, work);
    const result = rebaseDrafts(base, work, incoming, history, objects, { preferTheirs: true });
    expect(result.conflicts).toEqual([]);
    expect(treeDeltas(incoming, result.tree)).toEqual([]);
    expect(result.fragments).toEqual([]);
    expect(result.equivalent).toEqual(['draft']);
    expect(result.superseded).toEqual(['draft']);
    expect(rebaseDrafts(base, work, incoming, history, objects).conflicts.length).toBeGreaterThan(0);
  }
  const original = file('x', '2', 'old bytes');
  const base = tree(original);
  const work = tree(file('x', '2', 'edited bytes'));
  const moved = tree({ ...original, path: 'renamed' });
  const result = mergeTrees(base, work, moved, objects, { preferTheirs: true });
  expect(result.conflicts).toEqual([]);
  expect(result.tree.has('x')).toBe(false);
  expect(bytes(result.tree, 'renamed').toString()).toBe('edited bytes');
});

test('mixed lineage prefers verified input without promoting the other team edits in that file', () => {
  const { objects, file, tree, bytes, add } = fixture();
  const view = (text: string) => tree(file('x', '2', text));
  const base = view('01|23|45');
  const intermediate = view('AA|XX|45');
  const incoming = view('YY|XX|45');
  const history: Fragment[] = [];
  add(history, 'team', base, intermediate);
  add(history, 'real', intermediate, incoming);
  const options = { theirs: history, preferTheirs: (fragment: Fragment) => fragment.id === 'real' };
  const ours = view('AB|23|CD');
  const drafts: Fragment[] = [];
  add(drafts, 'draft', base, ours);
  const merged = rebaseDrafts(base, ours, incoming, drafts, objects, options);
  expect(merged.conflicts).toEqual([]);
  expect(merged.superseded).toEqual(['draft']);
  expect(bytes(merged.tree).toString()).toBe('YY|XX|CD');
  const conflict = mergeTrees(base, view('AB|PQ|CD'), incoming, objects, options);
  expect(conflict.conflicts.map(item => item.kind)).toEqual(['overlap']);
  expect(conflict.conflicts[0]?.contributors.map(author => author.id)).toEqual(['team']);
  const incomplete: Fragment[] = [];
  add(incomplete, 'real', base, view('AA|23|45'));
  expect(mergeTrees(base, ours, incoming, objects, { ...options, theirs: incomplete }).conflicts[0]?.kind).toBe('overlap');
});

test('a proved user deletion can supersede its own range in a mixed incoming file', () => {
  const { objects, file, tree, bytes, add } = fixture();
  const view = (value: string) => tree(file('x', '2', value));
  const base = view('abc|z'), team = view('abc|T'), target = view('ac|T'), work = view('aXc|z');
  const theirs: Fragment[] = [], drafts: Fragment[] = [];
  add(theirs, 'team tail', base, team);
  add(theirs, 'user deletion', team, target);
  add(drafts, 'private replacement', base, work);
  const result = rebaseDrafts(base, work, target, drafts, objects,
    { theirs, preferTheirs: fragment => fragment.id === 'user deletion' });
  expect(result.conflicts).toEqual([]);
  expect(bytes(result.tree).toString()).toBe('ac|T');
  expect(result.superseded).toEqual(['private replacement']);
});

test('ambiguous repeated alignment stays pending even with verified external input', () => {
  const { objects, file, tree, bytes, add } = fixture();
  const view = (text: string) => tree(file('x', '2', text));
  const base = view('dup\ndup\nanchor\nold\n');
  const work = view('dup\nanchor\nnew\n');
  const incoming = view('override\ndup\nanchor\nold\n');
  const proof = diffSpans(bytes(base), bytes(work));
  expect(Array.isArray(proof) && provenSpans(bytes(base), bytes(work), proof)).toBe(true);
  const drafts: Fragment[] = [];
  add(drafts, 'team deletion with disjoint edit', base, work);
  const merged = rebaseDrafts(base, work, incoming, drafts, objects, { preferTheirs: true });
  expect(merged.conflicts[0]?.kind).toBe('ambiguous');
  expect(merged.tree).toBe(work);
  expect(merged.fragments).toEqual(drafts);
  expect(merged.superseded).toEqual([]);
  expect(bytes(incoming).toString()).toBe('override\ndup\nanchor\nold\n');
});

test('verified external priority preserves both originals when the conflict cannot be cut', () => {
  const { objects, file, tree, add } = fixture();
  for (const [seed, local, remote, kind] of [
    [Buffer.from([0, 1]), Buffer.from([0, 2]), Buffer.from([0, 3]), 'binary'],
    ['0123456789', '01🐯678!', '0123WXYZ89', 'ambiguous'],
  ] as const) {
    const baseFile = file('x', '2', seed), localFile = file('x', '2', local), remoteFile = file('x', '2', remote);
    const base = tree(baseFile), work = tree(localFile), incoming = tree(remoteFile);
    const drafts: Fragment[] = [], real: Fragment[] = [];
    add(drafts, 'team', base, work);
    add(real, 'verified user input', base, incoming);
    const merged = rebaseDrafts(base, work, incoming, drafts, objects,
      { theirs: real, preferTheirs: fragment => fragment.id === 'verified user input' });
    expect(merged.conflicts).toMatchObject([{ kind,
      base: baseFile, ours: localFile, theirs: remoteFile,
      contributors: [{ id: 'team', side: 'ours', paths: ['x'] }, { id: 'verified user input', side: 'theirs', paths: ['x'] }] }]);
    if (kind === 'ambiguous') {
      expect(merged.conflicts[0]?.coordinates).toMatchObject([
        { ours: { start: 2, end: 6, ambiguous: true }, theirs: { start: 4, end: 8 } },
      ]);
    } else expect(merged.conflicts[0]?.coordinates).toBeUndefined();
    expect(merged.files).toEqual([]);
    expect(merged.tree).toBe(work);
    expect(merged.fragments).toEqual(drafts);
    expect(merged.superseded).toEqual([]);
  }
});

test('a verified user replacement with a different length wins over the same proved old range only', () => {
  const { objects, file, tree, bytes, add } = fixture();
  const view = (value: string) => tree(file('x', '2', value));
  const base = view('other: a\nanchor\nlocal: 0');
  const work = view('other: consumer\nanchor\nlocal: 1');
  const live = view('other: user\nanchor\nlocal: 0');
  const drafts: Fragment[] = [];
  add(drafts, 'local', base, work);
  const merged = rebaseDrafts(base, work, live, drafts, objects, { preferTheirs: true });
  expect(merged.conflicts).toEqual([]);
  expect(bytes(merged.tree).toString()).toBe('other: user\nanchor\nlocal: 1');
  expect(merged.fragments.map(fragment => fragment.id)).toEqual(['local']);
  expect(merged.superseded).toEqual(['local']);
});

test('clashing bytes use only the connected provenance newer than the installed common image', () => {
  const { objects, file, tree, add } = fixture();
  const view = (value: string) => tree(file('x', '2', value));
  const original = view('answer=0|tail=0'), base = view('answer=1|tail=0');
  const work = view('answer=2|tail=0'), remote = view('answer=3|tail=0');
  const drafts: Fragment[] = [], theirs: Fragment[] = [];
  add(drafts, 'local', base, work);
  add(theirs, 'old user save', original, base);
  add(theirs, 'incoming team', base, remote);
  const options = { theirs, preferTheirs: (fragment: Fragment) => fragment.id === 'old user save' };
  const compared = rebaseDrafts(base, work, remote, drafts, objects, options);
  expect(compared.conflicts[0]).toMatchObject({ base: base.get('x'), contributors: [
    { id: 'local', paths: ['x'] }, { id: 'incoming team', paths: ['x'] },
  ] });
  const unrecorded = view('answer=4|tail=0');
  expect(rebaseDrafts(base, work, unrecorded, drafts, objects, options).conflicts[0]?.contributors.map(row => row.id))
    .toEqual(['local']);
});

test('an exact selected native preimage authorizes edits on an installed shared file without an ID', () => {
  const { objects, file, tree, bytes, add } = fixture();
  const input = file('x', undefined, 'one=7|two=8|three=0');
  const base = tree(input);
  const mounted = tree({ ...input, fileId: '2' });
  const selected = tree(file('x', '2', 'one=7|two=8|three=2'));
  const fragments: Fragment[] = [];
  add(fragments, 'own surviving range', mounted, selected);
  const authorized: string[] = [];
  const result = mergeTrees(base, selected, base, objects, {
    ours: fragments, authorize: fragment => { authorized.push(fragment.id); return true; },
  });
  expect(result.conflicts).toEqual([]);
  expect(bytes(result.tree).toString()).toBe('one=7|two=8|three=2');
  expect(authorized).toEqual(['own surviving range']);
  const wrongBase = tree(file('x', '2', 'one=0|two=8|three=0'));
  const disconnected: Fragment[] = [];
  add(disconnected, 'different preimage', wrongBase, selected);
  const refused = mergeTrees(base, selected, base, objects, { ours: disconnected, authorize: () => true });
  expect(refused.conflicts).toMatchObject([{ kind: 'authority' }]);
  expect(refused.tree).toBe(base);
});

test('unknown identity is not overridden by external priority without both proved preimages', () => {
  const { objects, file, tree, add } = fixture();
  const base = tree(file('x', undefined, 'answer=0'));
  const work = tree(file('x', undefined, 'answer=1'));
  const target = tree(file('x', undefined, 'answer=2'));
  const drafts: Fragment[] = [];
  add(drafts, 'draft', base, work);
  const result = rebaseDrafts(base, work, target, drafts, objects, { preferTheirs: true });
  expect(result.conflicts).toMatchObject([{ kind: 'identity', base: base.get('x'), ours: work.get('x'), theirs: target.get('x') }]);
  expect(result.fragments).toEqual(drafts);
  expect(result.tree).toBe(work);
});

test('disjoint file and namespace changes reuse recorded objects without hydrating them', () => {
  const { objects, file, tree, add, dir } = fixture();
  const old = file('x', '2', 'before'), draft = file('x', '2', 'after');
  const parent = dir('vendor', '3'), child = file('vendor/dependency', '4', 'build input');
  const base = tree(old, parent, child);
  const work = tree(draft, parent, child);
  const target = tree(old, { ...parent, path: 'installed' }, { ...child, path: 'installed/dependency' });
  const history: Fragment[] = [];
  add(history, 'draft-x', base, work);
  const metadataOnly = {
    read(entry: TreeEntry): never { throw new Error(`Hydrated unrelated object at ${entry.path}`); },
    write(): never { throw new Error('Wrote unrelated object'); },
  };
  const merged = rebaseDrafts(base, work, target, history, metadataOnly, { authorize: () => true });
  expect(merged.conflicts).toEqual([]);
  expect([...merged.tree.values()]).toEqual([draft, target.get('installed')!, target.get('installed/dependency')!]);
  expect(merged.fragments[0]?.files[0]?.spans).toEqual(history[0]!.files[0]!.spans);
});

test('same-line units still align when a full character matrix exceeds the proof budget', () => {
  const { objects, file, tree, bytes } = fixture();
  const a = 'a'.repeat(1_000), b = 'b'.repeat(2_000), c = 'c'.repeat(1_000);
  const view = (text: string) => tree(file('x', '2', text));
  const base = view(`${a}0${b}1${c}2`);
  const work = view(`${a}X${b}1${c}Z`);
  const incoming = view(`${a}0${b}Y${c}2`);
  const result = mergeTrees(base, work, incoming, objects);
  expect(result.conflicts).toEqual([]);
  expect(bytes(result.tree).toString()).toBe(`${a}X${b}Y${c}Z`);
  expect(result.files[0]!.spans?.map(span => [span.start, span.end])).toEqual([[1_000, 1_001], [4_002, 4_003]]);
});

test('90k-character lines keep independently proven edits at both ends', () => {
  const { objects, file, tree, bytes, add } = fixture();
  const middle = 'a'.repeat(89_998);
  const view = (text: string) => tree(file('x', '2', text));
  const base = view(`0${middle}1`);
  const work = view(`T${middle}1`);
  const incoming = view(`0${middle}U`);
  const drafts: Fragment[] = [];
  add(drafts, 'draft', base, work);
  const result = rebaseDrafts(base, work, incoming, drafts, objects, { preferTheirs: true });
  expect(result.conflicts).toEqual([]);
  expect(result.superseded).toEqual([]);
  expect(result.fragments[0]?.files[0]?.spans).toEqual([{ start: 0, end: 1, outputStart: 0, outputEnd: 1 }]);
  expect(bytes(result.tree).toString()).toBe(`T${middle}U`);

  const overlap = view(`U${middle}1`);
  const replaced = rebaseDrafts(base, work, overlap, drafts, objects, { preferTheirs: true });
  expect(replaced.conflicts).toEqual([]);
  expect(replaced.superseded).toEqual(['draft']);
  expect(replaced.fragments).toEqual([]);
  expect(bytes(replaced.tree).toString()).toBe(`U${middle}1`);
});

test('an unproved wide-line alignment never silently retires the draft', () => {
  const { objects, file, tree, add } = fixture();
  const middle = 'a'.repeat(89_998);
  const view = (text: string) => tree(file('x', '2', text));
  const base = view(`0${middle}1`);
  const work = view(`T${middle}S`);
  const incoming = view(`0${middle}U`);
  const drafts: Fragment[] = [];
  add(drafts, 'draft', base, work);
  const result = rebaseDrafts(base, work, incoming, drafts, objects, { preferTheirs: true });
  expect(result.conflicts[0]?.kind).toBe('budget');
  expect(result.tree).toBe(work);
  expect(result.fragments).toEqual(drafts);
  expect(result.superseded).toEqual([]);
});

test('a partially equivalent replacement retires only the matching interval without user priority', () => {
  const { objects, file, tree, bytes, add } = fixture();
  const view = (text: string) => tree(file('x', '2', text));
  const base = view('0123456789');
  const work = view('01ABCD6789');
  const incoming = view('012BC56789');
  const drafts: Fragment[] = [];
  add(drafts, 'team', base, work);
  const result = rebaseDrafts(base, work, incoming, drafts, objects);
  expect(result.conflicts).toEqual([]);
  expect(result.superseded).toEqual([]);
  expect(result.fragments.map(fragment => [fragment.id, fragment.files[0]?.spans])).toEqual([
    ['team', [{ start: 2, end: 3, outputStart: 2, outputEnd: 3 }, { start: 5, end: 6, outputStart: 5, outputEnd: 6 }]],
  ]);
  expect(bytes(result.tree).toString()).toBe('01ABCD6789');
});

test('a fresh edit based on the verified user image is not replayed against the old preimage', () => {
  const { objects, file, tree, bytes, add } = fixture();
  const view = (text: string) => tree(file('x', '2', text));
  const old = view('aXb');
  const draft = view('aZb');
  const real = view('aYb');
  const earlier: Fragment[] = [];
  add(earlier, 'earlier', old, draft);
  const retired = rebaseDrafts(old, draft, real, earlier, objects, { preferTheirs: true });
  expect(retired.superseded).toEqual(['earlier']);
  expect(retired.fragments).toEqual([]);
  const fresh: Fragment[] = [];
  add(fresh, 'after reread', real, draft);
  const result = rebaseDrafts(real, draft, real, fresh, objects, { preferTheirs: true });
  expect(result.conflicts).toEqual([]);
  expect(result.superseded).toEqual([]);
  expect(result.fragments.map(fragment => fragment.id)).toEqual(['after reread']);
  expect(bytes(result.tree).toString()).toBe('aZb');
});

test('clipping a later save does not mark an independent earlier author superseded', () => {
  const { objects, file, tree, bytes, add } = fixture();
  const view = (text: string) => tree(file('x', '2', text));
  const base = view('012345');
  const first = view('0AB345');
  const work = view('0WXYZ5');
  const incoming = view('0123q5');
  const history: Fragment[] = [];
  add(history, 'earlier', base, first);
  add(history, 'later', first, work);
  const result = rebaseDrafts(base, work, incoming, history, objects, { preferTheirs: true });
  expect(result.conflicts).toEqual([]);
  expect(result.superseded).toEqual(['later']);
  expect(result.fragments.map(fragment => fragment.id)).toEqual(['earlier', 'later']);
  expect(bytes(result.tree).toString()).toBe('0WXYq5');
  expect(result.fragments[1]?.prerequisites).toEqual(['earlier']);
});

test('verified path-only real snapshots keep several residual saves without inventing provider identities', () => {
  const { objects, file, tree, bytes, add } = fixture();
  const view = (text: string) => tree(file('x', undefined, text));
  const base = view('0123456789');
  const first = view('01ABCD6789');
  const work = view('01ABCD678!');
  const incoming = view('0123WXYZ89');
  const drafts: Fragment[] = [], real: Fragment[] = [];
  add(drafts, 'first', base, first);
  add(drafts, 'second', first, work);
  add(real, 'real', base, incoming);
  const result = rebaseDrafts(base, work, incoming, drafts, objects, { theirs: real, preferTheirs: true });
  expect(result.conflicts).toEqual([]);
  expect(result.superseded).toEqual(['first']);
  expect(result.fragments.map(fragment => fragment.id)).toEqual(['first', 'second']);
  expect(result.tree.get('x')?.fileId).toBeUndefined();
  expect(bytes(result.tree).toString()).toBe('01ABWXYZ8!');
});

test('verified deletion of a directory does not resurrect a newly drafted subtree', () => {
  const { objects, dir, file, tree, bytes, add } = fixture();
  const parent = dir('d', '2');
  const draftDir = dir('d/sub', '3');
  const added = file('d/sub/child', '4', 'local child');
  const unrelated = file('y', '5', 'local notes');
  const base = tree(parent, file('y', '5', 'original notes'));
  const work = tree(parent, draftDir, added, unrelated);
  const incoming = tree(base.get('y')!);
  const history: Fragment[] = [];
  add(history, 'subtree', base, work, treeDeltas(base, work).filter(file => file.path !== 'y'));
  add(history, 'notes', base, work, treeDeltas(base, work).filter(file => file.path === 'y'));
  const result = rebaseDrafts(base, work, incoming, history, objects, { preferTheirs: true });
  expect(result.conflicts).toEqual([]);
  expect([...result.tree.keys()]).toEqual(['y']);
  expect(bytes(result.tree, 'y').toString()).toBe('local notes');
  expect(result.fragments.map(fragment => fragment.id)).toEqual(['notes']);
  expect(result.superseded).toEqual(['subtree']);
  expect(rebaseDrafts(base, work, incoming, history, objects).conflicts[0]?.kind).toBe('structure');
});
