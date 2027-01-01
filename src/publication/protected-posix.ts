import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync, readSync,
  statfsSync, writeSync, type BigIntStats } from 'node:fs';
import { constants as os } from 'node:os';
import { join } from 'node:path';
import { directoryMode, executableMode, fileMode } from '../baseline/baseline-files.ts';
import { identity, stat } from '../baseline/baseline-git.ts';
import { readContentAsync, withContentReader, type ContentLocation } from '../storage/content-objects.ts';
import { PosixProbeError, PosixWorktree, posixProtection } from './posix-worktree.ts';
import { assertDeltaOutputSeal, assertOriginalParents, assertOutputSource, captureBoundContent, diskFingerprint, type DiskInspection, type DiskItem,
  type DiskOptions, type DiskReceipt, type DiskWindow, type Plan, type ProtectedWorktree, type PublicationDiskInspection,
  type PublicationDiskObservation } from './protected-disk.ts';
import { DiskProtectionError } from './worktree-capabilities.ts';

type Entry = NonNullable<Plan['delta']['before']>;
type Directory = { fd: number; path: string; id: string };
type Image = { identity: string; stamp: string; fingerprint: string; mode: number; permissions: number; size: number; digest: string };
const control = '.omp/conductor';
const stamp = (info: BigIntStats) => `${info.ctimeNs}:${info.mtimeNs}:${info.size}`;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const stale = (reason: string): never => { throw new DiskProtectionError('STALE', reason); };
const leafOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const flags = constants.W_OK | constants.X_OK;

function readWindows(fd: number, path: string, size: number, chunk: Buffer, visit: (bytes: Buffer) => void) {
  for (let offset = 0; offset < size;) {
    const count = readSync(fd, chunk, 0, Math.min(chunk.length, size - offset), offset);
    if (!count) return stale(`File changed during inspection: ${path}`);
    visit(count === chunk.length ? chunk : chunk.subarray(0, count));
    offset += count;
  }
}

