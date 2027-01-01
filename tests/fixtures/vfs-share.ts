import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, statfsSync } from 'node:fs';
import { chmod, mkdir, open, unlink, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { processOwnerState } from '../../src/storage/process-identity.ts';
import { assertStoppedWorkspaceCheckpoint, mountWorkspace, nativeWorkspaceGroup, stoppedWorkspaceTail,
  type Workspace, type WorkspaceCheckpoint, type WorkspaceFileObservation, type WorkspaceStats, type WorkspaceStatus } from '../../src/workspace/workspace.ts';
import { objectInventory } from './git-baseline-storage.ts';
import { gitText, repository } from './git-baseline.ts';
import { evidenceError, type VfsCaseContext } from './vfs-evidence.ts';
import { duringSampling, observe, processMeter, timed, type ProcessOwner } from './vfs-measure.ts';
import { assertBudget } from './vfs-scale.ts';
import { adviseColdRead, digestFile, sampleStorage, storageStats, withStorageFixture, writePatternFile,
  type StorageFixture } from './vfs-storage.ts';

const block = 4096;
const window = 256 * 1024;
const narrowWindow = 64 * 1024;
const settleMs = 15_000;
const generation = 1;
const main = 'share-main';
const a = 'share-a';
const b = 'share-b';
const groups = [main, a, b];
const tracked = 'retained.tmp'; // Tracked before the ignore rule is applied to new files.
const trackedSource = 'committed source\n';
const ordinary = 'tracked edit while both dependency writers are open\n';

type Body = { bytes: number; digest: string };
type Sample = { group: string; name: string; bytes: number; seed: number; chunk: number };
type Input = Sample & { path: string; oracle: string; body: Body };
type Settled = { status: WorkspaceStatus; stats: WorkspaceStats };

function key(input: Sample) { return `${input.group}-${input.name}`; }

async function input(fixture: StorageFixture, cwd: string, sample: Sample): Promise<Input> {
  const oracle = join(fixture.folder, 'oracle', key(sample));
  const body = await writePatternFile(oracle, sample.bytes, sample.seed, 12 * block);
  if (process.platform !== 'win32') await chmod(oracle, 0o644);
  assert.deepEqual(await digestFile(oracle), body, `Physical oracle ${oracle}`);
  return { ...sample, body, oracle, path: join(cwd, sample.name) };
}

function inventory(inputs: readonly Input[]) {
  const bodies = new Map(inputs.map(({ body }) => [`${body.bytes}:${body.digest}`, body.bytes]));
  const logical = inputs.reduce((sum, file) => sum + file.body.bytes, 0);
  const unique = [...bodies.values()].reduce((sum, bytes) => sum + bytes, 0);
  return { logical, unique, files: inputs.length, bodies: bodies.size, duplicateLogicalBytes: logical - unique };
}

async function readHandle(fd: FileHandle): Promise<Body> {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(window);
  let bytes = 0;
  for (;;) {
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, bytes);
    if (!bytesRead) return { bytes, digest: hash.digest('hex') };
    hash.update(buffer.subarray(0, bytesRead));
    bytes += bytesRead;
  }
}

async function verify(input: Input, expected = input.body) {
  const fd = await open(input.path, 'r');
  try {
    const cacheAdvice = adviseColdRead(fd.fd);
    const body = await readHandle(fd);
    assert.deepEqual(body, expected, `Readback of ${key(input)}`);
    return { file: key(input), body, cacheAdvice };
  } finally { await fd.close(); }
}

async function metadata(provider: Workspace, input: Input) {
  const [file] = await provider.inspect(input.group, [input.name]);
  assert(file && file.size === input.bytes && file.basename === input.name, `Missing or wrong-sized ${key(input)}`);
  return file;
}

async function writeInput(input: Input, target: FileHandle, firstAccepted?: () => Promise<void>) {
  const source = await open(input.oracle, 'r');
  const buffer = Buffer.allocUnsafe(Math.min(input.chunk, input.bytes));
  const hash = createHash('sha256');
  const start = performance.now();
  let calls = 0;
  let firstAckMs = 0;
  try {
    for (let offset = 0; offset < input.bytes;) {
      const count = Math.min(buffer.length, input.bytes - offset);
      const { bytesRead } = await source.read(buffer, 0, count, offset);
      assert.equal(bytesRead, count, `Short oracle read of ${key(input)} at ${offset}`);
      const { bytesWritten } = await target.write(buffer, 0, count, offset);
      assert.equal(bytesWritten, count, `Short mounted write to ${key(input)} at ${offset}`);
      hash.update(buffer.subarray(0, count));
      offset += count;
      if (++calls === 1) {
        firstAckMs = performance.now();
        if (firstAccepted) await firstAccepted();
      }
    }
    const body = { bytes: input.bytes, digest: hash.digest('hex') };
    assert.deepEqual(body, input.body, `Acknowledged write bytes of ${key(input)}`);
    return { file: key(input), chunk: input.chunk, calls, body, startedMs: start, firstAckMs, endedMs: performance.now() };
  } finally { await source.close(); }
}

