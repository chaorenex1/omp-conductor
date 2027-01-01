import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkPath, controlPath, decode, digest, directoryIdentity, directoryMode, fold, git, gitBufferLimit, gitEnv, identity, order,
  relativePosix, stat, type GitEntry } from './baseline-git.ts';
import { blobLimit } from '../storage/content-object-files.ts';
import type { ContentInput, ContentSource, ContentWriter } from '../storage/content-objects.ts';

export type BaseEntry = { path: string; object: string | null; size: number; mode: number };
export type Exclusion = { path: string; reason: string; review?: true; directory?: true };
type Scan = { entries: BaseEntry[]; exclusions: Exclusion[] };

export type CaptureControl = {
  signal?: AbortSignal;
  scan?: (stage: string) => { onEntry: () => void; onBytes: (bytes: number) => void };
  assertAuthority?: () => void;
  legacyCapture?: true;
  legacyLooseObjects?: true;
};

export function findBaselineExclusion(exclusions: readonly Exclusion[], path: string): Exclusion | undefined {
  const key = fold(path);
  return exclusions.find(exclusion => {
    const scope = fold(exclusion.path);
    return key === scope || key.startsWith(`${scope}/`);
  });
}

export { directoryMode };
export const fileMode = 0o100644;
export const executableMode = 0o100755;
const windows = process.platform === 'win32';

export function committedNamespace<T extends GitEntry>(rows: readonly T[], signal?: AbortSignal): Map<string, T | BaseEntry> {
  const entries = new Map<string, T | BaseEntry>();
  for (const row of rows) {
    signal?.throwIfAborted();
    const { path, mode } = row;
    checkPath(path);
    if (mode !== fileMode && mode !== executableMode) throw new Error(`Unsupported Git input (symlink, submodule or special mode): ${path}`);
    const key = fold(path);
    const collision = entries.get(key);
    if (collision) throw new Error(`Ambiguous committed path: ${path} collides with ${collision.path}`);
    entries.set(key, row);
    for (let end = path.lastIndexOf('/'); end !== -1; end = path.lastIndexOf('/', end - 1)) {
      const parent = path.slice(0, end);
      const name = fold(parent);
      const prior = entries.get(name);
      if (prior) {
        if (prior.mode !== directoryMode || prior.path !== parent) {
          throw new Error(`Ambiguous committed parent: ${parent} collides with ${prior.path}`);
        }
        break;
      }
      entries.set(name, { path: parent, mode: directoryMode, object: null, size: 0 });
    }
  }
  return entries;
}

export function safeControl(root: string, create: boolean) {
  for (const path of [join(root, '.omp'), controlPath(root)]) {
    if (!stat(path) && create) mkdirSync(path, { mode: 0o700 });
    const info = stat(path);
    if (!info) break;
    if (!info.isDirectory()) throw new Error(`Cannot use linked or non-directory Conductor data at ${path}`);
  }
  return controlPath(root);
}

export function writeAtomic(path: string, data: string | Buffer, replace: boolean) {
  const temp = join(dirname(path), `.tmp-${crypto.randomUUID()}`);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, data); fsyncSync(fd); }
    finally { closeSync(fd); }
    if (replace) renameSync(temp, path);
    else linkSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

function unchanged(before: BigIntStats, after: BigIntStats) {
  return identity(before) === identity(after) && before.mode === after.mode && before.size === after.size &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

export function readStable(path: string, info: BigIntStats) {
  const flags = constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW);
  const fd = openSync(path, flags);
  try {
    const current = fstatSync(fd, { bigint: true });
    if (!current.isFile() || !unchanged(info, current)) throw new Error(`Working file replaced while collecting the baseline: ${path}`);
    const bytes = readFileSync(fd);
    if (BigInt(bytes.length) !== info.size || !unchanged(info, fstatSync(fd, { bigint: true }))) {
      throw new Error(`Working file changed while collecting the baseline: ${path}`);
    }
    return bytes;
  } finally { closeSync(fd); }
}

const chunkSize = blobLimit;

function fileSize(info: BigIntStats) {
  const size = Number(info.size);
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('File size is outside the supported range.');
  return size;
}

export class UnstableWorkingFile extends Error {}

function stableFile<T>(path: string, info: BigIntStats, visit: (fd: number, size: number) => T) {
  const verifyName = () => {
    const current = stat(path);
    if (!current?.isFile() || !unchanged(info, current)) throw new UnstableWorkingFile(`Working file changed while collecting: ${path}`);
  };
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)); }
  catch (error) { verifyName(); throw error; }
  try {
    const initial = fstatSync(fd, { bigint: true });
    if (!initial.isFile() || !unchanged(info, initial)) throw new UnstableWorkingFile(`Working file replaced while collecting: ${path}`);
    verifyName();
    const result = visit(fd, fileSize(info));
    verifyName();
    if (!unchanged(info, fstatSync(fd, { bigint: true }))) throw new UnstableWorkingFile(`Working file changed while collecting: ${path}`);
    return result;
  } finally { closeSync(fd); }
}

