// bun tests/path-index-benchmark.ts [both|local|isolated] [dependency-files=20000] [large-MiB=32] [rounds=3]
// bun tests/path-index-benchmark.ts --updates [local|isolated|both] [dependency-files=20000] [large-MiB=32] [rounds=3] [scattered-paths=100]
// bun tests/path-index-benchmark.ts --acceptance [scales=20000,100000,1000000] [rounds=3]
import { Database } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { contributionObjects, type TreeEntry } from '../src/collaboration/contribution-replay.ts';
import type { Board } from '../src/planning/model.ts';
import { reconcileRealInputs, type RealInputOptions } from '../src/publication/external-input.ts';
import type { RealScanStats } from '../src/publication/real-files.ts';
import type { ScanTiming } from '../src/publication/scan-timing.ts';
import { controlLocation } from '../src/storage/control-db.ts';
import { externalInputs, realInputs } from '../src/storage/input-history.ts';
import { confirmedRealIndex, confirmRealIndex, realIndexChildren, realIndexDiscoveryCoverage, realIndexIdentityPaths,
  realIndexPaths, realIndexRows, stageRealIndex, type RealIndexObservation } from '../src/storage/real-index.ts';
import { readVersionRefs, realVersionId } from '../src/storage/version-refs.ts';
import { revisionChanges, versionChangesSince } from '../src/storage/version-store.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { prepareStartupBaseline } from '../src/tools/project.ts';
import { assertProjection, enumerate, pathIndexRepository } from './path-index-fixture.ts';
import { assertDelta, assertImage, distribution as sampleDistribution, drain, measureRange, moveFrom, moveTo, observations, pointPath, rangeImage,
  rangeRequests, replayRequest, runRangeAcceptance, sqliteIntegrity, type RangeMeter, type RangeSample } from './range-benchmark-fixture.ts';
import { confirmed, MiB, modes, pageStorage, versionRoot, writeImage, type Mode, type PageStorage } from './scan-background-fixture.ts';
import { entry } from './version-replay-fixture.ts';

const path = 'src/main.ts';
const initial = 'export const value = 0;\n';
const changed = 'export const value = 1;\n';
const packages = 'node_modules';
const payloadSizes = [128, 512, 4096, 16 * 1024, 49 * 1024];
const emit = (record: Record<string, unknown>) => console.log(JSON.stringify(record));
const dependencyPath = (i: number) => `${packages}/package-${Math.floor(i / 128)}/lib/module-${i}.js`;

function populateDependencies(repo: { root: string; write(path: string, bytes: Buffer): void }, count: number, largeBytes: number) {
  for (let i = 0; i < count; i++) {
    const size = payloadSizes[i % payloadSizes.length]!;
    // Three shared object bodies per size, with unique objects for the remaining dependencies.
    repo.write(dependencyPath(i), Buffer.alloc(size).fill(`// module ${i % 4 ? i % 3 : i + 3}\n`));
  }
  if (largeBytes) {
    mkdirSync(join(repo.root, packages), { recursive: true });
    writeImage(repo.root, `${packages}/large.bin`, largeBytes, 0);
  }
}

type VersionEdge = { chain: 'real' | 'shared'; parent: string; revision: string; paths: string[] };
type Sample = { type: 'sample'; phase: 'index_backfill' | 'unchanged_restart' | 'changed_one_path'; mode: Mode; round: number;
  pid: number; elapsedMs: number; scan: RealScanStats; real: string; shared: string;
  newVersionRows: number; pages: PageStorage; versionEdges: VersionEdge[] };

