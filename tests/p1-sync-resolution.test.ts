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
