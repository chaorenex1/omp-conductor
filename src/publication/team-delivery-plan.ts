import type { Database } from 'bun:sqlite';
import { isUtf8 } from 'node:buffer';
import type { Baseline } from '../baseline/baseline.ts';
import { directoryMode } from '../baseline/baseline-files.ts';
import { eligibleChanges } from '../baseline/git-ignore.ts';
import { contributionObjects, coversPath, mergeContent, pathKey, relatedPaths,
  type ContributionObjects, type FileDelta, type Tree, type TreeEntry } from '../collaboration/contribution-replay.ts';
import { mergeBranchTrees, type MergeConflict } from '../collaboration/merge.ts';
import { withContentReader } from '../storage/content-objects.ts';
import { verifyGitSources } from '../storage/git-blob-sources.ts';
import { revisionChanges, revisionEntries } from '../storage/version-store.ts';
import { captureRealImages, knownRealImages, realPathBoundary, type RealImage } from './real-files.ts';
import { diskFingerprint, type ProtectedWorktree } from './protected-disk.ts';
import { deliveryPaths } from './team-delivery-images.ts';

export type AcceptedImage = {
  path: string; team: TreeEntry | null; disk: TreeEntry | null; identity: string | null;
  checkoutStyle?: 'lf' | 'crlf';
  // The destination landed, but this physical source has not been retired.
  retirement?: true;
};
export type PendingDeliveryFile = FileDelta & { retirement?: { identity: string; fingerprint: string } };
export type DeliverySelection = { entries: FileDelta[]; conflicts: MergeConflict[] };
type DeliveryDiff = DeliverySelection & { knownPaths?: ReadonlySet<string> };
type DeltaProof = { digest: string; size: number; seal: string };
type DeltaBinding = { seals?: Readonly<Record<string, string>>; assertAuthority(): void; record(proofs: readonly DeltaProof[]): void };
export type DiskSelection = { files: FileDelta[]; identical: FileDelta[]; accepted: AcceptedImage[];
  identities: Record<string, string | null>; conflicts: MergeConflict[]; dependencies: Record<string, string[]>;
  deltaProofs: ReadonlyMap<string, DeltaProof> };

const deliveryIdentities = 'workspace_team_delivery_identities';
const ignoreFileLimit = 100 * 1024 * 1024; // Native/Git ignore parsing cutoff.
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

/** Saved changes relative to actual acceptance, without discarding undelivered work. */
export function selectDelivery(db: Database, baseline: Pick<Baseline, 'rootIdentity' | 'tree'>, teamId: string,
  origin: string, revision: string, paths?: readonly string[]): DeliveryDiff {
  const prior = priorImages(db, teamId, paths);
  const conflicts: MergeConflict[] = [];
  const current = new Map<string, FileDelta>();
  const aliases: FileDelta[] = [];
  for (const file of revisionChanges(db, baseline, origin, revision, teamId, paths)) {
    const key = pathKey(file.path);
    const alias = current.get(key);
    if (alias && alias.path !== file.path) {
      aliases.push(alias);
      conflicts.push(conflictAt(file,
        'The protected writer cannot deliver a rename between aliases of the same platform name.', null, 'move', [alias.path, file.path]));
    }
    current.set(key, file);
  }
  let knownPaths: Set<string> | undefined;
  if (prior.size) {
    const priorPaths = [...prior.values()].map(image => image.path);
    const original = revisionEntries(db, baseline, origin, priorPaths, teamId);
    const head = revisionEntries(db, baseline, revision, priorPaths, teamId);
    for (const [key, image] of prior) {
      const delta = current.get(key);
      const team = image.team;
      const file = delta ? { ...delta, before: team } : {
        path: image.path, before: team, after: head.get(image.path) ?? null,
      };
      if (file.before && file.after && file.before.path !== file.after.path && pathKey(file.before.path) === pathKey(file.after.path)) {
        conflicts.push(conflictAt(file, 'The protected writer cannot deliver a rename between aliases of the same platform name.',
          null, 'move', [file.before.path, file.after.path]));
      }
      if (sameTeamImage(file.before, file.after)) current.delete(key);
      else if (delta || !sameTeamImage(original.get(image.path) ?? null, team)) {
        current.set(key, file);
        // An accepted deletion is a physical absence, not a newly owned path.
        if (!file.before && file.after) (knownPaths ??= new Set()).add(key);
      }
    }
  }
  return { entries: [...current.values(), ...aliases], conflicts, knownPaths };
}

