import type { Database } from 'bun:sqlite';
import type { Baseline } from '../baseline/baseline.ts';
import { directoryMode } from '../baseline/baseline-files.ts';
import { contributionObjects, coversPath, pathKey, relatedPaths, type FileDelta, type Tree, type TreeEntry } from '../collaboration/contribution-replay.ts';
import { mergeBranchTrees, type MergeConflict } from '../collaboration/merge.ts';
import { revisionChanges, revisionEntries } from '../storage/version-store.ts';
import { captureRealImages, knownRealImages, realPathBoundary, type RealImage } from './real-files.ts';
import { diskFingerprint, type ProtectedWorktree } from './protected-disk.ts';

export type AcceptedImage = { path: string; team: TreeEntry | null; disk: TreeEntry | null; identity: string | null };
export type DeliverySelection = { entries: FileDelta[]; conflicts: MergeConflict[] };
export type DiskSelection = { files: FileDelta[]; identical: FileDelta[]; accepted: AcceptedImage[];
  identities: Record<string, string | null>; conflicts: MergeConflict[]; dependencies: Record<string, string[]> };

const deliveryPaths = 'workspace_team_delivery_paths';
const deliveryIdentities = 'workspace_team_delivery_identities';
const directory = (entry: TreeEntry | null | undefined) => entry?.mode === directoryMode;
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
export const sameDiskImage = (left: TreeEntry | null, right: TreeEntry | null) => diskFingerprint(left) === diskFingerprint(right);
const sameTeamImage = (left: TreeEntry | null, right: TreeEntry | null) => sameDiskImage(left, right) &&
  (!left?.fileId || !right?.fileId || left.fileId === right.fileId) && left?.path === right?.path;

