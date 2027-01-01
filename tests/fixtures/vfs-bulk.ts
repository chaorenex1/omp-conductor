import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readlinkSync, realpathSync, statfsSync, statSync } from 'node:fs';
import { lstat, mkdir, open, opendir, readFile, readdir, rmdir, unlink, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { dlopen, toArrayBuffer } from 'bun:ffi';
import { worktreeCapabilities } from '../../src/publication/worktree-capabilities.ts';
import { processOwnerState } from '../../src/storage/process-identity.ts';
import { assertStoppedWorkspaceCheckpoint, nativeWorkspaceGroup, stoppedWorkspaceTail, workspaceBackend,
  type Workspace, type WorkspaceCheckpoint, type WorkspaceStats } from '../../src/workspace/workspace.ts';
import { checkout, requireOutside } from '../team-acceptance-install.ts';
import { objectInventory } from './git-baseline-storage.ts';
import { control, gitText, repository, sandbox, withEnvironment } from './git-baseline.ts';
import { evidenceError, type VfsCaseContext } from './vfs-evidence.ts';
import { duringSampling, observe, processMeter, timed, type ProcessSample, type SystemCacheSample } from './vfs-measure.ts';
import { assertBudget, writeUniqueFile } from './vfs-scale.ts';
import { adviseColdRead, sampleStorage, storageStats, withStorageFixture } from './vfs-storage.ts';

const MiB = 1024 ** 2;
const bodyBytes = 256 * MiB;
const bodyWindow = 256 * 1024;
const bodySegments = bodyBytes / 4;
const minimumFree = 1024 * MiB;
const reserveFloor = 512 * MiB;
const minimumFreeInodes = 8192;
const streamId = 18256;
const rangeSeed = 0x1a184f27;
const shardCount = 32;
const filesPerShard = 128;
const tinyFiles = shardCount * filesPerShard;
const concurrency = 4;
const writeWaveFiles = 8;
const progressFiles = 512;
const inspectBatch = 128;
const nativeBlockBytes = 4096;
const body = 'bulk-body-256m-a18.tmp';
const deps = 'bulk-dependencies-4096-a18';
const source = 'source.ts';
const incoming = 'incoming.ts';
const original = 'export const value = 0;\n';
const edited = 'export const value = 18;\n';
const accepted = 'export const value = 180;\n';
const main = 'bulk-main';
const peer = 'bulk-peer';
const settleMs = 60_000;
const sampleIntervalMs = 500;
const progressIntervalMs = 10_000;
const watchdogHeadroomMs = 23 * 60_000;
const observedPoolName = /^\.omp-vfs-pool-[a-f0-9]{32}$/;
const journalName = /^[a-f0-9]{64}\.(checkpoint|receipt|tail)$/;

type VolumeSample = { path: string; fsMagic: number; blockBytes: number; availableBytes: number; freeBytes: number; freeInodes: number | null };
function freeSpace(path: string): VolumeSample {
  const { type, bsize, bavail, bfree, ffree, files } = statfsSync(path);
  return { path, fsMagic: type, blockBytes: bsize, availableBytes: bsize * bavail, freeBytes: bsize * bfree,
    freeInodes: files > 0 && ffree >= 0 ? ffree : null };
}

function assertPreflightSpace({ path, availableBytes, freeInodes }: VolumeSample) {
  assert(availableBytes >= minimumFree, `T-A18 requires ${minimumFree} user-available bytes on ${path}`);
  assert(freeInodes === null || freeInodes >= minimumFreeInodes, `T-A18 requires ${minimumFreeInodes} free inodes on ${path}`);
}

function windowsPoolRoots() {
  const shell = dlopen('shell32.dll', { SHGetKnownFolderPath: { args: ['ptr', 'u32', 'ptr', 'ptr'], returns: 'i32' } });
  try {
    const ole = dlopen('ole32.dll', { CoTaskMemFree: { args: ['ptr'], returns: 'void' } });
    try {
      const kernel = dlopen('kernel32.dll', { lstrlenW: { args: ['ptr'], returns: 'i32' } });
      try {
        // GUID {F1B32785-6FBA-4FCF-9D55-7B8E7F157091} in Win32 memory order.
        const localAppData = Buffer.from('8527b3f1ba6fcf4f9d557b8e7f157091', 'hex');
        const result = Buffer.alloc(8);
        assert.equal(shell.symbols.SHGetKnownFolderPath(localAppData, 0x4000, null, result), 0,
          'Could not resolve native FOLDERID_LocalAppData');
        const address = result.readBigUInt64LE();
        assert(address);
        try {
          const length = kernel.symbols.lstrlenW(address);
          assert(length > 0 && length < 32768, 'Invalid Windows pool parent path length');
          const profile = realpathSync.native(Buffer.from(toArrayBuffer(Number(address), 0, 2 * length)).toString('utf16le'));
          return [join(profile, 'Temp'), profile].filter(path => lstatSync(path, { throwIfNoEntry: false })?.isDirectory());
        } finally { ole.symbols.CoTaskMemFree(address); }
      } finally { kernel.close(); }
    } finally { ole.close(); }
  } finally { shell.close(); }
}

function windowsPoolEntries(roots: readonly string[]) {
  return roots.flatMap(root => readdirSync(root).filter(name => observedPoolName.test(name)).map(name => join(root, name)));
}

function linuxPools(pid: number, path: string) {
  const proc = `/proc/${pid}/fd`;
  const device = statSync(path).dev;
  return readdirSync(proc).flatMap(fd => {
    const descriptor = join(proc, fd);
    try {
      const target = readlinkSync(descriptor);
      if (!target.startsWith(`${path}${sep}`) || !target.endsWith(' (deleted)')) return [];
      const info = statSync(descriptor);
      if (!info.isFile() || !info.size) return [];
      assert.equal(info.dev, device, 'The anonymous pool is not on the preflight volume');
      assert.equal(info.nlink, 0, 'An anonymous POSIX pool retained a directory link');
      return [{ fd, target, device, inode: info.ino, links: info.nlink, logicalBytes: info.size, allocatedBytes: info.blocks * 512 }];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  });
}

function expectDisk(path: string) {
  const measured = worktreeCapabilities(path);
  const filesystem = measured.volume?.fileSystem.toLowerCase();
  assert(measured.volume && !measured.issue, `No verified backing volume for ${path}: ${JSON.stringify(measured.issue)}`);
  if (process.platform === 'win32') assert.equal(filesystem, 'ntfs', `T-A18 requires local NTFS: ${path}`);
  if (process.platform === 'linux') assert.equal(filesystem, 'ext4', `T-A18 requires ext4, not tmpfs: ${path}`);
  if (process.platform === 'darwin') assert(['apfs', 'hfs'].includes(filesystem ?? ''), `T-A18 requires APFS or HFS+: ${path}`);
  return { path, volume: measured.volume, sample: freeSpace(path) };
}

function absent(path: string) {
  assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, `Unpublished fixture path is visible: ${path}`);
}

function sha(value: string | Uint8Array) { return createHash('sha256').update(value).digest('hex'); }

function ranges() {
  let word = rangeSeed;
  const next = () => {
    word ^= word << 13;
    word ^= word >>> 17;
    word ^= word << 5;
    return word >>> 0;
  };
  const fixed = [0, nativeBlockBytes - 17, 64 * 1024 - 17, bodyWindow - 17, bodySegments - 17, 2 * bodySegments - 17,
    3 * bodySegments - 17, bodyBytes - 4099];
  // Cross native, write-window and segment boundaries; distribute random reads across the entire file.
  const count = 32, stride = bodyBytes / count;
  return [...fixed.map(offset => ({ offset, length: 4099 })), ...Array.from({ length: count }, (_, i) => {
    const length = 1025 + next() % 8192;
    return { offset: i * stride + next() % (stride - length), length };
  })];
}

type RangeProof = { offset: number; length: number; digest: string };

async function readBody(fd: FileHandle, wanted: { bytes: number; digest: string }, signal: AbortSignal) {
  const selected = ranges().map((range, index) => ({ ...range, index, hash: createHash('sha256') }));
  const ordered = selected.slice().sort((a, b) => a.offset - b.offset);
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(bodyWindow);
  let bytes = 0, index = 0;
  for (;;) {
    signal.throwIfAborted();
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, bytes);
    if (!bytesRead) break;
    const end = bytes + bytesRead;
    assert(end <= wanted.bytes, 'Mounted read produced bytes beyond the written EOF');
    hash.update(buffer.subarray(0, bytesRead));
    for (let i = index; ordered[i] && ordered[i]!.offset < end; ++i) {
      const { offset, length, hash } = ordered[i]!;
      const start = Math.max(bytes, offset), stop = Math.min(end, offset + length);
      if (start < stop) hash.update(buffer.subarray(start - bytes, stop - bytes));
    }
    while (ordered[index] && ordered[index]!.offset + ordered[index]!.length <= end) ++index;
    bytes = end;
  }
  const observed = { bytes, digest: hash.digest('hex') };
  assert.deepEqual(observed, { bytes: wanted.bytes, digest: wanted.digest }, 'Mounted streaming read differs from the generated input');
  assert.equal(index, ordered.length, 'The authenticated stream did not cover every random-range oracle');
  return { ...observed, ranges: selected.map(({ offset, length, hash }) => ({ offset, length, digest: hash.digest('hex') })) };
}

