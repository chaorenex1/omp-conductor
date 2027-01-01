import { dlopen } from 'bun:ffi';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { directoryMode, executableMode, fileMode, safeControl } from '../baseline/baseline-files.ts';
import { checkPath, digest, isControl } from '../baseline/baseline-git.ts';
import type { BaseEntry, Baseline } from '../baseline/baseline.ts';
import { overlayTree, type TreeEntry } from '../collaboration/contribution-replay.ts';
import { withContentReader, withContentReaderAsync, type VerifyContentOptions } from '../storage/content-objects.ts';
import { ContributionError } from './contribution-error.ts';
import { restoreOriginBatch, type LookupOrigins } from './mount-verification.ts';
import { openWindowsNameOrder } from './windows-names.ts';
import { nativeCheckpointStamp, stoppedWorkspaceTail, WorkspaceError, type WorkspaceCheckpoint, type WorkspaceEntry, type WorkspaceMappingProof,
  type WorkspaceTail } from './workspace.ts';

const sha256 = /^[0-9a-f]{64}$/;
const firstDynamicId = 2 ** 32;
const identityLimit = 2 ** 48;
const directory = (path: string): BaseEntry => ({ path, object: null, size: 0, mode: directoryMode });
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

function invalid(message: string): never {
  throw new WorkspaceError('AUDIT_UNKNOWN', message);
}

function checkedPath(path: string) {
  checkPath(path);
  if (isControl(path) || /[\uD800-\uDFFF]/u.test(path)) invalid(`Invalid mount mapping path: ${path}`);
}

// UTF-8 byte order is scalar order, not UTF-16 code unit order.
function utf8Order(a: string, b: string) {
  const count = Math.min(a.length, b.length);
  let offset = 0;
  while (offset < count && a.charCodeAt(offset) === b.charCodeAt(offset)) offset++;
  return offset === count ? a.length - b.length : a.codePointAt(offset)! - b.codePointAt(offset)!;
}

function pathOrder(a: { path: string }, b: { path: string }) { return utf8Order(a.path, b.path); }

class MappingHash {
  private readonly hash = createHash('sha256');
  private readonly number = Buffer.allocUnsafe(8);

  constructor(domain: string) { this.hash.update(domain); }

  u64(value: number | string) {
    this.number.writeBigUInt64LE(BigInt(value));
    this.hash.update(this.number);
  }

  text(value: string) {
    this.u64(Buffer.byteLength(value));
    if (value) this.hash.update(value);
  }

  entry({ path, object, size, mode }: BaseEntry) {
    this.text(path);
    this.text(object ?? '');
    this.u64(size);
    this.u64(mode);
  }

  finish() { return this.hash.digest('hex'); }
}

type MountBaseline = { entries: readonly BaseEntry[]; digest: string };
type SparseMountBaseline = { entriesFor(paths: ReadonlySet<string>): readonly BaseEntry[]; digest: string };

function mountBaselineEntries(disk: Pick<Baseline, 'tree' | 'entries'>, signal?: AbortSignal) {
  const accepted = createHash('sha256').update('[');
  const byPath = new Map<string, BaseEntry>();
  for (const entry of disk.entries) {
    signal?.throwIfAborted();
    const { path, mode, object, size } = entry;
    checkedPath(path);
    if (byPath.has(path) || (mode === directoryMode ? object !== null || size !== 0 :
      (mode !== fileMode && mode !== executableMode) || !object || !sha256.test(object) || !Number.isSafeInteger(size) || size < 0)) {
      invalid(`Invalid reserved baseline entry: ${path}`);
    }
    if (byPath.size) accepted.update(',');
    accepted.update(JSON.stringify(entry));
    byPath.set(path, entry);
  }
  if (accepted.update(']').digest('hex') !== disk.tree) invalid('The reserved baseline entries do not match their accepted tree.');
  for (const { path } of byPath.values()) {
    for (let name = parent(path); name; name = parent(name)) {
      const ancestor = byPath.get(name);
      if (ancestor) {
        if (ancestor.mode !== directoryMode) invalid(`Baseline directory has file contents: ${name}`);
        break;
      }
      byPath.set(name, directory(name));
    }
  }
  return Array.from(byPath.values()).sort(pathOrder);
}

/** Commit to the reserved baseline's actual metadata, including its synthetic parent directories. */
export function mountBaseline(disk: Pick<Baseline, 'tree' | 'entries'>, signal?: AbortSignal): MountBaseline {
  const entries = mountBaselineEntries(disk, signal);
  const hash = new MappingHash('OMPBASE01');
  hash.text(disk.tree);
  hash.u64(entries.length);
  for (const entry of entries) {
    signal?.throwIfAborted();
    hash.entry(entry);
  }
  return { entries, digest: hash.finish() };
}

type MappingRows = Pick<WorkspaceCheckpoint, 'changes' | 'revisions'>;

