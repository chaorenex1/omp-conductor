import { expect, test } from 'bun:test';
import { digest } from '../src/baseline/baseline-git.ts';
import { describeDelta, type ContributionObjects, type Fragment, type Tree, type TreeEntry } from '../src/collaboration/contribution-replay.ts';
import { mergeTrees, rebaseDrafts } from '../src/collaboration/merge.ts';
import { independentTarget } from '../src/collaboration/sync-resolution.ts';

function history() {
  const saved = new Map<string, Buffer>();
  const objects: ContributionObjects = {
    read: entry => saved.get(entry.object!)!,
    write: bytes => { const id = digest(bytes); saved.set(id, bytes); return id; },
  };
  const file = (path: string, value: string, fileId = path): TreeEntry =>
    ({ path, fileId, mode: 0o100644, object: objects.write(Buffer.from(value)), size: Buffer.byteLength(value) });
  const tree = (...entries: TreeEntry[]): Tree => new Map(entries.map(entry => [entry.path, entry]));
  const fragment = (id: string, before: TreeEntry, after: TreeEntry, seq = 1, author = id): Fragment => ({
    id, callId: id, revision: 1, status: 'eligible', attemptId: author, ticketId: author, member: author, specRev: 1, seq,
    prerequisites: [], files: [describeDelta({ path: before.path, before, after }, objects)],
  });
  const value = (tree: Tree, path = 'x') => objects.read(tree.get(path)!).toString();
  return { objects, file, tree, fragment, value };
}

test('isolates an actual overlap while admitting independent bytes in the same file and another file', () => {
  const { objects, file, tree, fragment, value } = history();
  const old = file('x', '冲突=0,保留=a\n'), local = file('x', '冲突=2,保留=a\n'), live = file('x', '冲突=1,保留=b\n');
  const y = file('y', 'before'), incomingY = file('y', 'after');
  const base = tree(old, y), work = tree(local, y), target = tree(live, incomingY);
  const drafts = [fragment('local', old, local)];
  const comparison = rebaseDrafts(base, work, target, drafts, objects);
  expect(comparison.conflicts).toMatchObject([{ kind: 'overlap', paths: ['x'], base: { object: old.object },
    ours: { object: local.object }, theirs: { object: live.object },
    coordinates: [{ ours: { start: 7, end: 8 }, theirs: { start: 7, end: 8 } }] }]);
  expect(comparison.tree).toBe(work);
  const safe = independentTarget(base, target, comparison.conflicts, objects)!;
  const rebased = rebaseDrafts(base, work, safe, drafts, objects);
  expect(rebased.conflicts).toEqual([]);
  expect(value(rebased.tree)).toBe('冲突=2,保留=b\n');
  expect(value(rebased.tree, 'y')).toBe('after');
  expect(rebased.fragments.map(({ id, attemptId }) => [id, attemptId])).toEqual([['local', 'local']]);
  expect(value(target)).toBe('冲突=1,保留=b\n');
  expect(independentTarget(safe, target, rebaseDrafts(safe, rebased.tree, target, rebased.fragments, objects).conflicts, objects))
    .toBeUndefined();
});

test('recomputes from the actual re-edit and preserves an independently authored remainder', () => {
  const { objects, file, tree, fragment, value } = history();
  const entry = (choice: string, rest: string) => file('x', `Choice=${choice}. Remainder=${rest}.`);
  const start = entry('0', 'a'), first = entry('2', 'a'), both = entry('2', 'b');
  const target = tree(entry('1', 'a'));
  const base = tree(start);
  const authored = [fragment('first', start, first, 1, 'owner'), fragment('independent', first, both, 2, 'teammate')];
  expect(rebaseDrafts(base, tree(both), target, authored, objects).conflicts).toHaveLength(1);
  const edited = entry('1', 'b');
  const result = rebaseDrafts(base, tree(edited), target, [...authored, fragment('re-edit', both, edited, 3, 'owner')], objects);
  expect(result.conflicts).toEqual([]);
  expect(value(result.tree)).toBe('Choice=1. Remainder=b.');
  expect(result.fragments.map(({ id, attemptId }) => [id, attemptId])).toEqual([['independent', 'teammate']]);
  expect(result.equivalent).toEqual(['first', 're-edit']);
  expect(result.superseded).toEqual([]);
});

