import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { CaptureAuthority } from '../baseline/baseline-capture.ts';
import { executableMode, fileMode } from '../baseline/baseline-files.ts';
import { digest, directoryIdentity, git, headEntries, identity, stat, worktreeBoundary,
  type GitRepository, type RepositoryState } from '../baseline/baseline-git.ts';
import type { Baseline } from '../baseline/baseline.ts';
import type { Board } from '../planning/model.ts';
import { blobLimit, checkedContentPaths } from './content-object-files.ts';
import { controlGoal, controlLocation, readControlBoard, type ControlGoal } from './control-db.ts';
import type { GitBlobSource } from './git-blob-sources.ts';
import { assertObjectSchema } from './object-schema.ts';
import type { WorkspaceState } from './workspace-store.ts';

type Protection = {
  id: string; goal_id: string; root_identity: string; common_dir: string; common_identity: string;
  object_format: 'sha1' | 'sha256'; oid: string; phase: 'pending' | 'accepted' | 'discarding' | 'removed';
};

export const gitProtectionSchema = `CREATE TABLE IF NOT EXISTS workspace_git_protections (
  id TEXT PRIMARY KEY NOT NULL, goal_id TEXT NOT NULL UNIQUE, root_identity TEXT NOT NULL,
  common_dir TEXT NOT NULL, common_identity TEXT NOT NULL, object_format TEXT NOT NULL CHECK(object_format IN ('sha1','sha256')),
  oid TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('pending','accepted','discarding','removed')),
  CHECK(length(oid)=CASE object_format WHEN 'sha1' THEN 40 ELSE 64 END AND oid NOT GLOB '*[^0-9a-f]*')
)`;

function protection(db: Database, goalId: string) {
  return db.query<Protection, [string]>('SELECT * FROM workspace_git_protections WHERE goal_id=?').get(goalId);
}

function belongsTo(row: Protection, repository: GitRepository, rootIdentity: string) {
  return row.root_identity === rootIdentity && row.common_dir === repository.commonDir &&
    row.common_identity === repository.commonIdentity && row.object_format === repository.objectFormat;
}

// Derive the only name this reservation can own. Never take a ref path from storage.
function privateRef(row: Protection) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(row.id) ||
      !(row.object_format === 'sha1' ? /^[a-f0-9]{40}$/ : /^[a-f0-9]{64}$/).test(row.oid)) {
    throw new Error('Invalid Git baseline protection identity.');
  }
  const project = digest(JSON.stringify([row.root_identity, row.common_identity, row.goal_id]));
  return `refs/omp-conductor/baselines/${project}/${row.id}`;
}

function checkRefLayout(row: Protection) {
  const dir = row.common_dir;
  if (directoryIdentity(dir) !== row.common_identity || stat(join(dir, 'commondir'))) {
    throw new Error(`Git baseline common directory identity changed: ${dir}`);
  }
  const ref = privateRef(row);
  let parent = dir;
  for (const segment of ref.split('/').slice(0, -1)) {
    parent = join(parent, segment);
    const info = stat(parent);
    if (!info) break;
    if (!info.isDirectory()) throw new Error(`Unsafe Git baseline reference directory: ${parent}`);
  }
  const reftable = stat(join(dir, 'reftable'));
  if (reftable && !reftable.isDirectory()) throw new Error('Unsafe Git baseline reftable directory.');
  for (const name of [ref, 'packed-refs', 'reftable/tables.list']) {
    const info = stat(join(dir, name));
    if (info && !info.isFile()) throw new Error(`Unsafe Git baseline reference: ${name}`);
  }
}

function refCommand(row: Protection, ...args: string[]) {
  checkRefLayout(row);
  const dir = row.common_dir;
  return git(dir, [`--git-dir=${dir}`, '-c', 'core.hooksPath=/dev/null', '-c', 'core.logAllRefUpdates=false', ...args]);
}

