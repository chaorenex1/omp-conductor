import { dlopen, read, type Pointer } from 'bun:ffi';
import { closeSync, constants as fs, fstatSync, readFileSync } from 'node:fs';
import { constants as os } from 'node:os';
import { basename, resolve } from 'node:path';

const darwin = process.platform === 'darwin';
const supportedAbi = (darwin || process.platform === 'linux') && (process.arch === 'x64' || process.arch === 'arm64');
const atCwd = darwin ? -2 : -100;
const noFollow = fs.O_NOFOLLOW | (darwin ? 0x1000000 : 0x80000); // O_CLOEXEC
const directoryFlags = fs.O_DIRECTORY | noFollow;
const openAt = { args: ['i32', 'ptr', 'i32'], returns: 'i32' } as const;
const statFs = { args: ['i32', 'ptr'], returns: 'i32' } as const;
const errnoLocation = { args: [], returns: 'ptr' } as const;
const flock = { args: ['i32', 'i32'], returns: 'i32' } as const;
const mkdirat = { args: ['i32', 'ptr', 'u32'], returns: 'i32' } as const;
const createAt = { args: ['i32', 'ptr', 'i32', 'u32'], returns: 'i32' } as const;
const unlinkat = { args: ['i32', 'ptr', 'i32'], returns: 'i32' } as const;
const rename = { args: ['i32', 'ptr', 'i32', 'ptr', 'u32'], returns: 'i32' } as const;

type Libc = {
  open(parent: number, path: Buffer, flags: number): number;
  create(parent: number, path: Buffer, flags: number, mode: number): number;
  unlink(parent: number, path: Buffer, flags: number): number;
  stat(fd: number, buffer: Buffer): number;
  lock(fd: number, flags: number): number;
  mkdir(parent: number, path: Buffer, mode: number): number;
  move(parent: number, leaf: Buffer, destination: number, name: Buffer, flags: number): number;
  errno(): Pointer | bigint | null;
  close(): void;
};
function openLibc(): Libc {
  if (!supportedAbi) throw new Error('No dirfd probe ABI for this platform and architecture');
  if (darwin) {
    const path = '/usr/lib/libSystem.B.dylib';
    // The fixed-argument wrapper is required for Darwin arm64's variadic ABI.
    const common = { openat: openAt, __openat: createAt, unlinkat, flock, mkdirat, renameatx_np: rename, __error: errnoLocation };
    // Darwin x86-64 exports both statfs layouts; arm64 has only the modern one.
    if (process.arch === 'x64') {
      const library = dlopen(path, { ...common, 'fstatfs$INODE64': statFs });
      const api = library.symbols;
      return { open: api.openat, create: api.__openat, unlink: api.unlinkat, stat: api['fstatfs$INODE64'], lock: api.flock, mkdir: api.mkdirat,
        move: api.renameatx_np, errno: api.__error, close: () => library.close() };
    }
    const library = dlopen(path, { ...common, fstatfs: statFs });
    const api = library.symbols;
    return { open: api.openat, create: api.__openat, unlink: api.unlinkat, stat: api.fstatfs, lock: api.flock, mkdir: api.mkdirat,
      move: api.renameatx_np, errno: api.__error, close: () => library.close() };
  }
  const library = dlopen('libc.so.6', { openat: createAt, fstatfs: statFs, flock, mkdirat, unlinkat, renameat2: rename, __errno_location: errnoLocation });
  const api = library.symbols;
  return { open: (parent, name, flags) => api.openat(parent, name, flags, 0),
    create: api.openat, unlink: api.unlinkat, stat: api.fstatfs, lock: api.flock, mkdir: api.mkdirat,
    move: api.renameat2, errno: api.__errno_location, close: () => library.close() };
}

type Signal = 'path-lookup' | 'identity-changed' | 'mount-changed' | 'handle-loss' | 'probe-unavailable';
export class PosixProbeError extends Error {
  constructor(readonly path: string, readonly signal: Signal, reason: string, readonly errno?: number, options?: ErrorOptions) {
    super(reason, options);
  }
}

