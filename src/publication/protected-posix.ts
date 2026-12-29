import { constants as buffer } from 'node:buffer';
import { accessSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync,
  statfsSync, unlinkSync, writeFileSync, writeSync, type BigIntStats } from 'node:fs';
import { constants as os } from 'node:os';
import { join } from 'node:path';
import { directoryMode, executableMode, fileMode } from '../baseline/baseline-files.ts';
import { digest, identity, stat } from '../baseline/baseline-git.ts';
import { readContentAsync, withContentReader, writeContent, type ContentLocation } from '../storage/content-objects.ts';
import { PosixProbeError, PosixWorktree, posixProtection } from './posix-worktree.ts';
import { diskFingerprint, type DiskInspection, type DiskItem, type DiskOptions, type DiskReceipt, type DiskWindow,
  type Plan, type ProtectedWorktree, type PublicationDiskInspection, type PublicationDiskObservation } from './protected-disk.ts';
import { DiskProtectionError } from './worktree-capabilities.ts';

type Entry = NonNullable<Plan['delta']['before']>;
type Directory = { fd: number; path: string; id: string };
type Image = { identity: string; stamp: string; fingerprint: string; mode: number; permissions: number; bytes?: Buffer };
const control = '.omp/conductor';
const stamp = (info: BigIntStats) => `${info.ctimeNs}:${info.mtimeNs}:${info.size}`;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const stale = (reason: string): never => { throw new DiskProtectionError('STALE', reason); };
const leafOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const flags = constants.W_OK | constants.X_OK;

function image(fd: number, path: string, directory: boolean, device: bigint, keep = false): Image {
  const info = fstatSync(fd, { bigint: true });
  if (!info.ino || info.dev !== device || (directory ? !info.isDirectory() :
    !info.isFile() || info.nlink !== 1n || (info.mode & 0o7000n) !== 0n)) {
    throw new DiskProtectionError('UNSUPPORTED', `Expected a same-volume directory or single-link regular file without special bits: ${path}`);
  }
  if (!directory && info.size > BigInt(buffer.MAX_LENGTH)) {
    throw new DiskProtectionError('UNSUPPORTED', `Original file exceeds the runtime buffer limit: ${path}`);
  }
  const mode = directory ? directoryMode : info.mode & 0o100n ? executableMode : fileMode;
  const bytes = directory ? undefined : readFileSync(fd);
  if (bytes && (BigInt(bytes.length) !== info.size || stamp(fstatSync(fd, { bigint: true })) !== stamp(info))) {
    stale(`File changed during inspection: ${path}`);
  }
  return { identity: identity(info), stamp: stamp(info), mode, permissions: Number(info.mode & 0o777n),
    fingerprint: `${mode}:${bytes?.length ?? 0}:${bytes ? digest(bytes) : ''}`, ...(keep && { bytes }) };
}

function assertImage(path: string, actual: Image | null, id: string | null, fingerprint: string | null) {
  if ((actual?.identity ?? null) !== id) stale(`Original object identity changed: ${path}`);
  if ((actual?.fingerprint ?? null) !== fingerprint) stale(`Original contents or mode changed: ${path}`);
}

/** One lock for every Conductor scope under this Git worktree, including inspection and recovery.
 * Dirfds bind the actual parents. They do not prevent independent applications changing names. */
class Tree {
  readonly dirs = new Map<string, Directory>();
  readonly device: bigint;
  readonly volume: string;
  readonly root: PosixWorktree;
  readonly repository: PosixWorktree;
  private closed = false;
  private catalogueIdentity?: string;

