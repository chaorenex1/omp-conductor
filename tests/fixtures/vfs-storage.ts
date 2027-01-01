import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { dlopen } from 'bun:ffi';
import { chmodSync, closeSync, constants, existsSync, ftruncateSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, renameSync, statfsSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { captureProject } from '../../src/baseline/baseline-capture.ts';
import type { Baseline } from '../../src/baseline/baseline.ts';
import { openWorkspaceStore } from '../../src/storage/workspace-store.ts';
import { mountWorkspace, type Workspace, type WorkspaceStats } from '../../src/workspace/workspace.ts';
import { processObserver } from '../branch-scaling-observations.ts';
import { control, repository, sandbox } from './git-baseline.ts';
import { artifacts, compactArtifacts } from './git-baseline-storage.ts';
import type { VfsCaseContext } from './vfs-evidence.ts';

const block = 4096;
const windowBytes = 256 * 1024;
const sequenceSeed = 0x6a25e01b;
type ProcessIdentity = { pid: number; identity: string };
type Body = { bytes: number; digest: string };
type Pair = readonly [mounted: string, oracle: string];

export interface StorageFixture {
  folder: string;
  root: string;
  baseline: Baseline;
  teamId: string;
  mount(epoch?: number): Promise<Workspace>;
  identity(workspace: Workspace): ProcessIdentity;
  close(workspace: Workspace): Promise<void>;
  /** Call only after the fixture's exact provider has stopped and its mount was removed. */
  forget(workspace: Workspace): void;
}

export async function withStorageFixture<T>(seed: (root: string) => void | Promise<void>,
  run: (fixture: StorageFixture) => Promise<T>): Promise<T> {
  using folder = sandbox();
  const root = folder.folder();
  await seed(root);
  const store = openWorkspaceStore(root);
  const active = new Set<Workspace>();
  const identities = new Map<Workspace, ProcessIdentity>();
  const failures: unknown[] = [];
  try {
    store.start('Exercise mounted VFS storage');
    const lease = store.claimCoordinator('storage-fixture');
    await captureProject(store, lease);
    const baseline = store.baseline();
    const teamId = store.view().workspace?.nativeScope;
    assert(teamId, 'the captured workspace has no native scope');
    return await run({ folder: folder.dir, root, baseline, teamId,
      async mount(epoch = lease.runEpoch) {
        let identity: ProcessIdentity | undefined;
        const workspace = await mountWorkspace(baseline, epoch, {
          instance: crypto.randomUUID(), teamId, onSpawn: observed => { identity = observed; },
        });
        active.add(workspace);
        assert(identity, 'the provider launch was not observed');
        identities.set(workspace, identity);
        return workspace;
      },
      identity(workspace) {
        const identity = identities.get(workspace);
        assert(identity, 'workspace does not belong to this storage fixture');
        return identity;
      },
      async close(workspace) {
        assert(active.has(workspace), 'workspace is not active in this storage fixture');
        await workspace.close();
        active.delete(workspace);
      },
      forget(workspace) { assert(active.delete(workspace), 'workspace is not active in this storage fixture'); },
    });
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    const results = await Promise.allSettled([...active].map(workspace => workspace.close()));
    for (const result of results) if (result.status === 'rejected') failures.push(result.reason);
    try { store.close(); }
    catch (error) { failures.push(error); }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Storage fixture failed and could not clean up');
  }
}

function pattern(seed: number) {
  let word = seed >>> 0;
  assert(word !== 0, 'pattern seed must be nonzero');
  return () => {
    word ^= word << 13;
    word ^= word >>> 17;
    word ^= word << 5;
    return word >>> 0;
  };
}

/** Generate real non-sparse input and its digest using a single bounded window. */
export async function writePatternFile(path: string, bytes: number, seed: number, chunkBytes = windowBytes): Promise<Body> {
  assert(Number.isSafeInteger(bytes) && bytes >= 0, 'invalid patterned file size');
  assert(Number.isSafeInteger(chunkBytes) && chunkBytes > 0 && chunkBytes <= windowBytes && chunkBytes % 4 === 0,
    'invalid patterned write window');
  const next = pattern(seed);
  const buffer = Buffer.allocUnsafeSlow(Math.min(chunkBytes, Math.max(4, Math.ceil(bytes / 4) * 4)));
  const words = new Uint32Array(buffer.buffer, buffer.byteOffset, buffer.length / 4);
  const hash = createHash('sha256');
  const fd = await open(path, 'wx', 0o644);
  try {
    for (let position = 0; position < bytes;) {
      const length = Math.min(buffer.length, bytes - position);
      for (let i = 0; i < Math.ceil(length / 4); i++) words[i] = next();
      const { bytesWritten } = await fd.write(buffer, 0, length, position);
      assert.equal(bytesWritten, length, `short write to ${path} at ${position}`);
      hash.update(buffer.subarray(0, length));
      position += bytesWritten;
    }
  } finally { await fd.close(); }
  return { bytes, digest: hash.digest('hex') };
}

async function digestHandle(fd: FileHandle): Promise<Body> {
  const buffer = Buffer.allocUnsafe(windowBytes);
  const hash = createHash('sha256');
  let bytes = 0;
  for (;;) {
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, bytes);
    if (!bytesRead) return { bytes, digest: hash.digest('hex') };
    hash.update(buffer.subarray(0, bytesRead));
    bytes += bytesRead;
  }
}

