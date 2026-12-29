import { grep } from '@oh-my-pi/pi-natives';
import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { initializeContentObjects, readContent, writeContent } from '../src/storage/content-objects.ts';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { checkedCapture, commitWindows, fragmentHistory, getCall, ledger, prepareWindows, putCall, recordCheckpoint,
  recoverGroup, type CheckpointWorkspace, type OperationRecord } from '../src/workspace/checkpoints.ts';
import { contributionObjects, describeDelta, fragmentFiles, fragmentPrerequisites, overlayTree, proveReplay,
  treeDeltas, type ContributionObjects, type FileDelta, type Fragment } from '../src/collaboration/contribution-replay.ts';
import { acquireBranchFence, assertAttemptDrained, assertAttemptDrainedTransaction, beginOperation, endOperation,
  reconcileTerminalOperations, selectContribution } from '../src/collaboration/contributions.ts';
import { bindAttempt, createPlanGroup, startAttempt, type SharedAssignment } from '../src/planning/plan.ts';
import { beginExecution } from './execution-fixture.ts';
import { epochRecoveryStatus, reconcileEpoch } from '../src/storage/epoch-recovery.ts';
import { connectProvider, serveProvider } from '../src/workspace/provider.ts';
import { mountWorkspace, workspaceBackend, type Workspace, type WorkspaceCheckpoint, type WorkspaceEntry,
  type WorkspaceStatus } from '../src/workspace/workspace.ts';
import { openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';

const roots: string[] = [];
const stores = new Set<WorkspaceStore>();
afterEach(() => {
  for (const store of stores) store.close();
  stores.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'conductor-contribution-'));
  roots.push(root);
  initializeContentObjects(root);
  function entry(path: string, content: string | Buffer, revision = '0', fileId = '2', baseFileId?: string): WorkspaceEntry {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    return { path, mode: 0o100644, object: writeContent(root, bytes), size: bytes.length, revision, fileId, baseFileId };
  }
  return { entry, objects: contributionObjects(root), root };
}

