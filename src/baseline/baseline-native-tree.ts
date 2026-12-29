import { DiscoveryFlag } from '../host/discovery-wire.ts';
import { sameDiscoveryRoot } from '../storage/real-discovery-cursor.ts';
import { baselineFileMode, baselineNestedRepository, baselinePathExclusion, baselineSpecialPath, directoryMode,
  executableMode, fileMode, finishWorkingScan, type BaseEntry, type Exclusion } from './baseline-files.ts';
import { fold } from './baseline-git.ts';
import type { BaselineChanges } from './baseline-window.ts';
import type { NativeCollector, NativeResult, NativeStamp } from './native-collector.ts';

const batchSize = 64;
const readAhead = 3;
const scopeLimit = 256;
const scopeByteLimit = 64 * 1024;
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

export class UnstableBaseline extends Error {}

export type NativeTree = {
  samples: Map<string, { entry: BaseEntry; stamp: NativeStamp }>;
  excluded: Map<string, Exclusion>;
};

export type WorkImages = {
  entries: BaseEntry[];
  exclusions: Exclusion[];
  identities: Map<string, string>;
  versions: Map<string, string>;
};

export type BaselineScope = { paths: Set<string>; namespaces: Set<string> };
type TreeSampleOptions = {
  rootIdentity: string;
  modes: ReadonlyMap<string, number>;
  internal(path: string): boolean;
  signal?: AbortSignal;
  progress?: { onEntry(): void };
  manifest?: Map<string, number>;
  requireWriteExclusion: boolean;
  retainedSources?: ReadonlyMap<string, { object: string; size: number }>;
};
type Selection = { all?: true; namespace?: true; children: Map<string, Selection> };
const whole: Selection = { all: true, children: new Map() };
const namespaceOnly: Selection = { namespace: true, children: new Map() };

function selection({ paths, namespaces }: BaselineScope) {
  const top: Selection = { children: new Map() };
  function at(path: string) {
    let node = top;
    for (const name of path ? fold(path).split('/') : []) {
      if (node.all) break;
      let child = node.children.get(name);
      if (!child) node.children.set(name, child = { children: new Map() });
      node = child;
    }
    return node;
  }
  for (const path of paths) {
    const node = at(path);
    node.all = true;
    node.children.clear();
  }
  for (const path of namespaces) at(path).namespace = true;
  return top;
}

function received<T>(result: NativeResult<T>) {
  if (result.ok) return result.value;
  const message = `Cannot collect working path ${JSON.stringify(result.path || '.')}: ${result.message}`;
  if (['UNSTABLE', 'NOT_FOUND', 'NOT_FILE', 'NOT_DIRECTORY'].includes(result.code)) throw new UnstableBaseline(message);
  throw new Error(message);
}

