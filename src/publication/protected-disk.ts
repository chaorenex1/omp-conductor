import { join, parse, resolve } from 'node:path';
import type { Baseline } from '../baseline/baseline.ts';
import { directoryMode, fileMode } from '../baseline/baseline-files.ts';
import { checkPath, fold, stat, worktreeBoundary } from '../baseline/baseline-git.ts';
import type { FileDelta } from '../collaboration/contribution-replay.ts';
import { blobLimit, readContentAsync, withContentReader, withContentWriter, type ContentLocation,
  type ContentReader } from '../storage/content-objects.ts';
import { sameGitBlobSource } from '../storage/git-blob-sources.ts';
import { NtfsHandles, type NtfsInheritedDirectory, type NtfsObject } from './protected-ntfs.ts';
import type { posixProtection } from './posix-worktree.ts';
import { inspectPosix, observePosix, protectPosix } from './protected-posix.ts';
import { DiskProtectionError, ntfsProtection } from './worktree-capabilities.ts';

export { DiskProtectionError };

export type ProtectedWorktree = Pick<Baseline, 'root' | 'rootIdentity' | 'repository' | 'worktreeCapabilities' | 'diskIdentities'> &
  { entries?: readonly Baseline['entries'][number][] };
export type DiskOptions = {
  identities?: Readonly<Record<string, string | null>>;
  continuation?: { items: readonly DiskItem[]; receipts: readonly DiskReceipt[] };
  createBeforeDelete?: true;
  deltaProofs?: ReadonlyMap<string, { readonly seal: string }>;
};
export type DiskItem = Readonly<{
  index: number;
  operation: 'create' | 'replace' | 'delete';
  path: string;
  parentPath: string;
  parentIdentity: string | null;
  beforeIdentity: string | null;
  beforeFingerprint: string | null;
  afterFingerprint: string | null;
  temporary: string | null;
  movePeer: string | null;
  mechanism: typeof ntfsProtection[keyof typeof ntfsProtection] | typeof posixProtection[keyof typeof posixProtection]['mechanism'];
  volumeSerial: string;
}>;
export type DiskReceipt = DiskItem & Readonly<{ afterIdentity: string | null; parentIdentity: string }>;
export type DiskPrecondition = { parentStamp: string; beforeStamp: string | null };
type DiskApplyScope = { signal?: AbortSignal; confirmWriters?(): Promise<unknown> };
export type DiskWindow = {
  readonly items: readonly DiskItem[];
  apply(index: number, witness?: (receipt: DiskReceipt) => void, beforeWrite?: (precondition: DiskPrecondition) => void,
    scope?: DiskApplyScope): Promise<DiskReceipt>;
  verify(): void;
  close(): Promise<void>;
};
export type DiskInspection = {
  readonly entries: ReadonlyMap<string, Readonly<{ entry: Readonly<Entry> | null; identity: string | null }>>;
  verify(): void;
  close(): Promise<void>;
};

type Entry = NonNullable<FileDelta['before']>;
export type Plan = {
  delta: FileDelta; path: string; parentPath: string; leaf: string; operation: DiskItem['operation']; directory: boolean;
  movePeer?: string; temporary?: string;
};
type Content = { catalogRoot: string; location: ContentLocation; loose?: NtfsObject };
type Prepared = Plan & { item: DiskItem; object?: NtfsObject; source?: Content; reservation?: NtfsObject };
type WorktreeBinding = {
  nt: NtfsHandles;
  drive: NtfsObject;
  ancestry: NtfsObject[];
  directories: Map<string, NtfsObject>;
  expectedIdentity(path: string): string | null | undefined;
  bindDirectory(path: string): NtfsObject | undefined;
  checkEntry(object: NtfsObject, entry: Entry, modifying?: boolean): void;
  bindControl(): NtfsObject;
  captureContent(object: NtfsObject, size: number, digest?: string): string;
  getContent(entry: Entry): Content;
  verifyBindings(): void;
};
const sha256 = /^[0-9a-f]{64}$/;
export const diskFingerprint = (entry: Entry | null) => entry && `${entry.mode}:${entry.size}:${entry.object ?? ''}`;
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const leafOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

export function assertDeltaOutputSeal(location: ContentLocation, entry: Entry, proofs: DiskOptions['deltaProofs']): void {
  const expected = proofs?.get(entry.object!);
  if (expected && (location.kind !== 'delta' || location.seal !== expected.seal)) {
    throw new Error(`Delivery content delta changed: ${entry.object}`);
  }
}

export function assertOutputSource(reader: ContentReader, entry: Entry, expected: ContentLocation): void {
  const actual = reader.locate(entry.object!, entry.size);
  if (expected.kind === 'retained' ? actual.kind === 'blob' :
    actual.kind === expected.kind &&
    (actual.kind !== 'delta' || expected.kind === 'delta' && actual.seal === expected.seal) &&
    (actual.kind !== 'git' || expected.kind === 'git' && sameGitBlobSource(actual.source, expected.source))) return;
  throw new DiskProtectionError('STALE', `Content object storage changed: ${entry.object}`);
}