async function child(root: string, mode: Mode, round: number, phase: 'seed' | 'restart') {
  const beforeStartup = phase === 'restart' ? confirmed(root) : undefined;
  const startup = performance.now();
  const store = openWorkspaceStore(root, mode);
  try {
    if (phase === 'seed') store.start('Benchmark real input indexing and restart');
    const lease = store.claimCoordinator(phase);
    await prepareStartupBaseline({ root, store, lease });
    const openedMs = performance.now() - startup;

    async function measure(label: Sample['phase'], scope: Pick<RealInputOptions, 'paths'>, restart?: NonNullable<typeof beforeStartup>) {
      const before = restart ?? confirmed(root);
      const start = restart ? startup : performance.now();
      const { scanStats, issues, deferred } = await reconcileRealInputs(store, { lease, ...scope });
      const elapsedMs = performance.now() - start;
      assert.deepEqual(issues, []);
      assert.deepEqual(deferred, []);
      const after = confirmed(root);
      const oracle = enumerate(root);
      assertProjection(root, store, oracle);
      const expectedNew = label === 'changed_one_path' ? 1 : 0;
      assert.equal(after.realSteps - before.realSteps, expectedNew);
      assert.equal(after.externalSteps - before.externalSteps, expectedNew);
      assert(before.real && before.head && after.real && after.head);
      const { versionEdges, pages } = store.read((board, db) => {
        const refs = readVersionRefs(db, board);
        assert.equal(refs.goalId, before.goalId);
        assert.equal(refs.baselineTree, before.baseline);
        assert.deepEqual(refs.real, { revision: after.real, seq: before.realSteps + expectedNew });
        assert.deepEqual(refs.shared, { revision: after.head, seq: before.externalSteps + expectedNew });
        const realParent = realVersionId(refs.baselineTree, before.real!);
        const realRevision = realVersionId(refs.baselineTree, refs.real.revision);
        const sharedParent = before.head!, sharedRevision = refs.shared.revision;
        const realPaths = versionChangesSince(db, refs, realParent, realRevision, expectedNew);
        const sharedPaths = versionChangesSince(db, refs, sharedParent, sharedRevision, expectedNew);
        const wanted = expectedNew ? [path] : [];
        assert.deepEqual(realPaths, wanted, 'Real version parent and change scope');
        assert.deepEqual(sharedPaths, wanted, 'Shared version parent and change scope');
        const pages = pageStorage(db);
        if (!expectedNew) return { versionEdges: [], pages };
        assert.equal(refs.real.revision, `${sharedRevision}:real`);
        assert.deepEqual(realInputs(db, board).map(step => ({
          parent: step.previousRev, revision: step.revision, paths: step.files.map(file => file.path),
        })), [{ parent: before.real, revision: refs.real.revision, paths: wanted }]);
        assert.deepEqual(externalInputs(db, board).map(step => ({
          parent: step.previousRev, revision: step.revision, realRevision: step.realRevision, paths: step.files.map(file => file.path),
        })), [{ parent: before.head, revision: sharedRevision, realRevision: refs.real.revision, paths: wanted }]);
        const versionEdges = [
          { chain: 'real', parent: realParent, revision: realRevision, paths: realPaths },
          { chain: 'shared', parent: sharedParent, revision: sharedRevision, paths: sharedPaths },
        ] satisfies VersionEdge[];
        for (const { revision, parent } of versionEdges) {
          assert.equal(versionRoot(db, refs.goalId, revision).parentRootSeal, versionRoot(db, refs.goalId, parent).rootSeal);
        }
        return { versionEdges, pages };
      });
      const newVersionRows = after.revisions - before.revisions;
      assert.equal(newVersionRows, versionEdges.length, 'Unexpected immutable revisions beyond the observed version edges');
      assert.equal(scanStats.objectsWritten, expectedNew);
      if (expectedNew) {
        assert.equal(scanStats.directoryEntries, 0);
        assert.equal(scanStats.filesHashed, 1);
        assert.equal(scanStats.bytesHashed, Buffer.byteLength(changed));
        assert.equal(scanStats.bytesWritten, Buffer.byteLength(changed));
      } else {
        assert.equal(after.real, before.real);
        assert.equal(after.head, before.head);
        const files = [...oracle.paths.values()].filter(item => item.entry.object !== null);
        assert.equal(scanStats.filesHashed, files.length);
        assert.equal(scanStats.bytesHashed, files.reduce((bytes, { entry }) => bytes + entry.size, 0));
        assert(scanStats.directoryEntries >= oracle.paths.size, 'Full scan did not enumerate all worktree paths.');
        if (label === 'unchanged_restart') assert.equal(scanStats.bytesVerifiedInCas, 0);
      }
      const sample = { type: 'sample', phase: label, mode, round, pid: process.pid, elapsedMs, scan: scanStats,
        real: after.real, shared: after.head, newVersionRows, pages, versionEdges } satisfies Sample;
      emit(sample);
    }

    if (phase === 'seed') await measure('index_backfill', {});
    else {
      await measure('unchanged_restart', {}, beforeStartup!);
      await Bun.write(join(root, path), changed);
      // Isolate scanner work from event scheduling; this is the path scope a normal write event supplies.
      await measure('changed_one_path', { paths: [path] });
    }
    const sqlite = store.read((board, db, format) => {
      assert.equal(board.workspace!.mode, mode);
      return { format, version: db.query('SELECT sqlite_version() AS sqlite').get(),
        journal: db.query('PRAGMA journal_mode').get(), synchronous: db.query('PRAGMA synchronous').get(),
        pageSize: db.query('PRAGMA page_size').get() };
    });
    emit({ type: 'storage', mode, round, phase, openedMs, sqlite });
    store.releaseCoordinator(lease);
  } finally { store.close(); }
}

