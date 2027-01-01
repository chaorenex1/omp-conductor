import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, fstatSync, mkdirSync, openSync, readFileSync, readSync,
  rmSync, writeFileSync, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, isAbsolute, join, toNamespacedPath } from 'node:path';
import { dlopen, ptr, read } from 'bun:ffi';
import { identity, stat } from '../baseline/baseline-git.ts';

export const blobLimit = 256 * 1024;
const windows = process.platform === 'win32';
const ownerPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const contentDigest = /^[0-9a-f]{64}$/;

export type ContentSource = {
  object: string;
  size: number;
  bytes?: Buffer;
  stream?(visit: (bytes: Buffer) => void): void;
  copy?(fd: number): void;
};
export type VerifyContentOptions = { signal?: AbortSignal; onBytes?: (bytes: number) => void };

/** The view is read-only and borrowed until the callback returns, before final source verification. */
export type ContentWindowVisit = (bytes: Buffer, offset: number) => void;

function mkdir(path: string) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
}

export function checkedContentPaths(root: string, create = false) {
  if (!isAbsolute(root)) throw new Error('The Conductor object store requires an absolute project root.');
  const omp = join(root, '.omp');
  const control = join(omp, 'conductor');
  const objects = join(control, 'objects');
  const file = join(control, 'objects.db');
  const paths = [root, omp, control, objects];
  const identities = paths.map((path, i) => {
    if (create && i && !stat(path)) mkdir(path);
    const info = stat(path);
    if (!info?.isDirectory() || !info.ino) throw new Error(`Missing, linked or non-directory Conductor object storage: ${path}`);
    return identity(info);
  });
  let walBytes = 0;
  function checkFiles() {
    let catalog: BigIntStats | undefined;
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const info = stat(file + suffix);
      if (info && (!info.isFile() || info.nlink !== 1n)) {
        throw new Error(`Conductor object catalog must be a single-link regular file: ${file + suffix}`);
      }
      if (!suffix) catalog = info;
      if (suffix === '-wal') walBytes = Number(info?.size ?? 0n);
    }
    return catalog;
  }
  function checkParents() {
    for (const [i, path] of paths.entries()) {
      const info = stat(path);
      if (!info?.isDirectory() || identity(info) !== identities[i]) throw new Error(`Conductor object storage identity changed: ${path}`);
    }
  }
  let catalog = checkFiles();
  return { file, objects, rootIdentity: identities[0]!, get catalogKey() {
    if (!catalog) throw new Error(`Missing Conductor object catalog: ${file}`);
    return `${identities[0]}/${identity(catalog)}`;
  }, bind() {
    checkParents();
    const next = checkFiles();
    if (catalog && (!next || identity(next) !== identity(catalog))) throw new Error(`Conductor object catalog was replaced: ${file}`);
    return catalog = next;
  }, check() {
    checkParents();
    const info = checkFiles();
    if (!catalog || !info || identity(info) !== identity(catalog)) throw new Error(`Conductor object catalog is missing or replaced: ${file}`);
    return walBytes;
  } };
}

export function assertObjectKey(digest: string, size?: number) {
  if (digest.length !== 64 || !contentDigest.test(digest)) throw new Error(`Invalid Conductor object digest: ${digest}`);
  if (size !== undefined && (!Number.isSafeInteger(size) || size < 0)) throw new Error(`Invalid Conductor object size: ${digest}`);
}

export function objectTempName(owner: string) {
  if (owner.length !== 36 || !ownerPattern.test(owner)) throw new Error('Invalid streaming object owner.');
  return `.tmp-${owner}`;
}

export function discardStreamObjectTemp(root: string, owner: string, rootIdentity?: string): void {
  const name = objectTempName(owner);
  const omp = join(root, '.omp'), control = join(omp, 'conductor'), objects = join(control, 'objects');
  const parents = [root, omp, control, objects];
  const bindings: string[] = [];
  for (const path of parents) {
    const info = stat(path);
    if (!info && rootIdentity === undefined) return;
    if (!info?.isDirectory() || !info.ino) throw new Error(`Cannot verify Conductor object storage: ${path}`);
    bindings.push(identity(info));
  }
  if (rootIdentity !== undefined && bindings[0] !== rootIdentity) throw new Error('The legacy object spool root identity changed.');
  const path = join(objects, name);
  const temp = stat(path);
  if (temp && (!temp.isFile() || !temp.ino || temp.nlink !== 1n)) {
    throw new Error('The stopped streaming object temporary path is not a single-link regular file.');
  }
  for (const [i, parent] of parents.entries()) {
    const info = stat(parent);
    if (!info?.isDirectory() || identity(info) !== bindings[i]) throw new Error('The legacy object spool parent identity changed.');
  }
  if (temp) {
    const current = stat(path);
    if (current && !unchanged(temp, current)) throw new Error('The legacy object spool file identity or version changed.');
    if (current) rmSync(path, { force: true });
  }
  // Removal may have preceded a crash before the directory was flushed.
  syncObjectDirectory(objects);
}