function readChunks(fd: number, size: number, bytes: Buffer, visit: (bytes: Buffer) => void, signal?: AbortSignal) {
  for (let offset = 0; offset < size;) {
    signal?.throwIfAborted();
    const count = readSync(fd, bytes, 0, Math.min(bytes.length, size - offset), offset);
    if (count === 0) throw new UnstableWorkingFile('Working file was truncated while collecting.');
    offset += count;
    visit(count === bytes.length ? bytes : bytes.subarray(0, count));
  }
  signal?.throwIfAborted();
}

/** A visitor must consume the chunk synchronously; the buffer is reused on the next read. */
export function readStableChunks(path: string, info: BigIntStats, visit: (bytes: Buffer) => void, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return stableFile(path, info, (fd, size) => {
    readChunks(fd, size, Buffer.allocUnsafe(Math.min(size, chunkSize)), visit, signal);
    return size;
  });
}

export type StreamObject = ContentWriter;

/** Hash actual file bytes and optionally install the verified immutable object. */
export function hashStable(path: string, info: BigIntStats, options: {
  write?: StreamObject; signal?: AbortSignal; onBytes?: (bytes: number) => void; onReread?: (bytes: number) => void;
} = {}) {
  const { signal, write, onBytes, onReread } = options;
  signal?.throwIfAborted();
  return stableFile(path, info, (fd, size) => {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.min(size, chunkSize));
    const oneChunk = size <= chunkSize;
    if (oneChunk) {
      for (let offset = 0; offset < size;) {
        const count = readSync(fd, buffer, offset, size - offset, offset);
        if (!count) throw new UnstableWorkingFile(`Working file was truncated while collecting: ${path}`);
        offset += count;
        onBytes?.(count);
      }
      signal?.throwIfAborted();
      hash.update(buffer);
    } else readChunks(fd, size, buffer, chunk => { hash.update(chunk); onBytes?.(chunk.length); }, signal);
    const object = hash.digest('hex');
    if (write) write(oneChunk ? { object, size, bytes: buffer } : { object, size, stream(visit) {
      stableFile(path, info, from => readChunks(from, size, buffer, chunk => {
        onReread?.(chunk.length);
        visit(chunk);
      }, signal));
    } }, signal);
    return { object, size };
  });
}

function sampleGitignore(root: string) {
  const path = join(root, '.gitignore');
  const rootIdentity = directoryIdentity(root);
  const info = stat(path);
  if (directoryIdentity(root) !== rootIdentity) throw new Error(`Project root changed while checking ${path}`);
  const stamp = JSON.stringify([rootIdentity,
    info ? [identity(info), String(info.mode), String(info.size), String(info.mtimeNs), String(info.ctimeNs)] : null]);
  return { path, rootIdentity, info, stamp };
}

/** Metadata-only acceptance check for the one local input to a Git baseline. */
export function gitignoreStamp(root: string): string {
  return sampleGitignore(root).stamp;
}

export function captureGitignore(root: string, rootIdentity: string, original: BaseEntry | undefined,
  write: ContentWriter, control?: CaptureControl): { stamp: string; overlay?: BaseEntry } {
  const sample = sampleGitignore(root);
  const { path, info, stamp } = sample;
  if (sample.rootIdentity !== rootIdentity) throw new Error(`Project root changed while collecting ${path}`);
  if (!info) return { stamp };
  if (!info.isFile() || !info.ino) throw new Error(`Cannot capture ${path}: expected a regular file, not a link or special file.`);
  if (original?.mode === directoryMode) throw new Error(`Cannot capture ${path}: the committed path is a directory.`);
  const progress = control?.scan?.('capturing-gitignore');
  let captured: { object: string; size: number };
  try {
    if (gitignoreStamp(root) !== stamp) throw new UnstableWorkingFile('File or project root changed before reading.');
    if (windows && fold(realpathSync.native(path)) !== fold(path)) throw new Error('Expected a regular file, not a reparse point.');
    captured = hashStable(path, info, {
      signal: control?.signal, onBytes: progress?.onBytes, onReread: progress?.onBytes,
      write(source, signal) {
        if (source.object !== original?.object || source.size !== original.size) write(source, signal);
      },
    });
  } catch (error) {
    control?.signal?.throwIfAborted();
    const reason = error instanceof Error ? error.message : String(error);
    if (error instanceof UnstableWorkingFile || gitignoreStamp(root) !== stamp) {
      throw new UnstableWorkingFile(`Working file changed during baseline capture: ${path}: ${reason}`, { cause: error });
    }
    throw new Error(`Cannot capture ${path}: ${reason}`, { cause: error });
  }
  progress?.onEntry();
  const { object, size } = captured;
  if (original?.object === object && original.size === size) return { stamp };
  return { stamp, overlay: { path: original?.path ?? '.gitignore', mode: original?.mode ?? fileMode, object, size } };
}

