import { expect, test } from 'bun:test';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync,
  utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { identity } from '../src/baseline/baseline-git.ts';
import { DiscoveryFlag, startDiscovery } from '../src/host/discovery-wire.ts';
import { watchRealInputs } from '../src/host/real-watch.ts';
import { reconcileRealInputs, settleRealInputs, type RealInputOptions } from '../src/publication/external-input.ts';
import { externalInputs, realInputs } from '../src/storage/input-history.ts';
import { readRealDiscoveryCursor } from '../src/storage/real-discovery-cursor.ts';
import { pendingRealIndexes, realIndexCoverage, realIndexIdentityPaths } from '../src/storage/real-index.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { within } from './discovery-fixture.ts';
import { assertProjection, contentChanges, enumerate, pathIndexRepository } from './path-index-fixture.ts';
import { discoveryFeed } from './real-watch-scope-fixture.ts';
import { confirmed, modes } from './scan-background-fixture.ts';

const stamp = 1_700_000_000;
const config = 'src/config.ts';
const original = 'export const limit = 1;\n';
const next = original.replace('1', '2');
const dep = 'node_modules/example/lib';
const depFile = `${dep}/index.js`;
const onDisk = { bytes: true } as const;

function physicalFiles(paths: Iterable<{ entry: { object: string | null }; identity: string }>): number {
  const identities = new Set<string>();
  for (const { entry, identity } of paths) if (entry.object !== null) identities.add(identity);
  return identities.size;
}

type Counts = { realSteps: number; externalSteps: number; revisions: number };
function assertBatchCounts(before: Counts, after: Counts, expected: number) {
  const physical = after.realSteps - before.realSteps;
  const shared = after.externalSteps - before.externalSteps;
  expect(physical).toBe(expected);
  expect(shared).toBe(expected);
  expect(after.revisions - before.revisions).toBe(physical + shared);
}

