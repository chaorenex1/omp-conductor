import type { Database } from 'bun:sqlite';
import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { directoryMode, executableMode, fileMode } from '../baseline/baseline-files.ts';
import { checkPath, fold, headEntries, identity, indexEntries, relativePosix, selectGitPaths, worktreeBoundary } from '../baseline/baseline-git.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { nativeCaptureBatchSize, withNativeCollector, type NativeCollector, type NativeDirectory, type NativeObject,
  type NativeResult, type NativeStamp } from '../baseline/native-collector.ts';
import { pathKey, type Tree, type TreeEntry } from '../collaboration/contribution-replay.ts';
import type { RealIndexCatalogue } from '../storage/real-index.ts';
import { assertPublicationInput, readPublicationGitInput } from './publication-input.ts';
import type { ScanTiming } from './scan-timing.ts';

export type RealPathIssue = { path: string; reason: string; retry?: true; excluded?: true };
export type RealImage = { entry: TreeEntry | null; identity: string | null; mtimeNs?: string; ctimeNs?: string };
export type RealKnown = {
  get(path: string): RealImage | undefined;
  children(path: string): Iterable<[string, RealImage]>;
  subtrees(paths: ReadonlySet<string>): Iterable<string>;
  directories(): Iterable<string>;
  identityPaths(identity: string): readonly string[];
};
/** Actual worktree read and content-store activity, independent of content revision creation. */
export type RealScanStats = {
  directoryEntries: number; filesHashed: number; bytesHashed: number; bytesReread: number;
  objectsReused: number; bytesReused: number; objectsWritten: number; bytesWritten: number; bytesVerifiedInCas: number;
};
export type RealImages = {
  images: Map<string, RealImage>; issues: RealPathIssue[]; deferred: string[]; expanded: string[]; scanStats: RealScanStats;
  discoveryVerified: boolean;
  opaqueDirectories: boolean;
  controlParent?: RealIndexCatalogue['controlParent'];
  scope: { subtrees: string[]; namespaces: string[]; identities: string[]; allDirectories: boolean };
};
type RepositoryBinding = Pick<Baseline, 'root' | 'rootIdentity' | 'repository'>;

export function emptyRealScanStats(): RealScanStats {
  return { directoryEntries: 0, filesHashed: 0, bytesHashed: 0, bytesReread: 0,
    objectsReused: 0, bytesReused: 0, objectsWritten: 0, bytesWritten: 0, bytesVerifiedInCas: 0 };
}

export function realPathBoundary(baseline: RepositoryBinding, mountRoot?: string): (path: string) => boolean {
  const { gitDir, commonDir, indexPath } = baseline.repository;
  return worktreeBoundary(baseline.root, gitDir, commonDir, indexPath, mountRoot);
}

