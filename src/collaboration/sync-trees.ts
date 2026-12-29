import type { Database } from 'bun:sqlite';
import { directoryMode, order } from '../baseline/baseline-git.ts';
import { includeRevisionSubtrees, revisionChanges, revisionEntries, type BaselineBinding } from '../storage/version-store.ts';
import { ContributionError } from '../workspace/contribution-error.ts';
import { inheritBaselineIdentities, overlayTree, portableDelta, treeDeltas, type FileDelta, type Fragment,
  type Tree, type TreeEntry } from './contribution-replay.ts';

export type SyncBaseline = BaselineBinding & { root: string };
type Scope = { paths: Set<string>; directories: Set<string> };
type Images = { v0: Tree; base: Tree; target: Tree };
type PublicProjection = Images & { paths: ReadonlySet<string>; affected: ReadonlySet<string>; explicit: ReadonlySet<string> };
type Range = { paths: ReadonlySet<string>; files: ReadonlyMap<string, FileDelta>; projection?: { lineage: readonly Fragment[]; value: PublicProjection } };

/** A fanout borrows immutable evidence, never a group's checkpoint or authority. */
export class SyncRanges {
  private readonly ranges = new Map<string, Range>();
  private retained = 0;

  delta(db: Database, baseline: SyncBaseline, goalId: string, before: string, after: string): Range {
    const key = JSON.stringify([goalId, baseline.rootIdentity, baseline.tree, before, after]);
    const cached = this.ranges.get(key);
    if (cached) return cached;
    const paths = new Set<string>();
    const files = new Map<string, FileDelta>();
    for (const file of revisionChanges(db, baseline, before, after, goalId, undefined, { mappingPaths: paths, explicitFileIds: true })) {
      files.set(file.path, file);
    }
    const range = { paths, files };
    if (this.ranges.size === 128 || (this.retained && paths.size && this.retained + paths.size > 65536)) {
      this.ranges.clear();
      this.retained = 0;
    }
    this.ranges.set(key, range);
    this.retained += paths.size;
    return range;
  }
}

export type Projection = Images & { paths: ReadonlySet<string>; affected: ReadonlySet<string>; explicit: ReadonlySet<string>;
  work: Tree; checkpoint: ReadonlyMap<string, TreeEntry> };

function exactEntries(db: Database, baseline: SyncBaseline, goalId: string, rev: string, paths: Iterable<string>, origins = true): Tree {
  const entries = revisionEntries(db, baseline, rev, paths, goalId, origins);
  for (const [path, entry] of entries) if (path !== entry.path) entries.delete(path);
  return entries;
}

function sameImage(a?: TreeEntry | null, b?: TreeEntry | null): boolean {
  return a?.mode === b?.mode && a?.object === b?.object && a?.size === b?.size;
}

function checkpointMap(changes: readonly TreeEntry[]): Map<string, TreeEntry> {
  const checkpoint = new Map<string, TreeEntry>();
  for (const entry of changes) {
    if (checkpoint.has(entry.path)) throw new ContributionError('AUDIT_UNKNOWN', `Duplicate checkpoint path ${entry.path}.`);
    checkpoint.set(entry.path, entry);
  }
  return checkpoint;
}

/** Compare the complete V0-relative checkpoint, without loading unchanged public paths per group. */
function checkpointDeltas(db: Database, baseline: SyncBaseline, goalId: string, seed: Range,
  checkpoint: ReadonlyMap<string, TreeEntry>): FileDelta[] {
  const extraPaths = [];
  for (const path of checkpoint.keys()) if (!seed.files.has(path)) extraPaths.push(path);
  const inherited = extraPaths.length ? exactEntries(db, baseline, goalId, baseline.tree, extraPaths, false) : undefined;
  const deltas: FileDelta[] = [];
  function compare(path: string, before: TreeEntry | null, actual: TreeEntry | null) {
    const original = before?.fileId ?? actual?.baseFileId;
    if (!sameImage(before, actual) || original && actual?.fileId && original !== actual.fileId) {
      deltas.push({ path, before, after: actual });
    }
  }
  for (const [path, { before, after }] of seed.files) {
    const entry = checkpoint.get(path);
    compare(path, after, entry ? entry.mode ? entry : null : before);
  }
  for (const [path, entry] of checkpoint) if (!seed.files.has(path)) {
    const before = inherited?.get(path) ?? null;
    if (!entry.mode && !before) throw new ContributionError('AUDIT_UNKNOWN', `A checkpoint retires an absent V0 path at ${path}.`);
    compare(path, before, entry.mode ? entry : null);
  }
  return deltas;
}

export function matchesSyncSeed(db: Database, baseline: SyncBaseline, goalId: string, seed: Range,
  changes: readonly TreeEntry[]): boolean {
  return checkpointDeltas(db, baseline, goalId, seed, checkpointMap(changes)).length === 0;
}

function include({ paths, directories }: Scope, files: Iterable<FileDelta>) {
  for (const { path, before, after } of files) {
    paths.add(path);
    if ((before?.mode === directoryMode || after?.mode === directoryMode) &&
      (before?.mode !== after?.mode || before?.fileId !== after?.fileId)) directories.add(path);
  }
}

function includeParents(paths: Set<string>) {
  for (const path of paths) for (let slash = path.lastIndexOf('/'); slash !== -1; slash = path.lastIndexOf('/', slash - 1)) {
    const parent = path.slice(0, slash);
    if (paths.has(parent)) break;
    paths.add(parent);
  }
}

