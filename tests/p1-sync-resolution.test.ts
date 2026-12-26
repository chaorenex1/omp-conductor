import { expect, test } from 'bun:test';
import { digest } from '../src/baseline/baseline-git.ts';
import { describeDelta, type ContributionObjects, type Fragment, type Tree, type TreeEntry } from '../src/collaboration/contribution-replay.ts';
import { rebaseDrafts } from '../src/collaboration/merge.ts';
import { rebaseResolvedDrafts, type SyncChoice } from '../src/collaboration/sync-resolution.ts';

function history() {
  const saved = new Map<string, Buffer>();
  const objects: ContributionObjects = {
    read: entry => saved.get(entry.object!)!,
    write: bytes => { const id = digest(bytes); saved.set(id, bytes); return id; },
  };
  const text = (value: string): TreeEntry => ({ path: 'x', fileId: 'f', mode: 0o100644, object: objects.write(Buffer.from(value)), size: Buffer.byteLength(value) });
  const tree = (entry: TreeEntry): Tree => new Map([['x', entry]]);
  const entry = (a: string, b = 'v0') => text(`disputed: ${a}\nlong unrelated line\nother: ${b}\n`);
  const make = (id: string, before: TreeEntry, after: TreeEntry): Fragment => ({ id, callId: id, revision: 1, status: 'eligible',
    attemptId: id, ticketId: id, member: id, specRev: 1, seq: 1, prerequisites: [], files: [describeDelta({ path: 'x', before, after }, objects)] });
  const start = entry('0'), middle = entry('2'), local = entry('2', 'v1'), incoming = entry('1', 'v0');
  const drafts = [make('author', start, middle), make('teammate', middle, local)];
  const base = tree(start), work = tree(local), target = tree(incoming);
  const options = { theirs: [make('source', start, incoming)] };
  const { conflicts } = rebaseDrafts(base, work, target, drafts, objects, options);
  return { drafts, objects, base, work, target, options, conflicts, entry };
}

for (const choice of ['mainline', 'local', 'custom'] as const satisfies readonly SyncChoice[]) {
  test(`a ${choice} decision preserves unconfirmed nearby content and the teammate's separate author`, () => {
    const { drafts, objects, base, work, target, options, conflicts, entry } = history();
    const fragment = { ...drafts[0]!, id: 'resolution', callId: 'resolution' };
    expect(conflicts).toHaveLength(1);
    const result = rebaseResolvedDrafts(base, work, target, drafts, [{ conflictId: 'dispute', conflict: conflicts[0]!, choice, fragment,
      ...(choice === 'custom' ? { replacements: ['three'] } : {}) }], objects, options);
    expect(result.conflicts).toEqual([]);
    expect(result.tree.get('x')?.object).toBe(entry(choice === 'mainline' ? '1' : choice === 'local' ? '2' : 'three', 'v1').object);
    expect(result.fragments.map(f => [f.id, f.attemptId])).toEqual([
      ...(choice === 'local' ? [['author', 'author']] : []), ['teammate', 'teammate'],
      ...(choice === 'custom' ? [['resolution', 'author']] : []),
    ]);
  });
}

test('an exact take-mainline decision can retire the affected edits without recreating a deleted file', () => {
  const { drafts, objects, base, work } = history();
  const target: Tree = new Map();
  const { conflicts } = rebaseDrafts(base, work, target, drafts, objects);
  const result = rebaseResolvedDrafts(base, work, target, drafts, [{ conflictId: 'deleted', conflict: conflicts[0]!,
    choice: 'mainline', fragment: drafts[0]! }], objects, {});
  expect(result.conflicts).toEqual([]);
  expect(result.tree.has('x')).toBe(false);
  expect(result.fragments).toHaveLength(0);
  expect(result.equivalent).toHaveLength(0);
});

test('a claimed scope without one replacement per proven slot does not resolve the file', () => {
  const { drafts, objects, base, work, target, options, conflicts } = history();
  expect(() => rebaseResolvedDrafts(base, work, target, drafts, [{ conflictId: 'dispute', conflict: conflicts[0]!, choice: 'custom',
    fragment: drafts[0]!, replacements: [] }], objects, options)).toThrow('UNPROVED_RESOLUTION');
});