const updatePhases = ['single_128b', 'scattered_128b', 'after_scattered_128b', 'complete_rewrite', 'after_rewrite_128b'] as const;
const segments = [
  'prepare', 'decode', 'index', 'objects', 'tree', 'diff', 'digest', 'stage', 'lock', 'confirm', 'sample',
] as const satisfies readonly (keyof ScanTiming)[];
const phaseDescriptions = {
  prepare: 'request binding and worker request setup, excluding worker startup/transit',
  decode: 'control and baseline decoding',
  index: 'path, version and immutable page reads/verification',
  objects: 'content object I/O, excluding filesystem sampling',
  tree: 'tree preparation or ordered stream setup',
  diff: 'change composition and delta encoding, net of separately measured I/O',
  digest: 'separately measured proof hashing, not a whole-tree digest in the Merkle format',
  stage: 'durable staging outside confirmation, including immutable page updates',
  lock: 'worker pin lock and confirmation transaction admission (including the control store prelude)',
  confirm: 'confirmation callback entry through store mutation return',
  sample: 'filesystem observation and hashing net of separately measured index and CAS operations',
  residual: 'wall time minus the listed segments; includes worker startup/transit, uninstrumented checks/cleanup and timing overhead',
} satisfies Record<keyof ScanTiming | 'residual', string>;

function distribution(raw: number[]) {
  const sorted = raw.toSorted((a, b) => a - b);
  return { raw, max: sorted.at(-1), ...(raw.length > 1 && {
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1], p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
  }) };
}