function present(row: Protection) {
  const ref = privateRef(row);
  const exists = refCommand(row, 'show-ref', '--exists', ref);
  if (exists.code === 2) return false;
  exists.check();
  const symbolic = refCommand(row, 'symbolic-ref', '-q', '--no-recurse', ref);
  if (symbolic.code !== 1 || refCommand(row, 'show-ref', '--verify', '--hash', ref).text() !== row.oid) {
    throw new Error(`Git baseline protection ${ref} changed; expected ${row.oid}. Refusing to replace or delete it.`);
  }
  return true;
}

function create(row: Protection) {
  refCommand(row, 'update-ref', '--no-deref', privateRef(row), row.oid, '0'.repeat(row.oid.length)).check();
}

function release(row: Protection) {
  if (present(row)) refCommand(row, 'update-ref', '--no-deref', '-d', privateRef(row), row.oid).check();
}

function stamp(row: Protection) {
  return JSON.stringify([privateRef(row), 'packed-refs', 'reftable/tables.list'].map(name => {
    const info = stat(join(row.common_dir, name));
    return info && [identity(info), String(info.size), String(info.mtimeNs), String(info.ctimeNs)];
  }));
}

/** Publish intent before touching Git. A crash on either side of update-ref is recoverable from this row. */
export function protectGitCapture(db: Database, authority: CaptureAuthority, state: RepositoryState, assertAuthority: () => void) {
  if (db.inTransaction) throw new Error('Git baseline protection requires a committed capture reservation.');
  if (state.root !== authority.root || state.rootIdentity !== authority.rootIdentity) throw new Error('Baseline capture root changed.');
  if (state.kind !== 'existing') return;
  const { repository, head } = state;
  const row: Protection = { id: authority.id, goal_id: authority.goalId, root_identity: state.rootIdentity,
    common_dir: repository.commonDir, common_identity: repository.commonIdentity, object_format: repository.objectFormat,
    oid: head, phase: 'pending' };
  assertAuthority();
  if (present(row)) throw new Error(`Git baseline protection already exists: ${privateRef(row)}`);
  db.transaction(() => {
    assertAuthority();
    const reserved = db.query(`INSERT INTO workspace_git_protections (id,goal_id,root_identity,common_dir,common_identity,object_format,oid,phase)
      SELECT id,goal_id,?,?,?,?,?,'pending' FROM workspace_baseline_captures
      WHERE id=? AND goal_id=? AND authority=? AND metadata IS NULL`).run(row.root_identity, row.common_dir,
        row.common_identity, row.object_format, row.oid, row.id, row.goal_id, JSON.stringify(authority));
    if (reserved.changes !== 1) throw new Error('Git baseline capture reservation changed before protection.');
  }).immediate();
  assertAuthority();
  create(row);
  assertAuthority();
}

/** Verify Git outside the writer lock, then bind the exact intent in the baseline acceptance transaction. */
export function prepareGitAcceptance(db: Database, authority: CaptureAuthority, baseline: Pick<Baseline, 'repository' | 'head' | 'rootIdentity'>) {
  if (db.inTransaction) throw new Error('Git baseline acceptance requires its own transaction.');
  const row = protection(db, authority.goalId);
  if (!row && baseline.head === null) return;
  if (!row || row.id !== authority.id || row.phase !== 'pending' || row.oid !== baseline.head ||
      !belongsTo(row, baseline.repository, baseline.rootIdentity)) throw new Error('Missing or mismatched Git baseline protection intent.');
  const before = stamp(row);
  if (!present(row)) throw new Error(`Git baseline protection is missing: ${privateRef(row)}`);
  return (ws: WorkspaceState) => {
    if (stamp(row) !== before || !isDeepStrictEqual(row, protection(db, ws.goalId))) {
      throw new Error('Git baseline protection changed before acceptance.');
    }
    db.run("UPDATE workspace_git_protections SET phase='accepted' WHERE id=?", [row.id]);
    ws.gitProtection = row.id;
  };
}