  constructor(readonly baseline: ProtectedWorktree, readonly options: DiskOptions) {
    const cap = baseline.worktreeCapabilities;
    if (!cap?.volume || cap.issue || cap.platform !== process.platform || cap.root !== baseline.root || !baseline.diskIdentities) {
      throw new DiskProtectionError('UNSUPPORTED', 'A POSIX baseline with original directory and file identities is required.');
    }
    this.volume = cap.volume.serial;
    this.repository = new PosixWorktree(baseline.repository.worktree);
    this.root = this.repository;
    try {
      this.repository.serialize();
      if (baseline.root !== baseline.repository.worktree) this.root = new PosixWorktree(baseline.root);
      const info = fstatSync(this.root.rootFd, { bigint: true });
      this.device = info.dev;
      if (identity(info) !== baseline.rootIdentity || identity(fstatSync(this.repository.rootFd, { bigint: true })) !== baseline.repository.worktreeIdentity ||
          this.root.volume().serial !== this.volume) stale('Original project, volume or Git worktree changed');
      this.dirs.set('', { path: '', fd: this.root.rootFd, id: baseline.rootIdentity });
    } catch (error) {
      this.close();
      if (error instanceof PosixProbeError && error.errno === os.errno.EAGAIN)
        throw new DiskProtectionError('BUSY', 'Another publisher holds this Git worktree.', { cause: error });
      throw error;
    }
  }

  expected(path: string) {
    const ids = this.options.identities;
    return ids && Object.hasOwn(ids, path) ? ids[path] : Object.hasOwn(this.baseline.diskIdentities!, path) ? this.baseline.diskIdentities![path] : null;
  }

  directory(path: string, expected = this.expected(path)): Directory {
    const cached = this.dirs.get(path);
    if (cached) return cached;
    const parent = this.directory(parentOf(path));
    const fd = this.root.child(parent.fd, leafOf(path), 'directory');
    if (fd === undefined) return stale(`Missing original parent: ${path}`);
    try {
      const id = image(fd, path, true, this.device).identity;
      if (id !== expected && !(path === '.omp' || path === control || path === `${control}/objects`)) {
        stale(`Original parent identity changed: ${path}`);
      }
      const dir = { path, fd, id };
      this.dirs.set(path, dir);
      return dir;
    } catch (error) { closeSync(fd); throw error; }
  }

  read(path: string, directory = false, keep = false): Image | null {
    const parent = this.directory(parentOf(path));
    const fd = this.root.child(parent.fd, leafOf(path), directory ? 'directory' : 'file');
    if (fd === undefined) return null;
    try { return image(fd, path, directory, this.device, keep); }
    finally { closeSync(fd); }
  }

  checkContentBinding(entry: Entry): void {
    this.root.verify();
    const storage = this.directory(control);
    const dir = join(this.baseline.root, control);
    const parent = stat(dir);
    const info = stat(join(dir, 'objects.db'));
    if (!parent?.isDirectory() || identity(parent) !== storage.id || !info?.isFile() || !info.ino || info.nlink !== 1n) {
      return stale(`Missing or replaced content catalog for ${entry.path}`);
    }
    const id = identity(info);
    this.catalogueIdentity ??= id;
    if (id !== this.catalogueIdentity) stale(`Content catalog changed for ${entry.path}`);
  }

  private checkedLoose(entry: Entry, keep: boolean) {
    const source = this.read(`${control}/objects/${entry.object!}`, false, keep);
    if (!source || source.fingerprint !== `${fileMode}:${entry.size}:${entry.object!}`) {
      return stale(`Content object is missing or invalid: ${entry.path}`);
    }
    return source;
  }

  verifyContent(entry: Entry): ContentLocation['kind'] {
    const oid = entry.object!;
    try {
      this.checkContentBinding(entry);
      const kind = withContentReader(this.baseline.root, reader => {
        const { kind } = reader.locate(oid, entry.size);
        if (kind === 'loose') this.checkedLoose(entry, false);
        else if (kind === 'blob') reader.readBlob(oid, entry.size, 'materialized');
        else reader.verify(oid, entry.size);
        return kind;
      });
      this.checkContentBinding(entry);
      return kind;
    } catch (error) {
      if (error instanceof DiskProtectionError) throw error;
      throw new DiskProtectionError('STALE', `Cannot verify content object ${oid}: ${message(error)}`, { cause: error });
    }
  }

