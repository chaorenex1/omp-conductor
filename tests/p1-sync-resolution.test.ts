import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { saveBranch, pushBranch } from '../src/workspace/branch-state.ts';
import { withContentReader } from '../src/storage/content-objects.ts';
import { branchFixture } from './branch-fixture.ts';
import { looseDelta } from './fixtures/loose-delta.ts';

const file = 'src/x.txt';

test('a conflicted push is atomic, replayable, and re-editing the disputed bytes retains new mainline work', async () => {
  const f = branchFixture();
  try {
    const { store, workspace, lease, initial } = f;
    f.seed('one');
    f.edit('main', file, initial.replace('center=0', 'center=2'));
    await saveBranch(store, workspace, lease, 'main', 'Coordinator', undefined, 'main-1');
    f.edit('one', file, initial.replace('center=0', 'center=1'));
    f.edit('one', 'notes.txt', 'independent');
    await saveBranch(store, workspace, lease, 'one', 'Expert', undefined, 'ready');
    const refused = await pushBranch(store, workspace, lease, 'one', 'submit-1');
    expect(refused).toMatchObject({ state: 'conflict', paths: [file], conflicts: [{ scope: 'main', path: file,
      content: { ours: { text: initial.replace('center=0', 'center=1') }, theirs: { text: initial.replace('center=0', 'center=2') } } }] });
    expect(f.working('main', 'notes.txt')).toBe(initial);
    expect(await pushBranch(store, workspace, lease, 'one', 'submit-1')).toEqual(refused);
    f.edit('main', file, initial.replace('center=0', 'center=2').replace('right=0', 'right=9'));
    await saveBranch(store, workspace, lease, 'main', 'Coordinator', undefined, 'main-2');
    f.edit('one', file, initial.replace('center=0', 'center=3'));
    await saveBranch(store, workspace, lease, 'one', 'Expert', [file], 'fix');
    const accepted = await pushBranch(store, workspace, lease, 'one', 'submit-2');
    expect(accepted.state).toBe('merged');
    expect(f.committed('main', file)).toBe(initial.replace('center=0', 'center=3').replace('right=0', 'right=9'));
    expect(f.working('main', 'notes.txt')).toBe('independent');
  } finally { f.close(); }
});

test('rewriting a contested span cannot overwrite a fresh mainline edit to that span', async () => {
  const f = branchFixture();
  try {
    const { store, workspace, lease, initial } = f;
    f.seed('one');
    f.edit('main', file, initial.replace('center=0', 'center=2'));
    await saveBranch(store, workspace, lease, 'main', 'Coordinator', undefined, 'main-1');
    f.edit('one', file, initial.replace('center=0', 'center=1'));
    await saveBranch(store, workspace, lease, 'one', 'Expert', undefined, 'ready');
    expect((await pushBranch(store, workspace, lease, 'one', 'submit-1')).state).toBe('conflict');
    f.edit('one', file, initial.replace('center=0', 'center=3'));
    await saveBranch(store, workspace, lease, 'one', 'Expert', undefined, 'fix');
    const advanced = initial.replace('center=0', 'center=9');
    f.edit('main', file, advanced);
    await saveBranch(store, workspace, lease, 'main', 'Coordinator', undefined, 'main-2');
    expect((await pushBranch(store, workspace, lease, 'one', 'submit-2')).state).toBe('conflict');
    expect(f.committed('main', file)).toBe(advanced);
    expect(f.working('one', file)).toBe(initial.replace('center=0', 'center=3'));
    f.edit('one', file, initial.replace('center=0', 'center=4'));
    await saveBranch(store, workspace, lease, 'one', 'Expert', undefined, 'fix-again');
    expect((await pushBranch(store, workspace, lease, 'one', 'submit-3')).state).toBe('merged');
    expect(f.committed('main', file)).toBe(initial.replace('center=0', 'center=4'));
  } finally { f.close(); }
});

test('large D1 conflicts return verified prefixes, and the next push installs the exact selected image', async () => {
  const f = branchFixture();
  try {
    const { root, store, workspace, lease } = f;
    const base = Buffer.alloc(2 * 1024 * 1024 + 32, 0x61);
    const offset = base.length - 16;
    const ours = looseDelta(root, base, offset, Buffer.from('expert'));
    const theirs = looseDelta(root, base, offset, Buffer.from('mainline'));
    f.seed('one');
    f.edit('main', file, theirs.bytes.toString());
    const main = await saveBranch(store, workspace, lease, 'main', 'Coordinator', undefined, 'main');
    f.edit('one', file, ours.bytes.toString());
    await saveBranch(store, workspace, lease, 'one', 'Expert', undefined, 'ready');
    const result = await pushBranch(store, workspace, lease, 'one', 'conflict');
    expect(result).toMatchObject({ state: 'conflict', head: main.head, conflicts: [{ kind: 'budget', scope: 'main' }] });
    for (const [image, expected] of [[result.conflicts?.[0]?.content.ours, ours], [result.conflicts?.[0]?.content.theirs, theirs]] as const) {
      expect(image).toMatchObject({ object: expected.object, size: expected.bytes.length, truncated: true,
        text: expected.bytes.subarray(0, 16 * 1024).toString() });
      expect(image?.location).toBeUndefined();
    }
    expect(await pushBranch(store, workspace, lease, 'one', 'conflict')).toEqual(result);
    expect(f.committed('main', file)).toBe(theirs.bytes.toString());

    const resolved = looseDelta(root, base, offset, Buffer.from('resolved'));
    f.edit('one', file, resolved.bytes.toString());
    await saveBranch(store, workspace, lease, 'one', 'Expert', [file], 'fix');
    expect(await pushBranch(store, workspace, lease, 'one', 'resolved')).toMatchObject({ state: 'merged', paths: [file] });
    expect(f.committed('main', file)).toBe(resolved.bytes.toString());
    expect(f.working('main', file)).toBe(resolved.bytes.toString());
    expect(withContentReader(root, reader => reader.locate(resolved.object, resolved.bytes.length))).toMatchObject({ kind: 'delta' });
  } finally { f.close(); }
});

