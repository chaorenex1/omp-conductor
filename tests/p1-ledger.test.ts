import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { advanceBranch, revisionTree, saveRevision } from '../src/workspace/branch-state.ts';
import { fragmentHistory, ledger, readLedger, recordCheckpoint, recoverGroup, unfinished, workspaceSaves } from '../src/workspace/checkpoints.ts';
import { saveCollaboration } from '../src/collaboration/collaboration.ts';
import { contributionObjects, overlayTree, treeHash, type Fragment } from '../src/collaboration/contribution-replay.ts';
import { acquireBranchFence, assertSelectionSnapshot, assertSelectionTransaction, awaitOperationAttribution, beginOperation, endOperation,
  refreshSelection, selectContribution, SelectionRetryBudget, VerifiedSubmissionCheckFailure } from '../src/collaboration/contributions.ts';
import { branchWakeVersion } from '../src/workspace/operation-queue.ts';
import { bindAttempt, createPlanGroup, createPlanTicket, reservePlan, startAttempt, type SharedAssignment } from '../src/planning/plan.ts';
import { publishContribution } from '../src/publication/publication.ts';
import { mountWorkspace, type Workspace } from '../src/workspace/workspace.ts';
import { openWorkspaceStore, type WorkspaceLease, type WorkspaceState, type WorkspaceStore } from '../src/storage/workspace-store.ts';

const liveTest = test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1');
const files = ['source.txt', 'other.txt', 'carry.txt'];
const content = (cwd: string, path: string) => readFileSync(join(cwd, path), 'utf8');