type ScanOptions = {
  identities: Map<string, string>; internal: (path: string) => boolean;
  signal?: AbortSignal; onEntry?: () => void; onBytes?: (bytes: number) => void;
};

export function baselineTrackedModes(tracked: readonly GitEntry[], internal: (path: string) => boolean, signal?: AbortSignal) {
  const modes = new Map<string, number>();
  for (const entry of tracked) {
    signal?.throwIfAborted();
    if (internal(entry.path)) continue;
    checkPath(entry.path);
    if (entry.flag?.toUpperCase() === 'S') throw new Error(`Sparse checkout input is not available: ${entry.path}`);
    if (entry.mode !== fileMode && entry.mode !== executableMode) throw new Error(`Unsupported Git input (symlink, submodule or special mode): ${entry.path}`);
    if (windows) modes.set(fold(entry.path), entry.mode);
  }
  return modes;
}

export function baselineFileMode(tracked: ReadonlyMap<string, number>, path: string, mode: number) {
  return windows ? tracked.get(fold(path)) ?? fileMode : mode & 0o100 ? executableMode : fileMode;
}

export function baselinePathExclusion(path: string): Exclusion | undefined {
  try { checkPath(path); }
  catch (error) { return { path, reason: (error as Error).message, review: true }; }
}

export function baselineNestedRepository(path: string): Exclusion {
  return { path, reason: 'Nested Git repository', review: true, directory: true };
}

export function baselineSpecialPath(path: string): Exclusion {
  return { path, reason: 'Symlink, junction or special file', review: true };
}