async function readRanges(fd: FileHandle, expected: readonly RangeProof[], signal: AbortSignal) {
  const buffer = Buffer.allocUnsafe(10 * 1024);
  // Use the deterministic selection order, not the order in the sequential read.
  for (const { offset, length, digest } of expected) {
    let read = 0;
    while (read < length) {
      signal.throwIfAborted();
      const { bytesRead } = await fd.read(buffer, read, length - read, offset + read);
      assert(bytesRead > 0, `Premature EOF in random range at ${offset + read}`);
      read += bytesRead;
    }
    assert.equal(sha(buffer.subarray(0, length)), digest, `Wrong random-range bytes at ${offset}`);
  }
  return { ranges: expected.length, bytes: expected.reduce((bytes, entry) => bytes + entry.length, 0), sha256: sha(JSON.stringify(expected)) };
}

function shardName(shard: number) { return `s${String(shard).padStart(2, '0')}`; }
function fileName(leaf: number) { return `f${String(leaf).padStart(3, '0')}.tiny`; }
function tinyText(round: number, shard: number, leaf: number) { return `bulk-a18:${round}:${shardName(shard)}/${fileName(leaf)}\n`; }
const tinyLength = Buffer.byteLength(tinyText(1, 0, 0));
const tinyBytes = tinyFiles * tinyLength;

async function eachShard(signal: AbortSignal, work: (shard: number, stopped: () => boolean) => Promise<void>) {
  let next = 0, stop = false;
  const results = await Promise.allSettled(Array.from({ length: concurrency }, async () => {
    try {
      while (!stop && next < shardCount) {
        signal.throwIfAborted();
        await work(next++, () => stop);
      }
    } catch (error) { stop = true; throw error; }
  }));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  assert.equal(next, shardCount);
}

type BuildStep = 'start' | 'first-wave-written' | 'first-wave-synced' | 'closed-wave';
type BuildProgress = { files: number; bytes: number; syncedWaves: number; closedWaves: number; closedHandles: number;
  openWriteMs: number; explicitSyncMs: number; closeMs: number };

async function buildTiny(root: string, round: number, signal: AbortSignal,
  onProgress: (step: BuildStep, progress: BuildProgress) => Promise<void>) {
  assert.equal(filesPerShard % writeWaveFiles, 0, 'Every write wave must contain eight real mounted files');
  const progress: BuildProgress = { files: 0, bytes: 0, syncedWaves: 0, closedWaves: 0, closedHandles: 0,
    openWriteMs: 0, explicitSyncMs: 0, closeMs: 0 };
  await onProgress('start', progress);
  await mkdir(root);
  for (let shard = 0; shard < shardCount; ++shard) {
    signal.throwIfAborted();
    const path = join(root, shardName(shard));
    await mkdir(path);
    for (let start = 0; start < filesPerShard; start += writeWaveFiles) {
      const handles: FileHandle[] = [];
      const errors: unknown[] = [];
      try {
        const writeStarted = performance.now();
        for (let leaf = start; leaf < start + writeWaveFiles; ++leaf) {
          signal.throwIfAborted();
          const name = join(path, fileName(leaf));
          const fd = await open(name, 'wx');
          handles.push(fd);
          const { bytesWritten } = await fd.write(tinyText(round, shard, leaf), 0, 'utf8');
          assert.equal(bytesWritten, tinyLength, `Short mounted tiny-file write: ${name}`);
          progress.bytes += bytesWritten;
          ++progress.files;
        }
        progress.openWriteMs += performance.now() - writeStarted;
        if (!progress.closedWaves) await onProgress('first-wave-written', progress);
        signal.throwIfAborted();
        // All payloads are written before any close. Submit one real mounted flush for the dirty wave.
        const syncStarted = performance.now();
        await handles[writeWaveFiles - 1]!.sync();
        progress.explicitSyncMs += performance.now() - syncStarted;
        ++progress.syncedWaves;
        if (!progress.closedWaves) await onProgress('first-wave-synced', progress);
      } catch (error) { errors.push(error); }
      finally {
        const closeStarted = performance.now();
        for (const result of await Promise.allSettled(handles.map(async handle => { await handle.close(); }))) {
          if (result.status === 'rejected') errors.push(result.reason);
          else ++progress.closedHandles;
        }
        progress.closeMs += performance.now() - closeStarted;
      }
      if (errors.length > 1) throw new AggregateError(errors, `Mounted write wave or cleanup failed: ${path}`);
      if (errors.length) throw errors[0];
      ++progress.closedWaves;
      if (progress.files % progressFiles === 0) await onProgress('closed-wave', progress);
    }
  }
  assert.equal(progress.files, tinyFiles);
  assert.equal(progress.bytes, tinyBytes);
  assert.equal(progress.closedHandles, tinyFiles);
  assert.equal(progress.closedWaves, tinyFiles / writeWaveFiles);
  assert.equal(progress.syncedWaves, progress.closedWaves);
  return { round, writeWaveFiles, ...progress };
}

async function removeTiny(root: string, signal: AbortSignal, onProgress: (removed: number) => void) {
  let removed = 0;
  try {
    await eachShard(signal, async (shard, stopped) => {
      const path = join(root, shardName(shard));
      for (let i = 0; i < filesPerShard; ++i) {
        if (stopped()) return;
        signal.throwIfAborted();
        await unlink(join(path, fileName(i)));
        if (++removed % progressFiles === 0) onProgress(removed);
      }
      await rmdir(path);
    });
    assert.equal(removed, tinyFiles);
    await rmdir(root);
    absent(root);
    return removed;
  } finally { onProgress(removed); }
}