/** Match the native commitment, not the native input encoding or checkpoint filename. */
function mountMapping(baseline: string, point?: MappingRows, signal?: AbortSignal) {
  const hash = new MappingHash('OMPMAP01');
  hash.text(baseline);
  hash.u64(point?.changes.length ?? 0);
  if (point) {
    let prior: string | undefined;
    for (const entry of point.changes.slice().sort(pathOrder)) {
      signal?.throwIfAborted();
      checkedPath(entry.path);
      if (entry.path === prior) invalid(`Repeated mount mapping path: ${entry.path}`);
      prior = entry.path;
      hash.entry(entry);
      hash.u64(entry.fileId);
      hash.u64(entry.baseFileId !== undefined ? 1 : 0);
    }
  }
  hash.u64(point?.revisions.length ?? 0);
  if (point) {
    let prior: string | undefined;
    for (const { path, revision } of point.revisions.slice().sort(pathOrder)) {
      signal?.throwIfAborted();
      checkedPath(path);
      if (path === prior) invalid(`Repeated mount mapping revision: ${path}`);
      prior = path;
      hash.text(path);
      hash.u64(revision);
    }
  }
  return hash.finish();
}

const maxManifest = 64 * 1024 * 1024;
const decimalId = /^[1-9][0-9]*$/;

function readRegular(path: string, maxBytes: number, signal?: AbortSignal) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info?.isFile() || info.size > BigInt(maxBytes)) invalid('The native restore metadata is missing or invalid.');
  const fd = openSync(path, 'r');
  try {
    const current = () => {
      const opened = fstatSync(fd, { bigint: true });
      return opened.dev === info.dev && opened.ino === info.ino && opened.size === info.size &&
        opened.mtimeNs === info.mtimeNs && opened.ctimeNs === info.ctimeNs;
    };
    if (!current()) invalid('The native restore metadata changed.');
    const data = Buffer.allocUnsafe(Number(info.size));
    for (let offset = 0; offset < data.length;) {
      signal?.throwIfAborted();
      const bytes = readSync(fd, data, offset, Math.min(64 * 1024, data.length - offset), offset);
      if (!bytes) invalid('The native restore metadata is truncated.');
      offset += bytes;
    }
    if (!current()) invalid('The native restore metadata changed.');
    return data;
  } finally { closeSync(fd); }
}

function readSeedCheckpoint(directory: string, baseline: string, group: string,
  { id, seq, generation }: Pick<WorkspaceTail, 'id' | 'seq' | 'generation'>, signal?: AbortSignal, journalOnly = false) {
  if (!sha256.test(id)) invalid('Invalid native restore checkpoint identity.');
  const data = readRegular(join(directory, `${id}.checkpoint`), maxManifest, signal);
  if (digest(data) !== id || !journalOnly && readRegular(join(directory, `${id}.receipt`), 64, signal).toString('ascii') !== id) {
    invalid('The native restore checkpoint or receipt does not match its installed identity.');
  }
  let offset = 6;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const integer = () => {
    if (offset + 8 > data.length) invalid('The native restore checkpoint is truncated.');
    const value = Number(data.readBigUInt64LE(offset));
    offset += 8;
    if (!Number.isSafeInteger(value)) invalid('The native restore checkpoint number is out of range.');
    return value;
  };
  const text = () => {
    const size = integer();
    if (size > data.length - offset) invalid('The native restore checkpoint text is truncated.');
    const value = decoder.decode(data.subarray(offset, offset + size));
    offset += size;
    return value;
  };
  if (data.toString('ascii', 0, 6) !== 'OMPC02' || text() !== baseline || text() !== group) {
    invalid('The native restore checkpoint belongs to another installation.');
  }
  const written = integer();
  if (!written || (journalOnly ? written > generation : written !== generation) || integer() !== seq) {
    invalid('The native restore checkpoint belongs to another installation.');
  }
  const nextId = integer();
  if (nextId > identityLimit) invalid('Invalid native restore checkpoint identity watermark.');
  const records = integer();
  if (records > (data.length - offset) / 49) invalid('Invalid native restore checkpoint record count.');
  const changes: WorkspaceEntry[] = [];
  const revisions = new Map<string, number>();
  const paths = new Set<string>();
  for (let index = 0; index < records; index++) {
    signal?.throwIfAborted();
    const path = text(), object = text() || null, size = integer(), mode = integer(), fileId = integer(), revision = integer();
    const net = data[offset++];
    if ((net !== 0 && net !== 1) || paths.has(path) || fileId < 1 || fileId >= nextId || revision > seq ||
        (mode === directoryMode || mode === 0 ? object !== null || size !== 0 :
          (mode !== fileMode && mode !== executableMode) || !object || !sha256.test(object))) {
      invalid('Invalid native restore checkpoint record.');
    }
    paths.add(path);
    if (!path) {
      if (index || net || mode !== directoryMode || fileId !== 1 || !revision) invalid('Invalid native restore root revision.');
      continue;
    }
    checkedPath(path);
    if (fileId === 1 || !net && !revision) invalid(`Invalid workspace identity or revision for ${path}.`);
    if (revision) revisions.set(path, revision);
    if (net) changes.push({ path, object, size, mode, fileId: String(fileId), revision: String(revision) });
  }
  const namespace = integer();
  if (namespace > (data.length - offset) / 17) invalid('Invalid native restore namespace revision count.');
  const names = new Set<string>();
  for (let index = 0; index < namespace; index++) {
    signal?.throwIfAborted();
    const path = text(), revision = integer();
    checkedPath(path);
    if (names.has(path) || !revision || revision > seq) invalid(`Invalid native namespace revision for ${path}.`);
    names.add(path);
    revisions.set(path, Math.max(revisions.get(path) ?? 0, revision));
  }
  if (offset !== data.length) invalid('Trailing data in the native restore checkpoint.');
  for (const entry of changes) entry.revision = String(revisions.get(entry.path) ?? 0);
  const point: WorkspaceCheckpoint = { id, seq, changes, revisions: [...revisions].map(([path, revision]) =>
    ({ path, revision: String(revision) })).sort(pathOrder) };
  return point;
}

