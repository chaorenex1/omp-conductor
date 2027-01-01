import { Database } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { cpus, release } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { inflateSync } from 'node:zlib';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { backend, protocol } from '../bin/workspace-component.mjs';
import type { Baseline } from '../src/baseline/baseline.ts';
import { captureProject } from '../src/baseline/baseline-capture.ts';
import { directoryMode, fileMode } from '../src/baseline/baseline-files.ts';
import { git } from '../src/baseline/baseline-git.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { createPlanGroup, reserveNativeBranch } from '../src/planning/plan.ts';
import { checkpointContentObjects, readContentAsync } from '../src/storage/content-objects.ts';
import { contentWriterTable } from '../src/storage/workspace-object-maintenance.ts';
import { openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { recoverGroup } from '../src/workspace/checkpoints.ts';
import { assertWorkspaceAvailable, type Workspace, type WorkspaceStats } from '../src/workspace/workspace.ts';
import { contentBytes, contentCatalogPath, contentDigest, contentFixture, contentWalBytes } from './content-interoperability-fixture.ts';
import { countRows, databasePath, gitState, inspectSqlite } from './scan-background-fixture.ts';

const context = { getAsyncJobSnapshot: () => null } as unknown as ExtensionContext;
const count = 100;
const sizes = [1024, 4096, 8192, 16384];
const pressureSizes = [224, 232, 240, 248].map(size => size * 1024);
const groups = ['Alpha', 'Bravo', 'Charlie'] as const;
const emit = (row: object) => console.log(JSON.stringify({ scenario: 'production-default', ...row }));
const elapsed = (start: number) => performance.now() - start;

type Entry = { path: string; bytes: Buffer; digest: string; oid: string; compressed: Buffer };
type Demand = 0 | 1 | 100;
type SourceLayout = 'loose-retained' | 'loose-prematerialized';
type Read = (entry: Entry) => Promise<Buffer>;
type CatalogSnapshot = {
  materializedObjects: number; materializedBytes: number; retainedObjects: number; retainedSourceBytes: number;
  retainedExpandedBytes: number; catalogFileBytes: number; catalogWalFileBytes: number;
};
type MountedReaders = { provider: Workspace; providerStartMs: number; groupOpenMs: number; readers: Read[]; roots: string[] };
const demandLevels = [0, 1, 100] as const;
const sourceLayouts = ['loose-retained', 'loose-prematerialized'] as const;

function looseGitPath(root: string, oid: string) {
  return join(root, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
}

function pinRawBinaryAttributes(root: string) {
  const info = join(root, '.git', 'info');
  mkdirSync(info, { recursive: true });
  writeFileSync(join(info, 'attributes'), '*.bin -text -filter -ident -working-tree-encoding\n');
}

function seed(root: string, files: number, fileSizes: number[]) {
  git(root, ['init', '-q', '--initial-branch=fixture', '--object-format=sha1', '--template=']).check();
  git(root, ['config', 'core.autocrlf', 'false']).check();
  pinRawBinaryAttributes(root);
  const inputs = Array.from({ length: files }, (_, i) => {
    const size = fileSizes[i % fileSizes.length]!;
    const path = `data/file-${String(i).padStart(3, '0')}.bin`;
    const pattern = contentBytes(97 + i % 83, 12345 + i);
    const bytes = Buffer.alloc(size, pattern);
    bytes.writeUInt32LE(i);
    bytes.writeUInt32BE(~i >>> 0, size - 4);
    const oid = createHash('sha1').update(`blob ${size}\0`).update(bytes).digest('hex');
    return { path, bytes, digest: contentDigest(bytes), oid };
  });
  mkdirSync(join(root, 'data'));
  for (const { path, bytes } of inputs) writeFileSync(join(root, path), bytes);
  git(root, ['add', '--force', '.']).check();
  git(root, ['-c', 'user.name=Object Benchmark', '-c', 'user.email=bench@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'Fixture']).check();
  assert.equal(new Set(inputs.map(entry => entry.digest)).size, files);
  return inputs.map((entry): Entry => {
    const compressed = readFileSync(looseGitPath(root, entry.oid));
    assert(entry.bytes.length - compressed.length >= 256, `Insufficient loose Git savings for ${entry.path}`);
    assert.deepEqual(inflateSync(compressed), Buffer.concat([Buffer.from(`blob ${entry.bytes.length}\0`), entry.bytes]), entry.path);
    return { ...entry, compressed };
  });
}

function prepareClone(root: string, source: string) {
  git(dirname(root), ['clone', '-qn', '--local', '--no-hardlinks', '--template=', '-c', 'core.autocrlf=false', '--', source, root]).check();
  pinRawBinaryAttributes(root);
  git(root, ['read-tree', '-m', '-u', 'HEAD']).check();
}

function snapshot(root: string): CatalogSnapshot {
  const file = contentCatalogPath(root);
  using db = new Database(file, { readonly: true, strict: true });
  const materialized = db.query<{ n: number; bytes: number }, []>(
    'SELECT count(*) AS n, coalesce(sum(size),0) AS bytes FROM content_objects').get()!;
  const hasRetained = db.query("SELECT 1 FROM sqlite_schema WHERE name='retained_content_sources'").get() !== null;
  const retained = hasRetained ? db.query<{ n: number; bytes: number; expanded: number }, []>(`SELECT count(*) AS n,
    coalesce(sum(length(compressed_bytes)),0) AS bytes, coalesce(sum(byte_length),0) AS expanded FROM retained_content_sources`).get()! :
    { n: 0, bytes: 0, expanded: 0 };
  return { materializedObjects: materialized.n, materializedBytes: materialized.bytes, retainedObjects: retained.n,
    retainedSourceBytes: retained.bytes, retainedExpandedBytes: retained.expanded,
    catalogFileBytes: statSync(file).size, catalogWalFileBytes: contentWalBytes(root) };
}

function verifyCounts(observed: CatalogSnapshot, entries: readonly Entry[], materialized: number) {
  let materializedBytes = 0, retainedSourceBytes = 0, retainedExpandedBytes = 0;
  for (const [i, { bytes, compressed }] of entries.entries()) {
    if (i < materialized) materializedBytes += bytes.length;
    else { retainedSourceBytes += compressed.length; retainedExpandedBytes += bytes.length; }
  }
  assert.equal(observed.materializedObjects, materialized);
  assert.equal(observed.materializedBytes, materializedBytes);
  assert.equal(observed.retainedObjects, entries.length - materialized);
  assert.equal(observed.retainedSourceBytes, retainedSourceBytes);
  assert.equal(observed.retainedExpandedBytes, retainedExpandedBytes);
}

function verifyCatalog(root: string, entries: readonly Entry[], materialized: number) {
  using db = new Database(contentCatalogPath(root), { readonly: true, strict: true });
  assert.deepEqual(db.query('PRAGMA integrity_check').values(), [['ok']]);
  assert.deepEqual(db.query('PRAGMA journal_mode').values(), [['wal']]);
  const cas = db.query<{ kind: number; size: number; body: Uint8Array }, [string]>(
    'SELECT full_kind AS kind,size,body FROM content_objects WHERE digest=?');
  const retained = materialized < entries.length ? db.query<{ byte_length: number; object_id: string; snapshot_id: string;
    kind: string; object_format: string; byte_semantics: string; compressed_bytes: Uint8Array }, [string]>(
    'SELECT byte_length,object_id,snapshot_id,kind,object_format,byte_semantics,compressed_bytes FROM retained_content_sources WHERE id=?') : undefined;
  for (const [i, entry] of entries.entries()) {
    if (i < materialized) {
      const row = cas.get(entry.digest);
      assert(row && row.kind === 1 && row.size === entry.bytes.length && entry.bytes.equals(row.body), entry.path);
    } else {
      const row = retained!.get(entry.digest);
      assert(row && row.byte_length === entry.bytes.length && row.object_id === entry.oid && row.object_format === 'sha1' &&
        row.snapshot_id === contentDigest(entry.compressed) && row.kind === 'git-loose' && row.byte_semantics === 'git-blob-raw' &&
        entry.compressed.equals(row.compressed_bytes), entry.path);
    }
  }
}

async function capture(store: WorkspaceStore, lease: WorkspaceLease) {
  const start = performance.now();
  const result = await captureProject(store, lease);
  const captureMs = elapsed(start);
  assert.equal(result.state, 'prepared');
  return captureMs;
}

function verifyBaseline(baseline: Baseline, initialGit: { head: string; index: Buffer }, entries: readonly Entry[]) {
  const expected = entries.map(({ path, digest, bytes }) => ({ path, object: digest, size: bytes.length, mode: fileMode }));
  const working = baseline.entries.map(({ path, object, size, mode }) => ({ path, object, size, mode }));
  assert.deepEqual(working, [{ path: 'data', object: null, size: 0, mode: directoryMode }, ...expected],
    'Captured worktree does not match the independently generated image');
  const gitImage = expected.map((entry, i) => ({ ...entry, oid: entries[i]!.oid }));
  for (const tree of [baseline.headTree.entries, baseline.index.entries]) {
    const files = tree.map(({ path, object, size, mode, oid }) => ({ path, object, size, mode, oid }));
    assert.deepEqual(files, gitImage, 'Captured Git inputs do not match the original loose objects');
  }
  assert.equal(baseline.head, initialGit.head);
  assert.equal(baseline.index.fingerprint, contentDigest(initialGit.index));
}

function drainObjects(root: string) {
  const started = performance.now();
  const result = checkpointContentObjects(root, 'truncate');
  const totalMs = elapsed(started);
  assert.equal(result.busy, 0, 'The object catalog was busy at the durability boundary');
  assert.equal(result.blockedFrames, 0, 'The object catalog had uncheckpointed frames');
  assert.equal(result.walBytes, 0, 'The object catalog WAL was not truncated');
  return { ...result, totalMs };
}

function reserveReaders(store: WorkspaceStore, lease: WorkspaceLease, count: number) {
  return store.mutate(board => {
    const parentMember = board.workspace!.coordinatorMember = 'ObjectBenchmark';
    return groups.slice(0, count).map(name => {
      createPlanGroup(board, `${name}Branch`, { memberNames: [name] });
      return reserveNativeBranch(board, { name, role: 'developer', parentMember,
        parentSid: lease.session, callId: 'mounted-readers', spawnKey: name }).group;
    });
  }, lease);
}

async function mount(store: WorkspaceStore, owner: WorkspaceOwner, names: readonly string[]): Promise<MountedReaders> {
  const start = performance.now();
  const provider = await owner.ensureProvider();
  const providerStartMs = elapsed(start);
  const groupStart = performance.now();
  const roots = [];
  for (const name of names) roots.push(await recoverGroup(store, provider, name));
  const groupOpenMs = elapsed(groupStart);
  assert.equal(new Set(roots.map(root => root.rootIdentity)).size, names.length);
  const readers = roots.map(({ cwd }): Read => ({ path }) => readFile(join(cwd, path)));
  return { provider, providerStartMs, groupOpenMs, readers, roots: roots.map(({ cwd }) => cwd) };
}

function stats(provider: Workspace) {
  assert(provider.stats, 'Real workspace provider must expose native read counters');
  return provider.stats();
}

function counters(before: WorkspaceStats, after: WorkspaceStats) {
  return { retainedObjectLoads: after.retainedObjectLoads - before.retainedObjectLoads,
    sharedObjectWaits: after.sharedObjectWaits - before.sharedObjectWaits,
    validatedObjects: after.validatedObjects - before.validatedObjects,
    validatedObjectBytes: after.validatedObjectBytes - before.validatedObjectBytes,
    cleanHits: after.cleanHits - before.cleanHits, cleanMisses: after.cleanMisses - before.cleanMisses,
    cleanEvictions: after.cleanEvictions - before.cleanEvictions, directReads: after.directReads - before.directReads,
    memory: { cleanBytes: after.cleanBytes, cleanPeakBytes: after.cleanPeakBytes, cleanBudgetBytes: after.cleanBudgetBytes,
      wholeBytes: after.wholeBytes, rangeBytes: after.rangeBytes, indexBytes: after.indexBytes, indexPeakBytes: after.indexPeakBytes,
      privateResidentBytes: after.privateResidentBytes, privateResidentPeakBytes: after.privateResidentPeakBytes,
      budget: after.budget, sqliteBytes: after.sqliteBytes, sqlitePeakBytes: after.sqlitePeakBytes } };
}

async function readDemand(readers: readonly Read[], selected: readonly Entry[]) {
  const results: Buffer[][] = [];
  if (!selected.length) return { readMs: 0, firstPairMs: null, results };
  const start = performance.now();
  let firstPairMs: number | null = null;
  for (const entry of selected) {
    results.push(await Promise.all(readers.map(read => read(entry))));
    firstPairMs ??= elapsed(start);
  }
  return { readMs: elapsed(start), firstPairMs, results };
}

async function verifyMountedImage(root: string, entries: readonly Entry[]) {
  const store = openWorkspaceStore(root);
  let owner: WorkspaceOwner | undefined;
  try {
    const lease = store.claimCoordinator('lazy-object-image-oracle');
    owner = new WorkspaceOwner(store, root, lease, 'ObjectBenchmark', 'Main');
    const readersToRestore = store.view().groups!.filter(group => group.kind === 'branch').map(group => group.groupId);
    assert.equal(readersToRestore.length, 2);
    const { provider, readers, roots } = await mount(store, owner, readersToRestore);
    const names = entries.map(({ path }) => path.slice('data/'.length)).sort();
    for (const cwd of roots) {
      const top = readdirSync(cwd, { withFileTypes: true });
      assert(top.length === 1 && top[0]?.name === 'data' && top[0].isDirectory(), 'Mounted root does not match the fixture');
      const files = readdirSync(join(cwd, 'data'), { withFileTypes: true });
      assert(files.every(entry => entry.isFile()), 'Mounted data contains an unexpected entry type');
      assert.deepEqual(files.map(entry => entry.name).sort(), names, 'Mounted paths do not match the fixture');
    }
    for (const entry of entries) {
      const pair = await Promise.all(readers.map(read => read(entry)));
      for (const bytes of pair) assert(entry.bytes.equals(bytes), entry.path);
    }
    const status = await provider.status();
    for (const group of readersToRestore) assert(status.views[group] && !status.views[group].ioFault, group);
  } finally { try { await owner?.drain(context); } finally { store.close(); } }
}

async function sample(root: string, entries: readonly Entry[], layout: SourceLayout, percent: Demand, round: number, cloneMs: number) {
  const initialGit = gitState(root);
  const storeStart = performance.now();
  const store = openWorkspaceStore(root);
  let owner: WorkspaceOwner | undefined;
  let closeMs: number;
  let measured;
  try {
    store.start('Measure deferred baseline objects');
    const lease = store.claimCoordinator('lazy-object-benchmark');
    const storeStartMs = elapsed(storeStart);
    const captureMs = await capture(store, lease);
    const proofStart = performance.now();
    const afterCapture = snapshot(root);
    verifyCounts(afterCapture, entries, 0);
    verifyBaseline(store.baseline(), initialGit, entries);
    verifyCatalog(root, entries, 0);
    const independentPinProofMs = elapsed(proofStart);

    const preMaterialized = layout === 'loose-prematerialized';
    let preMaterializeMs = 0;
    const preparedBytes: Buffer[] = [];
    if (preMaterialized) {
      const start = performance.now();
      // Select only accepted production references. No digest/body from the benchmark oracle enters preloading.
      for (const { object, size } of store.baseline().entries) {
        if (object) preparedBytes.push(await readContentAsync(root, object, size));
      }
      preMaterializeMs = elapsed(start);
    }
    const beforeMountDrain = drainObjects(root);
    const beforeMount = snapshot(root);
    const demanded = Math.ceil(entries.length * percent / 100);
    const selected = entries.slice(0, demanded);
    const demandedBytes = selected.reduce((sum, entry) => sum + entry.bytes.length, 0);
    owner = new WorkspaceOwner(store, root, lease, 'ObjectBenchmark', 'Main');
    const groupSetupStart = performance.now();
    const readers = reserveReaders(store, lease, 2);
    const groupSetupMs = elapsed(groupSetupStart);
    const mounted = await mount(store, owner, readers);
    const before = await stats(mounted.provider);
    const { readMs, firstPairMs, results } = await readDemand(mounted.readers, selected);
    const after = await stats(mounted.provider);
    const afterRead = snapshot(root);
    measured = { storeStartMs, captureMs, independentPinProofMs, afterCapture, preMaterializeMs, beforeMountDrain, beforeMount,
      groupSetupMs, providerStartMs: mounted.providerStartMs, groupOpenMs: mounted.groupOpenMs, before, after, afterRead,
      demanded, demandedBytes, readMs, firstPairMs, preparedBytes, selected, results, preMaterialized };
  } finally {
    const started = performance.now();
    try { await owner?.drain(context); } finally { store.close(); }
    closeMs = elapsed(started);
  }
  const finalDrain = drainObjects(root);
  const afterClose = snapshot(root);
  const storeFile = databasePath(root);
  const stateDatabaseBytes = statSync(storeFile).size;
  const stateWalBytes = statSync(`${storeFile}-wal`, { throwIfNoEntry: false })?.size ?? 0;
  const { before, after, preparedBytes, selected, results, preMaterialized, ...work } = measured;
  const native = counters(before, after);
  const finalMaterialized = preMaterialized ? entries.length : work.demanded;
  verifyCounts(work.beforeMount, entries, preMaterialized ? entries.length : 0);
  verifyCounts(work.afterRead, entries, finalMaterialized);
  verifyCounts(afterClose, entries, finalMaterialized);
  assert.equal(before.retainedObjectLoads, 0, 'Opening mounted views read retained bytes');
  assert.equal(before.validatedObjects, 0, 'Opening mounted views read materialized bytes');
  assert.equal(before.validatedObjectBytes, 0, 'Opening mounted views hashed file contents');
  assert.equal(native.retainedObjectLoads, preMaterialized ? 0 : work.demanded);
  assert.equal(native.validatedObjects, work.demanded);
  assert.equal(native.validatedObjectBytes, work.demandedBytes);
  assert(native.memory.cleanPeakBytes <= native.memory.cleanBudgetBytes);
  assert.equal(preparedBytes.length, preMaterialized ? entries.length : 0);
  for (const [i, bytes] of preparedBytes.entries()) assert(entries[i]!.bytes.equals(bytes), entries[i]!.path);
  for (const [i, pair] of results.entries()) {
    assert.equal(pair.length, 2);
    for (const bytes of pair) assert(selected[i]!.bytes.equals(bytes), selected[i]!.path);
  }
  const oracleStart = performance.now();
  verifyCatalog(root, entries, finalMaterialized);
  assert.deepEqual(inspectSqlite(root, db => db.query('PRAGMA integrity_check').values()), [['ok']]);
  // This full sweep uses a successor mount after the timed durable boundary.
  // Its materialization is never counted against a 0%, 1%, or 100% sample.
  await verifyMountedImage(root, entries);
  verifyCountedInput(root, initialGit, entries);
  const oracleMs = elapsed(oracleStart);
  assert.equal(afterClose.catalogWalFileBytes, 0);
  const totalMs = work.storeStartMs + work.captureMs + work.preMaterializeMs + work.beforeMountDrain.totalMs + work.groupSetupMs +
    work.providerStartMs + work.groupOpenMs + work.readMs + closeMs + finalDrain.totalMs;
  return { type: 'sample', valid: true, layout, gitLayout: 'loose', consumer: 'mounted-groups', round, percent,
    head: initialGit.head, files: entries.length, readers: 2, cloneMs, ...work, nativeAtReady: before, native, closeMs, finalDrain,
    afterClose, totalMs, oracleMs, fullImageVerifiedReaders: 2, stateDatabaseBytes, stateWalBytes,
    setupMaterializedBytes: work.beforeMount.materializedBytes - work.afterCapture.materializedBytes,
    additionalMaterializedBytes: work.afterRead.materializedBytes - work.beforeMount.materializedBytes,
    committedSourcePayloadBytes: work.afterCapture.retainedSourceBytes, committedObjectPayloadBytes: afterClose.materializedBytes };
}

function verifyCountedInput(root: string, initialGit: { head: string; index: Buffer }, entries: readonly Entry[]) {
  assert.deepEqual(gitState(root), initialGit, 'Capture or reads changed HEAD or the Git index');
  assert.deepEqual(readdirSync(join(root, 'data')).sort(), entries.map(({ path }) => path.slice('data/'.length)));
  for (const entry of entries) {
    assert(entry.bytes.equals(readFileSync(join(root, entry.path))), entry.path);
    assert(entry.compressed.equals(readFileSync(looseGitPath(root, entry.oid))), `Loose input changed at ${entry.oid}`);
  }
}

async function waitForWriters(root: string, expected: number) {
  const deadline = AbortSignal.timeout(2000);
  while (inspectSqlite(root, db => countRows(db, contentWriterTable)) !== expected) {
    deadline.throwIfAborted();
    await yieldTurn();
  }
}

async function cancellationControl(root: string, entries: readonly Entry[]) {
  const store = openWorkspaceStore(root);
  let result;
  let closeMs: number;
  try {
    store.start('Measure first-use cancellation');
    const lease = store.claimCoordinator('lazy-object-cancellation');
    await capture(store, lease);
    verifyCounts(snapshot(root), entries, 0);
    const target = entries[0]!;
    const other = entries[1]!;
    const physical = join(root, target.path);
    const replacement = Buffer.alloc(target.bytes.length, 0x5a);
    const objects = join(root, '.git', 'objects');
    const displaced = join(root, '.git', 'benchmark-displaced-objects');
    const initialGit = gitState(root);
    renameSync(objects, displaced);
    try {
      writeFileSync(physical, replacement);
      rmSync(join(root, other.path));
      using db = new Database(contentCatalogPath(root), { readwrite: true, strict: true });
      const state = db.query<{ cas: number; retained: number }, [string, string]>(`SELECT
        EXISTS(SELECT 1 FROM content_objects WHERE digest=?) AS cas,
        EXISTS(SELECT 1 FROM retained_content_sources WHERE id=?) AS retained`);
      const assertUnmaterialized = () => assert.deepEqual(state.get(target.digest, target.digest), { cas: 0, retained: 1 });
      const first = new AbortController();
      const last = new AbortController();
      const reason = new Error('First-use reader cancelled');
      const read = (signal?: AbortSignal) => readContentAsync(root, target.digest, target.bytes.length, { signal });
      db.exec('BEGIN IMMEDIATE');
      const alone = read(last.signal).catch(error => error);
      let lastReaderCancelMs: number;
      try {
        await waitForWriters(root, 1);
        const cancelStart = performance.now();
        last.abort(reason);
        assert.equal(await alone, reason);
        await waitForWriters(root, 0);
        lastReaderCancelMs = elapsed(cancelStart);
        assertUnmaterialized();
      } finally { last.abort(reason); db.exec('ROLLBACK'); await alone; }

      db.exec('BEGIN IMMEDIATE');
      const cancelled = read(first.signal).catch(error => error);
      const survivors = Promise.all([read(), read()]);
      const settled = Promise.allSettled([cancelled, survivors]);
      let cancellationMs: number;
      try {
        await waitForWriters(root, 1);
        const cancelStart = performance.now();
        first.abort(reason);
        const rejection = await cancelled;
        cancellationMs = elapsed(cancelStart);
        assert.equal(rejection, reason);
        assertUnmaterialized();
        assert.equal(inspectSqlite(root, control => countRows(control, contentWriterTable)), 1);
      } finally { first.abort(reason); db.exec('ROLLBACK'); await settled; }
      for (const body of await survivors) assert(target.bytes.equals(body));
      await waitForWriters(root, 0);
      assert.deepEqual(state.get(target.digest, target.digest), { cas: 1, retained: 0 });
      assert(other.bytes.equals(await readContentAsync(root, other.digest, other.bytes.length)), 'Deleted working input');
      assert(readFileSync(physical).equals(replacement));
      assert(!existsSync(join(root, other.path)));
      verifyCounts(snapshot(root), entries, 2);
      verifyCatalog(root, entries, 2);
      result = { type: 'first-use-cancellation', outcome: 'cancelled-waiters-isolated', cancellationMs, lastReaderCancelMs,
        lastReaderPublished: false, cancelledReaderRejected: true, survivors: 2, survivingReadsMaterialized: true,
        observedActiveWriters: 1, originalGitObjectDirectoryUnavailable: true, changedAndDeletedInputsVerified: 2 };
    } finally {
      renameSync(displaced, objects);
      writeFileSync(physical, target.bytes);
      writeFileSync(join(root, other.path), other.bytes);
    }
    assert.deepEqual(gitState(root), initialGit);
    store.releaseCoordinator(lease);
  } finally {
    const started = performance.now();
    store.close();
    closeMs = elapsed(started);
  }
  const finalDrain = drainObjects(root);
  emit({ ...result, closeMs, finalDrain });
}

async function cacheControl(root: string, entries: readonly Entry[]) {
  const store = openWorkspaceStore(root);
  let owner: WorkspaceOwner | undefined;
  let result;
  let closeMs: number;
  try {
    store.start('Measure cross-group native cache reuse and eviction');
    const lease = store.claimCoordinator('lazy-object-cache');
    const captureMs = await capture(store, lease);
    verifyCounts(snapshot(root), entries, 0);
    owner = new WorkspaceOwner(store, root, lease, 'ObjectBenchmark', 'Main');
    const groups = reserveReaders(store, lease, 3);
    const { provider, readers, providerStartMs, groupOpenMs } = await mount(store, owner, groups);
    assert.equal(readers.length, 3);
    const [first, peer, fresh] = readers;
    const [target, ...pressure] = entries;
    assert(target, 'Cache workload needs a target object');
    const start = await stats(provider);
    const bytes = entries.reduce((sum, entry) => sum + entry.bytes.length, 0);
    assert(bytes > start.cleanBudgetBytes + target.bytes.length, 'Cache workload must exceed the real native budget');
    const firstStart = performance.now();
    const coldBytes = await first(target);
    const firstReadMs = elapsed(firstStart);
    const cold = await stats(provider);
    const sharedStart = performance.now();
    const warmBytes = await peer(target);
    const crossGroupHitMs = elapsed(sharedStart);
    const warm = await stats(provider);
    const pressureStart = performance.now();
    const pressureBytes: Buffer[] = [];
    for (const entry of pressure) pressureBytes.push(await first(entry));
    const pressureMs = elapsed(pressureStart);
    const pressured = await stats(provider);
    const reloadStart = performance.now();
    const reloadedBytes = await fresh(target);
    const reloadMs = elapsed(reloadStart);
    const reloaded = await stats(provider);

    assert.equal(cold.retainedObjectLoads - start.retainedObjectLoads, 1);
    assert.equal(cold.validatedObjectBytes - start.validatedObjectBytes, target.bytes.length);
    assert(warm.cleanHits > cold.cleanHits, 'A distinct group missed a resident verified object');
    assert.equal(warm.validatedObjects, cold.validatedObjects, 'Cross-group hit revalidated resident bytes');
    assert.equal(warm.validatedObjectBytes, cold.validatedObjectBytes);
    assert.equal(warm.retainedObjectLoads, cold.retainedObjectLoads);
    assert(pressured.cleanEvictions > warm.cleanEvictions, 'Cache pressure did not evict cold bytes');
    assert.equal(reloaded.validatedObjects - pressured.validatedObjects, 1, 'Evicted object did not revalidate on fresh-group use');
    assert.equal(reloaded.validatedObjectBytes - pressured.validatedObjectBytes, target.bytes.length);
    assert.equal(reloaded.retainedObjectLoads, pressured.retainedObjectLoads, 'Reload fetched a retired retained source');
    assert(reloaded.cleanPeakBytes <= reloaded.cleanBudgetBytes);
    for (const body of [coldBytes, warmBytes, reloadedBytes]) assert(target.bytes.equals(body));
    for (const [i, body] of pressureBytes.entries()) assert(pressure[i]!.bytes.equals(body), pressure[i]!.path);
    verifyCounts(snapshot(root), entries, entries.length);
    verifyCatalog(root, entries, entries.length);
    result = { type: 'mounted-cache', outcome: 'reused-and-evicted', groups: readers.length, files: entries.length,
      expandedBytes: bytes, captureMs, providerStartMs, groupOpenMs, firstReadMs, crossGroupHitMs, pressureMs, reloadMs,
      cold: counters(start, cold), warm: counters(cold, warm), pressure: counters(warm, pressured), reloaded: counters(pressured, reloaded) };
  } finally {
    const started = performance.now();
    try { await owner?.drain(context); } finally { store.close(); }
    closeMs = elapsed(started);
  }
  const finalDrain = drainObjects(root);
  verifyCounts(snapshot(root), entries, entries.length);
  emit({ ...result, closeMs, finalDrain });
}

function distribution(raw: number[]) {
  if (raw.length === 1) return { raw, only: raw[0] };
  const values = [...raw].sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return { raw, median: (values[Math.floor((values.length - 1) / 2)]! + values[middle]!) / 2,
    p95: values[Math.ceil(values.length * 0.95) - 1], max: values.at(-1) };
}

export async function runProductionLazyObjectBenchmark(rounds: number): Promise<void> {
  assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Set OMP_CONDUCTOR_LIVE=1 to measure real mounts.');
  await assertWorkspaceAvailable();
  using fixture = contentFixture();
  const source = join(fixture.root, 'seed');
  mkdirSync(source);
  const entries = seed(source, count, sizes);
  emit({ type: 'environment', platform: process.platform, release: release(), architecture: process.arch, cpu: cpus()[0]?.model,
    bun: Bun.version, git: git(source, ['--version']).text(), backend, protocol, mountMode: 'directory', rounds, files: entries.length,
    fileSizes: sizes, expandedBytes: entries.reduce((sum, entry) => sum + entry.bytes.length, 0),
    sourceBytes: entries.reduce((sum, entry) => sum + entry.compressed.length, 0),
    demand: 'Deterministic path prefix; two concurrent mounted groups per file; fresh loose clone and capture each time.',
    storage: 'Both arms retain the same qualified Git bytes in a fresh production capture. Only the pre-materialized arm consumes pinned references via the public async reader before mounting; neither repacks nor edits the source or bypasses eligibility. Both drain to the same WAL boundary before mounts and after close.',
    boundary: 'Total charges real startup, source proof and commits, pre-materialization, object drains, mount/open, demand and close. Clone and independent checks are separate. OS caches are not flushed; providers are fresh. This controls read placement, not startup batching or the cost of packed Git.',
    accounting: { payload: 'Committed retained and object payload bytes, not physical I/O; database/WAL lengths are absolute file snapshots',
      nativeMemory: 'Provider clean, index, dirty, in-flight and SQLite counters are separate; do not add overlapping cache gauges',
      unsupported: ['private process memory', 'physical write bytes', 'physical read bytes'] },
    priorComparison: 'The Windows §16 100% comparison (~773 ms retained vs ~154 ms packed/eager demand) changed Git layout; use the new paired readMs and setup-inclusive totalMs separately.' });
  const all = [];
  for (let round = 1; round <= rounds; round++) {
    const order = round % 2 ? sourceLayouts : [...sourceLayouts].reverse();
    for (const percent of demandLevels) {
      const pair = [];
      for (const layout of order) {
        const root = join(fixture.root, `${round}-${percent}-${layout}`);
        try {
          let row;
          try {
            const start = performance.now();
            prepareClone(root, source);
            row = await sample(root, entries, layout, percent, round, elapsed(start));
          } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
          pair.push(row);
          all.push(row);
          emit(row);
        } catch (error) {
          emit({ type: 'failure', valid: false, layout, percent, round, reason: String(error) });
          throw error;
        }
      }
      const retained = pair.find(row => row.layout === 'loose-retained')!;
      const materialized = pair.find(row => row.layout === 'loose-prematerialized')!;
      assert.equal(retained.head, materialized.head);
      assert.equal(retained.demandedBytes, materialized.demandedBytes);
      emit({ type: 'comparison', round, percent, files: entries.length, valid: true,
        retainedMinusPrematerialized: { readMs: retained.readMs - materialized.readMs, totalMs: retained.totalMs - materialized.totalMs,
          retainedObjectLoads: retained.native.retainedObjectLoads - materialized.native.retainedObjectLoads,
          validatedObjects: retained.native.validatedObjects - materialized.native.validatedObjects,
          validatedObjectBytes: retained.native.validatedObjectBytes - materialized.native.validatedObjectBytes,
          cleanHits: retained.native.cleanHits - materialized.native.cleanHits,
          cleanMisses: retained.native.cleanMisses - materialized.native.cleanMisses,
          sharedObjectWaits: retained.native.sharedObjectWaits - materialized.native.sharedObjectWaits },
        preMaterializeMs: materialized.preMaterializeMs, setupMaterializedBytes: materialized.setupMaterializedBytes,
        readMaterializedBytes: retained.additionalMaterializedBytes });
    }
  }
  for (const percent of demandLevels) for (const layout of sourceLayouts) {
    const samples = all.filter(row => row.percent === percent && row.layout === layout);
    emit({ type: 'summary', layout, consumer: 'mounted-groups', percent, samples: samples.length,
      captureMs: distribution(samples.map(row => row.captureMs)), preMaterializeMs: distribution(samples.map(row => row.preMaterializeMs)),
      readMs: distribution(samples.map(row => row.readMs)), closeMs: distribution(samples.map(row => row.closeMs)),
      finalDrainMs: distribution(samples.map(row => row.finalDrain.totalMs)), totalMs: distribution(samples.map(row => row.totalMs)) });
  }
  const control = join(fixture.root, 'cancellation');
  prepareClone(control, source);
  await cancellationControl(control, entries);
  const cache = join(fixture.root, 'cache');
  mkdirSync(cache);
  await cacheControl(cache, seed(cache, 40, pressureSizes));
}