type DeliveryCandidates = DeliveryDiff & { rules?: Tree };

export function readDeliveryCandidates(db: Database, baseline: Pick<Baseline, 'rootIdentity' | 'tree'>, teamId: string,
  origin: string, revision: string, paths?: readonly string[]): DeliveryCandidates {
  let { entries, conflicts, knownPaths } = selectDelivery(db, baseline, teamId, origin, revision, paths);
  if (paths && entries.some(file => !file.before || !sameIdentityChange(file) && (file.before.fileId || file.after?.fileId))) {
    // A scoped addition can share a new ancestor with unselected files, and a
    // move can have an ignored destination outside the explicit selector.
    const scoped = new Set(entries.map(file => pathKey(file.path)));
    const all = selectDelivery(db, baseline, teamId, origin, revision);
    entries = components(all.entries).flatMap(group => group.some(file => scoped.has(pathKey(file.path))) ? group : []);
    conflicts = all.conflicts.filter(conflict => conflict.paths.some(path => paths.some(scope => relatedPaths(scope, path))));
    knownPaths = all.knownPaths;
  }
  let rules: Set<string> | undefined;
  for (const file of entries) if (!file.before && file.after && !knownPaths?.has(pathKey(file.path))) {
    (rules ??= new Set()).add('.gitignore');
    for (let dir = parent(pathKey(file.path)); dir; dir = parent(dir)) {
      const rule = `${dir}/.gitignore`;
      if (rules.has(rule)) break;
      rules.add(rule);
    }
  }
  return { entries, conflicts, knownPaths, rules: rules && revisionEntries(db, baseline, revision, rules, teamId) };
}

export function eligibleDeliverySelection(baseline: ProtectedWorktree, candidates: DeliveryCandidates, paths?: readonly string[]): DeliverySelection {
  const { rules, knownPaths } = candidates;
  const worktree = { worktree: baseline.repository.worktree, scope: baseline.repository.scope };
  const entries = !rules ? candidates.entries : !rules.size ? eligibleChanges(candidates.entries, () => undefined, worktree, knownPaths) :
    withContentReader(baseline.root, reader => eligibleChanges(candidates.entries, path => {
      const entry = rules.get(pathKey(path));
      return entry?.object && entry.size < ignoreFileLimit ? reader.read(entry.object, entry.size) : undefined;
    }, worktree, knownPaths));
  let conflicts = candidates.conflicts;
  if (conflicts.length && entries.length !== candidates.entries.length) {
    const eligible = new Set(entries.map(file => file.path));
    conflicts = conflicts.filter(conflict => conflict.paths.some(path => eligible.has(path)));
  }
  if (!paths) return { entries, conflicts };

  // An explicit leaf filtered by the ignore rules cannot select its implied
  // parents, even when those parents still have an unselected eligible child.
  if (conflicts === candidates.conflicts) conflicts = [...conflicts];
  const scopes = entries.length === candidates.entries.length ? paths : paths.filter(scope =>
    entries.some(file => coversPath(scope, file.path)) || !candidates.entries.some(file => coversPath(scope, file.path)));
  const selected = new Set(entries.filter(file => scopes.some(scope => coversPath(scope, file.path))).map(file => pathKey(file.path)));
  const ancestors = new Set<string>();
  for (const path of selected) for (let dir = parent(path); dir && !ancestors.has(dir); dir = parent(dir)) ancestors.add(dir);
  for (const file of entries) {
    const key = pathKey(file.path);
    if (selected.has(key)) continue;
    if (!file.before && directory(file.after)) {
      if (ancestors.has(key)) selected.add(key);
    } else if (scopes.some(scope => relatedPaths(file.path, scope))) {
      conflicts.push(conflictAt(file, 'Select the changed ancestor to deliver this namespace change.'));
    }
  }
  const ends = new Map<string, FileDelta[]>();
  for (const file of entries) for (const id of [file.before?.fileId, file.after?.fileId]) {
    if (!id || sameIdentityChange(file)) continue;
    const rows = ends.get(id) ?? [];
    rows.push(file);
    ends.set(id, rows);
  }
  const result = entries.filter(file => selected.has(pathKey(file.path)));
  for (const file of result) {
    const peers = [file.before?.fileId, file.after?.fileId].flatMap(id => id ? ends.get(id) ?? [] : []);
    if (peers.some(peer => !selected.has(pathKey(peer.path)))) conflicts.push(conflictAt(file,
      'Select both ends of the move before delivering it.', null, 'move', [...new Set(peers.map(peer => peer.path))]));
  }
  return { entries: result, conflicts };
}