  content(entry: Entry, loose: boolean, keep: boolean) {
    const oid = entry.object!;
    this.checkContentBinding(entry);
    const bytes = withContentReader(this.baseline.root, reader => {
      if (!loose) return reader.readBlob(oid, entry.size, 'materialized');
      if (reader.locate(oid, entry.size).kind !== 'loose') return stale(`Content object storage changed: ${oid}`);
      return this.checkedLoose(entry, keep).bytes;
    });
    this.checkContentBinding(entry);
    return bytes;
  }

  capture(entry: Entry, live: Image) {
    if (diskFingerprint(entry) === live.fingerprint) return entry;
    if (!live.bytes || live.mode !== entry.mode) {
      throw new DiskProtectionError('UNSUPPORTED', `Cannot capture changed mode or directory: ${entry.path}`);
    }
    return { ...entry, size: live.bytes.length, object: writeContent(this.baseline.root, live.bytes) };
  }

  verify() {
    if (this.closed) throw new DiskProtectionError('PROTECTION_LOST', 'The worktree lock has been released.');
    this.repository.verify();
    if (this.root !== this.repository) this.root.verify();
    for (const { path, id } of this.dirs.values()) {
      if (!path) continue;
      const info = stat(join(this.baseline.root, path));
      if (!info?.isDirectory() || identity(info) !== id) stale(`Original parent identity changed: ${path}`);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { for (const { path, fd } of this.dirs.values()) if (path) closeSync(fd); }
    finally {
      try { if (this.root !== this.repository) this.root.close(); }
      finally { this.repository.close(); }
    }
  }
}

function bind<T>(baseline: ProtectedWorktree, options: DiskOptions, prepare: (tree: Tree) => T): T {
  let tree: Tree | undefined;
  try { tree = new Tree(baseline, options); return prepare(tree); }
  catch (error) {
    tree?.close();
    if (error instanceof DiskProtectionError) throw error;
    throw new DiskProtectionError('UNSUPPORTED', message(error), { cause: error });
  }
}

export function inspectPosix(baseline: ProtectedWorktree, plans: Map<string, Plan>, options: DiskOptions): DiskInspection {
  return bind(baseline, options, tree => {
    const entries = new Map<string, { entry: Entry | null; identity: string | null }>();
    const absentDirs = new Set([...plans.values()].filter(p => p.directory && !p.delta.before).map(p => p.path));
    const checks: (() => void)[] = [];
    for (const { path, parentPath, directory, delta: { before } } of plans.values()) {
      const id = tree.expected(path);
      if (!!before !== !!id) stale(`Missing or unexpected original object identity: ${path}`);
      if (absentDirs.has(parentPath)) {
        if (before) stale(`Expected absent parent: ${path}`);
        entries.set(path, { entry: null, identity: null });
        continue;
      }
      const live = tree.read(path, directory, true);
      if ((live?.identity ?? null) !== id) stale(`Original object identity changed: ${path}`);
      const entry = live && before ? tree.capture(before, live) : null;
      const fingerprint = diskFingerprint(entry);
      entries.set(path, { entry, identity: id });
      checks.push(() => assertImage(path, tree.read(path, directory), id, fingerprint));
    }
    return { entries, verify() { tree.verify(); for (const check of checks) check(); }, async close() { tree.close(); } };
  });
}

function retirement(path: string | null) {
  if (!path || !/^\.omp\/conductor\/retired-[a-f0-9-]{36}$/.test(path)) return stale('Invalid publication retirement name');
  return path;
}

function validateItem(tree: Tree, item: DiskItem, plan: Plan, index: number) {
  if (item.index !== index || item.path !== plan.path || item.operation !== plan.operation || item.parentPath !== plan.parentPath ||
      item.volumeSerial !== tree.volume || item.beforeFingerprint !== diskFingerprint(plan.delta.before) ||
      item.afterFingerprint !== diskFingerprint(plan.delta.after) || item.mechanism !== posixProtection[item.movePeer ? 'move' : item.operation].mechanism ||
      (!!item.temporary !== (item.operation === 'delete' || !!item.movePeer))) stale(`Invalid journaled POSIX operation: ${item.path}`);
  if (item.temporary) retirement(item.temporary);
}

export function observePosix(baseline: ProtectedWorktree, plans: Map<string, Plan>, items: readonly DiskItem[], options: DiskOptions): PublicationDiskInspection {
  return bind(baseline, options, tree => {
    if (plans.size !== items.length) stale('Publication write set does not match its journal');
    const absent = new Set<string>();
    const checks: (() => void)[] = [];
    function observe(path: string, dir: boolean, keep = false) {
      const actual = tree.read(path, dir, keep);
      const id = actual?.identity ?? null, fingerprint = actual?.fingerprint ?? null;
      checks.push(() => assertImage(path, tree.read(path, dir), id, fingerprint));
      return actual;
    }
    const evidence = (img: Image | null) => img && ({ identity: img.identity, stamp: img.stamp, fingerprint: img.fingerprint });
    const observations = items.map((item, index): PublicationDiskObservation => {
      const { path, parentPath } = item;
      const plan = plans.get(path);
      if (!plan) return stale(`Unexpected path in publication journal: ${path}`);
      validateItem(tree, item, plan, index);
      plans.delete(path);
      try {
        const parent = absent.has(parentPath) ? null : tree.directory(parentPath);
        const live = parent ? observe(path, plan.directory, true) : null;
        if (plan.directory) {
          if (live) tree.directory(path, live.identity);
          else absent.add(path);
        }
        const temp = item.temporary ? observe(item.temporary, false) : null;
        let external: Entry | null = null;
        if (item.operation === 'replace' && live && live.identity === item.beforeIdentity && live.fingerprint !== item.beforeFingerprint) {
          external = live.fingerprint === item.afterFingerprint ? plan.delta.after : tree.capture(plan.delta.before!, live);
        }
        return { parentIdentity: parent?.id ?? null, parentStamp: parent && stamp(fstatSync(parent.fd, { bigint: true })),
          live: evidence(live), temporary: evidence(temp), external };
      } catch (error) {
        return { parentIdentity: null, parentStamp: null, live: null, temporary: null, external: null, issue: message(error) };
      }
    });
    return { observations, verify() { tree.verify(); for (const check of checks) check(); }, close() { tree.close(); } };
  });
}

function install(tree: Tree, parent: Directory, plan: Plan, original: Image | null, bytes: Buffer) {
  const storage = tree.directory(control);
  const entry = plan.delta.after!;
  const name = `install-${crypto.randomUUID()}`;
  const path = join(tree.baseline.root, control, name);
  const fd = openSync(path, 'wx', 0o600);
  let moved = false;
  try {
    writeFileSync(fd, bytes);
    const executable = entry.mode === executableMode;
    let permissions = original?.permissions ?? (0o666 & ~process.umask());
    if (executable !== !!(permissions & 0o100)) permissions = executable ? permissions | ((permissions & 0o444) >> 2) | 0o100 : permissions & ~0o111;
    fchmodSync(fd, permissions);
    fsyncSync(fd);
    const id = identity(fstatSync(fd, { bigint: true }));
    if (original) assertImage(plan.path, tree.read(plan.path), original.identity, original.fingerprint);
    tree.root.rename(storage.fd, name, parent.fd, plan.leaf, !!original);
    moved = true;
    fsyncSync(storage.fd);
    return id;
  } finally {
    try { closeSync(fd); } finally { if (!moved) unlinkSync(path); }
  }
}

function moveRetired(tree: Tree, parent: Directory, plan: Plan, source: DiskItem, bytes: Buffer | undefined) {
  const storage = tree.directory(control);
  const temp = retirement(source.temporary);
  const fd = tree.root.child(storage.fd, leafOf(temp), bytes ? 'update' : 'file');
  if (fd === undefined) return stale(`Missing retired move source: ${source.path}`);
  try {
    const old = image(fd, temp, false, tree.device);
    assertImage(temp, old, source.beforeIdentity, source.beforeFingerprint);
    // Keep the source inode, including for a move carrying an edit. A crash during
    // that edit is not evidence of either image; recovery must classify it as unknown.
    tree.root.rename(storage.fd, leafOf(temp), parent.fd, plan.leaf);
    if (bytes) {
      ftruncateSync(fd, 0);
      let offset = 0;
      while (offset < bytes.length) {
        const n = writeSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!n) throw new Error(`Short write while moving ${plan.path}`);
        offset += n;
      }
      fsyncSync(fd);
    }
    fsyncSync(storage.fd);
    return old.identity;
  } finally { closeSync(fd); }
}