function sameSample(a: BigIntStats, b: BigIntStats) {
  return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev &&
    (process.platform === 'win32' || a.birthtimeNs === b.birthtimeNs) &&
    a.mode === b.mode && a.size === b.size && a.nlink === b.nlink && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function at(path: string) {
  try { return lstatSync(path, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

class SamplingError extends Error {
  constructor(message: string, readonly retry?: true) { super(message); }
}

function nativeVersion(info: BigIntStats) { return `${info.mtimeNs}:${info.ctimeNs}`; }
function nativeTarget(path: string, info: BigIntStats) { return { path, identity: identity(info), version: nativeVersion(info) }; }

function sampled<T>(result: NativeResult<T>): T {
  if (result.ok) return result.value;
  const { code, message } = result;
  throw new SamplingError(message, ['UNSTABLE', 'NOT_FOUND', 'NOT_DIRECTORY', 'NOT_FILE', 'DEADLINE'].includes(code) ? true : undefined);
}

export function knownRealImages(tree: Tree, identities?: Readonly<Record<string, string | null>>,
  baselineIdentities?: Readonly<Record<string, string>>): RealKnown {
  const identityAt = (path: string) => identities && Object.hasOwn(identities, path) ? identities[path]! : baselineIdentities?.[path] ?? null;
  let aliases: Map<string, string[]> | undefined;
  return {
    get(path) {
      const entry = tree.get(path);
      if (entry || identities && Object.hasOwn(identities, path)) return { entry: entry ?? null, identity: identityAt(path) };
    },
    *children(path) {
      for (const [name, entry] of tree) if (parent(name) === path) yield [name, { entry, identity: identityAt(name) }];
    },
    *subtrees(paths) {
      const scopes = new Set(Array.from(paths, pathKey));
      for (const path of tree.keys()) {
        for (let key = pathKey(path);; key = parent(key)) {
          if (scopes.has(key)) { yield path; break; }
          if (!key) break;
        }
      }
    },
    *directories() {
      for (const [path, entry] of tree) if (entry.mode === directoryMode) yield path;
    },
    identityPaths(identity) {
      if (!aliases) {
        aliases = new Map();
        for (const path of tree.keys()) {
          const key = identityAt(path);
          if (!key) continue;
          const names = aliases.get(key);
          if (names) names.push(path);
          else aliases.set(key, [path]);
        }
      }
      return aliases.get(identity) ?? [];
    },
  };
}

/** An event names a suspect path, not its state. Only stable reads establish content. */
export async function captureRealImages(baseline: RepositoryBinding, known: RealKnown, pending: ReadonlySet<string>, options: {
  paths?: readonly string[]; namespaces?: readonly string[]; mountRoot?: string; signal?: AbortSignal; timing?: ScanTiming;
  resolvedNamespaces?: ReadonlySet<string>; discoveryCheckpoint?: boolean;
  delivery?: { assertAuthority(): void; priorGit?: ReadonlyMap<string, { object: string; size: number }> };
  scan?: {
    id: string; assertAuthority: () => void; admitWriter?: (db: Database) => void;
    observed: (bytes: number, complete?: true) => void;
  };
} = {}): Promise<RealImages> {
  const { paths, namespaces, mountRoot, signal, scan, timing, resolvedNamespaces, delivery } = options;
  const needsWriteProof = options.discoveryCheckpoint && process.platform === 'win32';
  let discoveryVerified = true;
  const { root } = baseline;
  const excluded = realPathBoundary(baseline, mountRoot);
  const images = new Map<string, RealImage>();
  const scanStats = emptyRealScanStats();
  const issues: RealPathIssue[] = [];
  const unsupported = new Map<string, { issue: RealPathIssue; query: string; directory: boolean; confirm: () => void }>();
  const deferred = new Set<string>();
  const seen = new Map<string, boolean>();
  const names = process.platform === 'win32' ? new Map<string, string>() : undefined;
  type DirectoryBinding = { info: BigIntStats; full: string; retainControlDirectory: boolean };
  const parents = new Map<string, DirectoryBinding>();
  const rootInfo = at(root);
  const sampleChanged = () => new SamplingError('File or directory changed during reading.', true);
  if (!rootInfo?.isDirectory() || identity(rootInfo) !== baseline.rootIdentity) {
    throw new SamplingError('The real project root identity changed.');
  }
  const roots = new Set(paths ?? ['']);
  const rootQueue = [...roots];
  const expanded: string[] = [];
  const inspected = new Set<string>();
  const enumerated = new Set<string>();
  const absentDirectories = new Set<string>();
  const namespaceListings = new Map<string, NativeDirectory['entries']>();
  const aliases = new Map<string, readonly string[]>();
  type FileBinding = { path: string; info: BigIntStats; mode: number; confirm: () => void };
  type SharedFile = { first: FileBinding; more: FileBinding[]; sample?: NativeObject; changed?: true };
  type PendingFile = { binding: FileBinding; existing?: { object: string; size: number }; shared?: SharedFile };
  const fileQueue: PendingFile[] = [];
  const directoryQueue: { path: string; binding: DirectoryBinding }[] = [];
  const walks: { path: string; entries: NativeDirectory['entries']; next: number }[] = [];
  let shared: Map<string, SharedFile> | undefined;
  let unstableIdentities: Set<string> | undefined;
  let allDirectories = false;
  const queued = (path: string, includingSelf = true) => {
    if (delivery) return includingSelf && roots.has(path);
    if (roots.has('')) return includingSelf || path !== '';
    for (let name = includingSelf ? path : parent(path); name; name = parent(name)) {
      if (roots.has(name)) return true;
    }
    return false;
  };
  const expand = (path: string) => {
    if (delivery || queued(path)) return;
    roots.add(path);
    rootQueue.push(path);
    expanded.push(path);
  };
  const identityPaths = (key: string) => {
    let paths = aliases.get(key);
    if (!paths) { paths = known.identityPaths(key); aliases.set(key, paths); }
    return paths;
  };
  let aliasReservations: Map<string, boolean> | undefined;
  const expandAliases = (key: string) => {
    if (delivery) return false;
    const prior = aliasReservations?.get(key);
    if (prior !== undefined) return prior;
    const whole = roots.has('');
    if (whole && !pending.size) return false;
    let reserved = false;
    for (const path of identityPaths(key)) {
      if (!whole) expand(path);
      if (isReserved(path)) { deferred.add(path); reserved = true; }
    }
    (aliasReservations ??= new Map()).set(key, reserved);
    return reserved;
  };
  const empty: RealImage = { entry: null, identity: null };
  const observed = (entry: TreeEntry, info: BigIntStats): RealImage => ({
    entry, identity: identity(info), mtimeNs: String(info.mtimeNs), ctimeNs: String(info.ctimeNs),
  });
  const pendingKeys = new Set(Array.from(pending, pathKey));
  const isReserved = (path: string) => {
    for (let p = pathKey(path); p; p = parent(p)) if (pendingKeys.has(p)) return true;
    return false;
  };
  const note = (path: string, error: unknown) => {
    signal?.throwIfAborted();
    const code = (error as NodeJS.ErrnoException)?.code;
    const retry = error instanceof SamplingError ? error.retry :
      ['EBUSY', 'EAGAIN', 'ENOENT', 'ENOTDIR', 'ESTALE', 'EPERM', 'EACCES'].includes(code ?? '');
    issues.push({ path, reason: error instanceof SamplingError ? error.message :
      code ? `Unable to read the working path (${code}).` : 'Unable to verify the working path.', ...(retry ? { retry: true } : {}) });
  };
  const invalidateIdentity = (key: string, error: SamplingError) => {
    (unstableIdentities ??= new Set()).add(key);
    const cached = shared?.get(key);
    if (!cached || cached.changed) return;
    cached.changed = true;
    note(cached.first.path, error);
    for (const alias of cached.more) note(alias.path, error);
    cached.more.length = 0;
  };
  const staleListing = (listed: NativeStamp, current: BigIntStats | undefined) => {
    const error = sampleChanged();
    if (listed.mode === fileMode || listed.mode === executableMode) invalidateIdentity(listed.identity, error);
    if (current?.ino && current.isFile()) {
      const key = identity(current);
      if (key !== listed.identity) invalidateIdentity(key, error);
    }
    return error;
  };
  const noteUnsupported = (path: string, reason: string, confirm: () => void, directory = false) => {
    confirm();
    const issue = { path, reason };
    issues.push(issue);
    unsupported.set(fold(path), { issue, query: directory ? `${path}/` : path, directory, confirm });
  };
  const chain: string[] = [];
  const stableParent = (dir: string): void => {
    const rootNow = at(root);
    if (!rootNow?.isDirectory() || identity(rootNow) !== baseline.rootIdentity) throw sampleChanged();
    chain.length = 0;
    for (let path = dir; path; path = parent(path)) chain.push(path);
    for (let i = chain.length - 1; i >= 0; i--) {
      const previous = parents.get(chain[i]!);
      const now = previous && at(previous.full);
      if (!now?.isDirectory() || !sameSample(previous!.info, now)) throw sampleChanged();
    }
  };
  const confirmedDirectory = (path: string, binding: { info: BigIntStats; full: string }) => {
    stableParent(path);
    if (!path) {
      const current = at(binding.full);
      if (!current?.isDirectory() || !sameSample(binding.info, current)) throw sampleChanged();
    }
  };
  const inventory = (result: NativeResult<NativeDirectory>, binding: { info: BigIntStats; full: string }) => {
    const { path } = result;
    const { nested, stamp, entries } = sampled(result);
    scanStats.directoryEntries += entries.length;
    if (nested || stamp.identity !== identity(binding.info) || stamp.version !== nativeVersion(binding.info)) throw sampleChanged();
    confirmedDirectory(path, binding);
    return entries;
  };
  let controlParent: RealIndexCatalogue['controlParent'];
  const enqueueChildren = (path: string, binding: DirectoryBinding, entries: NativeDirectory['entries']) => {
    if (!binding.retainControlDirectory && !entries.some(({ name }) => !excluded(`${path}/${name}`))) {
      // A control-only .omp is not a content entry, but its inode is still a
      // visible namespace: the next .omp child may be a real worktree input.
      const identity = images.get(path)?.identity;
      if (identity) controlParent = { path, identity };
      images.delete(path);
    }
    enumerated.add(path);
    if (entries.length) walks.push({ path, entries, next: 0 });
  };
  const enumerate = (path: string, binding: DirectoryBinding) => {
    const entries = namespaceListings.get(path);
    if (!entries) { directoryQueue.push({ path, binding }); return; }
    namespaceListings.delete(path);
    confirmedDirectory(path, binding);
    enqueueChildren(path, binding, entries);
  };
  const recordFile = ({ path, info, mode, confirm }: FileBinding, { object, size }: NativeObject) => {
    confirm();
    images.set(path, observed({ path, mode, object, size }, info));
    scan?.observed(0, true);
  };
  const readPath = (path: string, recursive: boolean, listed?: NativeStamp): void => {
    signal?.throwIfAborted();
    if (path && excluded(path)) return;
    if (path && isReserved(path)) { deferred.add(path); return; }
    if (seen.get(path)) return;
    if (seen.has(path)) {
      const binding = recursive && parents.get(path);
      if (!binding) return;
      seen.set(path, true);
      try { enumerate(path, binding); }
      catch (error) { note(path, error); }
      return;
    }
    seen.set(path, recursive);
    if (path) {
      try { checkPath(path); }
      catch { note(path, new SamplingError('The path is not representable in the provider.')); return; }
    }
    const dir = parent(path);
    if (dir) {
      readPath(dir, false);
      if (!parents.has(dir)) return; // Refuse to resolve through an unverified or absent ancestor.
    }
    const full = join(root, path);
    try {
      stableParent(dir);
      const info = path ? at(full) : rootInfo;
      let previous = path ? known.get(path) : undefined;
      if (listed && (!info?.ino || identity(info) !== listed.identity || nativeVersion(info) !== listed.version)) {
        throw staleListing(listed, info);
      }
      if (info?.ino === 0n) throw sampleChanged();
      if (!info) {
        if (at(full)) throw sampleChanged();
        stableParent(dir);
        if (previous?.entry?.mode === directoryMode) {
          absentDirectories.add(path);
          if (!recursive) expand(path);
        }
        if (previous?.identity && previous.entry?.mode !== directoryMode) expandAliases(previous.identity);
        images.set(path, empty);
        return;
      }
      const confirmed = () => {
        stableParent(dir);
        const now = at(full);
        if (!now || !sameSample(info, now)) throw sampleChanged();
      };
      const key = identity(info);
      if (previous?.identity && previous.entry?.mode !== directoryMode && previous.identity !== key) expandAliases(previous.identity);
      if (!info.isDirectory() && !info.isFile()) {
        noteUnsupported(path, 'Symbolic links and special files are not supported.', confirmed);
        return;
      }
      const real = realpathSync.native(full);
      const expected = relativePosix(root, real);
      if (fold(expected) !== fold(path)) throw new SamplingError('Working path resolved outside its original binding.');
      if (expected !== path) {
        if (delivery) throw new SamplingError('The working path has a different canonical spelling.');
        // If this is a required ancestor, the rename covers both entire directory spellings.
        if (info.isDirectory()) { expand(path); expand(expected); }
        else expand(expected);
        readPath(expected, recursive);
        stableParent(dir);
        return;
      }
      if (path && names) {
        const k = pathKey(path);
        const prior = names.get(k);
        if (prior && prior !== path) throw new SamplingError('Working paths have an ambiguous spelling.');
        names.set(k, path);
        // Preserve the indexed spelling and mode when a canonical name differs.
        if (!previous?.entry) {
          const oldSpelling = identityPaths(key).find(other => other !== path && fold(other) === fold(path));
          if (oldSpelling) { previous = known.get(oldSpelling); expand(oldSpelling); }
        }
      }
      const wasDirectory = previous?.entry?.mode === directoryMode;
      if (!recursive && path && (wasDirectory !== info.isDirectory() ||
          wasDirectory && (key !== previous?.identity || previous?.entry?.path !== path))) expand(path);
      if (info.isDirectory()) {
        if (path && at(join(real, '.git'))) {
          noteUnsupported(path, 'Nested Git repositories are not supported in this workspace.', () => {
            confirmed();
            if (!at(join(real, '.git'))) throw sampleChanged();
          }, true);
          return;
        }
        confirmed();
        const binding = { info, full: real, retainControlDirectory: path.toLowerCase() !== '.omp' || !!previous?.entry };
        parents.set(path, binding);
        images.set(path, observed({ path, mode: directoryMode, size: 0, object: null }, info));
        if (recursive) enumerate(path, binding);
        return;
      }
      if (info.nlink > 1n && expandAliases(key)) { deferred.add(path); return; }
      if (unstableIdentities?.has(key)) throw sampleChanged();

      const executable = names ? previous?.entry?.mode === executableMode : (info.mode & 0o100n) !== 0n;
      const mode = executable ? executableMode : fileMode;
      const binding = { path, info, mode, confirm: confirmed };
      const cached = shared?.get(key);
      if (cached) {
        if (cached.changed) throw sampleChanged();
        if (!sameSample(cached.first.info, info)) {
          const error = sampleChanged();
          invalidateIdentity(key, error);
          throw error;
        }
        if (cached.sample) recordFile(binding, cached.sample);
        cached.more.push(binding);
        return;
      }
      const alias = info.nlink > 1n ? { first: binding, more: [] } : undefined;
      if (alias) (shared ??= new Map()).set(key, alias);
      // A prior match still hashes the real file. Only an admitted scan
      // version or an independently verified original Git image may skip a CAS write.
      const entry = previous?.entry;
      const existing = scan?.admitWriter && entry?.path === path && entry.object ? { object: entry.object, size: entry.size } :
        delivery?.priorGit?.get(path);
      fileQueue.push({ binding, existing, shared: alias });
    } catch (error) { note(path, error); }
  };

  const collect = async (collector: NativeCollector) => {
    // Bound each request's directory metadata fan-out as well as the shared
    // number of in-flight entries. Child cursors feed the next batch on demand.
    const directoryBatchSize = 16;
    const sampleBatch = async () => {
      const dirs = directoryQueue.splice(0, directoryBatchSize);
      const files = fileQueue.splice(0, nativeCaptureBatchSize - dirs.length);
      const [listings, objects] = await Promise.all([
        collector.list(dirs.map(({ path, binding }) => nativeTarget(path, binding.info))),
        collector.read(files.map(({ binding, existing }) => ({ ...nativeTarget(binding.path, binding.info), existing }))),
      ]);
      for (let i = listings.length - 1; i >= 0; i--) {
        const { path, binding } = dirs[i]!;
        try { enqueueChildren(path, binding, inventory(listings[i]!, binding)); }
        catch (error) { note(path, error); }
      }
      for (let i = 0; i < objects.length; i++) {
        const result = objects[i]!;
        const { binding, shared } = files[i]!;
        if (!result.ok && result.code === 'WORKSPACE_OBJECT_STORE') {
          throw new Error(`Could not stage real input objects: ${result.message}`);
        }
        if (result.ok) scanStats.filesHashed++;
        if (shared?.changed) continue;
        let object: NativeObject;
        try {
          object = sampled(result);
          if (object.identity !== identity(binding.info) || object.version !== nativeVersion(binding.info) ||
              BigInt(object.size) !== binding.info.size) throw sampleChanged();
          if (needsWriteProof && !object.writeExcluded) discoveryVerified = false;
        } catch (error) {
          note(binding.path, error);
          if (shared) {
            for (const alias of shared.more) note(alias.path, error);
            shared.changed = true;
          }
          continue;
        }
        try { recordFile(binding, object); }
        catch (error) { note(binding.path, error); }
        if (shared) {
          shared.sample = object;
          for (const alias of shared.more) {
            try { recordFile(alias, object); }
            catch (error) { note(alias.path, error); }
          }
        }
      }
    };
    // Match namespace changes, not just the reported point names: a point may
    // have been subsumed by an ancestor, or be the unreported side of a replace.
    if (!roots.has('') && namespaces?.length) await collectNamespaces(collector, directoryBatchSize, sampleBatch);
    let nextRoot = 0;
    while (nextRoot < rootQueue.length || walks.length || directoryQueue.length || fileQueue.length) {
      while (directoryQueue.length < directoryBatchSize && fileQueue.length + directoryQueue.length < nativeCaptureBatchSize) {
        if (nextRoot < rootQueue.length) {
          const path = rootQueue[nextRoot++]!;
          if (!queued(path, false)) readPath(path, !delivery);
          continue;
        }
        const walk = walks.at(-1);
        if (!walk) break;
        const { name, stamp } = walk.entries[walk.next++]!;
        if (walk.next === walk.entries.length) walks.pop();
        readPath(walk.path ? `${walk.path}/${name}` : name, true, stamp);
      }
      if (directoryQueue.length || fileQueue.length) await sampleBatch();
    }
  };

  async function collectNamespaces(collector: NativeCollector, batchSize: number, sampleBatch: () => Promise<void>) {
    const attempted = new Set(namespaces);
    const reports = new Map<string, Set<string>>();
    for (const path of paths ?? []) {
      const dir = parent(path);
      if (!attempted.has(dir) || excluded(path)) continue;
      const names = reports.get(dir);
      if (names) names.add(path);
      else reports.set(dir, new Set([path]));
    }
    const received = new Map<string, string | null>();
    const departed = new Map<string, number>();
    let unmatched = false;
    type Namespace = { dir: string; binding: { info: BigIntStats; full: string }; matchMoves: boolean };
    const inspectNamespace = ({ dir, matchMoves, binding }: Namespace, result: NativeResult<NativeDirectory>) => {
      try {
        const children = inventory(result, binding);
        const suspects: string[] = [];
        const moved: [string, string | null][] = [];
        const missing = new Map(known.children(dir));
        const removed: (string | null)[] = [];
        const missingReports = matchMoves ? reports.get(dir) : undefined;
        for (const { name: leaf, stamp } of children) {
          signal?.throwIfAborted();
          const name = dir ? `${dir}/${leaf}` : leaf;
          const previous = missing.get(name);
          missing.delete(name);
          missingReports?.delete(name);
          if (excluded(name) || !matchMoves && queued(name)) continue;
          if (!previous?.entry && !matchMoves) { suspects.push(name); continue; }
          const key = stamp.identity;
          const rebound = !previous?.entry || key !== previous.identity;
          const isDirectory = stamp.mode === directoryMode;
          if (matchMoves && rebound) {
            // The listing format does not carry link counts. Only an endpoint
            // in need of move pairing needs a separate metadata lookup.
            let unique = isDirectory;
            if (stamp.mode === fileMode || stamp.mode === executableMode) {
              const now = at(join(binding.full, leaf));
              if (!now?.ino || identity(now) !== key || nativeVersion(now) !== stamp.version) throw staleListing(stamp, now);
              unique = now.nlink === 1n;
            }
            moved.push([name, unique ? key : null]);
            if (previous?.entry) removed.push(previous.identity);
          }
          // An unchanged directory binding does not require hashing its descendants.
          const split = stamp.version.indexOf(':');
          if (rebound || !isDirectory &&
              (previous?.mtimeNs !== undefined && previous.mtimeNs !== stamp.version.slice(0, split) ||
               previous?.ctimeNs !== undefined && previous.ctimeNs !== stamp.version.slice(split + 1)) ||
              previous?.entry && (previous.entry.mode === directoryMode
                ? !isDirectory : stamp.mode !== fileMode && stamp.mode !== executableMode ||
                  stamp.size !== previous.entry.size || !names && stamp.mode !== previous.entry.mode)) {
            suspects.push(name);
          }
        }
        confirmedDirectory(dir, binding);
        if (!dir) images.set('', observed({ path: '', mode: directoryMode, size: 0, object: null }, binding.info));
        if (matchMoves || queued(dir)) namespaceListings.set(dir, children);
        if (matchMoves) {
          // A temporary source may have vanished before it ever entered the
          // index. A coalesced ancestor may also hide the reported name.
          if (queued(dir) || !missingReports) unmatched = true;
          else for (const path of missingReports) if (!missing.has(path)) unmatched = true;
        }
        for (const name of suspects) expand(name);
        for (const [path, previous] of missing) if (!excluded(path)) {
          expand(path);
          if (matchMoves) removed.push(previous.identity);
        }
        for (const key of removed) {
          if (key) departed.set(key, (departed.get(key) ?? 0) + 1);
          else unmatched = true;
        }
        for (const [name, key] of moved) received.set(name, key);
      } catch (error) { note(dir, error); }
    };
    async function listNamespaces(dirs: Iterable<string>, pairMoves: boolean) {
      let batch: Namespace[] = [];
      const list = async (items: Namespace[]) => {
        const replies = await collector.list(items.map(({ dir, binding }) => nativeTarget(dir, binding.info)));
        for (let i = 0; i < items.length; i++) inspectNamespace(items[i]!, replies[i]!);
      };
      for (const dir of dirs) {
        signal?.throwIfAborted();
        if (dir && excluded(dir) || !pairMoves && (attempted.has(dir) || queued(dir))) continue;
        if (dir) readPath(dir, false);
        if (fileQueue.length >= nativeCaptureBatchSize) await sampleBatch();
        const binding = dir ? parents.get(dir) : { info: rootInfo!, full: root };
        const matchMoves = pairMoves && !resolvedNamespaces?.has(dir);
        if (!binding) {
          expand(dir);
          if (matchMoves && !deferred.has(dir)) unmatched = true;
          continue;
        }
        inspected.add(dir);
        batch.push({ dir, binding, matchMoves });
        if (batch.length === batchSize) {
          await list(batch);
          batch = [];
        }
      }
      if (batch.length) await list(batch);
    }
    // Complete replay names every affected parent. Unpaired live hints still
    // require the existing search for an unreported move endpoint.
    await listNamespaces(attempted, true);

    for (const [name, key] of received) {
      if (!key) { unmatched = true; continue; }
      const remaining = departed.get(key);
      if (remaining !== undefined) {
        if (remaining === 1) departed.delete(key);
        else departed.set(key, remaining - 1);
        continue;
      }
      const from = identityPaths(key);
      if (from.length === 1 && from[0] !== name) expandAliases(key);
      else unmatched = true;
    }
    if (unmatched || departed.size) {
      // Missing endpoints can land under any confirmed directory, including one
      // whose children were not part of the first event namespace.
      allDirectories = true;
      function* directories() {
        yield '';
        for (const dir of known.directories()) if (dir) yield dir;
      }
      await listNamespaces(directories(), false);
    }
  }
  if (roots.size || namespaces?.length) {
    await withNativeCollector(root, {
      rootIdentity: baseline.rootIdentity, operation: scan?.id, assertAuthority: scan?.assertAuthority ?? delivery?.assertAuthority,
      admitWriter: scan?.admitWriter, signal,
      onReadBytes(bytes) { scanStats.bytesHashed += bytes; scan?.observed(bytes); },
      onStats(stats) {
        scanStats.objectsReused = stats.objectsReused;
        scanStats.bytesReused = stats.bytesReused;
        scanStats.objectsWritten = stats.objectsWritten;
        scanStats.bytesWritten = stats.bytesWritten;
        scanStats.bytesVerifiedInCas = stats.bytesVerifiedInCas;
        if (timing) timing.objects = (timing.objects ?? 0) + stats.writeMs;
      },
    }, collect);
  }
  let opaqueDirectories = false;
  // A delivery must block on unsupported objects even if Git would ignore them.
  if (unsupported.size && !delivery) {
    const protect = (path: string) => {
      for (let dir = fold(path); dir; dir = parent(dir)) unsupported.delete(dir);
    };
    for (const path of known.subtrees(new Set(Array.from(unsupported.values(), ({ issue }) => issue.path)))) {
      protect(path);
      if (!unsupported.size) break;
    }
    if (unsupported.size) {
      // Only unsupported objects use Git eligibility to decide whether they can be opaque.
      const { repository } = baseline;
      try {
        const input = readPublicationGitInput(baseline);
        const tracked = headEntries(repository, input.head).concat(indexEntries(repository.worktree, repository.scope));
        for (const entry of tracked) protect(entry.path);
        const eligible = selectGitPaths(repository.worktree, repository.scope,
          Array.from(unsupported.values(), ({ query }) => query), tracked);
        assertPublicationInput(baseline, input);
        for (const { issue, query, directory, confirm } of unsupported.values()) if (!eligible.has(query)) {
          try {
            confirm();
            issue.excluded = true;
            if (directory) opaqueDirectories = true;
          } catch { issue.retry = true; }
        }
      } catch (error) {
        signal?.throwIfAborted();
        // Failed Git verification never turns an unresolved object into a safe exclusion.
        const reason = error instanceof Error ? error.message : String(error);
        for (const { issue } of unsupported.values()) issue.reason = `Cannot verify Git eligibility for this unsupported object: ${reason}`;
      }
    }
  }
  // Inventory metadata precedes descendant reads. A later binding or
  // membership change cannot support a deletion in the sampled subtree.
  for (const path of absentDirectories) {
    try {
      if (at(join(root, path))) throw sampleChanged();
      stableParent(parent(path));
    } catch (error) { note(path, error); }
  }
  for (const dirs of [inspected, enumerated]) for (const dir of dirs) {
    if (dirs === enumerated && inspected.has(dir)) continue;
    try { confirmedDirectory(dir, dir ? parents.get(dir)! : { info: rootInfo, full: root }); }
    catch (error) { note(dir, error); }
  }
  const obligations = new Set(issues.map(issue => pathKey(issue.path)));
  const obstructed = (path: string) => {
    for (let key = pathKey(path);; key = parent(key)) {
      if (obligations.has(key)) return true;
      if (!key) return false;
    }
  };
  if (unstableIdentities) for (const [path, image] of images) {
    // A name recorded as single-link can gain another alias during the scan.
    if (image.identity && unstableIdentities.has(image.identity) && !obligations.has(pathKey(path))) {
      note(path, sampleChanged());
      obligations.add(pathKey(path));
    }
  }
  for (const path of images.keys()) if (obstructed(path)) images.delete(path);
  // Query each indexed subtree once, even when several spellings or expanded
  // roots resolve to the same platform name key.
  const keyedRoots = new Map<string, string>();
  for (const path of roots) keyedRoots.set(pathKey(path), path);
  const subtrees = new Set<string>();
  if (keyedRoots.has('')) subtrees.add('');
  else for (const [key, path] of keyedRoots) {
    let covered = false;
    for (let dir = parent(key); dir; dir = parent(dir)) {
      if (keyedRoots.has(dir)) { covered = true; break; }
    }
    if (!covered) subtrees.add(path);
  }
  // Point delivery has no authority to infer the state of unmeasured children.
  for (const path of delivery ? roots : known.subtrees(subtrees)) {
    signal?.throwIfAborted();
    if (!path || excluded(path) || images.has(path) || deferred.has(path) || obstructed(path)) continue;
    if (isReserved(path)) deferred.add(path);
    else images.set(path, empty);
  }
  if (pending.size) {
    // A reserved descendant (possibly not installed yet) still needs its
    // confirmed parent binding, including spelling and identity.
    const reservedAncestors = new Set<string>();
    for (const path of pendingKeys) for (let dir = parent(path); dir; dir = parent(dir)) reservedAncestors.add(dir);
    const deferredBindings = new Set<string>();
    for (const [path, current] of images) {
      const key = pathKey(path);
      if (!reservedAncestors.has(key)) continue;
      const prior = known.get(path);
      if (prior?.entry?.mode === directoryMode &&
          (current.entry?.mode !== directoryMode || prior.identity !== null && current.identity !== prior.identity)) {
        deferredBindings.add(key);
        deferred.add(path);
      }
    }
    if (deferredBindings.size) for (const path of images.keys()) {
      for (let key = pathKey(path); key; key = parent(key)) {
        if (deferredBindings.has(key)) { images.delete(path); break; }
      }
    }
  }
  return { images, issues, deferred: [...deferred], expanded, scanStats, discoveryVerified, opaqueDirectories, controlParent,
    scope: { subtrees: [...subtrees], namespaces: [...inspected], identities: [...aliases.keys()], allDirectories } };
}

function parent(path: string) { return path.slice(0, Math.max(0, path.lastIndexOf('/'))); }
