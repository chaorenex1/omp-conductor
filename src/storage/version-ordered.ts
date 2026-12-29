import { directoryMode } from '../baseline/baseline-git.ts';
import { pathKey, type FileDelta, type TreeEntry } from '../collaboration/contribution-replay.ts';
import { ContributionError } from '../workspace/contribution-error.ts';
import type { MerklePages } from './merkle-pages.ts';
import { originChanged, packChanges, type ChangeRow } from './version-codec.ts';
import { checkedPath, corrupt, encode, parentPath, validEntry, type PackedEntry } from './version-record.ts';

export const samePacked = (a: PackedEntry | null, b: PackedEntry | null): boolean => a === b || a !== null && b !== null &&
  a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3] && a[4] === b[4];

/** Plan simultaneous changes against the fixed parent's live namespace and raw origin keys. */
export function packPageDelta(pages: MerklePages, root: string, revision: string, files: readonly FileDelta[],
  origins: ReadonlyMap<string, string> | undefined, exactOrigins: boolean, signal?: AbortSignal) {
  const changes = new Map<string, ChangeRow>();
  const live = new Map<string, TreeEntry | undefined>();
  const read = (path: string) => {
    const key = pathKey(path);
    if (!live.has(key)) live.set(key, pages.entry(root, path));
    return live.get(key);
  };
  const origin = (path: string, was: string | null) => origins?.get(path) ?? (exactOrigins ? null : was);
  const retired: string[] = [];
  const created = new Map<string, string>();
  for (const { path, before, after } of files) {
    signal?.throwIfAborted();
    checkedPath(path);
    const prior = encode(before ?? undefined), next = encode(after ?? undefined);
    if ((before && before.path !== path) || (after && after.path !== path) || changes.has(path) || !validEntry(prior) || !validEntry(next)) {
      throw corrupt(revision, `invalid delta at ${path}`);
    }
    const found = read(path);
    if (!samePacked(prior, found?.path === path ? encode(found) : null)) {
      throw new ContributionError('STALE_REAL_INPUT', `The immutable preimage differs at ${path}.`, { path });
    }
    const was = pages.origin(root, path);
    changes.set(path, [path, prior, next, was, origin(path, was)]);
    if (originChanged(prior, next)) retired.push(path);
    if (next) {
      const key = pathKey(path);
      if (created.has(key)) throw corrupt(revision, `duplicate path name at ${path}`);
      created.set(key, path);
    }
  }
  const resetting = new Set(retired);
  const retiredNames = new Set(retired.map(pathKey));
  for (const path of retired) {
    let covered = false;
    for (let parent = parentPath(pathKey(path)); parent; parent = parentPath(parent)) {
      if (retiredNames.has(parent)) { covered = true; break; }
    }
    if (covered) continue;
    for (const member of pages.rows(root, path)) {
      signal?.throwIfAborted();
      if (!member.entry || member.path === path || changes.has(member.path)) continue;
      for (let parent = parentPath(member.path); parent; parent = parentPath(parent)) {
        if (resetting.has(parent) && changes.get(parent)![2]?.[0] !== directoryMode) {
          throw corrupt(revision, `missing directory for ${member.path}`);
        }
      }
      changes.set(member.path, [member.path, member.entry, member.entry, member.origin, origin(member.path, member.origin)]);
    }
  }
  for (const [path, value] of origins ?? []) {
    signal?.throwIfAborted();
    checkedPath(path);
    if (typeof value !== 'string' || !value) throw corrupt(revision, `invalid origin at ${path}`);
    if (changes.has(path)) continue;
    const found = read(path), entry = found?.path === path ? encode(found) : null;
    const was = pages.origin(root, path);
    changes.set(path, [path, entry, entry, was, origin(path, was)]);
  }
  if (exactOrigins) for (const { path, entry, origin: was } of pages.rows(root)) {
    signal?.throwIfAborted();
    if (was !== null && !changes.has(path)) changes.set(path, [path, entry, entry, was, origin(path, was)]);
  }
  for (const path of created.values()) {
    const prior = read(path);
    if (prior && prior.path !== path && changes.get(prior.path)?.[2] !== null) throw corrupt(revision, `duplicate path name at ${path}`);
    const parent = parentPath(path);
    if (!parent) continue;
    const replacement = created.get(pathKey(parent));
    const update = changes.get(parent);
    const priorParent = read(parent);
    const actual = replacement && replacement !== parent ? null : update ? update[2] : priorParent?.path === parent ? encode(priorParent) : null;
    if (actual?.[0] !== directoryMode) throw corrupt(revision, `missing directory for ${path}`);
  }
  function* rows(): IterableIterator<ChangeRow> {
    for (const path of [...changes.keys()].sort()) {
      const change = changes.get(path)!;
      const [, prior, next, was, now] = change;
      if (was !== now || !samePacked(prior, next)) { yield change; continue; }
      if (next) for (let parent = parentPath(path); parent; parent = parentPath(parent)) {
        if (resetting.has(parent)) { yield change; break; }
      }
    }
  }
  return packChanges(rows(), signal);
}