export async function digestFile(path: string): Promise<Body> {
  const fd = await open(path, 'r');
  try { return await digestHandle(fd); }
  finally { await fd.close(); }
}

function sqliteUsage(path: string) {
  const file = statSync(path, { throwIfNoEntry: false });
  if (!file) return { present: false, usedBytes: 0, walBytes: 0, fileBytes: 0 };
  using db = new Database(path, { readonly: true, create: false });
  const pragma = (name: string) => Number(db.query(`PRAGMA ${name}`).values()[0]?.[0]);
  const pageSize = pragma('page_size');
  const pageCount = pragma('page_count');
  const freePages = pragma('freelist_count');
  return { present: true, pageSize, pageCount, freePages, usedBytes: (pageCount - freePages) * pageSize,
    fileBytes: file.size, walBytes: statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0 };
}

export async function storageStats(workspace: Workspace): Promise<WorkspaceStats> {
  assert(workspace.stats, 'mounted provider did not expose native storage statistics');
  return workspace.stats();
}

/** A point sample; native high-water fields, not sums of separate peaks, describe lifetime maxima. */
export async function sampleStorage(fixture: StorageFixture, workspace?: Workspace, externalCaches?: readonly string[]) {
  let live = null;
  if (workspace) {
    const identity = fixture.identity(workspace);
    const status = await workspace.status();
    assert.equal(status.pid, identity.pid);
    using observer = processObserver();
    const processMemory = observer.sample(identity.pid);
    let privateResidentBytes: number | null = null;
    let privateCommitBytes: number | null = null;
    if (process.platform === 'linux') {
      try {
        const rollup = readFileSync(`/proc/${identity.pid}/smaps_rollup`, 'utf8');
        const clean = /^Private_Clean:\s+(\d+) kB$/m.exec(rollup);
        const dirty = /^Private_Dirty:\s+(\d+) kB$/m.exec(rollup);
        if (clean && dirty) privateResidentBytes = (Number(clean[1]) + Number(dirty[1])) * 1024;
      } catch (error) {
        if (!['ENOENT', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    } else if (process.platform === 'win32') {
      const kernel = dlopen('kernel32.dll', {
        OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'u64' },
        K32GetProcessMemoryInfo: { args: ['u64', 'ptr', 'u32'], returns: 'i32' },
        CloseHandle: { args: ['u64'], returns: 'i32' },
      });
      try {
        const handle = kernel.symbols.OpenProcess(0x0410, 0, identity.pid);
        if (handle) try {
          const ex = Buffer.alloc(80); // PROCESS_MEMORY_COUNTERS_EX on Windows x64, ending in PrivateUsage.
          ex.writeUInt32LE(ex.length);
          if (kernel.symbols.K32GetProcessMemoryInfo(handle, ex, ex.length)) privateCommitBytes = Number(ex.readBigUInt64LE(72));
        } finally { kernel.symbols.CloseHandle(handle); }
      } finally { kernel.close(); }
    }
    live = { identity, status, stats: await storageStats(workspace), processMemory, privateResidentBytes, privateCommitBytes,
      systemCacheBytes: null }; // No per-provider system cache total can be attributed by these OS process samples.
  }
  const directory = control(fixture.root);
  return { live, state: sqliteUsage(join(directory, 'state.db')), catalog: sqliteUsage(join(directory, 'objects.db')),
    looseObjects: compactArtifacts(artifacts(join(directory, 'objects'))),
    externalCaches: externalCaches?.map(path => ({ path, ...compactArtifacts(artifacts(path)) })) ?? null };
}

function withFd<T>(path: string, flags: string, run: (fd: number) => T) {
  const fd = openSync(path, flags);
  try { return run(fd); }
  finally { closeSync(fd); }
}

async function matchingBodies(pair: Pair, label: string) {
  const [actual, expected] = await Promise.all(pair.map(digestFile));
  assert.deepEqual(actual, expected, label);
  return { mounted: actual, oracle: expected };
}

function writePair(pair: Pair, options: { flags: string; data: Buffer; at: number | null }) {
  const counts = pair.map(path => withFd(path, options.flags, fd =>
    writeSync(fd, options.data, 0, options.data.length, options.at)));
  assert.deepEqual(counts, [options.data.length, options.data.length], `write counts at ${options.at} (${pair[0]})`);
  return { counts, bytes: options.data.length, offset: options.at, digest: createHash('sha256').update(options.data).digest('hex') };
}

function truncatePair(pair: Pair, size: number) {
  for (const path of pair) withFd(path, 'r+', fd => ftruncateSync(fd, size));
  assert.deepEqual(pair.map(path => statSync(path).size), [size, size], `truncate length ${pair[0]}`);
}

function readRange(pair: Pair, at: number, length: number, zero = false, mountedFd?: number) {
  const actual = Buffer.alloc(length, 0xa5), expected = Buffer.alloc(length, 0xa5);
  const actualCount = mountedFd === undefined ? withFd(pair[0], 'r', fd => readSync(fd, actual, 0, length, at)) :
    readSync(mountedFd, actual, 0, length, at);
  const expectedCount = withFd(pair[1], 'r', fd => readSync(fd, expected, 0, length, at));
  const counts = [actualCount, expectedCount];
  assert.equal(actualCount, expectedCount, `read count at ${at} (${pair[0]})`);
  assert(actual.equals(expected), `range bytes at ${at} (${pair[0]})`);
  if (zero) {
    assert.equal(expectedCount, length, `zero run at ${at} ended early`);
    assert(expected.every(byte => byte === 0), `zero run at ${at} contains non-zero bytes`);
  }
  return { offset: at, length, counts, zero,
    digest: createHash('sha256').update(actual.subarray(0, actualCount)).digest('hex') };
}

function permissionMode(path: string) {
  const mode = statSync(path).mode;
  // Native Windows stats expose the OS writable bit, not POSIX execute bits.
  return process.platform === 'win32' ? mode & (constants.S_IFMT | 0o200) : mode & (constants.S_IFMT | 0o777);
}

function storageMetadata(workspace: Workspace, group: string, names: readonly string[], cwd: string) {
  return workspace.inspect(group, names).then(entries => names.map((name, i) => ({ name, entry: entries[i],
    mtimeNs: statSync(join(cwd, name), { bigint: true }).mtimeNs.toString() })));
}

async function writersDrained(workspace: Workspace, group: string) {
  const deadline = performance.now() + 10_000;
  for (;;) {
    const view = (await workspace.status()).views[group];
    assert(view, `mounted view ${group} is missing`);
    assert(!view.ioFault, `mounted view ${group} recorded ${JSON.stringify(view.ioFault)}`);
    if (!view.writableHandles) return view;
    assert(performance.now() < deadline, `mounted view ${group} retained a writer`);
    await Bun.sleep(10);
  }
}

async function observeRelease(workspace: Workspace, previousBytes = 1) {
  const deadline = performance.now() + 10_000;
  for (;;) {
    const stats = await storageStats(workspace);
    if (stats.temporaryUsedBytes < previousBytes || performance.now() >= deadline) return stats;
    await Bun.sleep(10);
  }
}

function assertPrivateBudgets(start: WorkspaceStats, observed: WorkspaceStats) {
  assert.equal(observed.privateResidentBudgetBytes, start.privateResidentBudgetBytes, 'resident budget changed during the mount');
  assert.equal(observed.privateBufferBudgetBytes, start.privateBufferBudgetBytes, 'buffer budget changed during the mount');
  assert(observed.privateResidentPeakBytes <= observed.privateResidentBudgetBytes,
    `resident private peak ${observed.privateResidentPeakBytes} exceeded budget ${observed.privateResidentBudgetBytes}`);
  assert(observed.privateBufferPeakBytes <= observed.privateBufferBudgetBytes,
    `in-flight private buffer peak ${observed.privateBufferPeakBytes} exceeded budget ${observed.privateBufferBudgetBytes}`);
  assert.equal(observed.privateBufferBytes, 0, 'private buffer reservations remained after writers drained');
}

// A native read delta, not cache advice by itself, proves temporary backing was read.
export function adviseColdRead(fd: number) {
  if (process.platform === 'win32') return 'WinFsp purge-on-cleanup';
  if (process.platform === 'linux') {
    const libc = dlopen('libc.so.6', { posix_fadvise: { args: ['i32', 'i64', 'i64', 'i32'], returns: 'i32' } });
    try { assert.equal(libc.symbols.posix_fadvise(fd, 0n, 0n, 4), 0, 'POSIX_FADV_DONTNEED'); }
    finally { libc.close(); }
    return 'POSIX_FADV_DONTNEED';
  }
  const libc = dlopen('/usr/lib/libSystem.B.dylib', { fcntl: { args: ['i32', 'i32', 'i32'], returns: 'i32' } });
  try { assert.equal(libc.symbols.fcntl(fd, 48, 1), 0, 'F_NOCACHE'); }
  finally { libc.close(); }
  return 'F_NOCACHE';
}

async function mountedVolume(ctx: VfsCaseContext, name: string, root: string) {
  if (process.platform === 'win32') return lstatSync(root, { throwIfNoEntry: false }) ? 'WinFsp directory mount' : undefined;
  if (process.platform === 'linux') {
    for (const line of readFileSync('/proc/self/mountinfo', 'utf8').split('\n')) {
      const [point, filesystem] = line.split(' - ');
      const mount = point!.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, digits: string) => String.fromCharCode(parseInt(digits, 8)));
      if (mount === root) return filesystem?.split(' ')[0];
    }
    return undefined;
  }
  const result = await ctx.run(`${name}-volumes`, ['/sbin/mount']);
  assert.equal(result.exitCode, 0, result.stderr.toString());
  return result.stdout.toString().split(` on ${root} (`)[1]?.split(/[,)]/)[0];
}

