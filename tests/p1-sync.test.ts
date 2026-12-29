import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { saveBranch, pushBranch, settleStoppedBranch } from '../src/workspace/branch-state.ts';
import { ledger, recoverGroup } from '../src/workspace/checkpoints.ts';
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
    expect(ledger(store, 'main', tx => settleStoppedBranch(tx, tail), lease)).toBe(true);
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

test('a lost native switch reply settles the original push without applying it again', async () => {
  const f = branchFixture();
  try {
    const { store, workspace, lease } = f;
    f.seed('one');
    f.edit('one', file, 'new content');
    await saveBranch(store, workspace, lease, 'one', 'Expert', undefined, 'ready');
    f.afterSwitch(() => { throw new WorkspaceTransportError('Reply lost after switch.'); });
    await expect(pushBranch(store, workspace, lease, 'one', 'submit')).rejects.toMatchObject({ code: 'UNCONFIRMED_TAIL' });
    const applied = f.points.get('main')!;
    f.edit('main', 'later.txt', 'coordinator wrote after the switch');
    const installed = f.points.get('main')!;
    expect(installed.seq).toBeGreaterThan(applied.seq);
    expect(f.committed('main', file)).toBe(f.initial);
    expect(await pushBranch(store, workspace, lease, 'one', 'submit')).toMatchObject({ state: 'merged', paths: [file] });
    expect(f.points.get('main')).toEqual(installed);
    expect(f.committed('main', file)).toBe('new content');
    expect(f.working('main', 'later.txt')).toBe('coordinator wrote after the switch');
    expect(f.committed('main', 'later.txt')).toBe(f.initial);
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