export function syncObjectDirectory(path: string) {
  if (windows) return; // Loose objects use a no-replace write-through rename on Windows.
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

let renameNoReplace: ((temp: string, destination: string) => boolean) | undefined;
function platformRename(): NonNullable<typeof renameNoReplace> {
  if (windows) {
    const { MoveFileExW, GetLastError } = dlopen('kernel32.dll', {
      MoveFileExW: { args: ['ptr', 'ptr', 'u32'], returns: 'i32' },
      GetLastError: { args: [], returns: 'u32' },
    }).symbols;
    return (temp, destination) => {
      const from = Buffer.from(`${toNamespacedPath(temp)}\0`, 'utf16le');
      const to = Buffer.from(`${toNamespacedPath(destination)}\0`, 'utf16le');
      if (MoveFileExW(ptr(from), ptr(to), 8)) return true; // MOVEFILE_WRITE_THROUGH, no replace.
      const code = GetLastError();
      if (code === 80 || code === 183) return false;
      throw new Error(`Cannot durably install Conductor loose object (Win32 ${code}): ${destination}`);
    };
  }
  if (process.platform === 'darwin') {
    const { renamex_np, __error } = dlopen('/usr/lib/libSystem.B.dylib', {
      renamex_np: { args: ['ptr', 'ptr', 'u32'], returns: 'i32' },
      __error: { args: [], returns: 'ptr' },
    }).symbols;
    return (temp, destination) => {
      if (renamex_np(ptr(Buffer.from(`${temp}\0`)), ptr(Buffer.from(`${destination}\0`)), 4) === 0) return true; // RENAME_EXCL.
      const code = read.i32(__error()!);
      if (code === 17) return false; // EEXIST.
      throw new Error(`Cannot atomically install Conductor loose object (errno ${code}): ${destination}`);
    };
  }
  if (process.platform !== 'linux') throw new Error('Conductor loose object storage is not supported on this platform.');
  const { renameat2, __errno_location } = dlopen('libc.so.6', {
    renameat2: { args: ['i32', 'ptr', 'i32', 'ptr', 'u32'], returns: 'i32' },
    __errno_location: { args: [], returns: 'ptr' },
  }).symbols;
  return (temp, destination) => {
    if (renameat2(-100, ptr(Buffer.from(`${temp}\0`)), -100, ptr(Buffer.from(`${destination}\0`)), 1) === 0) return true; // AT_FDCWD / RENAME_NOREPLACE.
    const code = read.i32(__errno_location()!);
    if (code === 17) return false; // EEXIST.
    throw new Error(`Cannot atomically install Conductor loose object (errno ${code}): ${destination}`);
  };
}

export function moveObjectNoReplace(temp: string, destination: string): boolean {
  return (renameNoReplace ??= platformRename())(temp, destination);
}

export function looseInfo(path: string, digest: string, size?: number) {
  const info = stat(path);
  if (!info) throw new Error(`Missing Conductor loose object: ${digest}`);
  if (!info.isFile() || !info.ino || info.nlink !== 1n || (size !== undefined && info.size !== BigInt(size))) {
    throw new Error(`Corrupt Conductor loose object (type or size): ${digest}`);
  }
  return info;
}

function unchanged(left: BigIntStats, right: BigIntStats): boolean {
  return identity(left) === identity(right) && left.size === right.size && left.mode === right.mode && left.nlink === right.nlink &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

export function assertLooseBinding(path: string, digest: string, size: number, expected: BigIntStats): void {
  if (!unchanged(expected, looseInfo(path, digest, size))) throw new Error(`Conductor loose object changed during read: ${digest}`);
}

const looseReadFlags = constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW);

export function visitLoose<T>(path: string, digest: string, size: number | undefined,
  visit: (fd: number, size: number, info: BigIntStats) => T): T {
  const info = looseInfo(path, digest, size);
  const length = Number(info.size);
  assertObjectKey(digest, length);
  const fd = openSync(path, looseReadFlags);
  try {
    if (!unchanged(info, fstatSync(fd, { bigint: true }))) throw new Error(`Conductor loose object replaced during read: ${digest}`);
    const result = visit(fd, length, info);
    if (!unchanged(info, fstatSync(fd, { bigint: true })) || !unchanged(info, looseInfo(path, digest, length))) {
      throw new Error(`Conductor loose object changed during read: ${digest}`);
    }
    return result;
  } finally { closeSync(fd); }
}

function looseWindows(digest: string, size: number, options?: VerifyContentOptions, visit?: ContentWindowVisit) {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(Math.min(size, blobLimit));
  let offset = 0;
  return {
    chunk,
    get offset() { return offset; },
    get length() { return Math.min(chunk.length, size - offset); },
    accept(count: number) {
      if (!count) throw new Error(`Short Conductor loose object read: ${digest}`);
      options?.signal?.throwIfAborted();
      const bytes = count === chunk.length ? chunk : chunk.subarray(0, count);
      hash.update(bytes);
      options?.onBytes?.(count);
      options?.signal?.throwIfAborted();
      visit?.(bytes, offset);
      options?.signal?.throwIfAborted();
      offset += count;
    },
    finish() {
      options?.signal?.throwIfAborted();
      if (hash.digest('hex') !== digest) throw new Error(`Corrupt Conductor loose object (digest): ${digest}`);
    },
  };
}

function verifyLooseSnapshot(path: string, digest: string, size?: number, options?: VerifyContentOptions, visit?: ContentWindowVisit) {
  options?.signal?.throwIfAborted();
  return visitLoose(path, digest, size, (fd, length, info) => {
    const window = looseWindows(digest, length, options, visit);
    while (window.offset < length) window.accept(readSync(fd, window.chunk, 0, window.length, window.offset));
    window.finish();
    return info;
  });
}

export function verifyLoose(path: string, digest: string, size?: number, options?: VerifyContentOptions) {
  return Number(verifyLooseSnapshot(path, digest, size, options).size);
}

export function streamLoose(path: string, digest: string, size: number, visit: ContentWindowVisit, options?: VerifyContentOptions): void {
  verifyLooseSnapshot(path, digest, size, options, visit);
}

export async function streamLooseAsync(path: string, digest: string, size: number, visit: ContentWindowVisit,
  options?: VerifyContentOptions): Promise<void> {
  options?.signal?.throwIfAborted();
  assertObjectKey(digest, size);
  const info = looseInfo(path, digest, size);
  const file = await open(path, looseReadFlags);
  try {
    if (!unchanged(info, await file.stat({ bigint: true }))) throw new Error(`Conductor loose object replaced during read: ${digest}`);
    const window = looseWindows(digest, size, options, visit);
    while (window.offset < size) {
      options?.signal?.throwIfAborted();
      window.accept((await file.read(window.chunk, 0, window.length, window.offset)).bytesRead);
    }
    window.finish();
    if (!unchanged(info, await file.stat({ bigint: true })) || !unchanged(info, looseInfo(path, digest, size))) {
      throw new Error(`Conductor loose object changed during read: ${digest}`);
    }
  } finally { await file.close(); }
  options?.signal?.throwIfAborted();
}

export function sealContentBytes(bytes: Buffer): Buffer {
  const body = Buffer.allocUnsafeSlow(bytes.length);
  body.set(bytes);
  return body;
}

export function snapshotSharedBytes(bytes: Buffer): Buffer {
  return bytes.buffer instanceof SharedArrayBuffer ? sealContentBytes(bytes) : bytes;
}

export function verifyBytes<T extends Uint8Array>(bytes: T, digest: string, size: number): T {
  if (bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw new Error(`Corrupt Conductor object (size or digest): ${digest}`);
  }
  return bytes;
}

export function readLoose(path: string, digest: string, size: number) {
  return visitLoose(path, digest, size, fd => verifyBytes(readFileSync(fd), digest, size));
}

export class LooseObjectCollision extends Error {}

export type StagedLoose = {
  object: string; installed: boolean;
  install(): void; verifyExisting(): void; stillVerified(): boolean; close(): void;
};

/** Keep a new loose object private until an uncommitted catalog insertion wins. */
export function stageLoose(objects: string, source: Omit<ContentSource, 'object'> & { object?: string }, temporary: string | undefined,
  options: VerifyContentOptions & { bindTemporary?: (identity: string | null) => void; reuse: (digest: string) => boolean },
  check: () => unknown): StagedLoose | string {
  const { size, bytes, stream, copy } = source;
  let object = source.object;
  // A caller-supplied buffer can be hashed before making any spool. If the caller supplies
  // a temporary binding callback, keep the measured bytes independent of that callback.
  const measured = object === undefined && bytes
    ? (options.bindTemporary ? sealContentBytes(bytes) : snapshotSharedBytes(bytes)) : undefined;
  if (measured) object = createHash('sha256').update(measured).digest('hex');
  if (object !== undefined && options.reuse(object)) {
    if (bytes && !measured) verifyBytes(snapshotSharedBytes(bytes), object, size);
    return object;
  }
  let destination = object === undefined ? undefined : join(objects, object);
  let proof: BigIntStats | undefined;
  let temp: string | undefined;
  let token: string | undefined;
  let installed = false;
  let sealed: BigIntStats | undefined;
  function verifyExisting() {
    proof = verifyLooseSnapshot(destination!, object!, size, options);
    syncObjectDirectory(objects);
  }
  function close() {
    if (!temp || !token) return;
    check();
    const current = stat(temp);
    if (!current) return;
    if (!current.isFile() || current.nlink !== 1n || identity(current) !== token) {
      throw new Error(`Conductor loose object temporary was replaced: ${object}`);
    }
    rmSync(temp);
    temp = undefined;
  }
  try {
    if (destination && stat(destination)) verifyExisting();
    else {
      temp = join(objects, temporary ?? objectTempName(crypto.randomUUID()));
      if (options.bindTemporary) {
        // The next exclusive open may reuse an inode from the previous stream.
        options.bindTemporary(null);
        check();
      }
      const fd = openSync(temp, 'wx', 0o600);
      try {
        token = identity(fstatSync(fd, { bigint: true }));
        options.bindTemporary?.(token);
        if (bytes) {
          const body = measured ?? verifyBytes(snapshotSharedBytes(bytes), object!, size);
          writeFileSync(fd, body);
        } else if (stream) {
          const hash = createHash('sha256');
          let written = 0;
          stream(view => {
            options.signal?.throwIfAborted();
            if (view.length > size - written) throw new Error(`Conductor object stream exceeded its size: ${object}`);
            const chunk = snapshotSharedBytes(view);
            hash.update(chunk);
            writeFileSync(fd, chunk);
            written += chunk.length;
          });
          const digest = hash.digest('hex');
          if (written !== size || (object !== undefined && digest !== object)) {
            throw new Error(`Corrupt Conductor object stream: ${object ?? digest}`);
          }
          object = digest;
        } else if (copy && object !== undefined) copy(fd);
        else throw new Error(`Missing streaming source for Conductor object: ${object}`);
        options.signal?.throwIfAborted();
        fsyncSync(fd);
        sealed = fstatSync(fd, { bigint: true });
        if (!sealed.isFile() || sealed.nlink !== 1n || sealed.size !== BigInt(size)) {
          throw new Error(`Truncated or replaced Conductor loose object write: ${object}`);
        }
      } finally { closeSync(fd); }
      // An externally supplied fd copier may seek or write its own bytes.
      if (!bytes && !stream) {
        const verified = verifyLooseSnapshot(temp, object!, size, { signal: options.signal });
        if (!unchanged(sealed, verified)) throw new Error(`Conductor loose object temporary changed: ${object}`);
      }
    }
    options.signal?.throwIfAborted();
  } catch (error) { close(); throw error; }
  destination ??= join(objects, object!);
  function stillVerified() {
    if (!proof) return false;
    const current = stat(destination!);
    return !!current && unchanged(proof, current);
  }
  return {
    object: object!,
    get installed() { return installed; },
    install() {
      if (proof) {
        if (!stillVerified()) throw new Error(`Verified Conductor loose object changed before installation: ${object}`);
        return;
      }
      check();
      const current = stat(temp!);
      if (!current || !unchanged(sealed!, current)) throw new Error(`Conductor loose object temporary changed: ${object}`);
      const sourceDir = dirname(temp!);
      if (!moveObjectNoReplace(temp!, destination!)) throw new LooseObjectCollision(destination);
      installed = true;
      temp = undefined;
      const published = looseInfo(destination!, object!, size);
      // Rename may change ctime, but it must preserve the sealed file and its bytes.
      if (identity(published) !== identity(sealed!) || published.mtimeNs !== sealed!.mtimeNs || published.mode !== sealed!.mode) {
        throw new Error(`Conductor loose object changed during installation: ${object}`);
      }
      syncObjectDirectory(objects);
      if (sourceDir !== objects) syncObjectDirectory(sourceDir);
      if (!unchanged(published, looseInfo(destination!, object!, size))) {
        throw new Error(`Conductor loose object changed during installation: ${object}`);
      }
    },
    verifyExisting, stillVerified, close,
  };
}