/** The retiring phase fences acceptance even if a stopped cleaner must be retried. */
export function discardGitProtection(db: Database, goalId: string, id: string, checkOwner: () => void) {
  if (db.inTransaction) throw new Error('Git protection retirement requires a committed reservation.');
  const row = db.transaction(() => {
    checkOwner();
    const pending = protection(db, goalId);
    if (!pending || pending.id !== id) return;
    if (pending.phase !== 'pending' && pending.phase !== 'discarding' ||
        db.query('SELECT 1 FROM workspace_baselines WHERE goal_id=?').get(goalId)) {
      throw new Error('Cannot discard a retained Git baseline.');
    }
    const capture = db.query<{ root: string }, [string, string]>(
      "SELECT json_extract(authority,'$.root') AS root FROM workspace_baseline_captures WHERE id=? AND goal_id=?").get(id, goalId);
    if (!capture?.root) throw new Error('Cannot establish the retiring Git capture root.');
    db.run("UPDATE workspace_git_protections SET phase='discarding' WHERE id=?", [id]);
    return { ...pending, root: capture.root };
  }).immediate();
  if (!row) return;
  if (hasDeltaDependency(row.root, row, true)) throw new Error('An unaccepted Git baseline protection has a durable delta dependency.');
  checkOwner();
  release(row);
  db.transaction(() => {
    checkOwner();
    db.run("DELETE FROM workspace_git_protections WHERE id=? AND goal_id=? AND phase='discarding'", [id, goalId]);
  }).immediate();
}

function verifyObject(row: Protection, kind: 'commit' | 'tree', oid: string) {
  const bytes = refCommand(row, 'cat-file', kind, oid).check();
  const hash = createHash(row.object_format).update(`${kind} ${bytes.length}\0`).update(bytes).digest('hex');
  if (hash !== oid) throw new Error(`Corrupt Git baseline ${kind} ${oid}.`);
  return bytes;
}

function pinnedTree(row: Protection): string {
  const commit = verifyObject(row, 'commit', row.oid);
  const header = commit.toString('latin1', 0, row.oid.length + 6);
  const tree = header.slice(5, -1);
  if (header !== `tree ${tree}\n` || tree.length !== row.oid.length || !/^[a-f0-9]+$/.test(tree)) {
    throw new Error(`Invalid Git tree for retained commit ${row.oid}.`);
  }
  verifyObject(row, 'tree', tree);
  return tree;
}

function checkedPinStamp(row: Protection, expected?: string): string {
  checkRefLayout(row);
  const before = stamp(row);
  if (before === expected) return before;
  if (!present(row)) throw new Error(`Git baseline protection is missing: ${privateRef(row)}`);
  if (stamp(row) !== before) throw new Error('Git baseline protection changed during source verification.');
  return before;
}

function readGitControl<T>(root: string, rootIdentity: string, visit: (db: Database) => T): T {
  if (!isAbsolute(root)) throw new Error('Git protection requires an absolute project root.');
  const omp = join(root, '.omp'), directory = join(omp, 'conductor');
  const parents = [root, omp, directory].map(path => [path, directoryIdentity(path)] as const);
  const file = join(directory, 'state.db');
  function check() {
    for (const [path, expected] of parents) if (directoryIdentity(path) !== expected) {
      throw new Error(`Git protection control directory changed: ${path}`);
    }
    const info = stat(file);
    if (!info?.isFile() || !info.ino || info.nlink !== 1n || parents[0]![1] !== rootIdentity) {
      throw new Error('Missing or mismatched Git protection control database.');
    }
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const sidecar = stat(file + suffix);
      if (sidecar && (!sidecar.isFile() || sidecar.nlink !== 1n)) throw new Error(`Unsafe Git protection control file: ${file + suffix}`);
    }
    return identity(info);
  }
  // Keep a handle-derived Windows volume path instead of resolving it through a drive alias.
  const before = check();
  using db = new Database(file, { readonly: true, strict: true });
  db.exec('PRAGMA busy_timeout=5000');
  const result = db.transaction(() => visit(db)).deferred();
  if (check() !== before) throw new Error('Git protection control database changed during source verification.');
  return result;
}