function equalImage(a: TreeEntry | undefined, b: TreeEntry | undefined) {
  return a?.mode === b?.mode && a?.object === b?.object && a?.size === b?.size;
}

type BaselineCheck = { path: string; fileId: string };

/** Verify the complete logical image independently of the concrete native commitment. */
function verifyMountImage(entries: readonly BaseEntry[], expected: ReadonlyMap<string, TreeEntry>, installed: readonly TreeEntry[],
  signal?: AbortSignal) {
  const baseChecks: BaselineCheck[] = [];
  const baseline = new Map(entries.map(entry => [entry.path, entry]));
  const overlay = new Map<string, TreeEntry>();
  const ids = new Set<string>();
  for (const entry of installed) {
    const { path, mode, fileId, object, size, baseFileId } = entry;
    signal?.throwIfAborted();
    checkedPath(path);
    if (overlay.has(path) || !fileId || !decimalId.test(fileId) || Number(fileId) < 2 || Number(fileId) >= identityLimit ||
        !mode && (!baseline.has(path) || size !== 0 || object !== null || Number(fileId) >= firstDynamicId || baseFileId && fileId !== baseFileId) ||
        mode && (!expected.has(path) || ids.has(fileId))) {
      invalid(`Invalid native mount evidence for ${path}.`);
    }
    overlay.set(path, entry);
    if (mode) ids.add(fileId);
  }
  for (const path of baseline.keys()) {
    signal?.throwIfAborted();
    if (!expected.has(path) && overlay.get(path)?.mode !== 0) invalid(`The native checkpoint omitted the reserved tombstone at ${path}.`);
  }
  for (const [path, after] of expected) {
    signal?.throwIfAborted();
    const current: TreeEntry | undefined = overlay.get(path) ?? baseline.get(path);
    if (!current || !equalImage(current, after)) invalid(`The native checkpoint does not contain the reserved restore input at ${path}.`);
    if (after.fileId !== undefined && current.fileId !== after.fileId) {
      if (current.fileId !== undefined || !decimalId.test(after.fileId) ||
          Number(after.fileId) < 2 || Number(after.fileId) >= firstDynamicId || ids.has(after.fileId)) {
        invalid(`The native checkpoint does not preserve the reserved identity at ${path}.`);
      }
      baseChecks.push({ path, fileId: after.fileId });
      ids.add(after.fileId);
    }
  }
  return baseChecks;
}

function reservedAllocations(base: ReadonlyMap<string, BaseEntry>, seed: readonly TreeEntry[],
  origins: ReadonlyMap<string, string>, signal?: AbortSignal) {
  const replaced = new Set<string>();
  const inputPaths = new Set<string>();
  for (const { path, mode, fileId } of seed) {
    signal?.throwIfAborted();
    if (inputPaths.has(path)) invalid(`The reserved seed repeats ${path}.`);
    inputPaths.add(path);
    if (mode === directoryMode && (base.get(path)?.mode !== directoryMode || fileId !== undefined && fileId !== origins.get(path))) {
      replaced.add(path);
    }
  }
  const requiresAllocation = new Set<string>();
  for (const { path, mode, fileId } of seed) {
    signal?.throwIfAborted();
    if (!mode || fileId !== undefined) continue;
    let ancestor = parent(path);
    while (ancestor && !replaced.has(ancestor)) ancestor = parent(ancestor);
    const original = base.get(path);
    if (ancestor || !original || (original.mode === directoryMode) !== (mode === directoryMode)) requiresAllocation.add(path);
  }
  return requiresAllocation;
}

