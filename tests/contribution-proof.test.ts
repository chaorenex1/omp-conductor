import { grep } from '@oh-my-pi/pi-natives';
import { afterEach, expect, test } from 'bun:test';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { objectWriter } from '../src/baseline/baseline-files.ts';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { checkedCapture, commitWindows, fragmentHistory, getCall, ledger, prepareWindows, putCall, recordCheckpoint,
  recoverGroup, type OperationRecord } from '../src/workspace/checkpoints.ts';
import { contributionObjects, describeDelta, fragmentFiles, fragmentPrerequisites, overlayTree, proveReplay,
  treeDeltas, type ContributionObjects, type FileDelta, type Fragment } from '../src/collaboration/contribution-replay.ts';
import { assertAttemptDrained, assertAttemptDrainedTransaction, beginOperation, endOperation, reconcileTerminalOperations,
  selectContribution } from '../src/collaboration/contributions.ts';
import { bindAttempt, createPlanGroup, createPlanTicket, reservePlan, startAttempt, type SharedAssignment } from '../src/planning/plan.ts';
import { epochRecoveryStatus, reconcileEpoch } from '../src/storage/epoch-recovery.ts';
import { connectProvider, serveProvider } from '../src/workspace/provider.ts';
import { mountWorkspace, type Workspace, type WorkspaceCheckpoint, type WorkspaceEntry } from '../src/workspace/workspace.ts';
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
  const write = objectWriter(root);
  function entry(path: string, content: string | Buffer, revision = '0', fileId = '2', baseFileId?: string): WorkspaceEntry {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    return { path, mode: 0o100644, object: write(bytes), size: bytes.length, revision, fileId, baseFileId };
  }
  return { entry, objects: contributionObjects(root), root };
}