type TinyShard = { nameDigest: string; identityDigest: string; bodyDigest: string };
async function enumerateTiny(workspace: Workspace, root: string, round: number, signal: AbortSignal, identities?: BigUint64Array) {
  const top = await readdir(root, { withFileTypes: true });
  assert(top.every(entry => entry.isDirectory()), 'Non-directory in the sharded fixture root');
  assert.deepEqual(top.map(entry => entry.name).sort(), Array.from({ length: shardCount }, (_, i) => shardName(i)));
  const shards: TinyShard[] = [];
  await eachShard(signal, async (shard, stopped) => {
    const prefix = shardName(shard);
    const path = join(root, prefix);
    const entries = await readdir(path, { withFileTypes: true });
    assert.equal(entries.length, filesPerShard, `Incorrect enumerated size of ${prefix}`);
    const present = new Uint8Array(filesPerShard);
    for (const entry of entries) {
      const match = /^f([0-9]{3})\.tiny$/.exec(entry.name);
      assert(entry.isFile() && match, `Unexpected mounted file: ${prefix}/${entry.name}`);
      const index = Number(match[1]);
      assert.equal(present[index], 0, `Duplicate mounted file: ${prefix}/${entry.name}`);
      present[index] = 1;
    }
    const names = createHash('sha256'), identity = createHash('sha256'), contents = createHash('sha256');
    const buffer = Buffer.allocUnsafe(tinyLength + 1);
    for (let start = 0; start < filesPerShard; start += inspectBatch) {
      if (stopped()) return;
      signal.throwIfAborted();
      const paths = Array.from({ length: Math.min(inspectBatch, filesPerShard - start) }, (_, i) =>
        `${deps}/${prefix}/${fileName(start + i)}`);
      const metadata = await workspace.inspect(main, paths);
      for (let i = 0; i < paths.length; ++i) {
        if (stopped()) return;
        signal.throwIfAborted();
        const leaf = start + i;
        const name = fileName(leaf), entry = metadata[i];
        assert(present[leaf] === 1, `Missing ${paths[i]}`);
        assert(entry && entry.basename === name && entry.size === tinyLength && BigInt(entry.fileId) > 0n,
          `Incorrect native metadata for ${paths[i]}`);
        names.update(`${prefix}/${name}\n`);
        identity.update(`${name}\0${entry.fileId}\0${entry.revision}\0${entry.mode}\n`);
        if (identities) identities[shard * filesPerShard + leaf] = BigInt(entry.fileId);
        const fd = await open(join(path, name), 'r');
        try {
          let bytes = 0;
          while (bytes < buffer.length) {
            const { bytesRead } = await fd.read(buffer, bytes, buffer.length - bytes, bytes);
            if (!bytesRead) break;
            bytes += bytesRead;
          }
          assert.equal(bytes, tinyLength, `Incorrect mounted length for ${paths[i]}`);
          assert.equal(buffer.toString('utf8', 0, bytes), tinyText(round, shard, leaf), `Wrong round ${round} bytes for ${paths[i]}`);
          contents.update(buffer.subarray(0, bytes));
        } finally { await fd.close(); }
      }
    }
    shards[shard] = { nameDigest: names.digest('hex'), identityDigest: identity.digest('hex'), bodyDigest: contents.digest('hex') };
  });
  assert.equal(shards.length, shardCount);
  if (identities) {
    identities.sort();
    assert(identities[0]! > 0n, 'A tiny-file ID was never observed');
    for (let i = 1; i < identities.length; ++i) assert(identities[i - 1] !== identities[i], 'Two mounted tiny files shared one native file ID');
  }
  return { round, shards: shardCount, files: tinyFiles, readbacks: tinyFiles, logicalBytes: tinyBytes,
    nameDigest: sha(shards.map(row => row.nameDigest).join('')), identityDigest: sha(shards.map(row => row.identityDigest).join('')),
    bodyDigest: sha(shards.map(row => row.bodyDigest).join('')) };
}

const passKeys = { scan: 'directoryScanVisits', collect: 'directoryCollectVisits', diff: 'directoryDiffVisits',
  namespace: 'directoryNamespaceVisits', move: 'directoryMoveVisits', collision: 'directoryCollisionVisits', carry: 'directoryCarryVisits' } as const;

function noDescendantWalk(before: WorkspaceStats, after: WorkspaceStats, label: string) {
  const visits = Object.entries(passKeys).map(([pass, key]) => {
    const visits = after[key] - before[key];
    const lastPruned = after.directoryVisitSamples[pass as keyof typeof passKeys];
    const priorPruned = before.directoryVisitSamples[pass as keyof typeof passKeys];
    assert(Number.isSafeInteger(visits) && visits >= 0 && visits < shardCount,
      `${label} ${pass} entered at least a whole ring of dependency children: ${visits}`);
    assert(lastPruned.sequence >= priorPruned.sequence, `${label} reset the ${pass} pruning trace`);
    const pruned = lastPruned.sequence > priorPruned.sequence ? lastPruned.path : null;
    assert(!pruned?.startsWith(`${deps}/`), `${label} pruned a descendant instead of the unchanged root: ${pruned}`);
    return { pass, visits, pruned, sequence: lastPruned.sequence };
  });
  const nodesBuilt = after.directoryNodesBuilt - before.directoryNodesBuilt;
  const nodeBytes = after.directoryNodeBytes - before.directoryNodeBytes;
  assert(nodesBuilt >= 0 && nodesBuilt < shardCount && nodeBytes >= 0, `${label} rebuilt dependency tree nodes`);
  const required = label === 'switch' ? 'carry' : 'scan';
  assert(visits.some(sample => sample.pass === required && sample.pruned === deps), `${label} did not observe a fresh prune of ${deps}`);
  return { visits, nodesBuilt, nodeBytes };
}

function checkpointPaths(checkpoint: WorkspaceCheckpoint, expected: Readonly<Record<string, string>>) {
  assert.match(checkpoint.id, /^[a-f0-9]{64}$/);
  assert.deepEqual(checkpoint.changes.map(({ path, size, object }) => ({ path, size, object })).sort((a, b) => a.path.localeCompare(b.path)),
    Object.entries(expected).sort(([a], [b]) => a.localeCompare(b)).map(([path, value]) => ({ path, size: Buffer.byteLength(value), object: sha(value) })),
    'Checkpoint persisted ignored content or lost a neighboring source change');
  assert(checkpoint.revisions.every(({ path }) => Object.hasOwn(expected, path)), 'Ignored namespace escaped to the checkpoint');
}

async function journalCounts(root: string, signal: AbortSignal) {
  let checkpoints = 0, receipts = 0;
  for await (const entry of await opendir(join(control(root), 'checkpoints'), { bufferSize: 64 })) {
    signal.throwIfAborted();
    if (!entry.isFile()) continue;
    const record = journalName.exec(entry.name)?.[1];
    if (record === 'checkpoint') ++checkpoints;
    if (record === 'receipt') ++receipts;
  }
  return { checkpoints, receipts };
}

async function journalUsage(root: string, baselineId: string, nativeGroups: readonly string[], signal: AbortSignal) {
  type Usage = { files: number; logicalBytes: number; allocatedBytes: number | null; largestFileBytes: number };
  const kind = () => ({ files: 0, logicalBytes: 0, allocatedBytes: process.platform === 'win32' ? null : 0, largestFileBytes: 0 });
  const usage: Record<'checkpoint' | 'receipt' | 'tail' | 'auxiliary', Usage> = {
    checkpoint: kind(), receipt: kind(), tail: kind(), auxiliary: kind(),
  };
  // OMPC02: magic, two length-prefixed identities, four scalar fields, namespace count.
  // At most one body row and one namespace row for each tracked root file.
  const knownPaths = ['.gitignore', source, incoming];
  const header = 6 + Buffer.byteLength(baselineId) + Math.max(...nativeGroups.map(group => Buffer.byteLength(group))) + 7 * 8;
  const maxCheckpointBytes = header + knownPaths.reduce((size, path) => size + 64 + 8 * 8 + 1 + 2 * Buffer.byteLength(path), 0);
  const directory = join(control(root), 'checkpoints');
  for await (const entry of await opendir(directory, { bufferSize: 64 })) {
    signal.throwIfAborted();
    const { name } = entry;
    assert(entry.isFile() && !name.startsWith('.pending-'), `Unexpected settled native journal entry: ${name}`);
    const info = await lstat(join(directory, name));
    assert(info.isFile());
    const tag = journalName.exec(name)?.[1] as 'checkpoint' | 'receipt' | 'tail' | undefined;
    if (tag === 'checkpoint') assert(info.size >= header && info.size <= maxCheckpointBytes,
      `Checkpoint ${name} exceeds this fixture's sequence/manifest shape: ${info.size} bytes`);
    if (tag === 'receipt') assert.equal(info.size, 64, `Unexpected receipt size: ${name}`);
    if (tag === 'tail') assert([95, 159].includes(info.size), `Unexpected native tail size: ${name}`);
    const totals = usage[tag ?? 'auxiliary'];
    ++totals.files;
    totals.logicalBytes += info.size;
    if (totals.allocatedBytes !== null) totals.allocatedBytes = info.blocks >= 0 ? totals.allocatedBytes + info.blocks * 512 : null;
    totals.largestFileBytes = Math.max(totals.largestFileBytes, info.size);
  }
  assert(usage.checkpoint.files >= 2 && usage.receipt.files >= 2 && usage.tail.files === nativeGroups.length,
    'Native history is missing established checkpoints, receipts, or current tails');
  return { ...usage, maxCheckpointBytes, allocationNote: 'Windows journal allocation unavailable via portable file stats; measured volume free space is separate.' };
}

