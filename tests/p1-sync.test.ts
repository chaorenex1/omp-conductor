import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { saveBranch, pushBranch, settleStoppedBranch, stoppedBranchRequest } from '../src/workspace/branch-state.ts';
import { ledger, readLedger, recoverGroup } from '../src/workspace/checkpoints.ts';
import { verifyMount, type StoppedBranchProof } from '../src/workspace/mount-verification.ts';
import { readVersionRefs } from '../src/storage/version-refs.ts';
import { mountWorkspace, nativeWorkspaceGroup, stoppedWorkspaceTail, WorkspaceTransportError,
  type Workspace } from '../src/workspace/workspace.ts';
import { branchFixture } from './branch-fixture.ts';

const file = 'src/x.txt';

test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1')('an automatically persisted native draft reopens after provider loss without a virtual commit', async () => {
  const f = branchFixture(false);
  const { store, lease, baseline, root, initial } = f;
  let workspace: Workspace | undefined;
  const start = () => mountWorkspace(baseline, lease.runEpoch, {
    instance: crypto.randomUUID(), teamId: lease.goalId, onSpawn() {},
  });
  try {
    store.mutate(board => {
      const head = board.workspace!.head!;
      (board.groups ??= []).push({ groupId: 'main', kind: 'main', name: 'main', head, syncedRev: head, source: { head, branch: 'fixture' },
        state: 'active', charterRev: 1, planRev: 1, mountGeneration: 1, workRev: 0, members: [] });
    }, lease);
    workspace = await start();
    const { cwd } = await recoverGroup(store, workspace, 'main');
    writeFileSync(join(cwd, file), 'authorless native draft');
    await workspace.close();
    workspace = undefined;
    const tail = stoppedWorkspaceTail(root, baseline.tree, nativeWorkspaceGroup('main', lease.goalId));
    expect(tail).toMatchObject({ dirty: false });
    const request = store.read((board, db) => stoppedBranchRequest(readLedger(board, db, 'main')!, tail), lease);
    const proof = await verifyMount<StoppedBranchProof>(request);
    expect(ledger(store, 'main', tx => settleStoppedBranch(tx, tail, proof), lease)).toBe(true);
    workspace = await start();
    const reopened = await recoverGroup(store, workspace, 'main');
    expect(readFileSync(join(reopened.cwd, file), 'utf8')).toBe('authorless native draft');
    expect(f.committed('main', file)).toBe(initial);
    expect(readFileSync(join(root, file), 'utf8')).toBe(initial);
  } finally {
    try { await workspace?.close(); }
    finally { f.close(); }
  }
});

test('push integrates just saved versions, preserves coordinator drafts and isolates existing forks', async () => {
  const f = branchFixture();
  try {
    const { store, workspace, lease, initial } = f;
    f.seed('one'); f.seed('two');
    f.edit('one', file, initial.replace('left=0', 'left=1'));
    f.edit('one', 'later.txt', 'unselected');
    f.edit('main', file, initial.replace('right=0', 'right=2'));
    const saved = await saveBranch(store, workspace, lease, 'one', 'Expert', [file], 'ready');
    expect(saved).toMatchObject({ state: 'saved', paths: [file] });
    const pushed = await pushBranch(store, workspace, lease, 'one', 'submit');
    expect(pushed).toMatchObject({ state: 'merged', paths: [file] });
    expect(f.committed('main', file)).toBe(initial.replace('left=0', 'left=1'));
    expect(f.working('main', file)).toBe(initial.replace('left=0', 'left=1').replace('right=0', 'right=2'));
    expect(f.working('two', file)).toBe(initial);
    expect(f.committed('one', 'later.txt')).toBe(initial);
    expect(f.working('one', 'later.txt')).toBe('unselected');
    expect(readFileSync(join(f.root, file), 'utf8')).toBe(initial);
    expect(store.read((board, db) => readVersionRefs(db, board).shared.revision)).toBe(pushed.head);
    expect(await pushBranch(store, workspace, lease, 'one', 'submit')).toEqual(pushed);
    expect(await pushBranch(store, workspace, lease, 'one', 'again')).toMatchObject({ state: 'no_change', head: pushed.head });
  } finally { f.close(); }
});