test('a directory type replacement reserves its whole namespace and reports both actual authors', () => {
  const { objects, file, tree, fragment, value } = history();
  const parent: TreeEntry = { path: 'dep', fileId: 'parent', mode: 0o040000, size: 0, object: null };
  const original = file('dep/old', 'old');
  const added = file('dep/new', 'draft');
  const before = file('other', 'old input'), after = file('other', 'new input');
  const replacement = file('dep', 'replacement');
  const commonBinary = file('binary', '\x000');
  const localBinary = file('binary', '\x001');
  const remoteBinary = file('binary', '\x002');
  const base = tree(commonBinary, parent, original, before);
  const work = tree(localBinary, parent, original, added, before);
  const target = tree(remoteBinary, replacement, after);
  const local = { ...fragment('new-child', added, added), files: [{ path: added.path, before: null, after: added }] };
  const incoming = { ...fragment('replace-dir', parent, replacement), files: [
    { path: 'dep', before: parent, after: replacement }, { path: original.path, before: original, after: null },
  ] };
  const { conflicts } = mergeTrees(base, work, target, objects, { ours: [local], theirs: [incoming], preferTheirs: true });
  expect(conflicts).toMatchObject([
    { kind: 'binary', path: 'binary' },
    { kind: 'structure', path: added.path, paths: [added.path, 'dep'],
      contributors: [{ id: 'new-child', paths: [added.path] }, { id: 'replace-dir', paths: ['dep'] }] },
  ]);
  const safe = independentTarget(base, target, conflicts, objects)!;
  expect(safe.get('dep')).toBe(parent);
  expect(safe.get(original.path)).toBe(original);
  expect(safe.get('binary')).toBe(commonBinary);
  expect(value(safe, 'other')).toBe('new input');
});

test.skipIf(process.platform !== 'win32')('a different case spelling does not hide a Windows namespace replacement', () => {
  const { objects, file, tree } = history();
  const dir: TreeEntry = { path: 'Deps', fileId: 'dir', mode: 0o040000, size: 0, object: null };
  const draft = file('Deps/local', 'draft');
  const target = tree(file('deps', 'replacement'));
  const result = mergeTrees(tree(dir), tree(dir, draft), target, objects, { preferTheirs: true });
  expect(result.conflicts[0]?.paths).toEqual(['Deps/local', 'Deps', 'deps']);
});

test('partial replay cannot cut a conflicting file using coordinates from a different installed image', () => {
  const { objects, file, tree, fragment, value } = history();
  const old = file('x', 'A0|B0'), local = file('x', 'A1|B0'), targetFile = file('x', 'A2|B2');
  const comparison = rebaseDrafts(tree(old), tree(local), tree(targetFile), [fragment('local', old, local)], objects);
  expect(comparison.conflicts[0]?.coordinates?.[0]?.theirs).toMatchObject({ start: 1, end: 2 });
  const installed = file('x', 'prefix|A0|B0'), next = file('x', 'prefix|A2|B2');
  const y = file('y', 'before'), incomingY = file('y', 'after');
  const safe = independentTarget(tree(installed, y), tree(next, incomingY), comparison.conflicts, objects)!;
  expect(safe.get('x')).toBe(installed);
  expect(value(safe, 'y')).toBe('after');
});

test('a namespace conflict retains both ends of the incoming move and still admits an independent file', () => {
  const { objects, file, tree, value } = history();
  const x = file('x', 'old'), y = file('y', 'before');
  const base = tree(x, y), incomingY = file('y', 'after');
  const target = tree({ ...x, path: 'moved' }, incomingY);
  const work = tree(x, y, file('moved', 'local'));
  const { conflicts } = mergeTrees(base, work, target, objects);
  expect(conflicts).toMatchObject([{ kind: 'occupied' }]);
  const safe = independentTarget(base, target, conflicts, objects)!;
  expect(value(safe)).toBe('old');
  expect(safe.has('moved')).toBe(false);
  expect(value(safe, 'y')).toBe('after');
});
