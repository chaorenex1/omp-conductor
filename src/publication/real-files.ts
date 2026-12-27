import { lstatSync, readdirSync, realpathSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { directoryMode, executableMode, fileMode, objectWriter, readStable } from '../baseline/baseline-files.ts';
import { checkPath, decode, digest, fold, headEntries, identity, indexEntries, relativePosix, selectGitPaths,
  worktreeBoundary } from '../baseline/baseline-git.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { coversPath, pathKey, type Tree, type TreeEntry } from '../collaboration/contribution-replay.ts';
import { assertPublicationInput, readPublicationGitInput } from './publication-input.ts';

export type RealPathIssue = { path: string; reason: string; retry?: true; excluded?: true };
type Image = { entry: TreeEntry | null; identity: string | null };
export type RealImages = { images: Map<string, Image>; issues: RealPathIssue[]; deferred: string[] };

export function realPathBoundary(baseline: Baseline, mountRoot?: string): (path: string) => boolean {
  const { gitDir, commonDir, indexPath } = baseline.repository;
  return worktreeBoundary(baseline.root, gitDir, commonDir, indexPath, mountRoot);
}

function sameSample(a: BigIntStats, b: BigIntStats) {
  return a.ino !== 0n && identity(a) === identity(b) && a.mode === b.mode && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function at(path: string) {
  try { return lstatSync(path, { bigint: true }); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
    throw error;
  }
}

class SamplingError extends Error {
  constructor(message: string, readonly retry?: true) { super(message); }
}

/** An event names a suspect path, not its state. Recurse only into event directories or on explicit reconciliation. */
export function captureRealImages(baseline: Baseline, known: Tree, pending: ReadonlySet<string>,
  paths?: readonly string[], mountRoot?: string, signal?: AbortSignal, namespaces?: readonly string[],
  confirmedIdentities?: Readonly<Record<string, string | null>>): RealImages {
  const { root } = baseline;
  const excluded = realPathBoundary(baseline, mountRoot);
  const images = new Map<string, Image>();
  const issues: RealPathIssue[] = [];
  const unsupported = new Map<string, { issue: RealPathIssue; query: string; confirm: () => void }>();
  const deferred = new Set<string>();
  const seen = new Map<string, boolean>();
  const names = process.platform === 'win32' ? new Map<string, string>() : undefined;
  const parents = new Map<string, { info: BigIntStats; full: string }>();
  const rootInfo = at(root);
  const sampleChanged = () => new SamplingError('File or directory changed during reading.', true);
  if (!rootInfo?.isDirectory() || identity(rootInfo) !== baseline.rootIdentity) {
    throw new SamplingError('The real project root identity changed.');
  }
  const roots = new Set(paths ?? ['']);
  const write = objectWriter(root);
  const pendingKeys = new Set(Array.from(pending, pathKey));
  const isReserved = (path: string) => {
    for (let p = pathKey(path); p; p = parent(p)) if (pendingKeys.has(p)) return true;
    return false;
  };
  const note = (path: string, error: unknown) => {
    const code = (error as NodeJS.ErrnoException)?.code;
    const retry = error instanceof SamplingError ? error.retry :
      ['EBUSY', 'EAGAIN', 'ENOENT', 'ENOTDIR', 'ESTALE', 'EPERM', 'EACCES'].includes(code ?? '');
    issues.push({ path, reason: error instanceof SamplingError ? error.message :
      code ? `Unable to read the working path (${code}).` : 'Unable to verify the working path.', ...(retry ? { retry: true } : {}) });
  };
  const noteUnsupported = (path: string, reason: string, confirm: () => void, directory = false) => {
    confirm();
    const issue = { path, reason };
    issues.push(issue);
    unsupported.set(fold(path), { issue, query: directory ? `${path}/` : path, confirm });
  };
  const readPath = (path: string, recursive: boolean): void => {
    signal?.throwIfAborted();
    if (path && excluded(path)) return;
    if (path && isReserved(path)) { deferred.add(path); return; }
    if (seen.get(path) || seen.has(path) && (!recursive || !parents.has(path))) return;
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
    const stableParent = () => {
      if (!dir) {
        const now = at(root);
        if (!now?.isDirectory() || identity(now) !== baseline.rootIdentity) throw sampleChanged();
        return;
      }
      for (let p = dir; p; p = parent(p)) {
        const previous = parents.get(p);
        const now = previous && at(previous.full);
        if (!now?.isDirectory() || identity(now) !== identity(previous!.info)) throw sampleChanged();
      }
    };
    try {
      stableParent();
      const info = path ? at(full) : rootInfo;
      if (!info) { if (at(full)) throw sampleChanged(); stableParent(); return; }
      const confirmed = () => {
        const now = at(full);
        if (!now || !sameSample(info, now)) throw sampleChanged();
        stableParent();
      };
      if (!info.isDirectory() && !info.isFile()) {
        noteUnsupported(path, 'Symbolic links and special files are not supported.', confirmed);
        return;
      }
      const real = realpathSync.native(full);
      const expected = relativePosix(root, real);
      if (fold(expected) !== fold(path)) throw new SamplingError('Working path resolved outside its original binding.');
      if (expected !== path) {
        // A case-only move can resolve through the old spelling on Windows. Read the live spelling separately.
        readPath(expected, recursive);
        stableParent();
        return;
      }
      if (path && names) {
        const k = pathKey(path);
        const prior = names.get(k);
        if (prior && prior !== path) throw new SamplingError('Working paths have an ambiguous spelling.');
        names.set(k, path);
      }
      if (info.isDirectory()) {
        if (path && at(join(real, '.git'))) {
          noteUnsupported(path, 'Nested Git repositories are not supported in this workspace.', () => {
            confirmed();
            if (!at(join(real, '.git'))) throw sampleChanged();
          }, true);
          return;
        }
        const children = recursive ? readNames(real) : undefined;
        confirmed();
        parents.set(path, { info, full });
        if (path && (path.toLowerCase() !== '.omp' || known.has(path) || children?.some(name => !excluded(`${path}/${name}`)) || !recursive)) {
          images.set(path, { entry: { path, mode: directoryMode, size: 0, object: null }, identity: identity(info) });
        }
        if (children) for (const name of children) readPath(path ? `${path}/${name}` : name, true);
        return;
      }
      let bytes: Buffer;
      try { bytes = readStable(real, info); }
      catch (error) {
        if (!(error as NodeJS.ErrnoException).code) throw sampleChanged();
        throw error;
      }
      confirmed();
      const object = digest(bytes);
      const previous = known.get(path);
      const mode = process.platform === 'win32' ? (previous?.mode === executableMode ? executableMode : fileMode)
        : info.mode & 0o100n ? executableMode : fileMode;
      if (previous?.object !== object) write(bytes, object);
      images.set(path, { entry: { path, mode, object, size: bytes.length }, identity: identity(info) });
    } catch (error) { note(path, error); }
  };
  // A rename can replace an existing name without reporting the destination.
  // Stat names to find suspects; only a stable read/hash confirms content.
  if (paths && namespaces?.length) {
    const listings = new Map<string, Set<string>>();
    const received = new Map<string, string>();
    const priorIdentity = (name: string) => confirmedIdentities && Object.hasOwn(confirmedIdentities, name)
      ? confirmedIdentities[name] : baseline.diskIdentities?.[name];
    const inspectNamespace = (dir: string, matchMoves: boolean) => {
      if (dir) readPath(dir, false);
      else {
        const info = at(root);
        if (info?.isDirectory() && identity(info) === baseline.rootIdentity) parents.set('', { info, full: root });
      }
      const binding = parents.get(dir);
      if (!binding) { if (dir) roots.add(dir); return; }
      try {
        const names = new Set<string>();
        const suspects: string[] = [];
        const moved: [string, string][] | undefined = matchMoves ? [] : undefined;
        for (const leaf of readNames(binding.full)) {
          signal?.throwIfAborted();
          const name = dir ? `${dir}/${leaf}` : leaf;
          names.add(name);
          if (excluded(name)) continue;
          if (roots.has(name) && !matchMoves) continue;
          const previous = known.get(name);
          if (!previous && !matchMoves) {
            suspects.push(name);
            continue;
          }
          const current = at(join(binding.full, leaf));
          if (!current) throw sampleChanged();
          const key = current.ino ? identity(current) : undefined;
          const rebound = !previous || !key || key !== priorIdentity(name);
          if (moved && rebound && key && (current.isDirectory() || current.isFile() && current.nlink === 1n)) moved.push([name, key]);
          if (rebound || previous && (previous.mode === directoryMode
            ? !current.isDirectory() : !current.isFile() || current.size !== BigInt(previous.size) ||
              process.platform !== 'win32' && (current.mode & 0o100n ? executableMode : fileMode) !== previous.mode)) {
            suspects.push(name);
          }
        }
        const after = at(binding.full);
        if (!after?.isDirectory() || !sameSample(binding.info, after)) throw sampleChanged();
        listings.set(dir, names);
        for (const name of suspects) roots.add(name);
        if (moved) for (const [name, key] of moved) received.set(name, key);
      } catch (error) { note(dir, error); }
    };
    for (const dir of namespaces) inspectNamespace(dir, true);

    const departed = new Set<string>();
    const discoverRemovals = (matchMoves: boolean) => {
      for (const path of known.keys()) {
        const listing = listings.get(parent(path));
        if (!listing || listing.has(path)) continue;
        roots.add(path);
        if (matchMoves) {
          const key = priorIdentity(path);
          if (key) departed.add(key);
        }
      }
    };
    discoverRemovals(true);
    const arrived = new Set(received.values());
    const attempted = new Set(namespaces);
    const unmatched = paths.some(path => {
      const dir = parent(path);
      if (!attempted.has(dir)) return false;
      const listing = listings.get(dir);
      if (!listing) return roots.has(dir) && !images.has(dir) && !deferred.has(dir);
      if (!listing.has(path)) {
        const key = priorIdentity(path);
        // A transient source might never have had a confirmed identity.
        return !key || !arrived.has(key);
      }
      const key = received.get(path);
      return !!key && !departed.has(key);
    });
    if (unmatched) {
      // One wider metadata pass for this event batch, not a periodic scan.
      // A missing endpoint can land under any confirmed namespace in the project.
      const directories = [''];
      for (const entry of known.values()) if (entry.mode === directoryMode) directories.push(entry.path);
      directories.sort((a, b) => a.length - b.length);
      for (const dir of directories) {
        if (attempted.has(dir) || excluded(dir)) continue;
        // Already selected ancestors will enumerate their own subtrees.
        let queued = roots.has(dir);
        for (let ancestor = parent(dir); !queued && ancestor; ancestor = parent(ancestor)) queued = roots.has(ancestor);
        if (!queued) inspectNamespace(dir, false);
      }
      discoverRemovals(false);
    }
  }
  // Traverse parent roots first, including directories previously only bound for listing.
  const requested = [...roots].sort((a, b) => a.length - b.length);
  for (const path of requested) readPath(path, true);
  const deferredPaths = [...deferred];
  const obstructed = (path: string) => issues.some(issue => !issue.path || coversPath(issue.path, path)) ||
    deferredPaths.some(reserved => coversPath(reserved, path));
  // A subtree event may be the only indication of a rename or removal.
  for (const path of known.keys()) if (!excluded(path) && !images.has(path) &&
    requested.some(root => !root || coversPath(root, path)) && !obstructed(path)) {
    if (isReserved(path)) deferred.add(path);
    else images.set(path, { entry: null, identity: null });
  }
  // A reserved descendant still needs its currently confirmed parent.
  for (const path of deferred) for (let dir = parent(path); dir; dir = parent(dir)) {
    if (images.get(dir)?.entry?.mode !== directoryMode && known.get(dir)?.mode === directoryMode) {
      images.delete(dir);
      deferred.add(dir);
    }
  }
  if (unsupported.size) {
    const protect = (path: string) => {
      for (let dir = fold(path); dir; dir = parent(dir)) unsupported.delete(dir);
    };
    for (const path of known.keys()) {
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
        for (const { issue, query, confirm } of unsupported.values()) if (!eligible.has(query)) {
          try { confirm(); issue.excluded = true; }
          catch { issue.retry = true; }
        }
      } catch (error) {
        // Failed Git verification never turns an unresolved object into a safe exclusion.
        const reason = error instanceof Error ? error.message : String(error);
        for (const { issue } of unsupported.values()) issue.reason = `Cannot verify Git eligibility for this unsupported object: ${reason}`;
      }
    }
  }
  return { images, issues, deferred: [...deferred] };
}

function readNames(path: string) {
  return readdirSync(path, { encoding: 'buffer' }).map(name => {
    try { return decode(name); }
    catch { throw new SamplingError(`The directory contains a non-UTF-8 name: ${name.toString('hex')}.`); }
  });
}

function parent(path: string) { return path.slice(0, Math.max(0, path.lastIndexOf('/'))); }