async function singleWrite(file: Input) {
  const fd = await open(file.path, 'wx', 0o644);
  try { return await writeInput(file, fd); }
  finally { await fd.close(); }
}

async function together<T>(jobs: Promise<T>[]) {
  return (await Promise.allSettled(jobs)).map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

function assertPayload(stats: WorkspaceStats, bytes: number) {
  assert.equal(stats.privatePayloadBytes, bytes, 'Wrong actual retained payload');
  assert.equal(stats.privateResidentBytes + stats.temporaryUsedBytes, bytes, 'Resident and pool live bytes do not reconcile');
  assert.equal(stats.budget.current.byClass.privatePayload.usedBytes, stats.privateResidentBytes,
    'Resident payload does not reconcile with its simultaneous budget charge');
}

function assertPoolLayout(stats: WorkspaceStats) {
  assert.equal(stats.temporaryPendingBytes, 0);
  assert.equal(stats.temporaryPendingExtents, 0);
  assert.equal(stats.temporaryFileBytes, stats.temporaryUsedBytes + stats.temporaryFreeBytes,
    'Quiescent pool length does not reconcile with its live and free space');
}

function assertUnique(stats: WorkspaceStats, bytes: number | bigint, bodies: number) {
  assert.equal(BigInt(stats.dedupUniqueBytes), BigInt(bytes), 'Wrong retained unique logical length');
  assert.equal(stats.dedupUniqueBodies, bodies, 'Wrong retained unique body count');
  assert.equal(stats.dedupIndexEntries, bodies, 'Weak entries and retained unique bodies disagree');
}

async function viewStatus(provider: Workspace, names: readonly string[]) {
  const status = await provider.status();
  for (const name of names) {
    const view = status.views[name];
    assert(view, `Missing native view ${name}`);
    assert.equal(view.ioFault, undefined, `Unexpected recorded I/O failure in ${name}`);
    assert(!view.checkpoint.uncertain, `Uncertain checkpoint in ${name}`);
  }
  return status;
}

async function settled(provider: Workspace, names: readonly string[], baseline?: WorkspaceStats,
  accept?: (stats: WorkspaceStats) => boolean, label = 'sharing, projection and reservations did not settle'): Promise<Settled> {
  let last: unknown;
  return observe(label, async () => {
    const status = await viewStatus(provider, names);
    const stats = await storageStats(provider);
    last = { status, stats };
    if (names.some(name => {
      const view = status.views[name]!;
      return view.writableHandles || view.checkpoint.dirty || view.checkpoint.seq !== view.seq;
    })) return;
    const { current, queuedRequests } = stats.budget;
    // The ledger and allocator counters are sampled separately; let an observed close finish before comparing them.
    if (current.pinnedBytes || current.reservedBytes || queuedRequests || stats.privateBufferBytes || stats.dedupPending || stats.dedupInFlight ||
        stats.temporaryPendingBytes || stats.temporaryPendingExtents ||
        current.byClass.privatePayload.usedBytes !== stats.privateResidentBytes ||
        stats.privateResidentBytes + stats.temporaryUsedBytes !== stats.privatePayloadBytes ||
        (baseline && current.completionBytes !== baseline.budget.current.completionBytes) || (accept && !accept(stats))) return;
    assertBudget(stats, baseline?.budget.limitBytes ?? stats.budget.limitBytes);
    return { status, stats };
  }, settleMs).catch(cause => { throw new Error(`${label}: ${JSON.stringify(last)}`, { cause }); });
}

function emptySharing(stats: WorkspaceStats, baseline: WorkspaceStats) {
  return stats.privatePayloadBytes === baseline.privatePayloadBytes && stats.privateResidentBytes === baseline.privateResidentBytes &&
    stats.temporaryUsedBytes === baseline.temporaryUsedBytes && stats.temporaryLiveExtents === baseline.temporaryLiveExtents &&
    stats.temporaryFileBytes === baseline.temporaryFileBytes && stats.temporaryFreeExtents === baseline.temporaryFreeExtents &&
    stats.temporaryFreeBytes === baseline.temporaryFreeBytes && stats.dedupIndexEntries === baseline.dedupIndexEntries &&
    stats.dedupIndexBytes === baseline.dedupIndexBytes && stats.dedupUniqueBodies === baseline.dedupUniqueBodies &&
    BigInt(stats.dedupUniqueBytes) === BigInt(baseline.dedupUniqueBytes);
}

function absent(path: string) {
  assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, `Unexpected visible path: ${path}`);
}

async function receipt(provider: Workspace, group: string) {
  const point = await provider.checkpoint(group);
  assert.match(point.id, /^[a-f0-9]{64}$/);
  const expected = group === main ? [{ path: tracked, size: Buffer.byteLength(ordinary),
    object: createHash('sha256').update(ordinary).digest('hex') }] : [];
  assert.deepEqual(point.changes.map(({ path, size, object }) => ({ path, size, object })), expected);
  assert(point.revisions.every(row => group === main && row.path === tracked), 'An ignored path entered the checkpoint namespace');
  return point;
}