function writeWindow(fd: number, path: string, bytes: Buffer, offset: number) {
  for (let written = 0; written < bytes.length;) {
    const count = writeSync(fd, bytes, written, bytes.length - written, offset + written);
    if (!count) throw new Error(`Short write to protected file: ${path}`);
    written += count;
  }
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
  private buffer?: Buffer;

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
      const id = this.image(fd, path, true).identity;
      if (id !== expected && !(path === '.omp' || path === control || path === `${control}/objects`)) {
        stale(`Original parent identity changed: ${path}`);
      }
      const dir = { path, fd, id };
      this.dirs.set(path, dir);
      return dir;
    } catch (error) { closeSync(fd); throw error; }
  }

  image(fd: number, path: string, directory: boolean): Image {
    const info = fstatSync(fd, { bigint: true });
    if (!info.ino || info.dev !== this.device || (directory ? !info.isDirectory() :
      !info.isFile() || info.nlink !== 1n || (info.mode & 0o7000n) !== 0n)) {
      throw new DiskProtectionError('UNSUPPORTED', `Expected a same-volume directory or single-link regular file without special bits: ${path}`);
    }
    const mode = directory ? directoryMode : info.mode & 0o100n ? executableMode : fileMode;
    const size = directory ? 0 : Number(info.size);
    if (!Number.isSafeInteger(size) || size < 0) throw new DiskProtectionError('UNSUPPORTED', `Original file size is not representable: ${path}`);
    const version = stamp(info);
    let digest = '';
    if (!directory) {
      const hash = createHash('sha256');
      if (size) readWindows(fd, path, size, this.buffer ??= Buffer.allocUnsafe(256 * 1024), bytes => hash.update(bytes));
      if (stamp(fstatSync(fd, { bigint: true })) !== version) stale(`File changed during inspection: ${path}`);
      digest = hash.digest('hex');
    }
    return { identity: identity(info), stamp: version, mode, permissions: Number(info.mode & 0o777n),
      fingerprint: `${mode}:${size}:${digest}`, size, digest };
  }

  read(path: string, directory = false): Image | null {
    const parent = this.directory(parentOf(path));
    const fd = this.root.child(parent.fd, leafOf(path), directory ? 'directory' : 'file');
    if (fd === undefined) return null;
    try { return this.image(fd, path, directory); }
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

  verifyContent(entry: Entry): ContentLocation {
    const oid = entry.object!;
    try {
      this.checkContentBinding(entry);
      const location = withContentReader(this.baseline.root, reader => {
        const source = reader.locate(oid, entry.size);
        assertDeltaOutputSeal(source, entry, this.options.deltaProofs);
        if (source.kind === 'loose') {
          const image = this.read(`${control}/objects/${oid}`);
          if (image?.fingerprint !== `${fileMode}:${entry.size}:${oid}`) return stale(`Content object is missing or invalid: ${entry.path}`);
        } else reader.verify(oid, entry.size);
        return source;
      });
      this.checkContentBinding(entry);
      return location;
    } catch (error) {
      if (error instanceof DiskProtectionError) throw error;
      throw new DiskProtectionError('STALE', `Cannot verify content object ${oid}: ${message(error)}`, { cause: error });
    }
  }

  consumeContent(entry: Entry, source: ContentLocation, signal: AbortSignal | undefined, visit?: (bytes: Buffer) => void) {
    const oid = entry.object!;
    this.checkContentBinding(entry);
    withContentReader(this.baseline.root, reader => {
      assertOutputSource(reader, entry, source);
      if (visit) reader.stream(oid, entry.size, visit, { signal });
      else reader.verify(oid, entry.size, { signal });
    });
    this.checkContentBinding(entry);
  }

  capture(entry: Entry, live: Image) {
    if (diskFingerprint(entry) === live.fingerprint) return entry;
    if (!live.digest || live.mode !== entry.mode) {
      throw new DiskProtectionError('UNSUPPORTED', `Cannot capture changed mode or directory: ${entry.path}`);
    }
    const { path } = entry;
    const { size, digest, stamp: version } = live;
    const parent = this.directory(parentOf(path));
    const fd = this.root.child(parent.fd, leafOf(path), 'file');
    if (fd === undefined) return stale(`Original file disappeared during capture: ${path}`);
    try {
      const info = fstatSync(fd, { bigint: true });
      if (identity(info) !== live.identity || stamp(info) !== version) return stale(`Original file changed during capture: ${path}`);
      captureBoundContent(this.baseline.root, digest, size, visit => {
        if (size) readWindows(fd, path, size, this.buffer ??= Buffer.allocUnsafe(256 * 1024), visit);
        if (stamp(fstatSync(fd, { bigint: true })) !== version) stale(`Original file changed during capture: ${path}`);
      });
      return { ...entry, size, object: digest };
    } finally { closeSync(fd); }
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
      const live = tree.read(path, directory);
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
    function observe(path: string, dir: boolean) {
      const actual = tree.read(path, dir);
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
        const live = parent ? observe(path, plan.directory) : null;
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

type StagedOutput = { fd: number; storage: Directory; name: string; image: Image; installed: boolean };

function withStagedOutput<T>(tree: Tree, entry: Entry, source: ContentLocation, signal: AbortSignal | undefined, install: (stage: StagedOutput) => T): T {
  const storage = tree.directory(control);
  const name = `install-${crypto.randomUUID()}`;
  const fd = tree.root.createFile(storage.fd, name);
  const id = identity(fstatSync(fd, { bigint: true }));
  let stage: StagedOutput | undefined;
  try {
    let length = 0;
    tree.consumeContent(entry, source, signal, bytes => {
      if (bytes.length > entry.size - length) throw new Error(`Staged output exceeds planned size: ${entry.path}`);
      writeWindow(fd, entry.path, bytes, length);
      length += bytes.length;
    });
    const image = tree.image(fd, name, false);
    if (length !== entry.size || image.identity !== id || image.size !== entry.size || image.digest !== entry.object) {
      throw new Error(`Staged output verification failed: ${entry.path}`);
    }
    signal?.throwIfAborted();
    stage = { fd, storage, name, image, installed: false };
    return install(stage);
  } finally {
    try {
      if (!stage?.installed) {
        const current = tree.root.child(storage.fd, name, 'file');
        if (current !== undefined) try {
          if (identity(fstatSync(current, { bigint: true })) !== id) stale(`Private staging name changed: ${name}`);
          tree.root.unlinkFile(storage.fd, name);
        } finally { closeSync(current); }
      }
    } finally { closeSync(fd); }
  }
}

function assertStage(tree: Tree, stage: StagedOutput, version = stage.image.stamp) {
  const { fd, storage, name, image } = stage;
  const actual = fstatSync(fd, { bigint: true });
  const named = tree.root.child(storage.fd, name, 'file');
  if (named === undefined) return stale(`Private staging file disappeared: ${name}`);
  try {
    if (actual.nlink !== 1n || stamp(actual) !== version || identity(fstatSync(named, { bigint: true })) !== image.identity) {
      return stale(`Private staging file changed: ${name}`);
    }
  } finally { closeSync(named); }
}

function install(tree: Tree, parent: Directory, plan: Plan, original: Image | null, stage: StagedOutput, beforeWrite: () => void) {
  const { fd, storage, name } = stage;
  assertStage(tree, stage);
  const before = fstatSync(fd, { bigint: true });
  const executable = plan.delta.after!.mode === executableMode;
  let permissions = original?.permissions ?? (0o666 & ~process.umask());
  if (executable !== !!(permissions & 0o100)) permissions = executable ? permissions | ((permissions & 0o444) >> 2) | 0o100 : permissions & ~0o111;
  fchmodSync(fd, permissions);
  const after = fstatSync(fd, { bigint: true });
  if (before.size !== after.size || before.mtimeNs !== after.mtimeNs) return stale(`Private staging bytes changed: ${name}`);
  fsyncSync(fd);
  if (original) {
    const current = tree.root.child(parent.fd, plan.leaf, 'file');
    if (current === undefined) return stale(`Original file disappeared before installation: ${plan.path}`);
    try {
      const info = fstatSync(current, { bigint: true });
      if (identity(info) !== original.identity || stamp(info) !== original.stamp) return stale(`Original file changed before installation: ${plan.path}`);
    } finally { closeSync(current); }
  }
  beforeWrite();
  assertStage(tree, stage, stamp(after));
  tree.root.rename(storage.fd, name, parent.fd, plan.leaf, !!original);
  stage.installed = true;
  fsyncSync(storage.fd);
  return stage.image.identity;
}

function moveRetired(tree: Tree, parent: Directory, plan: Plan, source: DiskItem, stage: StagedOutput | undefined,
  beforeWrite: () => void) {
  const storage = tree.directory(control);
  const temp = retirement(source.temporary);
  const fd = tree.root.child(storage.fd, leafOf(temp), stage ? 'update' : 'file');
  if (fd === undefined) return stale(`Missing retired move source: ${source.path}`);
  try {
    const old = tree.image(fd, temp, false);
    assertImage(temp, old, source.beforeIdentity, source.beforeFingerprint);
    if (stage) assertStage(tree, stage);
    beforeWrite();
    if (stage) assertStage(tree, stage);
    // Keep the source inode. Recovery never treats a partly written move as
    // either the original image or the intended effect.
    tree.root.rename(storage.fd, leafOf(temp), parent.fd, plan.leaf);
    if (stage) {
      ftruncateSync(fd, stage.image.size);
      const chunk = Buffer.allocUnsafe(Math.min(stage.image.size, 256 * 1024));
      let offset = 0;
      readWindows(stage.fd, plan.path, stage.image.size, chunk, bytes => {
        writeWindow(fd, plan.path, bytes, offset);
        offset += bytes.length;
      });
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
    const sources = new Map<number, ContentLocation>();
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
          if (source?.kind === 'retained') {
            tree.checkContentBinding(after!);
            await readContentAsync(baseline.root, after!.object!, after!.size, { requireBlob: true, signal: scope?.signal });
          }
          if (scope?.confirmWriters) await scope.confirmWriters();
          scope?.signal?.throwIfAborted();
          valid();

          const applyEffect = (stage?: StagedOutput) => {
            valid();
            const parent = tree.directory(plan.parentPath);
            assertOriginalParents(baseline.root, plan.path);
            const original = tree.read(plan.path, plan.directory);
            assertImage(plan.path, original, item.beforeIdentity, item.beforeFingerprint);
            const issue = () => {
              scope?.signal?.throwIfAborted();
              beforeWrite?.({ parentStamp: stamp(fstatSync(parent.fd, { bigint: true })), beforeStamp: original?.stamp ?? null });
            };
            let afterIdentity: string | null;
            if (move && plan.operation === 'create') {
              afterIdentity = moveRetired(tree, parent, plan, move, stage, issue);
            } else if (plan.operation === 'delete') {
              const storage = tree.directory(control);
              const temp = retirement(item.temporary);
              issue();
              tree.root.rename(parent.fd, plan.leaf, storage.fd, leafOf(temp));
              fsyncSync(storage.fd);
              afterIdentity = null;
            } else if (plan.directory) {
              issue();
              tree.root.mkdir(parent.fd, plan.leaf);
              afterIdentity = tree.read(plan.path, true)!.identity;
              tree.directory(plan.path, afterIdentity);
            } else afterIdentity = install(tree, parent, plan, original, stage!, issue);
            fsyncSync(parent.fd);
            const receipt = Object.freeze({ ...item, parentIdentity: parent.id, afterIdentity });
            checkEffect(receipt, plan);
            witness?.(receipt);
            receipts.push(receipt);
            completed.set(item.path, receipt);
            return receipt;
          };
          if (!source) return applyEffect();
          if (move?.beforeFingerprint === item.afterFingerprint) {
            tree.consumeContent(after!, source, scope?.signal);
            return applyEffect();
          }
          return withStagedOutput(tree, after!, source, scope?.signal, applyEffect);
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
