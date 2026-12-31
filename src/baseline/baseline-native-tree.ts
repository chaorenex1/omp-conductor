import { sameDiscoveryRoot } from '../storage/real-discovery-cursor.ts';
import { baselineFileMode, baselineNestedRepository, baselinePathExclusion, baselineSpecialPath, directoryMode,
  executableMode, fileMode, finishWorkingScan, type BaseEntry, type Exclusion } from './baseline-files.ts';
import { fold } from './baseline-git.ts';
import type { NativeCollector, NativeResult, NativeStamp } from './native-collector.ts';

const batchSize = 64;
const readAhead = 3;

export class UnstableBaseline extends Error {}

export type WorkImages = {
  entries: BaseEntry[];
  exclusions: Exclusion[];
  identities: Map<string, string>;
};

type TreeSampleOptions = {
  rootIdentity: string;
  modes: ReadonlyMap<string, number>;
  internal(path: string): boolean;
  signal?: AbortSignal;
  progress?: { onEntry(): void };
  manifest?: Map<string, number>;
  retainedSources?: ReadonlyMap<string, { object: string; size: number }>;
};

function received<T>(result: NativeResult<T>) {
  if (result.ok) return result.value;
  const message = `Cannot collect working path ${JSON.stringify(result.path || '.')}: ${result.message}`;
  if (['UNSTABLE', 'NOT_FOUND', 'NOT_FILE', 'NOT_DIRECTORY'].includes(result.code)) throw new UnstableBaseline(message);
  throw new Error(message);
}

/** Keep no more than one directory batch and three file batches of requests in flight. */
export async function sampleNativeTree(collector: NativeCollector,
  { rootIdentity, modes, internal, signal, progress, manifest, retainedSources }: TreeSampleOptions): Promise<WorkImages> {
  type DirectoryRequest = { path: string; identity?: string };
  type FileRequest = { path: string; identity: string; existing?: { object: string; size: number } };
  const directories: DirectoryRequest[] = [{ path: '' }];
  const entries: BaseEntry[] = [], exclusions: Exclusion[] = [];
  const identities = new Map<string, string>();
  let files: FileRequest[] = [];
  const pending: Promise<void>[] = [];
  function track(path: string, mode: number, stamp: NativeStamp, object: string | null) {
    entries.push({ path, mode, size: object === null ? 0 : stamp.size, object });
    identities.set(path, stamp.identity);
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
      for (const result of await collector.list(batch)) {
        const { path } = result;
        const directory = received(result);
        if (!path && !sameDiscoveryRoot(rootIdentity, directory.stamp.identity)) throw new Error('Baseline collector root identity changed.');
        if (directory.nested) {
          exclusions.push(baselineNestedRepository(path));
          continue;
        }
        if (path) track(path, directoryMode, directory.stamp, null);
        const seen = new Set<string>();
        for (const { name, stamp } of directory.entries) {
          signal?.throwIfAborted();
          const child = path ? `${path}/${name}` : name;
          if (internal(child)) continue;
          const invalid = baselinePathExclusion(child);
          if (invalid) { exclusions.push(invalid); continue; }
          const leaf = fold(name);
          if (seen.has(leaf)) throw new Error(`Ambiguous path casing: ${child}`);
          seen.add(leaf);
          if (stamp.mode === directoryMode) {
            directories.push({ path: child, identity: stamp.identity });
          } else if (stamp.mode === fileMode || stamp.mode === executableMode) {
            // Pin the binding, not the listing time. The native read checks the version across the read itself.
            const source = retainedSources?.get(child);
            files.push({ path: child, identity: stamp.identity, existing: source?.size === stamp.size ? source : undefined });
            if (files.length === batchSize) {
              listFiles();
              if (pending.length === readAhead) await pending.shift();
            }
          } else exclusions.push(baselineSpecialPath(child));
        }
      }
      listFiles();
      if (pending.length === readAhead) await pending.shift();
    }
    await Promise.all(pending);
  } finally { await Promise.allSettled(pending); }
  return { ...finishWorkingScan(entries, exclusions, identities), identities };
}
