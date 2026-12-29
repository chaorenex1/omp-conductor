import type { Database } from 'bun:sqlite';
import { directoryMode } from '../baseline/baseline-files.ts';
import { order } from '../baseline/baseline-git.ts';
import { baselineIdentities, describeDelta, setBaselineIdentities, type ContributionObjects, type FileDelta,
  type Tree, type TreeEntry } from '../collaboration/contribution-replay.ts';
import { withContentReader, writeContent } from '../storage/content-objects.ts';
import type { VersionRefs } from '../storage/version-refs.ts';
import { revisionChildren, revisionEntries, type BaselineBinding } from '../storage/version-store.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { compareRealChange, sameImage, type ExternalInput, type RealInput } from './external-input.ts';
import type { Publication } from './publication-state.ts';
import type { RealImage, RealKnown, RealScanStats } from './real-files.ts';
import type { ScanTiming } from './scan-timing.ts';

const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

function ordered(files: FileDelta[]): FileDelta[] {
  if (files.length < 2) return files;
  // Remove descendants before their old directories, and install new directories before their children.
  const depths = new Map(files.map(file => [file, file.path.split('/').length]));
  return files.sort((a, b) => a.after === null
    ? b.after === null ? depths.get(b)! - depths.get(a)! || order(a, b) : -1
    : b.after === null ? 1 : depths.get(a)! - depths.get(b)! || order(a, b));
}

function exact(entries: Tree, path: string): TreeEntry | null {
  const entry = entries.get(path);
  return entry?.path === path ? entry : null;
}

const sameEntry = (a: TreeEntry | null, b: TreeEntry | null) => sameImage(a, b) &&
  a?.fileId === b?.fileId && a?.baseFileId === b?.baseFileId;

function boundAfter(image: TreeEntry | null, before: TreeEntry | null, continues: boolean): TreeEntry | null {
  if (!image || !before || !continues || (image.mode === directoryMode) !== (before.mode === directoryMode)) return image;
  const { fileId, baseFileId } = before;
  return fileId === image.fileId && baseFileId === image.baseFileId ? image : { ...image, fileId, baseFileId };
}

const proofable = ({ before, after }: FileDelta) => before?.object && after?.object && before.object !== after.object &&
  before.mode === after.mode && before.fileId === after.fileId && Math.max(before.size, after.size) <= 2 * 1024 * 1024;

type ComposeOptions = {
  db: Database; binding: BaselineBinding; refs: VersionRefs; realParent: string; realRevision: string; root: string;
  changes: FileDelta[]; previous?: Tree; images: ReadonlyMap<string, RealImage>; known: RealKnown;
  history?: Array<Publication | ExternalInput>; scanStats: RealScanStats; signal: AbortSignal; timing?: ScanTiming;
  readPoint(path: string): void; readChildren(path: string): void;
};