/** Keep no more than one directory batch and three file batches of requests in flight. */
export async function sampleNativeTree(collector: NativeCollector,
  { rootIdentity, modes, internal, signal, progress, manifest, requireWriteExclusion, retainedSources }: TreeSampleOptions,
  previous?: NativeTree, scope?: BaselineScope): Promise<NativeTree> {
  type DirectoryRequest = { path: string; identity?: string; selected: Selection };
  type FileRequest = { path: string; identity: string; version: string; existing?: { object: string; size: number } };
  const directories: DirectoryRequest[] = [{ path: '', selected: scope ? selection(scope) : whole }];
  const samples: NativeTree['samples'] = new Map(), excluded: NativeTree['excluded'] = new Map();
  const replaced = new Set<string>();
  const priorChildren = new Map<string, Set<string>>();
  if (scope?.namespaces.size && previous) {
    for (const keys of [previous.samples.keys(), previous.excluded.keys()]) for (const path of keys) {
      const key = fold(path), dir = parent(key);
      let children = priorChildren.get(dir);
      if (!children) priorChildren.set(dir, children = new Set());
      children.add(key.slice(key.lastIndexOf('/') + 1));
    }
  }
  let files: FileRequest[] = [];
  const pending: Promise<void>[] = [];
  function track(path: string, mode: number, stamp: NativeStamp, object: string | null) {
    samples.set(fold(path), { entry: { path, mode, size: object === null ? 0 : stamp.size, object }, stamp });
    progress?.onEntry();
  }
  function listFiles() {
    if (!files.length) return;
    const requests = files;
    files = [];
    const ready = collector.read(requests).then(results => {
      if (manifest) for (const result of results) if (result.ok) manifest.set(result.value.object, result.value.size);
      for (const result of results) {
        const value = received(result);
        if (requireWriteExclusion && !value.writeExcluded) {
          throw new UnstableBaseline(`Cannot exclude an active writer for ${JSON.stringify(result.path)}.`);
        }
        track(result.path, baselineFileMode(modes, result.path, value.mode), value, value.object);
      }
    });
    // A listing can fail before it is time to consume a pipelined read result.
    void ready.catch(() => {});
    pending.push(ready);
  }
  try {
    while (directories.length) {
      signal?.throwIfAborted();
      const batch = directories.splice(Math.max(0, directories.length - batchSize), batchSize);
      const results = await collector.list(batch);
      for (const [i, result] of results.entries()) {
        const { path, selected } = batch[i]!;
        const directory = received(result);
        if (!path && !sameDiscoveryRoot(rootIdentity, directory.stamp.identity)) throw new Error('Baseline collector root identity changed.');
        if (directory.nested) {
          replaced.add(fold(path));
          excluded.set(path, baselineNestedRepository(path));
          continue;
        }
        if (path) track(path, directoryMode, directory.stamp, null);
        const seen = new Set<string>();
        const found = selected.all ? undefined : new Set<string>();
        for (const { name, stamp } of directory.entries) {
          signal?.throwIfAborted();
          const child = path ? `${path}/${name}` : name;
          if (internal(child)) continue;
          const leaf = fold(name), key = fold(child);
          let choose = selected.all ? whole : selected.children.get(leaf);
          if (!choose && !selected.namespace) continue;
          found?.add(leaf);
          const invalid = baselinePathExclusion(child);
          if (invalid) {
            replaced.add(key);
            excluded.set(child, invalid);
            continue;
          }
          if (seen.has(leaf)) throw new Error(`Ambiguous path casing: ${child}`);
          seen.add(leaf);
          const before = previous?.samples.get(key);
          const sameBinding = before?.entry.path === child && before.stamp.identity === stamp.identity && before.stamp.mode === stamp.mode;
          if (!choose && sameBinding && before.stamp.version === stamp.version && before.stamp.size === stamp.size) continue;
          const knownDirectory = sameBinding && stamp.mode === directoryMode;
          // Relist changed metadata on a retained directory; a changed
          // binding below it still forces that new subtree to be sampled.
          choose ??= knownDirectory ? namespaceOnly : whole;
          if (stamp.mode === directoryMode) {
            if (choose.all || !knownDirectory) {
              choose = whole;
              if (!selected.all) replaced.add(key);
            }
            directories.push({ path: child, identity: stamp.identity, selected: choose });
          } else {
            if (!selected.all) replaced.add(key);
            if (stamp.mode === fileMode || stamp.mode === executableMode) {
              // Only the stable read can prove that raw worktree bytes match
              // Git, including files affected by filters or CRLF conversion.
              const source = retainedSources?.get(child);
              files.push({ path: child, identity: stamp.identity, version: stamp.version,
                existing: source?.size === stamp.size ? source : undefined });
              if (files.length === batchSize) {
                listFiles();
                if (pending.length === readAhead) await pending.shift();
              }
            } else excluded.set(child, baselineSpecialPath(child));
          }
        }
        if (found) {
          const prefix = path ? `${fold(path)}/` : '';
          for (const key of selected.children.keys()) if (!found.has(key)) replaced.add(prefix + key);
          if (selected.namespace) {
            const known = priorChildren.get(fold(path));
            if (known) for (const key of known) if (!found.has(key)) replaced.add(prefix + key);
          }
        }
      }
      listFiles();
      if (pending.length === readAhead) await pending.shift();
    }
    await Promise.all(pending);
  } finally { await Promise.allSettled(pending); }
  if (!scope || !previous) return { samples, excluded };
  const replacedByScan = (path: string) => {
    for (let key = fold(path); key; key = parent(key)) if (replaced.has(key)) return true;
    return replaced.has('');
  };
  for (const key of previous.samples.keys()) if (replacedByScan(key)) previous.samples.delete(key);
  for (const path of previous.excluded.keys()) if (replacedByScan(path)) previous.excluded.delete(path);
  for (const [key, value] of samples) previous.samples.set(key, value);
  for (const [key, value] of excluded) previous.excluded.set(key, value);
  return previous;
}

