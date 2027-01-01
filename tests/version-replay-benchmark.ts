// bun tests/version-replay-benchmark.ts [files=20000] [versions=1024] [rounds=1]
// bun tests/version-replay-benchmark.ts --acceptance [scales=20000,100000,1000000] [rounds=3]
import { Database } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { statfsSync, statSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import type { FileDelta, TreeEntry } from '../src/collaboration/contribution-replay.ts';
import { composeRealScan } from '../src/publication/real-scan-deltas.ts';
import { realInputScanAuthority } from '../src/publication/real-scan-request.ts';
import { emptyRealScanStats, knownRealImages, type RealImage } from '../src/publication/real-files.ts';
import { checkpointContentObjects, listContentObjects, withContentReader } from '../src/storage/content-objects.ts';
import { controlLocation } from '../src/storage/control-db.ts';
import { confirmScannedInputs, confirmedScannedInputs, externalInputs, prepareScannedInputs, realInputs, registerInputScan } from '../src/storage/input-history.ts';
import { processIdentity } from '../src/storage/process-identity.ts';
import { advanceVersionRefs, readVersionRefs, realVersionId } from '../src/storage/version-refs.ts';
import { acquireVersionPin, prepareRevisionDelta, prepareRevisionDeltas, releaseVersionPin,
  revisionChildren, revisionEntries, revisionEntry, versionChangesSince,
  type RevisionReference } from '../src/storage/version-store.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { confirmStagedRevision, revisionTree, stageRevision } from '../src/workspace/branch-state.ts';
import { pathIndexRepository } from './path-index-fixture.ts';
import { assertDelta, assertImage, drain, measureRange, observations, pointBodySize, pointPath, rangeImage, rangeRequests,
  readMerkleHeight, replayRequest, runRangeAcceptance, sqliteIntegrity, type RangeMeter, type RangeSample } from './range-benchmark-fixture.ts';
import { countRows, pageStorage, versionRoot, type VersionRootEvidence } from './scan-background-fixture.ts';
import { assertTree, dir, entry, file, saveBodies, seedReplay, sha256, tempReplay, type Image, type ImageEntry } from './version-replay-fixture.ts';

type AuditSample = VersionRootEvidence & { version: number; revision: string; parent: string | null; source: string;
  deltaDigest: string; seal: string; byteProof: string };
type ChildAudit = { pid: number; goalId: string; audit: AuditSample[]; headProof?: string };
type ChainEvidence = VersionRootEvidence & { revision: string; parent: string; source: { kind: string; id: string }; digest: string };
const widths = [0, 128, 1024, 8192, 32 * 1024];
const emit = (row: unknown) => console.log(JSON.stringify(row));
const revisionId = (version: number) => `replay-${version}`;
const name = (n: number) => `folder-${n % 8}/item-${n.toString().padStart(6, '0')}.bin`;

function sizes(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  const at = (percent: number) => sorted[Math.ceil(sorted.length * percent) - 1] ?? null;
  return { count: samples.length, max: at(1), samples, ...(samples.length > 1 && { p50: at(0.5), p95: at(0.95) }) };
}

function seedImage(count: number): Image {
  const images = widths.map((width, index) => Buffer.alloc(width, 0x2b + index));
  const values = Array.from({ length: 8 }, (_, index) => dir(`folder-${index}`));
  for (let n = 0; n < count; n++) values.push(file(name(n), images[n % images.length]!));
  values.push(file('loose.bin', Buffer.alloc(256 * 1024 + 1, 0x01)));
  return new Map(values.map(image => [image.path, image]));
}

function mutation(count: number, version: number): ImageEntry[] {
  const first = (version * 131) % count;
  const changed = version % 257 === 0 ? Math.min(256, Math.ceil(count / 4)) : 1;
  return Array.from({ length: changed }, (_, n) => {
    const index = (first + n) % count;
    const body = Buffer.alloc(128 + (index % 7) * 64, version % 251);
    body.writeUInt32LE(version, 0);
    body.writeUInt32LE(index, 4);
    return file(name(index), body);
  });
}

function selected(versions: number): number[] {
  return [...new Set([0, 1, 2, 63, 64, 65, 255, 256, 257, 511, 512, 513, 1023, 1024, 1025, versions,
    ...Array.from({ length: 9 }, (_, n) => Math.floor(versions * n / 9))])].filter(n => n <= versions).sort((a, b) => a - b);
}

function inspectHistory(db: Database, baseline: Baseline, goalId: string, count: number, versions: number) {
  const wanted = new Set(selected(versions));
  const point: number[] = [], enumeration: number[] = [], ancestry: number[] = [];
  const audit: AuditSample[] = [];
  const recordFor = db.query<Pick<AuditSample, 'parent' | 'source' | 'deltaDigest' | 'seal'>, [string, string]>(
    'SELECT parent,source,digest AS deltaDigest,seal FROM workspace_versions WHERE goal_id=? AND revision=?');
  for (const pathsOnly of [true, false]) {
    const image = seedImage(count);
    for (let n = 0; n <= versions; n++) {
      const edits = n ? mutation(count, n) : [];
      for (const value of edits) image.set(value.path, value);
      if (!wanted.has(n)) continue;
      const id = n ? revisionId(n) : baseline.tree;
      if (pathsOnly) {
        const path = edits[0]?.path ?? name(0);
        const start = performance.now();
        const actual = revisionEntry(db, baseline, id, path, goalId);
        point.push(performance.now() - start);
        assert.deepEqual(actual, entry(image.get(path)!));
      } else {
        const start = performance.now();
        const actual = revisionTree(db, baseline, id, goalId);
        enumeration.push(performance.now() - start);
        const record = recordFor.get(goalId, id);
        assert(record, `${id}: missing committed version`);
        const root = versionRoot(db, goalId, id);
        const parent = n === 0 ? null : n === 1 ? baseline.tree : revisionId(n - 1);
        assert.equal(record.parent, parent);
        assert.equal(root.parentRootSeal, parent === null ? null : versionRoot(db, goalId, parent).rootSeal);
        if (n) assert.deepEqual(JSON.parse(record.source), { kind: 'shared-input', id: `observed-${n}` });
        audit.push({ version: n, revision: id, ...record, ...root, byteProof: assertTree(baseline.root, actual, image, id) });
      }
    }
  }
  const touched = new Set<string>();
  const scope = { goalId, baselineTree: baseline.tree, rootIdentity: baseline.rootIdentity };
  for (let n = versions; n >= 0; n--) {
    if (wanted.has(n)) {
      const start = performance.now();
      const actual = versionChangesSince(db, scope, n ? revisionId(n) : baseline.tree, revisionId(versions), versions - n);
      ancestry.push(performance.now() - start);
      assert.deepEqual(actual, [...touched].sort(), `changed paths from ${n} to ${versions}`);
    }
    if (n) for (const value of mutation(count, n)) touched.add(value.path);
  }
  return { pointMs: sizes(point), enumerationMs: sizes(enumeration), changedPathHistoryMs: sizes(ancestry), audit };
}

function storage(db: Database, root: string, goalId: string) {
  const dir = join(root, '.omp', 'conductor');
  const size = (file: string) => statSync(join(dir, file), { throwIfNoEntry: false })?.size ?? 0;
  const rows = listContentObjects(root);
  const mainBytes = size('state.db'), walBytes = size('state.db-wal');
  const legacySnapshots = db.query<{ n: number }, [string]>(
    'SELECT count(*) AS n FROM workspace_version_snapshots WHERE goal_id=?').get(goalId)!.n;
  assert.equal(legacySnapshots, 0, 'A new Merkle goal must not build replay snapshots');
  return { mainBytes, walBytes, objectCatalogBytes: size('objects.db'), objectWalBytes: size('objects.db-wal'),
    objects: rows.length, uniqueObjectBytes: rows.reduce((sum, row) => sum + row.size, 0),
    looseBytes: rows.reduce((sum, row) => sum + (row.kind === 'loose' ? row.size : 0), 0),
    log: db.query('SELECT count(*) AS versions,sum(entries) AS entries,sum(bytes) AS encodedBytes FROM workspace_versions').get(),
    pageRoots: countRows(db, 'workspace_version_roots'), pages: pageStorage(db) };
}

function build(root: string, count: number, versions: number) {
  const image = seedImage(count);
  const init = performance.now();
  const { store, baseline, lease } = seedReplay(root, image);
  const baselineMs = performance.now() - init;
  try {
    const goalId = lease.goalId;
    using db = new Database(controlLocation(root).file, { strict: true });
    db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA wal_checkpoint(TRUNCATE)');
    const setup = { sqlite: db.query('SELECT sqlite_version() AS version').get(), pageSize: db.query('PRAGMA page_size').get(),
      journal: db.query('PRAGMA journal_mode').get(), synchronous: db.query('PRAGMA synchronous').get(),
      autoCheckpoint: db.query('PRAGMA wal_autocheckpoint').get() };
    const before = storage(db, root, goalId);
    const preparedMs: number[] = [], stageMs: number[] = [], commitMs: number[] = [], objectsMs: number[] = [], versionMs: number[] = [];
    let parent = baseline.tree, peakRss = process.memoryUsage.rss(), sampledPeakWal = before.walBytes;
    const wal = join(root, '.omp', 'conductor', 'state.db-wal');
    let expected = store.read((board, state) => readVersionRefs(state, board));
    const signal = new AbortController().signal;
    for (let n = 1; n <= versions; n++) {
      const revision = revisionId(n), changes = mutation(count, n);
      const delta = changes.map(value => ({ path: value.path, before: entry(image.get(value.path)!), after: entry(value) }));
      const start = performance.now();
      saveBodies(root, changes);
      const prepare = performance.now();
      const staged = prepareRevisionDelta(db, baseline, revision, delta, { goalId, parent,
        source: { kind: 'shared-input', id: `observed-${n}` } }, signal);
      const stage = performance.now();
      const sealed = stageRevision(db, staged, signal, () => {});
      const commit = performance.now();
      expected = store.mutate((board, control) => {
        confirmStagedRevision(control, sealed);
        advanceVersionRefs(control, board, expected, { shared: revision });
        return readVersionRefs(control, board);
      }, lease);
      const end = performance.now();
      objectsMs.push(prepare - start);
      preparedMs.push(stage - prepare);
      stageMs.push(commit - stage);
      commitMs.push(end - commit);
      versionMs.push(end - start);
      for (const value of changes) image.set(value.path, value);
      parent = revision;
      peakRss = Math.max(peakRss, process.memoryUsage.rss());
      sampledPeakWal = Math.max(sampledPeakWal, statSync(wal, { throwIfNoEntry: false })?.size ?? 0);
    }
    const after = storage(db, root, goalId);
    assert.equal(after.pageRoots - before.pageRoots, versions);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const checkpointed = storage(db, root, goalId);
    const history = inspectHistory(db, baseline, goalId, count, versions);
    return { pid: process.pid, goalId, setup, baselineMs, before, after, checkpointed,
      controlGrowthBytes: checkpointed.mainBytes - before.mainBytes,
      pageGrowth: { pages: after.pages.pages - before.pages.pages, encodedBytes: after.pages.encodedBytes - before.pages.encodedBytes },
      sampledPeakWal, sampledPeakRssBytes: peakRss, processHighWaterRssKiB: process.resourceUsage().maxRSS,
      objectWriteMs: sizes(objectsMs), prepareMs: sizes(preparedMs), stageMs: sizes(stageMs), commitMs: sizes(commitMs),
      versionMs: sizes(versionMs), ...history };
  } finally { store.close(); }
}

function restart(root: string, count: number, versions: number, goalId: string) {
  const start = performance.now();
  const store = openWorkspaceStore(root, goalId);
  try {
    const baseline = store.baseline();
    const openMs = performance.now() - start;
    const path = mutation(count, versions)[0]!.path;
    const { refs, firstPointMs, point, enumerationMs, head } = store.read((board, db) => {
      const refs = readVersionRefs(db, board);
      assert.deepEqual(refs.shared, { revision: revisionId(versions), seq: versions });
      assert.deepEqual(refs.real, { revision: baseline.tree, seq: 0 });
      const pointStart = performance.now();
      const point = revisionEntry(db, baseline, refs.shared.revision, path, refs.goalId);
      const enumerationStart = performance.now();
      const head = revisionTree(db, baseline, refs.shared.revision, refs.goalId);
      return { refs, firstPointMs: enumerationStart - pointStart, point, enumerationMs: performance.now() - enumerationStart, head };
    });
    const image = seedImage(count);
    for (let n = 1; n <= versions; n++) for (const value of mutation(count, n)) image.set(value.path, value);
    assert.deepEqual(point, entry(image.get(path)!));
    const headProof = assertTree(root, head, image, 'restarted head');
    using db = new Database(controlLocation(root).file, { readonly: true, strict: true });
    return { pid: process.pid, goalId, openMs, firstPointMs, firstHeadEnumerationMs: enumerationMs, headProof,
      ...inspectHistory(db, baseline, refs.goalId, count, versions) };
  } finally { store.close(); }
}

function versionAcceptance(count: number, meter: RangeMeter) {
  using repo = pathIndexRepository({});
  const { file: control, directory } = controlLocation(repo.root);
  const objects = join(directory, 'objects.db');
  const store = openWorkspaceStore(repo.root);
  const samples: RangeSample[] = [];
  const requests = rangeRequests(count);
  const receipts: { scan: string; authority: string; digest: string; real: RevisionReference; shared: RevisionReference }[] = [];
  const signal = new AbortController().signal;
  let writer: Database | undefined;
  let storeClosed = false;
  try {
    store.start('Logical paired version acceptance');
    const lease = store.claimCoordinator('version-acceptance');
    const baseline = (() => {
      const source = prepareBaseline(repo.root, { legacyCapture: true });
      const tree = sha256(`logical range benchmark baseline ${count}`);
      const seed = rangeImage(count);
      saveBodies(repo.root, seed.values());
      store.setBaseline({ ...source, tree, entries: Array.from(seed.values(), entry), workingTree: { ...source.workingTree, tree } }, lease);
      return { tree, workingTree: { tree }, rootIdentity: source.rootIdentity };
    })();
    const db = writer = new Database(control, { strict: true });
    db.exec('PRAGMA busy_timeout=5000');
    drain(db);
    checkpointContentObjects(repo.root, 'truncate');
    const initialRefs = store.read((board, control) => readVersionRefs(control, board), lease);
    const goalId = initialRefs.goalId;
    for (const [phase, request] of requests) {
      const result = measureRange(meter, phase, control, () => {
        const { board, refs } = store.read((board, control) => ({ board, refs: readVersionRefs(control, board) }), lease);
        const realParent = realVersionId(baseline.tree, refs.real.revision);
        if (phase === 'silent') {
          return { receipt: undefined, changedPaths: 0, spanProofBytes: 0, quiet: [
            versionChangesSince(db, refs, realParent, realParent, 0),
            versionChangesSince(db, refs, refs.shared.revision, refs.shared.revision, 0),
          ] };
        }
        function* subtree(path: string): IterableIterator<TreeEntry> {
          const parent = revisionEntry(db, baseline, realParent, path, goalId);
          if (!parent) return;
          yield parent;
          for (const child of revisionChildren(db, baseline, realParent, path, goalId)) {
            if (child.mode === 0o040000) yield* subtree(child.path);
            else yield child;
          }
        }
        const next = observations(request, subtree);
        if ('put' in request) saveBodies(repo.root, request.put);
        const previous = revisionEntries(db, baseline, realParent, next.keys(), goalId);
        const images = new Map<string, RealImage>();
        const changes: FileDelta[] = [];
        for (const [path, after] of next) {
          const before = previous.get(path) ?? null;
          changes.push({ path, before, after });
          images.set(path, { entry: after, identity: after ? after.fileId ?? path : null });
        }
        const known = knownRealImages(previous, Object.fromEntries(Array.from(previous.values(), row => [row.path, row.fileId ?? row.path])));
        const scan = crypto.randomUUID(), logicalReal = `${scan}:real`, authority = realInputScanAuthority(board, refs);
        registerInputScan(db, board, scan, authority, processIdentity(process.pid));
        const pins = db.transaction(() => {
          const opts = { purpose: 'real input scan' };
          const real = acquireVersionPin(db, baseline, goalId, realParent, opts);
          return realParent === refs.shared.revision ? [real] : [real, acquireVersionPin(db, baseline, goalId, refs.shared.revision, opts)];
        }).immediate();
        let sharedProof: RevisionReference, realProof: RevisionReference, digest: string;
        const scanStats = emptyRealScanStats();
        try {
          const { real, shared, origins } = composeRealScan({ db, binding: baseline, refs, realParent, realRevision: logicalReal,
            root: repo.root, changes, images, known, scanStats, signal, readPoint() {}, readChildren() {} });
          const [sharedBatch, realBatch] = prepareRevisionDeltas(db, baseline,
            { revision: scan, files: shared, origins, parent: { goalId, parent: refs.shared.revision, source: { kind: 'external', id: scan } } },
            { revision: realVersionId(baseline.tree, logicalReal), files: real.files,
              parent: { goalId, parent: realParent, source: { kind: 'real-scan', id: scan } } }, signal);
          sharedProof = stageRevision(db, sharedBatch, signal, () => {});
          realProof = stageRevision(db, realBatch, signal, () => {});
          digest = prepareScannedInputs(db, board, scan, authority, { real, realVersion: realProof, revision: sharedProof,
            external: { previousRev: refs.shared.revision, revision: scan, realRevision: logicalReal, files: shared, identities: {} },
            identities: {} }, signal, () => {});
        } finally {
          db.transaction(() => { for (const pin of pins) releaseVersionPin(db, pin); }).immediate();
        }
        store.mutate((board, control) => {
          const result = confirmScannedInputs(control, board, scan, authority, digest);
          if (!result.realRevision || !result.revision || result.logicalRealRevision !== logicalReal) throw new Error('Incomplete version receipt');
          confirmStagedRevision(control, result.realRevision);
          confirmStagedRevision(control, result.revision);
          advanceVersionRefs(control, board, refs, { shared: result.revision.revision, real: result.logicalRealRevision });
        }, lease);
        return { receipt: { scan, authority, digest, real: realProof, shared: sharedProof }, changedPaths: changes.length,
          spanProofBytes: scanStats.bytesVerifiedInCas, quiet: undefined };
      }, objects);
      if (result.value.receipt) {
        assert(result.sample.metrics.pageRowsWritten > 0 && result.sample.metrics.hashBytes >= result.sample.metrics.pageBytesWritten, phase);
        receipts.push(result.value.receipt);
      } else {
        assert.deepEqual(result.value.quiet, [[], []]);
        assert.equal(result.sample.metrics.rowsChanged, 0);
      }
      assert.equal(result.sample.metrics.fullTreeBuilds + result.sample.metrics.fullTreeEnumerations, 0, phase);
      result.sample.changedPaths = result.value.changedPaths;
      if (phase === 'single' || phase === 'post_batch_single') {
        assert.equal(result.value.spanProofBytes, pointBodySize * 2, `${phase}: equivalent preimage and postimage proof work`);
        result.sample.spanProofBytes = result.value.spanProofBytes;
      }
      samples.push(result.sample);
    }
    const reopened = measureRange(meter, 'history_reopen', control, () => {
      store.releaseCoordinator(lease);
      store.close();
      storeClosed = true;
      const started = performance.now();
      const checkpoint = checkpointContentObjects(repo.root, 'truncate');
      assert.equal(checkpoint.busy, 0, 'Object catalog WAL checkpoint was blocked');
      assert.equal(checkpoint.walBytes, 0, 'Object catalog WAL did not drain');
      drain(db);
      const drainMs = performance.now() - started;
      db.close();
      writer = undefined;
      const reader = openWorkspaceStore(repo.root, goalId);
      try {
        return reader.read((board, db) => {
          const refs = readVersionRefs(db, board);
          const actualReal = realVersionId(baseline.tree, refs.real.revision);
          const addresses = [actualReal, refs.shared.revision];
          const first = receipts[0]!;
          return { board, refs, drainMs, old: [first.real.revision, first.shared.revision].map(id =>
            revisionEntry(db, baseline, id, pointPath(0), goalId)),
          ancestry: addresses.map(id => versionChangesSince(db, refs, baseline.tree, id, receipts.length)),
          baselinePoint: revisionEntry(db, baseline, baseline.tree, pointPath(0), goalId) };
        });
      } finally { reader.close(); }
    }, objects);
    reopened.sample.drainMs = reopened.value.drainMs;
    samples.push(reopened.sample);

    using audit = new Database(control, { strict: true, readonly: true });
    using catalogue = new Database(objects, { strict: true, readonly: true });
    sqliteIntegrity(audit);
    sqliteIntegrity(catalogue);
    const model = rangeImage(count);
    const snapshotsBuilt = countRows(audit, 'workspace_version_snapshots');
    assert.equal(snapshotsBuilt, 0);
    assert.equal(countRows(audit, 'workspace_version_stages'), 0);
    assert.equal(countRows(audit, 'workspace_version_pins'), 0);
    const { board, refs } = reopened.value;
    assert.deepEqual(reopened.value.baselinePoint, entry(model.get(pointPath(0))!));
    const real = realInputs(audit, board), shared = externalInputs(audit, board);
    const expectedChanges = new Set<string>();
    assert.equal(real.length, receipts.length);
    assert.equal(shared.length, receipts.length);
    assert.equal(receipts.length, requests.length - 1);
    let priorReal = baseline.tree, priorShared = baseline.tree;
    const metadata = audit.query<{ parent: string | null; source: string; digest: string }, [string, string]>(
      'SELECT parent,source,digest FROM workspace_versions WHERE goal_id=? AND revision=?');
    const auditVersion = (ref: RevisionReference, parent: string, kind: string, sourceId: string) => {
      const observed = metadata.get(goalId, ref.revision);
      assert(observed, ref.revision);
      assert.deepEqual({ ...observed, source: JSON.parse(observed.source) }, { parent, source: { kind, id: sourceId }, digest: ref.digest });
      const root = versionRoot(audit, goalId, ref.revision);
      assert(ref.root);
      assert.deepEqual(root, { mapping: ref.root.mapping, rootSeal: ref.root.seal, parentRootSeal: ref.root.parentSeal });
      assert.equal(root.parentRootSeal, versionRoot(audit, goalId, parent).rootSeal);
      return { revision: ref.revision, parent, source: { kind, id: sourceId }, digest: observed.digest, ...root };
    };
    const realChain: ChainEvidence[] = [], sharedChain: ChainEvidence[] = [];
    withContentReader(repo.root, reader => {
      const checkedObjects = new Set<string>();
      const full = (revision: string) => assertImage(revisionTree(audit, baseline, revision, goalId).values(), model, row => {
        if (row.object === null || checkedObjects.has(row.object)) return;
        assert(reader.read(row.object, row.size).equals(model.get(row.path)!.bytes!), `Stored bytes: ${row.path}`);
        checkedObjects.add(row.object);
      });
      full(baseline.tree);
      for (const [i, [phase, request]] of requests.slice(1).entries()) {
        const wanted = replayRequest(model, request);
        for (const path of wanted.keys()) expectedChanges.add(path);
        const expectedReceipt = receipts[i]!;
        const realStep = real[i]!, sharedStep = shared[i]!;
        assertDelta(realStep.files, wanted);
        assertDelta(sharedStep.files, wanted);
        assert.equal(realStep.previousRev, priorReal);
        assert.equal(sharedStep.previousRev, priorShared);
        assert.equal(sharedStep.realRevision, realStep.revision);
        assert.equal(sharedStep.revision, expectedReceipt.scan);
        assert.equal(realStep.revision, `${expectedReceipt.scan}:real`);
        assert(confirmedScannedInputs(audit, expectedReceipt.scan, expectedReceipt.authority, expectedReceipt.digest));
        const realParent = realVersionId(baseline.tree, priorReal);
        assert.equal(expectedReceipt.real.revision, realVersionId(baseline.tree, realStep.revision));
        assert.equal(expectedReceipt.shared.revision, sharedStep.revision);
        const realRoot = auditVersion(expectedReceipt.real, realParent, 'real-scan', expectedReceipt.scan);
        const sharedRoot = auditVersion(expectedReceipt.shared, priorShared, 'external', expectedReceipt.scan);
        realChain.push(realRoot);
        sharedChain.push(sharedRoot);
        if (phase === 'single' || phase === 'post_batch_single') {
          const mappings = new Set([realRoot.mapping, sharedRoot.mapping,
            versionRoot(audit, goalId, realParent).mapping, versionRoot(audit, goalId, priorShared).mapping]);
          samples[i + 1]!.merkleHeight = Math.max(...Array.from(mappings, root => readMerkleHeight(audit, root)));
        }
        full(expectedReceipt.real.revision);
        full(expectedReceipt.shared.revision);
        if (i === 0) assert.deepEqual(reopened.value.old, [entry(model.get(pointPath(0))!), entry(model.get(pointPath(0))!)]);
        priorReal = realStep.revision;
        priorShared = sharedStep.revision;
      }
    });
    assert.deepEqual(refs.real, { revision: priorReal, seq: receipts.length });
    assert.deepEqual(refs.shared, { revision: priorShared, seq: receipts.length });
    assert.deepEqual(reopened.value.ancestry, [[...expectedChanges].sort(), [...expectedChanges].sort()]);
    repo.checkGit();
    return { samples, checks: { integrity: true as const, fullEnumeration: true as const, sequentialReplay: true as const,
      historicalRead: true as const, realChain, sharedChain, receipts: receipts.map(({ scan, digest }) => ({ scan, digest })),
      rawModesAndBytes: true, snapshotsBuilt } };
  } finally {
    writer?.close();
    if (!storeClosed) store.close();
  }
}

function integer(value: string, label: string, min: number, max: number) {
  const n = Number(value);
  assert(Number.isSafeInteger(n) && n >= min && n <= max, `${label} must be an integer in ${min}–${max}`);
  return n;
}

const [, , a = '20000', b = '1024', c = '1', steps, teamId] = process.argv;
if (a === '--acceptance') runRangeAcceptance('version-replay',
  'production sparse composition, paired version publication and durable input receipts; silent checks unchanged version refs, not event discovery',
  'fresh workspace and initial roots per round; history uses new control handles; OS cache not dropped',
  'production control WAL and object CAS with actual writes, stage and confirm commits, measured final checkpoints and handle close',
  versionAcceptance);
else if (a === '--build' || a === '--restart') {
  const count = integer(c, 'files', 8, 100_000);
  const versions = integer(steps!, 'versions', 1, 1024);
  assert(a === '--build' || teamId, 'A restart requires the original team identifier');
  emit(a === '--build' ? build(b, count, versions) : restart(b, count, versions, teamId!));
} else {
  const count = integer(a, 'files', 8, 100_000);
  const versions = integer(b, 'versions', 1, 1024);
  const rounds = integer(c, 'rounds', 1, 10);
  const driver = fileURLToPath(import.meta.url);
  const child = (phase: '--build' | '--restart', root: string, teamId?: string): ChildAudit => {
    const result = Bun.spawnSync([process.execPath, driver, phase, root, String(count), String(versions), ...(teamId ? [teamId] : [])],
      { stdout: 'pipe', stderr: 'pipe' });
    assert.equal(result.exitCode, 0, `${phase}: ${result.stderr.toString()}`);
    return JSON.parse(result.stdout.toString()) as ChildAudit;
  };
  using environment = tempReplay();
  emit({ type: 'environment', algorithm: 'immutable_merkle_roots', bun: Bun.version, platform: process.platform,
    arch: process.arch, release: release(), cpu: cpus()[0]?.model, cores: cpus().length, memoryBytes: totalmem(), fsType: statfsSync(environment.root).type,
    count, versions, rounds, widths, scope: 'sparse version staging, root publication, historic point and full reads, and a hybrid content catalog',
    cache: 'new temp repository and build process per round; restart is a fresh process over the same files, OS cache not flushed' });
  for (let round = 1; round <= rounds; round++) {
    using fixture = tempReplay();
    const wrote = child('--build', fixture.root);
    const reopened = child('--restart', fixture.root, wrote.goalId);
    assert.equal(reopened.goalId, wrote.goalId);
    assert.equal(reopened.headProof, wrote.audit.at(-1)!.byteProof, 'Head bytes after process restart');
    assert.deepEqual(reopened.audit, wrote.audit, 'Byte, source and immutable revision evidence after process restart');
    emit({ type: 'root_history', round, wrote, reopened });
  }
}