async function benchmarkUpdates(mode: Mode, count: number, largeBytes: number, rounds: number, spread: number) {
  const width = 128;
  const smallFiles = Math.ceil(count / payloadSizes.length);
  assert(spread <= smallFiles, `This fixture has only ${smallFiles} evenly distributable ${width}-byte dependency files`);
  using repo = pathIndexRepository({ [path]: initial.padEnd(width, ' ') });
  populateDependencies(repo, count, largeBytes);
  const original = enumerate(repo.root);
  const scattered = Array.from({ length: spread }, (_, i) => dependencyPath(Math.floor(i * smallFiles / spread) * payloadSizes.length)).sort();
  const rewrite = [...original.paths].filter(([, { entry }]) => entry.object !== null).map(([location]) => location).sort();
  const unique = new Map<string, number>();
  const filesBySize: Record<number, number> = {};
  let logicalBytes = 0;
  for (const { entry } of original.paths.values()) {
    if (!entry.object) continue;
    unique.set(entry.object, entry.size);
    filesBySize[entry.size] = (filesBySize[entry.size] ?? 0) + 1;
    logicalBytes += entry.size;
  }
  type Image = { path: string; size: number; mode: number; object: string | null };
  type Edit = { before: Image; after: Image };
  type Operation = { round: number; phase: typeof updatePhases[number]; edits: Edit[] };
  const expected = new Map<string, Image>();
  const store = openWorkspaceStore(repo.root, mode);
  using connection = { [Symbol.dispose]() { store.close(); } };
  store.start('Benchmark real same-size path updates after warm backfill');
  const lease = store.claimCoordinator('updates');
  await prepareStartupBaseline({ root: repo.root, store, lease });
  const warmStart = performance.now();
  const warm = await reconcileRealInputs(store, { lease });
  const warmBackfillMs = performance.now() - warmStart;
  assert.deepEqual(warm.issues, []);
  assert.deepEqual(warm.deferred, []);
  const baseline = store.baseline();
  const { origin, sqlite } = store.read((board, db, format) => {
    assert.equal(board.workspace!.mode, mode);
    return { origin: readVersionRefs(db, board),
      sqlite: { format, version: db.query('SELECT sqlite_version() AS version').get(),
        journal: db.query('PRAGMA journal_mode').get(), synchronous: db.query('PRAGMA synchronous').get(),
        pageSize: db.query('PRAGMA page_size').get() } };
  });
  assert.deepEqual(origin.real, { revision: baseline.tree, seq: 0 });
  assert.deepEqual(origin.shared, origin.real);
  const before = confirmed(repo.root);
  const pagesBefore = store.read((_board, db) => pageStorage(db));
  emit({ type: 'updates_fixture', mode, rounds, dependencyFiles: count, realFiles: rewrite.length,
    filesBySize, logicalBytes, uniqueObjects: unique.size,
    uniqueBytes: [...unique.values()].reduce((total, size) => total + size, 0),
    totalPaths: original.paths.size, width, scatteredPaths: spread, warmBackfillMs, warmScan: warm.scanStats,
    filesystemType: statfsSync(repo.root).type, sqlite, platform: process.platform, arch: process.arch, osRelease: release(),
    bun: Bun.version, cpu: cpus()[0]?.model, cores: cpus().length, memoryBytes: totalmem(),
    scope: 'production reconciliation with explicit point hints or a full scan for complete rewrite; no watcher scheduling',
    cache: 'same warm index and accumulating version history across rounds; OS cache not dropped',
    initialPageStorage: pagesBefore,
    phaseDescriptions });

  const timings: { operation: Operation; writeMs: number; reconcileMs: number; scan: RealScanStats;
    phaseMs: Record<keyof ScanTiming | 'residual', number> }[] = [];
  for (let round = 1; round <= rounds; round++) {
    for (const [i, phase] of updatePhases.entries()) {
      const whole = phase === 'complete_rewrite';
      const paths = whole ? rewrite : phase === 'scattered_128b' ? scattered : [path];
      const generation = (round - 1) * updatePhases.length + i + 1;
      const start = performance.now();
      const edits = paths.map(location => {
        const before = expected.get(location) ?? original.paths.get(location)?.entry;
        assert(before?.object && (whole || before.size === width), `Invalid fixture input: ${location}`);
        let after: Image;
        if (location === `${packages}/large.bin`) {
          after = { ...before, ...writeImage(repo.root, location, before.size, generation) };
        } else {
          const bytes = location === '.gitignore' ? Buffer.from(`${packages}/\n# rewrite ${generation.toString(36).padStart(2, '0')}\n`)
            : Buffer.alloc(before.size).fill(`// update ${generation}: ${location}\n`);
          writeFileSync(join(repo.root, location), bytes);
          after = { ...before, size: bytes.length, object: createHash('sha256').update(bytes).digest('hex') };
        }
        assert.notEqual(after.object, before.object, location);
        expected.set(location, after);
        return { before, after };
      });
      const written = performance.now();
      const { scanStats, issues, deferred, timing } = await reconcileRealInputs(store, { lease, paths: whole ? undefined : paths, measure: true });
      const reconcileMs = performance.now() - written;
      assert.deepEqual(issues, []);
      assert.deepEqual(deferred, []);
      assert(timing && timing.prepare !== undefined && timing.confirm !== undefined,
        'The measured scan did not report preparation and confirmation costs.');
      const phaseMs = Object.fromEntries(segments.map(key => [key, timing[key] ?? 0])) as Record<keyof ScanTiming | 'residual', number>;
      phaseMs.residual = reconcileMs - segments.reduce((total, key) => total + phaseMs[key], 0);
      for (const key of segments) assert(Number.isFinite(phaseMs[key]) && phaseMs[key] >= 0, `Invalid ${key} timing`);
      const bytes = edits.reduce((total, { after }) => total + after.size, 0);
      assert.equal(scanStats.filesHashed, paths.length);
      assert.equal(scanStats.bytesHashed, bytes);
      assert.equal(scanStats.objectsWritten, paths.length);
      assert.equal(scanStats.bytesWritten, bytes);
      if (whole) assert(scanStats.directoryEntries >= original.paths.size, 'The rewrite scan did not enumerate the fixture.');
      else assert.equal(scanStats.directoryEntries, 0);
      timings.push({ operation: { round, phase, edits }, writeMs: written - start, reconcileMs, phaseMs, scan: scanStats });
    }
  }

  // Audit after the final timing so worktree walks and replay cannot prewarm a later operation.
  const disk = enumerate(repo.root);
  assert.equal(disk.paths.size, original.paths.size);
  for (const [location, { entry }] of original.paths) {
    assert.deepEqual(disk.paths.get(location)?.entry, expected.get(location) ?? entry, location);
  }
  assertProjection(repo.root, store, disk);
  const objects = contributionObjects(repo.root);
  const verifiedObjects = new Set<string>();
  for (const { entry } of disk.paths.values()) {
    if (!entry.object || verifiedObjects.has(entry.object)) continue;
    assert.deepEqual(objects.read(entry), readFileSync(join(repo.root, entry.path)), `Object bytes: ${entry.path}`);
    verifiedObjects.add(entry.object);
  }
  const after = confirmed(repo.root);
  assert.equal(after.revisions - before.revisions, timings.length * 2);
  assert.equal(after.scans, 0);
  const evidence = store.read((board, db) => {
    const finalRefs = readVersionRefs(db, board);
    const real = realInputs(db, board), shared = externalInputs(db, board);
    assert.equal(real.length, timings.length);
    assert.equal(shared.length, timings.length);
    assert.equal(db.query<{ snapshots: number }, [string]>(
      'SELECT count(*) AS snapshots FROM workspace_version_snapshots WHERE goal_id=?').get(origin.goalId)!.snapshots, 0,
      'Fresh Merkle goals must not build legacy replay snapshots');
    const image = (entry: Image | null) => entry && { path: entry.path, size: entry.size, mode: entry.mode, object: entry.object };
    const auditDelta = (files: readonly { before: Image | null; after: Image | null }[], edits: readonly Edit[]) => {
      const actual = new Map(files.map(file => [file.after?.path, { before: image(file.before), after: image(file.after) }]));
      assert.equal(files.length, edits.length);
      for (const { before, after } of edits) assert.deepEqual(actual.get(after.path), { before, after }, after.path);
    };
    let priorReal = origin.real.revision, priorShared = origin.shared.revision;
    const audited = timings.map(({ operation, ...timing }, i) => {
      const realStep = real[i]!, sharedStep = shared[i]!;
      const paths = operation.edits.map(({ after }) => after.path);
      assert.equal(realStep.previousRev, priorReal);
      assert.equal(sharedStep.previousRev, priorShared);
      assert.equal(sharedStep.realRevision, realStep.revision);
      assert.equal(realStep.revision, `${sharedStep.revision}:real`);
      auditDelta(realStep.files, operation.edits);
      auditDelta(sharedStep.files, operation.edits);
      const realParent = realVersionId(origin.baselineTree, priorReal);
      const realRevision = realVersionId(origin.baselineTree, realStep.revision);
      const versionEdges = [
        { chain: 'real', parent: realParent, revision: realRevision, paths },
        { chain: 'shared', parent: priorShared, revision: sharedStep.revision, paths },
      ] satisfies VersionEdge[];
      const roots = versionEdges.map(edge => {
        assert.deepEqual(versionChangesSince(db, origin, edge.parent, edge.revision, 1), paths);
        auditDelta(revisionChanges(db, baseline, edge.parent, edge.revision, origin.goalId,
          operation.phase === 'complete_rewrite' ? undefined : paths), operation.edits);
        const root = versionRoot(db, origin.goalId, edge.revision);
        assert.equal(root.parentRootSeal, versionRoot(db, origin.goalId, edge.parent).rootSeal);
        return { chain: edge.chain, revision: edge.revision, ...root };
      });
      priorReal = realStep.revision;
      priorShared = sharedStep.revision;
      const whole = operation.phase === 'complete_rewrite';
      return { mode, round: operation.round, phase: operation.phase, ...timing, changedPaths: paths.length,
        versionEdges: whole ? versionEdges.map(({ paths, ...edge }) => ({ ...edge, changedPaths: paths.length })) : versionEdges,
        roots, images: whole ? undefined : operation.edits.map(({ before, after }) => ({
          path: after.path, before: before.object, after: after.object,
        })) };
    });
    assert.deepEqual(finalRefs.real, { revision: priorReal, seq: timings.length });
    assert.deepEqual(finalRefs.shared, { revision: priorShared, seq: timings.length });
    const pages = pageStorage(db);
    return { audited, finalRefs, pages, pageGrowth: { pages: pages.pages - pagesBefore.pages,
      encodedBytes: pages.encodedBytes - pagesBefore.encodedBytes } };
  });
  store.releaseCoordinator(lease);
  assert.equal(confirmed(repo.root).owner, undefined);
  repo.checkGit();
  for (const sample of evidence.audited) emit({ type: 'updates_sample', ...sample });
  for (const phase of updatePhases) {
    const samples = evidence.audited.filter(sample => sample.phase === phase);
    const { raw: rawReconcileMs, ...reconcileMs } = distribution(samples.map(sample => sample.reconcileMs));
    const phaseMs = Object.fromEntries([...segments, 'residual' as const].map(key =>
      [key, distribution(samples.map(sample => sample.phaseMs[key]))]));
    emit({ type: 'updates_summary', mode, phase, samples: samples.length, rawReconcileMs, reconcileMs, phaseMs });
  }
  emit({ type: 'updates_correctness', mode, operations: timings.length, verifiedPaths: disk.paths.size, verifiedObjects: verifiedObjects.size,
    real: evidence.finalRefs.real, shared: evidence.finalRefs.shared, pages: evidence.pages, pageGrowth: evidence.pageGrowth });
}