const memoryKeys = ['privateResidentBytes', 'privateCommitBytes', 'rssBytes', 'peakRssBytes', 'physicalFootprintBytes',
  'peakPhysicalFootprintBytes'] as const;
type MemoryPeaks = Pick<ProcessSample, typeof memoryKeys[number]>;
type ProcessObservation = { provider: ProcessSample; host: ProcessSample; systemCache: SystemCacheSample };
type ResourcePoint = { elapsedMs: number; writtenBodyBytes: number; stats: WorkspaceStats; process: ProcessObservation; disk: VolumeSample[] };
function memoryPeaks(): MemoryPeaks {
  return { privateResidentBytes: null, privateCommitBytes: null, rssBytes: null, peakRssBytes: null,
    physicalFootprintBytes: null, peakPhysicalFootprintBytes: null };
}
function addPeaks(peaks: MemoryPeaks, point: ProcessSample) {
  for (const field of memoryKeys) if (point[field] !== null) peaks[field] = Math.max(peaks[field] ?? 0, point[field]);
}

async function shutdownObservation(owner: { pid: number; identity: string } | undefined, mountPath: string | undefined) {
  const ownerState = owner ? processOwnerState(owner.pid, owner.identity) : null;
  if (!mountPath) return { owner, ownerState, mountPath, mountState: owner ? 'unverified' : 'not-started' };
  let kernelMounts: string[] | null = null;
  try {
    if (process.platform === 'linux') {
      kernelMounts = (await readFile('/proc/self/mountinfo', 'utf8')).split('\n').filter(line =>
        line.split(' ', 5)[4]?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))) === mountPath);
      if (kernelMounts.length) return { owner, ownerState, mountPath, mountState: 'kernel-mounted', kernelMounts };
    }
    const info = lstatSync(mountPath, { throwIfNoEntry: false, bigint: true });
    if (!info) return { owner, ownerState, mountPath, mountState: 'absent', kernelMounts };
    let empty: boolean | null = null;
    const directory = info.isDirectory();
    if (ownerState === 'stopped' && kernelMounts !== null && directory && info.dev === statSync(dirname(mountPath), { bigint: true }).dev) {
      const handle = await opendir(mountPath, { bufferSize: 1 });
      try { empty = await handle.read() === null; }
      finally { await handle.close(); }
    }
    return { owner, ownerState, mountPath, mountState: empty === true ? 'detached-empty-directory' : 'residual-path',
      kernelMounts, residual: { directory, empty, device: info.dev.toString(), inode: info.ino.toString() } };
  } catch (error) {
    return { owner, ownerState, mountPath, mountState: 'unverified', kernelMounts, error: evidenceError(error) };
  }
}