function acceptedGitOwner(db: Database, row: Protection, baselineTree?: string) {
  const record = controlGoal(db, row.goal_id);
  const workspace = record && readControlBoard(record).workspace;
  const fixed = db.query<{ head: string | null }, [string]>(`SELECT COALESCE(json_extract(r.summary,'$.head'),
      CASE WHEN json_valid(b.payload) THEN json_extract(b.payload,'$.head') END) AS head
    FROM workspace_baselines b LEFT JOIN workspace_baseline_reviews r ON r.goal_id=b.goal_id AND r.kind='baseline'
    WHERE b.goal_id=?`).get(row.goal_id);
  if (!workspace?.repository || workspace.gitProtection !== row.id || !workspace.baselineId ||
      (baselineTree !== undefined && workspace.baselineId !== baselineTree) || !belongsTo(row, workspace.repository, workspace.rootIdentity) ||
      fixed?.head !== row.oid) {
    throw new Error('Git protection does not own an accepted workspace baseline.');
  }
  return { root: workspace.root, repository: workspace.repository };
}

function removedGitArchive(db: Database, row: Protection): Board {
  const record = db.query<ControlGoal, [string]>(`SELECT id,goal_format AS format,snapshot FROM goals
    WHERE json_extract(snapshot,'$.board.workspaceRemoved.goalId')=?`).get(row.goal_id);
  const archive = record && readControlBoard(record);
  const removed = archive?.workspaceRemoved;
  if (!archive || !removed?.anchor || removed.gitProtection !== row.id ||
      !belongsTo(row, removed.anchor.repository, removed.anchor.rootIdentity) ||
      db.query('SELECT 1 FROM workspace_baselines WHERE goal_id=?').get(row.goal_id)) {
    throw new Error('Cannot verify removed Git baseline ownership.');
  }
  return archive;
}

let lastMembers: { key: string; objectsStamp: string; tree: string; blobs: Set<string> } | undefined;

function pinnedMembers(root: string, row: Protection, repository: GitRepository) {
  const objects = join(row.common_dir, 'objects');
  const key = JSON.stringify([row.root_identity, row.common_dir, row.common_identity, directoryIdentity(objects), row.object_format,
    row.oid, repository.scope, repository.gitDir, repository.indexPath]);
  const objectPath = (oid: string) => join(objects, oid.slice(0, 2), oid.slice(2));
  const objectsStamp = (tree: string) => JSON.stringify([join(objects, 'pack'), objectPath(row.oid), objectPath(tree)].map(path => {
    const info = stat(path);
    return info && [identity(info), String(info.size), String(info.mtimeNs), String(info.ctimeNs)];
  }));
  if (lastMembers?.key === key && objectsStamp(lastMembers.tree) === lastMembers.objectsStamp) return lastMembers;
  const tree = pinnedTree(row);
  const before = objectsStamp(tree);
  const internal = worktreeBoundary(root, repository.gitDir, row.common_dir, repository.indexPath);
  const blobs = new Set<string>();
  for (const entry of headEntries({ ...repository, gitDir: row.common_dir, worktree: root }, tree)) {
    if ((entry.mode === fileMode || entry.mode === executableMode) && !internal(entry.path)) blobs.add(entry.oid);
  }
  if (objectsStamp(tree) !== before) throw new Error(`Git baseline objects changed while verifying commit ${row.oid}.`);
  return lastMembers = { key, objectsStamp: before, tree, blobs };
}

export type GitDeltaGrant = { pin: string; commit: string; blobs: readonly string[] };