test.each(modes)('%s: each confirmed path batch agrees with independent enumeration, bytes, and identities', async mode => {
  using repo = pathIndexRepository({ [config]: original, 'src/Case.ts': 'export {};\n', 'packages/source/old/deep/data.bin': 'contents\0',
    'packages/dest/readme.md': 'consumer\n', '.omp/user-settings.json': '{}\n' });
  const { root, write } = repo;
  write(depFile, 'module.exports = 1;\n');
  write(`${dep}/sibling.js`, 'module.exports = 2;\n');
  write('notes/untracked.md', 'untracked and visible\n');
  write('notes/empty.txt', '');
  write('copies/shared.txt', 'two hard-linked names\n');
  linkSync(join(root, 'copies/shared.txt'), join(root, 'copies/linked.txt'));
  utimesSync(join(root, config), stamp, stamp);
  const store = openWorkspaceStore(root, mode);
  try {
    store.start('Verify the real path index');
    const lease = store.claimCoordinator('index-oracle');
    store.setBaseline(prepareBaseline(root), lease);
    expect(store.read(board => realIndexCoverage(board))).toBeFalse();
    let oracle = enumerate(root, onDisk);
    let control = confirmed(root);
    const sample = (scope: Pick<RealInputOptions, 'paths' | 'namespaces'> = {}) => reconcileRealInputs(store, { lease, ...scope });
    const check = (changed: string[] = [], physical = enumerate(root, onDisk), issues: string[] = []) => {
      const diskChanges = contentChanges(oracle, physical);
      expect(diskChanges).toEqual([...changed].sort());
      assertProjection(root, store, physical, { issues, reverseIdentities: true });
      const after = confirmed(root);
      assertBatchCounts(control, after, diskChanges.length ? 1 : 0);
      if (diskChanges.length) {
        expect(after.real).not.toBe(control.real);
        expect(after.head).not.toBe(control.head);
        const steps = store.read((board, db) => ({ real: realInputs(db, board).at(-1)!, external: externalInputs(db, board).at(-1)! }));
        expect(steps.real.previousRev).toBe(control.real ?? control.baseline!);
        expect(steps.real.revision).toBe(after.real!);
        expect(steps.real.writebackId).toBeUndefined();
        expect(steps.external.previousRev).toBe(control.head!);
        expect(steps.external.revision).toBe(after.head!);
        expect(steps.external.realRevision).toBe(after.real!);
        for (const { files } of [steps.real, steps.external]) {
          expect(files.map(file => file.path).sort()).toEqual([...changed].sort());
          for (const { path, before, after: post } of files) {
            expect(before).toEqual(oracle.paths.get(path)?.entry ?? null);
            expect(post).toEqual(physical.paths.get(path)?.entry ?? null);
          }
        }
      } else {
        expect(after.real).toBe(control.real);
        expect(after.head).toBe(control.head);
      }
      oracle = physical;
      control = after;
    };

    // An existing baseline is not index coverage. The first full sample must read it.
    const backfill = await sample();
    expect(backfill.scanStats.filesHashed).toBe(physicalFiles(oracle.paths.values()));
    expect(backfill.scanStats.objectsWritten).toBe(0);
    check();

    write(config, next);
    utimesSync(join(root, config), stamp, stamp);
    expect(String(lstatSync(join(root, config), { bigint: true }).mtimeNs)).toBe(oracle.paths.get(config)!.mtimeNs);
    const writeSample = await sample({ paths: [config, config] });
    expect(writeSample.scanStats.filesHashed).toBe(1);
    expect(writeSample.scanStats.bytesHashed).toBe(Buffer.byteLength(next));
    expect(writeSample.scanStats.objectsWritten).toBe(1);
    check([config]);

    const unchanged = await sample({ paths: [config, config] });
    expect(unchanged.scanStats.filesHashed).toBe(1);
    expect(unchanged.scanStats.objectsWritten).toBe(0);
    check();
    utimesSync(join(root, config), stamp + 5, stamp + 5);
    await sample({ paths: [config] });
    check();

    const oldIdentity = oracle.paths.get(config)!.identity;
    const temp = '.omp/conductor/replacement';
    write(temp, next);
    utimesSync(join(root, temp), stamp, stamp);
    renameSync(join(root, temp), join(root, config));
    await sample({ paths: [config], namespaces: ['src'] });
    check();
    expect(oracle.paths.get(config)!.identity).not.toBe(oldIdentity);
    expect(store.read((board, db) => realIndexIdentityPaths(db, board, oldIdentity))).toEqual([]);

    // Restore historical bytes. Equal to the immutable object is not equal to the current revision.
    write(config, original);
    utimesSync(join(root, config), stamp, stamp);
    const restore = await sample({ paths: [config] });
    expect(restore.scanStats.objectsWritten).toBe(0);
    check([config]);
    store.read((board, db) => {
      for (const steps of [realInputs(db, board), externalInputs(db, board)]) {
        const [edit, reversal] = steps;
        expect(steps).toHaveLength(2);
        expect(reversal!.previousRev).toBe(edit!.revision);
        expect(reversal!.revision).not.toBe(edit!.previousRev);
        const { before, after } = edit!.files[0]!;
        expect(reversal!.files).toMatchObject([{ path: config, before: after, after: before }]);
      }
    });

    const beforeDir = 'packages/source/old', afterDir = 'packages/dest/new';
    renameSync(join(root, beforeDir), join(root, afterDir));
    // Rename notification names only the target. Real identity links the old subtree to this candidate.
    await sample({ paths: [afterDir], namespaces: ['packages/dest'] });
    check([beforeDir, `${beforeDir}/deep`, `${beforeDir}/deep/data.bin`, afterDir, `${afterDir}/deep`, `${afterDir}/deep/data.bin`]);
    store.read((board, db) => {
      const deleted = [`${beforeDir}/deep/data.bin`, `${beforeDir}/deep`, beforeDir];
      const created = [afterDir, `${afterDir}/deep`, `${afterDir}/deep/data.bin`];
      for (const step of [realInputs(db, board).at(-1)!, externalInputs(db, board).at(-1)!]) {
        expect(step.files.map(file => file.path)).toEqual([...deleted, ...created]);
      }
    });

    renameSync(join(root, 'src/Case.ts'), join(root, 'src/temporary.ts'));
    renameSync(join(root, 'src/temporary.ts'), join(root, 'src/case.ts'));
    await sample({ paths: ['src/Case.ts', 'src/case.ts'], namespaces: ['src'] });
    check(['src/Case.ts', 'src/case.ts']);
    // A case-sensitive filesystem can also hold the two spellings at once.
    if (!existsSync(join(root, 'src/Case.ts'))) {
      write('src/Case.ts', 'export const upper = true;\n');
      await sample({ paths: ['src/Case.ts'], namespaces: ['src'] });
      check(['src/Case.ts']);
    }

    renameSync(join(root, afterDir), join(root, 'packages/dest/TEMP'));
    const renamed = 'packages/dest/NEW';
    renameSync(join(root, 'packages/dest/TEMP'), join(root, renamed));
    await sample({ paths: [afterDir, renamed], namespaces: ['packages/dest'] });
    check([afterDir, `${afterDir}/deep`, `${afterDir}/deep/data.bin`, renamed, `${renamed}/deep`, `${renamed}/deep/data.bin`]);

    const linkedIdentity = oracle.paths.get('copies/shared.txt')!.identity;
    renameSync(join(root, 'copies/shared.txt'), join(root, 'copies/renamed.txt'));
    // Include the extant alias: on POSIX the inode change stamp can change under both spellings.
    await sample({ paths: ['copies/shared.txt', 'copies/renamed.txt', 'copies/linked.txt'], namespaces: ['copies'] });
    check(['copies/shared.txt', 'copies/renamed.txt']);
    expect(store.read((board, db) => realIndexIdentityPaths(db, board, linkedIdentity)).sort())
      .toEqual(['copies/linked.txt', 'copies/renamed.txt']);

    // A write through either hard link invalidates the other even when no event names it.
    write('copies/renamed.txt', 'changed through the other binding\n');
    const aliasEdit = await sample({ paths: ['copies/renamed.txt'] });
    expect(aliasEdit.scanStats.filesHashed).toBe(1);
    check(['copies/linked.txt', 'copies/renamed.txt']);

    if (process.platform !== 'win32') {
      chmodSync(join(root, 'notes/untracked.md'), 0o755);
      const modeChange = await sample({ paths: ['notes/untracked.md'] });
      expect(modeChange.scanStats.objectsWritten).toBe(0);
      check(['notes/untracked.md']);
    }

    const removedIdentity = oracle.paths.get(`${renamed}/deep/data.bin`)!.identity;
    rmSync(join(root, renamed), { recursive: true });
    rmSync(join(root, depFile));
    write(`${dep}/new.js`, 'new ignored bytes\n');
    write('.omp/conductor/noise.txt', 'must not join the real index\n');
    await sample({ paths: [renamed, depFile, `${dep}/new.js`, '.omp/conductor/noise.txt'] });
    check([renamed, `${renamed}/deep`, `${renamed}/deep/data.bin`, depFile, `${dep}/new.js`]);
    expect(store.read((board, db) => realIndexIdentityPaths(db, board, removedIdentity))).toEqual([]);
    repo.checkGit();
  } finally { store.close(); }
}, 20_000);