/** File bytes can confirm content, but cannot establish a new allocation or an unknown V0 origin. */
export function verifyUnattestedSeed(entries: readonly BaseEntry[], seed: readonly TreeEntry[], expected: ReadonlyMap<string, TreeEntry>,
  installed: readonly TreeEntry[], source: WorkspaceCheckpoint | undefined, signal?: AbortSignal, durableOrigins?: ReadonlyMap<string, string>) {
  const baseChecks = verifyMountImage(entries, expected, installed, signal);
  const base = new Map(entries.map(entry => [entry.path, entry]));
  const origins = new Map(durableOrigins);
  for (const { path, baseFileId } of source?.changes ?? []) {
    if (base.has(path) && baseFileId && decimalId.test(baseFileId) && Number(baseFileId) >= 2 && Number(baseFileId) < firstDynamicId) {
      const durable = origins.get(path);
      if (durable && durable !== baseFileId) invalid(`The confirmed checkpoint contradicts the baseline identity at ${path}.`);
      origins.set(path, baseFileId);
    }
  }
  const allocates = reservedAllocations(base, seed, origins, signal);
  for (const path of allocates) invalid(`The restore has no independent identity evidence for a fresh allocation at ${path}.`);
  for (const { path, fileId } of baseChecks) {
    if (origins.get(path) !== fileId) invalid(`The restore has no matching baseline identity evidence at ${path}.`);
  }
  for (const { path, mode, fileId, baseFileId } of installed) {
    signal?.throwIfAborted();
    const origin = origins.get(path);
    if (base.has(path) && !origin) invalid(`The restore has no independent baseline identity evidence at ${path}.`);
    const wanted = mode ? expected.get(path)?.fileId ?? origin : origin;
    if (baseFileId !== origin || fileId !== wanted) invalid(`The restore has conflicting identity evidence at ${path}.`);
  }
}

function darwinCaseSensitive(root: string) {
  const fstatfs = { args: ['i32', 'ptr'], returns: 'i32' } as const;
  const getattrlist = { args: ['ptr', 'ptr', 'ptr', 'u64', 'u64'], returns: 'i32' } as const;
  const path = '/usr/lib/libSystem.B.dylib';
  const library = process.arch === 'x64' ? dlopen(path, { 'fstatfs$INODE64': fstatfs, getattrlist }) : dlopen(path, { fstatfs, getattrlist });
  const readStat = 'fstatfs$INODE64' in library.symbols ? library.symbols['fstatfs$INODE64'] : library.symbols.fstatfs;
  try {
    const stat = Buffer.alloc(2168); // Darwin LP64 statfs, same layout as the POSIX worktree probe.
    const fd = openSync(root, 'r');
    try {
      if (readStat(fd, stat) !== 0 || stat.toString('utf8', 72, 88).split('\0', 1)[0] !== 'apfs') {
        invalid('Cannot establish the stopped baseline name order on a non-APFS or unavailable volume.');
      }
    } finally { closeSync(fd); }
    const attrs = Buffer.alloc(24);
    attrs.writeUInt16LE(5, 0); // ATTR_BIT_MAP_COUNT
    attrs.writeUInt32LE(0x80020000, 8); // ATTR_VOL_INFO | ATTR_VOL_CAPABILITIES
    const caps = Buffer.alloc(36);
    if (library.symbols.getattrlist(stat.subarray(88, 1112), attrs, caps, caps.length, 0) !== 0 ||
        caps.readUInt32LE(0) !== caps.length || (caps.readUInt32LE(20) & 0x300) !== 0x300 || !(caps.readUInt32LE(4) & 0x200)) {
      invalid('Cannot establish the stopped APFS baseline volume case mode.');
    }
    return Boolean(caps.readUInt32LE(4) & 0x100);
  } finally { library.close(); }
}

type LegacyNameOrder = { key: (name: string) => Buffer; compare: (a: Buffer, b: Buffer) => number; close: () => void };

function legacyNameOrder(root: string): LegacyNameOrder | undefined {
  if (process.platform === 'win32') {
    return { key: name => Buffer.from(name, 'utf16le'), ...openWindowsNameOrder() };
  }
  if (process.platform !== 'darwin') return;
  const caseSensitive = darwinCaseSensitive(root);
  const library = dlopen('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation', {
    CFStringCreateWithBytes: { args: ['ptr', 'ptr', 'i64', 'u32', 'u8'], returns: 'ptr' },
    CFStringCreateMutableCopy: { args: ['ptr', 'i64', 'ptr'], returns: 'ptr' },
    CFStringNormalize: { args: ['ptr', 'i64'], returns: 'void' },
    CFStringFold: { args: ['ptr', 'u64', 'ptr'], returns: 'void' },
    CFStringGetLength: { args: ['ptr'], returns: 'i64' },
    CFStringGetCString: { args: ['ptr', 'ptr', 'i64', 'u32'], returns: 'u8' },
    CFRelease: { args: ['ptr'], returns: 'void' },
  });
  const api = library.symbols;
  const utf8 = 0x08000100; // kCFStringEncodingUTF8
  return {
    key(name) {
      if (!/[^\x00-\x7f]/.test(name)) return Buffer.from(caseSensitive ? name : name.toLowerCase());
      const bytes = Buffer.from(name);
      const original = api.CFStringCreateWithBytes(null, bytes, bytes.length, utf8, 0);
      if (!original) invalid('CoreFoundation could not decode a stopped baseline name.');
      try {
        const folded = api.CFStringCreateMutableCopy(null, 0, original);
        if (!folded) invalid('CoreFoundation could not normalize a stopped baseline name.');
        try {
          api.CFStringNormalize(folded, 0); // kCFStringNormalizationFormD
          if (!caseSensitive) {
            api.CFStringFold(folded, 1, null); // kCFCompareCaseInsensitive
            api.CFStringNormalize(folded, 0);
          }
          const key = Buffer.allocUnsafe(Number(api.CFStringGetLength(folded)) * 3 + 1);
          if (!api.CFStringGetCString(folded, key, key.length, utf8)) invalid('CoreFoundation could not encode a stopped baseline name key.');
          return key.subarray(0, key.indexOf(0));
        } finally { api.CFRelease(folded); }
      } finally { api.CFRelease(original); }
    },
    compare: Buffer.compare,
    close: () => library.close(),
  };
}