/** The caller holds the starting provider registration and checks its lease again before sending hello. */
export function prepareGitDeltaGrant(baseline: Baseline, goalId: string, pin: string | undefined): GitDeltaGrant | undefined {
  if (pin === undefined) return;
  const { root, rootIdentity, repository, head, headTree } = baseline;
  const row = readGitControl(root, rootIdentity, db => {
    const accepted = protection(db, goalId);
    if (!head || !baseline.gitBaseline || !accepted || accepted.id !== pin || accepted.phase !== 'accepted' ||
        accepted.oid !== head || !belongsTo(accepted, repository, rootIdentity)) {
      throw new Error('Missing or mismatched accepted Git delta grant.');
    }
    const owner = acceptedGitOwner(db, accepted, baseline.tree);
    if (owner.root !== root || !isDeepStrictEqual(owner.repository, repository)) {
      throw new Error('The Git delta grant does not match the accepted workspace.');
    }
    return accepted;
  });
  const before = checkedPinStamp(row);
  const blobs = new Set<string>();
  for (const entry of headTree.entries) if (entry.size > blobLimit) blobs.add(entry.oid);
  if (!blobs.size) return;
  const members = pinnedMembers(root, row, repository);
  if (headTree.tree !== members.tree) throw new Error('Git delta grant has a mismatched accepted tree.');
  for (const oid of blobs) if (!members.blobs.has(oid)) {
    throw new Error('Git delta grant contains a blob outside the accepted commit.');
  }
  checkedPinStamp(row, before);
  return { pin: row.id, commit: row.oid, blobs: [...blobs].sort() };
}

/** Reading an existing D1 may use the exact still-pinned commit of a removed team, never a pending capture. */
export function verifyGitDeltaProtection(root: string, rootIdentity: string,
  { oid, common_dir, common_identity, object_format }: GitBlobSource, pin: string, commit: string): () => void {
  function binding() {
    const fixed = readGitControl(root, rootIdentity, db => {
      const row = db.query<Protection, [string]>('SELECT * FROM workspace_git_protections WHERE id=?').get(pin);
      if (!row || (row.phase !== 'accepted' && row.phase !== 'removed') || row.oid !== commit || row.root_identity !== rootIdentity ||
          row.common_dir !== common_dir || row.common_identity !== common_identity || row.object_format !== object_format) {
        throw new Error(`Missing or mismatched Git delta protection ${pin}.`);
      }
      const owner = row.phase === 'accepted' ? acceptedGitOwner(db, row)
        : removedGitArchive(db, row).workspaceRemoved!.anchor!;
      return { row, owner };
    });
    if (directoryIdentity(fixed.owner.root) !== rootIdentity) {
      throw new Error(`Git delta protection ${pin} no longer owns the project directory.`);
    }
    return fixed;
  }
  function verifyMember({ row, owner }: { row: Protection; owner: Pick<Baseline, 'root' | 'repository'> }, previous?: string) {
    const before = checkedPinStamp(row, previous);
    if (!pinnedMembers(owner.root, row, owner.repository).blobs.has(oid)) {
      throw new Error(`Git delta blob ${oid} is outside protected commit ${commit}.`);
    }
    return checkedPinStamp(row, before);
  }
  const fixed = binding();
  const verified = verifyMember(fixed);
  return () => {
    const current = binding();
    if (current.row.goal_id !== fixed.row.goal_id || current.owner.root !== fixed.owner.root ||
        !isDeepStrictEqual(current.owner.repository, fixed.owner.repository)) {
      throw new Error(`Git delta protection ${pin} changed during source verification.`);
    }
    verifyMember(current, verified);
  };
}

function hasDeltaDependency(root: string, row: Protection, allowMissing = false): boolean {
  if (directoryIdentity(root) !== row.root_identity) throw new Error('Git baseline protection root identity changed.');
  if (allowMissing && !stat(join(controlLocation(root).directory, 'objects.db'))) return false;
  const paths = checkedContentPaths(root);
  if (paths.rootIdentity !== row.root_identity) throw new Error('Git baseline protection catalog root changed.');
  paths.check();
  using db = new Database(paths.file, { readonly: true, strict: true });
  db.exec('PRAGMA busy_timeout=5000');
  assertObjectSchema(db, root);
  const required = !!db.query('SELECT 1 FROM content_deltas WHERE git_pin=? LIMIT 1').get(row.id);
  paths.check();
  return required;
}