export async function case18(ctx: VfsCaseContext): Promise<void> {
  const signal = AbortSignal.timeout(watchdogHeadroomMs);
  const temp = requireOutside(tmpdir(), [checkout, ctx.out]);
  const initialSpace = freeSpace(temp);
  ctx.record('preflight-space', { ...initialSpace, minimumFree, reserveFloor, minimumFreeInodes, bodyBytes, bodyWindow,
    bodyWindows: bodyBytes / bodyWindow, tinyFiles, tinyBytes, shardCount, filesPerShard, concurrency, writeWaveFiles });
  assertPreflightSpace(initialSpace);
  const area = sandbox();
  let owner: { pid: number; identity: string } | undefined;
  let expectedMount: string | undefined;
  let closeStep: string | undefined;
  let closeDurationMs: number | undefined;
  let failure: { error: unknown } | undefined;
  try {
    const windows = process.platform === 'win32';
    const linux = process.platform === 'linux';
    const poolRoots = windows ? windowsPoolRoots() : [area.dir];
    if (!windows) {
      const uid = process.geteuid!();
      for (let path = area.dir;; path = dirname(path)) {
        const { mode, uid: owner } = statSync(path);
        assert((owner === 0 || owner === uid) && (!(mode & 0o022) || (mode & 0o1000)),
          `The native pool would reject this untrusted TMPDIR ancestor: ${path}`);
        if (path === dirname(path)) break;
      }
    }
    assert(poolRoots.length > 0, 'No native temporary root available');
    const physicalPaths = [...new Set([area.dir, ...poolRoots])];
    const physical = physicalPaths.map(expectDisk);
    ctx.record('physical-volumes', { physical, temporarySelection: windows ? 'OS FOLDERID_LocalAppData/Temp, then LocalAppData' : 'private TMPDIR',
      safetyLimits: { reserveFloor, minimumFree, minimumFreeInodes, watchdogHeadroomMs, timeIsNotAPassCriterion: true },
      generator: { streamId, bodyBytes, bodyWindow, bodyWindows: bodyBytes / bodyWindow, rangeSeed, sampleEveryBytes: bodySegments } });
    for (const { sample } of physical) assertPreflightSpace(sample);
    const priorPoolPaths = new Set(windows ? windowsPoolEntries(poolRoots) : []);
    const env: Record<string, string> = windows ? { TEMP: area.dir, TMP: area.dir } : { TMPDIR: area.dir };
    await withStorageFixture(root => repository(root,
      { '.gitignore': `/${body}\n/${deps}/\n`, [source]: original, [incoming]: original }), async fixture => {
      const groups = [main, peer];
      const head = gitText(fixture.root, 'rev-parse', 'HEAD');
      const realStatus = gitText(fixture.root, 'status', '--porcelain=v1', '--untracked-files=all');
      // Only the provider needs the dedicated scratch env. Keep the Git fixture alongside it,
      // not inside it, so protected ref paths don't inherit a second sandbox prefix.
      const workspace = await withEnvironment(env, () => fixture.mount());
      const identity = owner = fixture.identity(workspace);
      const home = await workspace.openView(main, 1);
      const other = await workspace.openView(peer, 1);
      const opened = await workspace.status();
      expectedMount = opened.mountRoot;
      assert.equal(opened.backend, workspaceBackend);
      assert.equal(opened.pid, identity.pid);
      assert.equal(processOwnerState(identity.pid, identity.identity), 'active');
      assert.notEqual(home.rootIdentity, other.rootIdentity, 'Branches share a native root identity');
      for (const [group, view] of [[main, home], [peer, other]] as const) {
        assert.equal(opened.views[group]?.cwd, view.cwd);
        assert.equal(opened.views[group]?.rootIdentity, view.rootIdentity);
        assert.notEqual(view.cwd, fixture.root);
        if (linux) assert.notEqual(statSync(view.cwd).dev, statSync(fixture.root).dev, 'Test was not writing to the native mounted volume');
      }
      ctx.record('mounted', { owner, opened, physicalRoot: fixture.root, baseline: fixture.baseline.tree, head, realStatus });
      const mountedBody = join(home.cwd, body), mountedDeps = join(home.cwd, deps);
      const verifyInvisibility = async () => {
        for (const cwd of [other.cwd, fixture.root]) for (const name of [body, deps]) absent(join(cwd, name));
        assert.deepEqual(await workspace.inspect(peer, [body, deps]), [null, null]);
      };
      await verifyInvisibility();
      const limit = (await storageStats(workspace)).budget.limitBytes;
      assert(limit > 0 && bodyBytes > 3 * limit, `The fixed body must exceed three times the measured provider budget (${limit} bytes)`);
      const settle = async (label: string, ready: (stats: WorkspaceStats) => boolean = () => true) => {
        return observe(label, async () => {
          signal.throwIfAborted();
          const status = await workspace.status(signal);
          assert.equal(status.instance, opened.instance);
          assert.equal(status.epoch, opened.epoch);
          for (const group of groups) {
            const view = status.views[group];
            assert(view && !view.ioFault && !view.checkpoint.uncertain, `Unhealthy mounted branch ${group}`);
            if (view.writableHandles || view.checkpoint.dirty || view.checkpoint.seq !== view.seq) return;
          }
          const stats = await storageStats(workspace);
          const { current, queuedRequests } = stats.budget;
          if (current.pinnedBytes || current.reservedBytes || queuedRequests || stats.privateBufferBytes || stats.dedupPending ||
              stats.dedupInFlight || stats.temporaryPendingBytes || stats.temporaryPendingExtents || !ready(stats)) return;
          assertBudget(stats, limit);
          assert.equal(stats.privatePayloadBytes, stats.privateResidentBytes + stats.temporaryUsedBytes);
          assert.equal(stats.temporaryFileBytes, stats.temporaryUsedBytes + stats.temporaryFreeBytes);
          return { status, stats };
        }, settleMs);
      };
      await writeFile(join(other.cwd, incoming), accepted);
      const baseline = await settle('Initial VFS views did not settle after the incoming source write');
      const peerPoint = await workspace.checkpoint(peer);
      checkpointPaths(peerPoint, { [incoming]: accepted });
      const incomingImage = peerPoint.changes[0]!;
      assert.equal(baseline.stats.privatePayloadBytes, 0);
      const catalogBeforeBody = objectInventory(fixture.root);
      using meter = processMeter();
      const elapsed = performance.now();
      const proc = (): ProcessObservation => {
        const provider = meter.sample(identity.pid, { identity: identity.identity, details: true });
        const host = meter.sample(process.pid, { details: true });
        assert(provider && host && provider.rssBytes !== null && host.rssBytes !== null, 'Could not measure the exact live provider and driver');
        return { provider, host, systemCache: meter.systemCache() };
      };
      const baseProc = proc();
      let writtenBytes = 0;
      function volumeSamples() {
        const disk = physicalPaths.map(freeSpace);
        // Pool placement can fall back within these preflight volumes; do not credit shared free space twice.
        const required = reserveFloor + bodyBytes - writtenBytes;
        assert(disk.every(entry => entry.availableBytes >= required), `Temporary space fell below the safety reserve (${required} bytes)`);
        return disk;
      }
      const initialStorage = await sampleStorage(fixture, undefined, []);
      ctx.record('initial-resources', { ...baseline, process: baseProc, disk: volumeSamples(), storage: initialStorage,
        bodyToDeclaredBudgetRatio: bodyBytes / limit });
      const checkCopies = (stats: WorkspaceStats, observed: ProcessObservation) => {
        // Count only new tree/index costs above baseline. The fixed process cushion is fixture-only,
        // and the cap leaves at least a quarter body between permitted growth and an extra full copy.
        const metadataGrowth = Math.max(0, stats.nonEvictablePeakBytes - baseline.stats.nonEvictableBytes);
        const allowance = limit + metadataGrowth + 64 * MiB;
        assert(allowance <= 3 * bodyBytes / 4, 'Non-evictable growth would mask a proportional body allocation');
        // One private block per tiny file, plus bounded I/O and allocation rounding.
        const payloadCeiling = bodyBytes + tinyFiles * nativeBlockBytes + limit;
        assert(stats.privatePayloadPeakBytes <= payloadCeiling && stats.temporaryFileHighWaterBytes <= payloadCeiling &&
          (stats.temporaryAllocatedHighWaterBytes === null || stats.temporaryAllocatedHighWaterBytes <= payloadCeiling),
          'Native payload or backing high water indicates an extra body copy');
        const processes = (['provider', 'host'] as const).map(kind => {
          const previous = baseProc[kind], current = observed[kind];
          const useRss = current.peakRssBytes !== null;
          const high = useRss ? current.peakRssBytes : current.peakPhysicalFootprintBytes;
          const priorHigh = useRss ? previous.peakRssBytes : previous.peakPhysicalFootprintBytes;
          const initial = useRss ? previous.rssBytes : previous.physicalFootprintBytes;
          const live = useRss ? current.rssBytes : current.physicalFootprintBytes;
          assert(high !== null && priorHigh !== null && initial !== null && live !== null && high >= priorHigh,
            `No comparable OS lifetime RSS or physical-footprint peak for ${kind}`);
          // A pre-workload OS high is not evidence of growth. If already body-sized above baseline,
          // it also cannot exclude a transient body-sized allocation: fail closed in that situation.
          assert(priorHigh - initial < bodyBytes, `${kind} pre-workload high water would mask a body-sized peak`);
          const residentGrowth = live - initial;
          const newHighGrowth = high > priorHigh ? high - initial : null;
          assert(residentGrowth <= allowance && (newHighGrowth === null || newHighGrowth <= allowance),
            `${kind} gained an unexplained resident allocation: current ${residentGrowth}, new peak ${newHighGrowth} bytes`);
          const privateGrowth = (['privateResidentBytes', 'privateCommitBytes'] as const).map(field => {
            const before = previous[field], after = current[field];
            const bytes = before !== null && after !== null ? after - before : null;
            assert(bytes === null || bytes <= allowance, `${kind} ${field} grew by ${bytes} bytes`);
            return { field, bytes };
          });
          return { kind, high, priorHigh, initial, residentGrowth, newHighGrowth, privateGrowth };
        });
        return { processes, allowance, payloadCeiling, metadataGrowth, nonEvictablePeakBytes: stats.nonEvictablePeakBytes,
          controlledPeakBytes: stats.budget.peak.usedBytes + stats.budget.peak.reservedBytes, privatePayloadPeakBytes: stats.privatePayloadPeakBytes,
          poolLogicalHighWater: stats.temporaryFileHighWaterBytes, poolAllocatedHighWater: stats.temporaryAllocatedHighWaterBytes };
      };
      const sample = async (): Promise<ResourcePoint> => {
        const stats = await storageStats(workspace);
        assertBudget(stats, limit);
        const process = proc();
        checkCopies(stats, process);
        return { elapsedMs: performance.now() - elapsed, writtenBodyBytes: writtenBytes, stats, process, disk: volumeSamples() };
      };
      const inPhase = async <T>(name: string, operation: (phase: AbortSignal) => Promise<T>) => {
        const stageStarted = performance.now();
        const controller = new AbortController();
        const phase = AbortSignal.any([signal, controller.signal]);
        let first: ResourcePoint | undefined, last: ResourcePoint | undefined, count = 0, cachePeak: number | null = null;
        const minFree = new Map<string, number>();
        const providerPeak = memoryPeaks(), driverPeak = memoryPeaks();
        const timeline: { elapsedMs: number; bodyWritten: number; providerDiskWriteBytes: number | null;
          scanVisits: number; collectVisits: number; diffVisits: number; liveBodies: number; livePayloadBytes: number }[] = [];
        const capture = async (final = false) => {
          const point = await sample();
          first ??= point;
          last = point;
          ++count;
          addPeaks(providerPeak, point.process.provider);
          addPeaks(driverPeak, point.process.host);
          if (point.process.systemCache.bytes !== null) cachePeak = Math.max(cachePeak ?? 0, point.process.systemCache.bytes);
          for (const { path, availableBytes } of point.disk) minFree.set(path, Math.min(minFree.get(path) ?? availableBytes, availableBytes));
          const prior = timeline.at(-1);
          if (final || !prior || point.elapsedMs - prior.elapsedMs >= progressIntervalMs) {
            timeline.push({ elapsedMs: point.elapsedMs, bodyWritten: point.writtenBodyBytes,
              providerDiskWriteBytes: point.process.provider.diskWriteBytes, scanVisits: point.stats.directoryScanVisits,
              collectVisits: point.stats.directoryCollectVisits, diffVisits: point.stats.directoryDiffVisits,
              liveBodies: point.stats.dedupUniqueBodies, livePayloadBytes: point.stats.privatePayloadBytes });
          }
        };
        try {
          await capture();
          const result = await duringSampling(() => timed(() => operation(phase)), async () => {
            try { await capture(); }
            catch (error) { controller.abort(error); throw error; }
          }, sampleIntervalMs);
          await capture(true);
          return result;
        } finally {
          ctx.record(`${name}-measurements`, { stageWallMs: performance.now() - stageStarted, count, first, last,
            providerPeak, driverPeak, cachePeak, minFree: [...minFree],
            cadenceMs: sampleIntervalMs, timelineIntervalMs: progressIntervalMs, timeline,
            peakSemantics: 'Sampled maxima except native ledger/file highs and OS lifetime highs where reported; null is unknown. System cache is whole-host.' });
        }
      };

      let backedWindowsPath: string | undefined;
      const earlySpill = Math.ceil((baseline.stats.privateResidentBudgetBytes + 8 * MiB) / bodyWindow) * bodyWindow;
      assert(earlySpill < bodyBytes);
      const bodyWrite = await inPhase('write-body', phase => writeUniqueFile(mountedBody, bodyBytes, streamId, {
        written(bytes) {
          phase.throwIfAborted();
          writtenBytes = bytes;
          if (bytes !== earlySpill && bytes % bodySegments !== 0) return;
          return (async () => {
            const point = await sample();
            if (bytes >= earlySpill) assert(point.stats.temporaryUsedBytes > 0 && point.stats.temporaryMemoryBacked !== true,
              'The streamed write did not use the disk pool');
            if (bytes === earlySpill) {
              if (linux) {
                const owned = linuxPools(identity.pid, area.dir);
                assert.equal(owned.length, 1, 'Expected one anonymous provider pool on the dedicated ext4 scratch directory');
                assert(owned[0]!.allocatedBytes > 0, 'The open pool had no physical allocation');
                ctx.record('linux-owned-pool', { owner, backing: owned[0] });
              } else if (windows) {
                const created = windowsPoolEntries(poolRoots).filter(path => !priorPoolPaths.has(path));
                assert.equal(created.length, 1, 'Expected one new native pool name on the preflight NTFS volume');
                backedWindowsPath = created[0]!;
                ctx.record('windows-pool-name', { path: backedWindowsPath, volume: physical.find(entry => entry.path === dirname(backedWindowsPath!))?.volume,
                  provenance: 'New name observed during the bound provider spill; size and allocation come from its native handle statistics (no external pool open).' });
              }
            }
            ctx.record(`body-segment-${bytes}`, { ...point, storage: await sampleStorage(fixture, undefined, []) });
          })();
        },
      }));
      const bodyStable = await settle('The 256 MiB body did not seal', stats => stats.privatePayloadBytes === bodyBytes &&
        BigInt(stats.dedupUniqueBytes) === BigInt(bodyBytes));
      assert.equal(bodyWrite.value.bytes, bodyBytes);
      assert.equal(bodyWrite.value.writes, bodyBytes / bodyWindow);
      assert.equal(bodyStable.stats.dedupUniqueBodies, 1);
      const minimumSpill = bodyBytes - baseline.stats.privateResidentBudgetBytes;
      assert(bodyStable.stats.temporaryUsedBytes >= minimumSpill, 'Too little of the non-sparse body is accounted for in the disk pool');
      assert(bodyStable.stats.temporaryWriteBytes >= bodyStable.stats.temporaryUsedBytes);
      assert(bodyStable.stats.temporaryFileHighWaterBytes <= bodyBytes + limit,
        'The single sequential body required a second logical pool allocation');
      if (linux || windows) {
        assert.equal(bodyStable.stats.temporaryMemoryBacked, false);
        assert(bodyStable.stats.temporaryAllocatedBytes !== null && bodyStable.stats.temporaryAllocatedBytes >= minimumSpill,
          'The disk pool did not physically back the written bytes');
      }
      assert.deepEqual(objectInventory(fixture.root), catalogBeforeBody, 'The ignored body entered the durable object catalog');
      await verifyInvisibility();
      const bodyPoint = await workspace.checkpoint(main);
      checkpointPaths(bodyPoint, {});
      ctx.record('body-stable', { bodyWrite, ...bodyStable, storage: await sampleStorage(fixture, undefined, []),
        // macOS exposes physical-footprint high water, not provider-private commit or RSS high water.
        osLimits: 'Process peaks do not include kernel/FUSE/WinFsp page cache; native allocation is distinct from volume free-space changes.' });
      const readback = await inPhase('sequential-body-read', async phase => {
        const fd = await open(mountedBody, 'r');
        try {
          assert.equal((await fd.stat()).size, bodyBytes);
          const cacheAdvice = adviseColdRead(fd.fd);
          return { cacheAdvice, ...await readBody(fd, bodyWrite.value, phase) };
        } finally { await fd.close(); }
      });
      const afterRead = await settle('Full-body read did not settle');
      assert(afterRead.stats.temporaryReadBytes > bodyStable.stats.temporaryReadBytes, 'Full digest was not backed by observed pool reads');
      const bodyProc = proc();
      ctx.record('authenticated-stream', { ...readback, beforeNativeReadBytes: bodyStable.stats.temporaryReadBytes,
        afterNativeReadBytes: afterRead.stats.temporaryReadBytes, process: bodyProc, copyChecks: checkCopies(afterRead.stats, bodyProc) });
      const randomRead = await inPhase('random-body-read', async phase => {
        const fd = await open(mountedBody, 'r');
        try { return await readRanges(fd, readback.value.ranges, phase); }
        finally { await fd.close(); }
      });
      ctx.record('random-body-ranges', { randomRead, source: 'range digests from the independent full read authenticated against generated bytes' });

      const firstIdentities = new BigUint64Array(tinyFiles);
      const buildView = async (phase: AbortSignal) => {
        const status = await workspace.status(phase);
        const view = status.views[main];
        assert(status.instance === opened.instance && status.epoch === opened.epoch &&
          view?.rootIdentity === home.rootIdentity && !view.ioFault && !view.checkpoint.uncertain, 'Wrong or unhealthy bulk build view');
        return view;
      };
      const runTinyBuild = async (name: string, round: number) => {
        const points: { step: BuildStep; elapsedMs: number; observationMs: number; progress: BuildProgress;
          initialWritableHandles?: number; writableHandles: number; viewSequence: number;
          checkpoint: { seq: number; checkpointId: string; dirty: boolean }; checkpoints: number; receipts: number }[] = [];
        try {
          return await inPhase(name, phase => buildTiny(mountedDeps, round, phase, async (step, progress) => {
            const at = performance.now();
            let view = await buildView(phase);
            let initialWritableHandles: number | undefined;
            if (step === 'first-wave-written' || step === 'first-wave-synced') {
              // WinFsp may deliver a directory Close after mkdir returns. The wave's eight file handles stay open here.
              if (windows && view.writableHandles > writeWaveFiles) {
                initialWritableHandles = view.writableHandles;
                view = await observe('Extra WinFsp directory writers did not retire during the open wave', async () => {
                  phase.throwIfAborted();
                  const current = await buildView(phase);
                  return current.writableHandles <= writeWaveFiles ? current : undefined;
                }, settleMs);
              }
              assert.equal(view.writableHandles, writeWaveFiles, 'The native provider did not observe the eight open writers');
              if (step === 'first-wave-synced') {
                assert(!view.checkpoint.dirty && view.checkpoint.seq === view.seq && view.checkpoint.checkpointId,
                  'The explicit mounted flush did not durably publish the filtered wave');
                assert.notEqual(view.checkpoint.checkpointId, points.at(-1)?.checkpoint.checkpointId,
                  'The explicit mounted flush did not advance the published checkpoint');
              }
            }
            const journal = await journalCounts(fixture.root, phase);
            points.push({ step, elapsedMs: at - elapsed, observationMs: performance.now() - at, progress: { ...progress },
              initialWritableHandles, writableHandles: view.writableHandles, viewSequence: view.seq, checkpoint: view.checkpoint, ...journal });
          }));
        } finally {
          ctx.record(`${name}-journal-cadence`, { filesPerPoint: progressFiles, points,
            note: 'Sync and close calls are counted in the driver; checkpoint and receipt counts are observed journal files, not physical fsync counts.' });
        }
      };
      const runTinyDelete = async (name: string) => {
        const points: { elapsedMs: number; removed: number }[] = [{ elapsedMs: performance.now() - elapsed, removed: 0 }];
        try {
          return await inPhase(name, phase => removeTiny(mountedDeps, phase, removed => {
            points.push({ elapsedMs: performance.now() - elapsed, removed });
          }));
        } finally { ctx.record(`${name}-progress`, { filesPerPoint: progressFiles, points }); }
      };
      const build = await runTinyBuild('first-tiny-build', 1);
      const firstTree = await inPhase('first-tiny-enumeration', phase => enumerateTiny(workspace, mountedDeps, 1, phase, firstIdentities));
      await verifyInvisibility();
      // Wait for checkpoint publication and immutable ignored-page preparation, not a fixed timer.
      const peak = await settle('The full live tiny tree did not settle', stats => stats.privatePayloadBytes > bodyBytes);
      const warm = await workspace.checkpoint(main);
      checkpointPaths(warm, {});
      assert.equal(BigInt(peak.stats.dedupUniqueBytes), BigInt(bodyBytes + tinyBytes));
      assert.equal(peak.stats.dedupUniqueBodies, tinyFiles + 1);
      assert(peak.stats.nonEvictableBytes > bodyStable.stats.nonEvictableBytes, 'No measured live node/index growth for the 4,096-file tree');
      ctx.record('first-tiny-tree', { build, firstTree, ...peak, storage: await sampleStorage(fixture, undefined, []) });
      const beforeIds = await workspace.inspect(main, [body, deps]);
      assert(beforeIds.every(Boolean));
      const beforeEdit = await settle('Warm tree checkpoint was not confirmed');
      await writeFile(join(home.cwd, source), edited);
      const afterEdit = await settle('Adjacent edit was not automatically confirmed');
      const editedView = afterEdit.status.views[main]!;
      assert(editedView.seq > beforeEdit.status.views[main]!.seq && editedView.checkpoint.checkpointId !== warm.id);
      const editWalk = noDescendantWalk(beforeEdit.stats, afterEdit.stats, 'adjacent-edit');
      const current = await workspace.checkpoint(main);
      checkpointPaths(current, { [source]: edited });
      assert.deepEqual(await workspace.inspect(main, [body, deps]), beforeIds);
      assert.equal(await readFile(join(other.cwd, source), 'utf8'), original);
      ctx.record('adjacent-edit', { checkpoint: current, editWalk, observed: await readFile(join(home.cwd, source), 'utf8') });

      const reader = await open(mountedBody, 'r');
      try {
        const [priorIncoming] = await workspace.inspect(main, [incoming]);
        assert(priorIncoming);
        assert(workspace.switchView, 'Native mainline switch unavailable');
        const beforeSwitch = await settle('Mainline was not ready to switch');
        assert.equal(beforeSwitch.status.views[main]!.seq, current.seq);
        const switched = await inPhase('native-switch', async phase => {
          phase.throwIfAborted();
          return workspace.switchView!(main, 1, current.seq, [...current.changes, { ...incomingImage, fileId: priorIncoming.fileId }]);
        });
        const afterSwitch = await settle('Native switch did not settle');
        const switchProcess = proc();
        const copyChecks = checkCopies(afterSwitch.stats, switchProcess);
        const switchedView = afterSwitch.status.views[main]!;
        assert(switched.value.seq > current.seq);
        assert.equal(switchedView.seq, switched.value.seq);
        assert.equal(switchedView.generation, 1);
        assert.equal(switchedView.rootIdentity, home.rootIdentity);
        assert.equal(switchedView.cwd, home.cwd);
        const switchWalk = noDescendantWalk(beforeSwitch.stats, afterSwitch.stats, 'switch');
        checkpointPaths(switched.value, { [source]: edited, [incoming]: accepted });
        assert.equal(await readFile(join(home.cwd, incoming), 'utf8'), accepted);
        assert.equal(await readFile(join(home.cwd, source), 'utf8'), edited);
        assert.equal(await readFile(join(other.cwd, incoming), 'utf8'), accepted);
        assert.deepEqual(await workspace.inspect(main, [body, deps]), beforeIds);
        await verifyInvisibility();
        // Refresh all mounted lookups, including the body, before expecting FUSE to forget the old epoch.
        const oldInode = (await reader.stat({ bigint: true })).ino;
        const fresh = await open(mountedBody, 'r');
        let newInode: bigint;
        try {
          const info = await fresh.stat({ bigint: true });
          newInode = info.ino;
          assert.equal(info.size, BigInt(bodyBytes));
          if (!windows) assert.notEqual(newInode, oldInode, 'The reopened pathname still targets the previous FUSE epoch');
          await readRanges(fresh, readback.value.ranges, signal);
        } finally { await fresh.close(); }
        // Enumerate outside the traversal-counter interval, or the proof would include the deliberate scan.
        const retainedTree = await inPhase('post-switch-enumeration', phase => enumerateTiny(workspace, mountedDeps, 1, phase));
        assert.deepEqual(retainedTree.value, firstTree.value);
        const oldReader = await readRanges(reader, readback.value.ranges, signal);
        ctx.record('mainline-switch', { switched, switchWalk, root: switchedView, retainedTree, oldReader,
          oldInode: oldInode.toString(), refreshedInode: newInode.toString(), process: switchProcess, copyChecks });
      } finally { await reader.close(); }

      // Release the reader of the superseded mainline before measuring the live tree's own deletion.
      const deletion = await runTinyDelete('first-tiny-delete');
      const afterDelete = await settle('Deleted tiny nodes were retained', stats => stats.privatePayloadBytes === bodyBytes &&
        stats.dedupUniqueBodies === 1 && stats.nonEvictableBytes < peak.stats.nonEvictableBytes);
      assert(afterDelete.stats.nonEvictableBytes - bodyStable.stats.nonEvictableBytes <
        (peak.stats.nonEvictableBytes - bodyStable.stats.nonEvictableBytes) / 2, 'Most live tiny-tree metadata persisted after deletion');
      assert.equal(BigInt(afterDelete.stats.dedupUniqueBytes), BigInt(bodyBytes));
      assert(afterDelete.stats.dedupIndexBytes < peak.stats.dedupIndexBytes);
      ctx.record('tiny-tree-deleted', { deletion, ...afterDelete, storage: await sampleStorage(fixture, undefined, []) });

      const heldReader = await open(mountedBody, 'r');
      try {
        await unlink(mountedBody);
        absent(mountedBody);
        assert.deepEqual(await workspace.inspect(main, [body, deps]), [null, null]);
        const held = await settle('Open reader lost its unlinked backing', stats => stats.privatePayloadBytes === bodyBytes);
        assert(held.stats.temporaryUsedBytes >= minimumSpill);
        assert.equal((await heldReader.stat()).size, bodyBytes);
        const cacheAdvice = adviseColdRead(heldReader.fd);
        const heldRanges = await readRanges(heldReader, readback.value.ranges, signal);
        const heldAfter = await storageStats(workspace);
        const nativeReadDelta = heldAfter.temporaryReadBytes - held.stats.temporaryReadBytes;
        assert(nativeReadDelta > 0, 'The actual unlinked reader did not read from the native pool');
        const busy = await workspace.close().then(() => null, (error: unknown) => error);
        assert(busy instanceof Error && 'code' in busy && busy.code === 'VIEWS_BUSY', 'An actual open reader did not block provider unload');
        ctx.record('unlinked-held-reader', { ...held, fd: heldReader.fd, cacheAdvice, heldRanges, nativeReadDelta,
          unloadRefused: evidenceError(busy), process: proc(), disk: volumeSamples() });
      } finally { await heldReader.close(); }
      const released = await settle('Last reader did not release body storage', stats => stats.privatePayloadBytes === 0 &&
        stats.temporaryLiveExtents === 0 && stats.temporaryUsedBytes === 0 && stats.temporaryFileBytes === 0 &&
        stats.dedupUniqueBodies === 0 && stats.dedupIndexEntries === 0);
      assert.equal(BigInt(released.stats.dedupUniqueBytes), 0n);
      assert.equal(released.stats.temporaryFreeBytes, 0);
      if (linux) assert.equal(released.stats.temporaryAllocatedBytes, 0, 'The ext4 pool retained physical blocks after truncation to zero');
      assert(released.stats.temporaryMetadataBytes < bodyStable.stats.temporaryMetadataBytes, 'Released pool retained its body extent metadata');
      const releaseProcess = proc();
      ctx.record('last-body-reference-released', { ...released, process: releaseProcess, copyChecks: checkCopies(released.stats, releaseProcess),
        disk: volumeSamples(), storage: await sampleStorage(fixture, undefined, []),
        physicalNote: 'Allocated bytes can outlive EOF until the pool handle closes; available volume bytes also include unrelated OS activity.' });

      const rebuild = await runTinyBuild('tiny-rebuild', 2);
      const secondIdentities = new BigUint64Array(tinyFiles);
      const secondTree = await inPhase('tiny-rebuilt-enumeration', phase => enumerateTiny(workspace, mountedDeps, 2, phase, secondIdentities));
      assert.equal(secondTree.value.nameDigest, firstTree.value.nameDigest, 'Delete/recreate changed the membership of the full fixture');
      assert.notEqual(secondTree.value.bodyDigest, firstTree.value.bodyDigest, 'Rebuilt tree returned old bodies');
      let earlier = 0;
      for (const newId of secondIdentities) {
        while (earlier < firstIdentities.length && firstIdentities[earlier]! < newId) ++earlier;
        assert(firstIdentities[earlier] !== newId, `Rebuilt tree reused prior tiny-file identity ${newId}`);
      }
      absent(mountedBody);
      await verifyInvisibility();
      const rebuilt = await settle('Rebuilt tree did not stabilize', stats => stats.dedupUniqueBodies === tinyFiles);
      assert.equal(BigInt(rebuilt.stats.dedupUniqueBytes), BigInt(tinyBytes));
      const savedMain = await workspace.checkpoint(main);
      checkpointPaths(savedMain, { [source]: edited, [incoming]: accepted });
      const allowedObjects = new Map(catalogBeforeBody.cas.map(({ digest, size }) => [digest, size]));
      for (const text of [original, edited, accepted]) allowedObjects.set(sha(text), Buffer.byteLength(text));
      const catalog = objectInventory(fixture.root);
      for (const { digest, size } of catalog.cas) assert.equal(size, allowedObjects.get(digest), `Unexpected durable object ${digest}`);
      const rebuiltStorage = await sampleStorage(fixture, undefined, []);
      assert.deepEqual(rebuiltStorage.looseObjects, initialStorage.looseObjects, 'Ignored data appeared in loose durable objects');
      ctx.record('rebuilt-tiny-tree', { rebuild, secondTree, disjointIdentitySets: true, ...rebuilt, savedMain, catalog, storage: rebuiltStorage });
      const finalDeletion = await runTinyDelete('final-tiny-delete');
      const final = await settle('Rebuilt tiny nodes or extents survived final deletion', stats => stats.privatePayloadBytes === 0 &&
        stats.temporaryUsedBytes === 0 && stats.temporaryFileBytes === 0 && stats.dedupUniqueBodies === 0);
      assert(final.stats.nonEvictableBytes < rebuilt.stats.nonEvictableBytes);
      assert.equal(final.stats.dedupIndexEntries, 0);
      await verifyInvisibility();
      assert.equal(await readFile(join(fixture.root, source), 'utf8'), original);
      assert.equal(await readFile(join(fixture.root, incoming), 'utf8'), original);
      assert.equal(gitText(fixture.root, 'rev-parse', 'HEAD'), head);
      assert.equal(gitText(fixture.root, 'status', '--porcelain=v1', '--untracked-files=all'), realStatus);
      const finalPoint = await workspace.checkpoint(main);
      checkpointPaths(finalPoint, { [source]: edited, [incoming]: accepted });
      assert.deepEqual(finalPoint.changes, savedMain.changes, 'Removing the ignored tree changed durable selected content');
      ctx.record('final-live-resources', { finalDeletion, ...final, process: proc(), disk: volumeSamples(), storage: await sampleStorage(fixture, undefined, []) });
      closeStep = 'native-close-command';
      ctx.record('native-close-request', { owner, mountRoot: opened.mountRoot, instance: opened.instance, epoch: opened.epoch,
        step: closeStep, startedAt: new Date().toISOString(), elapsedMs: performance.now() - elapsed });
      const closeStarted = performance.now();
      try {
        await fixture.close(workspace);
      } catch (error) {
        closeDurationMs = performance.now() - closeStarted;
        try {
          ctx.record('native-close-failure', { step: closeStep, closeDurationMs, error: evidenceError(error),
            shutdown: await shutdownObservation(owner, expectedMount) });
        } catch (evidenceFailure) {
          throw new AggregateError([error, evidenceFailure], 'T-A18 native close failed and could not record its evidence', { cause: error });
        }
        throw error;
      }
      closeDurationMs = performance.now() - closeStarted;
      closeStep = 'provider-exit';
      await observe('Exact provider did not exit after last release', () =>
        processOwnerState(identity.pid, identity.identity) === 'stopped' ? 'stopped' : undefined, settleMs);
      closeStep = 'mount-and-pool-removal';
      const shutdown = await shutdownObservation(owner, expectedMount);
      assert.equal(shutdown.mountState, 'absent', `Native close left its mount path behind: ${shutdown.mountState}`);
      if (backedWindowsPath) absent(backedWindowsPath);
      closeStep = 'stopped-checkpoints';
      for (const [group, checkpoint] of [[main, finalPoint], [peer, peerPoint]] as const) {
        const nativeGroup = nativeWorkspaceGroup(group, fixture.teamId);
        const tail = stoppedWorkspaceTail(fixture.root, fixture.baseline.tree, nativeGroup);
        assert(tail && !tail.dirty && tail.id === checkpoint.id && tail.seq === checkpoint.seq && tail.generation === 1);
        assertStoppedWorkspaceCheckpoint(fixture.root, fixture.baseline.tree, nativeGroup, tail);
      }
      ctx.record('unmounted', { owner, mountRemoved: opened.mountRoot, poolRemoved: backedWindowsPath ?? null, closeDurationMs, shutdown,
        systemCache: meter.systemCache(), disk: volumeSamples(), storage: await sampleStorage(fixture, undefined, []),
        postUnloadProcessSample: null });
      closeStep = 'stopped-journal-inventory';
      ctx.record('stopped-journal-usage', await journalUsage(fixture.root, fixture.baseline.tree,
        groups.map(group => nativeWorkspaceGroup(group, fixture.teamId)), signal));
    });
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    const shutdown = await shutdownObservation(owner, expectedMount);
    const evidence = { ...shutdown, path: area.dir, step: closeStep, closeDurationMs };
    try {
      assert((shutdown.ownerState === null || shutdown.ownerState === 'stopped') &&
        (shutdown.mountState === 'absent' || shutdown.mountState === 'not-started'),
        `Dedicated scratch kept because native shutdown remained ${shutdown.mountState}`);
      // Only remove the now-empty fixture parent. Never recurse through a remaining mount or clean up a native directory in its place.
      await rmdir(area.dir);
      absent(area.dir);
    } catch (cleanupError) {
      const errors = failure ? [failure.error, cleanupError] : [cleanupError];
      try { ctx.record('owned-scratch-cleanup', { ...evidence, removed: false, error: evidenceError(cleanupError) }); }
      catch (evidenceFailure) { errors.push(evidenceFailure); }
      if (errors.length > 1) throw new AggregateError(errors, 'T-A18 failed before owned scratch cleanup completed', { cause: errors[0] });
      throw cleanupError;
    }
    ctx.record('owned-scratch-cleanup', { ...evidence, removed: true });
  }
}