type Details = { serial: string; mount: string; fileSystem: string; flags: number };
export type PosixDirectory = { path: string; fileId: string; volumeSerial: string; mountIdentity: string };
type Binding = { fd: number; observation: PosixDirectory; details: Details };
export type PosixNameSample = { name: string; result: 'same-directory' | 'different-directory' | 'absent' | 'unresolved' };

export const posixProtection = {
  create: { mechanism: 'Exclusive installation of a synced file or mkdirat under the cooperative worktree lock',
    gap: 'No continuous protection for ancestors, the new name, or the created object and its contents.' },
  replace: { mechanism: 'Recheck inode and content, then atomically rename a synced file under the cooperative worktree lock',
    gap: 'No conditional replacement that preserves the expected inode, name, contents, and writable mappings through settlement.' },
  move: { mechanism: darwin ? 'renameatx_np(RENAME_EXCL) can check destination absence on a supporting volume' :
    'renameat2(RENAME_NOREPLACE) can check destination absence on a supporting volume',
    gap: 'The no-replace primitive does not compare the source inode or retain either name, parent chain, or subtree.' },
  delete: { mechanism: 'Exclusive rename of the verified original to private recovery storage under the cooperative worktree lock',
    gap: 'Neither the compared object nor continued absence is protected against another writer.' },
} as const;
export const posixLossSignals = ['path-lookup', 'identity-changed', 'mount-changed', 'handle-loss', 'probe-unavailable', 'unobservable-name-or-content-race'] as const;
export const posixLeaseBounds = 'Dirfds retain objects, not their bindings or their content. Checks sample the actual kernel namespace; ' +
  'changes and reversions between samples may be invisible. Advisory locks do not exclude independent writers.';

function utf8(name: string) {
  const bytes = Buffer.from(`${name}\0`, 'utf8');
  if (name.includes('\0') || name !== bytes.toString('utf8', 0, bytes.length - 1)) throw new Error('Path is not losslessly representable in UTF-8');
  return bytes;
}

function leaf(name: string) {
  if (!name || name.includes('/') || name === '.' || name === '..') throw new Error('Expected one POSIX path component');
  return utf8(name);
}

/** Holds actual directory descriptors. Serialization is explicit and covers cooperating publishers only. */
export class PosixWorktree {
  readonly #libc: Libc;
  readonly #bindings: Binding[] = [];
  readonly #stat = Buffer.alloc(darwin ? 2168 : 120); // LP64 struct statfs, with Darwin's modern layout
  #closed = false;
  #loss?: unknown;

