import { createHash } from 'node:crypto';
import type { Baseline } from '../baseline/baseline.ts';
import { digest, directoryMode, order } from '../baseline/baseline-git.ts';
import { baselineIdentities, pathKey, type Tree } from '../collaboration/contribution-replay.ts';
import { ContributionError } from '../workspace/contribution-error.ts';
import { checkedPath, corrupt, encode, parentPath, validEntry, type PackedEntry } from './version-record.ts';

export interface VersionBinding { goalId: string; baselineTree: string; rootIdentity: string; workingTree?: string; }
export interface VersionSource { kind: string; id: string; }
export interface BaselineBinding { tree: string; rootIdentity: string; workingTree: Pick<Baseline['workingTree'], 'tree'>; }
export interface VersionParent {
  goalId: string;
  parent: string;
  before: Tree;
  source: VersionSource;
  exactOrigins?: true;
  parentReceipt?: RevisionReference;
}
export type MerkleRevisionRoot = { mapping: string; seal: string; parentSeal: string | null; pagesDigest: string };
export interface RevisionReference extends Required<VersionBinding> {
  revision: string;
  kind: 'baseline' | 'start' | 'delta';
  parent: string | null;
  parentTree: string | null;
  parentImage: string | null;
  source: VersionSource;
  /** Legacy format 10 carries flat digests. Merkle receipts resolve their root at staging. */
  proof?: 'merkle';
  root?: Readonly<MerkleRevisionRoot>;
  tree: string | null;
  image: string | null;
  digest: string;
  entries: number;
  chunks: number;
  bytes: number;
}
export interface PreparedRevision { readonly ref: Readonly<RevisionReference>; readonly chunks: readonly string[]; }
export type ChangeRow = [path: string, before: PackedEntry | null, after: PackedEntry | null,
  originBefore: string | null, originAfter: string | null];
export const chunkEntries = 256;
const chunkBytes = 4 * 1024 * 1024;
export const missing = (revision: string) => new ContributionError('UNKNOWN_REVISION', `No immutable tree for ${revision} in the requested goal and baseline.`);
export const reused = (revision: string) => new ContributionError('REVISION_REUSED', `The version ${revision} already has a different immutable record.`);

export function scoped(baseline: BaselineBinding, goalId: string): Required<VersionBinding> {
  return { goalId, baselineTree: baseline.tree, workingTree: baseline.workingTree.tree, rootIdentity: baseline.rootIdentity };
}
export function auditedJson<T>(body: string, revision: string): T {
  try { return JSON.parse(body) as T; }
  catch { throw corrupt(revision, 'invalid encoded evidence'); }
}
export function parseRow(body: string, revision: string): ChangeRow {
  const row = auditedJson<ChangeRow>(body, revision);
  if (!Array.isArray(row) || row.length !== 5 || typeof row[0] !== 'string' || !validEntry(row[1]) || !validEntry(row[2]) ||
      (row[3] !== null && typeof row[3] !== 'string') || (row[4] !== null && typeof row[4] !== 'string') || JSON.stringify(row) !== body) {
    throw corrupt(revision, 'invalid canonical change');
  }
  checkedPath(row[0]);
  return row;
}

export const treeRow = (path: string, entry: PackedEntry) => JSON.stringify([path, entry[0], entry[1], entry[2], entry[3]]);
export const imageRow = (path: string, entry: PackedEntry | null, origin: string | null) => JSON.stringify([path, entry, origin]);

export function imageDigests(tree: Tree, ids = baselineIdentities(tree), signal?: AbortSignal): { tree: string; image: string } {
  const old = createHash('sha256').update('[');
  const image = createHash('sha256').update('[');
  let sep = '';
  const paths = new Set(tree.keys());
  if (ids) for (const path of ids.keys()) paths.add(path);
  let oldSep = '';
  for (const path of [...paths].sort()) {
    signal?.throwIfAborted();
    const entry = encode(tree.get(path));
    const origin = ids?.get(path) ?? null;
    if (entry) {
      old.update(oldSep).update(treeRow(path, entry));
      oldSep = ',';
    }
    image.update(sep).update(imageRow(path, entry, origin));
    sep = ',';
  }
  return { tree: old.update(']').digest('hex'), image: image.update(']').digest('hex') };
}