function legacyBaselineOrigins(root: string, entries: readonly BaseEntry[], needed: ReadonlySet<string>, signal?: AbortSignal) {
  type Child = { path: string; key?: Buffer };
  const names = legacyNameOrder(root);
  try {
    const children = new Map<string, Child[]>();
    for (const { path } of entries) {
      signal?.throwIfAborted();
      const dir = parent(path);
      let list = children.get(dir);
      if (!list) children.set(dir, list = []);
      list.push({ path, key: names?.key(path.slice(dir ? dir.length + 1 : 0)) });
    }
    const ordered = (dir: string) => {
      const list = children.get(dir);
      if (list && names && list.length > 1) {
        list.sort((a, b) => names.compare(a.key!, b.key!));
        for (let i = 1; i < list.length; i++) {
          if (!names.compare(list[i - 1]!.key!, list[i]!.key!)) invalid('The stopped baseline contains equivalent native names.');
        }
      }
      return list;
    };
    // Native assigns 1 to the synthetic root and visits each child before its subtree.
    const origins = new Map<string, string>();
    const pending = [(ordered('') ?? []).values()];
    let id = 1;
    while (pending.length) {
      signal?.throwIfAborted();
      const next = pending[pending.length - 1]!.next();
      if (next.done) { pending.pop(); continue; }
      const { path } = next.value;
      id++;
      if (needed.has(path)) origins.set(path, String(id));
      if (origins.size === needed.size) break;
      const list = ordered(path);
      if (list) pending.push(list.values());
    }
    return origins;
  } finally { names?.close(); }
}

/** Recover a clean, hash-bound working-tree checkpoint without requiring a user-issued receipt. */
export function readStoppedBranchCheckpoint(root: string, baseline: string, nativeGroup: string,
  tail: WorkspaceTail, disk?: Baseline, signal?: AbortSignal): WorkspaceCheckpoint {
  if (tail.dirty) invalid('The stopped branch has an unconfirmed writable tail.');
  if (stoppedWorkspaceTail(root, baseline, nativeGroup)?.fingerprint !== tail.fingerprint)
    invalid('The stopped branch tail changed before reading its checkpoint.');
  const point = readSeedCheckpoint(join(safeControl(root, false), 'checkpoints'), baseline, nativeGroup, tail, signal, true);
  if (disk && point.changes.length) {
    if (disk.root !== root || disk.tree !== baseline) invalid('The stopped checkpoint belongs to a different baseline.');
    const entries = mountBaselineEntries(disk, signal);
    const origins = legacyBaselineOrigins(root, entries, new Set(point.changes.map(entry => entry.path)), signal);
    for (const entry of point.changes) {
      const origin = origins.get(entry.path);
      if (origin) entry.baseFileId = origin;
    }
  }
  if (stoppedWorkspaceTail(root, baseline, nativeGroup)?.fingerprint !== tail.fingerprint)
    invalid('The stopped branch tail changed while reading its checkpoint.');
  return point;
}

/** An unstaged stopped receipt must match the sealed native metadata and the reserved seed. */
export function verifyStoppedSeed(disk: Baseline, group: string, tail: Pick<WorkspaceTail, 'id' | 'seq' | 'generation'>,
  seed: readonly TreeEntry[], installed: WorkspaceCheckpoint, source: WorkspaceCheckpoint | undefined, signal?: AbortSignal) {
  if (tail.id !== installed.id || tail.seq !== installed.seq) invalid('The stopped checkpoint does not match the native tail.');
  const entries = mountBaselineEntries(disk, signal);
  const point = readSeedCheckpoint(join(safeControl(disk.root, false), 'checkpoints'), disk.tree, group, tail, signal);
  const relevant = new Set<string>();
  for (const rows of [point.changes, seed, source?.changes ?? []]) for (const { path } of rows) relevant.add(path);
  const origins = legacyBaselineOrigins(disk.root, entries, relevant, signal);
  for (const entry of point.changes) {
    const origin = origins.get(entry.path);
    if (origin) entry.baseFileId = origin;
  }
  if (!isDeepStrictEqual(point.changes, installed.changes) || !isDeepStrictEqual(point.revisions, installed.revisions)) {
    invalid('The stopped restore receipt contradicts the sealed native checkpoint.');
  }
  verifyUnattestedSeed(entries, seed, overlayTree(entries, seed), point.changes, source, signal, origins);
}

