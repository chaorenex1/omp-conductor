import { expect, test } from 'bun:test';
import { digest } from '../src/baseline/baseline-git.ts';
import { describeDelta, fragmentPrerequisites, overlayTree, portableDelta, proveReplay, treeDeltas, type FileDelta,
  type Fragment, type Tree, type TreeEntry } from '../src/collaboration/contribution-replay.ts';
import { mergeTrees, rebaseDrafts } from '../src/collaboration/merge.ts';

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
  expect(conflict).toMatchObject({ kind: 'overlap', path: 'x', fileId: '2',
    coordinates: [{ ours: { start: 5, end: 9 }, theirs: { start: 5, end: 9, outputEnd: 8 } }] });
  expect(conflict?.contributors.map(author => [author.side, author.id])).toEqual([['ours', 'D'], ['theirs', 'A'], ['theirs', 'B']]);
});

test('atomic failures distinguish binary, competing insertions, deletion boundaries and repeated alignment', () => {
  const { objects, file, tree } = fixture();
  for (const [seed, local, incoming, kind] of [
    [Buffer.from([0, 1]), Buffer.from([0, 2]), Buffer.from([0, 3]), 'binary'],
    ['a#b', 'aX#b', 'aY#b', 'overlap'],
    ['a#b', 'ab', 'aY#b', 'overlap'],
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
      expect(result.conflicts[0]).toMatchObject({ kind: 'overlap', path: 'x' });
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