export function protectPosix(baseline: ProtectedWorktree, plans: Plan[], options: DiskOptions): DiskWindow {
  return bind(baseline, options, tree => {
    const receipts = [...(options.continuation?.receipts ?? [])];
    const creating = new Set(plans.slice(receipts.length).filter(p => p.directory).map(p => p.path));
    const completed = new Map(receipts.map(receipt => [receipt.path, receipt]));
    const parents = new Set<string>();
    let growth = 0n;
    function checkEffect(receipt: DiskReceipt, plan: Plan) {
      const parent = tree.directory(plan.parentPath);
      if (parent.id !== receipt.parentIdentity) stale(`Original parent identity changed: ${plan.path}`);
      assertImage(plan.path, tree.read(plan.path, plan.directory), receipt.afterIdentity, receipt.afterFingerprint);
      if (plan.operation === 'delete') {
        const moved = plan.movePeer && completed.has(plan.movePeer);
        const temp = retirement(receipt.temporary);
        assertImage(temp, tree.read(temp), moved ? null : receipt.beforeIdentity, moved ? null : receipt.beforeFingerprint);
      }
    }
    const sources = new Map<number, ContentLocation['kind']>();
    const items = Object.freeze(plans.map((plan, index): DiskItem => {
      const { path, operation, parentPath, directory, delta, movePeer } = plan;
      const journal = options.continuation?.items[index];
      if (journal) validateItem(tree, journal, plan, index);
      const receipt = receipts[index];
      if (receipt) {
        if (receipt.index !== index || receipt.path !== path || receipt.beforeIdentity !== journal!.beforeIdentity ||
            receipt.afterFingerprint !== journal!.afterFingerprint || receipt.temporary !== journal!.temporary) stale(`Inconsistent receipt: ${path}`);
        checkEffect(receipt, plan);
        return journal!;
      }
      const parent = creating.has(parentPath) ? undefined : tree.directory(parentPath);
      if (parent) parents.add(parentPath);
      const expected = tree.expected(path);
      const original = parent ? tree.read(path, directory) : null;
      assertImage(path, original, expected, diskFingerprint(delta.before));
      if (operation === 'delete') {
        const temp = retirement(plan.temporary ?? null);
        assertImage(temp, tree.read(temp), null, null);
      } else if (directory) growth += 4096n;
      else {
        sources.set(index, tree.verifyContent(delta.after!));
        growth += BigInt(delta.after!.size);
      }
      if (journal && (journal.beforeIdentity !== expected || (journal.parentIdentity !== null && journal.parentIdentity !== parent?.id))) {
        stale(`Recovery preimage identity changed: ${path}`);
      }
      return journal ?? Object.freeze({ index, operation, path, parentPath, parentIdentity: parent?.id ?? null, beforeIdentity: expected,
        beforeFingerprint: diskFingerprint(delta.before), afterFingerprint: diskFingerprint(delta.after), temporary: plan.temporary ?? null,
        movePeer: movePeer ?? null, mechanism: posixProtection[movePeer ? 'move' : operation].mechanism, volumeSerial: tree.volume });
    }));
    if (receipts.length < items.length) {
      tree.directory(control);
      for (const path of [...parents, control]) accessSync(join(baseline.root, path), flags);
      const stats = statfsSync(baseline.root, { bigint: true });
      if (growth > stats.bavail * stats.bsize) throw new DiskProtectionError('UNSUPPORTED', 'Insufficient space for the worktree batch.');
    }
    tree.verify();
    let failed = false;
    let applying = false;
    function valid() {
      if (failed) throw new DiskProtectionError('PROTECTION_LOST', 'Worktree operation failed; inspect the durable journal before retrying.');
      tree.verify();
    }
    return {
      items,
      async apply(index, witness, beforeWrite, scope) {
        scope?.signal?.throwIfAborted();
        if (applying || index !== receipts.length || !items[index]) {
          throw new Error(`Original worktree requires the next planned operation (${receipts.length})`);
        }
        const plan = plans[index], item = items[index];
        applying = true;
        try {
          valid();
          const move = plan.movePeer ? completed.get(plan.movePeer)! : undefined;
          const source = sources.get(index);
          const after = plan.delta.after;
          if (source === 'retained') {
            tree.checkContentBinding(after!);
            await readContentAsync(baseline.root, after!.object!, after!.size, { requireBlob: true, signal: scope?.signal });
          }
          if (scope?.confirmWriters) await scope.confirmWriters();
          if (source === 'retained' || scope?.confirmWriters) {
            scope?.signal?.throwIfAborted();
            valid();
          }
          const parent = tree.directory(plan.parentPath);
          const original = tree.read(plan.path, plan.directory);
          assertImage(plan.path, original, item.beforeIdentity, item.beforeFingerprint);
          // Materialization and writer confirmation may have yielded; require the
          // original catalog and authoritative bytes again before issuing anything.
          let bytes: Buffer | undefined;
          if (source) {
            const changed = !move || move.beforeFingerprint !== item.afterFingerprint;
            const contents = tree.content(after!, source === 'loose', changed);
            if (changed) bytes = contents;
          }
          beforeWrite?.({ parentStamp: stamp(fstatSync(parent.fd, { bigint: true })), beforeStamp: original?.stamp ?? null });
          let afterIdentity: string | null;
          if (plan.operation === 'delete') {
            const storage = tree.directory(control);
            const temp = retirement(item.temporary);
            tree.root.rename(parent.fd, plan.leaf, storage.fd, leafOf(temp));
            fsyncSync(storage.fd);
            afterIdentity = null;
          } else if (plan.directory) {
            tree.root.mkdir(parent.fd, plan.leaf);
            afterIdentity = tree.read(plan.path, true)!.identity;
            tree.directory(plan.path, afterIdentity);
          } else if (move) {
            afterIdentity = moveRetired(tree, parent, plan, move, bytes);
          } else afterIdentity = install(tree, parent, plan, original, bytes!);
          fsyncSync(parent.fd);
          const receipt = Object.freeze({ ...item, parentIdentity: parent.id, afterIdentity });
          checkEffect(receipt, plan);
          witness?.(receipt);
          receipts.push(receipt);
          completed.set(item.path, receipt);
          return receipt;
        } catch (error) {
          if (scope?.signal?.aborted && error === scope.signal.reason) throw error;
          failed = true;
          throw new DiskProtectionError('PROTECTION_LOST', message(error), { cause: error });
        } finally { applying = false; }
      },
      verify() {
        valid();
        if (receipts.length !== items.length) throw new Error('Original worktree batch is not fully applied');
        for (const receipt of receipts) checkEffect(receipt, plans[receipt.index]);
      },
      async close() { tree.close(); },
    };
  });
}