test('isolated branches keep their directory IDs across saves while repeated pushes share mainline scaffolding', async () => {
  const f = branchFixture();
  try {
    const { store, workspace, lease } = f;
    const root = 'stage-migrate', src = `${root}/src`, a = `${src}/a.ts`, b = `${src}/b.ts`, c = `${src}/c.ts`;
    for (const [group, id, path] of [['one', 100, a], ['two', 200, b]] as const) {
      f.seed(group);
      await workspace.switchView!(group, 1, 0, [root, src].map((path, i) =>
        ({ path, fileId: String(id + i), mode: 0o040000, object: null, size: 0 })));
      f.edit(group, path, group, String(id + 2));
      expect(await saveBranch(store, workspace, lease, group, group, [path], 'save'))
        .toMatchObject({ state: 'saved', paths: [root, src, path] });
    }
    const [first, second] = await Promise.all(['one', 'two'].map(group => pushBranch(store, workspace, lease, group, 'push')));
    expect(first).toMatchObject({ state: 'merged', paths: [root, src, a] });
    expect(second).toMatchObject({ state: 'merged', paths: [b] });
    expect(await pushBranch(store, workspace, lease, 'two', 'push')).toEqual(second);
    expect((await pushBranch(store, workspace, lease, 'two', 'again')).state).toBe('no_change');

    f.edit('two', b, 'updated', '202');
    f.edit('two', c, 'new', '203');
    expect(await saveBranch(store, workspace, lease, 'two', 'two', undefined, 'next-save'))
      .toMatchObject({ state: 'saved', paths: [b, c] });
    expect(await pushBranch(store, workspace, lease, 'two', 'next-push')).toMatchObject({ state: 'merged', paths: [b, c] });
    expect(f.committed('main', a)).toBe('one');
    expect(f.committed('main', b)).toBe('updated');
    expect(f.committed('main', c)).toBe('new');
    for (const [group, ids] of [['main', ['100', '101']], ['two', ['200', '201']]] as const) {
      const point = f.points.get(group)!;
      expect([root, src].map(path => point.changes.find(row => row.path === path)?.fileId)).toEqual([...ids]);
    }
    expect((await saveBranch(store, workspace, lease, 'main', 'Coordinator', undefined, 'check')).state).toBe('no_change');

    const main = f.points.get('main')!;
    await workspace.switchView!('main', 1, main.seq, [
      main.changes.find(row => row.path === root)!, { path: src, fileId: '300', mode: 0o040000, object: null, size: 0 },
    ]);
    await saveBranch(store, workspace, lease, 'main', 'Coordinator', undefined, 'replace');
    f.edit('two', `${src}/late.ts`, 'late', '204');
    await saveBranch(store, workspace, lease, 'two', 'two', undefined, 'late-save');
    expect((await pushBranch(store, workspace, lease, 'two', 'late-push')).state).toBe('conflict');
    expect(f.committed('main', `${src}/late.ts`)).toBeUndefined();
  } finally { f.close(); }
});

test('a fresh coordinator draft directory keeps its ID without committing its private children', async () => {
  const f = branchFixture();
  try {
    const { store, workspace, lease } = f;
    f.seed('one');
    for (const [group, fileId] of [['main', '100'], ['one', '200']] as const) {
      await workspace.switchView!(group, 1, 0, [{ path: 'fresh', fileId, mode: 0o040000, object: null, size: 0 }]);
      f.edit(group, `fresh/${group}`, group, `${fileId}1`);
    }
    await saveBranch(store, workspace, lease, 'one', 'one', undefined, 'save');
    f.afterSwitch(() => { throw new WorkspaceTransportError('Reply lost after switch.'); });
    await expect(pushBranch(store, workspace, lease, 'one', 'push')).rejects.toMatchObject({ code: 'UNCONFIRMED_TAIL' });
    expect(await pushBranch(store, workspace, lease, 'one', 'push')).toMatchObject({ state: 'merged', paths: ['fresh', 'fresh/one'] });
    expect(f.committed('main', 'fresh/main')).toBeUndefined();
    expect(f.working('main', 'fresh/main')).toBe('main');
    expect(f.points.get('main')!.changes.find(row => row.path === 'fresh')?.fileId).toBe('100');
    expect(await saveBranch(store, workspace, lease, 'main', 'Coordinator', undefined, 'draft'))
      .toMatchObject({ state: 'saved', paths: ['fresh/main'] });
    f.edit('one', 'fresh/next', 'next', '2002');
    await saveBranch(store, workspace, lease, 'one', 'one', undefined, 'next');
    expect(await pushBranch(store, workspace, lease, 'one', 'next')).toMatchObject({ state: 'merged', paths: ['fresh/next'] });
    expect(f.committed('main', 'fresh/main')).toBe('main');
  } finally { f.close(); }
});