function projectImages(db: Database, baseline: SyncBaseline, goalId: string, baseRev: string, targetRev: string,
  paths: ReadonlySet<string>, common?: Images): Images {
  function read(revision: string, prior?: Tree) {
    const extra = exactEntries(db, baseline, goalId, revision, paths);
    if (!prior) return extra;
    for (const [path, entry] of prior) extra.set(path, entry);
    inheritBaselineIdentities(extra, prior);
    return extra;
  }
  const v0 = read(baseline.tree, common?.v0);
  const base = baseRev === baseline.tree ? v0 : read(baseRev, common?.base);
  const target = targetRev === baseRev ? base : targetRev === baseline.tree ? v0 : read(targetRev, common?.target);
  return { v0, base, target };
}

/** Load only affected namespaces, including both raw names on a folded-path rename. */
export function projectSyncTrees(db: Database, baseline: SyncBaseline, goalId: string, baseRev: string, targetRev: string,
  seed: Range, range: Range, incoming: readonly Fragment[], changes: readonly TreeEntry[] | undefined,
  privateLineages: Iterable<readonly FileDelta[]>): Projection {
  const revisions = new Set([baseline.tree, baseRev, targetRev]);
  let common = range.projection?.lineage === incoming ? range.projection.value : undefined;
  if (!common) {
    const scope = { paths: new Set(range.paths), directories: new Set<string>() };
    include(scope, range.files.values());
    for (const fragment of incoming) include(scope, fragment.files);
    const affected = new Set(scope.paths);
    includeRevisionSubtrees(db, baseline, revisions, scope.directories, goalId, scope.paths);
    includeParents(scope.paths);
    const explicit = new Set<string>();
    for (const file of range.files.values()) if (file.after?.fileId !== undefined) explicit.add(file.path);
    common = { paths: scope.paths, affected, explicit, ...projectImages(db, baseline, goalId, baseRev, targetRev, scope.paths) };
    range.projection ??= { lineage: incoming, value: common };
  }
  const checkpoint = checkpointMap(changes ?? []);
  const local = { paths: new Set<string>(), directories: new Set<string>() };
  const unaccounted = changes ? checkpointDeltas(db, baseline, goalId, seed, checkpoint) : [];
  include(local, unaccounted);
  for (const files of privateLineages) include(local, files);
  const affected = local.paths.size ? new Set([...common.affected, ...local.paths]) : common.affected;
  includeRevisionSubtrees(db, baseline, revisions, local.directories, goalId, local.paths);
  includeParents(local.paths);
  for (const path of local.paths) if (common.paths.has(path)) local.paths.delete(path);
  const paths = local.paths.size ? new Set([...common.paths, ...local.paths]) : common.paths;
  const images = local.paths.size ? projectImages(db, baseline, goalId, baseRev, targetRev, local.paths, common) : common;
  const projection = { v0: images.v0, base: images.base, target: images.target, paths, affected, checkpoint, explicit: common.explicit };
  const scopedChanges = changes?.filter(entry => paths.has(entry.path));
  const work = scopedChanges && (scopedChanges.length || unaccounted.length) ?
    overlayTree([...images.v0.values()], scopedChanges, images.base) : images.base;
  return { ...projection, work };
}

export function realSyncTree(db: Database, baseline: SyncBaseline, goalId: string, revision: string, paths: ReadonlySet<string>): Tree {
  return exactEntries(db, baseline, goalId, revision, paths);
}

/** The native API takes a V0-relative overlay. Preserve the already confirmed paths outside the comparison. */
export function syncOverlay({ v0, paths, explicit, checkpoint }: Projection, tree: Tree): TreeEntry[] {
  const affected = portableDelta(v0, tree);
  if (!explicit.size && !checkpoint.size) return affected;
  const count = affected.length;
  const included = new Set(affected.map(entry => entry.path));
  const rebuilt = new Set<string>();
  for (const path of explicit) {
    const next = tree.get(path);
    if (!next?.fileId || included.has(path)) continue;
    affected.push(next);
    included.add(path);
    if (next.mode === directoryMode && checkpoint.get(path)?.fileId !== next.fileId) rebuilt.add(path);
  }
  for (const [path, entry] of checkpoint) {
    const next = tree.get(path);
    if (!paths.has(path) || next?.fileId !== undefined && next.fileId === entry.fileId && sameImage(entry, next) && !included.has(path)) {
      affected.push(entry);
      included.add(path);
    }
  }
  // An explicit replacement directory must also name the surviving children.
  if (rebuilt.size) for (const [path, entry] of tree) {
    if (included.has(path)) continue;
    for (let slash = path.lastIndexOf('/'); slash !== -1; slash = path.lastIndexOf('/', slash - 1)) {
      if (!rebuilt.has(path.slice(0, slash))) continue;
      if (!entry.fileId) throw new ContributionError('AUDIT_UNKNOWN', `Missing retained identity at ${path}.`, { path });
      affected.push(entry);
      break;
    }
  }
  return affected.length === count ? affected : affected.sort(order);
}

export function proveSyncInstall(projection: Projection, expected: Tree, changes: readonly TreeEntry[]): void {
  const actual = checkpointMap(changes);
  function unexpected(path: string): never {
    throw new ContributionError('AUDIT_UNKNOWN', `The installed group checkpoint differs at ${path}.`, { path });
  }
  for (const [path, entry] of actual) if (!projection.paths.has(path)) {
    const before = projection.checkpoint.get(path);
    if (!sameImage(before, entry) || before?.fileId !== entry.fileId || before?.baseFileId !== entry.baseFileId) unexpected(path);
  }
  for (const path of projection.checkpoint.keys()) if (!projection.paths.has(path) && !actual.has(path)) unexpected(path);
  const scoped = changes.filter(entry => projection.paths.has(entry.path));
  const installed = overlayTree([...projection.v0.values()], scoped, projection.base);
  const mismatch = treeDeltas(expected, installed, scoped)[0];
  if (mismatch) unexpected(mismatch.path);
}