/** Group only paths whose namespace or explicit move identity links their effects. */
function components<T extends FileDelta>(entries: readonly T[]): T[][] {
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
  const groups = new Map<string, T[]>();
  for (const file of entries) {
    const key = root(file.path), rows = groups.get(key);
    if (rows) rows.push(file); else groups.set(key, [file]);
  }
  return [...groups.values()];
}

export function independentDeliveryPaths(entries: readonly PendingDeliveryFile[], blocked: (file: FileDelta) => boolean): PendingDeliveryFile[] {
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

const comparisonLimit = 2 * 1024 * 1024;
const lf = 1, crlf = 2, mixed = 3;

function lineEndings(bytes: Buffer) {
  let endings = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 13) {
      if (bytes[++i] !== 10) return mixed;
      endings |= crlf;
    } else if (bytes[i] === 10) endings |= lf;
    if (endings === mixed) break;
  }
  return endings;
}

function isText(bytes: Buffer) {
  return !bytes.includes(0) && isUtf8(bytes);
}

function alignLineEndings(bytes: Buffer, target: number) {
  return Buffer.from(target === crlf ? bytes.toString().replaceAll('\n', '\r\n') : bytes.toString().replaceAll('\r\n', '\n'));
}

/** Reconcile team intent with current physical bytes, preserving any proven checkout style. */
function projectFile(file: FileDelta, disk: TreeEntry, prior: AcceptedImage | undefined, checkout: boolean, objects: ContributionObjects):
  { base: TreeEntry; checkoutStyle?: AcceptedImage['checkoutStyle']; ours?: TreeEntry } | MergeConflict | undefined {
  const { before, after } = file;
  if (!before?.object || !disk.object || after && (!after.object ||
      before.fileId && after.fileId && before.fileId !== after.fileId)) return;
  const anchor = prior?.disk?.object ? prior.disk : undefined;
  if (!after && anchor && diskFingerprint(anchor) !== diskFingerprint(disk)) {
    return conflictAt(file, 'The working file changed since its last accepted physical image.', disk, 'delete-modify');
  }
  if (!checkout && !anchor || Math.max(before.size, after?.size ?? 0, disk.size, anchor?.size ?? 0) > comparisonLimit) return;

  const preimage = objects.read(before);
  const current = disk.object === before.object ? preimage : objects.read(disk);
  const remembered = anchor?.object === before.object ? preimage : anchor?.object === disk.object ? current : anchor && objects.read(anchor);
  const style = lineEndings(current);
  const originalStyle = current === preimage ? style : lineEndings(preimage);
  const anchorStyle = remembered === current ? style : remembered ? lineEndings(remembered) : 0;
  const physicalBase = { ...before, object: disk.object, size: disk.size };
  const knownStyle = prior?.checkoutStyle === 'crlf' ? crlf : prior?.checkoutStyle === 'lf' ? lf : 0;
  const targetStyle = knownStyle || (checkout ? anchor ? anchorStyle : style : 0);
  const normalize = (targetStyle === lf || targetStyle === crlf) && isText(preimage) && isText(current) &&
    (!remembered || isText(remembered));
  const base = normalize && originalStyle && originalStyle !== mixed && originalStyle !== targetStyle ?
    alignLineEndings(preimage, targetStyle) : preimage;
  if (!after) {
    // The user may have supplied extra bytes when this path was accepted.
    // Exact agreement with the last disk receipt alone cannot discard them.
    if (before.mode === disk.mode && disk.mode === (anchor?.mode ?? disk.mode) && base.equals(current)) return { base: physicalBase };
    return conflictAt(file, 'The working file differs from the team preimage to be retired.', disk, 'delete-modify');
  }

  const candidate = disk.object === after.object ? current : objects.read(after);
  const teamStyle = lineEndings(candidate);
  const textCandidate = normalize && isText(candidate);
  if (normalize && (style && style !== targetStyle || originalStyle === mixed || anchorStyle && anchorStyle !== targetStyle ||
      textCandidate && teamStyle === mixed)) {
    return conflictAt(file, 'Cannot preserve the verified working line endings after an incompatible change.', disk, 'ambiguous');
  }
  if (!normalize && style === mixed && isText(current) &&
      ((originalStyle === lf || originalStyle === crlf) && isText(preimage) || (teamStyle === lf || teamStyle === crlf) && isText(candidate))) {
    return conflictAt(file, 'Cannot preserve mixed or unsupported working line endings.', disk, 'ambiguous');
 }
 if (!normalize && (style === lf || style === crlf) && originalStyle && teamStyle && originalStyle !== style &&
     teamStyle !== style && isText(current) && isText(preimage) && isText(candidate)) {
   return conflictAt(file, 'The working line endings differ from the captured physical preimage.', disk, 'ambiguous');
 }
 const ours = textCandidate && teamStyle && teamStyle !== targetStyle ? alignLineEndings(candidate, targetStyle) : candidate;

  // Reconcile directly first. Rebase onto a previous, proven physical image
  // only when it does not absorb any newly proposed part of the team edit.
  let merged = mergeContent(base, ours, current);
  if (merged.conflicts && remembered && !remembered.equals(base) && !remembered.equals(current)) {
    const projected = mergeContent(base, ours, remembered);
    if (!projected.conflicts && !projected.equivalent.length && !projected.bytes.equals(remembered)) {
      merged = mergeContent(remembered, projected.bytes, current);
    }
  }
  if (merged.conflicts) {
    const kind = merged.conflicts[0]!.reason;
    return conflictAt(file, kind === 'overlap' ? 'The changes overlap in the common preimage.' : `No proven text alignment (${kind}).`, disk, kind);
  }
  const object = current.equals(merged.bytes) ? disk.object : candidate.equals(merged.bytes) ? after.object : objects.write(merged.bytes);
  const checkoutStyle = !textCandidate ? undefined : targetStyle === crlf ? 'crlf' : 'lf';
  return { base: physicalBase, ours: { ...after, object, size: merged.bytes.length }, checkoutStyle };
}

