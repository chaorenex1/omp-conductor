import { expect, test } from 'bun:test';
import { checkpointBranch, readLedger } from '../src/workspace/checkpoints.ts';
import { saveBranch } from '../src/workspace/branch-state.ts';
import { visitVersionSources } from '../src/storage/version-store.ts';
import { branchFixture } from './branch-fixture.ts';

test('branch checkpoint preserves drafts without a commit; selected saves record the submitter only', async () => {
  const f = branchFixture();
  try {
    const { store, workspace, lease } = f;
    f.seed('one');
    f.edit('one', 'notes.txt', 'earlier background output');
    const point = await checkpointBranch(store, workspace, lease, 'one');
    expect(f.committed('one', 'notes.txt')).toBe(f.initial);
    const ledger = store.read((board, db) => readLedger(board, db, 'one')!.state.checkpoint!);
    expect(ledger).toMatchObject({ id: point.id, operationRefs: [] });
    expect(ledger.changes.map(entry => entry.path)).toEqual(['notes.txt']);
    const receipt = await saveBranch(store, workspace, lease, 'one', 'Member', undefined, 'save');
    expect(f.committed('one', 'notes.txt')).toBe('earlier background output');
    const origins: unknown[] = [];
    store.read((_, db) => visitVersionSources(db, f.baseline, lease.goalId, receipt.head, (revision, source) => {
      origins.push([revision, source]);
      return false;
    }));
    expect(origins).toEqual([[receipt.head, { kind: 'branch-commit', id: '["one","Member"]' }]]);
  } finally { f.close(); }
});

test('selected save ignores unrelated writers and excludes late writes from its immutable result', async () => {
  const f = branchFixture();
  try {
    const { store, workspace, lease } = f;
    f.seed('one');
    f.edit('one', 'notes.txt', 'selected');
    f.writers.set('one', 'later.txt');
    await expect(saveBranch(store, workspace, lease, 'one', 'Member', ['later.txt'], 'busy')).rejects.toMatchObject({
      code: 'WRITERS_PENDING', evidence: { paths: ['later.txt'] },
    });
    const checkpoint = workspace.checkpoint;
    workspace.checkpoint = async (group, paths) => {
      const stable = await checkpoint(group, paths);
      if (paths?.includes('notes.txt')) f.edit(group, 'notes.txt', 'late write');
      return stable;
    };
    const first = await saveBranch(store, workspace, lease, 'one', 'Member', ['notes.txt'], 'save');
    expect(f.committed('one', 'notes.txt')).toBe('selected');
    expect(f.working('one', 'notes.txt')).toBe('late write');
    expect(await saveBranch(store, workspace, lease, 'one', 'Member', ['notes.txt'], 'save')).toEqual(first);
    expect(await saveBranch(store, workspace, lease, 'one', 'Member', [], 'push only')).toMatchObject({ state: 'no_change', head: first.head });
  } finally { f.close(); }
});