function indexAcceptance(count: number, meter: RangeMeter) {
  using repo = pathIndexRepository({});
  const file = controlLocation(repo.root).file;
  const store = openWorkspaceStore(repo.root, 'local');
  const requests = rangeRequests(count);
  const samples: RangeSample[] = [];
  const versions: { board: Board; receipt?: { batch: string; digest: string }; touched: string[] }[] = [];
  const signal = new AbortController().signal;
  const identityOf = (row: TreeEntry | null | undefined) => row ? `observed:${row.fileId ?? row.path}` : null;
  let writer: Database | undefined;
  let storeClosed = false;
  try {
    store.start('Logical path index acceptance');
    const lease = store.claimCoordinator('path-index-acceptance');
    store.setBaseline(prepareBaseline(repo.root), lease);
    const db = writer = new Database(file, { strict: true });
    db.exec('PRAGMA busy_timeout=5000');
    const initial = store.view();
    const seed = function* (): IterableIterator<RealIndexObservation> {
      for (const item of rangeImage(count).values()) {
        const value = entry(item);
        yield { path: value.path, entry: value, identity: identityOf(value) };
      }
    };
    const seedBatch = crypto.randomUUID();
    const seedDigest = stageRealIndex(db, initial, seedBatch, seed(), { full: true, signal });
    store.mutate((board, db) => confirmRealIndex(db, board, seedBatch, seedDigest, {}), lease);
    drain(db);
    let prior = store.view();
    const historical = prior;
    for (const [phase, request] of requests) {
      const result = measureRange(meter, phase, file, () => {
        const board = store.view();
        assert(realIndexDiscoveryCoverage(db, board), 'No confirmed full index');
        if (phase === 'silent') return { board, touched: [] };
        const next = observations(request, function* (prefix) {
          for (const row of realIndexPaths(db, board, [prefix], { subtrees: true })) if (row.entry) yield row.entry;
        });
        const batch = crypto.randomUUID();
        const digest = stageRealIndex(db, board, batch, Array.from(next, ([path, entry]) =>
          ({ path, entry, identity: identityOf(entry) })), { full: false, signal });
        store.mutate((board, control) => confirmRealIndex(control, board, batch, digest), lease);
        return { board: store.view(), receipt: { batch, digest }, touched: [...next.keys()] };
      });
      assert.equal(result.value.board.workspace!.realIndex!.sequence,
        prior.workspace!.realIndex!.sequence + Number(phase !== 'silent'));
      if (phase !== 'silent') assert(result.sample.metrics.rowsReturned > 0 && result.sample.metrics.hashBytes > 0, phase);
      else assert.equal(result.sample.metrics.rowsChanged, 0);
      prior = result.value.board;
      result.sample.changedPaths = result.value.touched.length;
      versions.push(result.value);
      samples.push(result.sample);
    }
    const reopened = measureRange(meter, 'history_reopen', file, () => {
      store.releaseCoordinator(lease);
      store.close();
      storeClosed = true;
      const started = performance.now();
      drain(db);
      const drainMs = performance.now() - started;
      db.close();
      writer = undefined;
      const reopened = openWorkspaceStore(repo.root, 'local');
      try {
        return reopened.read((board, state) => ({ board, drainMs,
          first: realIndexPaths(state, historical, [pointPath(0)])[0]?.entry,
          moved: realIndexChildren(state, board, `${moveTo}/nested`).map(row => row.entry),
          old: realIndexChildren(state, historical, `${moveFrom}/nested`).map(row => row.entry) }));
      } finally { reopened.close(); }
    });
    reopened.sample.drainMs = reopened.value.drainMs;
    samples.push(reopened.sample);

    using audit = new Database(file, { strict: true, readonly: true });
    sqliteIntegrity(audit);
    assert.deepEqual(reopened.value.board.workspace!.realIndex, prior.workspace!.realIndex);
    assert(confirmedRealIndex(audit, lease.goalId, historical.workspace!.rootIdentity, seedBatch, seedDigest));
    const expect = rangeImage(count);
    assert.deepEqual(reopened.value.first, entry(expect.get(pointPath(0))!));
    const movedBefore = [...expect.keys()].filter(path => path.startsWith(`${moveFrom}/nested/`)).sort();
    assert.deepEqual(reopened.value.old.map(row => row?.path), movedBefore);
    let previous = historical;
    for (const [i, [, request]] of requests.entries()) {
      const model = replayRequest(expect, request);
      const { board, receipt, touched } = versions[i]!;
      const select = (board: Board) => new Map(realIndexPaths(audit, board, touched).map(row => [row.path, row]));
      const before = select(previous), after = select(board);
      assertDelta(touched.map(path => ({ path, before: before.get(path)?.entry ?? null, after: after.get(path)?.entry ?? null })), model);
      if (receipt) assert(confirmedRealIndex(audit, lease.goalId, board.workspace!.rootIdentity, receipt.batch, receipt.digest));
      assertImage((function* () {
        for (const row of realIndexRows(audit, board)) if (row.entry) {
          assert.equal(row.identity, identityOf(row.entry), row.path);
          assert.equal(row.issue, undefined, row.path);
          yield row.entry;
        }
      })(), expect);
      previous = board;
    }
    assert.deepEqual(reopened.value.moved.map(row => row?.path), movedBefore.map(path => path.replace(moveFrom, moveTo)));
    assert.deepEqual(realIndexIdentityPaths(audit, historical, 'observed:moved-0'), [`${moveFrom}/nested/Leaf-0.bin`]);
    assert.deepEqual(realIndexIdentityPaths(audit, reopened.value.board, 'observed:moved-0'), [`${moveTo}/nested/Leaf-0.bin`]);
    repo.checkGit();
    return { samples, checks: { integrity: true as const, fullEnumeration: true as const, sequentialReplay: true as const,
      historicalRead: true as const, confirmedReceipts: [seedDigest, ...versions.flatMap(version => version.receipt ? [version.receipt.digest] : [])],
      auditedIndexSequences: versions.map(version => version.board.workspace!.realIndex!.sequence), rawModesAndIdentities: true } };
  } finally {
    writer?.close();
    if (!storeClosed) store.close();
  }
}