export function checkTree(tree: Tree, signal?: AbortSignal): void {
  const names = new Set<string>();
  for (const [path, entry] of tree) {
    signal?.throwIfAborted();
    checkedPath(path);
    const parent = parentPath(path);
    if (path !== entry.path || names.has(pathKey(path)) || !validEntry(encode(entry)) ||
        (parent && tree.get(parent)?.mode !== directoryMode)) throw new Error(`Invalid indexed tree entry ${path}`);
    names.add(pathKey(path));
  }
}

export type PackedChanges = { chunks: string[]; entries: number; bytes: number; digest: string };

export function changePacker() {
  const hash = createHash('sha256');
  const chunks: string[] = [];
  let pending: string[] = [], size = 2, entries = 0, bytes = 0;
  const flush = () => {
    if (!pending.length) return;
    const chunk = `[${pending.join(',')}]`;
    hash.update(digest(chunk)).update('\n');
    chunks.push(chunk);
    bytes += Buffer.byteLength(chunk);
    pending = [];
    size = 2;
  };
  function add(row: ChangeRow) {
    const encoded = JSON.stringify(row);
    const length = Buffer.byteLength(encoded);
    if (length + 2 > chunkBytes) throw new Error(`An indexed version row exceeds the stage byte limit: ${row[0]}`);
    if (pending.length === chunkEntries || size + length + 1 > chunkBytes) flush();
    size += length + (pending.length ? 1 : 0);
    pending.push(encoded);
    entries++;
  }
  return {
    add,
    finish(): PackedChanges {
      flush();
      return { chunks, entries, bytes, digest: hash.digest('hex') };
    },
  };
}

export function packChanges(rows: Iterable<ChangeRow>, signal?: AbortSignal): PackedChanges {
  const packer = changePacker();
  for (const row of rows) {
    signal?.throwIfAborted();
    packer.add(row);
  }
  return packer.finish();
}

export function* imageRows(tree: Tree, ids = baselineIdentities(tree)): IterableIterator<ChangeRow> {
  const paths = new Set(tree.keys());
  if (ids) for (const path of ids.keys()) paths.add(path);
  for (const path of [...paths].sort()) yield [path, null, encode(tree.get(path)), null, ids?.get(path) ?? null];
}

export function originChanged(before: PackedEntry | null, after: PackedEntry | null): boolean {
  if (before?.[0] !== directoryMode) return false;
  if (after?.[0] !== directoryMode) return true;
  const known = before[3] ?? after[4];
  return known !== null && after[3] !== null && known !== after[3];
}

export function encodeVersion(tree: Tree, parent: VersionParent | null, signal?: AbortSignal, legacy = false) {
  checkTree(tree, signal);
  const oldIds = parent && baselineIdentities(parent.before);
  let ids = baselineIdentities(tree);
  if (parent && !parent.exactOrigins && oldIds?.size && ids !== oldIds) {
    const inherited = new Map(oldIds);
    for (const [path, id] of ids ?? []) inherited.set(path, id);
    ids = inherited;
  }
  const result = legacy ? imageDigests(tree, ids, signal) : null;
  function* changes(): IterableIterator<ChangeRow> {
    if (!parent) { yield* imageRows(tree, ids); return; }
    const paths = new Set(parent.before.keys());
    for (const path of tree.keys()) paths.add(path);
    if (ids) for (const path of ids.keys()) paths.add(path);
    if (oldIds) for (const path of oldIds.keys()) paths.add(path);
    const reset = new Set<string>();
    for (const [path, before] of parent.before) if (before.mode === directoryMode && originChanged(encode(before), encode(tree.get(path)))) reset.add(path);
    for (const path of [...paths].sort()) {
      const before = parent.before.get(path), after = tree.get(path);
      const was = oldIds?.get(path) ?? null, now = ids?.get(path) ?? null;
      const sameImage = before === after || before && after && before.mode === after.mode && before.object === after.object &&
        before.size === after.size && (before.fileId ?? null) === (after.fileId ?? null) &&
        (before.baseFileId ?? null) === (after.baseFileId ?? null);
      if (was === now && sameImage) {
        if (!after || !reset.size) continue;
        let ancestor = parentPath(path);
        while (ancestor && !reset.has(ancestor)) ancestor = parentPath(ancestor);
        if (!ancestor) continue;
      }
      yield [path, encode(before), encode(after), was, now];
    }
  }
  return { result, body: packChanges(changes(), signal) };
}

export const rowSeal = (scope: string, revision: string, position: number, body: string) => digest(JSON.stringify([scope, revision, position, body]));
export const canonicalOrder = order;