test('a lost native switch reply announces the installed changes once, after the original push settles', async () => {
  const f = branchFixture();
  try {
    const { store, workspace, lease } = f;
    f.seed('one');
    f.edit('one', file, 'new content');
    f.edit('one', 'new.txt', 'new file');
    const point = f.points.get('one')!;
    await workspace.switchView!('one', 1, point.seq, [...point.changes, { path: 'notes.txt', mode: 0, object: null, size: 0 }]);
    await saveBranch(store, workspace, lease, 'one', 'Expert', undefined, 'ready');
    const notices: unknown[] = [];
    const push = () => pushBranch(store, workspace, lease, 'one', 'submit', undefined, undefined, async (cwd, changes) => {
      notices.push({ cwd, changes, committed: f.committed('main', file) });
      throw new Error('Language service unavailable after commit');
    });
    f.afterSwitch(() => { throw new WorkspaceTransportError('Reply lost after switch.'); });
    await expect(push()).rejects.toMatchObject({ code: 'UNCONFIRMED_TAIL' });
    expect(notices).toEqual([]);
    const applied = f.points.get('main')!;
    f.edit('main', 'later.txt', 'coordinator wrote after the switch');
    const installed = f.points.get('main')!;
    expect(installed.seq).toBeGreaterThan(applied.seq);
    expect(f.committed('main', file)).toBe(f.initial);
    const receipt = await push();
    expect(receipt).toMatchObject({ state: 'merged', paths: ['new.txt', 'notes.txt', file] });
    expect(await push()).toEqual(receipt);
    expect(notices).toEqual([{ cwd: join(f.root, '.view-main'), committed: 'new content', changes: [
      { path: 'new.txt', kind: 'created' }, { path: 'notes.txt', kind: 'deleted' }, { path: file, kind: 'changed' },
    ] }]);
    expect(f.points.get('main')).toEqual(installed);
    expect(f.committed('main', file)).toBe('new content');
    expect(f.working('main', 'later.txt')).toBe('coordinator wrote after the switch');
    expect(f.committed('main', 'later.txt')).toBe(f.initial);
  } finally { f.close(); }
});

test('committing identical mounted bytes does not announce an edit', async () => {
  const f = branchFixture();
  try {
    const { store, workspace, lease } = f;
    f.seed('one');
    f.edit('one', file, 'already present');
    f.edit('main', file, 'already present');
    const mounted = f.points.get('main');
    await saveBranch(store, workspace, lease, 'one', 'Expert', undefined, 'ready');
    const notices: unknown[] = [];
    const result = await pushBranch(store, workspace, lease, 'one', 'submit', undefined, undefined, async (_cwd, changes) => {
      notices.push(changes);
    });
    expect(result).toMatchObject({ state: 'merged', paths: [file] });
    expect(f.committed('main', file)).toBe('already present');
    expect(f.points.get('main')).toEqual(mounted);
    expect(notices).toEqual([]);
  } finally { f.close(); }
});

test('concurrent pushes recompare against the advanced mainline', async () => {
  const f = branchFixture();
  try {
    const { store, workspace, lease, initial } = f;
    f.seed('one'); f.seed('two');
    f.edit('one', file, initial.replace('left=0', 'left=1'));
    f.edit('two', file, initial.replace('center=0', 'center=2'));
    await saveBranch(store, workspace, lease, 'one', 'one', undefined, 'save');
    await saveBranch(store, workspace, lease, 'two', 'two', undefined, 'save');
    const results = await Promise.all([
      pushBranch(store, workspace, lease, 'one', 'same-key'), pushBranch(store, workspace, lease, 'two', 'same-key'),
    ]);
    expect(results.map(result => result.state)).toEqual(['merged', 'merged']);
    expect(f.committed('main', file)).toBe(initial.replace('left=0', 'left=1').replace('center=0', 'center=2'));
  } finally { f.close(); }
});