test('disjoint text changes in D1 images merge by their bytes and retain both edits', async () => {
  const f = branchFixture();
  try {
    const { root, store, workspace, lease } = f;
    const header = 'left=0;\nright=0;\n';
    const base = Buffer.from(`${header}${'padding'.repeat(50_000)}\n`);
    f.edit('main', file, base.toString());
    await saveBranch(store, workspace, lease, 'main', 'Coordinator', [file], 'base');
    f.seed('one');
    const left = looseDelta(root, base, header.indexOf('0'), Buffer.from('1'));
    const right = looseDelta(root, base, header.lastIndexOf('0'), Buffer.from('2'));
    f.edit('main', file, right.bytes.toString());
    await saveBranch(store, workspace, lease, 'main', 'Coordinator', [file], 'right');
    f.edit('one', file, left.bytes.toString());
    await saveBranch(store, workspace, lease, 'one', 'Expert', [file], 'left');
    expect(await pushBranch(store, workspace, lease, 'one', 'merge')).toMatchObject({ state: 'merged', paths: [file] });
    const merged = base.toString().replace('left=0', 'left=1').replace('right=0', 'right=2');
    expect(f.committed('main', file)).toBe(merged);
    expect(f.working('main', file)).toBe(merged);
  } finally { f.close(); }
});

test('a reused draft and an equal-to-main push must verify selected D1 content before advancing', async () => {
  const f = branchFixture();
  try {
    const { root, store, workspace, lease } = f;
    const replacement = Buffer.from('new');
    const delta = looseDelta(root, Buffer.alloc(384 * 1024, 0x61), 64 * 1024, replacement);
    const text = delta.bytes.toString();
    f.seed('one');
    f.edit('one', file, text);
    const draft = await saveBranch(store, workspace, lease, 'one', 'Expert', [], 'draft-only');
    const group = () => store.view().groups!.find(group => group.groupId === 'one')!;
    const before = group();
    expect(draft).toMatchObject({ state: 'no_change', head: before.head });
    using catalog = new Database(join(root, '.omp', 'conductor', 'objects.db'), { readwrite: true, strict: true });
    const replace = (body: Buffer) => {
      expect(catalog.run('UPDATE content_objects SET body=? WHERE digest=? AND full_kind=1', [body, delta.fragment]).changes).toBe(1);
    };
    replace(Buffer.from('bad'));
    try {
      const refused = await saveBranch(store, workspace, lease, 'one', 'Expert', [file], 'save').catch(error => error);
      expect(refused).toMatchObject({ code: 'PREIMAGE_UNAVAILABLE' });
      expect(group()).toMatchObject({ head: before.head, checkpointId: before.checkpointId });
    } finally { replace(replacement); }
    const saved = await saveBranch(store, workspace, lease, 'one', 'Expert', [file], 'save');
    expect(saved.state).toBe('saved');
    f.edit('main', file, text);
    await saveBranch(store, workspace, lease, 'main', 'Coordinator', [file], 'main');

    replace(Buffer.from('bad'));
    try {
      const refused = await pushBranch(store, workspace, lease, 'one', 'equal-push').catch(error => error);
      expect(refused).toMatchObject({ code: 'PREIMAGE_UNAVAILABLE' });
      expect(group().pushedHead).toBeUndefined();
    } finally { replace(replacement); }
    expect(await pushBranch(store, workspace, lease, 'one', 'equal-push')).toMatchObject({ state: 'no_change' });
    expect(group().pushedHead).toBe(saved.head);
  } finally { f.close(); }
});

test('an overlapping coordinator draft blocks the entire push without being committed', async () => {
  const f = branchFixture();
  try {
    const { store, workspace, lease, initial } = f;
    f.seed('one');
    const draft = initial.replace('center=0', 'center=2');
    f.edit('main', file, draft);
    f.edit('one', file, initial.replace('center=0', 'center=1'));
    f.edit('one', 'notes.txt', 'independent');
    await saveBranch(store, workspace, lease, 'one', 'Expert', undefined, 'ready');
    const refused = await pushBranch(store, workspace, lease, 'one', 'submit');
    expect(refused).toMatchObject({ state: 'conflict', paths: [file], conflicts: [{ scope: 'draft' }] });
    expect(f.committed('main', file)).toBe(initial);
    expect(f.working('main', file)).toBe(draft);
    expect(f.working('main', 'notes.txt')).toBe(initial);
  } finally { f.close(); }
});