function verifySeedRevisions(entries: readonly BaseEntry[], source: WorkspaceCheckpoint | undefined, seed: readonly TreeEntry[],
  expected: ReadonlyMap<string, TreeEntry>, point: WorkspaceCheckpoint, origins: ReadonlyMap<string, string>, signal?: AbortSignal) {
  const previous = overlayTree(entries, source?.changes ?? []);
  const prior = new Map(source?.revisions.map(({ path, revision }) => [path, revision]));
  const bound = new Map(point.revisions.map(({ path, revision }) => [path, revision]));
  const installed = new Map(point.changes.map(entry => [entry.path, entry]));
  const namespace = new Set<string>();
  const affected = new Set<string>();
  const replaced = new Set<string>();
  const seq = String(point.seq);
  const paths = new Set([...prior.keys(), ...seed.map(entry => entry.path), ...(source?.changes.map(entry => entry.path) ?? [])]);
  for (const path of paths) {
    signal?.throwIfAborted();
    const before = previous.get(path), after = expected.get(path);
    const beforeId = before && (before.fileId ?? origins.get(path));
    const afterId = after && (after.fileId ?? installed.get(path)?.fileId ?? origins.get(path));
    const identityChanged = before !== undefined && after !== undefined && beforeId !== afterId;
    if (!equalImage(before, after) || identityChanged) namespace.add(path);
    if (Boolean(before) !== Boolean(after) || identityChanged ||
        (before?.mode === directoryMode) !== (after?.mode === directoryMode)) {
      replaced.add(path);
      const dir = parent(path);
      if (dir && expected.get(dir)?.mode === directoryMode) affected.add(dir);
    }
  }
  for (const path of namespace) if (bound.get(path) !== seq) invalid(`The native install did not advance ${path}'s revision.`);
  for (const path of prior.keys()) {
    if (expected.has(path) && !bound.has(path)) invalid(`The native restore lost the prior revision at ${path}.`);
  }
  for (const [path, revision] of bound) {
    if (revision === prior.get(path) || revision === seq && (namespace.has(path) || affected.has(path))) continue;
    if (revision === seq && installed.get(path)?.mode === 0) {
      // An inherited generation change can advance an already-absent child when an ancestor was replaced.
      let ancestor = parent(path);
      while (ancestor && !replaced.has(ancestor)) ancestor = parent(ancestor);
      if (ancestor) continue;
    }
    invalid(`The native restore returned an unrelated revision for ${path}.`);
  }
}

async function checkedOrigins(paths: ReadonlySet<string>, lookup: LookupOrigins, signal?: AbortSignal) {
  const result = new Map<string, string>();
  const seen = new Set<string>();
  const batch: string[] = [];
  async function consume() {
    signal?.throwIfAborted();
    const ids = await lookup(batch);
    if (ids.length !== batch.length) invalid('The native restore returned incomplete baseline identity evidence.');
    for (const [index, path] of batch.entries()) {
      const id = ids[index];
      if (!id || !decimalId.test(id) || Number(id) < 2 || Number(id) >= firstDynamicId || seen.has(id)) {
        invalid(`The native restore returned an invalid baseline identity at ${path}.`);
      }
      seen.add(id);
      result.set(path, id);
    }
    batch.length = 0;
  }
  for (const path of paths) {
    batch.push(path);
    if (batch.length === restoreOriginBatch) await consume();
  }
  if (batch.length) await consume();
  return result;
}

function assertCheckpointOrigins(point: WorkspaceCheckpoint | undefined, origins: ReadonlyMap<string, string>, signal?: AbortSignal) {
  if (!point) return;
  const revisions = new Map<string, string>();
  for (const { path, revision } of point.revisions) {
    signal?.throwIfAborted();
    if (revisions.has(path) || !decimalId.test(revision) || Number(revision) > point.seq) {
      invalid(`The reserved checkpoint has an invalid revision at ${path}.`);
    }
    revisions.set(path, revision);
  }
  for (const entry of point.changes) {
    signal?.throwIfAborted();
    const { path, baseFileId, fileId, revision, mode } = entry;
    const origin = origins.get(path);
    if (baseFileId !== origin || !mode && (!origin || fileId !== origin) || revision !== (revisions.get(path) ?? '0')) {
      invalid(`The reserved checkpoint has a conflicting baseline identity or revision at ${path}.`);
    }
  }
}