async function withSnapshotAttempt(run: (input: {
  baseline: Baseline; store: WorkspaceStore; workspace: Workspace; lease: WorkspaceLease; attempt: SharedAssignment; cwd: string;
}) => Promise<void>) {
  const { root } = fixture();
  git(root, ['init', '-b', 'fixture']).check();
  mkdirSync(join(root, 'd', 'sub'), { recursive: true });
  writeFileSync(join(root, 'd', 'sub', 'x.txt'), 'retained descendant');
  writeFileSync(join(root, 'd', 'obsolete.txt'), 'old parent file');
  writeFileSync(join(root, 'cold.txt'), 'snapshot-needle baseline');
  writeFileSync(join(root, 'note.txt'), 'original note');
  git(root, ['add', '--', 'd', 'cold.txt', 'note.txt']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
  const baseline = prepareBaseline(root);
  const store = openWorkspaceStore(root, 'isolated');
  stores.add(store);
  store.start('Verified snapshot');
  const lease = store.claimCoordinator('coordinator');
  store.setBaseline(baseline, lease);
  store.mutate(board => { createPlanGroup(board, 'workers', { memberNames: ['BuildCandidate'] }); }, lease);
  const workspace = await mountWorkspace(baseline, lease.runEpoch);
  try {
    const { cwd, rootIdentity } = await recoverGroup(store, workspace, 'workers');
    const attempt = store.mutate(board => {
      const reservation = beginExecution(board, { name: 'BuildCandidate', parentSid: lease.session });
      return bindAttempt(board, startAttempt(board, reservation, cwd, rootIdentity), 'fixture-session');
    }, lease);
    await run({ baseline, store, workspace, lease, attempt, cwd });
  } finally { await workspace.close(); }
}

function checkpoint(digit: string, seq: number, changes: WorkspaceEntry[] = [],
  revisions = changes.map(({ path, revision }) => ({ path, revision }))): WorkspaceCheckpoint {
  return { id: digit.repeat(64), seq, changes, revisions };
}

function fragment(id: string, who: string, files: FileDelta[], previous: Fragment[], objects: ContributionObjects): Fragment {
  const delta: Fragment = { id, attemptId: who, member: who, ticketId: who, callId: id, files: files.map(file => describeDelta(file, objects)),
    revision: 1, specRev: 1, seq: previous.length + 1, prerequisites: [], status: 'eligible' };
  delta.prerequisites = fragmentPrerequisites(previous, delta);
  previous.push(delta);
  return delta;
}

for (const reverse of [false, true]) test(`same-file selection in both directions, ${reverse ? 'bottom' : 'top'} edit first`, () => {
  const { entry, objects } = fixture();
  const path = 'story.txt';
  const seed = '旧稿\r\nseparator\r\nold bottom\r\n';
  const onlyA = 'A has two\r\nnew lines\r\nseparator\r\nold bottom\r\n';
  const onlyB = '旧稿\r\nseparator\r\nB';
  const both = 'A has two\r\nnew lines\r\nseparator\r\nB';
  // The fixed baseline has Git identities, not WinFsp identities.
  const original = entry(path, seed);
  const base = overlayTree([{ path, mode: original.mode, object: original.object, size: original.size }], []);
  const first = overlayTree([], [entry(path, reverse ? onlyB : onlyA, '1', '2', '2')]);
  const work = overlayTree([], [entry(path, both, '2', '2', '2')]);
  const history: Fragment[] = [];
  fragment(reverse ? 'b' : 'a', reverse ? 'B' : 'A', treeDeltas(base, first), history, objects);
  fragment(reverse ? 'a' : 'b', reverse ? 'A' : 'B', treeDeltas(first, work), history, objects);
  for (const [id, expected, remaining, author] of [['a', onlyA, 'b', 'B'], ['b', onlyB, 'a', 'A']] as const) {
    const proof = proveReplay(base, work, history, new Set([id]), objects);
    expect(objects.read(proof.changes[0]!).toString()).toBe(expected);
    expect(proof.remainder.map(entry => [entry.id, entry.author])).toEqual([[remaining, author]]);
    expect(objects.read(proof.remainder[0]!.files[0]!.before!).toString()).toBe(expected);
    expect(objects.read(proof.remainder[0]!.files[0]!.after!).toString()).toBe(both);
    expect(objects.read(work.get(path)!).toString()).toBe(both);
    expect(proof.changes[0]?.fileId).toBe('2');
  }
});

test('disjoint edits on one line can be handed off separately with their authors intact', () => {
  const { entry, objects } = fixture();
  const path = 'source.txt';
  const before = 'x=123; middle; y=789\n';
  const onlyA = 'x=ABC; middle; y=789\n';
  const onlyB = 'x=123; middle; y=XYZ\n';
  const both = 'x=ABC; middle; y=XYZ\n';
  const base = overlayTree([], [entry(path, before)]);
  const first = overlayTree([], [entry(path, onlyA, '1')]);
  const work = overlayTree([], [entry(path, both, '2')]);
  const history: Fragment[] = [];
  fragment('a', 'writer-a', treeDeltas(base, first), history, objects);
  fragment('b', 'writer-b', treeDeltas(first, work), history, objects);
  for (const [selected, own, other, author] of [['a', onlyA, 'b', 'writer-b'], ['b', onlyB, 'a', 'writer-a']] as const) {
    const result = proveReplay(base, work, history, new Set([selected]), objects);
    expect(objects.read(result.changes[0]!).toString()).toBe(own);
    const [remaining] = result.remainder;
    expect(remaining).toMatchObject({ id: other, author });
    expect(objects.read(remaining!.files[0]!.before!).toString()).toBe(own);
    expect(objects.read(remaining!.files[0]!.after!).toString()).toBe(both);
  }
});

test('separate hunks from one save do not absorb an intervening editor', () => {
  const { entry, objects } = fixture();
  const base = overlayTree([], [entry('source', 'old\nanchor one\nworking\nanchor two\nlast\n')]);
  const first = overlayTree([], [entry('source', 'first writer\nanchor one\nworking\nanchor two\nlonger end\n', '1')]);
  const work = overlayTree([], [entry('source', 'first writer\nanchor one\nsecond writer\nanchor two\nlonger end\n', '2')]);
  const history: Fragment[] = [];
  fragment('A', 'A', treeDeltas(base, first), history, objects);
  fragment('B', 'B', treeDeltas(first, work), history, objects);
  const proof = proveReplay(base, work, history, new Set(['B']), objects);
  expect(objects.read(proof.changes[0]!).toString()).toBe('old\nanchor one\nsecond writer\nanchor two\nlast\n');
});

test('replacing a file with the same bytes does not transfer its identity or bypass a dependency', () => {
  const { entry, objects } = fixture();
  const old = entry('file', 'initial\n');
  const base = overlayTree([{ path: old.path, mode: old.mode, object: old.object, size: old.size }], []);
  const replaced = overlayTree([], [entry('file', 'initial\n', '1', '9', '2')]);
  const work = overlayTree([], [entry('file', 'initial\nadditional\n', '2', '9', '2')]);
  const history: Fragment[] = [];
  fragment('replacement', 'A', treeDeltas(base, replaced), history, objects);
  const extension = fragment('extension', 'B', treeDeltas(replaced, work), history, objects);
  expect(extension.prerequisites).toEqual(['replacement']);
  expect(() => proveReplay(base, work, history, new Set(['extension']), objects)).toThrow(/NEEDS_INPUT.*replacement/);
  expect(proveReplay(base, work, history, new Set(['replacement']), objects).changes[0]?.fileId).toBe('9');
});

test('new files, binary changes and moves do not synthesize a preimage or partial rename', () => {
  const { entry, objects } = fixture();
  const baseline = overlayTree([], [entry('before', Buffer.from([0, 1, 128]))]);
  const moved = overlayTree([], [entry('after', Buffer.from([0, 1, 128]), '1')]);
  const work = overlayTree([], [entry('after', Buffer.from([0, 9, 128]), '2')]);
  const history: Fragment[] = [];
  const moves = fragmentFiles(treeDeltas(baseline, moved));
  expect(moves.map(piece => piece.map(file => file.path))).toEqual([['after', 'before']]);
  fragment('move', 'A', moves[0]!, history, objects);
  fragment('binary', 'B', treeDeltas(moved, work), history, objects);
  expect(() => proveReplay(baseline, work, history, new Set(['binary']), objects)).toThrow(/NEEDS_INPUT.*move/);
  expect(() => proveReplay(baseline, work, history.slice(0, 1), new Set(['move']), objects)).toThrow(/AUDIT_UNKNOWN/);
  const created = overlayTree([], [entry('created', 'new\n', '1', '3')]);
  const extended = overlayTree([], [entry('created', 'new\nmore\n', '2', '3')]);
  const creations: Fragment[] = [];
  fragment('create', 'A', treeDeltas(new Map(), created), creations, objects);
  fragment('extend', 'B', treeDeltas(created, extended), creations, objects);
  expect(() => proveReplay(new Map(), extended, creations, new Set(['extend']), objects)).toThrow(/NEEDS_INPUT.*create/);
});

test('overlapping same-file edits and competing insertion anchors require the earlier contribution', () => {
  const { entry, objects } = fixture();
  for (const [base, prior, current] of [['alpha beta', 'alpha A', 'alpha B'], ['alpha', 'alpha A', 'alpha B A']]) {
    const baseline = overlayTree([], [entry('shared', base!)]);
    const first = overlayTree([], [entry('shared', prior!, '1')]);
    const work = overlayTree([], [entry('shared', current!, '2')]);
    const history: Fragment[] = [];
    fragment('first', 'A', treeDeltas(baseline, first), history, objects);
    fragment('later', 'B', treeDeltas(first, work), history, objects);
    expect(() => proveReplay(baseline, work, history, new Set(['later']), objects)).toThrow(/NEEDS_INPUT.*first/);
  }
});

test('repeating content cannot assign either a duplicate insertion or a duplicate deletion to a guessed coordinate', () => {
  const { entry, objects } = fixture();
  for (const [base, prior, current] of [['x\n', 'x\nx\n', 'B\nx\n'], ['x\nx\n', 'x\n', 'B\n'], ['x', 'xx', 'Bx']] as const) {
    const baseline = overlayTree([], [entry('shared', base)]);
    const first = overlayTree([], [entry('shared', prior, '1')]);
    const work = overlayTree([], [entry('shared', current, '2')]);
    const history: Fragment[] = [];
    fragment('ambiguous', 'A', treeDeltas(baseline, first), history, objects);
    fragment('dependent', 'B', treeDeltas(first, work), history, objects);
    expect(() => proveReplay(baseline, work, history, new Set(['dependent']), objects)).toThrow(/NEEDS_INPUT.*ambiguous/);
    const joint = proveReplay(baseline, work, history, new Set(['ambiguous', 'dependent']), objects);
    expect(objects.read(joint.changes[0]!).toString()).toBe(current);
  }
});

test('large-file replay retains disjoint edits when unique surrounding lines bound the alignment', () => {
  const { entry, objects } = fixture();
  const head = Array.from({ length: 550 }, (_, index) => `line ${index}\n`).join('');
  const baseline = overlayTree([], [entry('source', head + 'top\nseparator\nbottom\n')]);
  const first = overlayTree([], [entry('source', head + 'changed top\nseparator\nbottom\n', '1')]);
  const work = overlayTree([], [entry('source', head + 'changed top\nseparator\nchanged bottom\n', '2')]);
  const history: Fragment[] = [];
  fragment('first', 'A', treeDeltas(baseline, first), history, objects);
  fragment('second', 'B', treeDeltas(first, work), history, objects);
  const proof = proveReplay(baseline, work, history, new Set(['second']), objects);
  expect(objects.read(proof.changes[0]!).toString()).toBe(head + 'top\nseparator\nchanged bottom\n');
});

test('SQLite checkpoint preserves separate disjoint authors, failed writes and unattributed changes after reopening', () => {
  const { entry, root, objects } = fixture();
  git(root, ['init', '-b', 'fixture']).check();
  for (const name of ['a.txt', 'b.txt', 'outside.txt']) writeFileSync(join(root, name), `${name} before\n`);
  git(root, ['add', '--', 'a.txt', 'b.txt', 'outside.txt']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
  const baseline = prepareBaseline(root);
  const store = openWorkspaceStore(root, 'isolated');
  stores.add(store);
  store.start('Contribution checkpoint');
  const lease = store.claimCoordinator('coordinator');
  store.setBaseline(baseline, lease);
  store.mutate(board => createPlanGroup(board, 'workers'), lease);
  const first = checkpoint('a', 0);
  const next = checkpoint('b', 4, [entry('a.txt', 'first expert\n', '1', '2', '2'),
    entry('b.txt', 'failed expert\n', '2', '3', '3'), entry('outside.txt', 'unknown writer\n', '4', '4', '4')]);
  const key = { goalId: lease.goalId, groupId: 'workers' };
  const calls = ([['a.txt', 'SaveDraft'], ['b.txt', 'RejectedSave']] as const).map(([path, name], index): OperationRecord => ({
    callId: `call-${index}`, paths: [path],
    start: { id: first.id, seq: 0 }, phase: 'terminal', terminalSeq: index + 1, success: !index,
    attempt: { id: `T${index}`, member: name,
      role: 'task', session: 'coordinator', phase: 'work', group: 'workers', attemptId: `writer-${index}`, version: 1, runEpoch: lease.runEpoch } }));
  const a = calls[0]!, b = calls[1]!;
  const onlyA = checkpoint('b', 4, [next.changes[0]!]);
  const overlapping = prepareWindows(key, baseline, first, [], onlyA, [a, { ...b, paths: ['a.txt'] }]);
  expect(overlapping.fragments.map(fragment => fragment.attemptId)).toEqual([null]);
  const pastTerminal = prepareWindows(key, baseline, first, [], onlyA, [{ ...a, terminalSeq: 0 }]);
  expect(pastTerminal.fragments.map(fragment => fragment.attemptId)).toEqual([null]);
  // Reversions and deletion of overlay-only files are absent from the net overlay.
  const priorDelta = checkpoint('d', 4, [entry('a.txt', 'old draft\n', '3', '2', '2'), entry('new.txt', 'new draft\n', '4', '5')]);
  const scope = { ...a, paths: ['a.txt', 'new.txt'], start: { id: priorDelta.id, seq: 4 }, terminalSeq: 6 };
  const missing = prepareWindows(key, baseline, priorDelta, [], checkpoint('e', 8), [scope]);
  expect(missing.fragments.map(fragment => fragment.status)).toEqual(['unknown', 'unknown']);
  const afterTerminal = checkpoint('e', 8, [], [{ path: 'a.txt', revision: '7' }, { path: 'new.txt', revision: '8' }]);
  const late = prepareWindows(key, baseline, priorDelta, [], afterTerminal, [scope]);
  expect(late.fragments.map(fragment => fragment.status)).toEqual(['unknown', 'unknown']);
  const duringCall = checkpoint('f', 8, [], [{ path: 'a.txt', revision: '5' }, { path: 'new.txt', revision: '6' }]);
  const authored = prepareWindows(key, baseline, priorDelta, [], duringCall, [scope]);
  expect(authored.fragments.map(fragment => fragment.status)).toEqual(['eligible', 'eligible']);
  ledger(store, 'workers', tx => {
    recordCheckpoint(tx, first, false, []);
    calls.forEach(call => putCall(tx, call));
    commitWindows(tx, next, prepareWindows(tx.key, baseline, tx.state.checkpoint, [], next, calls));
  });
  store.close();
  stores.delete(store);
  const resumed = openWorkspaceStore(root, 'isolated');
  stores.add(resumed);
  ledger(resumed, 'workers', tx => {
    expect(tx.state.checkpoint?.id).toBe(next.id);
    expect(tx.group.workRev).toBe(1);
    const history = fragmentHistory(tx);
    expect(history.map(change => [change.files[0]?.path, change.attemptId, change.status])).toEqual([
      ['a.txt', 'writer-0', 'eligible'], ['b.txt', 'writer-1', 'failed'], ['outside.txt', null, 'unknown'],
    ]);
    const known = getCall(tx, 'writer-0', 'call-0')?.result;
    expect(known?.changes.map(change => change.files[0]?.path)).toEqual(['a.txt']);
    expect(known?.anomalies).toEqual([{ path: 'outside.txt', reason: 'unknown-author' }]);
    expect(getCall(tx, 'writer-1', 'call-1')?.result?.changes[0]?.status).toBe('failed');
    const base = overlayTree(baseline.entries, []);
    const work = overlayTree(baseline.entries, tx.state.checkpoint!.changes);
    const proof = proveReplay(base, work, history, new Set([history[0]!.id]), objects);
    expect(proof.changes.map(change => [change.path, objects.read(change).toString()])).toEqual([['a.txt', 'first expert\n']]);
    const empty = { ...next, id: 'c'.repeat(64), seq: 5 };
    commitWindows(tx, empty, prepareWindows(tx.key, baseline, tx.state.checkpoint, history, empty, []));
    expect(tx.group.workRev).toBe(1);
    expect(fragmentHistory(tx)).toHaveLength(3);
    expect(tx.state.checkpoint?.id).toBe(empty.id);
  });
});

test('an unattributed mounted change cannot be adopted at a branch fence', async () => {
  const { entry, root } = fixture();
  const path = 'App.ts';
  git(root, ['init', '-b', 'fixture']).check();
  writeFileSync(join(root, path), 'initial\n');
  git(root, ['add', '--', path]).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture']).check();
  const store = openWorkspaceStore(root, 'isolated');
  stores.add(store);
  store.start('Verify non-team view input');
  const lease = store.claimCoordinator('coordinator');
  const baseline = prepareBaseline(root);
  store.setBaseline(baseline, lease);
  store.mutate(board => createPlanGroup(board, 'workers'), lease);
  const mount = { cwd: root, rootIdentity: baseline.rootIdentity, generation: 1, epoch: lease.runEpoch };
  const first = checkpoint('a', 0);
  ledger(store, 'workers', tx => {
    tx.group.view = mount;
    recordCheckpoint(tx, first, false, []);
  }, lease);
  const live = checkpoint('b', 1, [entry(path, 'unattributed input\n', '1', '2', '2')]);
  const provider = {
    async status(): Promise<WorkspaceStatus> {
      return { instance: 'fixture-provider', backend: workspaceBackend as WorkspaceStatus['backend'], pid: process.pid,
        epoch: lease.runEpoch, mountRoot: root, rootIdentity: mount.rootIdentity,
        views: { workers: { ...mount, seq: live.seq, writableHandles: 0 } } };
    },
    async capture() { return live; },
    async checkpoint() { throw new Error('Unattributed bytes must never be checkpointed by a handoff fence.'); },
  } satisfies CheckpointWorkspace;

  await expect(acquireBranchFence(store, provider, 'workers', { lease })).rejects.toMatchObject({
    code: 'AUDIT_UNKNOWN', evidence: { anomalies: [{ path, reason: 'unknown-author' }] },
  });
  ledger(store, 'workers', tx => {
    expect(tx.state.checkpoint?.id).toBe(first.id);
    expect(tx.state.issue?.id).toBe(live.id);
    expect(tx.state.fence).toBeUndefined();
    expect(fragmentHistory(tx)).toEqual([]);
  }, lease);
});

test('a shell can create previously unlisted or ignored paths without losing actual attribution', () => {
  const { entry, root } = fixture();
  git(root, ['init', '-b', 'fixture']).check();
  writeFileSync(join(root, '.gitignore'), 'private.output\n');
  writeFileSync(join(root, 'private.output'), 'local ignored output\n');
  writeFileSync(join(root, 'source.txt'), 'original\n');
  git(root, ['add', '--', '.gitignore', 'source.txt']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
  const baseline = prepareBaseline(root);
  writeFileSync(join(root, '.gitignore'), '');
  const key = { goalId: 'goal', groupId: 'workers' };
  const prior = checkpoint('a', 0);
  const output = checkpoint('b', 2, [
    entry('source.txt', 'updated\n', '1', '3', '3'), entry('private.output', 'generated\n', '2', '4'),
  ]);
  const call: OperationRecord = { callId: 'shell', attempt: { id: 'T1', role: 'task', member: 'A', session: 'coord',
    attemptId: 'writer', group: 'workers', version: 1, phase: 'work' }, paths: null,
    start: { id: prior.id, seq: 0 }, phase: 'terminal', terminalSeq: 2, success: true };
  const attributed = prepareWindows(key, baseline, prior, [], output, [call]);
  expect(attributed.fragments.map(piece => [piece.files[0]?.path, piece.attemptId, piece.status])).toEqual([
    ['private.output', 'writer', 'eligible'], ['source.txt', 'writer', 'eligible'],
  ]);
  expect(attributed.results.get(call)?.anomalies).toEqual([]);
});

test('an unlisted caller moved under a new directory stays one attributed fragment', () => {
  const { entry, root } = fixture();
  git(root, ['init', '-b', 'fixture']).check();
  writeFileSync(join(root, 'caller.txt'), 'call Api()');
  git(root, ['add', '--', 'caller.txt']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
  const baseline = prepareBaseline(root);
  const key = { goalId: 'goal', groupId: 'workers' };
  const prior = checkpoint('a', 0);
  const call: OperationRecord = { callId: 'move', attempt: { id: 'T1', member: 'Mover', role: 'task', session: 'coord',
    phase: 'work', group: 'workers', attemptId: 'writer', version: 1 }, paths: ['caller.txt', 'new/caller.txt'],
    start: { id: prior.id, seq: 0 }, phase: 'terminal', terminalSeq: 3, success: true };
  const directory: WorkspaceEntry = { path: 'new', mode: 0o040000, object: null, size: 0, fileId: '5', revision: '1' };
  const gone: WorkspaceEntry = { path: 'caller.txt', mode: 0, object: null, size: 0, fileId: '7', revision: '2' };
  const moved = entry('new/caller.txt', 'call NewApi()', '3', '7');
  const output = checkpoint('b', 3, [directory, gone, moved]);
  const verified = prepareWindows(key, baseline, prior, [], output, [call]);
  expect(verified.results.get(call)?.status).toBe('succeeded');
  expect(verified.fragments.map(piece => ({ author: piece.attemptId, files: piece.files.map(file => file.path).sort() })))
    .toEqual([{ author: 'writer', files: ['caller.txt', 'new', 'new/caller.txt'] }]);

  const unrelated = entry('new/unrelated.txt', 'not part of the move', '4', '9');
  const ambiguous = prepareWindows(key, baseline, prior, [], checkpoint('c', 4, [...output.changes, unrelated]), [call]);
  expect(ambiguous.fragments.map(piece => [piece.attemptId, piece.status])).toEqual([[null, 'unknown']]);
  expect(ambiguous.results.get(call)?.anomalies).toContainEqual({ path: 'new/unrelated.txt', reason: 'unknown-author' });
});

test('a credential-looking sample has the same actual author and path protection as any working file', () => {
  const { entry, root } = fixture();
  git(root, ['init', '-b', 'fixture']).check();
  writeFileSync(join(root, 'config.ini'), 'enabled=true\n');
  git(root, ['add', '--', 'config.ini']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
  writeFileSync(join(root, 'config.ini'), `API_KEY=${'x'.repeat(24)}\n`);
  const baseline = prepareBaseline(root);
  expect(baseline.entries.some(file => file.path === 'config.ini')).toBe(true);
  const prior = checkpoint('a', 0);
  const output = checkpoint('b', 1, [entry('config.ini', 'replacement\n', '1', '1')]);
  const call: OperationRecord = { callId: 'shell', attempt: { id: 'T1', role: 'task', member: 'A', session: 'coord',
    attemptId: 'writer', group: 'workers', version: 1, phase: 'work' }, paths: ['config.ini'],
    start: { id: prior.id, seq: 0 }, terminalSeq: 1, phase: 'terminal', success: true };
  const result = prepareWindows({ goalId: 'goal', groupId: 'workers' }, baseline, prior, [], output, [call]);
  expect(result.fragments.map(change => [change.attemptId, change.status, change.files[0]?.path]))
    .toEqual([['writer', 'eligible', 'config.ini']]);
});

test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1')(
  'WinFsp refuses pending writers and recovers only the SQLite-confirmed checkpoint after a split commit', async () => {
    const { root } = fixture();
    git(root, ['init', '-b', 'fixture']).check();
    writeFileSync(join(root, 'source.txt'), 'original');
    git(root, ['add', '--', 'source.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
    const baseline = prepareBaseline(root);
    const store = openWorkspaceStore(root, 'isolated');
    stores.add(store);
    store.start('Native crash boundary');
    const first = store.claimCoordinator('first');
    store.setBaseline(baseline, first);
    store.mutate(board => createPlanGroup(board, 'workers'), first);
    let provider: Workspace | undefined;
    try {
      provider = await mountWorkspace(baseline, first.runEpoch);
      const mounted = await recoverGroup(store, provider, 'workers');
      const originalRoot = { ...mounted, generation: 1, seq: 0, writableHandles: 0 };
      const path = join(mounted.cwd, 'source.txt');
      writeFileSync(path, 'confirmed shared draft');
      const durable = await provider.checkpoint('workers');
      ledger(store, 'workers', tx => recordCheckpoint(tx, durable, true, []));
      const writable = openSync(path, 'r+');
      try {
        const refused = await checkedCapture(provider, 'workers', first.runEpoch, originalRoot, true).catch(error => error);
        expect(refused).toMatchObject({ code: 'WRITERS_PENDING' });
      } finally { closeSync(writable); }
      writeFileSync(path, 'unconfirmed shared draft');
      const unconfirmed = await provider.checkpoint('workers');
      expect(unconfirmed.id).not.toBe(durable.id);
      const liveDiscard = await recoverGroup(store, provider, 'workers', { discardUnconfirmed: true }).catch(error => error);
      expect(liveDiscard).toMatchObject({ code: 'WRITERS_PENDING' });
      await provider.close();
      provider = undefined;
      store.releaseCoordinator(first);

      // A replacement coordinator cannot authorize its own discard. Leave the stopped
      // run registered so that reconciliation can bind approval to the observed gap.
      const child = Bun.spawnSync([process.execPath, '-e', `
        import { openWorkspaceStore } from ${JSON.stringify(import.meta.resolve('../src/storage/workspace-store.ts'))};
        import { mountWorkspace } from ${JSON.stringify(import.meta.resolve('../src/workspace/workspace.ts'))};
        import { recoverGroup } from ${JSON.stringify(import.meta.resolve('../src/workspace/checkpoints.ts'))};
        import assert from 'node:assert/strict';
        const store = openWorkspaceStore(${JSON.stringify(root)}, 'isolated');
        const lease = store.claimCoordinator('interrupted');
        const provider = await mountWorkspace(store.baseline(), lease.runEpoch);
        try {
          await assert.rejects(recoverGroup(store, provider, 'workers'), { code: 'UNCONFIRMED_TAIL' });
          await assert.rejects(recoverGroup(store, provider, 'workers', { discardUnconfirmed: true }), { code: 'UNCONFIRMED_TAIL' });
        } finally { await provider.close(); store.close(); }
      `]);
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      const recovered = openWorkspaceStore(root, 'isolated');
      stores.add(recovered);
      const status = epochRecoveryStatus(recovered)!;
      expect(status.discardApproval).toBeDefined();
      await reconcileEpoch(recovered, async () => null, status.discardApproval);
      const second = recovered.claimCoordinator('successor');
      provider = await mountWorkspace(baseline, second.runEpoch);
      const restored = await recoverGroup(recovered, provider, 'workers');
      expect(readFileSync(join(restored.cwd, 'source.txt'), 'utf8')).toBe('confirmed shared draft');
      expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('original');
      const group = recovered.view().groups![0]!;
      expect(group.mountGeneration).toBeGreaterThan(1);
      expect(group.workRev).toBe(1);
      expect(group.checkpointId).toBe(durable.id);
      const oldView = await checkedCapture(provider, 'workers', second.runEpoch, originalRoot, true).catch(error => error);
      expect(oldView).toMatchObject({ code: 'STALE_WORKSPACE' });
    } finally {
      await provider?.close();
    }
  }, 10_000,
);

test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1')(
  'WinFsp candidate retains unchanged descendants below a rebuilt directory', () => withSnapshotAttempt(async ({ store, workspace, attempt, cwd }) => {
    const [oldDir, oldSub, oldFile] = await workspace.inspect('workers', ['d', 'd/sub', 'd/sub/x.txt']);
    const parent = join(cwd, 'd'), sub = join(parent, 'sub'), temporary = join(cwd, 'temporary-sub');
    const displaced = join(cwd, 'temporary-parent'), scope = ['d', 'temporary-sub', 'temporary-parent'];
    await beginOperation(store, workspace, attempt, 'replace-directory', scope);
    renameSync(sub, temporary);
    renameSync(parent, displaced);
    mkdirSync(parent);
    renameSync(temporary, sub);
    const receipt = await endOperation(store, workspace, attempt, 'replace-directory', true);
    expect(receipt.changes.flatMap(fragment => fragment.files.map(file => file.path))).toEqual([
      'd', 'd/obsolete.txt', 'temporary-parent', 'temporary-parent/obsolete.txt',
    ]);
    const candidate = await selectContribution(store, workspace, attempt, ['d']);
    expect(readFileSync(join(candidate.cwd, 'd', 'sub', 'x.txt'), 'utf8')).toBe('retained descendant');
    expect(candidate.changes.find(entry => entry.path === 'd/sub')?.fileId).toBe(oldSub!.fileId);
    expect(candidate.changes.find(entry => entry.path === 'd/sub/x.txt')?.fileId).toBe(oldFile!.fileId);
    expect(candidate.changes.find(entry => entry.path === 'd')?.fileId).not.toBe(oldDir!.fileId);
    expect(() => readFileSync(join(candidate.cwd, 'd', 'obsolete.txt'))).toThrow();

    await beginOperation(store, workspace, attempt, 'restore-directory', scope);
    renameSync(sub, temporary);
    rmSync(parent, { recursive: true });
    renameSync(displaced, parent);
    renameSync(temporary, sub);
    await endOperation(store, workspace, attempt, 'restore-directory', true);
    expect((await workspace.capture('workers')).changes).toEqual([]);
    const earlier = await selectContribution(store, workspace, attempt, undefined, { changeIds: receipt.changes.map(change => change.id) });
    expect(readFileSync(join(earlier.cwd, 'd', 'sub', 'x.txt'), 'utf8')).toBe('retained descendant');
    expect(earlier.changes.find(entry => entry.path === 'd/sub/x.txt')?.fileId).toBe(oldFile!.fileId);
  }), 10_000,
);

test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1')(
  'WinFsp candidate health rejects a successful check that silently skipped a missing baseline object',
  () => withSnapshotAttempt(async ({ baseline, store, workspace, attempt, cwd }) => {
    await beginOperation(store, workspace, attempt, 'update-note', ['note.txt']);
    writeFileSync(join(cwd, 'note.txt'), 'snapshot-needle selected');
    await endOperation(store, workspace, attempt, 'update-note', true);
    const cold = baseline.entries.find(entry => entry.path === 'cold.txt')!;
    const failure = await selectContribution(store, workspace, attempt, ['note.txt'], {
      async check(snapshot) {
        using catalog = new Database(join(baseline.root, '.omp', 'conductor', 'objects.db'), { readwrite: true });
        expect(catalog.run('DELETE FROM content_objects WHERE digest=? AND kind=1', [cold.object!]).changes).toBe(1);
        const result = await grep({ path: snapshot, pattern: 'snapshot-needle', gitignore: false, hidden: true, followLinks: false });
        expect(result.matches.map(match => match.path)).toEqual(['note.txt']);
      },
    }).catch(error => error);
    expect(failure).toMatchObject({ code: 'WORKSPACE_IO_FAULT' });
    expect((await workspace.status()).views.workers?.ioFault).toBeUndefined();
  }), 10_000,
);

test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1')(
  'WinFsp a pending writer in one group does not obstruct another group and both drafts remain attributed',
  () => withSnapshotAttempt(async ({ store, workspace, lease, attempt, cwd }) => {
    store.mutate(board => { createPlanGroup(board, 'other', { memberNames: ['Independent'] }); }, lease);
    const otherView = await recoverGroup(store, workspace, 'other');
    const other = store.mutate(board => {
      const reserved = beginExecution(board, { name: 'Independent', parentSid: lease.session });
      return bindAttempt(board, startAttempt(board, reserved, otherView.cwd, otherView.rootIdentity), 'other-session');
    }, lease);
    const relay = serveProvider(workspace, 'other', () => store.assertLease(lease));
    const worker = connectProvider(relay.capability, 'other');
    try {
      expect(() => worker.checkpoint('workers')).toThrow(/not authorized for this group/);
      await beginOperation(store, workspace, attempt, 'held', ['note.txt']);
      writeFileSync(join(cwd, 'note.txt'), 'holder left a draft');
      const writer = openSync(join(cwd, 'note.txt'), 'r+');
      try {
        expect((await endOperation(store, workspace, attempt, 'held', true)).status).toBe('pending');
        await beginOperation(store, worker, other, 'independent', ['note.txt'], AbortSignal.timeout(2_000));
        writeFileSync(join(otherView.cwd, 'note.txt'), 'other group drafted independently');
        const independentReceipt = await endOperation(store, worker, other, 'independent', true);
        expect(independentReceipt.changes.map(change => change.attemptId)).toEqual([other.attemptId]);
        expect(() => assertAttemptDrained(store, attempt)).toThrow(/WRITERS_PENDING/);
      } finally { closeSync(writer); }
      await reconcileTerminalOperations(store, workspace, lease);
      const holderReceipt = await endOperation(store, workspace, attempt, 'held', true);
      expect(holderReceipt.changes.map(change => change.attemptId)).toEqual([attempt.attemptId]);
      expect(readFileSync(join(cwd, 'note.txt'), 'utf8')).toBe('holder left a draft');
      expect(readFileSync(join(otherView.cwd, 'note.txt'), 'utf8')).toBe('other group drafted independently');
    } finally {
      await worker.close();
      relay.close();
    }
  }), 10_000,
);

test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1')(
  'WinFsp publishes disjoint operation receipts and author-only snapshots without rewriting the shared root', async () => {
    const { root } = fixture();
    const original = 'top\nanchor\nbottom\n', onlyA = 'A changes top\nanchor\nbottom\n';
    const onlyB = 'top\nanchor\nB changes bottom\n', both = 'A changes top\nanchor\nB changes bottom\n';
    git(root, ['init', '-b', 'fixture']).check();
    writeFileSync(join(root, 'shared.txt'), original);
    writeFileSync(join(root, 'peer.txt'), 'peer');
    writeFileSync(join(root, 'preimage.txt'), 'durable preimage');
    git(root, ['add', '--', 'shared.txt', 'peer.txt', 'preimage.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
    const baseline = prepareBaseline(root);
    const store = openWorkspaceStore(root, 'isolated');
    stores.add(store);
    store.start('Author snapshots');
    const lease = store.claimCoordinator('coordinator');
    store.setBaseline(baseline, lease);
    const members = ['WriteTop', 'WriteBottom'];
    store.mutate(board => { createPlanGroup(board, 'workers', { memberNames: members }); }, lease);
    const provider = await mountWorkspace(baseline, lease.runEpoch);
    try {
      const mounted = await recoverGroup(store, provider, 'workers');
      const [a, b] = store.mutate(board => members.map((name, index) => {
        const reservation = beginExecution(board, { name, parentSid: lease.session });
        return bindAttempt(board, startAttempt(board, reservation, mounted.cwd, mounted.rootIdentity), `session-${index}`);
      }), lease);
      const shared = join(mounted.cwd, 'shared.txt'), peer = join(mounted.cwd, 'peer.txt');
      await beginOperation(store, provider, a!, 'write-a', ['shared.txt']);
      store.mutate((board, db) => assertAttemptDrainedTransaction(board, db, b!), lease);
      expect(() => store.mutate((board, db) => assertAttemptDrainedTransaction(board, db, a!), lease))
        .toThrow(/WRITERS_PENDING/);
      expect(() => store.mutate((board, db) => assertAttemptDrainedTransaction(board, db, { ...b!, rootIdentity: 'old-root' }), lease))
        .toThrow(/STALE_WORKSPACE/);
      await beginOperation(store, provider, b!, 'write-peer', ['peer.txt']);
      writeFileSync(shared, onlyA);
      expect((await endOperation(store, provider, a!, 'write-a', true)).status).toBe('pending');
      expect(() => assertAttemptDrained(store, a!)).toThrow(/WRITERS_PENDING/);
      writeFileSync(peer, 'peer saved');
      const firstB = await endOperation(store, provider, b!, 'write-peer', true);
      expect(firstB.changes.flatMap(change => change.files.map(file => file.path))).toEqual(['peer.txt']);
      const firstA = await endOperation(store, provider, a!, 'write-a', true);
      expect(firstA.changes.flatMap(change => change.files.map(file => file.path))).toEqual(['shared.txt']);

      await beginOperation(store, provider, b!, 'write-b', ['shared.txt']);
      writeFileSync(shared, both);
      await endOperation(store, provider, b!, 'write-b', true);
      let checks = 0;
      const selectionA = await selectContribution(store, provider, a!, ['shared.txt'], {
        async check(cwd) {
          checks++;
          expect(readFileSync(join(cwd, 'shared.txt'), 'utf8')).toBe(onlyA);
          expect(readFileSync(join(cwd, 'peer.txt'), 'utf8')).toBe('peer');
          await beginOperation(store, provider, b!, 'during-proof', ['peer.txt']);
          writeFileSync(peer, 'peer saved while checking A');
          await endOperation(store, provider, b!, 'during-proof', true);
        },
      });
      const selectionB = await selectContribution(store, provider, b!, ['shared.txt']);
      expect(checks).toBe(1);
      expect(selectionA.remaining.filter(change => change.attemptId === b!.attemptId)).toHaveLength(3);
      expect(readFileSync(join(selectionA.cwd, 'shared.txt'), 'utf8')).toBe(onlyA);
      expect(readFileSync(join(selectionB.cwd, 'shared.txt'), 'utf8')).toBe(onlyB);
      expect(readFileSync(shared, 'utf8')).toBe(both);
      expect(readFileSync(peer, 'utf8')).toBe('peer saved while checking A');
      expect(readFileSync(join(root, 'shared.txt'), 'utf8')).toBe(original);

      const authors = [selectionA.selected[0]!.id, selectionB.selected[0]!.id];
      const impersonation = await selectContribution(store, provider, a!, undefined,
        { changeIds: [authors[1]!] }).catch(error => error);
      expect(impersonation).toMatchObject({ code: 'INVALID_SELECTION' });
      await expect(selectContribution(store, provider, a!, undefined, { changeIds: authors }))
        .rejects.toMatchObject({ code: 'INVALID_SELECTION' });
      await expect(selectContribution(store, provider, b!, undefined, { changeIds: authors }))
        .rejects.toMatchObject({ code: 'INVALID_SELECTION' });

      await beginOperation(store, provider, a!, 'background', null);
      const held = await endOperation(store, provider, a!, 'background', true, true, {
        ids: ['job-1'], owner: lease.session, foregroundSuccess: true, generations: { 'job-1': 1 },
      });
      expect(held.status).toBe('pending');
      const beforeExit = await selectContribution(store, provider, a!, ['shared.txt']).catch(error => error);
      expect(beforeExit).toMatchObject({ code: 'WRITERS_PENDING' });
      writeFileSync(peer, 'late job output');
      const mappedWriter = openSync(peer, 'r+');
      const fact = { id: 'job-1', owner: lease.session, status: 'completed' as const, endTime: 1 };
      let queued: Promise<void>;
      try {
        expect((await endOperation(store, provider, a!, 'background', true, false, {
          ids: ['job-1'], terminal: [fact],
        })).status).toBe('pending');
        queued = beginOperation(store, provider, b!, 'after-drain', ['peer.txt'], AbortSignal.timeout(1_500));
      } finally { closeSync(mappedWriter); }
      await queued!;
      await endOperation(store, provider, b!, 'after-drain', true);
      const finished = await endOperation(store, provider, a!, 'background', true);
      expect(finished.changes.map(change => change.attemptId)).toEqual([a!.attemptId]);
      const recorded = ledger(store, 'workers', tx => getCall(tx, a!.attemptId, 'background'));
      expect(recorded?.job).toEqual({
        ids: ['job-1'], owner: lease.session, foregroundSuccess: true, generations: { 'job-1': 1 }, terminal: [fact],
      });

      await beginOperation(store, provider, a!, 'authored-revert', ['peer.txt']);
      writeFileSync(peer, 'peer');
      const reverted = await endOperation(store, provider, a!, 'authored-revert', true);
      expect(reverted.changes.map(change => change.status)).toEqual(['eligible']);
      const draft = join(mounted.cwd, 'draft-only.txt');
      await beginOperation(store, provider, a!, 'create-draft', ['peer.txt', 'draft-only.txt']);
      writeFileSync(peer, 'draft change');
      writeFileSync(draft, 'new draft');
      await endOperation(store, provider, a!, 'create-draft', true);
      await beginOperation(store, provider, a!, 'authored-delete', ['draft-only.txt']);
      rmSync(draft);
      const removed = await endOperation(store, provider, a!, 'authored-delete', true);
      expect(removed.changes.map(change => [change.status, change.files[0]?.path, change.files[0]?.after])).toEqual([
        ['eligible', 'draft-only.txt', null],
      ]);

      const fixed = baseline.entries.find(file => file.path === 'preimage.txt')!;
      using catalog = new Database(join(root, '.omp', 'conductor', 'objects.db'), { readwrite: true });
      const originalObject = readContent(root, fixed.object!, fixed.size);
      expect(catalog.run('DELETE FROM content_objects WHERE digest=? AND kind=1', [fixed.object!]).changes).toBe(1);
      const missing = await beginOperation(store, provider, a!, 'missing-preimage', null).catch(error => error);
      expect(missing).toMatchObject({ code: 'PREIMAGE_UNAVAILABLE', evidence: { path: 'preimage.txt' } });
      catalog.run('INSERT INTO content_objects(digest,size,kind,body) VALUES(?,?,1,?)',
        [fixed.object!, fixed.size, Buffer.alloc(originalObject.length, 0x5a)]);
      const corrupt = await beginOperation(store, provider, a!, 'corrupt-preimage', null).catch(error => error);
      expect(corrupt).toMatchObject({ code: 'PREIMAGE_UNAVAILABLE', evidence: { path: 'preimage.txt' } });
      catalog.run('UPDATE content_objects SET body=? WHERE digest=?', [originalObject, fixed.object!]);
      await beginOperation(store, provider, a!, 'verified-preimage', null);
      await endOperation(store, provider, a!, 'verified-preimage', true);

      await beginOperation(store, provider, a!, 'terminal-noop', ['peer.txt']);
      await beginOperation(store, provider, b!, 'other-file', ['shared.txt']);
      const otherWriter = openSync(shared, 'r+');
      try {
        expect((await endOperation(store, provider, a!, 'terminal-noop', true)).status).toBe('pending');
        writeFileSync(peer, 'peer'); // Not produced by the completed window.
      } finally { closeSync(otherWriter); }
      writeFileSync(shared, `${both}B continues\n`);
      const concurrent = await endOperation(store, provider, b!, 'other-file', true);
      expect(concurrent.changes.flatMap(change => change.files.map(file => file.path))).toEqual(['shared.txt']);
      const noOp = await endOperation(store, provider, a!, 'terminal-noop', true);
      expect(noOp.status).toBe('unknown');
      expect(noOp.changes).toEqual([]);
      expect(noOp.anomalies).toEqual([{ path: 'peer.txt', reason: 'unknown-author' }]);
    } finally {
      await provider.close();
    }
  }, 10_000,
);