  constructor(readonly root: string, observed: (directory: PosixDirectory) => void = () => {}) {
    if (!root.startsWith('/') || root !== resolve(root)) throw new PosixProbeError(root, 'path-lookup', 'Expected a normalized absolute POSIX path');
    try { this.#libc = openLibc(); }
    catch (error) { throw new PosixProbeError(root, 'probe-unavailable', `POSIX directory APIs unavailable: ${String(error)}`, undefined, { cause: error }); }
    try {
      let path = '/';
      const bind = (parent: number, name: string) => {
        const fd = this.#open(parent, name, path);
        let binding;
        try { binding = this.#describe(fd, path); }
        catch (error) { closeSync(fd); throw error; }
        this.#bindings.push(binding);
        observed(binding.observation);
        return fd;
      };
      let parent = bind(atCwd, '/');
      for (const name of root.slice(1).split('/')) {
        if (!name) continue;
        path = path === '/' ? `/${name}` : `${path}/${name}`;
        parent = bind(parent, name);
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #open(parent: number, name: string, path: string) {
    const errno = this.#libc.errno();
    let bytes;
    try { bytes = utf8(name); }
    catch (error) { throw new PosixProbeError(path, 'path-lookup', 'Invalid POSIX path component encoding', undefined, { cause: error }); }
    // No mode argument is used: this is not a creating (variadic) openat call.
    const fd = this.#libc.open(parent, bytes, directoryFlags);
    if (fd < 0) throw new PosixProbeError(path, 'path-lookup', 'openat(O_DIRECTORY | O_NOFOLLOW) rejected the path', errno ? read.i32(errno) : undefined);
    return fd;
  }

  #describe(fd: number, path: string): Binding {
    let info;
    try { info = fstatSync(fd, { bigint: true }); }
    catch (error) { throw new PosixProbeError(path, 'handle-loss', 'fstat failed on the observed directory', undefined, { cause: error }); }
    if (!info.isDirectory() || info.ino === 0n) throw new PosixProbeError(path, 'identity-changed', 'Descriptor does not identify a directory inode');
    const errno = this.#libc.errno();
    const stat = this.#stat;
    if (this.#libc.stat(fd, stat) !== 0) throw new PosixProbeError(path, 'handle-loss', 'fstatfs failed on the observed directory', errno ? read.i32(errno) : undefined);
    const fsid = darwin ? 48 : 56;
    const serial = `${info.dev.toString(16)}:${stat.toString('hex', fsid, fsid + 8)}`;
    const flags = stat.readUInt32LE(darwin ? 64 : 80);
    let mount: string, fileSystem: string;
    if (darwin) {
      fileSystem = stat.toString('utf8', 72, 88).split('\0', 1)[0];
      mount = stat.toString('utf8', 88, 1112).split('\0', 1)[0];
    } else {
      fileSystem = `0x${stat.readBigUInt64LE(0).toString(16)}`;
      try { mount = /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1] ?? ''; }
      catch (error) { throw new PosixProbeError(path, 'probe-unavailable', 'Cannot read the descriptor mount ID from procfs', undefined, { cause: error }); }
    }
    if (!mount || !fileSystem) throw new PosixProbeError(path, 'mount-changed', 'Volume or mount identity is unavailable');
    return { fd, observation: { path, fileId: info.ino.toString(16), volumeSerial: serial, mountIdentity: `${serial}:${mount}` },
      details: { serial, mount, fileSystem, flags } };
  }

  #checkOpen(parent: number, name: string, expected: Binding) {
    const path = expected.observation.path;
    const fd = this.#open(parent, name, path);
    try {
      const actual = this.#describe(fd, path);
      if (actual.observation.mountIdentity !== expected.observation.mountIdentity ||
          actual.details.fileSystem !== expected.details.fileSystem || actual.details.flags !== expected.details.flags) {
        throw new PosixProbeError(path, 'mount-changed', 'Directory mount, volume, or filesystem flags changed');
      }
      if (actual.observation.fileId !== expected.observation.fileId) {
        throw new PosixProbeError(path, 'identity-changed', 'Directory name or parent no longer resolves to the pinned inode');
      }
    } finally { closeSync(fd); }
  }

  verify() {
    const root = this.#last();
    try {
      for (let i = this.#bindings.length - 1; i > 0; --i) {
        const child = this.#bindings[i], parent = this.#bindings[i - 1];
        this.#checkOpen(parent.fd, basename(child.observation.path), child);
        this.#checkOpen(child.fd, '..', parent);
      }
      this.#checkOpen(atCwd, '/', this.#bindings[0]);
      return root.observation;
    } catch (error) {
      this.#loss = error;
      throw error;
    }
  }

  #last() {
    if (this.#closed) throw new PosixProbeError(this.root, 'handle-loss', 'Directory observation has closed');
    if (this.#loss) throw this.#loss;
    return this.#bindings.at(-1)!;
  }

  get rootFd() { return this.#last().fd; }

  serialize(fd?: number) {
    const root = this.rootFd;
    const errno = this.#libc.errno();
    if (this.#libc.lock(fd ?? root, 6) !== 0) { // LOCK_EX | LOCK_NB; released on close
      throw new PosixProbeError(this.root, 'handle-loss', 'Cannot acquire the worktree publication lock', errno ? read.i32(errno) : undefined);
    }
  }

  child(parent: number, name: string, kind: 'directory' | 'file' | 'update') {
    this.#last();
    const flags = kind === 'directory' ? directoryFlags : noFollow | fs.O_NONBLOCK | (kind === 'update' ? fs.O_RDWR : fs.O_RDONLY);
    const errno = this.#libc.errno();
    const fd = this.#libc.open(parent, leaf(name), flags);
    if (fd >= 0) return fd;
    const code = errno ? read.i32(errno) : undefined;
    if (code === os.errno.ENOENT) return;
    throw new PosixProbeError(name, 'path-lookup', `Cannot open ${kind} without following links (errno ${code}): ${name}`, code);
  }

  createFile(parent: number, name: string) {
    this.#last();
    const errno = this.#libc.errno();
    const fd = this.#libc.create(parent, leaf(name), noFollow | fs.O_CREAT | fs.O_EXCL | fs.O_RDWR, 0o600);
    if (fd < 0) throw new Error(`Cannot create protected staging file (errno ${errno && read.i32(errno)}): ${name}`);
    return fd;
  }

  unlinkFile(parent: number, name: string) {
    this.#last();
    const errno = this.#libc.errno();
    if (this.#libc.unlink(parent, leaf(name), 0) !== 0)
      throw new Error(`Cannot remove protected staging file (errno ${errno && read.i32(errno)}): ${name}`);
  }

  mkdir(parent: number, name: string) {
    this.#last();
    const errno = this.#libc.errno();
    if (this.#libc.mkdir(parent, leaf(name), 0o777) !== 0)
      throw new Error(`Cannot create worktree directory (errno ${errno && read.i32(errno)}): ${name}`);
  }

  rename(from: number, oldName: string, to: number, newName: string, replace = false) {
    this.#last();
    const errno = this.#libc.errno();
    const flags = replace ? 0 : darwin ? 4 : 1; // RENAME_EXCL (Darwin) / RENAME_NOREPLACE (Linux)
    if (this.#libc.move(from, leaf(oldName), to, leaf(newName), flags) !== 0)
      throw new Error(`Cannot rename worktree entry (errno ${errno && read.i32(errno)}): ${oldName} -> ${newName}`);
  }

  volume() {
    const { serial, mount, fileSystem, flags } = this.#last().details;
    if (darwin) return { serial, fileSystem, flags };
    // fstatfs is descriptor-relative; mountinfo adds the actual type name (not a guess from the magic alone).
    let entry: string | undefined;
    try { entry = readFileSync('/proc/self/mountinfo', 'utf8').split('\n').find(line => line.startsWith(`${mount} `)); }
    catch (error) { throw new PosixProbeError(this.root, 'probe-unavailable', 'Cannot read Linux mount information', undefined, { cause: error }); }
    const fsType = entry?.split(' - ', 2)[1]?.split(' ', 1)[0];
    if (!fsType) throw new PosixProbeError(this.root, 'mount-changed', `Descriptor mount ${mount} (${fileSystem}) is not listed in this namespace`);
    return { serial, fileSystem: fsType, flags };
  }

  nameSamples(): PosixNameSample[] {
    const binding = this.#last();
    const parent = this.#bindings.at(-2);
    if (!parent) return [];
    const name = basename(this.root);
    const names = new Set([name.normalize('NFC'), name.normalize('NFD'), name.replace(/[a-z]/i,
      letter => letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase())]);
    names.delete(name);
    return [...names].map(name => {
      try {
        this.#checkOpen(parent.fd, name, binding);
        return { name, result: 'same-directory' };
      } catch (error) {
        if (!(error instanceof PosixProbeError)) throw error;
        if (error.errno === os.errno.ENOENT) return { name, result: 'absent' };
        if (error.signal === 'identity-changed' || error.signal === 'mount-changed') return { name, result: 'different-directory' };
        return { name, result: 'unresolved' };
      }
    });
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    try {
      const errors: unknown[] = [];
      for (const { fd } of this.#bindings.reverse()) {
        try { closeSync(fd); } catch (error) { errors.push(error); }
      }
      this.#bindings.length = 0;
      if (errors.length) throw new AggregateError(errors, 'Cannot release POSIX directory observations');
    } finally { this.#libc.close(); }
  }
}