function allocationOrder(a: WorkspaceEntry, b: WorkspaceEntry) {
  const depth = (path: string) => {
    let level = 0;
    for (let offset = 0; offset < path.length; offset++) if (path.charCodeAt(offset) === 47) level++;
    return level;
  };
  return depth(a.path) - depth(b.path) || pathOrder(a, b);
}

function allocationDigest(assigned: WorkspaceEntry[]) {
  const hash = new MappingHash('OMPALLOC01');
  for (const { path, fileId } of assigned.sort(allocationOrder)) {
    hash.text(path);
    hash.u64(fileId);
  }
  hash.u64(assigned.length);
  return hash.finish();
}

function manifestDigest({ changes, revisions }: WorkspaceCheckpoint, signal?: AbortSignal) {
  const hash = createHash('sha256').update('[');
  for (const [index, rows] of [changes, revisions].entries()) {
    if (index) hash.update(',');
    hash.update('[');
    for (const [offset, row] of rows.entries()) {
      signal?.throwIfAborted();
      if (offset) hash.update(',');
      hash.update(JSON.stringify(row));
    }
    hash.update(']');
  }
  return hash.update(']').digest('hex');
}

export type SealedDeltaImage = BaseEntry & { object: string; seal: string };

export function mergeDeltaBindings(...lists: readonly (readonly SealedDeltaImage[] | undefined)[]): readonly SealedDeltaImage[] | undefined {
  let first: readonly SealedDeltaImage[] | undefined;
  let seen: Map<string, SealedDeltaImage> | undefined;
  for (const list of lists) {
    if (!list?.length) continue;
    if (!first) { first = list; continue; }
    seen ??= new Map(first.map(item => [item.object, item]));
    for (const item of list) {
      const prior = seen.get(item.object);
      if (prior && (prior.seal !== item.seal || prior.size !== item.size)) {
        throw unavailableDelta(item.path, item.object, 'The durable D1 binding changed during verification.');
      }
      seen.set(item.object, item);
    }
  }
  return seen ? [...seen.values()] : first;
}

export function assertDeltaBindings(root: string, deltas?: readonly SealedDeltaImage[]) {
  if (!deltas?.length) return;
  withContentReader(root, reader => {
    for (const { path, object, size, seal } of deltas) {
      try {
        if (reader.deltaSeal(object, size) !== seal) throw new Error('The verified D1 descriptor changed.');
      } catch (error) {
        throw unavailableDelta(path, object, error);
      }
    }
  });
}

function unavailableDelta(path: string, object: string, error: unknown) {
  return new ContributionError('PREIMAGE_UNAVAILABLE', `Cannot verify the durable preimage for ${path}.`, {
    path, object, reason: error instanceof Error ? error.message : String(error),
  });
}

/** A shared cold mount records only baseline paths that actually use D1. */
export function referencedBaselineDeltas(root: string, entries: readonly BaseEntry[], signal?: AbortSignal): SealedDeltaImage[] | undefined {
  if (!entries.some(entry => entry.object)) return;
  return withContentReader(root, reader => {
    if (!reader.hasDeltas()) return;
    let result: Map<string, SealedDeltaImage> | undefined;
    for (const entry of entries) {
      signal?.throwIfAborted();
      const { path, object, size } = entry;
      if (!object || result?.get(object)?.size === size) continue;
      try {
        const seal = reader.deltaSeal(object, size);
        if (seal) (result ??= new Map()).set(object, { ...entry, object, seal });
      } catch (error) {
        throw unavailableDelta(path, object, error);
      }
    }
    return result && [...result.values()];
  });
}

/** Mapping proofs identify logical objects, not the physical D1 binding that supplies their bytes. */
export async function verifyReferencedDeltas(root: string, entries: Iterable<BaseEntry & { seal?: string }>,
  options?: VerifyContentOptions & { onObject?: () => void; requireAvailable?: boolean }): Promise<SealedDeltaImage[] | undefined> {
  function* files() {
    for (const entry of entries) if (entry.object) yield entry;
  }
  const work = files();
  const first = work.next();
  if (first.done) return;
  const verified = new Map<string, SealedDeltaImage>();
  await withContentReaderAsync(root, async reader => {
    const hasDeltas = options?.requireAvailable || reader.hasDeltas();
    for (let item: IteratorResult<BaseEntry & { seal?: string }> = first; !item.done; item = work.next()) {
      options?.signal?.throwIfAborted();
      const { path, object, size } = item.value;
      let { seal } = item.value;
      if (!object || !hasDeltas && !seal) continue;
      const previous = verified.get(object);
      if (previous?.size === size && (!seal || previous.seal === seal)) continue;
      try {
        if (!seal && options?.requireAvailable) {
          const location = reader.locate(object, size);
          // Ordinary representations need only metadata on the attested path.
          // An entirely missing descriptor must still fail if nothing supplies this object.
          if (location.kind !== 'delta') continue;
          seal = location.seal;
        }
        seal ??= reader.deltaSeal(object, size);
        if (!seal) continue;
        await reader.verifyDeltaAsync(object, size, seal, options);
        verified.set(object, { ...item.value, object, seal });
      } catch (error) {
        options?.signal?.throwIfAborted();
        throw unavailableDelta(path, object, error);
      }
      options?.onObject?.();
    }
  });
  return verified.size ? [...verified.values()] : undefined;
}