function offlineReceipt(fixture: StorageFixture, group: string, point: WorkspaceCheckpoint) {
  const nativeGroup = nativeWorkspaceGroup(group, fixture.teamId);
  const tail = stoppedWorkspaceTail(fixture.root, fixture.baseline.tree, nativeGroup);
  assert(tail && !tail.dirty && tail.id === point.id && tail.seq === point.seq && tail.generation === generation,
    `Wrong stopped checkpoint for ${group}`);
  assertStoppedWorkspaceCheckpoint(fixture.root, fixture.baseline.tree, nativeGroup, tail);
  return tail;
}

async function retired(owner: ProcessOwner, mount: string) {
  const stopped = await observe(`The exact provider ${owner.pid} did not exit`, () =>
    processOwnerState(owner.pid, owner.identity) === 'stopped' ? 'stopped' : undefined, settleMs);
  absent(mount);
  return { owner, stopped, mount };
}

function mode(path: string) {
  return lstatSync(path).mode & 0o777;
}

async function accessMode(path: string, expected: number) {
  const observed = mode(path);
  assert.equal(observed, expected, `Wrong permissions on ${path}`);
  const writable = (expected & 0o200) !== 0;
  // Request a new write-capable handle without writing or truncating the shared body.
  let fd: FileHandle;
  try { fd = await open(path, 'r+'); }
  catch (error) {
    if (writable || !(error instanceof Error) || !('code' in error) || (error.code !== 'EACCES' && error.code !== 'EPERM')) throw error;
    return { mode: observed, writeOpen: 'denied', code: error.code };
  }
  await fd.close();
  assert(writable, `An r+ open succeeded on read-only ${path}`);
  return { mode: observed, writeOpen: 'granted' };
}

async function whileReadOnly<T>(path: string, inspect: () => Promise<T>) {
  await chmod(path, 0o444);
  try { return await inspect(); }
  finally { await chmod(path, 0o644); }
}