async function withSnapshotAttempt(run: (input: {
  baseline: Baseline; store: WorkspaceStore; workspace: Workspace; lease: WorkspaceLease; attempt: SharedAssignment; cwd: string;
}) => Promise<void>, sharedResources: string[] = []) {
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
  const roles = { builder: 'Fixture builder' };
  const ticketId = store.mutate(board => {
    createPlanGroup(board, 'workers');
    return createPlanTicket(board, { group: 'workers', title: 'Build candidate', taskSummary: 'BuildCandidate',
      reviewSummary: 'InspectResult', brief: 'Produce a verified snapshot.', reviewer: '', role: 'builder',
      access: 'produce', criteria: ['The candidate matches the selected tree.'],
      resources: ['d', 'temporary-sub', 'temporary-parent', 'note.txt'], sharedResources, depends: [],
    }, roles).id;
  }, lease);
  const workspace = await mountWorkspace(baseline, lease.runEpoch);
  try {
    const { cwd, rootIdentity } = await recoverGroup(store, workspace, 'workers');
    const attempt = store.mutate((board, db) => {
      const [reservation] = reservePlan(board, db, [ticketId], lease.session, roles);
      return bindAttempt(board, startAttempt(board, reservation!, cwd, rootIdentity), 'fixture-session');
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
  const calls = ['a.txt', 'b.txt'].map((path, index): OperationRecord => ({ callId: `call-${index}`, paths: [path], resources: [path],
    generated: [], start: { id: first.id, seq: 0 }, phase: 'terminal', terminalSeq: index + 1, success: !index,
    attempt: { id: `T${index}`, member: `expert-${index}`,
      role: 'developer', session: 'coordinator', phase: 'work', group: 'workers', attemptId: `writer-${index}`, version: 1, runEpoch: lease.runEpoch } }));
  const a = calls[0]!, b = calls[1]!;
  const onlyA = checkpoint('b', 4, [next.changes[0]!]);
  const overlapping = prepareWindows(key, baseline, first, [], onlyA, [a, { ...b, paths: ['a.txt'] }]);
  expect(overlapping.fragments.map(fragment => fragment.attemptId)).toEqual([null]);
  const pastTerminal = prepareWindows(key, baseline, first, [], onlyA, [{ ...a, terminalSeq: 0 }]);
  expect(pastTerminal.fragments.map(fragment => fragment.attemptId)).toEqual([null]);
  // Reversions and deletion of overlay-only files are absent from the net overlay.
  const priorDelta = checkpoint('d', 4, [entry('a.txt', 'old draft\n', '3', '2', '2'), entry('new.txt', 'new draft\n', '4', '5')]);
  const scope = { ...a, paths: ['a.txt', 'new.txt'], resources: ['a.txt', 'new.txt'], start: { id: priorDelta.id, seq: 4 }, terminalSeq: 6 };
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

test('an exclusive command cannot select only a safe-looking part of an unauthorized batch', () => {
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
  const call: OperationRecord = { callId: 'shell', attempt: { id: 'T1', role: 'developer', member: 'A', session: 'coord',
    attemptId: 'writer', group: 'workers', version: 1, phase: 'work' }, paths: null,
  resources: ['source.txt', 'private.output'], generated: [], start: { id: prior.id, seq: 0 }, phase: 'terminal', terminalSeq: 2, success: true };
  const blocked = prepareWindows(key, baseline, prior, [], output, [call]);
  expect(blocked.fragments.map(piece => [piece.files[0]?.path, piece.status])).toEqual([
    ['private.output', 'unauthorized'], ['source.txt', 'unauthorized'],
  ]);
  expect(blocked.results.get(call)?.anomalies).toEqual([{ path: 'private.output', reason: 'ignored-output' }]);
  const declared = { ...call, generated: ['private.output'] };
  const allowed = prepareWindows(key, baseline, prior, [], output, [declared]);
  expect(allowed.fragments.map(piece => [piece.files[0]?.path, piece.status])).toEqual([
    ['private.output', 'generated'], ['source.txt', 'eligible'],
  ]);
});

test('a redacted baseline exclusion blocks recreated files and descendants without blocking a sibling', () => {
  const { entry, root } = fixture();
  git(root, ['init', '-b', 'fixture']).check();
  writeFileSync(join(root, 'config.ini'), 'enabled=true\n');
  git(root, ['add', '--', 'config.ini']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'fixture']).check();
  writeFileSync(join(root, 'config.ini'), `API_KEY=${'x'.repeat(24)}\n`);
  const nested = join(root, 'nested-project');
  mkdirSync(nested);
  git(nested, ['init', '-b', 'nested']).check();
  const baseline = prepareBaseline(root);
  expect(baseline.entries.some(file => file.path === 'config.ini' || file.path === 'nested-project')).toBe(false);
  const labels = baseline.workingTree.exclusions.filter(exclusion => exclusion.review).map(exclusion => exclusion.path);
  expect(labels).toHaveLength(2);
  expect(labels.every(label => label.startsWith('review-path:'))).toBe(true);

  const config = process.platform === 'win32' ? 'CONFIG.INI' : 'config.ini';
  const nestedPath = process.platform === 'win32' ? 'NESTED-PROJECT' : 'nested-project';
  const child = `${nestedPath}/fresh.txt`, sibling = `${nestedPath}-notes.txt`;
  const prior = checkpoint('a', 0);
  const output = checkpoint('b', 4, [
    entry(config, 'replacement\n', '1', '3'),
    { path: nestedPath, mode: 0o040000, object: null, size: 0, revision: '2', fileId: '4' },
    entry(child, 'new descendant\n', '3', '5'), entry(sibling, 'independent work\n', '4', '6'),
  ]);
  const calls = [config, nestedPath, sibling].map((path, index): OperationRecord => ({
    callId: `call-${index}`, paths: [path], resources: [path], generated: index === 1 ? [path] : [],
    start: { id: prior.id, seq: 0 }, phase: 'terminal', terminalSeq: index + 2, success: true,
    attempt: { id: `T${index}`, member: `expert-${index}`,
      role: 'developer', session: 'coordinator', phase: 'work', group: 'workers', attemptId: `writer-${index}`, version: 1 },
  }));
  const result = prepareWindows({ goalId: 'goal', groupId: 'workers' }, baseline, prior, [], output, calls);
  expect(result.results.get(calls[0]!)?.changes.map(change => change.status)).toEqual(['unauthorized']);
  expect(result.results.get(calls[1]!)?.anomalies.map(anomaly => anomaly.path)).toEqual([nestedPath, child]);
  expect(result.results.get(calls[1]!)?.changes.map(change => change.status)).toEqual(['unauthorized']);
  expect(result.results.get(calls[2]!)?.changes.map(change => change.status)).toEqual(['eligible']);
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
    const object = join(baseline.root, '.omp', 'conductor', 'objects', cold.object!);
    const failure = await selectContribution(store, workspace, attempt, ['note.txt'], {
      async check(snapshot) {
        rmSync(object);
        const result = await grep({ path: snapshot, pattern: 'snapshot-needle', gitignore: false, hidden: true, followLinks: false });
        expect(result.matches.map(match => match.path)).toEqual(['note.txt']);
      },
    }).catch(error => error);
    expect(failure).toMatchObject({ code: 'WORKSPACE_IO_FAULT' });
    expect((await workspace.status()).views.workers?.ioFault).toBeUndefined();
  }), 10_000,
);

test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1')(
  'WinFsp coordinator drains an idle holder before another group claims a shared resource',
  () => withSnapshotAttempt(async ({ store, workspace, lease, attempt, cwd }) => {
    const roles = { builder: 'Fixture builder' };
    const otherId = store.mutate(board => {
      createPlanGroup(board, 'other');
      return createPlanTicket(board, { group: 'other', title: 'Wait for port', taskSummary: 'WaitForPort',
        reviewSummary: 'InspectResult', brief: 'Use the shared port.', reviewer: '', role: 'builder',
        access: 'produce', criteria: ['Both groups preserve their own changes.'], resources: ['note.txt'],
        sharedResources: ['port:4200'], depends: [],
      }, roles).id;
    }, lease);
    const otherView = await recoverGroup(store, workspace, 'other');
    const other = store.mutate((board, db) => {
      const [reserved] = reservePlan(board, db, [otherId], lease.session, roles);
      return bindAttempt(board, startAttempt(board, reserved!, otherView.cwd, otherView.rootIdentity), 'other-session');
    }, lease);
    const relay = serveProvider(workspace, 'other', () => store.assertLease(lease));
    const worker = connectProvider(relay.capability, 'other');
    try {
      expect(() => worker.checkpoint('workers')).toThrow(/not authorized for this group/);
      await beginOperation(store, workspace, attempt, 'hold-port', ['note.txt']);
      writeFileSync(join(cwd, 'note.txt'), 'holder left a draft');
      const writer = openSync(join(cwd, 'note.txt'), 'r+');
      let queued: Promise<void>;
      let admitted = false;
      try {
        expect((await endOperation(store, workspace, attempt, 'hold-port', true)).status).toBe('pending');
        queued = beginOperation(store, worker, other, 'wait-port', ['note.txt'], AbortSignal.timeout(2_000))
          .then(() => { admitted = true; });
        await reconcileTerminalOperations(store, workspace, lease);
        expect(admitted).toBe(false);
      } finally { closeSync(writer); }
      await reconcileTerminalOperations(store, workspace, lease);
      await queued!;
      writeFileSync(join(otherView.cwd, 'note.txt'), 'waiter drafted independently');
      const waiterReceipt = await endOperation(store, worker, other, 'wait-port', true);
      const holderReceipt = await endOperation(store, workspace, attempt, 'hold-port', true);
      expect(holderReceipt.changes.map(change => change.attemptId)).toEqual([attempt.attemptId]);
      expect(waiterReceipt.changes.map(change => change.attemptId)).toEqual([other.attemptId]);
      expect(readFileSync(join(cwd, 'note.txt'), 'utf8')).toBe('holder left a draft');
      expect(readFileSync(join(otherView.cwd, 'note.txt'), 'utf8')).toBe('waiter drafted independently');
    } finally {
      await worker.close();
      relay.close();
    }
  }, ['port:4200']), 10_000,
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
    const roles = { builder: 'Fixture builder' };
    const tickets = store.mutate(board => {
      createPlanGroup(board, 'workers');
      return ['WriteTop', 'WriteBottom'].map(taskSummary => createPlanTicket(board, {
        group: 'workers', title: taskSummary, taskSummary, reviewSummary: 'InspectResult', brief: 'Edit the assigned file.',
        reviewer: '', role: 'builder', access: 'produce', criteria: ['Selected snapshot isolates this author.'],
        resources: ['shared.txt', 'peer.txt', 'draft-only.txt'], depends: [],
      }, roles).id);
    }, lease);
    const provider = await mountWorkspace(baseline, lease.runEpoch);
    try {
      const mounted = await recoverGroup(store, provider, 'workers');
      const [a, b] = store.mutate((board, db) => reservePlan(board, db, tickets, lease.session, roles).map((reservation, index) =>
        bindAttempt(board, startAttempt(board, reservation, mounted.cwd, mounted.rootIdentity), `session-${index}`)), lease);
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
      const singleConfirmation = await selectContribution(store, provider, a!, undefined, { changeIds: authors }).catch(error => error);
      expect(singleConfirmation).toMatchObject({ code: 'NEEDS_CONFIRMATION' });
      const joint = await selectContribution(store, provider, b!, undefined, { changeIds: authors });
      expect(readFileSync(join(joint.cwd, 'shared.txt'), 'utf8')).toBe(both);
      expect(readFileSync(join(joint.cwd, 'peer.txt'), 'utf8')).toBe('peer');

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
      const object = join(root, '.omp', 'conductor', 'objects', fixed.object!);
      const originalObject = readFileSync(object);
      rmSync(object);
      const missing = await beginOperation(store, provider, a!, 'missing-preimage', null).catch(error => error);
      expect(missing).toMatchObject({ code: 'PREIMAGE_UNAVAILABLE', evidence: { path: 'preimage.txt' } });
      writeFileSync(object, Buffer.alloc(originalObject.length, 0x5a));
      const corrupt = await beginOperation(store, provider, a!, 'corrupt-preimage', null).catch(error => error);
      expect(corrupt).toMatchObject({ code: 'PREIMAGE_UNAVAILABLE', evidence: { path: 'preimage.txt' } });
      writeFileSync(object, originalObject);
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