export function finishWorkingScan(entries: BaseEntry[], exclusions: Exclusion[], identities?: Map<string, string>): Scan {
  // A container created solely for control data is not a workspace input.
  const omp = entries.findIndex(entry => /^\.omp$/i.test(entry.path) && entry.mode === directoryMode);
  if (omp >= 0 && !entries.some(entry => /^\.omp\//i.test(entry.path))) {
    identities?.delete(entries[omp]!.path);
    entries.splice(omp, 1);
  }
  return { entries: entries.sort(order), exclusions: exclusions.sort(order) };
}

export function* scanWorkingTreeSources(root: string, tracked: readonly GitEntry[], options: ScanOptions): Generator<ContentSource, Scan> {
  const entries: BaseEntry[] = [], exclusions: Exclusion[] = [];
  const { internal } = options;
  const modes = baselineTrackedModes(tracked, internal, options.signal);
  let source: ContentSource | undefined;
  const fileOptions = { ...options, write: (value: ContentSource) => { source = value; } };
  const stack: { path: string; info?: BigIntStats }[] = [{ path: '' }];
  while (stack.length) {
    options.signal?.throwIfAborted();
    const { path: dir, info: queued } = stack.pop()!;
    const fullDir = join(root, dir);
    const original = stat(fullDir);
    if (!original?.isDirectory() || (queued && identity(queued) !== identity(original)) ||
      fold(relativePosix(root, realpathSync.native(fullDir))) !== fold(dir)) {
      throw new Error(`Working directory changed while collecting: ${dir || root}`);
    }
    if (dir && stat(join(fullDir, '.git'))) {
      exclusions.push(baselineNestedRepository(dir));
      continue;
    }
    const children = readdirSync(fullDir, { encoding: 'buffer' });
    if (dir) {
      entries.push({ path: dir, mode: directoryMode, size: 0, object: null });
      options.identities.set(dir, identity(original));
      options.onEntry?.();
    }
    const seen = new Set<string>();
    for (const name of children) {
      options.signal?.throwIfAborted();
      let leaf: string;
      try { leaf = decode(name); }
      catch {
        throw new Error(`Unsupported non-UTF-8 workspace name in ${dir || '.'}: ${name.toString('hex')}`);
      }
      const path = dir ? `${dir}/${leaf}` : leaf;
      if (internal(path)) continue;
      const exclusion = baselinePathExclusion(path);
      if (exclusion) { exclusions.push(exclusion); continue; }
      const key = fold(path);
      if (seen.has(key)) throw new Error(`Ambiguous path casing: ${path}`);
      seen.add(key);
      const absolute = join(root, path);
      const info = stat(absolute);
      if (!info) throw new Error(`Working path vanished while collecting: ${path}`);
      if (info.isDirectory()) {
        stack.push({ path, info });
      } else if (info.isFile()) {
        const { object, size } = hashStable(absolute, info, fileOptions);
        if (source) { yield source; source = undefined; }
        const mode = baselineFileMode(modes, path, Number(info.mode));
        entries.push({ path, mode, size, object });
        options.onEntry?.();
        options.identities.set(path, identity(info));
      } else {
        exclusions.push(baselineSpecialPath(path));
      }
    }
    const after = stat(fullDir);
    if (!after?.isDirectory() || identity(original) !== identity(after)) throw new Error(`Working directory changed while collecting: ${dir || root}`);
  }
  return finishWorkingScan(entries, exclusions, options.identities);
}

async function streamGitBlob(worktree: string, oid: string, fd: number, size: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  // Only the worker can write the reserved file. A stopped worker cannot leave
  // an unregistered Git child holding a writable inherited spool descriptor.
  const child = spawn('git', ['--no-optional-locks', '--no-replace-objects', '-c', 'user.useConfigOnly=true', 'cat-file', 'blob', oid],
    { cwd: worktree, env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const exited = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  child.once('close', (code, killed) => exited.resolve({ code, signal: killed }));
  let output = '', failure: Error | undefined;
  child.once('error', error => { failure = error; });
  child.stderr.setEncoding('utf8').on('data', (text: string) => { output = (output + text).slice(-2048); });
  const stop = () => { child.kill('SIGKILL'); };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    signal?.throwIfAborted();
    let written = 0;
    for await (const bytes of child.stdout as AsyncIterable<Buffer>) {
      signal?.throwIfAborted();
      if (bytes.length > size - written) throw new Error(`Git baseline blob ${oid} exceeded its expected size.`);
      for (let offset = 0; offset < bytes.length;) {
        const count = writeSync(fd, bytes, offset, bytes.length - offset);
        if (!count) throw new Error(`Git baseline blob ${oid} could not be spooled.`);
        offset += count;
      }
      written += bytes.length;
    }
    const result = await exited.promise;
    signal?.throwIfAborted();
    if (failure || result.code !== 0 || written !== size) {
      throw new Error(`Cannot read Git baseline blob ${oid}: ${failure?.message ?? (output.trim() || result.signal || result.code)}`);
    }
  } finally {
    signal?.removeEventListener('abort', stop);
    if (child.exitCode === null && child.signalCode === null) stop();
    await exited.promise;
  }
}

function gitSpoolInfo(path: string, written: BigIntStats, size: number, oid: string) {
  const info = stat(path);
  if (!info?.isFile() || identity(info) !== identity(written) || info.size !== BigInt(size)) {
    throw new Error(`Cannot read Git baseline blob ${oid}`);
  }
  return info;
}

export async function* gitObjectInputs(worktree: string, requested: readonly GitEntry[], format: string,
  spool: { directory: string; identity: string; bindInput(id: string | null): void },
  options: { signal?: AbortSignal; onBytes?: (bytes: number) => void } = {}):
  AsyncGenerator<{ oid: string; size: number; input: ContentInput }> {
  const { signal } = options;
  const oids = [...new Set(requested.map(entry => entry.oid))];
  function checkSpool() {
    if (directoryIdentity(spool.directory) !== spool.identity) throw new Error('The Git object spool was replaced.');
  }
  for (const { oid, size, bytes } of gitBlobs(worktree, oids, format, { limit: 1024 * 1024, limitFile: blobLimit, signal })) {
    if (bytes) {
      yield { oid, size, input: bytes };
      continue;
    }
    checkSpool();
    const temp = join(spool.directory, 'input');
    spool.bindInput(null);
    const fd = openSync(temp, 'wx', 0o600);
    let inputIdentity: string | undefined;
    try {
      let written: BigIntStats;
      try {
        inputIdentity = identity(fstatSync(fd, { bigint: true }));
        checkSpool();
        spool.bindInput(inputIdentity);
        await streamGitBlob(worktree, oid, fd, size, signal);
        written = fstatSync(fd, { bigint: true });
      } finally { closeSync(fd); }
      checkSpool();
      const info = gitSpoolInfo(temp, written, size, oid);
      yield { oid, size, input: { size, stream: visit => {
        checkSpool();
        readStableChunks(temp, info, chunk => { options.onBytes?.(chunk.length); visit(chunk); }, signal);
        checkSpool();
      } } };
    } finally {
      checkSpool();
      const current = stat(temp);
      if (current) {
        if (!current.isFile() || identity(current) !== inputIdentity) throw new Error('The reserved Git input was replaced.');
        rmSync(temp, { force: true });
      }
    }
  }
}

export function* gitObjectSources(root: string, worktree: string, requested: readonly GitEntry[], format: string,
  options: { signal?: AbortSignal; onEntry?: () => void; onBytes?: (bytes: number) => void }) {
  const objects = new Map<string, { object: string; size: number }>();
  const oids = [...new Set(requested.map(entry => entry.oid))];
  for (const { oid, size, bytes } of gitBlobs(worktree, oids, format,
    { limit: 1024 * 1024, limitFile: blobLimit, signal: options.signal })) {
    if (bytes) {
      const object = digest(bytes);
      yield { object, size, bytes };
      objects.set(oid, { object, size });
    } else {
      const temp = join(safeControl(root, false), `.git-object-${crypto.randomUUID()}`);
      const fd = openSync(temp, 'wx', 0o600);
      try {
        let written: BigIntStats;
        try {
          git(worktree, ['cat-file', 'blob', oid], { output: fd }).check();
          written = fstatSync(fd, { bigint: true });
        } finally { closeSync(fd); }
        const info = gitSpoolInfo(temp, written, size, oid);
        let source: ContentSource | undefined;
        objects.set(oid, hashStable(temp, info, { signal: options.signal, write: value => { source = value; } }));
        yield source!;
      } finally { rmSync(temp, { force: true }); }
    }
    options.onBytes?.(size);
    options.onEntry?.();
  }
  return objects;
}

export function visitGitBlobs(worktree: string, oids: string[], format: string, visit: (oid: string, bytes: Buffer) => void,
  options?: { limit: number; signal?: AbortSignal; large: (oid: string, size: number) => void }) {
  for (const { oid, size, bytes } of gitBlobs(worktree, oids, format, options)) {
    if (bytes) visit(oid, bytes);
    else if (options) options.large(oid, size);
    else {
      const bytes = git(worktree, ['cat-file', 'blob', oid], { maxBuffer: size + 1 }).check();
      if (bytes.length !== size) throw new Error(`Cannot read Git baseline blob ${oid}`);
      visit(oid, bytes);
    }
  }
}

function* gitBlobs(worktree: string, oids: string[], format: string,
  options?: { limit: number; limitFile?: number; signal?: AbortSignal }): Generator<{ oid: string; size: number; bytes?: Buffer }> {
  if (!oids.length) return;
  const info = git(worktree, ['cat-file', '--batch-check'], { input: `${oids.join('\n')}\n` }).text().split('\n');
  const limit = options?.limit ?? gitBufferLimit;
  let batch: string[] = [];
  let total = 0;
  function* flush() {
    if (!batch.length) return;
    options?.signal?.throwIfAborted();
    const bytes = git(worktree, ['cat-file', '--batch'], { input: `${batch.join('\n')}\n` }).check();
    let offset = 0;
    for (const desired of batch) {
      options?.signal?.throwIfAborted();
      const end = bytes.indexOf(10, offset);
      const [oid, type, sizeText] = bytes.toString('ascii', offset, end).split(' ');
      const size = Number(sizeText);
      const start = end + 1;
      if (oid !== desired || type !== 'blob' || !Number.isSafeInteger(size) || size < 0 || bytes[start + size] !== 10) {
        throw new Error(`Cannot read Git baseline blob ${desired}`);
      }
      yield { oid, size, bytes: bytes.subarray(start, start + size) };
      offset = start + size + 1;
    }
    batch = [];
    total = 0;
  }
  for (const [i, oid] of oids.entries()) {
    const [name, type, sizeText] = info[i]?.split(' ') ?? [];
    const size = Number(sizeText);
    if (name !== oid || type !== 'blob' || !Number.isSafeInteger(size) || size < 0 ||
      oid.length !== (format === 'sha1' ? 40 : 64)) throw new Error(`Unsupported or unavailable Git baseline blob: ${oid}`);
    const packetSize = size + 128; // Batch header and trailing newline.
    const large = packetSize > limit || (options?.limitFile !== undefined && size > options.limitFile);
    if (large || total + packetSize > limit || batch.length >= 4096) yield* flush();
    if (large) {
      options?.signal?.throwIfAborted();
      yield { oid, size };
      continue;
    }
    batch.push(oid);
    total += packetSize;
  }
  yield* flush();
}