test('a directory escape retains verified descendants, records an issue, and can recover', async () => {
  using repo = pathIndexRepository({ 'src/lib/index.ts': original });
  using outside = pathIndexRepository({ 'index.ts': 'external secret bytes\n', 'escape-only.txt': 'outside\n' });
  const { root, write } = repo;
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Reject links outside the project');
    const lease = store.claimCoordinator('link-escape');
    store.setBaseline(prepareBaseline(root), lease);
    await reconcileRealInputs(store, { lease });
    const verified = enumerate(root, onDisk);
    assertProjection(root, store, verified);
    const control = confirmed(root);

    const backedUp = '.omp/conductor/lib-backup';
    renameSync(join(root, 'src/lib'), join(root, backedUp));
    symlinkSync(outside.root, join(root, 'src/lib'), process.platform === 'win32' ? 'junction' : 'dir');
    const settlement = await settleRealInputs(store, { lease, paths: ['src/lib/index.ts', 'src/lib/escape-only.txt'] });
    expect(settlement.issues).toEqual([expect.objectContaining({ path: 'src/lib' })]);
    expect(settlement.deferred).toEqual([]);
    const obstructed = enumerate(root, { bytes: true, omit: new Set(['src/lib']) });
    for (const [path, row] of verified.paths) if (path === 'src/lib' || path.startsWith('src/lib/')) obstructed.paths.set(path, row);
    assertProjection(root, store, obstructed, { issues: ['src/lib'], reverseIdentities: true });
    const afterBlocked = confirmed(root);
    expect(afterBlocked.real).toBe(control.real);
    expect(afterBlocked.head).toBe(control.head);
    assertBatchCounts(control, afterBlocked, 0);

    rmSync(join(root, 'src/lib'));
    renameSync(join(root, backedUp), join(root, 'src/lib'));
    write('src/lib/index.ts', next);
    await reconcileRealInputs(store, { lease, paths: ['src/lib'] });
    assertProjection(root, store, enumerate(root, onDisk), { reverseIdentities: true });
    assertBatchCounts(control, confirmed(root), 1);
    expect(readFileSync(join(outside.root, 'index.ts'), 'utf8')).toBe('external secret bytes\n');
    repo.checkGit();
  } finally { store.close(); }
}, 10_000);

