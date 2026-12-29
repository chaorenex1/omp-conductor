import { expect, test } from 'bun:test';
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { git, identity } from '../src/baseline/baseline-git.ts';
import { contributionObjects } from '../src/collaboration/contribution-replay.ts';
import { DiscoveryFlag, startDiscovery, type DiscoveryReady } from '../src/host/discovery-wire.ts';
import { sampleHandoffRealInputs, watchRealInputs } from '../src/host/real-watch.ts';
import { bindAttempt, closeAttempt, createPlanGroup, startAttempt } from '../src/planning/plan.ts';
import type { RealScanStats } from '../src/publication/real-files.ts';
import { currentRealTree } from '../src/publication/external-input.ts';
import { externalInputs, realInputs } from '../src/storage/input-history.ts';
import { readRealDiscoveryCursor } from '../src/storage/real-discovery-cursor.ts';
import { openWorkspaceStore, type WorkspaceIntent, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { revisionTree } from '../src/workspace/branch-state.ts';
import { beginExecution } from './execution-fixture.ts';
import { assertProjection, enumerate } from './path-index-fixture.ts';
import { discoveryFeed, named, verifyScopedWatcher } from './real-watch-scope-fixture.ts';

function fixture(prepare?: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-watch-clock-'));
  try {
    mkdirSync(join(root, 'before'));
    writeFileSync(join(root, 'before', 'file.txt'), 'initial bytes\n');
    writeFileSync(join(root, 'unrelated.txt'), 'original sibling\n');
    prepare?.(root);
    git(root, ['init', '-q']).check();
    git(root, ['add', '.']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture']).check();
    const baseline = prepareBaseline(root);
    const store = openWorkspaceStore(root, 'local');
    store.start('Observe a real working tree');
    const lease = store.claimCoordinator('watch-fixture');
    return { root, baseline, store, lease, close() {
      store.close();
      rmSync(root, { recursive: true, force: true });
    } };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function experts(f: ReturnType<typeof fixture>, names: string[]) {
  const attempts = f.store.mutate(board => names.map(name => {
    createPlanGroup(board, `Scan${name}`, { memberNames: [name] });
    const reserved = beginExecution(board, { name, parentSid: f.lease.session });
    const attempt = bindAttempt(board, startAttempt(board, reserved, f.root, f.baseline.rootIdentity), name);
    const intent: WorkspaceIntent = { goalId: f.lease.goalId, runEpoch: f.lease.runEpoch,
      kind: 'contribution', actorSid: name, attemptId: attempt.attemptId,
      opKey: `sample-${name}`, expectedRevision: board.workspace!.goalRev, authRev: attempt.authRev,
      mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity };
    return { attempt, intent };
  }), f.lease);
  for (const { intent } of attempts) f.store.beginIntent(intent, { outcome: 'ready', summary: 'Observe inputs', evidence: ['fixture'] });
  return attempts;
}

test('watch and expert samples share one cursor-bound union and recheck each attempt before publishing', async () => {
  const f = fixture();
  f.store.setBaseline(f.baseline, f.lease);
  const [keep, revoke] = experts(f, ['PrimaryObserver', 'RetiringObserver']);
  const first = 'before/file.txt', second = 'unrelated.txt', denied = 'denied.txt';
  const feed = discoveryFeed();
  let retire = false;
  let counts: RealScanStats | undefined;
  const watcher = watchRealInputs(f.store, f.lease, {
    wake() {}, ready: () => false, discover: feed.discover,
    progress(progress) {
      if (progress.stage === 'confirmed') counts = progress.scanStats;
      if (progress.stage === 'stage' && retire) {
        retire = false;
        f.store.mutate(board => closeAttempt(board, revoke!.attempt, 'interrupt'), f.lease);
      }
    },
  });
  try {
    await watcher.flush();
    const sequence = f.store.view().workspace!.realIndex!.sequence;
    writeFileSync(join(f.root, first), 'reported by the journal\n');
    writeFileSync(join(f.root, second), 'selected by the expert\n');
    writeFileSync(join(f.root, denied), 'requested under a forged binding\n');
    feed.events([named(first)], '110');
    retire = true;

    const admitted = watcher.sample({ expert: keep!, paths: [first, second] });
    const retired = watcher.sample({ expert: revoke!, paths: [first] });
    const invalid = watcher.sample({ expert: { ...keep!, intent: { ...keep!.intent, authRev: keep!.attempt.authRev + 1 } }, paths: [denied] });
    const [sample] = await Promise.all([admitted, watcher.flush(), expect(retired).rejects.toThrow('attempt is stale'),
      expect(invalid).rejects.toMatchObject({ code: 'STALE_WORKSPACE' })]);
    expect(sample.scanStats.filesHashed).toBe(2);
    expect(counts?.filesHashed).toBe(2);
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('110');
    expect(f.store.view().workspace!.realIndex!.sequence).toBe(sequence + 1);
    for (const { intent } of [keep!, revoke!]) {
      expect(f.store.receipt(intent, intent.attemptId, intent.opKey)?.state).toBe('pending');
    }

    // An identical old byte image at a later cursor is a new physical input.
    writeFileSync(join(f.root, first), 'initial bytes\n');
    feed.events([named(first)], '120');
    const [restored] = await Promise.all([watcher.sample({ expert: keep!, paths: [first] }), watcher.flush()]);
    expect(restored.scanStats.filesHashed).toBe(1);
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('120');
    f.store.read((board, db) => {
      for (const steps of [realInputs(db, board), externalInputs(db, board)]) {
        expect(steps.map(step => step.files.map(file => file.path).sort())).toEqual([[first, second], [first]]);
      }
      const tree = revisionTree(db, f.baseline, board.workspace!.head!);
      expect(tree.has(denied)).toBeFalse();
      expect(contributionObjects(f.root).read(tree.get(first)!).toString()).toBe('initial bytes\n');
    });
  } finally { await watcher.close(); f.close(); }
});

test('an ancestor requested by an expert does not hide an unpaired rename destination', async () => {
  const from = 'before/nested/moved.txt', to = 'outside/moved.txt';
  const f = fixture(root => {
    mkdirSync(join(root, 'before/nested'));
    mkdirSync(join(root, 'outside'));
    writeFileSync(join(root, from), 'moving bytes\n');
    writeFileSync(join(root, 'outside/anchor.txt'), 'existing destination directory\n');
  });
  f.store.setBaseline(f.baseline, f.lease);
  const [expert] = experts(f, ['MoveObserver']);
  const feed = discoveryFeed();
  const watcher = watchRealInputs(f.store, f.lease, { wake() {}, ready: () => false, discover: feed.discover });
  try {
    await watcher.flush();
    const sequence = f.store.view().workspace!.realIndex!.sequence;
    renameSync(join(f.root, from), join(f.root, to));
    feed.events([named(from, DiscoveryFlag.subtree)], '110');
    await Promise.all([watcher.sample({ expert: expert!, paths: ['before'] }), watcher.flush()]);
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('110');
    expect(f.store.view().workspace!.realIndex!.sequence).toBe(sequence + 1);
    f.store.read((board, db) => {
      expect(externalInputs(db, board).map(step => step.files.map(file => file.path).sort())).toEqual([[from, to]]);
      const tree = currentRealTree(db, board, f.baseline);
      expect(tree.has(from)).toBeFalse();
      expect(contributionObjects(f.root).read(tree.get(to)!).toString()).toBe('moving bytes\n');
    });
  } finally { await watcher.close(); f.close(); }
});

test('a newer event invalidates a shared staged image without rejecting an unrelated expert', async () => {
  const f = fixture();
  f.store.setBaseline(f.baseline, f.lease);
  const [left, right] = experts(f, ['ChangedObserver', 'StableObserver']);
  const feed = discoveryFeed();
  const first = 'before/file.txt', second = 'unrelated.txt';
  let rewrite: (() => void) | undefined;
  const intercepted: WorkspaceStore = { ...f.store, mutate(change, owner, options) {
    const beforeConfirm = rewrite;
    rewrite = undefined;
    beforeConfirm?.();
    return f.store.mutate(change, owner, options);
  } };
  const watcher = watchRealInputs(intercepted, f.lease, { wake() {}, ready: () => false, discover: feed.discover });
  try {
    await watcher.flush();
    writeFileSync(join(f.root, first), 'sampled but superseded\n');
    writeFileSync(join(f.root, second), 'independent stable bytes\n');
    feed.events([named(first), named(second)], '110');
    rewrite = () => {
      writeFileSync(join(f.root, first), 'actual latest input\n');
      feed.events([named(first)], '120');
    };
    const obsolete = watcher.sample({ expert: left!, paths: [first] });
    const stable = watcher.sample({ expert: right!, paths: [second] });
    await Promise.all([expect(obsolete).rejects.toMatchObject({ code: 'REAL_INPUT_RACE' }), stable]);
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('100');
    expect(f.store.read((board, db) => externalInputs(db, board).map(step => step.files.map(file => file.path))))
      .toEqual([[second]]);

    await watcher.flush();
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('120');
    f.store.read((board, db) => {
      expect(externalInputs(db, board).map(step => step.files.map(file => file.path))).toEqual([[second], [first]]);
      const latest = currentRealTree(db, board, f.baseline).get(first)!;
      expect(contributionObjects(f.root).read(latest).toString()).toBe('actual latest input\n');
    });
  } finally { await watcher.close(); f.close(); }
});

test('concurrent direct handoffs share the live subscription instead of independent reads', async () => {
  const f = fixture();
  f.store.setBaseline(f.baseline, f.lease);
  const feed = discoveryFeed();
  const [left, right] = experts(f, ['LeftObserver', 'RightObserver']);
  try {
    const first = 'before/file.txt', second = 'unrelated.txt';
    writeFileSync(join(f.root, first), 'first direct input\n');
    writeFileSync(join(f.root, second), 'second direct input\n');
    const scans = await Promise.all([
      sampleHandoffRealInputs(f.store, { expert: left!, paths: [first] }, feed.discover),
      sampleHandoffRealInputs(f.store, { expert: right!, paths: [second] }, feed.discover),
    ]);
    expect(feed.requests).toHaveLength(1);
    expect(scans.map(scan => scan.scanStats.filesHashed)).toEqual([2, 2]);
    expect(f.store.read((board, db) => externalInputs(db, board).map(step => step.files.map(file => file.path).sort())))
      .toEqual([[first, second]]);
  } finally { f.close(); }
});

test('subscription retains startup events and queued parent changes during a worker sample', async () => {
  const f = fixture();
  const announced = new Set<string>();
  const updated = Promise.withResolvers<void>();
  let admit = false;
  let moved = false;
  const watcher = watchRealInputs(f.store, f.lease, {
    ready: () => admit,
    wake() {},
    notice(text) {
      if (!text.startsWith('文件有变化：')) return;
      for (const path of text.slice('文件有变化：'.length).split(', ')) announced.add(path);
      if (announced.has('after/file.txt') && announced.has('unrelated.txt')) updated.resolve();
    },
    progress(progress) {
      if (progress.stage !== 'load' || moved) return;
      moved = true;
      renameSync(join(f.root, 'before'), join(f.root, 'after'));
      writeFileSync(join(f.root, 'after', 'file.txt'), 'verified late bytes\n');
    },
  });
  // The asynchronous filesystem notification is the barrier, not this failure deadline.
  const timeout = setTimeout(() => updated.reject(new Error('The real watcher did not announce both verified edits.')), 4000);
  try {
    writeFileSync(join(f.root, 'unrelated.txt'), 'changed before baseline binding\n');
    f.store.setBaseline(f.baseline, f.lease);
    admit = true;
    watcher.refresh(f.store.view());
    await Promise.all([watcher.flush(), updated.promise]);
    const objects = contributionObjects(f.root);
    expect(moved).toBeTrue();
    f.store.read((board, db) => {
      for (const tree of [currentRealTree(db, board, f.baseline), revisionTree(db, f.baseline, board.workspace!.head!)]) {
        expect(tree.has('before/file.txt')).toBeFalse();
        expect(objects.read(tree.get('after/file.txt')!).toString()).toBe('verified late bytes\n');
        expect(objects.read(tree.get('unrelated.txt')!).toString()).toBe('changed before baseline binding\n');
      }
      expect(externalInputs(db, board).map(step => step.realRevision)).toEqual(realInputs(db, board).map(step => step.revision));
    });
  } finally {
    clearTimeout(timeout);
    await watcher.close();
    f.close();
  }
});

test('a late unpaired rename cannot confirm a superseded candidate in a different namespace',
  () => verifyScopedWatcher('late-rename'), 8_000);

test.skipIf(process.platform === 'win32' || process.geteuid?.() === 0)(
  'a widened namespace retry preserves a deep pending edit without a fresh filesystem event',
  () => verifyScopedWatcher('deep-retry'), 8_000,
);

test('an unchanged native watcher restart hashes only when coverage is unproven and does not publish a revision', async () => {
  const f = fixture();
  try {
    f.store.setBaseline(f.baseline, f.lease);
    const first = watchRealInputs(f.store, f.lease, { wake() {} });
    try { await first.flush(); } finally { await first.close(); }

    const notices: string[] = [];
    let counts: RealScanStats | undefined;
    let ready: DiscoveryReady | undefined;
    const second = watchRealInputs(f.store, f.lease, {
      wake() {},
      discover(request, live) {
        const native = startDiscovery(request, live);
        return { ...native, ready: native.ready.then(message => (ready = message)) };
      },
      notice(text) { notices.push(text); },
      progress(progress) { if (progress.stage === 'confirmed') counts = progress.scanStats; },
    });
    try { await second.flush(); } finally { await second.close(); }
    expect(ready).toBeDefined();
    if (process.platform !== 'win32') expect(ready!.gap).not.toBe('');
    expect(counts).toMatchObject(ready!.gap
      ? { filesHashed: 2, bytesHashed: Buffer.byteLength('initial bytes\noriginal sibling\n'),
        bytesReread: 0, objectsReused: 2, objectsWritten: 0, bytesVerifiedInCas: 0 }
      : { objectsWritten: 0, bytesVerifiedInCas: 0 });
    assertProjection(f.root, f.store, enumerate(f.root, { bytes: true }));
    expect(notices).toEqual([]);
    expect(f.store.read((board, db) => realInputs(db, board))).toEqual([]);
    expect(f.store.view().workspace?.head).toBe(f.baseline.tree);
  } finally { f.close(); }
});

test('a verified empty replay advances only the cursor, without reading the worktree or announcing a change', async () => {
  const f = fixture();
  try {
    f.store.setBaseline(f.baseline, f.lease);
    const before = discoveryFeed();
    const first = watchRealInputs(f.store, f.lease, { wake() {}, discover: before.discover });
    try { await first.flush(); } finally { await first.close(); }
    const index = f.store.view().workspace!.realIndex;
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('100');

    const feed = discoveryFeed(() => ({ cursor: '110' }));
    const stages: string[] = [], notices: string[] = [];
    let scan: RealScanStats | undefined;
    const second = watchRealInputs(f.store, f.lease, {
      wake() {}, discover: feed.discover, notice: text => { notices.push(text); },
      progress(progress) { stages.push(progress.stage); scan = progress.scanStats ?? scan; },
    });
    try { await second.flush(); } finally { await second.close(); }
    expect(feed.requests[0]).toMatchObject({ cursor: '100', volume: 'fixture-volume', journal: 'fixture-journal' });
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('110');
    expect(f.store.view().workspace!.realIndex).toEqual(index);
    expect(stages).not.toContain('load');
    expect(scan).toMatchObject({ directoryEntries: 0, filesHashed: 0, bytesHashed: 0, objectsWritten: 0 });
    expect(notices).toEqual([]);
    f.store.read((board, db) => {
      expect(realInputs(db, board)).toEqual([]);
      expect(externalInputs(db, board)).toEqual([]);
    });
    assertProjection(f.root, f.store, enumerate(f.root, { bytes: true }));
  } finally { f.close(); }
});

test('a rolled-back discovery confirmation never advances the cursor past queued data', async () => {
  const f = fixture();
  f.store.setBaseline(f.baseline, f.lease);
  const feed = discoveryFeed();
  const firstPath = 'before/file.txt', secondPath = 'unrelated.txt';
  let rejectConfirmation = false;
  const injected: WorkspaceStore = { ...f.store, mutate(change, owner, options) {
    return f.store.mutate((...args) => {
      const result = change(...args);
      if (rejectConfirmation) {
        rejectConfirmation = false;
        writeFileSync(join(f.root, secondPath), 'next interval, not confirmed yet\n');
        feed.events([named(secondPath)], '120');
        throw new Error('Abort after staging cursor and version changes');
      }
      return result;
    }, owner, options);
  } };
  const watcher = watchRealInputs(injected, f.lease, { wake() {}, ready: () => false, discover: feed.discover });
  try {
    await watcher.flush();
    const before = f.store.view().workspace!;
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('100');

    writeFileSync(join(f.root, firstPath), 'first interval, transaction will abort\n');
    feed.events([named(firstPath)], '110');
    rejectConfirmation = true;
    await expect(watcher.flush()).rejects.toMatchObject({ code: 'UNCONFIRMED_REAL_INPUT' });
    const rejected = f.store.view();
    expect(readRealDiscoveryCursor(rejected)?.cursor).toBe('100');
    expect(rejected.workspace).toMatchObject({ realRev: before.realRev, head: before.head, realIndex: before.realIndex });
    f.store.read((board, db) => {
      expect(realInputs(db, board)).toEqual([]);
      expect(externalInputs(db, board)).toEqual([]);
    });

    await watcher.flush();
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('120');
    f.store.read((board, db) => {
      for (const steps of [realInputs(db, board), externalInputs(db, board)]) {
        expect(steps.map(step => step.files.map(file => file.path).sort())).toEqual([[firstPath, secondPath].sort()]);
      }
    });
    assertProjection(f.root, f.store, enumerate(f.root, { bytes: true }));
  } finally { await watcher.close(); f.close(); }
});

test('events received during a scoped sample are confirmed with a later prefix', async () => {
  const f = fixture();
  f.store.setBaseline(f.baseline, f.lease);
  const feed = discoveryFeed();
  const firstPath = 'before/file.txt', secondPath = 'unrelated.txt';
  const confirmations: (string | undefined)[] = [];
  let inject = false;
  const watcher = watchRealInputs(f.store, f.lease, {
    wake() {}, ready: () => false, discover: feed.discover,
    progress(progress) {
      if (progress.stage === 'confirmed') confirmations.push(readRealDiscoveryCursor(f.store.view())?.cursor);
      if (progress.stage !== 'load' || !inject) return;
      inject = false;
      writeFileSync(join(f.root, secondPath), 'observed while the first scope is loading\n');
      feed.events([named(secondPath)], '120');
    },
  });
  try {
    await watcher.flush();
    writeFileSync(join(f.root, firstPath), 'first interval\n');
    feed.events([named(firstPath)], '110');
    inject = true;
    await watcher.flush();
    expect(confirmations).toEqual(['100', '110']);
    await watcher.flush();
    expect(confirmations).toEqual(['100', '110', '120']);
    f.store.read((board, db) => {
      for (const steps of [realInputs(db, board), externalInputs(db, board)]) {
        expect(steps.map(step => step.files.map(file => file.path))).toEqual([[firstPath], [secondPath]]);
      }
    });
    assertProjection(f.root, f.store, enumerate(f.root, { bytes: true }));
  } finally { await watcher.close(); f.close(); }
});

test('a second explicit flush samples an open writer even without another journal record', async () => {
  const f = fixture();
  f.store.setBaseline(f.baseline, f.lease);
  const feed = discoveryFeed();
  const watcher = watchRealInputs(f.store, f.lease, { wake() {}, ready: () => false, discover: feed.discover });
  try {
    const path = 'before/file.txt', target = join(f.root, path);
    const id = (file: string) => identity(lstatSync(join(f.root, file), { bigint: true }));
    const record = { path: '', fileId: id(path), parentId: id('before'), flags: DiscoveryFlag.unclosed };
    const stamp = 1_700_000_000;
    await watcher.flush();
    writeFileSync(target, 'first image\n');
    utimesSync(target, stamp, stamp);
    feed.events([record], '110');
    await watcher.flush();
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('100');
    assertProjection(f.root, f.store, enumerate(f.root, { bytes: true }));

    writeFileSync(target, 'other image\n');
    utimesSync(target, stamp, stamp);
    // On NTFS a repeated reason on the same open handle need not emit a second USN record.
    await watcher.flush();
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('100');
    assertProjection(f.root, f.store, enumerate(f.root, { bytes: true }));
    expect(f.store.read((board, db) => realInputs(db, board))).toHaveLength(2);

    feed.events([{ ...record, flags: 0 }], '120');
    await watcher.flush();
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('120');
    expect(f.store.read((board, db) => realInputs(db, board))).toHaveLength(2);
  } finally { await watcher.close(); f.close(); }
});

test('a full anchor uses the staged catalogue to ignore late unrelated bounded journal identities', async () => {
  const f = fixture();
  f.store.setBaseline(f.baseline, f.lease);
  const feed = discoveryFeed();
  let injected = false;
  const confirmations: (string | undefined)[] = [];
  const watcher = watchRealInputs(f.store, f.lease, {
    wake() {}, ready: () => false, discover: feed.discover,
    progress(progress) {
      if (progress.stage === 'confirmed') confirmations.push(readRealDiscoveryCursor(f.store.view())?.cursor);
      if (injected || progress.stage !== 'load') return;
      injected = true;
      feed.events([{ path: '', fileId: '172:9001', parentId: '172:9000', flags: 0 }], '110');
    },
  });
  try {
    await watcher.flush();
    expect(injected).toBeTrue();
    expect(confirmations).toEqual(['100']);
    await watcher.flush();
    expect(confirmations).toEqual(['100', '110']);
    expect(f.store.read((board, db) => externalInputs(db, board))).toEqual([]);
  } finally { await watcher.close(); f.close(); }
});

test.each([1, 257])('%i unrelated volume identities do not invalidate the sampled prefix or leapfrog it', async size => {
  const f = fixture();
  f.store.setBaseline(f.baseline, f.lease);
  const feed = discoveryFeed();
  let inject = false, resamples = 0;
  const scans: { through?: string; files?: number }[] = [];
  const watcher = watchRealInputs(f.store, f.lease, {
    wake() {}, ready: () => false, discover: feed.discover,
    progress(progress) {
      if (progress.stage === 'resampling') resamples++;
      if (progress.stage === 'confirmed') {
        scans.push({ through: readRealDiscoveryCursor(f.store.view())?.cursor, files: progress.scanStats?.filesHashed });
      }
      if (progress.stage !== 'load' || !inject) return;
      inject = false;
      const unrelated = Array.from({ length: size }, (_, i) =>
        ({ path: '', fileId: `172:${i + 9001}`, parentId: '172:9000', flags: 0 }));
      feed.events(unrelated, '120');
    },
  });
  try {
    await watcher.flush();
    const path = 'unrelated.txt';
    writeFileSync(join(f.root, path), 'actual change in the worktree\n');
    feed.events([named(path)], '110');
    inject = true;
    await watcher.flush();
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('110');
    expect(scans).toEqual([{ through: '100', files: 2 }, { through: '110', files: 1 }]);
    await watcher.flush();
    expect(resamples).toBe(0);
    expect(scans.at(-1)).toEqual({ through: '120', files: size === 1 ? 0 : 2 });
    expect(f.store.read((board, db) => realInputs(db, board))).toHaveLength(1);
    assertProjection(f.root, f.store, enumerate(f.root, { bytes: true }));
  } finally { await watcher.close(); f.close(); }
});

test('writer-set overflow discards the incomplete proof and resumes only after a new full anchor', async () => {
  const f = fixture();
  f.store.setBaseline(f.baseline, f.lease);
  let endpoint = '100';
  const feed = discoveryFeed(() => ({ gap: 'new-baseline-required', cursor: endpoint }));
  const watcher = watchRealInputs(f.store, f.lease, { wake() {}, ready: () => false, discover: feed.discover });
  try {
    await watcher.flush();
    endpoint = '200';
    const overflowingWriters = Array.from({ length: 257 }, (_, index) =>
      ({ path: '', fileId: `172:${index + 1000}`, parentId: '172:999', flags: DiscoveryFlag.unclosed }));
    feed.events(overflowingWriters, '110');
    writeFileSync(join(f.root, 'before/file.txt'), 'changed during writer coverage overflow\n');
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('100');
    await watcher.flush();
    expect(feed.requests).toHaveLength(2);
    expect(feed.requests[1]?.cursor).toBeUndefined();
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('200');
    assertProjection(f.root, f.store, enumerate(f.root, { bytes: true }));
  } finally { await watcher.close(); f.close(); }
});

test('explicit subscription loss covers unreported disk writes before confirming a new anchor', async () => {
  const f = fixture();
  f.store.setBaseline(f.baseline, f.lease);
  let endpoint = '100';
  const feed = discoveryFeed(() => ({ gap: 'replacement-subscription', cursor: endpoint }));
  const watcher = watchRealInputs(f.store, f.lease, { wake() {}, discover: feed.discover });
  try {
    await watcher.flush();
    feed.loss('provider overflow');
    writeFileSync(join(f.root, 'before/file.txt'), 'unreported while coverage was lost\n');
    endpoint = '200';
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('100');
    await watcher.flush();
    expect(feed.requests).toHaveLength(2);
    expect(feed.requests[1]?.cursor).toBeUndefined();
    expect(readRealDiscoveryCursor(f.store.view())?.cursor).toBe('200');
    assertProjection(f.root, f.store, enumerate(f.root, { bytes: true }));
  } finally { await watcher.close(); f.close(); }
});

test.each(['close', 'revoke'] as const)('a real worker cannot confirm bytes after watcher %s', async mode => {
  const f = fixture();
  f.store.setBaseline(f.baseline, f.lease);
  let cancelled: Promise<void> | undefined;
  let loaded = false;
  const watcher = watchRealInputs(f.store, f.lease, {
    wake() {},
    progress(progress) {
      if (progress.stage !== 'load' || loaded) return;
      loaded = true;
      if (mode === 'close') cancelled = watcher.close();
      else f.store.releaseCoordinator(f.lease);
    },
  });
  try {
    writeFileSync(join(f.root, 'unrelated.txt'), 'never confirmed by the old owner\n');
    const rejected = await watcher.flush(AbortSignal.timeout(4000)).catch((error: unknown) => error);
    expect(loaded).toBe(true);
    expect(rejected).toMatchObject({ code: 'UNCONFIRMED_REAL_INPUT' });
    await cancelled;
    expect(f.store.read((board, db) => realInputs(db, board))).toEqual([]);
    expect(f.store.view().workspace?.head).toBe(f.baseline.tree);
  } finally {
    await watcher.close();
    f.close();
  }
});
