import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { contributionObjects, overlayTree } from '../src/collaboration/contribution-replay.ts';
import { createPlanGroup } from '../src/planning/plan.ts';
import { readContent } from '../src/storage/content-objects.ts';
import { visitVersionSources } from '../src/storage/version-store.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { insertRevision, prepareRevision, revisionEntry, revisionTree, saveBranch } from '../src/workspace/branch-state.ts';
import { fragmentHistory, ledger, readLedger, recordCheckpoint, unfinished } from '../src/workspace/checkpoints.ts';
import { branchFixture } from './branch-fixture.ts';

function repository() {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-ledger-'));
  try {
    git(root, ['init', '-b', 'fixture']).check();
    writeFileSync(join(root, 'source.txt'), 'source.txt: original\n');
    git(root, ['add', '--', 'source.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
    return { root, baseline: prepareBaseline(root) };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

test('immutable published revisions preserve the baseline and distinguish equal trees from reused revision IDs', () => {
  const { root, baseline } = repository();
  const store = openWorkspaceStore(root);
  try {
    store.start('Revision IDs');
    const lease = store.claimCoordinator('ledger');
    store.setBaseline(baseline, lease);
    const objects = contributionObjects(root);
    const entry = { ...baseline.entries.find(file => file.path === 'source.txt')!, object: objects.write(Buffer.from('next')), size: 4, fileId: '2' };
    const initial = overlayTree(baseline.entries, []);
    const changed = overlayTree(baseline.entries, [entry]);
    store.mutate((_board, db) => {
      const { goalId } = lease;
      const one = { goalId, parent: baseline.tree, before: initial, source: { kind: 'fixture', id: 'batch-1' } };
      insertRevision(db, prepareRevision(baseline, 'batch-1', changed, one));
      insertRevision(db, prepareRevision(baseline, 'batch-2', changed,
        { goalId, parent: 'batch-1', before: changed, source: { kind: 'fixture', id: 'batch-2' } }));
      expect(() => insertRevision(db, prepareRevision(baseline, 'batch-1', initial, one))).toThrow('REVISION_REUSED');
      expect(() => revisionTree(db, baseline, 'missing', goalId)).toThrow('UNKNOWN_REVISION');
      expect(objects.read(revisionTree(db, baseline, baseline.tree, goalId).get('source.txt')!).toString()).toBe('source.txt: original\n');
      for (const rev of ['batch-1', 'batch-2']) {
        const latest = revisionTree(db, baseline, rev, goalId).get('source.txt')!;
        expect(objects.read(latest).toString()).toBe('next');
        expect(latest.fileId).toBe(entry.fileId);
      }
    }, lease);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('read-only ledger reports archived proof and never creates missing evidence', () => {
  const { root, baseline } = repository();
  const store = openWorkspaceStore(root);
  try {
    store.start('Archived evidence');
    const lease = store.claimCoordinator('archive');
    store.setBaseline(baseline, lease);
    store.mutate(board => { createPlanGroup(board, 'archived'); }, lease);
    const id = 'f'.repeat(64);
    store.read((board, db) => {
      db.exec('PRAGMA query_only=ON');
      try {
        expect(readLedger(board, db, 'archived')).toBeUndefined();
        board.groups![0]!.checkpointId = id;
        expect(() => readLedger(board, db, 'archived')).toThrow('AUDIT_UNKNOWN');
      } finally { db.exec('PRAGMA query_only=OFF'); }
    });
    ledger(store, 'archived', tx => recordCheckpoint(tx, { id, seq: 2, changes: [], revisions: [] }, false, []), lease);
    store.mutate(board => { board.closed = true; }, lease);
    store.releaseCoordinator(lease);
    store.read((board, db) => {
      db.exec('PRAGMA query_only=ON');
      try {
        expect(board.closed).toBe(true);
        expect(board.workspace?.coordinator).toBeUndefined();
        const tx = readLedger(board, db, 'archived')!;
        expect(tx.state.checkpoint).toMatchObject({ id, seq: 2, head: baseline.tree, epoch: lease.runEpoch });
        expect(unfinished(tx)).toEqual([]);
        expect(fragmentHistory(tx)).toEqual([]);
        board.groups![0]!.checkpointId = '0'.repeat(64);
        expect(() => readLedger(board, db, 'archived')).toThrow('AUDIT_UNKNOWN');
      } finally { db.exec('PRAGMA query_only=OFF'); }
    });
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('saved operation receipts replay their original immutable result after reopening the store', async () => {
  const f = branchFixture();
  const { lease, root, store, workspace, baseline } = f;
  try {
    f.seed('one');
    f.edit('one', 'notes.txt', 'first saved version');
    const first = await saveBranch(store, workspace, lease, 'one', 'Expert', ['notes.txt'], 'first');
    expect(first.state).toBe('saved');
    f.edit('one', 'notes.txt', 'second saved version');
    const second = await saveBranch(store, workspace, lease, 'one', 'Expert', ['notes.txt'], 'second');
    expect(second.head).not.toBe(first.head);

    const reopened = openWorkspaceStore(root, lease.goalId);
    try {
      expect(await saveBranch(reopened, workspace, lease, 'one', 'Expert', ['notes.txt'], 'first')).toEqual(first);
      await expect(saveBranch(reopened, workspace, lease, 'one', 'Expert', ['later.txt'], 'first'))
        .rejects.toMatchObject({ code: 'REPLAY_MISMATCH' });
      const history: string[] = [];
      reopened.read((board, db) => {
        const branch = readLedger(board, db, 'one')!;
        expect(branch.group.head).toBe(second.head);
        for (const [revision, text] of [[first.head, 'first saved version'], [second.head, 'second saved version']] as const) {
          const entry = revisionEntry(db, baseline, revision, 'notes.txt', lease.goalId)!;
          expect(readContent(root, entry.object!, entry.size).toString()).toBe(text);
        }
        visitVersionSources(db, baseline, lease.goalId, branch.group.head, (revision, source) => {
          if (source.kind === 'branch-commit') history.push(revision);
          return true;
        });
      });
      expect(history).toEqual([second.head, first.head]);
    } finally { reopened.close(); }
  } finally { f.close(); }
});