const permissionTest = test.skipIf(process.platform === 'win32' || process.geteuid?.() === 0);
permissionTest('an unreadable file is not a deletion, and bytes are verified after access is restored', async () => {
  using repo = pathIndexRepository({ [config]: original });
  const { root, write } = repo;
  const file = join(root, config);
  const store = openWorkspaceStore(root, 'isolated');
  try {
    store.start('Retain input when read access disappears');
    const lease = store.claimCoordinator('permission-recovery');
    store.setBaseline(prepareBaseline(root), lease);
    await reconcileRealInputs(store, { lease });
    const verified = enumerate(root, onDisk);
    const before = confirmed(root);
    write(config, next);
    chmodSync(file, 0);
    expect(() => readFileSync(file)).toThrow('EACCES');
    const blocked = await settleRealInputs(store, { lease, paths: [config] });
    expect(blocked.issues).toEqual([expect.objectContaining({ path: config, retry: true, reason: expect.stringContaining('EACCES') })]);
    assertProjection(root, store, verified, { issues: [config] });
    assertBatchCounts(before, confirmed(root), 0);

    chmodSync(file, 0o644);
    await reconcileRealInputs(store, { lease, paths: [config] });
    assertProjection(root, store, enumerate(root, onDisk));
    assertBatchCounts(before, confirmed(root), 1);
  } finally { chmodSync(file, 0o644); store.close(); }
}, 10_000);

test.each(modes)('%s: restarting observation catches same stamps and ignored input changed while offline', async mode => {
  using repo = pathIndexRepository({ [config]: original });
  const { root, write } = repo;
  write(depFile, 'module.exports = 1;\n');
  utimesSync(join(root, config), stamp, stamp);
  const originalStore = openWorkspaceStore(root, mode);
  try {
    originalStore.start('Observe changes across a worktree watcher restart');
    const first = originalStore.claimCoordinator('before-restart');
    originalStore.setBaseline(prepareBaseline(root), first);
    const watcher = watchRealInputs(originalStore, first, { wake() {} });
    try { await watcher.flush(); } finally { await watcher.close(); }
    assertProjection(root, originalStore, enumerate(root, onDisk), { reverseIdentities: true });
    originalStore.releaseCoordinator(first);
  } finally { originalStore.close(); }
  const before = confirmed(root);

  write(config, next);
  utimesSync(join(root, config), stamp, stamp);
  write(`${dep}/offline.js`, 'module.exports = 3;\n');
  rmSync(join(root, depFile));
  const restarted = openWorkspaceStore(root, mode);
  try {
    const lease = restarted.claimCoordinator('after-restart');
    const notices: string[] = [];
    const watcher = watchRealInputs(restarted, lease, { wake() {}, notice: text => { notices.push(text); } });
    try { await watcher.flush(); } finally { await watcher.close(); }
    assertProjection(root, restarted, enumerate(root, onDisk), { reverseIdentities: true });
    expect(notices).toEqual(['文件有变化：node_modules/example/lib/index.js, node_modules/example/lib/offline.js, src/config.ts']);
    const after = confirmed(root);
    expect(after.epoch).toBe(before.epoch + 1);
    assertBatchCounts(before, after, 1);
    repo.checkGit();
  } finally { restarted.close(); }
}, 15_000);