export function captureBoundContent(root: string, object: string, size: number, stream: (visit: (bytes: Buffer) => void) => void) {
  withContentWriter(root, write => {
    if (size > blobLimit) {
      write({ object, size, stream });
    } else {
      const bytes = Buffer.allocUnsafe(size);
      let offset = 0;
      stream(chunk => {
        bytes.set(chunk, offset);
        offset += chunk.length;
      });
      if (offset !== size) throw new Error(`Original content stream changed size: ${object}`);
      write({ object, size, bytes });
    }
  });
}

function validate(entry: Entry, path: string) {
  if (entry.path !== path || (entry.mode === directoryMode ? entry.object !== null || entry.size !== 0 :
    ![fileMode, 0o100755].includes(entry.mode) || !entry.object || !sha256.test(entry.object) ||
    !Number.isSafeInteger(entry.size) || entry.size < 0)) throw new Error(`Invalid original worktree entry: ${path}`);
}

export function assertOriginalParents(root: string, path: string, checked?: Set<string>): void {
  let parent = root;
  for (const component of parentOf(path).split('/')) {
    if (!component) break;
    parent = join(parent, component);
    if (checked?.has(parent)) continue;
    if (!stat(parent)?.isDirectory()) break;
    if (stat(join(parent, '.git'))) throw new DiskProtectionError('STALE', `Nested Git repository in the original worktree path: ${path}`);
    checked?.add(parent);
  }
}

function inputPlans(baseline: ProtectedWorktree, files: readonly FileDelta[]) {
  const paths = new Map<string, Plan>();
  const { gitDir, commonDir, indexPath } = baseline.repository;
  const internal = worktreeBoundary(baseline.root, gitDir, commonDir, indexPath);
  const checked = new Set<string>();
  for (const delta of files) {
    const { path, before, after } = delta;
    if (internal(path)) throw new Error(`Excluded original worktree path: ${path}`);
    checkPath(path);
    if (path.split('/').some(component => (process.platform === 'linux' ? Buffer.byteLength(component) : component.length) > 255))
      throw new Error(`Worktree path component exceeds the volume limit: ${path}`);
    assertOriginalParents(baseline.root, path, checked);
    if (paths.has(fold(path)) || (!before && !after)) throw new Error(`Duplicate or empty original worktree operation: ${path}`);
    if (before) validate(before, path);
    if (after) validate(after, path);
    if (before && after && (before.mode === directoryMode || after.mode === directoryMode ||
        (process.platform === 'win32' && before.mode !== after.mode))) {
      throw new Error(`Unsupported original object type, directory identity or mode replacement: ${path}`);
    }
    const directory = (before ?? after)!.mode === directoryMode;
    paths.set(fold(path), { delta: { path, before: before && { ...before }, after: after && { ...after } },
      path, parentPath: parentOf(path), leaf: leafOf(path), directory,
      operation: !before ? 'create' : !after ? 'delete' : 'replace' });
  }
  return paths;
}