/** Reopening binds the ledger's numeric origins as well as the path mapping. */
export async function attestOpen(root: string, baseline: Pick<MountBaseline, 'digest'>, source: WorkspaceCheckpoint | undefined,
  proof: WorkspaceMappingProof, lookup: LookupOrigins, signal?: AbortSignal) {
  const stamp = nativeCheckpointStamp(root, proof.checkpointId);
  if (mountMapping(baseline.digest, source, signal) !== proof.mapping || allocationDigest([]) !== proof.allocations) {
    invalid('The opened mapping does not match the reserved restore source.');
  }
  if (source?.changes.length || source?.revisions.length) {
    const paths = new Set<string>();
    for (const entry of source.changes) if (entry.baseFileId !== undefined) paths.add(entry.path);
    const origins = await checkedOrigins(paths, lookup, signal);
    assertCheckpointOrigins(source, origins, signal);
  }
  const manifest = source && manifestDigest(source, signal);
  if (nativeCheckpointStamp(root, proof.checkpointId) !== stamp) invalid('The opened restore checkpoint changed during verification.');
  return { stamp, manifest };
}

/** Bind the sealed overlay, file identities and allocations before checking its durable D1 objects. */
export async function attestSeed(root: string, baseline: MountBaseline | SparseMountBaseline, baselineId: string, nativeGroup: string, seed: readonly TreeEntry[],
  source: WorkspaceCheckpoint | undefined, proof: WorkspaceMappingProof, lookup: LookupOrigins, signal?: AbortSignal) {
  const stamp = nativeCheckpointStamp(root, proof.checkpointId);
  const directory = join(safeControl(root, false), 'checkpoints');
  const point = readSeedCheckpoint(directory, baselineId, nativeGroup,
    { id: proof.checkpointId, seq: proof.seq, generation: proof.generation }, signal);
  let entries: readonly BaseEntry[];
  if ('entries' in baseline) entries = baseline.entries;
  else {
    // The sealed version diff includes every affected descendant. Also examine paths named by the actual
    // receipt (including unexpected paths) and their ancestors, without constructing the unchanged tree.
    if (source) invalid('Sparse mount evidence cannot replace verification of a prior checkpoint.');
    const affected = new Set<string>();
    for (const rows of [seed, point.changes, point.revisions]) for (const { path } of rows) {
      signal?.throwIfAborted();
      for (let name = path; name && !affected.has(name); name = parent(name)) affected.add(name);
    }
    entries = baseline.entriesFor(affected);
  }
  const expected = overlayTree(entries, seed);
  const baseChecks = verifyMountImage(entries, expected, point.changes, signal);

  const base = new Map(entries.map(entry => [entry.path, entry]));
  const paths = new Set<string>();
  for (const list of [point.changes, seed, source?.changes]) {
    if (list) for (const { path } of list) if (base.has(path)) paths.add(path);
  }
  const origins = await checkedOrigins(paths, lookup, signal);
  assertCheckpointOrigins(source, origins, signal);
  for (const { path, fileId } of baseChecks) {
    if (origins.get(path) !== fileId) invalid(`The native restore did not retain the reserved identity at ${path}.`);
  }

  for (const entry of point.changes) {
    signal?.throwIfAborted();
    const origin = origins.get(entry.path);
    if (!entry.mode && (!origin || entry.fileId !== origin)) invalid(`The native restore tombstone identifies another baseline path: ${entry.path}.`);
    if (origin) entry.baseFileId = origin;
  }

  const requiresAllocation = reservedAllocations(base, seed, origins, signal);
  const allocated: WorkspaceEntry[] = [];
  for (const entry of point.changes) {
    const { path, mode, fileId } = entry;
    if (!mode || expected.get(path)?.fileId !== undefined) continue;
    if (requiresAllocation.delete(path)) {
      if (Number(fileId) < firstDynamicId) invalid(`The native restore did not allocate an identity at ${path}.`);
      allocated.push(entry);
    } else if (fileId !== origins.get(path)) {
      invalid(`The native restore substituted the inherited identity at ${path}.`);
    }
  }
  if (requiresAllocation.size) invalid('The native restore omitted a required identity allocation.');
  verifySeedRevisions(entries, source, seed, expected, point, origins, signal);
  if (mountMapping(baseline.digest, point, signal) !== proof.mapping || allocationDigest(allocated) !== proof.allocations ||
      nativeCheckpointStamp(root, proof.checkpointId) !== stamp) {
    invalid('The native installed mapping or allocation does not match the verified restore checkpoint.');
  }
  return { point, stamp };
}