async function assertMountEvidence(ctx: VfsCaseContext, fixture: StorageFixture, workspace: Workspace, name: string, cwd: string) {
  const status = await workspace.status();
  assert(Object.values(status.views).some(view => view.cwd === cwd), 'test path is not in the verified provider view');
  assert.notEqual(cwd, fixture.root);
  const expected = process.platform === 'win32' ? 'winfsp' : process.platform === 'linux' ? 'fuse3' : 'macfuse';
  assert.equal(status.backend, expected);
  const volume = await mountedVolume(ctx, name, status.mountRoot);
  const serial = process.platform === 'win32' ? status.rootIdentity.split(':')[1] : undefined;
  if (process.platform === 'win32') assert.match(serial ?? '', /^\d+$/, 'missing verified WinFsp volume serial');
  assert.equal(volume, expected === 'winfsp' ? 'WinFsp directory mount' : expected === 'fuse3' ? 'fuse.omp-workspace' : 'macfuse');
  ctx.record(name, { status, volume, serial, head: fixture.baseline.head, gitBaseline: fixture.baseline.gitBaseline });
  return status;
}

export async function case04(ctx: VfsCaseContext): Promise<void> {
  const gitFile = 'git.bin', restoredFile = 'restored.bin', scratch = 'mixed.scratch';
  const victim = 'swap.scratch', guard = 'guard.scratch', sweep = 'sweep.scratch';
  const inputBytes = 4 * block + 97;
  const victimBytes = 4 * 1024 * 1024;
  const next = pattern(sequenceSeed);
  const gitSeed = next();
  ctx.record('input', { sequenceSeed, gitSeed, inputBytes, victimBytes, block, windowBytes });
  await withStorageFixture(async root => {
    await writePatternFile(join(root, gitFile), inputBytes, gitSeed);
    repository(root, { '.gitignore': '*.scratch\n' });
  }, async fixture => {
    const oracle = join(fixture.folder, 'oracle');
    mkdirSync(oracle);
    const first = await fixture.mount();
    const main = await first.openView('main', 1);
    const origin = await assertMountEvidence(ctx, fixture, first, 'original-mount', main.cwd);
    assert(fixture.baseline.gitBaseline && fixture.baseline.head, 'the input is not backed by the fixed Git commit');
    const pairs = (cwd: string, name: string): Pair => [join(cwd, name), join(oracle, name)];
    const initial = await writePatternFile(join(oracle, gitFile), inputBytes, gitSeed);
    assert.deepEqual(await digestFile(join(main.cwd, gitFile)), initial, 'Git-origin bytes');
    const restoredSeed = next();
    const recoveryPair = pairs(main.cwd, restoredFile);
    const [stored, reference] = await Promise.all(recoveryPair.map(path => writePatternFile(path, inputBytes, restoredSeed)));
    assert.deepEqual(stored, reference);
    if (process.platform !== 'win32') for (const name of [gitFile, restoredFile]) chmodSync(join(oracle, name), 0o644);
    await writersDrained(first, 'main');
    const checkpoint = await first.checkpoint('main');
    assert.equal(checkpoint.changes.find(entry => entry.path === restoredFile)?.object, reference.digest);
    ctx.record('recovery-checkpoint', { checkpoint, git: initial, restored: reference, restoredSeed });
    await fixture.close(first);
    assert.equal(await mountedVolume(ctx, 'original-unmount', origin.mountRoot), undefined, 'initial provider mount survived close');

    const workspace = await fixture.mount(origin.epoch + 1);
    const recovered = await workspace.openView('main', 2, checkpoint.id);
    const pressure = await workspace.openView('pressure', 1);
    const branch = await workspace.openView('incoming', 1);
    const status = await assertMountEvidence(ctx, fixture, workspace, 'reopened-mount', recovered.cwd);
    assert.notEqual(status.instance, origin.instance);
    assert.notEqual(recovered.rootIdentity, main.rootIdentity);
    assert.equal(status.views.main?.seq, checkpoint.seq);
    assert.deepEqual(await digestFile(join(recovered.cwd, restoredFile)), reference, 'cold restored bytes');
    const start = await sampleStorage(fixture, workspace, []);
    ctx.record('storage-start', start);
    const startStats = start.live!.stats;
    assert(startStats.privateResidentBudgetBytes > 0 && startStats.privateBufferBudgetBytes > 0,
      'provider did not declare both private allocation budgets');
    const guardBytes = startStats.privateResidentBudgetBytes + 2 * victimBytes;
    const sweepBytes = victimBytes + 1024 * 1024;
    const space = statfsSync(fixture.folder);
    const availableBytes = Number(space.bavail) * Number(space.bsize);
    ctx.record('pressure-size', { availableBytes, guardBytes, sweepBytes, victimBytes,
      residentBudget: startStats.privateResidentBudgetBytes, bufferBudget: startStats.privateBufferBudgetBytes });
    assert(availableBytes >= 2 * (guardBytes + sweepBytes + victimBytes) + 64 * 1024 * 1024,
      'insufficient free space for the isolated oracle and temporary pool');

    const logs: unknown[] = [];
    const names = [gitFile, restoredFile, scratch];
    const bodyPairs = names.map(name => pairs(recovered.cwd, name));
    logs.push({ action: 'create', file: scratch, ...writePair(bodyPairs[2]!, { flags: 'wx', data: Buffer.alloc(inputBytes, 0x93), at: 0 }) });
    for (let i = 0; i < 24; i++) {
      const index = (i + Math.floor(i / 3)) % names.length;
      const file = names[index]!, pair = bodyPairs[index]!;
      const sample = Buffer.alloc(33 + next() % 128, 1 + next() % 255);
      const edge = (1 + next() % 3) * block;
      const at = edge - (1 + next() % 20);
      logs.push({ action: 'cross-block-write', file, ...writePair(pair, { flags: 'r+', data: sample, at }),
        observed: readRange(pair, at, sample.length) });
      if (i % 3 === 0) {
        const end = statSync(pair[1]).size;
        const change = writePair(pair, { flags: 'a', data: sample, at: null });
        assert.deepEqual(pair.map(path => statSync(path).size), [end + sample.length, end + sample.length]);
        logs.push({ action: 'append', file, ...change, observed: readRange(pair, end, sample.length) });
      } else if (i % 3 === 1) {
        logs.push({ action: 'write-zero', file, ...writePair(pair, { flags: 'r+', data: Buffer.alloc(sample.length), at }),
          observed: readRange(pair, at, sample.length, true) });
      } else {
        const end = statSync(pair[1]).size;
        const hole = 1 + next() % (2 * block);
        logs.push({ action: 'sparse-write', file, ...writePair(pair, { flags: 'r+', data: sample, at: end + hole }),
          zeroRange: readRange(pair, end, hole, true), observed: readRange(pair, end + hole, sample.length) });
      }
    }
    const beforeTruncate = await Promise.all(bodyPairs.map((pair, i) => matchingBodies(pair, `before truncating ${names[i]}`)));
    const zeroRuns: { index: number; cut: number; length: number }[] = [];
    for (const [i, pair] of bodyPairs.entries()) {
      const before = statSync(pair[1]).size;
      const cut = block + 37 + next() % block;
      truncatePair(pair, cut);
      logs.push({ action: 'short-read-after-truncate', file: names[i], ...readRange(pair, cut - 9, 24) });
      truncatePair(pair, before + 2 * block);
      const length = before + 2 * block - cut;
      zeroRuns.push({ index: i, cut, length });
      logs.push({ action: 'truncate-regrow', file: names[i], ...readRange(pair, cut, length, true) });
    }
    const destination = pairs(recovered.cwd, 'replaced.scratch');
    logs.push({ action: 'create-replace-target', ...writePair(destination, { flags: 'wx', data: Buffer.from('old target'), at: 0 }) });
    if (process.platform !== 'win32') for (const path of bodyPairs[2]!) chmodSync(path, 0o755);
    const moved = bodyPairs[2]!;
    const oldIdentity = await workspace.inspect('main', [scratch, 'replaced.scratch']);
    for (const [i, path] of moved.entries()) renameSync(path, destination[i]!);
    assert(moved.every(path => !existsSync(path)), 'rename left the original path visible');
    const movedIdentity = (await workspace.inspect('main', ['replaced.scratch']))[0];
    assert.equal(movedIdentity?.fileId, oldIdentity[0]?.fileId, 'replacement did not retain the source file identity');
    assert.notEqual(movedIdentity?.fileId, oldIdentity[1]?.fileId, 'replacement retained the replaced file identity');
    bodyPairs[2] = destination;
    names[2] = 'replaced.scratch';
    ctx.record('operations', { logs, beforeTruncate, replaced: oldIdentity, moved: movedIdentity });

    const victimPair = pairs(recovered.cwd, victim);
    const victimSeed = next();
    const victimBodies = await Promise.all(victimPair.map(path => writePatternFile(path, victimBytes, victimSeed)));
    assert.deepEqual(victimBodies[0], victimBodies[1]);
    const beforeSeq = (await writersDrained(workspace, 'main')).seq;
    const beforeFiles = await storageMetadata(workspace, 'main', [...names, victim], recovered.cwd);
    const preSpill = await storageStats(workspace);
    ctx.record('spill-before', { stats: preSpill, seq: beforeSeq, files: beforeFiles, victim: victimBodies });
    const guardPair = pairs(pressure.cwd, guard);
    const guardSeed = next();
    const guardBodies = await Promise.all(guardPair.map(path => writePatternFile(path, guardBytes, guardSeed)));
    assert.deepEqual(guardBodies[0], guardBodies[1]);
    const beforeSweep = await storageStats(workspace);
    const sweepPair = pairs(pressure.cwd, sweep);
    const sweepSeed = next();
    // Large writes may bypass resident data; small writes must also exercise eviction of the existing victim.
    const sweepBodies = await Promise.all(sweepPair.map(path => writePatternFile(path, sweepBytes, sweepSeed, block)));
    assert.deepEqual(sweepBodies[0], sweepBodies[1]);
    await writersDrained(workspace, 'pressure');
    const afterSeq = (await writersDrained(workspace, 'main')).seq;
    const spilled = await sampleStorage(fixture, workspace, []);
    const afterSpill = spilled.live!.stats;
    const afterFiles = await storageMetadata(workspace, 'main', [...names, victim], recovered.cwd);
    const liveGuardBytes = statSync(guardPair[0]).size;
    ctx.record('storage-write-peak', { ...spilled, guard: guardBodies, liveGuardBytes, guardSeed, victimSeed, sweep: sweepBodies,
      sweepSeed, writeBytesBeforeSweep: beforeSweep.temporaryWriteBytes, seq: afterSeq, files: afterFiles });
    assert.equal(liveGuardBytes, guardBytes, 'mounted pressure file was not grown to its full non-sparse size');
    assert(liveGuardBytes > afterSpill.privateResidentBudgetBytes &&
      afterSpill.privateResidentPeakBytes >= block && afterSpill.privateBufferPeakBytes >= block &&
      afterSpill.temporaryWriteBytes - beforeSweep.temporaryWriteBytes >= block && afterSpill.temporaryUsedBytes >= block,
      'mounted pressure did not exercise resident bytes, private write reservations, and live spill extents beyond the budget');
    assertPrivateBudgets(startStats, afterSpill);
    assert.equal(afterSeq, beforeSeq, 'spill advanced the untouched main view sequence');
    assert.deepEqual(afterFiles, beforeFiles, 'spill changed file revision, identity, mode, size, or mtime');

    const preRead = await storageStats(workspace);
    const shuffled = Array.from({ length: victimBytes / windowBytes }, (_, i) => i);
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = next() % (i + 1);
      [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
    }
    const reads = withFd(victimPair[0], 'r', fd => ({ cache: adviseColdRead(fd), ranges: shuffled.map(i =>
      readRange(victimPair, i * windowBytes + (next() % block), 2 * block + 43, false, fd)) }));
    const afterRead = await storageStats(workspace);
    ctx.record('swapped-random-read', { ...reads, before: preRead.temporaryReadBytes, after: afterRead.temporaryReadBytes });
    assert(afterRead.temporaryReadBytes > preRead.temporaryReadBytes, 'mounted random reads did not actually read from temporary backing');
    const full = await Promise.all([...bodyPairs, victimPair, guardPair, sweepPair]
      .map(pair => matchingBodies(pair, `full body ${pair[0]}`)));
    const modes = bodyPairs.map(pair => pair.map(permissionMode));
    for (const [i, mode] of modes.entries()) assert.equal(mode[0], mode[1], `mode mismatch for ${names[i]}`);
    assert.deepEqual(afterFiles.slice(0, 3).map(file => file.entry?.mode),
      bodyPairs.map(pair => statSync(pair[1]).mode & 0o111 && process.platform !== 'win32' ? 0o100755 : 0o100644));
    const random = bodyPairs.flatMap((pair, i) => Array.from({ length: 7 }, () => ({ file: names[i],
      ...readRange(pair, next() % (statSync(pair[1]).size + block), 10 + next() % (2 * block)) })));
    const zero = zeroRuns.map(({ index, cut, length }) => ({ file: names[index], ...readRange(bodyPairs[index]!, cut, length, true) }));
    ctx.record('storage-stable', { ...await sampleStorage(fixture, workspace, []), full, modes, random, zero });

    // Leave a recycled interior extent while the pressure branch still owns later extents.
    const beforeDelete = await storageStats(workspace);
    for (const path of victimPair) unlinkSync(path);
    assert(victimPair.every(path => !existsSync(path)), 'deleted victim still exists');
    const afterDelete = await observeRelease(workspace, beforeDelete.temporaryUsedBytes);
    ctx.record('victim-deletion', { before: beforeDelete, after: afterDelete });
    assert(afterDelete.temporaryUsedBytes < beforeDelete.temporaryUsedBytes && afterDelete.temporaryFreeBytes > 0,
      'deleting the victim did not release a live temporary extent');
    // The mainline switch only needs to pin the old ordinary file, not the temporary exercise files.
    for (const path of bodyPairs[2]!) unlinkSync(path);

    const incomingPair: Pair = [join(branch.cwd, gitFile), join(oracle, 'incoming-oracle.bin')];
    // The incoming branch begins at Git HEAD; truncate it before applying the independent payload.
    writePair(incomingPair, { flags: 'w', data: Buffer.alloc(block + 97, 0x28), at: 0 });
    const oldPair = bodyPairs[0]!;
    const old = await open(oldPair[0], 'r');
    const oldReference = await digestFile(oldPair[1]);
    try {
      await writersDrained(workspace, 'incoming');
      await writersDrained(workspace, 'main');
      const [incoming, current] = [await workspace.checkpoint('incoming'), await workspace.checkpoint('main')];
      assert(workspace.switchView, 'native mainline switch is unavailable');
      const incomingImage = incoming.changes.find(entry => entry.path === gitFile);
      const priorImage = current.changes.find(entry => entry.path === gitFile);
      assert(incomingImage?.object && priorImage?.object && incomingImage.object !== priorImage.object);
      const switched = await workspace.switchView('main', 2, current.seq,
        [...current.changes.filter(entry => entry.path !== gitFile), { ...incomingImage, fileId: priorImage.fileId }]);
      assert(switched.seq > current.seq, 'native mainline switch did not advance');
      const newRoot = (await workspace.status()).views.main;
      assert.equal(newRoot?.rootIdentity, recovered.rootIdentity, 'switch replaced the mounted root');
      const retained = await digestHandle(old);
      assert.deepEqual(retained, oldReference, 'reader opened before switch lost the old body');
      const later = await matchingBodies([oldPair[0], incomingPair[1]], 'new reader did not see the switched body');
      assert.notDeepEqual(later.mounted, retained);
      ctx.record('mainline-switch', { current: current.seq, switched: switched.seq, before: oldReference, retained, later });
    } finally { await old.close(); }

    const recycledPair = pairs(pressure.cwd, victim);
    let freed = await storageStats(workspace);
    for (let round = 0; round < 3; round++) {
      const replacementSeed = next();
      const prefix = victimBytes - block;
      await Promise.all(recycledPair.map(path => writePatternFile(path, prefix, replacementSeed)));
      const edge = writePair(recycledPair, { flags: 'r+', data: Buffer.from([0x84 + round]), at: victimBytes + 19 });
      truncatePair(recycledPair, victimBytes + 2 * block);
      await writersDrained(workspace, 'pressure');
      const reused = await storageStats(workspace);
      const zero = [readRange(recycledPair, prefix, victimBytes + 19 - prefix, true),
        readRange(recycledPair, victimBytes + 20, 2 * block - 20, true)];
      const body = await matchingBodies(recycledPair, 'reused temporary space differs from the ordinary file');
      for (const path of recycledPair) unlinkSync(path);
      assert(recycledPair.every(path => !existsSync(path)), 'deleted recycled file still exists');
      const released = await observeRelease(workspace, reused.temporaryUsedBytes);
      ctx.record(`reuse-${round + 1}`, { freed, reused, released, replacementSeed, edge, zero, body });
      assert(reused.temporaryReusedBytes > freed.temporaryReusedBytes, 'rebuild did not write into recycled temporary extents');
      assert(released.temporaryUsedBytes < reused.temporaryUsedBytes, 'deleting the rebuilt file did not release a live extent');
      freed = released;
    }
    for (const path of [...guardPair, ...sweepPair]) unlinkSync(path);
    await writersDrained(workspace, 'main');
    await writersDrained(workspace, 'pressure');
    await observeRelease(workspace);
    const released = await sampleStorage(fixture, workspace, []);
    ctx.record('storage-last-release', released);
    const finalStats = released.live!.stats;
    assert.equal(finalStats.temporaryUsedBytes, 0, 'temporary content remained live after the last reference');
    assertPrivateBudgets(startStats, finalStats);
    await fixture.close(workspace);
    const mount = await mountedVolume(ctx, 'last-unmount', status.mountRoot);
    ctx.record('storage-after-unmount', { ...await sampleStorage(fixture, undefined, []), mount: mount ?? null,
      closedProvider: fixture.identity(workspace) });
    assert.equal(mount, undefined, 'native mount survived normal close');
  });
}