export function checkDeliveryDeltaProofs(root: string, proofs: ReadonlyMap<string, DeltaProof>, signal?: AbortSignal, verify = true): void {
  if (!proofs.size) return;
  withContentReader(root, reader => {
    for (const { digest, size, seal } of proofs.values()) {
      signal?.throwIfAborted();
      if (verify) reader.verifyDelta(digest, size, seal, { signal });
      else {
        const source = reader.locate(digest, size);
        if (source.kind !== 'delta' || source.seal !== seal) throw new Error(`Delivery content delta changed: ${digest}`);
      }
    }
  });
}

export async function planDiskDelivery(baseline: ProtectedWorktree & { commitBased: boolean; localOverlay?: string },
  entries: readonly PendingDeliveryFile[], raw: Tree, prior: ReadonlyMap<string, AcceptedImage>,
  startingIdentities: Readonly<Record<string, string | null>>,
  equivalent: (path: string, known: string, actual: string) => boolean, binding: DeltaBinding, signal?: AbortSignal): Promise<DiskSelection> {
  const deltaProofs = new Map<string, DeltaProof>();
  const result: DiskSelection = { files: [], identical: [], accepted: [], identities: Object.create(null), conflicts: [],
    dependencies: Object.create(null), deltaProofs };
  const excluded = realPathBoundary(baseline);
  const groups = components(entries).filter(group => {
    const outside = group.find(file => excluded(file.path));
    if (!outside) return true;
    result.conflicts.push(conflictAt(outside, 'The path is outside the deliverable project tree.',
      null, 'structure', group.map(file => file.path)));
    return false;
  });
  if (!groups.length) return result;
  // Validate selected sources before sampling today's worktree. Equal real
  // bytes cannot replace a missing pinned Git source or an invalid delta.
  const sources = withContentReader(baseline.root, reader => {
    const seen = new Map<string, number>();
    const proofs: { object: string; size: number; oid: string }[] = [];
    const unbound: DeltaProof[] = [];
    function include(entry: TreeEntry | null | undefined) {
      if (!entry?.object || seen.get(entry.object) === entry.size) return;
      const { object: digest, size } = entry;
      seen.set(digest, size);
      signal?.throwIfAborted();
      const source = reader.locate(digest, size);
      const expected = binding.seals?.[digest];
      if (expected !== undefined && (source.kind !== 'delta' || source.seal !== expected)) {
        throw new Error(`Delivery content delta changed: ${digest}`);
      }
      if (source.kind === 'delta') {
        reader.verifyDelta(digest, size, source.seal, { signal });
        const proof = { digest, size, seal: source.seal };
        deltaProofs.set(digest, proof);
        if (!expected) unbound.push(proof);
      } else if (source.kind === 'git') proofs.push({ object: digest, size, oid: source.source.oid });
    }
    for (const group of groups) for (const { path, before, after } of group) {
      include(before);
      include(after);
      include(prior.get(pathKey(path))?.disk);
    }
    return { proofs, unbound };
  });
  if (sources.proofs.length) verifyGitSources(baseline.root, baseline.repository, sources.proofs, signal);
  if (sources.unbound.length) binding.record(sources.unbound);
  const expected: Record<string, string | null> = Object.create(null);
  for (const path of raw.keys()) {
    const previous = prior.get(pathKey(path));
    expected[path] = previous ? previous.identity : startingIdentities[path] ?? null;
  }
  const paths = groups.flatMap(group => group.map(file => file.path));
  let priorGit: Map<string, { object: string; size: number }> | undefined;
  if (baseline.commitBased && sources.proofs.length) {
    const verified = new Map(sources.proofs.map(proof => [proof.object, proof]));
    for (const path of paths) {
      const entry = raw.get(path);
      const proof = entry?.object && verified.get(entry.object);
      if (proof && proof.size === entry.size) (priorGit ??= new Map()).set(path, proof);
    }
  }
  binding.assertAuthority();
  const { images, issues } = await captureRealImages(baseline, knownRealImages(raw, expected), new Set(), { paths, signal,
    ...(baseline.commitBased && { delivery: { assertAuthority: binding.assertAuthority, priorGit } }) });
  binding.assertAuthority();
  checkDeliveryDeltaProofs(baseline.root, deltaProofs, signal, false);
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
    const changes = new Map(group.map(file => [file.path, file]));
    let destinations: Map<string, TreeEntry> | undefined;
    for (const file of group) {
      include(file.path);
      if (baseline.commitBased && !file.before && file.after?.fileId && !directory(file.after)) {
        (destinations ??= new Map()).set(file.after.fileId, file.after);
      }
    }
    if (!baseline.commitBased) {
      const namespace = group.filter(file => directory(file.before) || directory(file.after));
      if (namespace.length) for (const path of images.keys()) if (namespace.some(file => coversPath(file.path, path))) include(path);
    }
    let projected: Map<string, TreeEntry> | undefined;
    let checkoutStyles: Map<string, NonNullable<AcceptedImage['checkoutStyle']>> | undefined;
    let failed = false;
    for (const path of scoped) {
      const image: RealImage | undefined = images.get(path);
      const accepted = prior.get(pathKey(path));
      const delta = changes.get(path);
      const original = raw.get(path);
      let from = (delta ? delta.before : accepted ? accepted.team : original) ?? null;
      const source = accepted?.retirement ? accepted.disk : null;
      const retained = source && accepted?.identity ? { identity: accepted.identity, fingerprint: diskFingerprint(source) } : undefined;
      const retirement = retained ?? delta?.retirement;
      const expectedId = retirement?.identity ?? (accepted ? accepted.identity : startingIdentities[path]);
      result.identities[path] = image?.identity ?? null;
      if (retirement && delta) {
        if (image?.entry && (retirement.identity !== image.identity || retirement.fingerprint !== diskFingerprint(image.entry))) {
          result.conflicts.push(conflictAt(delta, 'The move source changed after the destination was written.',
            image.entry, retirement.identity === image.identity ? 'delete-modify' : 'identity', group.map(file => file.path)));
          failed = true;
          break;
        }
        if (source && from) from = { ...from, mode: source.mode, object: source.object, size: source.size };
      }
      if (from) { base.set(path, from); ours.set(path, from); }
      if (image?.entry) {
        // A commit entry supplies an exact-path preimage, not a physical ID.
        // After acceptance, only the prior receipt can establish continuity.
        const initial = baseline.commitBased && !accepted && !retirement && from && directory(from) === directory(image.entry);
        const continuous = from && (initial || expectedId && image.identity && equivalent(path, expectedId, image.identity)) ? from : null;
       const identity = continuous ? continuous.fileId : `disk:${image.identity}:${path}`;
       theirs.set(path, { ...image.entry, ...(identity && { fileId: identity }) });
       if (baseline.commitBased && continuous && delta && (!retirement || delta.after)) {
         const moved = !delta.after && continuous.fileId ? destinations?.get(continuous.fileId) : undefined;
         const checkout = !!original?.object && path !== baseline.localOverlay;
         const projection = delta.after || moved || group.length === 1 ?
           projectFile({ path, before: continuous, after: moved ?? delta.after }, image.entry, accepted, checkout, objects) : undefined;
          if (projection && 'kind' in projection) {
            result.conflicts.push({ ...projection, paths: group.map(file => file.path) });
            failed = true;
            break;
          }
          if (projection) {
            base.set(path, projection.base);
            if (projection.ours) {
              (projected ??= new Map()).set(projection.ours.path, projection.ours);
              if (projection.checkoutStyle) (checkoutStyles ??= new Map()).set(projection.ours.path, projection.checkoutStyle);
            }
          }
        }
      }
    }
    if (failed) continue;
    for (const file of group) applyImage(ours, file.path, projected?.get(file.path) ?? file.after);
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
      const checkoutStyle = checkoutStyles?.get(file.path) ??
        (file.before && file.after && file.before.fileId === file.after.fileId && file.before.object === file.after.object ?
          prior.get(pathKey(file.path))?.checkoutStyle : undefined);
      result.accepted.push({ path: file.path, team: file.after, disk: after, identity: images.get(file.path)?.identity ?? null,
        ...(checkoutStyle && { checkoutStyle }) });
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