export function initializeDeliveryImages(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ${deliveryPaths} (
    goal_id TEXT NOT NULL, path_key TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(goal_id,path_key)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS ${deliveryIdentities} (
    path_key TEXT NOT NULL, identity TEXT NOT NULL, origin TEXT NOT NULL, PRIMARY KEY(path_key,identity)
  ) WITHOUT ROWID`);
}

function priorImages(db: Database, teamId: string, paths: readonly string[] | undefined) {
  const found = new Map<string, AcceptedImage>();
  if (!db.query('SELECT 1 FROM sqlite_schema WHERE name=?').get(deliveryPaths)) return found;
  const put = ({ payload }: { payload: string }) => {
    const image = JSON.parse(payload) as AcceptedImage;
    found.set(pathKey(image.path), image);
  };
  if (!paths) {
    for (const row of db.query<{ payload: string }, [string]>(`SELECT payload FROM ${deliveryPaths} WHERE goal_id=?`).iterate(teamId)) put(row);
  } else {
    const scope = db.query<{ payload: string }, [string, string, string]>(`SELECT payload FROM ${deliveryPaths}
      WHERE goal_id=? AND path_key>=? AND path_key<?`);
    const point = db.query<{ payload: string }, [string, string]>(`SELECT payload FROM ${deliveryPaths} WHERE goal_id=? AND path_key=?`);
    for (const path of paths) {
      const key = pathKey(path);
      const previous = point.get(teamId, key);
      if (previous) put(previous);
      for (const row of scope.iterate(teamId, `${key}/`, `${key}0`)) put(row);
      for (let dir = parent(key); dir && !found.has(dir); dir = parent(dir)) {
        const ancestor = point.get(teamId, dir);
        if (ancestor) put(ancestor);
      }
    }
  }
  return found;
}

function identityOrigin(db: Database, path: string, identity: string) {
  return db.query<{ origin: string }, [string, string]>(`SELECT origin FROM ${deliveryIdentities} WHERE path_key=? AND identity=?`)
    .get(pathKey(path), identity)?.origin ?? identity;
}

export function recordDeliveryImage(db: Database, teamId: string, image: AcceptedImage, beforeIdentity?: string | null): void {
  const key = pathKey(image.path);
  db.run(`INSERT INTO ${deliveryPaths} VALUES (?,?,?) ON CONFLICT(goal_id,path_key) DO UPDATE SET payload=excluded.payload`,
    [teamId, key, JSON.stringify(image)]);
  // POSIX installs a new inode for file replacements. Only a protected effect
  // can establish continuity; equal bytes in a user-created replacement cannot.
  if (beforeIdentity && image.identity && image.identity !== beforeIdentity) {
    db.run(`INSERT INTO ${deliveryIdentities} VALUES (?,?,?) ON CONFLICT(path_key,identity) DO UPDATE SET origin=excluded.origin`,
      [key, image.identity, identityOrigin(db, image.path, beforeIdentity)]);
  }
}

export function conflictAt({ path, before, after }: FileDelta, reason: string, theirs: TreeEntry | null = null,
  kind: MergeConflict['kind'] = 'structure', paths: string[] = [path]): MergeConflict {
  return { kind, reason, path, paths, base: before, ours: after, theirs, contributors: [] };
}

function applyImage(tree: Tree, path: string, entry: TreeEntry | null) {
  if (entry) tree.set(path, entry); else tree.delete(path);
}

function sameIdentityChange(file: FileDelta) {
  return file.before?.fileId && file.after?.fileId && file.before.fileId === file.after.fileId;
}

export function selectDelivery(db: Database, baseline: Pick<Baseline, 'rootIdentity' | 'tree'>, teamId: string,
  origin: string, revision: string, paths?: readonly string[]): DeliverySelection {
  const prior = priorImages(db, teamId, paths);
  const conflicts: MergeConflict[] = [];
  const current = new Map<string, FileDelta>();
  for (const file of revisionChanges(db, baseline, origin, revision, teamId, paths)) {
    const key = pathKey(file.path);
    const alias = current.get(key);
    if (alias && alias.path !== file.path) conflicts.push(conflictAt(file,
      'The protected writer cannot deliver a rename between aliases of the same platform name.', null, 'move', [alias.path, file.path]));
    current.set(key, file);
  }
  if (prior.size) {
    const priorPaths = [...prior.values()].map(image => image.path);
    const original = revisionEntries(db, baseline, origin, priorPaths, teamId);
    const head = revisionEntries(db, baseline, revision, priorPaths, teamId);
    for (const [key, image] of prior) {
      const delta = current.get(key);
      const file = delta ? { ...delta, before: image.team } : {
        path: image.path, before: image.team, after: head.get(image.path) ?? null,
      };
      if (file.before && file.after && file.before.path !== file.after.path && pathKey(file.before.path) === pathKey(file.after.path)) {
        conflicts.push(conflictAt(file, 'The protected writer cannot deliver a rename between aliases of the same platform name.',
          null, 'move', [file.before.path, file.after.path]));
      }
      if (sameTeamImage(file.before, file.after)) current.delete(key);
      else if (delta || !sameTeamImage(original.get(image.path) ?? null, image.team)) current.set(key, file);
    }
  }
  if (!paths) return { entries: [...current.values()], conflicts };
  const selected = new Map<string, FileDelta>();
  for (const [key, file] of current) {
    if (paths.some(path => coversPath(path, file.path)) ||
      !file.before && directory(file.after) && paths.some(path => coversPath(file.path, path))) selected.set(key, file);
    else if (paths.some(path => relatedPaths(file.path, path))) {
      conflicts.push(conflictAt(file, 'Select the changed ancestor to deliver this namespace change.'));
    }
  }
  // Point/range diff is normally sufficient. A move is the exception: determine
  // whether this selection split an identity transition before writing either name.
  if ([...selected.values()].some(file => Boolean(file.before?.fileId ?? file.after?.fileId) && !sameIdentityChange(file))) {
    const all = selectDelivery(db, baseline, teamId, origin, revision).entries;
    const ends = new Map<string, FileDelta[]>();
    for (const file of all) for (const id of [file.before?.fileId, file.after?.fileId]) {
      if (!id || sameIdentityChange(file)) continue;
      const rows = ends.get(id) ?? [];
      rows.push(file);
      ends.set(id, rows);
    }
    for (const file of selected.values()) {
      const peers = [file.before?.fileId, file.after?.fileId].flatMap(id => id ? ends.get(id) ?? [] : []);
      if (peers.some(peer => !selected.has(pathKey(peer.path)))) conflicts.push(conflictAt(file,
        'Select both ends of the move before delivering it.', null, 'move', [...new Set(peers.map(peer => peer.path))]));
    }
  }
  return { entries: [...selected.values()], conflicts };
}


/** Group only paths whose namespace or explicit move identity links their effects. */
function components(entries: readonly FileDelta[]): FileDelta[][] {
  const roots = new Map(entries.map(file => [pathKey(file.path), file.path]));
  const owners = new Map<string, string>();
  const parents = new Map<string, string>();
  const root = (path: string): string => {
    let result = path;
    while (parents.has(result)) result = parents.get(result)!;
    if (path !== result) parents.set(path, result);
    return result;
  };
  const join = (a: string, b: string) => { const r = root(a), s = root(b); if (r !== s) parents.set(r, s); };
  for (const { path, before, after } of entries) {
    for (let dir = parent(path); dir; dir = parent(dir)) {
      const scope = roots.get(pathKey(dir));
      if (scope) { join(scope, path); break; }
    }
    for (const id of new Set([before?.fileId, after?.fileId])) {
      if (!id) continue;
      const other = owners.get(id);
      if (other) join(path, other); else owners.set(id, path);
    }
  }
  const groups = new Map<string, FileDelta[]>();
  for (const file of entries) {
    const key = root(file.path), rows = groups.get(key);
    if (rows) rows.push(file); else groups.set(key, [file]);
  }
  return [...groups.values()];
}

export function independentDeliveryPaths(entries: readonly FileDelta[], blocked: (file: FileDelta) => boolean): FileDelta[] {
  return components(entries).flatMap(group => group.some(blocked) ? [] : group);
}

export function deliveryInspection(files: readonly FileDelta[], identities: DiskSelection['identities']): readonly FileDelta[] {
  let proofs: Map<string, FileDelta> | undefined;
  for (const file of files) if (!file.before) {
    for (let dir = parent(file.path); dir && identities[dir] === null; dir = parent(dir)) {
      proofs ??= new Map(files.map(file => [file.path, file]));
      if (proofs.has(dir)) break;
      proofs.set(dir, { path: dir, before: null, after: { path: dir, mode: directoryMode, size: 0, object: null } });
    }
  }
  return proofs ? [...proofs.values()] : files;
}

export async function planDiskDelivery(baseline: ProtectedWorktree, entries: readonly FileDelta[], raw: Tree, prior: ReadonlyMap<string, AcceptedImage>,
  startingIdentities: Readonly<Record<string, string | null>>,
  equivalent: (path: string, known: string, actual: string) => boolean, signal?: AbortSignal): Promise<DiskSelection> {
  const result: DiskSelection = { files: [], identical: [], accepted: [], identities: Object.create(null), conflicts: [], dependencies: Object.create(null) };
  const excluded = realPathBoundary(baseline);
  const groups = components(entries).filter(group => {
    const outside = group.find(file => excluded(file.path));
    if (!outside) return true;
    result.conflicts.push(conflictAt(outside, 'The path is outside the deliverable project tree.',
      null, 'structure', group.map(file => file.path)));
    return false;
  });
  if (!groups.length) return result;
  const expected: Record<string, string | null> = Object.create(null);
  for (const path of raw.keys()) {
    const previous = prior.get(pathKey(path));
    expected[path] = previous ? previous.identity : startingIdentities[path] ?? null;
  }
  const { images, issues } = await captureRealImages(baseline, knownRealImages(raw, expected), new Set(),
    { paths: groups.flatMap(group => group.map(file => file.path)), signal });
  for (const [path, image] of images) result.identities[path] = image.identity;
  const objects = contributionObjects(baseline.root);
  for (const group of groups) {
    const issue = issues.find(issue => group.some(({ path }) => relatedPaths(path, issue.path)));
    if (issue) {
      result.conflicts.push(conflictAt(group[0]!, issue.reason, null, 'structure', [...new Set([issue.path, ...group.map(file => file.path)])]));
      continue;
    }
    const base: Tree = new Map(), ours: Tree = new Map(), theirs: Tree = new Map();
    const scoped = new Set<string>();
    const include = (path: string) => { for (; path && !scoped.has(path); path = parent(path)) scoped.add(path); };
    const namespace = group.filter(file => directory(file.before) || directory(file.after));
    const changes = new Map(group.map(file => [file.path, file]));
    for (const file of group) include(file.path);
    for (const path of images.keys()) if (namespace.some(file => coversPath(file.path, path))) include(path);
    for (const path of scoped) {
      const image: RealImage | undefined = images.get(path);
      const accepted = prior.get(pathKey(path));
      const delta = changes.get(path);
      const from = (delta ? delta.before : accepted ? accepted.team : raw.get(path)) ?? null;
      const expectedId = accepted ? accepted.identity : startingIdentities[path];
      result.identities[path] = image?.identity ?? null;
      if (from) { base.set(path, from); ours.set(path, from); }
      if (image?.entry) {
        const continuous = from && expectedId && image.identity && equivalent(path, expectedId, image.identity);
        const identity = continuous ? from.fileId : `disk:${image.identity}:${path}`;
        theirs.set(path, { ...image.entry, ...(identity && { fileId: identity }) });
      }
    }
    for (const file of group) applyImage(ours, file.path, file.after);
    const merged = mergeBranchTrees(base, ours, theirs, objects, { physicalPaths: true });
    if (merged.conflicts.length) {
      const affected = group.map(file => file.path);
      for (const conflict of merged.conflicts) {
        result.conflicts.push({ ...conflict, paths: [...new Set([...conflict.paths, ...affected])] });
      }
      continue;
    }
    const unsafe = merged.files.find(({ path, before, after }) => !changes.has(path) || directory(before) || before && directory(after) ||
      process.platform === 'win32' && (before && after && before.mode !== after.mode || !before && after?.mode === 0o100755));
    if (unsafe) {
      result.conflicts.push(conflictAt(unsafe, 'The protected writer cannot safely apply this directory, type, or mode change.',
        theirs.get(unsafe.path) ?? null, 'structure', group.map(file => file.path)));
      continue;
    }
    const net = new Map(merged.files.map(file => [file.path, file]));
    for (const file of group) {
      const after = merged.tree.get(file.path) ?? null;
      const actual = images.get(file.path)?.entry ?? null;
      result.accepted.push({ path: file.path, team: file.after, disk: after, identity: images.get(file.path)?.identity ?? null });
      if (!net.has(file.path)) result.identical.push({ path: file.path, before: actual, after: actual ? null : file.before ?? file.after });
    }
    for (const file of merged.files) {
      // Keep explicit move coupling in the journal, not in the physical writer.
      // Create the output before quarantining its source, so an interruption
      // retains the merged bytes and does not require a second source write.
      const { before, after } = file;
      const bare = (entry: TreeEntry | null) => entry && { path: entry.path, mode: entry.mode, object: entry.object, size: entry.size };
      result.files.push({ path: file.path, before: bare(before), after: bare(after) });
      const affected = group.map(row => row.path);
      if (affected.length > 1) result.dependencies[file.path] = affected;
    }
  }
  return result;
}

export function deliveryBase(db: Database, baseline: Pick<Baseline, 'rootIdentity' | 'tree'>, teamId: string, origin: string, paths: readonly string[]) {
  const scope = new Set<string>();
  for (let path of paths) for (; path && !scope.has(path); path = parent(path)) scope.add(path);
  const raw = revisionEntries(db, baseline, origin, scope, teamId);
  const prior = priorImages(db, teamId, paths);
  return { raw, prior, scope };
}

export function deliveryIdentityMatches(db: Database, path: string, previous: string, actual: string): boolean {
  return previous === actual || identityOrigin(db, path, previous) === identityOrigin(db, path, actual);
}