function planFiles(baseline: ProtectedWorktree, files: readonly FileDelta[], createBeforeDelete: boolean) {
  const paths = inputPlans(baseline, files);
  const removed = new Map<string, string>();
  const added = new Map<string, string>();
  for (const { path, delta: { before, after } } of paths.values()) {
    const oldId = before?.fileId;
    const newId = after?.fileId;
    if (oldId !== undefined && oldId !== newId) removed.set(oldId, path);
    if (newId !== undefined && oldId !== newId) added.set(newId, path);
  }
  for (const [id, from] of removed) {
    const to = added.get(id);
    if (to === undefined || to === from) continue;
    const source = paths.get(fold(from))!;
    const destination = paths.get(fold(to))!;
    if (source.operation !== 'delete' || destination.operation !== 'create' || source.directory || destination.directory ||
        source.delta.before!.mode !== destination.delta.after!.mode) {
      throw new Error(`Unsupported original worktree move ${from} -> ${to}: requires a regular file and an absent destination`);
    }
    source.movePeer = to;
    destination.movePeer = from;
  }
  for (const plan of paths.values()) {
    if (plan.operation === 'delete') {
      if (plan.directory) throw new Error(`Unsupported original directory deletion: ${plan.path}`);
      plan.temporary = `.omp/conductor/retired-${crypto.randomUUID()}`;
      if (plan.movePeer) paths.get(fold(plan.movePeer))!.temporary = plan.temporary;
    } else if (process.platform === 'win32' && plan.operation === 'create' && plan.delta.after!.mode === 0o100755 && !plan.movePeer) {
      throw new Error(`Cannot install executable mode in the original Windows worktree: ${plan.path}`);
    }
    for (let dir = plan.parentPath; dir; dir = parentOf(dir)) {
      const ancestor = paths.get(fold(dir));
      if (!ancestor) continue;
      if (!ancestor.directory || ancestor.operation !== 'create' || plan.operation !== 'create' || ancestor.path !== dir) {
        throw new Error(`Unsupported dependent operation ${plan.path} under ${ancestor.path}`);
      }
    }
  }
  // Native moves need their retired source first. A materialized delivery
  // instead installs the merged destination before retiring any source.
  const rank = (plan: Plan) => plan.operation === 'delete' && (!createBeforeDelete || plan.movePeer) ? 0 : plan.operation === 'delete' ? 2 : 1;
  return [...paths.values()].sort((a, b) => rank(a) - rank(b) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function withWorktree<T>(baseline: ProtectedWorktree, options: DiskOptions, createdDirectories: ReadonlySet<string>,
  moveParents: ReadonlySet<string>, prepare: (binding: WorktreeBinding) => T): T {
  const capability = baseline.worktreeCapabilities;
  const volume = capability?.volume;
  if (process.platform !== 'win32' || process.arch !== 'x64' || !capability || capability.issue ||
      volume?.fileSystem !== 'NTFS' || !baseline.diskIdentities) {
    throw new DiskProtectionError('UNSUPPORTED', 'Original worktree protection requires a verified local Windows x64 NTFS baseline');
  }
  const root = resolve(baseline.root);
  const worktree = resolve(baseline.repository.worktree);
  const drivePath = parse(root).root;
  if (!/^[a-z]:\\$/i.test(drivePath) || capability.root !== root) {
    throw new DiskProtectionError('UNSUPPORTED', 'Original worktree is not a bound local drive path');
  }
  const nt = new NtfsHandles();
  try {
    const drive = nt.drive(drivePath);
    if (drive.volume !== volume.serial) throw new DiskProtectionError('STALE', `Original worktree volume changed: ${root}`);
    const ancestry = [drive];
    const bound = capability.parentChain;
    const components = root.slice(drivePath.length).split('\\').filter(Boolean);
    if (bound.length !== components.length + 1) throw new Error(`Original ancestor evidence is missing: ${root}`);
    for (const leaf of components) {
      const last = ancestry.at(-1)!;
      const path = last.path.endsWith('\\') ? last.path + leaf : `${last.path}\\${leaf}`;
      ancestry.push(nt.child(last, leaf, path, true, path === root && moveParents.has('') ? 'content-directory' : 'read', false));
    }
    for (const [index, actual] of ancestry.entries()) {
      const expected = bound[index];
      if (actual.path !== expected.path || actual.fileId !== expected.fileId || actual.volume !== expected.volumeSerial) {
        throw new DiskProtectionError('STALE', `Original ancestor identity changed: ${actual.path}`);
      }
    }
    const project = ancestry.at(-1)!;
    const repository = ancestry.find(parent => parent.path === worktree);
    if (project.identity !== baseline.rootIdentity || repository?.identity !== baseline.repository.worktreeIdentity) {
      throw new DiskProtectionError('STALE', 'Original project or Git worktree identity changed');
    }
    nt.serialize(repository);

    const directories = new Map<string, NtfsObject>([['', project]]);
    const objects = new Map<string, NtfsObject>();
    const identities = baseline.diskIdentities;
    let control: NtfsObject | undefined;
    let contentStore: NtfsObject | undefined;
    let catalogRoot: string | undefined;
    function expectedIdentity(path: string) {
      return options.identities && Object.hasOwn(options.identities, path) ? options.identities[path] :
        Object.hasOwn(identities, path) ? identities[path] : undefined;
    }
    function bindDirectory(path: string): NtfsObject | undefined {
      const cached = directories.get(path);
      if (cached) return cached;
      if (createdDirectories.has(path)) return;
      const parent = bindDirectory(parentOf(path));
      if (!parent) return;
      const expected = expectedIdentity(path);
      if (!expected) throw new DiskProtectionError('STALE', `Missing trusted original directory identity: ${path}`);
      const actual = nt.child(parent, leafOf(path), path, true, moveParents.has(path) ? 'content-directory' : 'read');
      if (actual.identity !== expected) throw new DiskProtectionError('STALE', `Original parent identity changed: ${path}`);
      directories.set(path, actual);
      return actual;
    }
    function checkEntry(object: NtfsObject, entry: Entry, modifying = false) {
      const size = nt.check(object, false, modifying);
      if (!object.directory && (size !== BigInt(entry.size) || nt.hash(object, entry.size) !== entry.object)) {
        throw new DiskProtectionError('STALE', `Original contents changed or content object is invalid: ${object.path}`);
      }
    }
    function bindControl() {
      if (!control) {
        const omp = nt.child(project, '.omp', '.omp', true, 'content-directory');
        control = nt.child(omp, 'conductor', '.omp/conductor', true, 'content-directory');
        contentStore = nt.child(control, 'objects', '.omp/conductor/objects', true, 'content-directory');
        ancestry.push(omp, control, contentStore);
      }
      return control;
    }
    function contentRoot() {
      if (!catalogRoot) {
        const catalog = nt.child(bindControl(), 'objects.db', '.omp/conductor/objects.db', false, 'catalog');
        ancestry.push(catalog);
        // The handle-pinned volume path cannot be redirected by remapping the drive letter.
        catalogRoot = nt.volumePath(project);
      }
      return catalogRoot;
    }
    function captureContent(object: NtfsObject, size: number, digest = nt.hash(object, size)) {
      const path = contentRoot();
      verifyBindings();
      const original = nt.changeStamp(object);
      captureBoundContent(path, digest, size, visit => {
        nt.readWindows(object, size, visit);
        if (nt.check(object, false) !== BigInt(size) || original !== nt.changeStamp(object)) {
          throw new DiskProtectionError('STALE', `Original file changed during capture: ${object.path}`);
        }
      });
      return digest;
    }
    function getContent(entry: Entry): Content {
      const oid = entry.object!;
      const path = contentRoot();
      try {
        return withContentReader(path, reader => {
          const location = reader.locate(oid, entry.size);
          assertDeltaOutputSeal(location, entry, options.deltaProofs);
          if (location.kind !== 'loose') {
            reader.verify(oid, entry.size);
            return { catalogRoot: path, location };
          }
          let object = objects.get(oid);
          if (!object) {
            object = nt.child(contentStore!, oid, `content object ${oid}`, false, 'read');
            objects.set(oid, object);
          }
          checkEntry(object, entry);
          return { catalogRoot: path, location, loose: object };
        });
      } catch (error) {
        if (error instanceof DiskProtectionError) throw error;
        throw new DiskProtectionError('STALE', `Cannot verify content object ${oid}: ${errorMessage(error)}`, { cause: error });
      }
    }

    function verifyBindings() {
      nt.checkDrive(drive);
      for (const entry of ancestry) nt.check(entry, false);
      for (const entry of directories.values()) if (entry !== project) nt.check(entry, false);
    }
    return prepare({ nt, drive, ancestry, directories, expectedIdentity, bindDirectory, checkEntry, bindControl, captureContent, getContent, verifyBindings });
  } catch (error) {
    try { nt.close(); }
    catch (closeError) { throw new AggregateError([error, closeError], 'Original worktree preflight and handle release failed'); }
    if (error instanceof DiskProtectionError) throw error;
    throw new DiskProtectionError('UNSUPPORTED', errorMessage(error), { cause: error });
  }
}

const posix = process.platform === 'linux' || process.platform === 'darwin';

/** Inspect only selected original paths without authorizing or performing any project file writes. */
export async function inspectDisk(baseline: ProtectedWorktree, files: readonly FileDelta[], options: DiskOptions = {}): Promise<DiskInspection> {
  let plans: Map<string, Plan>;
  try { plans = inputPlans(baseline, files); }
  catch (error) { throw new DiskProtectionError('UNSUPPORTED', errorMessage(error), { cause: error }); }
  if (posix) return inspectPosix(baseline, plans, options);
  const createdDirectories = new Set([...plans.values()].filter(row => row.operation === 'create' && row.directory).map(row => row.path));
  return withWorktree(baseline, options, createdDirectories, new Set(), ({
    nt, expectedIdentity, bindDirectory, captureContent, checkEntry, getContent, verifyBindings,
  }) => {
    const entries = new Map<string, { entry: Entry | null; identity: string | null }>();
    const recheck: (() => void)[] = [];
    for (const { path, parentPath, leaf, directory, delta } of plans.values()) {
      const expected = expectedIdentity(path);
      const parent = bindDirectory(parentPath);
      if (!delta.before) {
        if (expected) throw new DiskProtectionError('STALE', `Expected absent path conflicts with trusted original identity: ${path}`);
        if (parent) {
          nt.assertAbsent(parent, leaf, path);
          recheck.push(() => nt.assertAbsent(parent, leaf, path));
        }
        // Paths beneath an as-yet uncreated directory are absent by
        // construction; the first absent ancestor is itself probed above.
        entries.set(path, Object.freeze({ entry: null, identity: null }));
        continue;
      }
      if (!parent || !expected) throw new DiskProtectionError('STALE', `Missing trusted original object identity: ${path}`);
      const object = nt.child(parent, leaf, path, directory, 'read');
      if (object.identity !== expected) throw new DiskProtectionError('STALE', `Original object identity changed: ${path}`);
      let entry: Entry = delta.before;
      if (!directory) {
        const actualSize = nt.check(object, false);
        if (actualSize < 0n || actualSize > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new DiskProtectionError('UNSUPPORTED', `Original file size is not representable: ${path}`);
        }
        const size = Number(actualSize);
        const hash = nt.hash(object, size);
        if (size !== entry.size || hash !== entry.object) {
          entry = { ...entry, size, object: captureContent(object, size, hash) };
          const captured = entry;
          getContent(captured);
          recheck.push(() => { getContent(captured); });
        }
      }
      const captured = Object.freeze(entry);
      entries.set(path, Object.freeze({ entry: captured, identity: object.identity }));
      recheck.push(() => checkEntry(object, captured));
    }
    let closed = false;
    let failed = false;
    return {
      entries,
      verify() {
        if (closed || failed) throw new DiskProtectionError('PROTECTION_LOST', 'Original worktree inspection is no longer active');
        try {
          verifyBindings();
          for (const check of recheck) check();
        } catch (error) {
          failed = true;
          throw new DiskProtectionError('PROTECTION_LOST', errorMessage(error), { cause: error });
        }
      },
      async close() {
        if (closed) return;
        closed = true;
        nt.close();
      },
    };
  });
}

type Observation = { identity: string; stamp: string; fingerprint: string };
export type PublicationDiskObservation = {
  parentIdentity: string | null;
  parentStamp: string | null;
  live: Observation | null;
  temporary: Observation | null;
  external: Entry | null;
  issue?: string;
};
export type PublicationDiskInspection = {
  readonly observations: readonly PublicationDiskObservation[];
  verify(reserveAbsent?: boolean): void;
  close(): void;
};

/** Collect the entire journaled write set under the real-worktree mutex, without trusting current bytes as attribution. */
export function inspectPublicationDisk(baseline: ProtectedWorktree, files: readonly FileDelta[], items: readonly DiskItem[],
  options: DiskOptions = {}): PublicationDiskInspection {
  const plans = inputPlans(baseline, files);
  if (posix) return observePosix(baseline, plans, items, options);
  if (plans.size !== items.length) throw new DiskProtectionError('STALE', 'Publication write set does not match its journal');
  const creates = new Set([...plans.values()].filter(plan => plan.directory && plan.operation === 'create').map(plan => plan.path));
  return withWorktree(baseline, options, creates, new Set(), ({
    nt, drive, directories, bindDirectory, bindControl, captureContent, getContent, verifyBindings,
  }) => {
    const checks: (() => void)[] = [];
    const absences: { parent: NtfsObject; leaf: string; path: string; reserved?: NtfsObject }[] = [];
    const temps = new Map<string, Observation | null>();
    function read(object: NtfsObject, mode: number): Observation {
      const size = nt.check(object, false);
      if (size < 0n || (!object.directory && size > BigInt(Number.MAX_SAFE_INTEGER))) {
        throw new DiskProtectionError('UNSUPPORTED', `Original file size is not representable: ${object.path}`);
      }
      const stamp = nt.changeStamp(object);
      const fingerprint = `${mode}:${object.directory ? 0 : size}:${object.directory ? '' : nt.hash(object, Number(size))}`;
      checks.push(() => {
        if (nt.check(object, false) !== size || nt.changeStamp(object) !== stamp ||
          (!object.directory && `${mode}:${size}:${nt.hash(object, Number(size))}` !== fingerprint)) {
          throw new DiskProtectionError('PROTECTION_LOST', `Original recovery observation changed: ${object.path}`);
        }
      });
      return { identity: object.identity, stamp, fingerprint };
    }
    const observe = (item: DiskItem, index: number): PublicationDiskObservation => {
      const plan = plans.get(fold(item.path));
      if (!plan || plan.path !== item.path || item.index !== index || item.operation !== plan.operation ||
        item.parentPath !== plan.parentPath || item.volumeSerial !== drive.volume ||
        item.beforeFingerprint !== diskFingerprint(plan.delta.before) || item.afterFingerprint !== diskFingerprint(plan.delta.after) ||
        (item.temporary !== null && !/^\.omp\/conductor\/retired-[a-f0-9-]{36}$/.test(item.temporary))) {
        throw new DiskProtectionError('STALE', `Invalid durable publication item: ${item.path}`);
      }
      plans.delete(fold(item.path));
      const parent = bindDirectory(plan.parentPath);
      let live: Observation | null = null, external: Entry | null = null, temporary: Observation | null = null;
      if (parent) {
        const source = nt.find(parent, plan.leaf, item.path, plan.directory, 'read');
        if (source) {
          const mode = (plan.delta.before ?? plan.delta.after)!.mode;
          live = read(source, mode);
          if (plan.directory) directories.set(plan.path, source);
          const before = plan.delta.before;
          if (before && plan.operation === 'replace' && source.identity === item.beforeIdentity &&
            live.fingerprint !== item.beforeFingerprint) {
            if (live.fingerprint === item.afterFingerprint) external = plan.delta.after;
            else {
              const size = Number(nt.check(source, false));
              external = { ...before, size, object: captureContent(source, size) };
              const captured = external;
              getContent(captured);
              checks.push(() => { getContent(captured); });
            }
          }
        } else absences.push({ parent, leaf: plan.leaf, path: item.path });
      }
      if (item.temporary) {
        if (temps.has(item.temporary)) temporary = temps.get(item.temporary)!;
        else {
          const control = bindControl(), leaf = leafOf(item.temporary);
          const quarantined = nt.find(control, leaf, item.temporary, false, 'read');
          if (quarantined) temporary = read(quarantined, (plan.delta.before ?? plan.delta.after)!.mode);
          else absences.push({ parent: control, leaf, path: item.temporary });
          temps.set(item.temporary, temporary);
        }
      }
      return { parentIdentity: parent?.identity ?? null, parentStamp: parent ? nt.changeStamp(parent) : null, live, temporary, external };
    };
    const observations = items.map((item, index): PublicationDiskObservation => {
      try { return observe(item, index); }
      catch (error) {
        // A lost item or ancestor is unknown, not absent. Preserve independent evidence for the rest of the batch.
        return { parentIdentity: null, parentStamp: null, live: null, temporary: null, external: null, issue: errorMessage(error) };
      }
    });
    return {
      observations,
      verify(reserveAbsent = false) {
        verifyBindings();
        for (const check of checks) check();
        for (const absent of absences) {
          if (reserveAbsent && !absent.reserved) {
            nt.prepareReservations();
            absent.reserved = nt.reserveAbsent(absent.parent, absent.leaf, absent.path);
          }
          if (absent.reserved) nt.check(absent.reserved, true);
          else nt.assertAbsent(absent.parent, absent.leaf, absent.path);
        }
      },
      close() { nt.close(); },
    };
  });
}

/** Hold real-worktree serialization through the caller's control transaction. POSIX writers cooperate via flock. */
export async function protectDisk(baseline: ProtectedWorktree, files: readonly FileDelta[], options: DiskOptions = {}): Promise<DiskWindow> {
  let plans: Plan[];
  try { plans = planFiles(baseline, files, options.createBeforeDelete === true); }
  catch (error) { throw new DiskProtectionError('UNSUPPORTED', errorMessage(error), { cause: error }); }
  const continuation = options.continuation;
  const issued = continuation?.receipts.length ?? 0;
  const identities = continuation ? { ...options.identities } : options.identities;
  if (continuation) {
    if (continuation.items.length !== plans.length || issued > plans.length) {
      throw new DiskProtectionError('STALE', 'Original recovery plan no longer has the same operations');
    }
    for (const [index, row] of plans.entries()) {
      const item = continuation.items[index]!;
      if (item.path !== row.path || item.index !== index || item.operation !== row.operation || item.parentPath !== row.parentPath ||
        item.movePeer !== (row.movePeer ?? null) || item.beforeFingerprint !== diskFingerprint(row.delta.before) ||
        item.afterFingerprint !== diskFingerprint(row.delta.after)) throw new DiskProtectionError('STALE', `Original recovery delta changed: ${row.path}`);
      row.temporary = item.temporary ?? undefined;
      if (index < issued) (identities as Record<string, string | null>)[row.path] = continuation.receipts[index]!.afterIdentity;
    }
  }
  if (posix) return protectPosix(baseline, plans, { ...options, identities });
  const moveParents = new Set(plans.slice(issued).filter(row => row.operation === 'create' && row.movePeer).map(row => row.parentPath));
  const createdDirectories = new Set(plans.slice(issued).filter(row => row.operation === 'create' && row.directory).map(row => row.path));
  for (const parent of moveParents) {
    if (createdDirectories.has(parent)) throw new DiskProtectionError('UNSUPPORTED', `Unsupported original move into a newly created directory: ${parent}`);
  }
  return withWorktree(baseline, { ...options, identities }, createdDirectories, moveParents, ({
    nt, drive, ancestry, directories, expectedIdentity, bindDirectory, checkEntry, bindControl, getContent, verifyBindings,
  }) => {
    let control: NtfsObject | undefined;
    if (moveParents.size) {
      // The NT rename implementation opens the destination directory for an add;
      // it needs FILE_SHARE_WRITE there. Keep a name pinned in every such parent:
      // NTFS refuses installing a reparse point on a nonempty directory.
      const changed = new Set(plans.map(row => fold(row.path)));
      const witnesses = new Map<string, Entry>();
      for (const entry of baseline.entries ?? []) {
        const dir = parentOf(entry.path);
        if (moveParents.has(dir) && !witnesses.has(dir) && !changed.has(fold(entry.path)) && expectedIdentity(entry.path)) {
          witnesses.set(dir, entry);
        }
      }
      for (const path of moveParents) {
        if (!path) { bindControl(); continue; } // The pinned .omp entry is the witness in the project root.
        const witness = witnesses.get(path);
        if (!witness) throw new DiskProtectionError('UNSUPPORTED', `Original move destination parent lacks a protected nonempty witness: ${path}`);
        if (witness.mode === directoryMode) bindDirectory(witness.path);
        else {
          const pinned = nt.child(bindDirectory(path)!, leafOf(witness.path), witness.path, false, 'read');
          if (pinned.identity !== expectedIdentity(witness.path)) throw new DiskProtectionError('STALE', `Original move parent witness changed: ${witness.path}`);
          ancestry.push(pinned);
        }
      }
    }

    const alreadyApplied = continuation && new Map(continuation.receipts.map(receipt => [receipt.path, receipt]));
    const prepared: Prepared[] = plans.map((plan, index) => {
      const { path, parentPath, leaf, operation, directory, delta } = plan;
      const parent = bindDirectory(parentPath);
      const expected = expectedIdentity(path);
      let object: NtfsObject | undefined;
      const recorded = alreadyApplied && alreadyApplied.get(path);
      if (recorded) {
        if (recorded.index !== index || !parent || parent.identity !== recorded.parentIdentity) {
          throw new DiskProtectionError('STALE', `Original recovery parent changed: ${path}`);
        }
        if (delta.after) {
          object = nt.child(parent, leaf, path, directory, 'read');
          if (object.identity !== recorded.afterIdentity) throw new DiskProtectionError('STALE', `Original recovered identity changed: ${path}`);
          checkEntry(object, delta.after);
          if (directory) directories.set(path, object);
        } else {
          nt.assertAbsent(parent, leaf, path);
          if (!plan.movePeer || !alreadyApplied?.has(plan.movePeer)) {
            control ??= bindControl();
            object = nt.child(control, leafOf(plan.temporary!), plan.temporary!, false, plan.movePeer ? 'retire' : 'read');
            if (object.identity !== recorded.beforeIdentity) throw new DiskProtectionError('STALE', `Retired recovery identity changed: ${path}`);
            checkEntry(object, delta.before!, !!plan.movePeer);
          }
        }
        return { ...plan, item: continuation!.items[index]!, object };
      }
      if (delta.before) {
        if (!parent || !expected) throw new DiskProtectionError('STALE', `Missing trusted original object identity: ${path}`);
        object = nt.child(parent, leaf, path, directory, operation === 'delete' ? 'retire' : 'replace');
        if (object.identity !== expected) throw new DiskProtectionError('STALE', `Original object identity changed: ${path}`);
        checkEntry(object, delta.before, true);
        if (operation === 'delete') {
          nt.prepareReservations();
          nt.assertAbsent(control ??= bindControl(), leafOf(plan.temporary!), plan.temporary!);
        }
      } else {
        if (expected) throw new DiskProtectionError('STALE', `Expected absent path conflicts with trusted original identity: ${path}`);
        if (parent) nt.assertAbsent(parent, leaf, path);
      }
      const source = delta.after && !directory ? getContent(delta.after) : undefined;
      const item: DiskItem = continuation?.items[index] ?? Object.freeze({ index, operation, path, parentPath, parentIdentity: parent?.identity ?? null,
        beforeIdentity: object?.identity ?? null, beforeFingerprint: diskFingerprint(delta.before), afterFingerprint: diskFingerprint(delta.after),
        temporary: plan.temporary ?? null, movePeer: plan.movePeer ?? null,
        mechanism: ntfsProtection[plan.movePeer ? 'move' : operation], volumeSerial: drive.volume });
      if (item.beforeIdentity !== (object?.identity ?? null) || (item.parentIdentity !== null && item.parentIdentity !== parent?.identity)) {
        throw new DiskProtectionError('STALE', `Original recovery preimage identity changed: ${path}`);
      }
      return { ...plan, item, object, source };
    });
    const preparedByPath = new Map(prepared.map(row => [row.path, row]));
    const additions = new Map<string, number>();
    let growth = 0n;
    let peakStage = 0n;
    for (let index = issued; index < prepared.length; ++index) {
      const row = prepared[index]!;
      const location = row.source?.location;
      if (location?.kind === 'delta' || location?.kind === 'git') {
        control ??= bindControl();
        const size = BigInt(row.delta.after!.size);
        if (size > peakStage) peakStage = size;
      }
      if (row.operation === 'replace') {
        growth += BigInt(Math.max(0, row.delta.after!.size - row.delta.before!.size));
      } else {
        const add = row.directory ? 4 : 2; // FILE_ADD_SUBDIRECTORY / FILE_ADD_FILE
        additions.set(row.parentPath, (additions.get(row.parentPath) ?? 0) | add);
        const before = row.movePeer ? preparedByPath.get(row.movePeer)!.delta.before?.size ?? 0 : 0;
        growth += 4096n + BigInt(Math.max(0, (row.delta.after?.size ?? 0) - before));
      }
    }
    if (control) nt.checkAdds(control, 2);
    const inherited = new Map<string, NtfsInheritedDirectory>();
    function directoryForPreflight(path: string): NtfsObject | NtfsInheritedDirectory {
      const known = directories.get(path) ?? inherited.get(path);
      if (known) return known;
      if (!createdDirectories.has(path)) throw new DiskProtectionError('UNSUPPORTED', `Unverified NTFS parent permissions: ${path}`);
      const projected = nt.inheritDirectory(directoryForPreflight(parentOf(path)), path);
      inherited.set(path, projected);
      return projected;
    }
    for (const [path, access] of additions) nt.checkAdds(directoryForPreflight(path), access);
    if (growth || peakStage) nt.checkSpace(drive, growth + peakStage);

    for (let index = 0; index < issued; ++index) {
      const row = prepared[index]!;
      if (row.operation === 'delete') {
        nt.prepareReservations();
        row.reservation = nt.reserveAbsent(directories.get(row.parentPath)!, row.leaf, row.path);
      }
    }
    let next = issued;
    let failed = false;
    let closed = false;
    let applying = false;
    function assertLive() {
      if (closed || failed) throw new DiskProtectionError('PROTECTION_LOST', 'Original worktree protection is no longer active');
    }
    function loseProtection(error: unknown): never {
      failed = true;
      throw new DiskProtectionError('PROTECTION_LOST', errorMessage(error), { cause: error });
    }
    function checkParent(path: string) {
      nt.checkDrive(drive);
      for (const entry of ancestry) nt.check(entry, false);
      for (let dir = path; dir; dir = parentOf(dir)) nt.check(directories.get(dir)!, false);
      return directories.get(path)!;
    }
    return {
      items: Object.freeze(prepared.map(row => row.item)),
      async apply(index, witness, beforeWrite, scope) {
        assertLive();
        scope?.signal?.throwIfAborted();
        if (applying || index !== next || index >= prepared.length) {
          throw new Error(`Original worktree requires the next planned operation (${next})`);
        }
        const row = prepared[index];
        applying = true;
        try {
          const original = row.movePeer && preparedByPath.get(row.movePeer)!.delta.before;
          const after = row.delta.after;
          const source = row.source;
          if (source?.location.kind === 'retained') {
            checkParent(row.parentPath);
            await readContentAsync(source.catalogRoot, after!.object!, after!.size, { requireBlob: true, signal: scope?.signal });
          }
          if (scope?.confirmWriters) await scope.confirmWriters();
          assertLive();
          scope?.signal?.throwIfAborted();

          const applyEffect = (bytes?: NtfsObject | Buffer) => {
            scope?.signal?.throwIfAborted();
            const parent = checkParent(row.parentPath);
            assertOriginalParents(baseline.root, row.path);
            const retired = row.operation === 'create' && row.movePeer ? preparedByPath.get(row.movePeer)! : undefined;
            if (retired) {
              nt.check(retired.reservation!, true);
              checkEntry(retired.object!, retired.delta.before!, true);
            }
            if (row.delta.before) checkEntry(row.object!, row.delta.before, true);
            else nt.assertAbsent(parent, row.leaf, row.path);
            beforeWrite?.({ parentStamp: nt.changeStamp(parent), beforeStamp: row.object ? nt.changeStamp(row.object) : null });

            if (row.operation === 'create') {
              if (retired) {
                row.object = retired.object!;
                nt.rename(row.object, parent, row.leaf, row.path);
              } else {
                row.object = nt.child(parent, row.leaf, row.path, row.directory, 'create');
                if (row.directory) {
                  directories.set(row.path, row.object);
                  const access = additions.get(row.path);
                  if (access) nt.checkAdds(row.object, access);
                }
              }
            }
            const object = row.object!;
            if (row.operation === 'delete') {
              // Keep the entire original NTFS object, including independently shared named streams.
              nt.rename(object, control!, leafOf(row.temporary!), row.temporary!);
              row.reservation = nt.reserveAbsent(parent, row.leaf, row.path);
            } else {
              if (bytes) nt.install(object, bytes, after!.size);
              checkEntry(object, after!);
            }
            const receipt = { ...row.item, parentIdentity: parent.identity, afterIdentity: row.operation === 'delete' ? null : object.identity };
            witness?.(receipt);
            ++next;
            return receipt;
          };
          if (!source) return applyEffect();

          // Keep legacy materialization outside the protected effect, but never
          // materialize a Git or delta object into CAS for delivery.
          checkParent(row.parentPath);
          const entry = after!;
          const changed = !original || original.object !== entry.object;
          const { catalogRoot, location, loose } = source;
          const readSource = <T>(use: (reader: ContentReader) => T) => withContentReader(catalogRoot, reader => {
            assertOutputSource(reader, entry, location);
            return use(reader);
          });
          if (loose) {
            readSource(() => checkEntry(loose, entry));
            return applyEffect(changed ? loose : undefined);
          }
          if (location.kind === 'delta' || location.kind === 'git') {
            const options = { signal: scope?.signal };
            if (!changed) {
              readSource(reader => reader.verify(entry.object!, entry.size, options));
              return applyEffect();
            }
            return nt.withStagedContent(control!, entry.size, entry.object!,
              write => readSource(reader => reader.stream(entry.object!, entry.size, write, options)), applyEffect, options.signal);
          }
          const bytes = readSource(reader => reader.readBlob(entry.object!, entry.size, 'materialized'));
          return applyEffect(changed ? bytes : undefined);
        } catch (error) {
          if (scope?.signal?.aborted && error === scope.signal.reason) throw error;
          loseProtection(error);
        } finally { applying = false; }
      },
      verify() {
        assertLive();
        if (next !== prepared.length) throw new Error('Original worktree batch is not fully applied');
        try {
          verifyBindings();
          for (const row of prepared) {
            if (row.delta.after) checkEntry(row.object!, row.delta.after);
            else {
              nt.check(row.reservation!, true);
              if (!row.movePeer) checkEntry(row.object!, row.delta.before!);
            }
          }
        } catch (error) { loseProtection(error); }
      },
      async close() {
        if (closed) return;
        closed = true;
        nt.close();
      },
    };
  });
}
