// bun tests/native-capture-benchmark.ts [all|baseline|readers|sqlite|faults] [small-files=320] [rounds=1]
// bun tests/native-capture-benchmark.ts evidence [files=20000] [rounds=3] [mixed|small] [large-MiB=8]
// Requires the built workspace provider, but does not mount a workspace.
import { Database } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { copyFileSync, readFileSync, readdirSync, realpathSync, renameSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { providerPath } from '../bin/workspace-component.mjs';
import { captureProject } from '../src/baseline/baseline-capture.ts';
import { directoryIdentity, git, identity, stat, worktreeBoundary } from '../src/baseline/baseline-git.ts';
import { projectNativeTree, sampleNativeTree } from '../src/baseline/baseline-native-tree.ts';
import { currentRealTree, reconcileRealInputs, type RealInputSettlement } from '../src/publication/external-input.ts';
import { externalInputs, realInputs } from '../src/storage/input-history.ts';
import { revisionTree } from '../src/workspace/branch-state.ts';
import { withNativeCollector, type NativeCaptureStats, type NativeCollector, type NativeResult } from '../src/baseline/native-collector.ts';
import { createContentBatch, initializeContentObjects, writeContent, type ContentBatchStats } from '../src/storage/content-objects.ts';
import { objectTempName } from '../src/storage/content-object-files.ts';
import { processOwnerState } from '../src/storage/process-identity.ts';
import { objectBootstrapTable, contentSpoolTable } from '../src/storage/workspace-object-maintenance.ts';
import { openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import type { BackgroundProgress } from '../src/workspace/background.ts';
import { catalogCheckpoint, contentBoundary, contentCatalog, contentCatalogPath, contentDigest, contentWalBytes,
  looseContentPath } from './content-interoperability-fixture.ts';
import { assertPhysicalImages, confirmed, countRows, databasePath, gitState, hashFile, inspectSqlite, largePath, MiB,
  scanFixture, type Files, type Image } from './scan-background-fixture.ts';
import { enumerate } from './path-index-fixture.ts';
import { captureSpace, elapsed, emit, failure, fileBytes, physicalIo, recordSample, sampleMemory, storageEvidence,
  summarizeSamples, type SampleMemory } from './capture-evidence.ts';

const usage = `bun tests/native-capture-benchmark.ts [all|baseline|readers|sqlite|faults] [small-files=320, 1..512] [rounds=1, 1..5]
bun tests/native-capture-benchmark.ts evidence [files=20000, mixed: 3..100000, small: 256..100000] [rounds=3, 1..15] [mixed|small] [large-MiB=8, 1..64]`;
const fileMode = 0o100644;
const readerCounts = [1, 2, 4, 8] as const;
const objectId = (root: string) => { const file = stat(contentCatalogPath(root)); return file ? identity(file) : null; };
const rowCount = (db: Database) => db.query<{ n: number }, []>('SELECT count(*) AS n FROM content_objects').get()!.n;
const image = (bytes: Buffer) => ({ object: contentDigest(bytes), size: bytes.length, mode: fileMode });
const take = <T>(result: NativeResult<T>) => {
  if (!result.ok) throw new Error(`${result.path}: ${result.code}: ${result.message}`);
  return result.value;
};

function repeatedInputs(root: string, files: Files) {
  const bySize = new Map<number, string>();
  for (const [path, item] of files) {
    if (path === largePath) continue;
    const first = bySize.get(item.size);
    if (first) {
      copyFileSync(join(root, first), join(root, path));
      files.set(path, files.get(first)!);
    } else bySize.set(item.size, path);
  }
}

function distinct(files: Iterable<{ object: string; size: number }>) {
  const objects = new Map<string, number>();
  for (const { object, size } of files) objects.set(object, size);
  return objects;
}

function workload(files: Files) {
  const unique = distinct(files.values());
  let sourceBytes = 0, distinctBytes = 0;
  for (const { size } of files.values()) sourceBytes += size;
  for (const size of unique.values()) distinctBytes += size;
  return { files: files.size, sourceBytes, distinctObjects: unique.size, distinctBytes };
}

async function checkCatalog(root: string, expected: ReadonlyMap<string, number>, sources?: ReadonlyMap<string, string | Buffer>) {
  using db = new Database(contentCatalogPath(root), { readonly: true, strict: true });
  assert.deepEqual(db.query('PRAGMA journal_mode').values(), [['wal']]);
  assert.deepEqual(db.query('PRAGMA integrity_check').values(), [['ok']]);
  const loose: string[] = [];
  let verified = 0;
  for (const row of db.query<{ digest: string; size: number; kind: number; body: Uint8Array | null }, []>(
    'SELECT digest,size,kind,body FROM content_objects').iterate()) {
    assert.equal(row.size, expected.get(row.digest), `unexpected catalog row ${row.digest}`);
    if (row.size > contentBoundary) {
      assert.equal(row.kind, 0);
      assert.equal(row.body, null);
      assert.equal(stat(looseContentPath(root, row.digest))?.size, BigInt(row.size));
      const saved = looseContentPath(root, row.digest), source = sources?.get(row.digest);
      if (source) {
        const actual = readFileSync(saved);
        assert(actual.equals(typeof source === 'string' ? readFileSync(join(root, source)) : source), row.digest);
      } else assert.equal(await hashFile(saved), row.digest);
      loose.push(row.digest);
    } else {
      assert.equal(row.kind, 1);
      assert(row.body);
      assert.equal(row.body.byteLength, row.size);
      const source = sources?.get(row.digest);
      if (source) assert((typeof source === 'string' ? readFileSync(join(root, source)) : source).equals(row.body), row.digest);
      else assert.equal(contentDigest(Buffer.from(row.body.buffer, row.body.byteOffset, row.body.byteLength)), row.digest);
    }
    verified++;
  }
  assert.equal(verified, expected.size);
  assert.deepEqual(readdirSync(dirname(looseContentPath(root, '_'))).sort(), loose.sort(), 'extra loose object or spool');
  return verified;
}

function checkFiles(entries: Iterable<{ path: string; mode: number; object: string | null; size: number }>, files: Files) {
  const actual = new Map(Array.from(entries).filter(row => row.object !== null).map(({ path, mode, object, size }) => [path, { mode, object, size }]));
  assert.deepEqual(actual, files);
}

type GitInputs = {
  path: string;
  head: Image;
  index: Image;
  work: Image;
  snapshot: { head: string; index: Buffer };
};

function gitInputs(root: string, stage: boolean): GitInputs {
  const path = '.gitignore';
  if (stage) {
    writeFileSync(join(root, path), '/generated/\n# staged\n');
    git(root, ['add', '--', path]).check();
    writeFileSync(join(root, path), '/generated/\n# working\n');
  }
  const head = image(git(root, ['show', `HEAD:${path}`]).check());
  const index = image(git(root, ['show', `:${path}`]).check());
  const work = image(readFileSync(join(root, path)));
  return { path, head, index, work, snapshot: gitState(root) };
}

const start = (root: string) => {
  const store = openWorkspaceStore(root, 'local');
  try {
    store.start('Measure scaled native capture');
    return { store, lease: store.claimCoordinator('native-capture-benchmark') };
  } catch (error) { store.close(); throw error; }
};

async function productionCapture(root: string, store: WorkspaceStore, lease: WorkspaceLease, generatedFiles: Files,
  inputs: GitInputs) {
  const files = new Map(generatedFiles).set(inputs.path, inputs.work);
  const before = objectId(root);
  using observer = new Database(databasePath(root), { readonly: true, strict: true });
  let installed: string | null | undefined, observationMs = 0;
  const progress: Array<BackgroundProgress & { atMs: number }> = [];
  const started = performance.now();
  const result = await captureProject(store, lease, { kind: 'startup', captureExisting: true }, {
    onProgress(event) {
      progress.push({ ...event, atMs: elapsed(started) });
      if (event.stage === 'baseline-staged') {
        const observed = performance.now();
        if (observer.query('SELECT 1 FROM sqlite_schema WHERE name=?').get(objectBootstrapTable)) {
          installed = observer.query<{ installed_catalog: string | null }, []>(
            `SELECT installed_catalog FROM ${objectBootstrapTable} WHERE id=1`).get()?.installed_catalog;
        }
        observationMs += elapsed(observed);
      }
    },
  });
  const captureToConfirmationMs = elapsed(started);

  assert.equal(result.state, 'prepared');
  const after = objectId(root);
  assert(after);
  if (before) assert.equal(after, before, 'active catalog was replaced');
  if (installed) assert.equal(after, installed, 'confirmed catalog differs from private-install receipt');
  const baseline = store.baseline();
  assert.equal(baseline.head, inputs.snapshot.head);
  checkFiles(baseline.entries, files);
  checkFiles(baseline.headTree.entries, new Map([[inputs.path, inputs.head]]));
  checkFiles(baseline.index.entries, new Map([[inputs.path, inputs.index]]));
  assert.deepEqual(gitState(root), inputs.snapshot);
  assert.equal(await hashFile(join(root, inputs.path)), inputs.work.object);
  await assertPhysicalImages(root, generatedFiles);
  const verifiedObjects = await checkCatalog(root, distinct([...files.values(), inputs.head, inputs.index]));
  assert.equal(inspectSqlite(root, db => countRows(db, 'workspace_baseline_captures')), 0);
  const stageBytes: Record<string, number> = {};
  let previous = 0;
  for (const { stage, bytes } of progress) {
    assert(bytes >= previous);
    stageBytes[stage] = (stageBytes[stage] ?? 0) + bytes - previous;
    previous = bytes;
  }
  const expected = workload(files);
  const nativeWorkingBytes = (stageBytes['capturing-working-tree'] ?? 0) + (stageBytes['reconciling-working-tree'] ?? 0);
  const verifiedWholeTree = Object.hasOwn(stageBytes, 'verifying-working-tree');
  const wholeTreeVerificationBytes = stageBytes['verifying-working-tree'] ?? 0;
  assert(nativeWorkingBytes >= expected.sourceBytes);
  if (verifiedWholeTree) {
    assert(wholeTreeVerificationBytes >= expected.sourceBytes, 'gap verification progress omitted bytes from a completed full pass');
  }
  return { captureToConfirmationMs, routeObservationMs: observationMs, ...expected, verifiedObjects, progress, stageBytes,
    nativeWorkingBytes, wholeTreeVerificationBytes,
    singleWorkingAcquisitionObserved: nativeWorkingBytes === expected.sourceBytes && !verifiedWholeTree,
    catalogRoute: installed ? 'private-install-receipt-matches' : before ? 'existing-wal-same-identity' : 'new-catalog-no-private-install-receipt',
    walBytesAfterConfirmation: contentWalBytes(root) };
}

async function baselineSample(smallFiles: number, round: number, active: boolean) {
  using fixture = scanFixture(smallFiles, 2 * MiB + 13);
  const root = realpathSync(fixture.root);
  repeatedInputs(root, fixture.initial);
  const inputs = gitInputs(root, true);
  // Seed only one matching BLOB: the active sample still has the same source files and must insert all other objects.
  if (active) {
    initializeContentObjects(root);
    assert.equal(writeContent(root, readFileSync(join(root, fixture.initial.keys().next().value!))), fixture.initial.values().next().value!.object);
  }
  const { store, lease } = start(root);
  try {
    emit({ type: 'raw-sample', path: 'captureProject', phase: active ? 'preexisting-catalog' : 'first-build-eligible', round,
      filesystemType: statfsSync(root).type, ...await productionCapture(root, store, lease, fixture.initial, inputs) });
  } finally { try { store.releaseCoordinator(lease); } finally { store.close(); } }
}

async function readerSample(smallFiles: number, round: number, readers: typeof readerCounts[number], repeated = false) {
  using fixture = scanFixture(smallFiles, 2 * MiB + 13);
  const root = realpathSync(fixture.root);
  if (repeated) repeatedInputs(root, fixture.initial);
  const path = '.gitignore';
  const files = new Map(fixture.initial).set(path, image(readFileSync(join(root, path))));
  const expected = workload(files);
  const rootIdentity = directoryIdentity(root);
  const internal = worktreeBoundary(root, join(root, '.git'), join(root, '.git'), join(root, '.git', 'index'));
  initializeContentObjects(root);
  let native!: NativeCaptureStats, readBytes = 0;
  const started = performance.now();
  const tree = await withNativeCollector(root, { rootIdentity, readers, onStats: stats => { native = stats; },
    onReadBytes: bytes => { readBytes += bytes; } }, collector => sampleNativeTree(collector,
    { rootIdentity, internal, modes: new Map(), requireWriteExclusion: false }));
  const collectorToCloseMs = elapsed(started);
  assert.equal(readBytes, expected.sourceBytes, 'stable traversal did not report exactly one acquisition pass');
  assert.equal(native.objectsWritten, expected.distinctObjects);
  assert.equal(native.objectsReused, expected.files - expected.distinctObjects);
  assert.equal(native.bytesWritten, expected.distinctBytes);
  assert.equal(native.bytesReused, expected.sourceBytes - expected.distinctBytes);
  checkFiles(projectNativeTree(tree).entries, files);
  await assertPhysicalImages(root, fixture.initial);
  emit({ type: 'raw-sample', path: 'withNativeCollector/sampleNativeTree',
    phase: repeated ? 'native-dedup-heavy' : 'native-readers', readers, round,
    ...expected, collectorToCloseMs, reportedWorktreeReadBytes: readBytes, native, walBytesAfterClose: contentWalBytes(root),
    verifiedObjects: await checkCatalog(root, distinct(files.values())) });
}

async function target(collector: NativeCollector, path: string) {
  const at = path.lastIndexOf('/');
  const [result] = await collector.list([{ path: at < 0 ? '' : path.slice(0, at) }]);
  const stamp = take(result!).entries.find(entry => entry.name === path.slice(at + 1))?.stamp;
  assert(stamp);
  return { path, identity: stamp.identity, version: stamp.version };
}

async function sqliteSample(round: number, contention: boolean, evidence = false) {
  using fixture = scanFixture(1, 2 * MiB + 13);
  const root = realpathSync(fixture.root);
  const [path, expected] = fixture.initial.entries().next().value!;
  initializeContentObjects(root);
  const seed = Buffer.from('initial catalog row outside measured interval');
  const seedId = writeContent(root, seed);
  const small = Buffer.from('foreground writer changes the shared WAL in its own transaction');
  const smallId = contentDigest(small);
  const before = captureSpace(root);
  const memory = sampleMemory();
  const started = performance.now();
  using reader = contentCatalog(root);
  using lock = contentCatalog(root);
  lock.exec('PRAGMA synchronous=FULL');
  reader.exec('PRAGMA query_only=ON');
  if (contention) reader.exec('BEGIN');
  assert.equal(rowCount(reader), 1);
  let native!: NativeCaptureStats, lockHeldMs: number | undefined, requestToDurableAckMs = 0;
  let smallWriterCommitMs: number | null = null, readBytes = 0, directoryMs = 0;
  await withNativeCollector(root, { ...(evidence ? {} : { readers: 1 as const }), deadlineMs: 5000,
    onStats: stats => { native = stats; }, onReadBytes: bytes => { readBytes += bytes; } }, async collector => {
    const listing = performance.now();
    const request = await target(collector, path);
    directoryMs = elapsed(listing);
    let timer: ReturnType<typeof setTimeout> | undefined, writerError: unknown;
    if (contention) {
      lock.exec('BEGIN IMMEDIATE');
      const acquired = performance.now();
      const release = () => {
        try {
          lock.run('INSERT INTO content_objects(digest,size,kind,body) VALUES(?,?,1,?)', [smallId, small.length, small]);
          const commit = performance.now();
          lock.exec('COMMIT');
          smallWriterCommitMs = elapsed(commit);
        } catch (error) {
          if (lock.inTransaction) lock.exec('ROLLBACK');
          writerError = error;
        } finally { lockHeldMs = elapsed(acquired); }
      };
      timer = setTimeout(release, 150);
    }
    try {
      // No flush, additional row, or large stream can trigger this receipt. The measured interval includes acquisition and commit.
      const queued = performance.now();
      const [result] = await collector.read([request]);
      requestToDurableAckMs = elapsed(queued);
      if (writerError) throw writerError;
      assert.equal(take(result!).object, expected.object);
    } finally {
      clearTimeout(timer);
      if (lock.inTransaction) lock.exec('ROLLBACK');
    }
  });
  const collectorToCloseMs = elapsed(started);
  const walBytesAtClose = contentWalBytes(root);
  assert.equal(native.batches, 1);
  assert.equal(native.busyRetries > 0, contention);
  assert.equal(native.blockedFrames > 0, contention);
  const snapshotRowsAtClose = rowCount(reader);
  assert.equal(snapshotRowsAtClose, contention ? 1 : 2);
  if (contention) reader.exec('ROLLBACK');
  const rowsAfterSnapshotRelease = rowCount(reader);
  assert.equal(rowsAfterSnapshotRelease, contention ? 3 : 2);
  const draining = performance.now();
  const drain = catalogCheckpoint(lock, 'TRUNCATE');
  const manualDrainMs = elapsed(draining);
  const walBytesAfterDrain = contentWalBytes(root);
  const closing = performance.now();
  reader.close();
  lock.close();
  const closeMs = elapsed(closing), totalMs = elapsed(started);
  const measuredMemory = memory(native.peakPayloadBytes);
  assert.equal(drain.busy, 0);
  assert.equal(walBytesAfterDrain, 0);
  assert.equal(readBytes, expected.size);
  const expectedObjects = new Map([[seedId, seed.length], [expected.object, expected.size]]);
  const sources = new Map<string, string | Buffer>([[seedId, seed], [expected.object, path]]);
  if (contention) {
    assert(smallWriterCommitMs !== null && lockHeldMs !== undefined);
    expectedObjects.set(smallId, small.length);
    sources.set(smallId, small);
  }
  await assertPhysicalImages(root, fixture.initial);
  fixture.checkGit();
  const verifiedObjects = await checkCatalog(root, expectedObjects, sources);
  const timings = { directoryMs, requestToDurableAckMs, collectorToCloseMs, lockHeldMs: lockHeldMs ?? null, smallWriterCommitMs,
    finalDrainMs: manualDrainMs, closeMs, maxLockWaitMs: null };
  if (evidence) emit({ type: 'sample', phase: 'concurrent-small-writer', round, valid: true, totalMs, timings,
    scope: 'controlled native bridge/SQLite contention micro, not a full filesystem capture',
    workload: { files: 1, sourceBytes: expected.size, newLogicalBytes: expected.size + small.length },
    cache: 'process-warm; preexisting active catalog and pinned reader; OS cache not cleared',
    durability: 'native production WAL/FULL plus committed foreground row and TRUNCATE after reader release',
    counters: { readBytes, native, physicalIo, memory: measuredMemory, walBytesAtClose, snapshotRowsAtClose,
      rowsAfterSnapshotRelease, drain, storage: storageEvidence(before, captureSpace(root), native.walPeakBytes) },
    validation: { verifiedObjects, independentCatalogIntegrity: true, pinnedReaderStayedOld: true } });
  else emit({ type: 'raw-sample', path: 'withNativeCollector', phase: contention ? 'underfilled-write-lock-and-old-reader' : 'underfilled-age-only',
    round, fileBytes: expected.size, contention, ...timings, walBytesAtClose, snapshotRowsAtClose,
    rowsAfterSnapshotRelease, native, manualDrainMs, manualDrain: drain, walBytesAfterDrain, verifiedObjects });
}

async function faultSample(round: number) {
  using fixture = scanFixture(1, 8 * MiB + 13);
  const root = realpathSync(fixture.root);
  const inputs = gitInputs(root, false);
  initializeContentObjects(root);
  const { store, lease } = start(root);
  try {
    using lock = contentCatalog(root);
    const stream = fixture.initial.get(largePath)!;
    const [priorPath, prior] = fixture.initial.entries().next().value!;
    const beforeFault = new Map([[prior.object, prior.size]]);
    let pid: number | undefined, signalledAt: number | undefined, signalledAtBytes: number | undefined;
    let streamRequested = false;
    let closed = false;
    const started = performance.now();
    try {
      await assert.rejects(withNativeCollector(root, { readers: 1, deadlineMs: 5000, onSpawn: owner => { pid = owner.pid; },
        onStats: () => { closed = true; }, onReadBytes(bytes) {
          if (streamRequested && signalledAt === undefined) {
            assert(pid);
            signalledAt = performance.now();
            signalledAtBytes = bytes;
            process.kill(pid, 'SIGKILL');
          }
        } }, async collector => {
        const [committed] = await collector.read([await target(collector, priorPath)]);
        assert.equal(take(committed!).object, prior.object);
        const request = await target(collector, largePath);
        // Prevent a fast stream from committing before the parent receives the first read progress frame.
        lock.exec('BEGIN IMMEDIATE');
        streamRequested = true;
        await collector.read([request]);
      }), { code: 'PROVIDER_LOST' });
    } finally { if (lock.inTransaction) lock.exec('ROLLBACK'); }
    const collectorStartToLossReapedMs = elapsed(started);
    assert(signalledAt !== undefined && signalledAtBytes && signalledAtBytes < stream.size, 'fault did not see partial stream progress');
    const signalToReapedMs = elapsed(signalledAt);
    assert(!closed, 'failed collector reported confirmed close');
    assert.equal(store.view().workspace?.baselineId, undefined);
    assert.equal(inspectSqlite(root, db => countRows(db, contentSpoolTable)), 0);
    const durableObjectsAfterLoss = await checkCatalog(root, beforeFault);

    const savedPath = join(root, largePath);
    const lostPath = `${savedPath}.moved`;
    // Rename between directory stamp and acquisition: the bridge must not return a durable file receipt for the stale stamp.
    const sourceLossStarted = performance.now();
    const result = await withNativeCollector(root, { readers: 1, deadlineMs: 5000 }, async collector => {
      const request = await target(collector, largePath);
      renameSync(savedPath, lostPath);
      try { return (await collector.read([request]))[0]!; }
      finally { renameSync(lostPath, savedPath); }
    });
    const sourceLossToCloseMs = elapsed(sourceLossStarted);
    assert(!result.ok && result.code === 'UNSTABLE');
    await checkCatalog(root, beforeFault);

    const cancelled = new AbortController();
    const reason = new Error('benchmark cancellation during production stream');
    let abortedAt: number | undefined, cancelProgress: BackgroundProgress | undefined;
    const cancellationStarted = performance.now();
    await assert.rejects(captureProject(store, lease, { kind: 'startup', captureExisting: true }, {
      signal: cancelled.signal,
      onProgress(event) {
        if (event.stage !== 'capturing-working-tree' || event.bytes < 4 * MiB) return;
        cancelProgress = event;
        abortedAt = performance.now();
        cancelled.abort(reason);
      },
    }), error => error === reason);
    const productionStartToCancellationMs = elapsed(cancellationStarted);
    assert(cancelProgress && abortedAt !== undefined);
    const abortToSettledMs = elapsed(abortedAt);
    assert.equal(store.view().workspace?.baselineId, undefined);
    assert.equal(inspectSqlite(root, db => countRows(db, contentSpoolTable) + countRows(db, 'workspace_baseline_captures')), 0);
    const retry = await productionCapture(root, store, lease, fixture.initial, inputs);
    emit({ type: 'raw-sample', path: 'withNativeCollector then captureProject', phase: 'stream-loss-and-retry', round,
      streamBytes: stream.size, collectorStartToLossReapedMs, signalToReapedMs, signalledAtReportedSourceBytes: signalledAtBytes,
      sourceLossToCloseMs, sourceLossCode: result.code, durableObjectsAfterLoss, failedCapturePublished: false,
      productionStartToCancellationMs, cancelProgress, abortToSettledMs, retry });
  } finally { try { store.releaseCoordinator(lease); } finally { store.close(); } }
}

async function conflictSamples(round: number) {
  using fixture = scanFixture(1, 2 * MiB + 13);
  const root = realpathSync(fixture.root);
  const [path, expected] = fixture.initial.entries().next().value!;
  const original = readFileSync(join(root, path));
  initializeContentObjects(root);
  assert.equal(writeContent(root, original), expected.object);
  for (const wrongLength of [true, false]) {
    const body = Buffer.alloc(original.length - Number(wrongLength), original[0]! ^ 255);
    {
      using db = contentCatalog(root);
      assert.equal(db.run('UPDATE content_objects SET size=?, body=? WHERE digest=?', [body.length, body, expected.object]).changes, 1);
    }
    let native!: NativeCaptureStats;
    const started = performance.now();
    const result = await withNativeCollector(root, { readers: 1, onStats: stats => { native = stats; } }, async collector =>
      (await collector.read([await target(collector, path)]))[0]!);
    const collectorToCloseMs = elapsed(started);
    assert(!result.ok);
    assert.equal(result.code, 'WORKSPACE_OBJECT_STORE');
    assert.match(result.message, wrongLength ? /type or size/i : /incorrect digest/i);
    using db = contentCatalog(root);
    const saved = db.query<{ size: number; body: Uint8Array }, [string]>('SELECT size,body FROM content_objects WHERE digest=?').get(expected.object);
    assert.equal(saved?.size, body.length);
    assert(saved?.body && body.equals(saved.body), 'collector overwrote an untrusted CAS winner');
    assert.equal(rowCount(db), 1);
    emit({ type: 'raw-sample', path: 'withNativeCollector', phase: wrongLength ? 'reject-wrong-length' : 'reject-corrupt-winner',
      round, requestedBytes: expected.size, storedBytes: body.length, collectorToCloseMs, native, errorCode: result.code });
  }
}

const capturePhases = ['process-cold-initial', 'process-warm-dedup', 'process-warm-full-rewrite', 'concurrent-small-writer'] as const;
type ForegroundWrite = { readyMs: number; requestedAt: number; enqueuedAt: number; stats: ContentBatchStats };
type ForegroundOverlap = { acquisitionBytesBeforeRequest: number; nativeWriterActiveAtSubmission: true;
  synchronization: 'natural-progress' | 'held-catalog-write-lock'; acquisitionEvidence: 'worker-progress' | 'native-stream-spool' };

async function foregroundWrite(root: string, bytes: Buffer, object: string, origin: number,
  submitted: () => void): Promise<ForegroundWrite> {
  const started = performance.now();
  let stats: ContentBatchStats | undefined, enqueuedAt: number;
  {
    using batch = createContentBatch(root, undefined, { batch(value) { stats = value; } });
    await batch.stage({ object, size: bytes.length, bytes });
    const committed = batch.flush();
    enqueuedAt = elapsed(origin);
    void committed.catch(() => {}); // The overlap assertion may reject after the real enqueue.
    submitted();
    await committed;
  }
  assert(stats);
  return { readyMs: elapsed(started), requestedAt: started - origin, enqueuedAt, stats };
}

async function competingRewrite(root: string, store: WorkspaceStore, lease: WorkspaceLease, bytes: Buffer, object: string,
  barrierEvidence: ForegroundOverlap['acquisitionEvidence'] | undefined, origin: number) {
  using control = new Database(databasePath(root), { readonly: true, strict: true });
  const activeNative = control.query<{ operation: string; owner_pid: number; owner_identity: string }, []>(
    `SELECT operation,owner_pid,owner_identity FROM ${contentSpoolTable} WHERE kind='native' AND cleanup_pid IS NULL`);
  const operation = () => {
    const rows = activeNative.all();
    assert(rows.length <= 1, 'rewrite overlap must refer to the sole native scan');
    return rows[0];
  };
  let write: Promise<ForegroundWrite> | undefined, overlap: ForegroundOverlap | undefined;
  let barrier: Database | undefined, barrierAt: number | undefined, forcedHoldMs: number | null = null;
  let sampling: ReturnType<typeof setInterval> | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
  let barrierFailure: Error | undefined;
  const release = () => {
    clearInterval(sampling);
    clearTimeout(deadline);
    if (barrier) {
      try {
        if (barrier.inTransaction) barrier.exec('ROLLBACK');
        if (barrierAt !== undefined) forcedHoldMs = elapsed(barrierAt);
      } finally { barrier.close(); barrier = undefined; }
    }
  };
  const submit = (acquisitionBytes: number, admitted: string) => {
    if (write || barrierFailure || acquisitionBytes <= 0) return;
    write = foregroundWrite(root, bytes, object, origin, () => {
      const native = operation();
      assert(native && native.operation === admitted && processOwnerState(native.owner_pid, native.owner_identity) === 'active',
        'the native rewrite was not active when the foreground commit was enqueued');
      overlap = { acquisitionBytesBeforeRequest: acquisitionBytes, nativeWriterActiveAtSubmission: true,
        synchronization: barrierEvidence ? 'held-catalog-write-lock' : 'natural-progress',
        acquisitionEvidence: barrierEvidence ?? 'worker-progress' };
      release();
    });
    void write.catch(() => release());
  };
  let scan: RealInputSettlement;
  try {
    if (barrierEvidence) {
      // Hold changed-file commits until real acquisition evidence and foreground enqueue.
      barrier = contentCatalog(root);
      barrier.exec('BEGIN IMMEDIATE');
      barrierAt = performance.now();
      if (barrierEvidence === 'native-stream-spool') sampling = setInterval(() => {
        try {
          const admitted = operation();
          if (admitted) submit(fileBytes(join(dirname(looseContentPath(root, '_')), objectTempName(admitted.operation), 'stream')),
            admitted.operation);
        } catch (error) {
          barrierFailure = error instanceof Error ? error : new Error(String(error));
          release();
        }
      }, 5);
      deadline = setTimeout(() => {
        barrierFailure = new Error(`did not observe positive acquisition and enqueue via ${barrierEvidence} before the overlap barrier expired`);
        release();
      }, 3000);
    }
    scan = await reconcileRealInputs(store, { lease, measure: true,
      onProgress: barrierEvidence === 'native-stream-spool' ? undefined : event => {
        if (event.stage !== 'sample' || event.bytes <= 0 || write) return;
        const admitted = operation();
        if (admitted) submit(event.bytes, admitted.operation);
      },
    });
  } finally {
    try { await write; } finally { release(); }
  }
  if (barrierFailure) throw barrierFailure;
  assert(write && overlap, 'no verified overlap between the native acquisition and foreground commit submission');
  return { scan, foreground: await write, overlap, forcedHoldMs };
}

async function evidenceRound(count: number, round: number, profile: 'mixed' | 'small', largeMiB: number) {
  using fixture = scanFixture(count, profile === 'mixed' ? largeMiB * MiB + 13 : 0, profile);
  const root = realpathSync(fixture.root);
  const filesystemType = statfsSync(root).type;
  assert(process.platform !== 'linux' || ![0x01021994, 0x858458f6].includes(filesystemType >>> 0),
    'Capture evidence needs a disk-backed fixture; set TMPDIR to an existing disk-backed directory.');
  const gitInput = gitInputs(root, true);
  const { path } = gitInput;
  const headBytes = git(root, ['show', `HEAD:${path}`]).check();
  const indexBytes = git(root, ['show', `:${path}`]).check();
  const initial = new Map(fixture.initial).set(path, gitInput.work);
  const witnesses: Files = new Map();
  if (profile === 'small' && count < 1024) {
    // Root-level stable files produce real worker progress without needing the
    // catalog write lock. The rewritten files are two directory levels below.
    const body = Buffer.alloc(512, 0x73);
    const receipt = image(body);
    for (let i = 0; i < 256; i++) {
      const witness = `capture-overlap-witness-${i}.dat`;
      writeFileSync(join(root, witness), body);
      witnesses.set(witness, receipt);
      initial.set(witness, receipt);
    }
  }
  const witnessObjectBytes = witnesses.values().next().value?.size ?? 0;
  const small = Buffer.from('small product batch competing with the full native rewrite');
  const smallId = contentDigest(small);
  const historicalObjects = distinct(initial.values());

  for (const phase of capturePhases) {
    const cold = phase === 'process-cold-initial', rewrite = phase === 'process-warm-full-rewrite';
    const cache = cold ? 'fresh coordinator process, fresh repository/catalog, OS cache not cleared'
      : 'same coordinator process as initial, reopened control store/existing catalog, OS cache not cleared';
    const durability = cold ? 'production startup capture + confirmed baseline + required cleanup/close'
      : 'production real-input reconciliation + confirmed versions + required cleanup/close';
    let totalMs: number | null = null;
    try {
      if (phase === 'concurrent-small-writer') { await sqliteSample(round, true, true); continue; }
      const expected = cold ? initial : fixture.rewrite(rewrite ? 1 : 0, fixture.initial).set(path, gitInput.work);
      if (!cold) for (const [name, witness] of witnesses) expected.set(name, witness);
      const before = cold ? undefined : confirmed(root);
      const spaceBefore = captureSpace(root);
      const images = workload(expected);
      const expectedWorkload = { profile, generatedFiles: count, ...images, synchronizationWitnessFiles: witnesses.size,
        changedFiles: cold ? expected.size : rewrite ? count + Number(profile === 'mixed') : 0,
        newLogicalBytes: cold ? images.distinctBytes + headBytes.length + indexBytes.length
          : rewrite ? images.distinctBytes - gitInput.work.size - witnessObjectBytes : 0, foregroundLogicalBytes: rewrite ? small.length : 0 };
      const stageBytes: Record<string, number> = {}, firstStageAt: Record<string, number> = {};
      let operationMs = 0, openMs = 0, closeMs = 0, bytes = 0;
      let scan: RealInputSettlement | undefined;
      let foreground: ForegroundWrite | undefined, foregroundOverlap: ForegroundOverlap | undefined;
      let forcedHoldMs: number | null = null;
      const memory = sampleMemory();
      const started = performance.now();
      let measuredMemory: SampleMemory;
      try {
        const store = openWorkspaceStore(root, 'local');
        try {
          if (cold) store.start('Measure production native capture and persistence');
          const lease = store.claimCoordinator(phase);
          openMs = elapsed(started);
          try {
            const operation = performance.now();
            if (cold) {
              const result = await captureProject(store, lease, { kind: 'startup', captureExisting: true }, {
                onProgress(event) {
                  firstStageAt[event.stage] ??= elapsed(operation);
                  stageBytes[event.stage] = (stageBytes[event.stage] ?? 0) + event.bytes - bytes;
                  bytes = event.bytes;
                },
              });
              assert.equal(result.state, 'prepared');
            } else if (rewrite) {
              const barrier = witnesses.size ? 'worker-progress'
                : profile === 'mixed' && expected.size < 256 && images.sourceBytes < 4 * MiB ? 'native-stream-spool' : undefined;
              const evidence = await competingRewrite(root, store, lease, small, smallId, barrier, operation);
              ({ scan, foreground, overlap: foregroundOverlap, forcedHoldMs } = evidence);
            } else scan = await reconcileRealInputs(store, { lease, measure: true });
            operationMs = elapsed(operation);
          } finally {
            const closing = performance.now();
            try { store.releaseCoordinator(lease); }
            finally { closeMs = elapsed(closing); }
          }
        } finally {
          const closing = performance.now();
          store.close();
          closeMs += elapsed(closing);
        }
      } finally {
        totalMs = elapsed(started);
        measuredMemory = memory();
      }
      const space = storageEvidence(spaceBefore, captureSpace(root));
      const independent = enumerate(root);
      const observed: Files = new Map();
      const sources = new Map<string, string | Buffer>([[gitInput.head.object, headBytes], [gitInput.index.object, indexBytes]]);
      for (const [name, { entry }] of independent.paths) if (entry.object !== null) {
        observed.set(name, { object: entry.object, size: entry.size, mode: entry.mode });
        sources.set(entry.object, name);
      }
      assert.deepEqual(observed, expected, 'independently enumerated input');
      const changedPaths: string[] = [];
      for (const [path, row] of observed) {
        const old = initial.get(path);
        if (!old || row.object !== old.object || row.size !== old.size || row.mode !== old.mode) changedPaths.push(path);
      }
      changedPaths.sort();
      const after = confirmed(root);
      assert.equal(after.owner, undefined);
      assert.equal(after.stagingBaselines + after.scans + after.chunks, 0, 'no abandoned capture/scan/stage');
      const audit = openWorkspaceStore(root, 'local');
      try {
        const baseline = audit.baseline();
        assert.equal(baseline.rootIdentity, independent.rootIdentity);
        assert.equal(baseline.head, gitInput.snapshot.head);
        checkFiles(baseline.entries, initial);
        checkFiles(baseline.headTree.entries, new Map([[path, gitInput.head]]));
        checkFiles(baseline.index.entries, new Map([[path, gitInput.index]]));
        assert.equal(baseline.headTree.entries[0]?.oid, git(root, ['rev-parse', `HEAD:${path}`]).text());
        assert.equal(baseline.index.entries[0]?.oid, git(root, ['rev-parse', `:${path}`]).text());
        assert.deepEqual(baseline.workingTree.origins.find(origin => origin.path === path),
          { path, staged: 'modified', unstaged: 'modified' });
        audit.read((board, db) => {
          const wanted = new Map([...independent.paths].map(([name, row]) => [name, row.entry]));
          for (const tree of [currentRealTree(db, board, baseline), revisionTree(db, baseline, board.workspace!.head!)]) {
            assert.deepEqual(new Map([...tree].map(([name, { path, mode, object, size }]) =>
              [name, { path, mode, object, size }])), wanted, 'exact path, mode and image');
          }
          const real = realInputs(db, board), shared = externalInputs(db, board);
          assert.equal(real.length, Number(rewrite));
          assert.equal(shared.length, Number(rewrite));
          if (!rewrite) {
            assert.deepEqual([after.real, after.head], [baseline.tree, baseline.tree]);
          } else {
            const [actual] = real, [external] = shared;
            assert.equal(actual!.previousRev, before!.real);
            assert.equal(external!.previousRev, before!.head);
            assert.equal(external!.realRevision, actual!.revision);
            assert.equal(after.real, actual!.revision);
            assert.equal(after.head, external!.revision);
            const graph = db.query<{ revision: string; parent: string; source: string }, [string]>(
              "SELECT revision,parent,source FROM workspace_versions WHERE goal_id=? AND kind='delta'").all(after.goalId);
            assert.equal(graph.length, 2);
            const parents = new Map(graph.map(row => [row.revision, { parent: row.parent, source: JSON.parse(row.source) }]));
            assert.deepEqual(parents.get(external!.revision), { parent: before!.head,
              source: { kind: 'external', id: external!.revision } });
            assert.deepEqual(parents.get(`real:${actual!.revision}`), { parent: before!.real,
              source: { kind: 'real-scan', id: external!.revision } });
            assert.equal(changedPaths.length, expectedWorkload.changedFiles);
            for (const step of [actual!, external!]) {
              assert.deepEqual(step.files.map(file => file.path).sort(), changedPaths, 'exact rewrite delta set');
              for (const delta of step.files) {
                for (const [image, source] of [[delta.before, initial], [delta.after, observed]] as const) {
                  const wanted = source.get(delta.path);
                  assert(wanted && image);
                  assert.deepEqual({ path: image.path, mode: image.mode, object: image.object, size: image.size },
                    { path: delta.path, ...wanted });
                }
              }
            }
          }
        });
      } finally { audit.close(); }
      const catalog = new Map(historicalObjects);
      for (const { object, size } of observed.values()) catalog.set(object, size);
      for (const { object, size } of [gitInput.head, gitInput.index]) catalog.set(object, size);
      if (rewrite) {
        assert(foreground, 'no product small writer ran while the rewrite was in progress');
        catalog.set(smallId, small.length);
        sources.set(smallId, small);
      }
      const verifiedObjects = await checkCatalog(root, catalog, sources);
      assert.deepEqual(inspectSqlite(root, db => db.query('PRAGMA integrity_check').values()), [['ok']]);
      assert.deepEqual(gitState(root), gitInput.snapshot);
      assert.deepEqual(scan?.issues ?? [], []);
      assert.deepEqual(scan?.deferred ?? [], []);
      if (!cold) {
        assert(scan && scan.scanStats.filesHashed >= count, 'whole reconciliation did not acquire file bytes');
        if (rewrite) assert(scan.scanStats.bytesWritten >= expectedWorkload.newLogicalBytes);
        else assert.equal(scan.scanStats.objectsWritten, 0, 'identical rewrite inserted new content');
      }
      const readBytes = cold ? (stageBytes['capturing-working-tree'] ?? 0) + (stageBytes['reconciling-working-tree'] ?? 0) +
        (stageBytes['verifying-working-tree'] ?? 0) : null;
      emit({ type: 'sample', valid: true, phase, round, totalMs, workload: expectedWorkload, cache, durability, filesystemType,
        scope: 'production file-to-confirmed-versions, no mount',
        timings: { openMs, operationMs, closeMs, startupStagesMs: cold ? firstStageAt : null,
          scan: scan?.timing ?? null, foreground: foreground ?? null, forcedHoldMs, directoryMs: null, readMs: null,
          finalDrainMs: null, maxLockWaitMs: null },
        counters: { readBytes, startupStageBytes: cold ? stageBytes : null, scan: scan?.scanStats ?? null,
          storage: space, physicalIo, memory: measuredMemory },
        validation: { verifiedPaths: independent.paths.size, verifiedObjects, dualChain: true, gitSourceImages: true,
          independentCatalogIntegrity: true, foregroundOverlap } });
    } catch (error) {
      emit({ type: 'sample', valid: false, phase, round, totalMs, cache, durability, failure: failure(error) });
      throw error;
    }
  }
}

const [section = 'all', count = section === 'evidence' ? '20000' : '320',
  repetitions = section === 'evidence' ? '3' : '1', ...extra] = Bun.argv.slice(2);

if (section === '--help') console.log(usage);
else if (section === 'evidence' || section === '--evidence-round') {
  const [profile = 'mixed', large = '8'] = extra;
  const files = Number(count), rounds = Number(repetitions), largeMiB = Number(large);
  assert(extra.length <= 2 && (profile === 'mixed' || profile === 'small') && Number.isSafeInteger(files) &&
    files >= (profile === 'small' ? 256 : 3) && files <= 100_000 && Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 15 &&
    Number.isSafeInteger(largeMiB) && largeMiB >= 1 && largeMiB <= 64, usage);
  if (section === '--evidence-round') await evidenceRound(files, rounds, profile, largeMiB);
  else {
    emit({ type: 'environment', bun: Bun.version, platform: process.platform, arch: process.arch, files, rounds, profile,
      largeMiB: profile === 'mixed' ? largeMiB : 0, providerSha256: await hashFile(providerPath()),
      cache: 'one fresh process per round; same process for warm operations, OS page cache never cleared',
      counters: { physicalIo, startupStagesMs: 'stage onset offsets, not exclusive durations',
        scan: 'production timings/counters; warm case forces real whole-tree reconciliation of rewritten paths',
        fileSpace: 'quiescent apparent sizes; native bridge WAL peak is reported separately' } });
    const samples = new Map<string, number[]>();
    for (let round = 1; round <= rounds; round++) {
      const child: Bun.Subprocess<'ignore', 'pipe', 'inherit'> = Bun.spawn(
        [process.execPath, import.meta.path, '--evidence-round', count, String(round), profile, large],
        { stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' });
      const stdout = await new Response(child.stdout).text();
      const status: number = await child.exited;
      const observed = new Set<string>();
      for (const line of stdout.split('\n')) {
        if (!line) continue;
        console.log(line);
        const row = JSON.parse(line) as { type: string; phase: string; valid: boolean; totalMs: number };
        if (row.type === 'sample' && row.valid) {
          assert(!observed.has(row.phase), `duplicate ${row.phase}`);
          observed.add(row.phase);
          recordSample(samples, row.phase, row.totalMs);
        }
      }
      assert.equal(status, 0, `capture evidence worker ${round} failed`);
      assert.deepEqual([...observed], [...capturePhases]);
    }
    summarizeSamples(samples);
  }
} else {
  const smallFiles = Number(count), rounds = Number(repetitions);
  const sections = ['baseline', 'readers', 'sqlite', 'faults'];
  assert(!extra.length && (section === 'all' || sections.includes(section)) && Number.isInteger(smallFiles) && smallFiles >= 1 &&
    smallFiles <= 512 && Number.isInteger(rounds) && rounds >= 1 && rounds <= 5, usage);
  emit({ type: 'environment', scope: 'scaled generated micro-fixture; no mount; raw observations, not throughput or latency targets',
    section, smallFiles, rounds, platform: process.platform, arch: process.arch, bun: Bun.version,
    providerSha256: await hashFile(providerPath()),
    timing: 'fixture generation, provider checksum and independent Git/worktree/SQLite/loose-object oracles excluded; OS caches not dropped',
    attribution: 'captureProject uses the production default with its coverage/retry policy; exact reader counts and writer counters are bridge-only. Native read bytes are reported source payload bytes, not physical I/O or SHA-256 invocations.',
    unmeasured: ['native stage timings or writer counters inside captureProject', 'exact SQLite queue age and commit vs fsync split',
      'OS cache misses or storage I/O', 'physical ENOSPC', 'concurrent first builds', 'lost receipt after durable stream installation',
      'signal delivery at an exact stream offset'] });
  const run = (name: string) => section === 'all' || section === name;
  for (let round = 1; round <= rounds; round++) {
    if (run('baseline')) for (const active of round % 2 ? [false, true] : [true, false]) await baselineSample(smallFiles, round, active);
    if (run('readers')) {
      for (let i = 0; i < readerCounts.length; i++) {
        await readerSample(smallFiles, round, readerCounts[(i + round - 1) % readerCounts.length]!);
      }
      await readerSample(smallFiles, round, 4, true);
    }
    if (run('sqlite')) for (const contention of [false, true]) await sqliteSample(round, contention);
    if (run('faults')) {
      await faultSample(round);
      await conflictSamples(round);
    }
  }
}