export async function case13(ctx: VfsCaseContext) {
  await withStorageFixture(root => repository(root, { '.gitignore': '*.tmp\n', [tracked]: trackedSource }), async fixture => {
    await mkdir(join(fixture.folder, 'oracle'));
    const provider = await fixture.mount();
    const owner = fixture.identity(provider);
    using meter = processMeter();
    const start = performance.now();
    const processSample = (details: boolean) => ({ elapsedMs: performance.now() - start,
      provider: meter.sample(owner.pid, { identity: owner.identity, details }), host: meter.sample(process.pid, { details }),
      systemCache: details ? meter.systemCache() : null });
    const opened = new Map<string, { cwd: string; rootIdentity: string }>();
    for (const name of groups) opened.set(name, await provider.openView(name, generation));
    const cwd = (group: string) => opened.get(group)!.cwd;
    const initial = await settled(provider, groups);
    const baseline = initial.stats;
    assert.equal(initial.status.pid, owner.pid);
    assert.equal(initial.status.backend, process.platform === 'win32' ? 'winfsp' : process.platform === 'linux' ? 'fuse3' : 'macfuse');
    assert.equal(new Set([...opened.values()].map(view => view.rootIdentity)).size, groups.length);
    for (const [name, view] of opened) {
      assert.equal(initial.status.views[name]?.cwd, view.cwd);
      assert.equal(initial.status.views[name]?.rootIdentity, view.rootIdentity);
      assert.equal(initial.status.views[name]?.generation, generation);
      assert.notEqual(view.cwd, fixture.root);
    }
    assertPayload(baseline, 0);
    assertUnique(baseline, 0, 0);
    const small = 2 * window;
    assert(small * 2 < baseline.privateResidentBudgetBytes, 'Small pair must fit completely in the private resident budget');
    const large = Math.ceil(baseline.privateResidentBudgetBytes / window) * window + 4 * window;
    const available = statfsSync(fixture.folder);
    const availableBytes = Number(available.bsize) * Number(available.bavail);
    assert(availableBytes >= 16 * large + 64 * 1024 * 1024, 'Insufficient disposable volume space for the bounded sharing workload');
    const mounted = statfsSync(cwd(a));
    const head = gitText(fixture.root, 'rev-parse', 'HEAD');
    const gitStatus = gitText(fixture.root, 'status', '--porcelain');
    ctx.record('initial', { ...initial, owner, teamId: fixture.teamId, baseline: fixture.baseline.tree, head, gitStatus,
      volume: { type: available.type, blockBytes: available.bsize, availableBytes, mountedType: mounted.type },
      storage: await sampleStorage(fixture, undefined, []), process: processSample(true), block, large, small });
    const build = (group: string, name: string, bytes: number, seed: number, chunk: number) =>
      input(fixture, cwd(group), { group, name, bytes, seed, chunk });
    const littleA = await build(a, 'small-a.tmp', small, 0x511a, window);
    const littleB = await build(b, 'small-b.tmp', small, 0x511a, narrowWindow);
    const bigA = await build(a, 'large-a.tmp', large, 0xc042, window);
    const bigB = await build(b, 'large-b.tmp', large, 0xc042, narrowWindow);
    const differentA = await build(a, 'same-name.tmp', small, 0x5141, window);
    const differentB = await build(b, 'same-name.tmp', small, 0x5142, narrowWindow);
    const inputs = [littleA, littleB, bigA, bigB, differentA, differentB];
    assert.deepEqual(littleA.body, littleB.body);
    assert.deepEqual(bigA.body, bigB.body);
    assert.notEqual(differentA.body.digest, differentB.body.digest);
    const manifest = inventory(inputs);
    assert.equal(manifest.bodies, 4);
    ctx.record('independent-manifest', { inputs, manifest });
    const active: unknown[] = [];
    const beforeSharing = new Map<Input, WorkspaceFileObservation>();
    const runBatch = async (files: Input[], label: string, prior: WorkspaceStats, during?: () => Promise<unknown>) => {
      const handles = new Map<Input, FileHandle>();
      const writersAtLeast = (name: string) => files.filter(file => file.group === name).length;
      try {
        await together(files.map(async file => { handles.set(file, await open(file.path, 'wx', 0o644)); }));
        const openViews = await observe('Both branches did not have open write handles', async () => {
          const status = await viewStatus(provider, groups);
          return [a, b].every(name => status.views[name]!.writableHandles >= writersAtLeast(name)) ? status : undefined;
        }, settleMs);
        const allAccepted = Promise.withResolvers<void>();
        void allAccepted.promise.catch(() => {});
        let accepted = 0;
        const firstAccepted = () => {
          if (++accepted === files.length) allAccepted.resolve();
          return allAccepted.promise;
        };
        const writes = await duringSampling(() => together(files.map(async file => {
          try { return await writeInput(file, handles.get(file)!, firstAccepted); }
          catch (error) { allAccepted.reject(error); throw error; }
        })), async () => {
          const stats = await storageStats(provider);
          assertBudget(stats, baseline.budget.limitBytes);
          active.push({ label, stats, process: processSample(false) });
        });
        assert(writes.every(write => write.calls > 1));
        assert(Math.max(...writes.map(write => write.firstAckMs)) <= Math.min(...writes.map(write => write.endedMs)),
          'The independent mounted streams did not all acknowledge writes while the other streams were still active');
        for (const file of files) beforeSharing.set(file, await metadata(provider, file));
        const held = await viewStatus(provider, groups);
        for (const name of [a, b]) assert(held.views[name]!.writableHandles >= writersAtLeast(name));
        const count = inventory(files);
        const live = await storageStats(provider);
        assertPayload(live, prior.privatePayloadBytes + count.logical);
        assertUnique(live, BigInt(prior.dedupUniqueBytes), prior.dedupUniqueBodies);
        assert.equal(live.dedupHits, prior.dedupHits, 'A file with a live writer was shared');
        const progress = await during?.();
        ctx.record(`${label}-writers-held`, { openViews, writes, held, live, count, progress, process: processSample(true),
          metadata: files.map(file => ({ file: key(file), observation: beforeSharing.get(file) })) });
        return { live, held };
      } finally { await together([...handles.values()].map(fd => fd.close())); }
    };

    let denseHeld: { live: WorkspaceStats; held: WorkspaceStatus };
    try {
      const residentHeld = await runBatch([littleA, littleB], 'resident', baseline);
      assert.equal(residentHeld.live.temporaryUsedBytes, 0, 'Small pair unexpectedly required disk backing');
      const resident = await settled(provider, groups, baseline);
      ctx.record('resident-stable', { ...resident, oracle: inventory([littleA, littleB]) });
      for (const name of [a, b]) assert.equal(resident.status.views[name]?.seq, residentHeld.held.views[name]?.seq);
      assertPayload(resident.stats, small);
      assertUnique(resident.stats, small, 1);
      assert.equal(resident.stats.temporaryUsedBytes, 0);
      assert.equal(resident.stats.dedupHits - baseline.dedupHits, 1);
      denseHeld = await runBatch([bigA, bigB, differentA, differentB], 'dense', resident.stats, async () => {
        await writeFile(join(cwd(main), tracked), ordinary);
        const automatic = await observe('Tracked edit did not automatically flush while unrelated writers stayed open', async () => {
          const status = await viewStatus(provider, groups);
          const view = status.views[main]!;
          return !view.writableHandles && !view.checkpoint.dirty && view.checkpoint.seq === view.seq &&
            view.seq > initial.status.views[main]!.seq ? status : undefined;
        }, settleMs);
        for (const name of [a, b]) assert(automatic.views[name]!.writableHandles >= 2);
        return { automatic, receipt: await receipt(provider, main) };
      });
    } finally { ctx.record('write-process-samples', active); }
    const stable = await settled(provider, groups, baseline);
    const after = stable.stats;
    ctx.record('stable', { ...stable, manifest, process: processSample(true), storage: await sampleStorage(fixture, undefined, []),
      concurrentPayloadPeak: after.privatePayloadPeakBytes, retainedPayload: after.privatePayloadBytes,
      stableSavedActualBytes: manifest.logical - after.privatePayloadBytes,
      retainedPayloadOutsideDenseUniqueBytes: after.privatePayloadBytes - manifest.unique,
      hashingBytes: after.dedupHashBytes - baseline.dedupHashBytes, comparisonBytesBothSides: after.dedupCompareBytes - baseline.dedupCompareBytes,
      comparisonWallNsSummed: after.dedupCompareNs - baseline.dedupCompareNs,
      measurementBoundary: 'Logical manifest counts full independently generated bodies. Actual payload counts allocation sizes; pool length/allocation, metadata, and simultaneous budget peak are separate. Process observations are sampled; the system-cache reading is not attributable to this provider.' });
    assertPayload(after, manifest.unique);
    assertUnique(after, manifest.unique, manifest.bodies);
    for (const name of [a, b]) assert.equal(stable.status.views[name]?.seq, denseHeld.held.views[name]?.seq, 'Sharing advanced a logical view sequence');
    assert.equal(denseHeld.live.privatePayloadBytes - after.privatePayloadBytes, large, 'Disk-backed duplicate did not release real payload');
    assert(after.temporaryUsedBytes >= large - after.privateResidentBudgetBytes && after.temporaryWriteBytes > 0);
    assert(after.temporaryAllocatedBytes === null || after.temporaryAllocatedBytes > 0);
    assert(after.privatePayloadPeakBytes >= denseHeld.live.privatePayloadBytes);
    assert(after.dedupIndexBytes > baseline.dedupIndexBytes && after.dedupIndexPeakBytes >= after.dedupIndexBytes);
    assert.equal(after.dedupHits - baseline.dedupHits, 2);
    assert.equal(BigInt(after.dedupMatchedBytes) - BigInt(baseline.dedupMatchedBytes), BigInt(small + large));
    assert(after.dedupCompareBytes >= 2 * (small + large) && after.dedupHashBytes >= manifest.logical);
    assert(after.dedupCompareNs > 0);

    const readback = [];
    for (const file of inputs) {
      assert.deepEqual(await metadata(provider, file), beforeSharing.get(file), `Sharing altered metadata for ${key(file)}`);
      absent(join(fixture.root, file.name));
      readback.push(await verify(file));
    }
    assert.equal(new Set([...beforeSharing.values()].map(file => file.fileId)).size, inputs.length);
    assert((await storageStats(provider)).temporaryReadBytes > after.temporaryReadBytes, 'No observed temporary reads during mounted readback');
    const stableReceipts = await together(groups.map(group => receipt(provider, group)));
    ctx.record('stable-readback', { readback, stableReceipts });

    const windows = process.platform === 'win32';
    const writableMode = windows ? 0o666 : 0o644;
    const ordinaryGitMode = 0o100644;
    const editedGitMode = windows ? ordinaryGitMode : 0o100755;
    const physicalBefore = await accessMode(bigA.oracle, writableMode);
    if (windows) {
      const readOnly = await whileReadOnly(bigA.oracle, () => accessMode(bigA.oracle, 0o444));
      const restored = await accessMode(bigA.oracle, writableMode);
      ctx.record('physical-mode-control', { before: physicalBefore, readOnly, restored });
    }

    // Use the same project, Git baseline and permanent catalog, but a distinct native team scope and process.
    const otherId = crypto.randomUUID();
    let otherOwner!: ProcessOwner;
    const other = await mountWorkspace(fixture.baseline, initial.status.epoch, {
      instance: crypto.randomUUID(), teamId: otherId, onSpawn: identity => { otherOwner = identity; },
    });
    let otherMount: string;
    try {
      const otherView = await other.openView(a, generation);
      const otherStart = await settled(other, [a]);
      otherMount = otherStart.status.mountRoot;
      assert(otherOwner, 'The second provider launch was not observed');
      assert.equal(otherStart.status.pid, otherOwner.pid);
      assert.notEqual(otherId, fixture.teamId);
      assert.notEqual(otherStart.status.pid, owner.pid);
      assert.notEqual(otherStart.status.instance, initial.status.instance);
      assert.notEqual(otherView.rootIdentity, opened.get(a)!.rootIdentity);
      absent(join(otherView.cwd, bigA.name));
      assertPayload(otherStart.stats, 0);
      assertUnique(otherStart.stats, 0, 0);
      const copy = { ...bigA, path: join(otherView.cwd, bigA.name) };
      const written = await singleWrite(copy);
      const otherStable = await settled(other, [a], otherStart.stats);
      assertPayload(otherStable.stats, large);
      assertUnique(otherStable.stats, large, 1);
      assert.equal(otherStable.stats.dedupHits, 0);
      const copyBefore = await metadata(other, copy);
      const observeMode = async (expected: number, gitMode: number) => {
        const mountedA = await accessMode(bigA.path, expected);
        const mountedB = await accessMode(bigB.path, writableMode);
        const physicalB = await accessMode(bigB.oracle, writableMode);
        const separateTeam = await accessMode(copy.path, writableMode);
        const observedA = await metadata(provider, bigA);
        const observedB = await metadata(provider, bigB);
        const observedCopy = await metadata(other, copy);
        assert.equal(observedA.fileId, beforeSharing.get(bigA)!.fileId, 'chmod replaced A instead of changing its metadata');
        assert.equal(observedA.mode, gitMode, 'Unexpected native Git mode on A');
        assert.deepEqual(observedB, beforeSharing.get(bigB), 'A changed B metadata');
        assert.deepEqual(observedCopy, copyBefore, 'A changed another team’s metadata');
        const { stats } = await settled(provider, groups, baseline);
        assertPayload(stats, manifest.unique);
        assertUnique(stats, manifest.unique, manifest.bodies);
        assert.equal(stats.dedupHits, after.dedupHits, 'A permission change resealed shared content');
        return { mountedA, mountedB, physicalB, separateTeam, observedA, observedB, observedCopy, stats };
      };
      const observeMutation = async (expected: number) => {
        const observed = await observeMode(expected, editedGitMode);
        const readA = await verify(bigA);
        const readB = await verify(bigB);
        const readCopy = await verify(copy);
        ctx.record('shared-mode-mutated', { ...observed, readA, readB, readCopy });
        return readCopy;
      };
      ctx.record('shared-mode-before', await observeMode(writableMode, ordinaryGitMode));
      if (!windows) {
        await chmod(bigA.oracle, 0o755);
        const physicalAfter = await accessMode(bigA.oracle, 0o755);
        ctx.record('physical-mode-control', { before: physicalBefore, after: physicalAfter });
        await chmod(bigA.path, 0o755);
      }
      // Win32 exposes the read-only attribute here, not the Git executable bit.
      const proof = windows ? await whileReadOnly(bigA.path, () => observeMutation(0o444)) : await observeMutation(0o755);
      if (windows) ctx.record('shared-mode-restored', await observeMode(writableMode, ordinaryGitMode));
      assertPayload((await storageStats(provider)), manifest.unique);
      ctx.record('independent-team', { team: otherId, owner: otherOwner, otherStart, otherStable, written, proof, receipt: await receipt(other, a) });
    } finally { await other.close(); }
    ctx.record('other-team-closed', await retired(otherOwner, otherMount));

    const old = await open(bigB.path, 'r');
    let physicalOld: FileHandle | undefined;
    let sentinel: Input;
    let withReader: Settled;
    let changedBody: Body;
    try {
      physicalOld = await open(bigB.oracle, 'r');
      const beforeMode = await metadata(provider, bigA);
      assert.equal(beforeMode.mode, editedGitMode);
      const edit = Buffer.allocUnsafe(block);
      const offset = Math.floor(large / (2 * block)) * block;
      for (const path of [bigA.oracle, bigA.path]) {
        const fd = await open(path, 'r+');
        try {
          assert.equal((await fd.read(edit, 0, edit.length, offset)).bytesRead, edit.length);
          for (let index = 0; index < edit.length; index++) edit[index] = edit[index]! ^ 0xff;
          assert.equal((await fd.write(edit, 0, edit.length, offset)).bytesWritten, edit.length);
        } finally { await fd.close(); }
      }
      const cow = await settled(provider, groups, baseline);
      const edited = await metadata(provider, bigA);
      assert.equal(edited.fileId, beforeSharing.get(bigA)!.fileId);
      assert.equal(edited.mode, editedGitMode);
      assert(BigInt(edited.revision) > BigInt(beforeMode.revision));
      const other = await metadata(provider, bigB);
      assert.deepEqual(other, beforeSharing.get(bigB));
      assert.equal(other.mode, ordinaryGitMode);
      assert.equal(mode(bigB.path), writableMode);
      assert.equal(mode(bigB.oracle), writableMode);
      const expectedBlock = Buffer.allocUnsafe(block);
      const visibleBlock = Buffer.allocUnsafe(block);
      assert.equal((await physicalOld.read(expectedBlock, 0, block, offset)).bytesRead, block);
      const reopenedB = await open(bigB.path, 'r');
      try { assert.equal((await reopenedB.read(visibleBlock, 0, block, offset)).bytesRead, block); }
      finally { await reopenedB.close(); }
      assert.deepEqual(visibleBlock, expectedBlock, 'A changed the bytes read from B at the edited offset');
      assert.notDeepEqual(visibleBlock, edit, 'The two groups read the same bytes at the edited offset');
      const otherBlock = { offset, bytes: block, digest: createHash('sha256').update(visibleBlock).digest('hex') };
      changedBody = await digestFile(bigA.oracle);
      assert.notEqual(changedBody.digest, bigA.body.digest);
      assertPayload(cow.stats, manifest.unique + block);
      assertUnique(cow.stats, manifest.unique + large, manifest.bodies + 1);
      ctx.record('copy-on-write', { ...cow, offset, block, beforeMode, edited,
        editedRead: await verify(bigA, changedBody), other, otherBlock, checkpoint: await receipt(provider, a) });

      for (const file of inputs.filter(file => file !== bigB)) {
        await unlink(file.path);
        absent(file.path);
      }
      const beforeSentinel = await settled(provider, groups, baseline,
        stats => stats.privatePayloadBytes === large && stats.dedupUniqueBodies === 1,
        'Deleted sibling files remained referenced after OS Close/FORGET');
      assertPayload(beforeSentinel.stats, large);
      assertUnique(beforeSentinel.stats, large, 1);
      // Read only from the still-open descriptors after unlink, even while new input pressures the temporary pool.
      const unlinkResults = await Promise.allSettled([unlink(bigB.oracle), unlink(bigB.path)]);
      ctx.record('open-reader-unlink-results', unlinkResults.map((result, index) => ({ side: index === 0 ? 'physical' : 'mounted',
        status: result.status, error: result.status === 'rejected' ? evidenceError(result.reason) : null })));
      for (const result of unlinkResults) if (result.status === 'rejected') throw result.reason;
      await observe('An unlinked name stayed visible while its reader was open', async () => {
        const [entry] = await provider.inspect(b, [bigB.name]);
        return entry === null ? true : undefined;
      }, settleMs);
      for (const path of [bigB.oracle, bigB.path]) absent(path);
      const unlinked = await settled(provider, groups, baseline);
      assertPayload(unlinked.stats, large);
      assertUnique(unlinked.stats, large, 1);
      // Occupy the pool tail beyond the original live allocation, even if earlier holes are reused first.
      const sentinelBytes = Math.ceil((unlinked.stats.temporaryFileBytes + baseline.privateResidentBudgetBytes) / window) * window + 2 * window;
      sentinel = await build(main, 'pool-tail.tmp', sentinelBytes, 0xb351, narrowWindow);
      const pressured = await timed(() => singleWrite(sentinel));
      withReader = await settled(provider, groups, baseline);
      assertPoolLayout(withReader.stats);
      assertPayload(withReader.stats, large + sentinelBytes);
      assertUnique(withReader.stats, large + sentinelBytes, 2);
      assert(withReader.stats.temporaryFileBytes > unlinked.stats.temporaryFileBytes,
        'Tail allocation did not extend past the original occupied ranges');
      const cacheAdvice = adviseColdRead(old.fd);
      const beforeOldRead = await storageStats(provider);
      const retained = await readHandle(old);
      const readStats = await storageStats(provider);
      const nativeReadBytesDelta = readStats.temporaryReadBytes - beforeOldRead.temporaryReadBytes;
      ctx.record('old-reader-backing-read', { cacheAdvice, retained, beforeOldRead, readStats, nativeReadBytesDelta });
      assert(nativeReadBytesDelta > 0, 'The unlinked reader digest was not backed by an observed temporary pool read');
      assert.deepEqual(retained, bigB.body);
      assert.deepEqual(await readHandle(physicalOld), retained);
      const [oldStat, physicalStat] = await together([old.stat(), physicalOld.stat()]);
      assert.equal(oldStat.size, physicalStat.size);
      const closeError = await provider.close().then(() => null, error => error as unknown);
      assert(closeError instanceof Error && 'code' in closeError && closeError.code === 'VIEWS_BUSY',
        'An open native reader did not block provider close');
      ctx.record('old-reader-before-release', { beforeSentinel, unlinked, sentinel, pressured, withReader, retained,
        nativeReadBytesDelta, physicalHandleBytes: physicalStat.size, mountedHandleBytes: oldStat.size, closeError: evidenceError(closeError) });
    } finally { await together(physicalOld ? [old.close(), physicalOld.close()] : [old.close()]); }
    const freed = await settled(provider, groups, baseline, stats => stats.privatePayloadBytes === sentinel.bytes &&
      stats.dedupUniqueBodies === 1 && stats.temporaryUsedBytes < withReader.stats.temporaryUsedBytes,
    'Last reader prevented retirement of live temporary extents or weak body');
    assertPoolLayout(freed.stats);
    assertPayload(freed.stats, sentinel.bytes);
    assertUnique(freed.stats, sentinel.bytes, 1);
    assert(freed.stats.dedupIndexBytes < withReader.stats.dedupIndexBytes);
    assert(freed.stats.temporaryLiveExtents < withReader.stats.temporaryLiveExtents);
    assert.equal(freed.stats.temporaryFileBytes, withReader.stats.temporaryFileBytes, 'Sentinel did not keep the pool tail allocated');
    assert(freed.stats.temporaryFreeBytes > withReader.stats.temporaryFreeBytes && freed.stats.temporaryFreeExtents > 0);
    ctx.record('old-reader-closed', { ...freed, process: processSample(true), storage: await sampleStorage(fixture, undefined, []) });

    const replacement = await build(b, bigB.name, bigB.bytes, 0x955e, 8 * block);
    assert.notEqual(replacement.body.digest, bigB.body.digest);
    const rewrite = await timed(() => singleWrite(replacement));
    const reused = await settled(provider, groups, baseline);
    assertPoolLayout(reused.stats);
    const reusedBytes = reused.stats.temporaryReusedBytes - freed.stats.temporaryReusedBytes;
    const freeBytesConsumed = freed.stats.temporaryFreeBytes - reused.stats.temporaryFreeBytes;
    const fileGrowth = reused.stats.temporaryFileBytes - freed.stats.temporaryFileBytes;
    const liveGrowth = reused.stats.temporaryUsedBytes - freed.stats.temporaryUsedBytes;
    // Even if every old hole was consumed first, the rest must come from the last reader's release.
    const minimumReaderFreedBytesReused = freeBytesConsumed - withReader.stats.temporaryFreeBytes;
    assert.equal(liveGrowth, fileGrowth + freeBytesConsumed);
    assert(liveGrowth > 0 && fileGrowth >= 0 && reusedBytes >= freeBytesConsumed && minimumReaderFreedBytesReused > 0,
      `Rewrite did not prove reuse of reader-freed ranges: ${JSON.stringify({
        freeBytesConsumed, freeBytesBeforeClose: withReader.stats.temporaryFreeBytes, reusedBytes, fileGrowth, liveGrowth,
      })}`);
    assertPayload(reused.stats, sentinel.bytes + large);
    assertUnique(reused.stats, sentinel.bytes + large, 2);
    assert.equal(reused.stats.dedupHits, freed.stats.dedupHits, 'Novel replacement unexpectedly counted as a sharing hit');
    const newIdentity = await metadata(provider, replacement);
    assert.notEqual(newIdentity.fileId, beforeSharing.get(bigB)!.fileId);
    ctx.record('equal-size-distinct-reuse', { ...reused, rewrite, reusedBytes, freeBytesConsumed, minimumReaderFreedBytesReused,
      fileGrowth, liveGrowth, replacement: await verify(replacement), sentinel: await verify(sentinel), newIdentity });

    for (const file of [replacement, sentinel]) {
      await unlink(file.path);
      absent(file.path);
    }
    const released = await settled(provider, groups, baseline, stats => emptySharing(stats, baseline),
      'Last linked body, weak index metadata or pool extents did not return to baseline');
    ctx.record('last-reference-released', { ...released, process: processSample(true), storage: await sampleStorage(fixture, undefined, []) });

    const witness = await build(a, 'restart-witness.tmp', small, 0x511a, 7 * block);
    const witnessWrite = await singleWrite(witness);
    const warm = await settled(provider, groups, baseline);
    assertPayload(warm.stats, small);
    assertUnique(warm.stats, small, 1);
    assert.equal(warm.stats.dedupHits, released.stats.dedupHits, 'A new write matched a body whose last reference had already retired');
    const receipts = await together(groups.map(group => receipt(provider, group)));
    const catalog = objectInventory(fixture.root);
    const ignoredDigests = new Set([...inputs, replacement, sentinel, witness].map(file => file.body.digest).concat(changedBody.digest));
    assert([catalog.cas, catalog.sources, catalog.retained].every(rows => rows.every(row => !ignoredDigests.has(row.digest))),
      'An ignored sample entered the permanent content catalog');
    assert.equal(gitText(fixture.root, 'status', '--porcelain'), gitStatus);
    assert.equal(gitText(fixture.root, 'rev-parse', 'HEAD'), head);
    assert.deepEqual(await digestFile(join(fixture.root, tracked)), { bytes: Buffer.byteLength(trackedSource),
      digest: createHash('sha256').update(trackedSource).digest('hex') });
    ctx.record('warm-restart-input', { ...warm, witnessWrite, witness: await verify(witness), receipts, catalog });
    await fixture.close(provider);
    const stopped = await retired(owner, initial.status.mountRoot);
    assert.equal(processSample(true).provider, null);
    ctx.record('unloaded', { ...stopped, process: processSample(true), storage: await sampleStorage(fixture, undefined, []),
      receipts: groups.map((group, i) => ({ group, tail: offlineReceipt(fixture, group, receipts[i]!) })) });

    const cold = await fixture.mount(initial.status.epoch + 1);
    const coldMain = await cold.openView(main, generation + 1, receipts[0]!.id);
    const coldA = await cold.openView(a, generation + 1, receipts[1]!.id);
    const coldB = await cold.openView(b, generation + 1, receipts[2]!.id);
    const coldStart = await settled(cold, groups);
    assert.notEqual(coldStart.status.instance, initial.status.instance);
    assert.notEqual(coldA.rootIdentity, opened.get(a)!.rootIdentity);
    assert.equal(coldStart.status.epoch, initial.status.epoch + 1);
    assertPayload(coldStart.stats, 0);
    assertUnique(coldStart.stats, 0, 0);
    assert.equal(coldStart.stats.dedupHits, 0);
    for (const file of [...inputs, witness]) absent(join(file.group === a ? coldA.cwd : coldB.cwd, file.name));
    absent(join(coldMain.cwd, sentinel.name));
    const restoredTracked = await digestFile(join(coldMain.cwd, tracked));
    assert.deepEqual(restoredTracked, { bytes: Buffer.byteLength(ordinary), digest: createHash('sha256').update(ordinary).digest('hex') });
    const coldFile = { ...witness, path: join(coldA.cwd, witness.name) };
    const coldWrite = await singleWrite(coldFile);
    const coldStable = await settled(cold, groups, coldStart.stats);
    assertPayload(coldStable.stats, small);
    assertUnique(coldStable.stats, small, 1);
    assert.equal(coldStable.stats.dedupHits, 0, 'First new write after restart borrowed the retired index');
    ctx.record('cold-restart', { coldStart, coldStable, coldWrite, restoredTracked, coldRead: await verify(coldFile),
      checkpoint: await receipt(cold, main) });
    await fixture.close(cold);
    ctx.record('cold-unloaded', { ...await retired(fixture.identity(cold), coldStart.status.mountRoot),
      storage: await sampleStorage(fixture, undefined, []) });
  });
}