/** Resume never resolves HEAD. Only a missing pin can be recreated, and only at its original, verified commit. */
export function verifyBaselineGit(db: Database, ws: WorkspaceState, baseline: Baseline, verifySources: () => void, checkOwner: () => void) {
  if (!baseline.gitBaseline) {
    if (ws.gitProtection) throw new Error('Missing Git baseline source descriptor.');
    return;
  }
  if (db.inTransaction) throw new Error('Git source verification cannot run inside a control transaction.');
  const row = protection(db, ws.goalId);
  const { repository, root, rootIdentity, head, headTree } = baseline;
  if (baseline.tree !== ws.baselineId || root !== ws.root || rootIdentity !== ws.rootIdentity ||
      !isDeepStrictEqual(repository, ws.repository) || (head === null ? row || ws.gitProtection || headTree.tree !== null :
        !row || row.phase !== 'accepted' || row.id !== ws.gitProtection || row.oid !== head || !belongsTo(row, repository, rootIdentity))) {
    throw new Error('Git baseline source identity or protection record does not match the accepted workspace.');
  }
  if (row) {
    checkOwner();
    if (pinnedTree(row) !== headTree.tree) throw new Error(`Invalid Git tree for retained commit ${row.oid}.`);
  }
  verifySources();
  checkOwner();
  if (row && !present(row)) {
    checkOwner();
    create(row);
  }
  checkOwner();
}

/** Authorize retirement atomically with team removal, never with a cleanup preview. */
export function markGitProtectionRemoved(db: Database, ws: WorkspaceState) {
  if (!ws.gitProtection || !ws.nativeScope) return;
  const row = protection(db, ws.goalId);
  const review = db.query<{ head: string }, [string]>(`SELECT json_extract(summary,'$.head') AS head
    FROM workspace_baseline_reviews WHERE goal_id=? AND kind='baseline'`).get(ws.goalId);
  if (!row || row.id !== ws.gitProtection || row.phase !== 'accepted' || row.oid !== review?.head ||
      !ws.repository || !belongsTo(row, ws.repository, ws.rootIdentity)) {
    throw new Error('Cannot establish ownership of the Git baseline reference.');
  }
  db.run("UPDATE workspace_git_protections SET phase='removed' WHERE id=?", [row.id]);
}

/** A committed archive is the durable cleanup authority, including after an interrupted Git deletion. */
export function releaseRemovedGitProtection(db: Database, root: string, goalId: string, requiresGit: (archive: Board) => boolean) {
  if (db.inTransaction) throw new Error('Git protection retirement requires a committed archive.');
  const row = protection(db, goalId);
  if (!row || row.phase !== 'removed') return;
  if (directoryIdentity(root) !== row.root_identity) throw new Error('Git baseline protection root identity changed.');
  const archive = removedGitArchive(db, row);
  const removed = archive.workspaceRemoved!;
  if (removed.anchor!.root !== root) throw new Error('Cannot verify removed Git baseline root ownership.');
  if (removed.checkpoints) return;
  // Removal stops the provider and closes fresh grants. An inherited insert must
  // still find its parent descriptor in its write transaction. Only exclusive
  // collection can remove the last descriptor, so a zero count cannot grow here.
  if (hasDeltaDependency(root, row) || requiresGit(archive)) {
    if (!present(row)) throw new Error(`Retained content requires missing Git protection ${privateRef(row)}.`);
    return;
  }
  release(row);
  db.run("DELETE FROM workspace_git_protections WHERE id=? AND goal_id=? AND phase='removed'", [row.id, goalId]);
}