const checkedMode = (value: string | undefined): Mode => {
  assert(value === 'local' || value === 'isolated', 'Choose local or isolated.');
  return value;
};
const integer = (text: string, name: string, min: number, max: number) => {
  const value = Number(text);
  assert(Number.isSafeInteger(value) && value >= min && value <= max, `${name} must be in ${min}–${max}.`);
  return value;
};

const [, , selection = 'both', files = '20000', large = '32', repetitions = '3', internalPhase] = process.argv;
if (selection === '--acceptance') runRangeAcceptance('path-index',
  'production SQLite real-index staging, confirmation and bounded queries; silent is index coverage only, not a watcher/restart scan',
  'fresh store per round, history reopens the workspace and queries the old and new index bindings; OS cache not dropped',
  'real index receipts and pointer committed through WorkspaceStore; final checkpoint and control handles closed; no file-content I/O', indexAcceptance);
else if (selection === '--child') {
  assert(internalPhase === 'seed' || internalPhase === 'restart');
  await child(files, checkedMode(large), integer(repetitions, 'round', 1, 15), internalPhase);
} else if (selection === '--updates') {
  const [mode = 'local', files = '20000', large = '32', repetitions = '3', scattered = '100'] = process.argv.slice(3);
  for (const current of mode === 'both' ? modes : [checkedMode(mode)]) {
    await benchmarkUpdates(current, integer(files, 'dependency-files', 1, 100_000),
      integer(large, 'large-MiB', 0, 1024) * MiB, integer(repetitions, 'rounds', 1, 15), integer(scattered, 'scattered-paths', 1, 256));
  }
} else {
  const selected = selection === 'both' ? modes : [checkedMode(selection)];
  const count = integer(files, 'dependency-files', 1, 100_000);
  const largeBytes = integer(large, 'large-MiB', 0, 1024) * MiB;
  const rounds = integer(repetitions, 'rounds', 1, 15);
  const samples: Sample[] = [];
  const run = async (cwd: string, mode: Mode, round: number, phase: 'seed' | 'restart') => {
    const childProcess = Bun.spawn([process.execPath, fileURLToPath(import.meta.url), '--child', cwd, mode, String(round), phase],
      { stdout: 'pipe', stderr: 'inherit' });
    const [output, code] = await Promise.all([new Response(childProcess.stdout).text(), childProcess.exited]);
    if (output) process.stdout.write(output);
    assert.equal(code, 0, `${mode}/${round}/${phase} terminated unsuccessfully`);
    const measured: Sample[] = [];
    for (const line of output.trim().split('\n')) {
      const value = JSON.parse(line) as Sample | { type: 'storage' };
      if (value.type === 'sample') measured.push(value);
    }
    samples.push(...measured);
    return measured;
  };

  emit({ type: 'environment', bun: Bun.version, platform: process.platform, architecture: process.arch,
    osRelease: release(), cpu: cpus()[0]?.model, cores: cpus().length, memoryBytes: totalmem(), rounds,
    cache: 'fresh repository per round and new process for restart; no attempt to drop the OS cache' });
  for (let round = 1; round <= rounds; round++) {
    for (const mode of round % 2 ? selected : [...selected].reverse()) {
      using repo = pathIndexRepository({ [path]: initial });
      populateDependencies(repo, count, largeBytes);
      const before = enumerate(repo.root);
      const unique = new Map<string, number>();
      const sizes: Record<number, number> = {};
      let logicalBytes = 0;
      for (const { entry } of before.paths.values()) {
        if (!entry.object) continue;
        unique.set(entry.object, entry.size);
        sizes[entry.size] = (sizes[entry.size] ?? 0) + 1;
        logicalBytes += entry.size;
      }
      emit({ type: 'fixture', mode, round, filesBySize: sizes, logicalBytes, uniqueObjects: unique.size,
        uniqueBytes: [...unique.values()].reduce((total, size) => total + size, 0),
        filesystemType: statfsSync(repo.root).type, changedPathCount: 1 });
      const [seed] = await run(repo.root, mode, round, 'seed');
      const [restart, mutation] = await run(repo.root, mode, round, 'restart');
      assert(seed && restart && mutation);
      assert.notEqual(restart.pid, seed.pid);
      assert.equal(mutation.pid, restart.pid);
      assert.equal(restart.real, seed.real);
      assert.equal(restart.shared, seed.shared);
      assert.notEqual(mutation.real, restart.real);
      assert.notEqual(mutation.shared, restart.shared);
      assert.equal(confirmed(repo.root).owner, undefined);
      repo.checkGit();
    }
  }
  for (const mode of selected) {
    for (const phase of ['index_backfill', 'unchanged_restart', 'changed_one_path'] as const) {
      const elapsed = samples.filter(sample => sample.mode === mode && sample.phase === phase).map(sample => sample.elapsedMs);
      const { count, raw, median, p95, max } = sampleDistribution(elapsed);
      emit({ type: 'summary', mode, phase, samples: count,
        elapsedMs: { p50: median, p95, max }, rawElapsedMs: raw });
    }
  }
}
