// OMP_CONDUCTOR_LIVE=1 bun tests/restore-read-benchmark.ts [both|local|isolated] [256,2048,20000] [rounds=1]
import { strict as assert } from 'node:assert';
import { readFileSync, readdirSync, statSync, writeSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { backend, enabled, protocol, target } from '../bin/workspace-component.mjs';
import type { BaseEntry, Baseline } from '../src/baseline/baseline.ts';
import { directoryMode, executableMode, fileMode } from '../src/baseline/baseline-files.ts';
import { git } from '../src/baseline/baseline-git.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { createPlanGroup } from '../src/planning/plan.ts';
import { withContentWriter } from '../src/storage/content-objects.ts';
import { processStopped } from '../src/storage/process-identity.ts';
import { openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { ledger, readLedger, recordCheckpoint, recoverGroup, verifyRoot, type DurableCheckpoint } from '../src/workspace/checkpoints.ts';
import { assertWorkspaceAvailable, stoppedWorkspaceTail, type Workspace, type WorkspaceMappingProof,
  type WorkspaceStats } from '../src/workspace/workspace.ts';
import { contentBaseline, contentBytes, contentCatalog, contentCatalogPath, contentDigest, contentFixture } from './content-interoperability-fixture.ts';
import { databasePath, inspectSqlite } from './scan-background-fixture.ts';

type Mode = 'local' | 'isolated';
type Workload = 'first-read' | 'first-traversal';
type Image = { files: (BaseEntry & { object: string })[]; dirs: BaseEntry[]; entries: BaseEntry[] };
type MountedRoot = { cwd: string; rootIdentity: string };
type Traversal = { dirs: string[]; files: Map<string, Buffer> };
type Fault = 'catalog-digest-mismatch' | 'catalog-content-missing';
type Timings = { readyMs: number; nativeOpenMs: number; nativeInstallProofMs: number; consumerMs: number; closeMs: number };
const group = 'RestoreProof';
const context = { getAsyncJobSnapshot: () => null } as unknown as ExtensionContext;
const perDirectory = 128;
const bodySize = 128;
const body = (i: number) => contentBytes(bodySize, 12345 + i);
const filePath = (i: number) => `part-${Math.floor(i / perDirectory)}/file-${i}.bin`;
const keep = { path: 'keep.txt', bytes: Buffer.from('unchanged baseline\n') };
const removed = { path: 'removed.txt', bytes: Buffer.from('removed only in the view\n') };
const emit = (row: unknown) => writeSync(1, `${JSON.stringify(row)}\n`);
const elapsed = (since: number) => performance.now() - since;

function prepareChanges(root: string, count: number): Image {
  const files: Image['files'] = [];
  const dirs: BaseEntry[] = [];
  withContentWriter(root, put => {
    for (let i = 0; i < count; i++) {
      if (i % perDirectory === 0) dirs.push({ path: `part-${dirs.length}`, object: null, size: 0, mode: directoryMode });
      const bytes = body(i);
      const entry = { path: filePath(i), object: contentDigest(bytes), size: bytes.length, mode: i % 2 ? executableMode : fileMode };
      put({ object: entry.object, size: entry.size, bytes });
      files.push(entry);
    }
  });
  return { files, dirs, entries: [...dirs, ...files, { path: removed.path, object: null, mode: 0, size: 0 }] };
}

function confirmed(store: WorkspaceStore) {
  const point = store.read((board, db) => readLedger(board, db, group)?.state.checkpoint);
  assert(point && point.seq > 0 && point.changes.length > 0, 'Expected a nonempty SQLite-confirmed native checkpoint');
  return point;
}

function assertImage(point: DurableCheckpoint, image: Image) {
  const actual = new Map(point.changes.map(entry => [entry.path, entry]));
  assert.equal(actual.size, image.entries.length, 'Prior checkpoint changed-path population');
  for (const { path, object, size, mode } of image.entries) {
    const entry = actual.get(path);
    assert(entry && entry.object === object && entry.size === size && entry.mode === mode, `Prior checkpoint mismatch at ${path}`);
  }
}

function traverse(cwd: string) {
  const dirs: string[] = [];
  const files = new Map<string, Buffer>();
  function visit(prefix: string) {
    for (const entry of readdirSync(prefix ? join(cwd, prefix) : cwd, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        dirs.push(path);
        visit(path);
      } else if (entry.isFile()) {
        files.set(path, readFileSync(join(cwd, path)));
      } else {
        throw new Error(`Unexpected mounted entry type at ${path}`);
      }
    }
  }
  visit('');
  return { dirs, files };
}

function verifyTraversal(cwd: string, { dirs, files }: Traversal, image: Image) {
  assert.deepEqual(dirs.sort(), image.dirs.map(dir => dir.path).sort(), 'Mounted directories');
  assert.equal(files.size, image.files.length + 1, 'Mounted file population');
  for (const [i, { path, mode }] of image.files.entries()) {
    assert(files.get(path)?.equals(body(i)), `Mounted fixture bytes at ${path}`);
    // WinFsp reports Windows file attributes, not POSIX execute permissions.
    if (process.platform !== 'win32') assert.equal(statSync(join(cwd, path)).mode & 0o111, mode & 0o111, path);
  }
  assert(files.get(keep.path)?.equals(keep.bytes), 'Unchanged baseline bytes');
  assert(!files.has(removed.path), 'The deleted file reappeared');
  return { verifiedFiles: files.size, verifiedDirectories: dirs.length, verifiedDeletes: 1,
    mountedBytes: image.files.length * bodySize + keep.bytes.length };
}

function databaseFileBytes(root: string) {
  const objects = contentCatalogPath(root);
  const state = databasePath(root);
  const bytes = (path: string) => statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  return { state: bytes(state), stateWal: bytes(`${state}-wal`), objects: bytes(objects), objectsWal: bytes(`${objects}-wal`) };
}

async function withProvider<T>(root: string, mode: Mode, session: string,
  run: (store: WorkspaceStore, lease: WorkspaceLease, provider: Workspace) => Promise<T>, baseline?: Baseline) {
  const store = openWorkspaceStore(root, mode);
  let owner: WorkspaceOwner | undefined;
  let value: T;
  let closeMs = 0;
  try {
    if (baseline) store.start('Mounted restore read benchmark');
    const lease = store.claimCoordinator(session);
    assert.equal(store.view().workspace?.mode, mode);
    if (baseline) {
      store.setBaseline(baseline, lease);
      store.mutate(board => { createPlanGroup(board, group).state = 'active'; }, lease);
    }
    owner = new WorkspaceOwner(store, root, lease, 'RestoreBenchmark', 'Main');
    value = await run(store, lease, await owner.ensureProvider());
  } finally {
    const closeStart = performance.now();
    try { await owner?.drain(context); }
    finally { store.close(); }
    closeMs = elapsed(closeStart);
  }
  return { value, closeMs };
}

async function recoverMeasured(store: WorkspaceStore, provider: Workspace, restartStart: number) {
  const open = provider.openView;
  let openRequests = 0;
  let nativeOpenMs = 0;
  let opened: (MountedRoot & { proof?: WorkspaceMappingProof }) | undefined;
  provider.openView = async (...args) => {
    openRequests++;
    const start = performance.now();
    opened = await open.apply(provider, args);
    nativeOpenMs = elapsed(start);
    return opened;
  };
  try {
    const view = await recoverGroup(store, provider, group);
    const readyMs = elapsed(restartStart);
    assert.equal(openRequests, 1, 'The default restore did not issue exactly one native open');
    assert(opened?.proof, 'The default restore did not return a native mapping attestation');
    assert.deepEqual(view, { cwd: opened.cwd, rootIdentity: opened.rootIdentity });
    return { view, proof: opened.proof, readyMs, nativeOpenMs };
  } finally { provider.openView = open; }
}

function stats(provider: Workspace) {
  assert(provider.stats, 'The live provider must expose measurement counters');
  return provider.stats();
}

function assertReadyCounters(atReady: WorkspaceStats) {
  assert(atReady.mappingAttestationNs > 0, 'No native installation proof was measured');
  assert.equal(atReady.validatedObjects, 0, 'The new provider validated file bodies before readiness');
  assert.equal(atReady.validatedObjectBytes, 0, 'The new provider hashed file payload bytes before readiness');
}

async function measuredRefusal(operation: () => Promise<unknown>, code: string) {
  const start = performance.now();
  const result = await operation().catch((error: unknown) => error);
  const detectedMs = elapsed(start);
  assert(result instanceof Error && 'code' in result && result.code === code, `Expected ${code}: ${String(result)}`);
  return detectedMs;
}

async function defaultSample(root: string, mode: Mode, round: number, workload: Workload, prior: DurableCheckpoint,
  retired: MountedRoot, image: Image, testRetired: boolean) {
  const restartStart = performance.now();
  return withProvider(root, mode, `restart-${round}-${workload}`, async (store, lease, provider) => {
    const { view, proof, readyMs, nativeOpenMs } = await recoverMeasured(store, provider, restartStart);
    // Reading cumulative counters issues a metadata-only RPC, not an access to a consumer path.
    const atReady = await stats(provider);
    const start = performance.now();
    const access = workload === 'first-read' ? readFileSync(join(view.cwd, image.files[0]!.path)) : traverse(view.cwd);
    const consumerMs = elapsed(start);
    const afterAccess = await stats(provider);
    assertReadyCounters(atReady);
    assert.equal(afterAccess.mappingAttestationNs, atReady.mappingAttestationNs, 'Consumer access repeated the installation proof');
    const validatedObjects = afterAccess.validatedObjects - atReady.validatedObjects;
    const validatedObjectBytes = afterAccess.validatedObjectBytes - atReady.validatedObjectBytes;
    const oracleStart = performance.now();
    const firstRead = Buffer.isBuffer(access);
    if (firstRead) assert(access.equals(body(0)), 'First consumer read did not match the exact fixture bytes');
    const fullImage = verifyTraversal(view.cwd, firstRead ? traverse(view.cwd) : access, image);
    const consumed = firstRead ? { verifiedFiles: 1, mountedBytes: access.length } : fullImage;
    assert(validatedObjects >= consumed.verifiedFiles && validatedObjectBytes >= consumed.mountedBytes,
      'Consumer access returned bytes without the expected native payload validation');

    const status = await provider.status();
    const live = status.views[group];
    assert(live && !live.ioFault && live.writableHandles === 0, 'The confirmed mount is unhealthy');
    assert(status.instance === proof.instance && status.epoch === proof.epoch && status.mountRoot === proof.mountRoot &&
      status.rootIdentity === proof.mountIdentity && proof.group === group && live.cwd === view.cwd &&
      live.rootIdentity === proof.rootIdentity && live.rootIdentity === view.rootIdentity &&
      live.generation === proof.generation && live.seq === proof.seq, 'The mapping proof was not bound to the active mount and sequence');
    assert.equal(live.proof, undefined, 'The installed proof remained active after confirmation');
    assert.deepEqual(live.reservation, { token: proof.token, released: { seq: proof.seq, checkpointId: proof.checkpointId } },
      'Readiness did not release the exact confirmed native reservation');
    assert.notEqual(view.rootIdentity, retired.rootIdentity, 'Reused a retired root identity');
    assert.equal(proof.epoch, lease.runEpoch);
    assert(proof.epoch > prior.epoch && proof.generation > prior.generation, 'Not a successor restore generation');
    const { state } = store.read((board, db) => readLedger(board, db, group))!;
    const point = state.checkpoint!;
    assert(state.restoreProgress?.phase === 'confirmed' && !state.restoreIntent, 'Restore was not durably confirmed at readiness');
    assert.deepEqual(state.restoreReceipt, { key: contentDigest(Buffer.from(proof.token)), checkpoint: { id: prior.id, seq: prior.seq } });
    assert.equal(proof.checkpointId, prior.id);
    assertImage(point, image);
    assert(isDeepStrictEqual(point, { ...prior, generation: proof.generation, epoch: proof.epoch }),
      'Restore changed the previously confirmed checkpoint or revision bindings');
    const oracleMs = elapsed(oracleStart);
    const retiredRootControl = testRetired ? await measuredRefusal(() =>
      verifyRoot(provider, group, lease.runEpoch, { ...live, ...retired, instance: proof.instance }), 'STALE_WORKSPACE')
      .then(retiredRootRejectMs => ({ retiredRootRejectMs }), (error: unknown) => ({ error })) : undefined;
    return { view, timings: { readyMs, nativeOpenMs, nativeInstallProofMs: atReady.mappingAttestationNs / 1e6, consumerMs },
      atReady, afterAccess, consumerValidation: { validatedObjects, validatedObjectBytes }, ...consumed, fullImage, oracleMs,
      retiredRootControl, epoch: lease.runEpoch, generation: proof.generation, databaseBeforeClose: databaseFileBytes(root) };
  });
}

async function faultReader(root: string, mode: Mode, index: number, checkpointId: string, fault: Fault) {
  const restartStart = performance.now();
  const store = openWorkspaceStore(root, mode);
  try {
    const lease = store.claimCoordinator('fault-reader');
    const owner = new WorkspaceOwner(store, root, lease, 'RestoreBenchmark', 'Main');
    const provider = await owner.ensureProvider();
    const registered = store.view().workspace!.provider;
    assert(registered?.state === 'mounted' && registered.pid && registered.identity);
    emit({ pid: registered.pid, identity: registered.identity });
    const { view, proof, readyMs } = await recoverMeasured(store, provider, restartStart);
    const atReady = await stats(provider);
    assertReadyCounters(atReady);
    const path = filePath(index);
    const file = join(view.cwd, path);
    let failure: unknown;
    const start = performance.now();
    try { readFileSync(file); }
    catch (error) { failure = error; }
    const firstReadErrorMs = elapsed(start);
    assert(failure instanceof Error && 'code' in failure, 'Faulted payload returned bytes instead of rejecting the first read');
    const { ioFault } = (await provider.status()).views[group]!;
    const point = confirmed(store);
    const expected = point.changes.find(entry => entry.path === path);
    assert(ioFault && expected && ioFault.operation === 'read' && ioFault.fileId === expected.fileId &&
      ioFault.offset === '0' && ioFault.length > 0 && ioFault.status !== 0, 'The failure was not bound to the corrupt file read');
    assert(point.id === checkpointId && point.id === proof.checkpointId && point.seq === proof.seq,
      'The corrupt access changed the confirmed checkpoint');
    const afterRead = await stats(provider);
    const validatedObjects = afterRead.validatedObjects - atReady.validatedObjects;
    const validatedObjectBytes = afterRead.validatedObjectBytes - atReady.validatedObjectBytes;
    if (fault === 'catalog-content-missing') {
      assert.equal(validatedObjects, 0, 'A missing object must not produce a body hash');
      assert.equal(validatedObjectBytes, 0, 'A missing object must not produce validated bytes');
    } else {
      assert(validatedObjects > 0 && validatedObjectBytes >= expected.size, 'Digest mismatch was not exposed by body validation');
    }
    emit({ readyDespiteCorruptionMs: readyMs, firstReadErrorMs, errno: failure.code, fault: { path, ...ioFault },
      checkpointUnchanged: true, failedReadValidation: { validatedObjects, validatedObjectBytes } });
  } finally { store.close(); }
}

async function corruptionControl(mode: Mode, fault: Fault) {
  using fixture = contentFixture();
  const { root } = fixture;
  const { prior, image } = await prepareFixture(root, mode, 2);
  const index = image.files.length - 1;
  const entry = image.files[index]!;
  {
    using db = contentCatalog(root);
    const row = db.query<{ body: Uint8Array }, [string]>('SELECT body FROM content_objects WHERE digest=? AND kind=1').get(entry.object);
    assert(row && body(index).equals(row.body), 'Fault injection did not start from the expected object');
    if (fault === 'catalog-content-missing') {
      assert.equal(db.run('DELETE FROM content_objects WHERE digest=? AND kind=1', [entry.object]).changes, 1);
    } else {
      const wrong = Buffer.from(row.body);
      wrong[0] ^= 0xff;
      assert.equal(db.run('UPDATE content_objects SET body=? WHERE digest=? AND kind=1', [wrong, entry.object]).changes, 1);
    }
  }
  // A faulted mount cannot earn a clean shutdown receipt. End its control
  // pipe in an isolated process, and wait for the registered provider to exit.
  const child = Bun.spawn([process.execPath, import.meta.path, '--fault-reader', root, mode, String(index), prior.id, fault], {
    stdout: 'pipe', stderr: 'pipe', windowsHide: true, signal: AbortSignal.timeout(30_000),
  });
  const [exit, text, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const [registration, sample] = text.trim().split('\n');
  if (registration) {
    const { pid, identity } = JSON.parse(registration) as { pid: number; identity: string };
    const deadline = performance.now() + 5_000;
    while (!processStopped(pid, identity)) {
      assert(performance.now() < deadline, 'The isolated fault-probe provider did not exit after its control pipe closed');
      await Bun.sleep(10);
    }
  }
  assert.equal(exit, 0, stderr);
  assert(sample, 'No fault exposure sample was returned');
  emit({ type: 'negative-control', scenario: fault, mode, changedFiles: image.files.length, outcome: 'refused-read',
    cleanup: 'isolated-provider-exited', ...JSON.parse(sample) });
}

async function prepareFixture(root: string, mode: Mode, count: number) {
  const baseline = contentBaseline(root, new Map([[keep.path, keep.bytes], [removed.path, removed.bytes]]));
  const staged = git(root, ['ls-files', '--stage']).text();
  const image = prepareChanges(root, count);
  const original = await withProvider(root, mode, 'prepare', async (store, lease, provider) => {
    const view = await recoverGroup(store, provider, group);
    const current = (await provider.status()).views[group]!;
    assert.equal(current.writableHandles, 0);
    const checkpoint = await provider.switchView!(group, current.generation, current.seq, image.entries);
    assert.equal(checkpoint.seq, current.seq + 1);
    const prior = ledger(store, group, tx => recordCheckpoint(tx, checkpoint, true, []), lease);
    assertImage(prior, image);
    assert(readFileSync(join(view.cwd, image.files[0]!.path)).equals(body(0)), 'Prior mounted bytes were not installed');
    return { prior, view };
  }, baseline);
  return { baseline, staged, image, ...original.value, originalCloseMs: original.closeMs };
}

async function unconfirmedTailControl(mode: Mode) {
  using fixture = contentFixture();
  const { root } = fixture;
  const { baseline, prior, image } = await prepareFixture(root, mode, 2);
  const advanced = await withProvider(root, mode, 'native-only-advance', async (store, _lease, provider) => {
    const tail = stoppedWorkspaceTail(root, baseline.tree, group)!;
    const generation = tail.generation + 1;
    // Deliberately bypass ledger confirmation to create the native-only tail, not to measure restore.
    const view = await provider.openView(group, generation, prior.id);
    const [first, other] = image.files;
    const changes = image.entries.map(entry => entry.path === first!.path ? { ...entry, object: other!.object } : entry);
    const native = await provider.switchView!(group, generation, prior.seq, changes);
    assert(native.id !== prior.id && native.seq === prior.seq + 1 && confirmed(store).id === prior.id);
    assert(readFileSync(join(view.cwd, first!.path)).equals(body(1)), 'The native-only checkpoint did not install the changed bytes');
    return native;
  });
  const tail = stoppedWorkspaceTail(root, baseline.tree, group)!;
  assert(tail.id === advanced.value.id && tail.seq === advanced.value.seq && !tail.dirty);
  const rejected = await withProvider(root, mode, 'unconfirmed-tail', async (store, _lease, provider) => {
    const unconfirmedTailRejectMs = await measuredRefusal(() => recoverGroup(store, provider, group), 'UNCONFIRMED_TAIL');
    assert.equal((await provider.status()).views[group], undefined, 'Unconfirmed tail installed a view');
    assert.deepEqual(stoppedWorkspaceTail(root, baseline.tree, group), tail, 'Rejected recovery changed the native tail');
    assert.equal(confirmed(store).id, prior.id);
    return unconfirmedTailRejectMs;
  });
  emit({ type: 'negative-control', scenario: 'native-only-tail', mode, changedFiles: 2, outcome: 'refused-open',
    nativeTailUnchanged: true, checkpointUnchanged: true, unconfirmedTailRejectMs: rejected.value });
}

function distribution(raw: number[]) {
  if (raw.length === 1) return { raw, only: raw[0] };
  const values = [...raw].sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return { raw, median: (values[Math.floor((values.length - 1) / 2)]! + values[middle]!) / 2,
    p95: values[Math.ceil(values.length * 0.95) - 1], max: values.at(-1) };
}

async function run(mode: Mode, count: number, rounds: number, negative: boolean) {
  using fixture = contentFixture();
  const { root } = fixture;
  const { baseline, staged, image, prior, view, originalCloseMs } = await prepareFixture(root, mode, count);
  emit({ type: 'fixture', mode, changedFiles: count, baselineDiskFiles: 2, changedDirectories: image.dirs.length,
    checkpointId: prior.id, checkpointSequence: prior.seq, originalCloseMs });
  const samples: Record<Workload, Timings[]> = { 'first-read': [], 'first-traversal': [] };
  function failControl(scenario: string, changedFiles: number, error: unknown): never {
    emit({ type: 'failure', valid: false, phase: 'negative-control', scenario, mode, changedFiles, reason: String(error) });
    throw error;
  }
  let retired = view;
  for (let round = 1; round <= rounds; round++) {
    const order: Workload[] = round % 2 ? ['first-read', 'first-traversal'] : ['first-traversal', 'first-read'];
    for (const workload of order) {
      const checkRetired = negative && round === 1 && workload === 'first-read';
      const sample = await defaultSample(root, mode, round, workload, prior, retired, image, checkRetired).catch((error: unknown) => {
        emit({ type: 'failure', valid: false, mode, changedFiles: count, workload, round, reason: String(error) });
        throw error;
      });
      const { view: mounted, timings, retiredRootControl, ...result } = sample.value;
      retired = mounted;
      samples[workload].push({ ...timings, closeMs: sample.closeMs });
      const { consumerMs, ...startup } = timings;
      emit({ type: 'sample', scenario: 'production-default', mode, changedFiles: count, workload, round, valid: true, ...startup,
        [workload === 'first-read' ? 'firstReadMs' : 'firstTraversalMs']: consumerMs, ...result, closeMs: sample.closeMs,
        databaseAfterClose: databaseFileBytes(root) });
      if (retiredRootControl) {
        if ('error' in retiredRootControl) failControl('retired-root', count, retiredRootControl.error);
        emit({ type: 'negative-control', scenario: 'retired-root', mode, changedFiles: count, outcome: 'refused-stale-root',
          retiredRootRejectMs: retiredRootControl.retiredRootRejectMs });
      }
    }
  }
  try {
    assert.deepEqual(readdirSync(root).filter(name => name !== '.git' && name !== '.omp').sort(), [keep.path, removed.path]);
    assert(readFileSync(join(root, keep.path)).equals(keep.bytes));
    assert(readFileSync(join(root, removed.path)).equals(removed.bytes));
    assert.equal(git(root, ['rev-parse', 'HEAD']).text(), baseline.head, 'The fixture Git HEAD changed');
    assert.equal(git(root, ['ls-files', '--stage']).text(), staged, 'The fixture Git index changed');
    using db = contentCatalog(root);
    assert.deepEqual(db.query('PRAGMA integrity_check').values(), [['ok']]);
    assert.deepEqual(inspectSqlite(root, db => db.query('PRAGMA integrity_check').values()), [['ok']]);
  } catch (error) {
    emit({ type: 'failure', valid: false, mode, changedFiles: count, phase: 'fixture-validation', reason: String(error) });
    throw error;
  }
  if (negative) {
    await unconfirmedTailControl(mode).catch((error: unknown) => failControl('native-only-tail', 2, error));
    for (const fault of ['catalog-digest-mismatch', 'catalog-content-missing'] as const) {
      await corruptionControl(mode, fault).catch((error: unknown) => failControl(fault, 2, error));
    }
  }
  for (const workload of ['first-read', 'first-traversal'] as const) {
    const rows = samples[workload];
    emit({ type: 'summary', scenario: 'production-default', mode, changedFiles: count, workload, samples: rows.length,
      readyMs: distribution(rows.map(row => row.readyMs)),
      nativeOpenMs: distribution(rows.map(row => row.nativeOpenMs)),
      nativeInstallProofMs: distribution(rows.map(row => row.nativeInstallProofMs)),
      closeMs: distribution(rows.map(row => row.closeMs)),
      [workload === 'first-read' ? 'firstReadMs' : 'firstTraversalMs']: distribution(rows.map(row => row.consumerMs)) });
  }
  emit({ type: 'correctness', mode, changedFiles: count, originalWorktreeUnchanged: true,
    priorCheckpointId: prior.id, controlAndObjectIntegrity: 'ok', testedNegativeControls: negative });
}

function integer(text: string, min: number, max: number) {
  const value = Number(text);
  assert(/^\d+$/.test(text) && Number.isSafeInteger(value) && value >= min && value <= max, `Expected integer ${min}–${max}: ${text}`);
  return value;
}

assert(enabled && backend, `No supported shared workspace provider for ${target}.`);
assert.equal(process.env.OMP_CONDUCTOR_LIVE, '1', 'Set OMP_CONDUCTOR_LIVE=1 to use real mounts.');
const [, , selection = 'both', sizes = '256,2048,20000', repetitions = '1', index, checkpointId, fault] = process.argv;
if (selection === '--fault-reader') {
  assert((repetitions === 'local' || repetitions === 'isolated') && index && checkpointId &&
    (fault === 'catalog-digest-mismatch' || fault === 'catalog-content-missing'));
  try {
    await faultReader(sizes, repetitions, integer(index, 1, 19_999), checkpointId, fault);
    process.exit(0);
  } catch (error) {
    writeSync(2, `${error instanceof Error ? error.stack : error}\n`);
    process.exit(1);
  }
}
assert(process.argv.length <= 5 && (selection === 'both' || selection === 'local' || selection === 'isolated'),
  'Usage: bun tests/restore-read-benchmark.ts [both|local|isolated] [files,...] [rounds]');
const counts = sizes.split(',').map(text => integer(text, 2, 20000));
assert.equal(new Set(counts).size, counts.length, 'Use distinct sizes');
const rounds = integer(repetitions, 1, 10);
const modes: Mode[] = selection === 'both' ? ['local', 'isolated'] : [selection];
await assertWorkspaceAvailable();
emit({ type: 'environment', scenario: 'production-default', os: process.platform, release: release(), arch: process.arch, backend, protocol,
  bun: Bun.version, cpu: cpus()[0]?.model, logicalCpus: cpus().length, memoryBytes: totalmem(), counts, rounds, modes,
  readyScope: 'Store/lease/provider startup through confirmed recoverGroup; no benchmark sweep or read before readiness.',
  openScope: 'Host wall time of the native open RPC; includes the independently timed native installation proof, not additive.',
  proofScope: 'Native measurement of the installed mapping projection and digest, not a scan of file bodies.',
  accessScope: 'First file read and entire recursive list-and-read on separate fresh providers, without flushing OS caches. Both validate the full mounted image after access counters and before measuring production close.',
  accounting: { database: 'Absolute database/WAL file sizes only', nativeMemory: 'Provider counters, reported separately by category',
    unsupported: ['private process memory', 'physical write bytes', 'physical read bytes'] },
  faultScope: 'Elapsed rejection time excludes fault setup. Completed samples are emitted immediately; a nonzero exit invalidates the run even when it contains completed samples.',
  modesScope: 'Real control-store launch modes; does not measure OMP task isolation startup.',
  prototypeEvidence: 'The .specs/workspace-performance/results/*/restore.jsonl inline/deferred samples used eager native validation with a relocated mounted sweep.' });
const smallest = Math.min(...counts);
for (const mode of modes) for (const count of counts) await run(mode, count, rounds, count === smallest);