export function composeRealScan({ db, binding, refs, realParent, realRevision, root, changes, previous, images, known,
  history, scanStats, signal, timing, readPoint, readChildren }: ComposeOptions): {
    real: RealInput; shared: FileDelta[]; origins?: ReadonlyMap<string, string>;
  } {
  const index = <T>(read: () => T): T => {
    if (!timing) return read();
    const start = performance.now();
    const result = read();
    timing.index = (timing.index ?? 0) + performance.now() - start;
    return result;
  };
  const start = timing && performance.now();
  const indexBefore = timing?.index ?? 0;
  const objectsBefore = timing?.objects ?? 0;
  const points = new Set<string>();
  const include = (path: string) => {
    for (; path && !points.has(path); path = parent(path)) {
      points.add(path);
      readPoint(path);
    }
  };
  for (const { path } of changes) include(path);
  // Only the legacy virtual-publication merge needs the forward lineage. Together with the changed disk paths,
  // its journal paths include both ends of historical moves and their structural ancestors.
  if (history) for (const step of history) for (const { path } of step.files) include(path);
  function preimages(revision: string): Tree {
    const entries = index(() => revisionEntries(db, binding, revision, points, refs.goalId, !!history));
    if (history) for (const [path, entry] of entries) if (path !== entry.path) {
      // Indexed lookups fold platform keys; the legacy merger consumes canonical raw tree paths.
      entries.delete(path);
      entries.set(entry.path, entry);
      readPoint(entry.path);
    }
    return entries;
  }
  const prior = previous && !history ? previous : preimages(realParent);
  const main = realParent === refs.shared.revision ? prior : preimages(refs.shared.revision);
  const continues = (path: string) => {
    const identity = known.get(path)?.identity;
    return !!identity && identity === images.get(path)?.identity;
  };
  for (const change of changes) {
    signal.throwIfAborted();
    const before = exact(prior, change.path);
    if (!sameImage(before, change.before)) {
      throw new ContributionError('STALE_REAL_INPUT', `The indexed real preimage does not match the confirmed version at ${change.path}.`,
        { path: change.path });
    }
    change.before = before;
    change.after = boundAfter(change.after, before, continues(change.path));
    images.get(change.path)!.entry = change.after;
  }
  ordered(changes);
  const real: RealInput = { previousRev: refs.real.revision, revision: realRevision, files: changes };
  let shared: FileDelta[];
  let origins: ReadonlyMap<string, string> | undefined;

  if (!history && main === prior) shared = changes;
  else if (!history) shared = sharedDeltas();
  else shared = []; // The virtual merge below needs the proved incoming byte spans.
  if (history || changes.some(proofable) || shared !== changes && shared.some(proofable)) {
    withContentReader(root, reader => {
      const object = <T>(access: () => T): T => {
        if (!timing) return access();
        const start = performance.now();
        const result = access();
        timing.objects = (timing.objects ?? 0) + performance.now() - start;
        return result;
      };
      const objects: ContributionObjects = {
        write: bytes => object(() => writeContent(root, bytes)),
        read(entry) {
          if (!entry.object) throw new Error(`Invalid workspace object for ${entry.path}`);
          const bytes = object(() => reader.read(entry.object!, entry.size));
          scanStats.bytesVerifiedInCas += bytes.length;
          return bytes;
        },
      };
      const proofs = new Map<string, FileDelta['spans']>();
      function describe(files: FileDelta[]): void {
        for (const file of files) {
          signal.throwIfAborted();
          if (!proofable(file)) continue;
          const { before, after } = file;
          const key = `${before!.object}:${before!.size}:${after!.object}:${after!.size}`;
          if (!proofs.has(key)) proofs.set(key, describeDelta(file, objects).spans);
          const spans = proofs.get(key);
          if (spans) file.spans = spans;
        }
      }
      describe(changes);
      if (history) {
        const base = main === prior ? new Map(prior) : prior;
        const current = new Map(base);
        const original = baselineIdentities(prior);
        if (original) {
          if (base !== prior) setBaselineIdentities(base, original);
          setBaselineIdentities(current, original);
        }
        for (const file of changes) if (file.after) current.set(file.path, file.after); else current.delete(file.path);
        const target = compareRealChange(base, current, main, real, history, objects, signal);
        origins = baselineIdentities(target);
        shared = [];
        for (const [path, before] of main) {
          const after = target.get(path) ?? null;
          if (!sameImage(before, after) || before.fileId !== undefined && after?.fileId !== undefined && before.fileId !== after.fileId) {
            include(path);
            shared.push({ path, before, after });
          }
        }
        for (const [path, after] of target) if (!main.has(path)) {
          include(path);
          shared.push({ path, before: null, after });
        }
        ordered(shared);
      }
      if (shared !== changes) describe(shared);
    });
  }
  if (timing && start !== undefined) timing.diff = (timing.diff ?? 0) + performance.now() - start
    - ((timing.index ?? 0) - indexBefore) - ((timing.objects ?? 0) - objectsBefore);
  return { real, shared, origins };

  function sharedDeltas(): FileDelta[] {
    const writes = new Map<string, FileDelta | TreeEntry | null>();
    for (const file of changes) {
      writes.set(file.path, file);
      if (!file.after) continue;
      for (let dir = parent(file.path); dir && !writes.has(dir); dir = parent(dir)) {
        if (exact(main, dir)?.mode === directoryMode) break;
        const entry = images.get(dir)?.entry;
        if (entry?.mode !== directoryMode) {
          throw new ContributionError('STALE_REAL_INPUT', `The observed directory binding is missing at ${dir}.`, { path: dir });
        }
        writes.set(dir, entry);
      }
    }
    // A folded lookup can find an old spelling. Keep it as a separate deletion in history.
    for (const [path, target] of writes) {
      const prior = main.get(path);
      if (target && (!('before' in target) || target.after) && prior && prior.path !== path) {
        main.set(prior.path, prior);
        if (!writes.has(prior.path)) writes.set(prior.path, null);
        readPoint(prior.path);
      }
    }
    const files: FileDelta[] = [];
    const retirements: string[] = [];
    for (const [path, target] of writes) {
      signal.throwIfAborted();
      const before = exact(main, path);
      const realChange = target && 'before' in target ? target : undefined;
      const image = target && 'after' in target ? target.after : target;
      if (sameImage(before, image)) continue;
      const after = boundAfter(image, before, !!realChange && continues(path) && (sameImage(before, realChange.before) ||
        !!before?.fileId && before.fileId === realChange.before?.fileId));
      files.push(realChange && sameEntry(realChange.before, before) && sameEntry(realChange.after, after)
        ? realChange : { path, before, after });
      if (before?.mode === directoryMode && after?.mode !== directoryMode) retirements.push(path);
    }
    if (retirements.length) {
      // A shared-only descendant will not appear in the real index; enumerate only retired shared directories.
      const retired = new Set(retirements);
      for (let i = 0; i < retirements.length; i++) {
        signal.throwIfAborted();
        const dir = retirements[i]!;
        readChildren(dir);
        for (const entry of index(() => revisionChildren(db, binding, refs.shared.revision, dir, refs.goalId))) {
          if (parent(entry.path) !== dir) continue;
          if (!writes.has(entry.path)) {
            writes.set(entry.path, null);
            readPoint(entry.path);
            files.push({ path: entry.path, before: entry, after: null });
          }
          if (entry.mode === directoryMode && !retired.has(entry.path)) {
            retired.add(entry.path);
            retirements.push(entry.path);
          }
        }
      }
    }
    if (files.length === changes.length && files.every((file, i) => file === changes[i])) return changes;
    return ordered(files);
  }
}