test('nameless creation replay can find a first user .omp file and an ignored dependency', async () => {
  using repo = pathIndexRepository({ [config]: original });
  const { root, write } = repo;
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Resolve first .omp input and ignored dependencies by parent identity');
    const lease = store.claimCoordinator('nameless-replay');
    const existing = `${dep}/existing.js`, created = '.omp/user-settings.json';
    write(existing, 'module.exports = 1;\n');
    store.setBaseline(prepareBaseline(root), lease);
    const feed = discoveryFeed();
    const watcher = watchRealInputs(store, lease, { wake() {}, discover: feed.discover, ready: () => false });
    try {
      await watcher.flush();
      const before = confirmed(root);
      const initial = enumerate(root, onDisk);
      expect(initial.paths.has('.omp')).toBeFalse();
      const id = (path: string) => identity(lstatSync(join(root, path), { bigint: true }));
      write(created, '{"setting": true}\n');
      write(existing, 'module.exports = 2;\n');
      feed.events([
        { path: '', fileId: id(created), parentId: id('.omp'), flags: DiscoveryFlag.subtree },
        { path: '', fileId: id(existing), parentId: id(dep), flags: 0 },
      ], '105');
      await watcher.flush();
      const after = enumerate(root, onDisk);
      expect(contentChanges(initial, after)).toEqual(['.omp', created, existing].sort());
      assertProjection(root, store, after, { reverseIdentities: true });
      expect(readRealDiscoveryCursor(store.view())?.cursor).toBe('105');
      assertBatchCounts(before, confirmed(root), 1);
      store.read((board, db) => {
        for (const steps of [realInputs(db, board), externalInputs(db, board)]) {
          expect(steps.at(-1)!.files.map(file => file.path).sort()).toEqual(['.omp', created, existing].sort());
        }
      });
    } finally { await watcher.close(); }
    repo.checkGit();
  } finally { store.close(); }
}, 8_000);

test('an inode hint naming only a private hard link still refreshes the public alias', async () => {
  const publicPath = 'src/public.txt', privatePath = '.omp/conductor/private-link';
  using repo = pathIndexRepository({ [publicPath]: 'original bytes\n', 'src/sibling.txt': 'untouched\n' });
  const { root, write } = repo;
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Verify public bytes after a private hard-link event');
    const lease = store.claimCoordinator('private-link-hint');
    store.setBaseline(prepareBaseline(root), lease);
    linkSync(join(root, publicPath), join(root, privatePath));
    const stat = lstatSync(join(root, publicPath), { bigint: true });
    const feed = discoveryFeed();
    const watcher = watchRealInputs(store, lease, { wake() {}, discover: feed.discover, ready: () => false });
    try {
      await watcher.flush();
      const before = confirmed(root);
      for (const [fileId, body] of [[String(stat.ino), 'bare inode hint\n'], [`${stat.dev}:${stat.ino}`, 'device and inode hint\n']] as const) {
        write(privatePath, body);
        feed.events([{ path: privatePath, fileId, parentId: '', flags: 0 }]);
        await watcher.flush();
        assertProjection(root, store, enumerate(root, onDisk), { reverseIdentities: true });
      }
      assertBatchCounts(before, confirmed(root), 2);
      expect(store.read((board, db) => realInputs(db, board).flatMap(step => step.files.map(file => file.path))))
        .toEqual([publicPath, publicPath]);
    } finally { await watcher.close(); }
    repo.checkGit();
  } finally { store.close(); }
}, 8_000);

test('a queued real watcher overflow widens the sample, with every observed file checked against disk', async () => {
  using repo = pathIndexRepository({ [config]: original, 'other/independent.txt': 'unrelated content\n' });
  const { root, write } = repo;
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Verify overflow recovery from real filesystem events');
    const lease = store.claimCoordinator('overflow');
    write(`${dep}/existing.js`, 'module.exports = 1;\n');
    const paths = Array.from({ length: 280 }, (_, index) => `event-${index}.js`);
    for (const path of paths) write(path, 'module.exports = 0;\n');
    store.setBaseline(prepareBaseline(root), lease);
    let ready = true;
    const delivered = Promise.withResolvers<void>();
    const pending = new Set(paths);
    const proven: { directoryEntries: number; filesHashed: number }[] = [];
    const watcher = watchRealInputs(store, lease, {
      wake() {}, ready: () => ready,
      discover(request, receive) {
        return startDiscovery(request, message => {
          receive(message);
          if (ready) return;
          if (message.type === 'loss') { delivered.resolve(); return; }
          for (const candidate of message.candidates) {
            pending.delete(candidate.path);
            if (!candidate.path && !candidate.fileId && candidate.flags & DiscoveryFlag.subtree) delivered.resolve();
          }
          if (paths.length - pending.size > 256) delivered.resolve();
        });
      },
      progress(progress) { if (progress.stage === 'confirmed' && progress.scanStats) proven.push(progress.scanStats); },
    });
    try {
      await watcher.flush();
      const initial = enumerate(root, onDisk);
      assertProjection(root, store, initial);
      ready = false;
      const before = confirmed(root);
      proven.length = 0;
      // Await actual named candidates or explicit provider loss, not arbitrary
      // activity from the volume's journal or a guessed notification delay.
      for (const path of paths) writeFileSync(join(root, path), 'module.exports = 1;\n');
      await within(delivered.promise, 'native candidate burst or explicit loss', 8000);
      assertBatchCounts(before, confirmed(root), 0);
      ready = true;
      watcher.refresh(store.view());
      await watcher.flush();
      const live = enumerate(root, onDisk);
      expect(contentChanges(initial, live)).toEqual([...paths].sort());
      assertProjection(root, store, live);
      const totalFiles = physicalFiles(live.paths.values());
      expect(proven.some(scan => scan.filesHashed === totalFiles && scan.directoryEntries >= live.paths.size)).toBeTrue();
      assertBatchCounts(before, confirmed(root), 1);
    } finally { await watcher.close(); }
    repo.checkGit();
  } finally { store.close(); }
}, 15_000);