export function projectNativeTree({ samples, excluded }: NativeTree, compareVersions = false): WorkImages {
  const entries: BaseEntry[] = [], identities = new Map<string, string>(), versions = new Map<string, string>();
  for (const { entry, stamp } of samples.values()) {
    entries.push(entry);
    identities.set(entry.path, stamp.identity);
    if (compareVersions && entry.object !== null) versions.set(entry.path, stamp.version);
  }
  return { ...finishWorkingScan(entries, [...excluded.values()], identities), identities, versions };
}

/** A bounded journal without a matching public binding still proves changes across visible namespace boundaries. */
export function affectedBaselinePaths(changes: BaselineChanges, tree: NativeTree, rootIdentity: string,
  internal: (path: string) => boolean) {
  let uncertain = false, blocked = changes.unknownWriter, bytes = 0;
  const paths = new Set<string>(), namespaces = new Set<string>();
  const scope = { paths, namespaces };
  if (!changes.candidates.length) return { scope, gap: changes.gap, degraded: changes.degraded, blocked };
  function add(range: Set<string>, path: string) {
    if (uncertain || range.has(path)) return;
    bytes += Buffer.byteLength(path);
    if (paths.size + namespaces.size === scopeLimit || bytes > scopeByteLimit) uncertain = true;
    else range.add(path);
  }
  const observed = new Set<string>();
  for (const { fileId, parentId } of changes.candidates) {
    if (fileId) observed.add(fileId);
    if (parentId) observed.add(parentId);
  }
  const bindings = new Map<string, BaseEntry[]>();
  if (observed.size) for (const { entry, stamp } of tree.samples.values()) if (observed.has(stamp.identity)) {
    const known = bindings.get(stamp.identity);
    if (known) known.push(entry);
    else bindings.set(stamp.identity, [entry]);
  }
  const hidden = new Set([...tree.excluded.values()].filter(item => item.directory).map(item => fold(item.path)));
  const visible = (path: string) => {
    if (internal(path)) return false;
    for (let dir = parent(fold(path)); dir; dir = parent(dir)) if (hidden.has(dir)) return false;
    return true;
  };
  let unknownWriter = false;
  for (const { path, fileId, parentId, flags } of changes.candidates) {
    const marker = path.match(/^(.+)\/\.git$/i)?.[1];
    const named = marker && visible(marker) ? marker : path && visible(path) ? path : '';
    const aliases = bindings.get(fileId);
    const parents = bindings.get(parentId);
    const rootParent = parentId === rootIdentity;
    if ((flags & DiscoveryFlag.uncertainMembership) && (named || aliases?.length || parents?.length || rootParent || fileId === rootIdentity)) {
      uncertain = true;
    }
    if (flags & DiscoveryFlag.unclosed) {
      if (named || aliases?.length || parents?.length || rootParent || fileId === rootIdentity) blocked = true;
      else if (!path) unknownWriter = true;
      continue;
    }
    if (named) {
      // RDCW's name-only FILE_ACTION_MODIFIED for a known directory describes
      // that directory, not all descendants. Require the ordered USN fence;
      // journal events and explicit rename/subtree hints retain their scope.
      const directoryHint = process.platform === 'win32' && !changes.gap && named === path &&
        !fileId && !parentId && flags === 0 && tree.samples.get(fold(named))?.entry.mode === directoryMode;
      add(directoryHint ? namespaces : paths, named);
    }
    for (const known of aliases ?? []) add(paths, known.path);
    if (fileId === rootIdentity) {
      if (flags & (DiscoveryFlag.subtree | DiscoveryFlag.directory)) add(namespaces, '');
    } else if ((!named && !aliases?.length) || flags & DiscoveryFlag.subtree) {
      if (rootParent) add(namespaces, '');
      for (const known of parents ?? []) {
        if (known.mode !== directoryMode) uncertain = true;
        else add(namespaces, known.path);
      }
      if (!path && !(fileId && parentId)) uncertain = true;
    }
  }
  if (unknownWriter && (namespaces.size || changes.gap || uncertain)) blocked = true;
  return { scope, gap: changes.gap || uncertain, degraded: uncertain ? undefined : changes.degraded, blocked };
}