function repository(source = 'source.txt: original\n') {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-ledger-'));
  try {
    git(root, ['init', '-b', 'fixture']).check();
    for (const path of files) writeFileSync(join(root, path), path === 'source.txt' ? source : `${path}: original\n`);
    git(root, ['add', '--', ...files]).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
    return { root, baseline: prepareBaseline(root) };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

interface MountedFixture {
  root: string;
  baseline: Baseline;
  store: WorkspaceStore;
  workspace: Workspace;
  lease: WorkspaceLease;
  cwd: string;
  a: SharedAssignment;
  b: SharedAssignment;
  save(attempt: SharedAssignment, key: string, path: string, bytes: string): Promise<Fragment>;
}

interface FixtureOptions { mode?: WorkspaceState['mode']; submissionCheck?: string; source?: string; }

async function nativeFixture(run: (input: MountedFixture) => Promise<void>, options: FixtureOptions = {}) {
  const input = await mountedFixture(options);
  try { return await run(input); }
  finally {
    await input.workspace.close();
    input.store.close();
    rmSync(input.root, { recursive: true, force: true });
  }
}

function interceptSnapshot(workspace: Workspace, snapshot: Workspace['snapshot']): Workspace {
  return new Proxy(workspace, { get(target, key) {
    if (key === 'snapshot') return snapshot;
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

async function mountedFixture({ submissionCheck, mode = 'isolated', source }: FixtureOptions): Promise<MountedFixture> {
  const { root, baseline } = repository(source);
  const store = openWorkspaceStore(root, mode);
  let workspace: Workspace | undefined;
  try {
    store.start('P1 ledger evidence');
    const lease = store.claimCoordinator('ledger');
    store.setBaseline(baseline, lease);
    const roles = { builder: 'Fixture expert' };
    const ids = store.mutate(board => {
      createPlanGroup(board, 'workers');
      return ['First', 'Second'].map(title => createPlanTicket(board, {
        group: 'workers', title, taskSummary: `${title}Draft`, reviewSummary: `${title}Review`, brief: 'Keep author attribution.',
        reviewer: '', role: 'builder', access: 'produce', criteria: ['Own changes only.'], resources: files, depends: [],
        submissionCheck: title === 'First' ? submissionCheck : undefined,
      }, roles).id);
    }, lease);
    const provider = workspace = await mountWorkspace(baseline, lease.runEpoch);
    const { cwd, rootIdentity } = await recoverGroup(store, provider, 'workers');
    const [a, b] = store.mutate((board, db) => reservePlan(board, db, ids, lease.session, roles).map((attempt, i) =>
      bindAttempt(board, startAttempt(board, attempt, cwd, rootIdentity), `ledger-expert-${i}`)), lease);
    async function save(attempt: SharedAssignment, key: string, path: string, bytes: string) {
      await beginOperation(store, provider, attempt, key, [path]);
      writeFileSync(join(cwd, path), bytes);
      return (await endOperation(store, provider, attempt, key, true)).changes[0]!;
    }
    return { root, baseline, store, workspace: provider, lease, cwd, a: a!, b: b!, save };
  } catch (error) {
    await workspace?.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

test('immutable published revisions preserve the baseline and distinguish equal trees from reused revision IDs', () => {
  const { root, baseline } = repository();
  const store = openWorkspaceStore(root, 'isolated');
  try {
    store.start('Revision IDs');
    const lease = store.claimCoordinator('ledger');
    store.setBaseline(baseline, lease);
    const objects = contributionObjects(root);
    const entry = { ...baseline.entries.find(file => file.path === 'source.txt')!, object: objects.write(Buffer.from('next')), size: 4, fileId: '2' };
    const initial = overlayTree(baseline.entries, []);
    const changed = overlayTree(baseline.entries, [entry]);
    store.mutate((_board, db) => {
      saveRevision(db, baseline, 'batch-1', changed);
      saveRevision(db, baseline, 'batch-2', changed);
      expect(() => saveRevision(db, baseline, 'batch-1', initial)).toThrow('REVISION_REUSED');
      expect(() => revisionTree(db, baseline, 'missing')).toThrow('UNKNOWN_REVISION');
      expect(objects.read(revisionTree(db, baseline, baseline.tree).get('source.txt')!).toString()).toBe('source.txt: original\n');
      for (const rev of ['batch-1', 'batch-2']) {
        const latest = revisionTree(db, baseline, rev).get('source.txt')!;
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
  const store = openWorkspaceStore(root, 'isolated');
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

liveTest('late branch installs published bytes, then restores the same checkpoint with the new epoch and generation', async () => {
  const { root, baseline } = repository();
  const store = openWorkspaceStore(root, 'isolated');
  let workspace: Workspace | undefined;
  try {
    store.start('Late mount and restore');
    let lease = store.claimCoordinator('before');
    store.setBaseline(baseline, lease);
    const objects = contributionObjects(root);
    const entry = { ...baseline.entries.find(file => file.path === 'source.txt')!, object: objects.write(Buffer.from('landed')), size: 6 };
    const born = 'published-before-attach';
    store.mutate((board, db) => {
      createPlanGroup(board, 'late');
      saveRevision(db, baseline, born, overlayTree(baseline.entries, [entry]));
      board.workspace!.head = born;
    }, lease);
    ledger(store, 'late', tx => advanceBranch(tx, born, undefined, [], []), lease);
    workspace = await mountWorkspace(baseline, lease.runEpoch);
    const first = await recoverGroup(store, workspace, 'late');
    expect(content(first.cwd, 'source.txt')).toBe('landed');
    const point = ledger(store, 'late', tx => tx.state.checkpoint!, lease);
    expect(point).toMatchObject({ head: born, seq: 1, epoch: lease.runEpoch, generation: 1 });
    await workspace.close();
    workspace = undefined;
    store.releaseCoordinator(lease);
    lease = store.claimCoordinator('after');
    workspace = await mountWorkspace(baseline, lease.runEpoch);
    const restored = await recoverGroup(store, workspace, 'late');
    expect(content(restored.cwd, 'source.txt')).toBe('landed');
    expect(content(root, 'source.txt')).toBe('source.txt: original\n');
    const rebound = ledger(store, 'late', tx => tx.state.checkpoint!, lease);
    expect(rebound).toMatchObject({ id: point.id, seq: point.seq, head: born, workRev: point.workRev, epoch: lease.runEpoch, generation: 2 });
    const again = await recoverGroup(store, workspace, 'late');
    expect(again).toEqual(restored);
    await workspace.close();
    workspace = undefined;
    store.releaseCoordinator(lease);
    lease = store.claimCoordinator('offline-advance');
    const next = 'published-while-offline';
    ledger(store, 'late', tx => {
      saveRevision(tx.db, baseline, next, overlayTree(baseline.entries, [{ ...entry, object: objects.write(Buffer.from('second')), size: 6 }]));
      tx.board.workspace!.head = next;
      advanceBranch(tx, next, undefined, [], []);
    }, lease);
    workspace = await mountWorkspace(baseline, lease.runEpoch);
    const offline = await recoverGroup(store, workspace, 'late');
    expect(content(offline.cwd, 'source.txt')).toBe('second');
    expect(ledger(store, 'late', tx => tx.state.checkpoint, lease)).toMatchObject({
      head: next, seq: point.seq + 1, generation: 3, epoch: lease.runEpoch, workRev: point.workRev + 1,
    });
  } finally {
    await workspace?.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);

liveTest('publication transition consumes only settled fragments; selection uses H while snapshot retains V0-relative history', () => nativeFixture(async input => {
  const { save, a, b, store, workspace, baseline, lease } = input;
  const selected = await save(a, 'publish', 'source.txt', 'already landed');
  const remaining = await save(b, 'keep-draft', 'other.txt', 'still a draft');
  const first = await selectContribution(store, workspace, a, ['source.txt']);
  const revision = 'first-published-batch';
  const fence = await acquireBranchFence(store, workspace, 'workers');
  try {
    ledger(store, 'workers', tx => {
      saveRevision(tx.db, baseline, revision, overlayTree(baseline.entries, first.changes));
      tx.board.workspace!.head = revision;
      advanceBranch(tx, revision, fence.checkpoint!, [remaining], [selected.id]);
    }, lease);
  } finally { fence.release(); }
  ledger(store, 'workers', tx => {
    expect(tx.state.checkpoint).toMatchObject({ id: first.checkpointId, head: revision, workRev: first.workRev + 1 });
    expect(fragmentHistory(tx).map(fragment => fragment.id)).toEqual([remaining.id]);
    const events = workspaceSaves(tx.db, lease.goalId, 0);
    expect(events.map(event => event.fragments[0]?.id)).toEqual([selected.id, remaining.id]);
    expect(events.at(-1)).toMatchObject({ head: baseline.tree, checkpointId: first.checkpointId });
    expect(workspaceSaves(tx.db, lease.goalId, events[0]!.seq)[0]?.fragments[0]?.attemptId).toBe(b.attemptId);
  }, lease);
  expect(await selectContribution(store, workspace, a, undefined, { changeIds: [selected.id] }).catch(error => error))
    .toMatchObject({ code: 'INVALID_SELECTION' });
  const next = await selectContribution(store, workspace, b, ['other.txt']);
  expect(next.head).toBe(revision);
  expect(next.proof.changes.map(entry => entry.path)).toEqual(['other.txt']);
  expect(next.changes.map(entry => entry.path)).toEqual(['other.txt', 'source.txt']);
  expect(content(next.cwd, 'source.txt')).toBe('already landed');
  expect(content(next.cwd, 'other.txt')).toBe('still a draft');
  expect(() => assertSelectionSnapshot(store, 'workers', next.id, first.changes)).toThrow('INVALID_SELECTION');
  store.mutate((board, db) => {
    const tree = revisionTree(db, baseline, revision);
    tree.set('carry.txt', { ...tree.get('carry.txt')!, object: contributionObjects(baseline.root).write(Buffer.from('new')), size: 3 });
    saveRevision(db, baseline, 'main-moved', tree);
    board.workspace!.head = 'main-moved';
  }, lease);
  let staleChecks = 0;
  expect(await selectContribution(store, workspace, b, ['other.txt'], { check() { staleChecks++; } }).catch(error => error))
    .toMatchObject({ code: 'NEEDS_SYNC' });
  expect(staleChecks).toBe(0);
}), 10_000);

liveTest('a later author publishes independently after prepended text, then corrects the same file back to V0', async () => {
  const source = 'original heading\nunique middle\nvalue = 0\noriginal ending\n';
  const changed = source.replace('value = 0', 'value = 1');
  const prefix = 'teammate-only prefix\n';
  await nativeFixture(async input => {
    const { a, b, baseline, cwd, root, store, workspace, save } = input;
    const [identity] = await workspace.inspect('workers', ['source.txt']);
    const earlier = await save(a, 'prepend', 'source.txt', prefix + source);
    const later = await save(b, 'later', 'source.txt', prefix + changed);
    const preview = await selectContribution(store, workspace, b, undefined, { changeIds: [later.id] });
    const normalized = preview.proof.selected![0]!;
    expect(preview.selected[0]?.files[0]?.spans?.[0]?.start).toBe(normalized.files[0]!.spans![0]!.start + Buffer.byteLength(prefix));
    expect(normalized).toMatchObject({ id: later.id, author: b.attemptId, revision: later.revision });
    expect(content(preview.cwd, 'source.txt')).toBe(changed);

    async function publish(changeId: string, outcome: 'ready' | 'submit') {
      const { goalId, goalRev, runEpoch } = store.view().workspace!;
      return publishContribution(store, workspace, b, {
        goalId, runEpoch, actorSid: b.sid!, attemptId: b.attemptId, opKey: changeId, expectedRevision: goalRev,
        kind: 'contribution', authRev: b.authRev, mountGeneration: b.generation, rootIdentity: b.rootIdentity,
      }, { outcome, summary: 'Verified isolated author change', evidence: ['WinFsp fixture'], changeIds: [changeId] });
    }

    expect(await publish(later.id, 'ready')).toMatchObject({ state: 'succeeded', result: { disposition: 'published' } });
    expect(content(root, 'source.txt')).toBe(changed);
    expect(content(cwd, 'source.txt')).toBe(prefix + changed);
    expect(store.view().publications?.at(-1)?.fragments[0]?.files).toEqual(normalized.files);

    const correction = await save(b, 'correct', 'source.txt', prefix + source);
    expect(correction.files[0]?.after?.fileId).toBe(identity!.fileId);
    const corrected = await selectContribution(store, workspace, b, undefined, { changeIds: [correction.id] });
    expect(corrected.proof.changes.map(entry => entry.path)).toEqual(['source.txt']);
    expect(corrected.changes).toEqual([]);
    expect(corrected.proof.candidateTree).toBe(treeHash(overlayTree(baseline.entries, corrected.changes)));
    expect(await publish(correction.id, 'submit')).toMatchObject({ state: 'succeeded', result: { disposition: 'published', sealed: true } });
    expect(content(root, 'source.txt')).toBe(source);
    expect(content(cwd, 'source.txt')).toBe(prefix + source);
    expect((await workspace.inspect('workers', ['source.txt']))[0]?.fileId).toBe(identity!.fileId);
    expect(ledger(store, a.group, tx => fragmentHistory(tx).map(fragment => [fragment.id, fragment.attemptId])))
      .toEqual([[earlier.id, a.attemptId]]);
  }, { source });
}, 12_000);

liveTest('P1 local mode records a physical draft and can replace it at the same native safe point', () => nativeFixture(async input => {
  const { a, save, cwd, workspace, store, baseline, lease } = input;
  const draft = await save(a, 'local-draft', 'source.txt', 'local native draft');
  expect(content(cwd, 'source.txt')).toBe('local native draft');
  const fence = await acquireBranchFence(store, workspace, 'workers');
  try {
    const previous = fence.checkpoint!;
    const point = await workspace.switchView!('workers', previous.generation, previous.seq, []);
    ledger(store, 'workers', tx => {
      expect(tx.board.workspace?.mode).toBe('local');
      advanceBranch(tx, baseline.tree, point, [], []);
      expect(fragmentHistory(tx)).toEqual([]);
      expect(workspaceSaves(tx.db, lease.goalId, 0)[0]?.fragments[0]?.id).toBe(draft.id);
    }, lease);
  } finally { fence.release(); }
  expect(content(cwd, 'source.txt')).toBe('source.txt: original\n');
  expect(content(input.root, 'source.txt')).toBe('source.txt: original\n');
}, { mode: 'local' }), 10_000);

liveTest('factual settlement after a pause still rejects changed joint author authorization', () => nativeFixture(async ({ a, b, save, store, workspace }) => {
  const first = await save(a, 'joint-a', 'source.txt', 'first author');
  const second = await save(b, 'joint-b', 'other.txt', 'second author');
  const changeIds = [first.id, second.id];
  expect(await selectContribution(store, workspace, a, undefined, { changeIds }).catch(error => error))
    .toMatchObject({ code: 'NEEDS_CONFIRMATION' });
  const selection = await selectContribution(store, workspace, b, undefined, { changeIds });
  const fence = await acquireBranchFence(store, workspace, 'workers');
  try {
    store.mutate((board, db) => {
      board.paused = true;
      expect(() => assertSelectionTransaction(board, db, b, selection, fence.token)).toThrow('cannot execute');
      assertSelectionTransaction(board, db, b, selection, fence.token, true);
      expect(() => assertSelectionTransaction(board, db, b, selection, 'unowned', true)).toThrow('STALE_SELECTION');
      const coauthor = board.tickets.find(ticket => ticket.id === a.id)!;
      coauthor.version++;
      expect(() => assertSelectionTransaction(board, db, b, selection, fence.token, true)).toThrow('spec version changed');
      coauthor.version--;
      coauthor.active!.authRev = a.authRev + 1;
      expect(() => assertSelectionTransaction(board, db, b, selection, fence.token, true)).toThrow('STALE_SELECTION');
    });
  } finally { fence.release(); }
}), 10_000);

liveTest('failed checks carry an atomic proof after unrelated saves but never authorize stale rework', async () => {
  const original = process.env.OMP_CONDUCTOR_P0_CHECKS;
  process.env.OMP_CONDUCTOR_P0_CHECKS = JSON.stringify({ 'fixture-failure': [process.execPath, '-e', 'process.exit(7)'] });
  try {
    await nativeFixture(async ({ a, b, save, store, workspace, baseline }) => {
      await save(a, 'checked-draft', 'source.txt', 'selected for checking');
      let snapshots = 0;
      const duringCheck = interceptSnapshot(workspace, async (id, changes) => {
        const cwd = await workspace.snapshot(id, changes);
        if (++snapshots === 2) await save(b, 'concurrent-unrelated', 'other.txt', 'concurrent draft');
        if (snapshots === 4) store.mutate((board, db) => {
          const tree = revisionTree(db, baseline, baseline.tree);
          tree.delete('carry.txt');
          saveRevision(db, baseline, 'main-after-check', tree);
          board.workspace!.head = 'main-after-check';
        });
        return cwd;
      });
      const blocked: unknown = await selectContribution(store, duringCheck, a, ['source.txt']).catch(error => error);
      expect(blocked).toBeInstanceOf(VerifiedSubmissionCheckFailure);
      if (!(blocked instanceof VerifiedSubmissionCheckFailure)) throw blocked;
      expect(blocked.failure).toMatchObject({
        exitCode: 7, candidateTree: blocked.selection.proof.candidateTree,
        tickets: [{ ticketId: a.id, attemptId: a.attemptId, version: a.version }],
      });
      expect(blocked.selection.proof.remainder[0]?.author).toBe(b.attemptId);
      store.mutate((board, db) => assertSelectionTransaction(board, db, a, blocked.selection));
      await save(b, 'after-check-proof', 'other.txt', 'new draft');
      expect(() => store.mutate((board, db) => assertSelectionTransaction(board, db, a, blocked.selection))).toThrow('STALE_SELECTION');
      expect(await selectContribution(store, duringCheck, a, ['source.txt']).catch(error => error)).toMatchObject({ code: 'NEEDS_SYNC' });
      expect(snapshots).toBe(4);
    }, { submissionCheck: 'fixture-failure' });
  } finally {
    if (original === undefined) delete process.env.OMP_CONDUCTOR_P0_CHECKS;
    else process.env.OMP_CONDUCTOR_P0_CHECKS = original;
  }
}, 10_000);

liveTest('unrelated saves add authors to the remainder without another candidate check or leaking draft bytes', () => nativeFixture(async input => {
  const { a, b, save, store, workspace } = input;
  await save(a, 'selected', 'source.txt', 'ready');
  let checked = 0;
  const expected: string[] = [];
  const selection = await selectContribution(store, workspace, a, ['source.txt'], { async check(cwd) {
    checked++;
    expect(content(cwd, 'source.txt')).toBe('ready');
    for (const [i, path] of ['carry.txt', 'other.txt'].entries()) {
      expected.push((await save(b, `unrelated-${i}`, path, `B draft ${i}`)).id);
      expect(content(cwd, path)).toBe(`${path}: original\n`);
    }
  } });
  expect(checked).toBe(1);
  expect(selection.proof.remainder.map(fragment => [fragment.id, fragment.author])).toEqual(expected.map(id => [id, b.attemptId]));
  const third = await save(b, 'later-unrelated', 'carry.txt', 'B updated draft');
  const fence = await acquireBranchFence(store, workspace, 'workers');
  try {
    const refreshed = refreshSelection(store, a, selection, fence);
    expect(refreshed.workRev).toBeGreaterThan(selection.workRev);
    expect(refreshed.proof.candidateTree).toBe(selection.proof.candidateTree);
    expect(refreshed.proof.remainder.at(-1)).toMatchObject({ id: third.id, author: b.attemptId });
    expect(content(refreshed.cwd, 'carry.txt')).toBe('carry.txt: original\n');
  } finally { fence.release(); }
}), 10_000);

liveTest('related churn spends a shared retry budget once and returns a durable wake cursor rather than rerunning a check under the fence', () => nativeFixture(async input => {
  const { a, b, save, store, workspace } = input;
  const original = 'selected line\nunchanged\nother line\n';
  // Set up two independent edits on the same file so a retry can still select A's original fragment.
  const before = await save(a, 'setup', 'source.txt', original);
  const initial = await selectContribution(store, workspace, a, ['source.txt']);
  const fence = await acquireBranchFence(store, workspace, 'workers');
  try {
    ledger(store, 'workers', tx => {
      const revision = 'churn-base';
      saveRevision(tx.db, input.baseline, revision, overlayTree(input.baseline.entries, initial.changes));
      tx.board.workspace!.head = revision;
      advanceBranch(tx, revision, fence.checkpoint!, [], [before.id]);
    });
  } finally { fence.release(); }
  await save(a, 'selected', 'source.txt', original.replace('selected line', 'selected by A'));
  const budget = new SelectionRetryBudget();
  expect(budget.retry()).toBe(true); // An upstream publication retry already spent one attempt.
  let previews = 0;
  let checks = 0;
  const ids = new Set<string>();
  const duringPreview = interceptSnapshot(workspace, async (id, changes) => {
    const snapshot = await workspace.snapshot(id, changes);
    if (!ids.has(id)) {
      ids.add(id);
      const n = ++previews;
      await save(b, `related-${n}`, 'source.txt', `selected by A\nunchanged\nB revision ${n}\n`);
    }
    return snapshot;
  });
  const failure = await selectContribution(store, duringPreview, a, ['source.txt'], {
    retryBudget: budget, check() { checks++; },
  }).catch(error => error);
  expect(previews).toBe(2);
  expect(checks).toBe(1);
  expect(failure).toMatchObject({ code: 'BUSY', evidence: { head: 'churn-base', wakeOn: { type: 'branch-available', groupId: 'workers' } } });
  expect(budget.safePoint()).toBe(false);
  expect(content(input.root, 'source.txt')).toBe('source.txt: original\n');
  const wake = failure.evidence.wakeOn.after;
  await save(b, 'wake', 'carry.txt', 'next wake');
  expect(store.mutate((board, db) => branchWakeVersion(board, db, 'workers'))).toBeGreaterThan(wake);
  const retried = await selectContribution(store, workspace, a, ['source.txt']);
  expect(content(retried.cwd, 'source.txt')).toBe('selected by A\nunchanged\nother line\n');
  expect(retried.proof.remainder).toHaveLength(3);
}), 10_000);

liveTest('first of two disjoint foreground writers receives its own committed collaboration before returning', () => nativeFixture(async fixture => {
  const { a, b, cwd, root, store, workspace } = fixture;
  const second = openWorkspaceStore(root, 'isolated');
  try {
    await beginOperation(store, workspace, a, 'foreground-a', ['source.txt']);
    await beginOperation(second, workspace, b, 'foreground-b', ['other.txt']);
    writeFileSync(join(cwd, 'source.txt'), 'first save');
    writeFileSync(join(cwd, 'other.txt'), 'second save');
    expect((await endOperation(store, workspace, a, 'foreground-a', true)).status).toBe('pending');
    expect(saveCollaboration(store, a, 'foreground-a')).toEqual([]);
    const first = awaitOperationAttribution(store, a, 'foreground-a');
    const last = await endOperation(second, workspace, b, 'foreground-b', false);
    const attributed = await first;
    expect(last.status).toBe('failed');
    expect(attributed).toMatchObject({ status: 'succeeded', checkpointId: last.checkpointId,
      changes: [{ attemptId: a.attemptId, callId: 'foreground-a' }] });
    expect(saveCollaboration(store, a, 'foreground-a')).toMatchObject([
      { kind: 'saved', callId: 'foreground-a', paths: ['source.txt'] },
    ]);
    expect(saveCollaboration(second, b, 'foreground-b')).toMatchObject([
      { kind: 'saved', callId: 'foreground-b', paths: ['other.txt'] },
    ]);
    expect((await awaitOperationAttribution(second, b, 'foreground-b')).status).toBe('failed');
  } finally { second.close(); }
}), 10_000);

liveTest('aborted or stalled foreground attribution preserves the terminal window and never waits on held jobs', () => nativeFixture(async ({ a, b, cwd, store, workspace }) => {
  await beginOperation(store, workspace, a, 'foreground', ['source.txt']);
  await beginOperation(store, workspace, b, 'background', ['other.txt']);
  writeFileSync(join(cwd, 'source.txt'), 'foreground save');
  expect((await endOperation(store, workspace, a, 'foreground', true)).status).toBe('pending');
  const stop = new AbortController();
  const cancelled = awaitOperationAttribution(store, a, 'foreground', stop.signal);
  stop.abort();
  expect(await cancelled).toMatchObject({ status: 'pending' });
  expect(await awaitOperationAttribution(store, a, 'foreground')).toMatchObject({ status: 'pending' });
  const waiting = awaitOperationAttribution(store, a, 'foreground');
  await endOperation(store, workspace, b, 'background', true, true, { ids: ['fixture-job'] });
  expect(await waiting).toMatchObject({ status: 'pending' });
  expect(saveCollaboration(store, a, 'foreground')).toEqual([]);
  await endOperation(store, workspace, b, 'background', true);
  expect(await awaitOperationAttribution(store, a, 'foreground')).toMatchObject({ status: 'succeeded' });
  expect(saveCollaboration(store, a, 'foreground')).toMatchObject([{ kind: 'saved', callId: 'foreground' }]);
}), 10_000);

liveTest('a late writer blocks the final safe point without holding a fence during checks', () => nativeFixture(async ({ a, b, save, store, workspace, cwd }) => {
  await save(a, 'ready', 'source.txt', 'selected');
  const budget = new SelectionRetryBudget();
  let checks = 0;
  const failure = await selectContribution(store, workspace, a, ['source.txt'], {
    retryBudget: budget,
    async check() {
      checks++;
      await beginOperation(store, workspace, b, 'stalled', ['other.txt']);
      writeFileSync(join(cwd, 'other.txt'), 'pending other author');
    },
  }).catch(error => error);
  expect(checks).toBe(1);
  expect(failure).toMatchObject({ code: 'BUSY', evidence: { blockers: [{ callId: 'stalled', attemptId: b.attemptId }] } });
  expect(budget.safePoint()).toBe(false);
  await endOperation(store, workspace, b, 'stalled', true);
  expect(store.mutate((board, db) => branchWakeVersion(board, db, 'workers'))).toBeGreaterThan(failure.evidence.wakeOn.after);
  const next = await selectContribution(store, workspace, a, ['source.txt']);
  expect(content(next.cwd, 'other.txt')).toBe('other.txt: original\n');
  expect(next.proof.remainder[0]?.author).toBe(b.attemptId);
}), 10_000);

liveTest('queued branch safe points are cancelable, FIFO, and cannot keep a stalled branch indefinitely', () => nativeFixture(async ({ store, workspace }) => {
  const held = await acquireBranchFence(store, workspace, 'workers');
  try {
    const abort = new AbortController();
    const cancelled = acquireBranchFence(store, workspace, 'workers', { wait: true, signal: abort.signal }).catch(error => error);
    abort.abort(new Error('cancelled safe point'));
    expect(await cancelled).toMatchObject({ message: 'cancelled safe point' });
    const blocked = await acquireBranchFence(store, workspace, 'workers', { wait: true }).catch(error => error);
    expect(blocked).toMatchObject({ code: 'BUSY', evidence: { fence: 'advance', wakeOn: { groupId: 'workers' } } });
    const old = acquireBranchFence(store, workspace, 'workers', { wait: true });
    held.release();
    expect(await acquireBranchFence(store, workspace, 'workers').catch(error => error)).toMatchObject({ code: 'BUSY' });
    const awarded = await old;
    try { expect(awarded.checkpoint?.id).toBe(held.checkpoint?.id); }
    finally { awarded.release(); }
    expect(store.mutate((board, db) => branchWakeVersion(board, db, 'workers'))).toBeGreaterThan(blocked.evidence.wakeOn.after);
  } finally { held.release(); }
}), 10_000);