test('an aborted DB batch does not expose a directory prefix or advance the active index', async () => {
  using repo = pathIndexRepository({ [config]: original });
  const { root, write } = repo;
  const store = openWorkspaceStore(root, 'isolated');
  try {
    store.start('Keep staged index rows hidden from readers');
    const lease = store.claimCoordinator('cancelled-index-stage');
    store.setBaseline(prepareBaseline(root), lease);
    await reconcileRealInputs(store, { lease });
    const oracle = enumerate(root, onDisk);
    const before = confirmed(root);
    const ref = store.view().workspace!.realIndex;
    for (let i = 0; i < 270; i++) write(`${dep}/item-${i}.js`, `module.exports = ${i};\n`);
    const stop = new AbortController();
    const cancellation = new Error('Cancel after a real index chunk was staged');
    let hidden = false;
    const result = await settleRealInputs(store, { lease, paths: ['node_modules'], signal: stop.signal, onProgress() {
      if (hidden || !store.read((_board, db) => pendingRealIndexes(db).length)) return;
      hidden = true;
      assertProjection(root, store, oracle, { reverseIdentities: true });
      expect(store.view().workspace!.realIndex).toEqual(ref);
      stop.abort(cancellation);
    } }).catch((error: unknown) => error);
    expect(hidden).toBeTrue();
    expect(result).toBe(cancellation);
    assertProjection(root, store, oracle);
    expect(store.view().workspace!.realIndex).toEqual(ref);
    expect(store.read((_board, db) => pendingRealIndexes(db))).toEqual([]);
    const afterCancelled = confirmed(root);
    expect(afterCancelled.head).toBe(before.head);
    expect(afterCancelled.real).toBe(before.real);
    assertBatchCounts(before, afterCancelled, 0);

    await reconcileRealInputs(store, { lease, paths: ['node_modules'] });
    const actual = enumerate(root, onDisk);
    assertProjection(root, store, actual);
    assertBatchCounts(before, confirmed(root), 1);
  } finally { store.close(); }
}, 15_000);

test('moving the same control and Git data to a different directory at the same name cannot rebind the goal', async () => {
  using repo = pathIndexRepository({ [config]: original });
  const { root } = repo;
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Pin the workspace root per goal');
    const lease = store.claimCoordinator('old-root');
    store.setBaseline(prepareBaseline(root), lease);
    await reconcileRealInputs(store, { lease });
    assertProjection(root, store, enumerate(root, onDisk));
    store.releaseCoordinator(lease);
  } finally { store.close(); }
  const control = confirmed(root);
  const originalRoot = enumerate(root).rootIdentity;
  const scratch = mkdtempSync(join(tmpdir(), 'conductor-path-root-'));
  try {
    const moved = join(scratch, 'moved');
    renameSync(root, moved);
    mkdirSync(root);
    for (const name of readdirSync(moved)) renameSync(join(moved, name), join(root, name));
    expect(enumerate(root).rootIdentity).not.toBe(originalRoot);
    expect(() => {
      const reopened = openWorkspaceStore(root, 'local');
      try { reopened.claimCoordinator('replacement-root'); } finally { reopened.close(); }
    }).toThrow('Workspace root identity mismatch.');
    expect(confirmed(root)).toEqual(control);
    repo.checkGit();
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}, 10_000);
