import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { directoryMode } from '../baseline/baseline-files.ts';
import { pathKey, type TreeEntry } from '../collaboration/contribution-replay.ts';
import type { Board } from '../planning/model.ts';
import { processIdentity, processStopped } from './process-identity.ts';

export type RealIndexObservation = {
  path: string; entry: TreeEntry | null; identity: string | null; mtimeNs?: string; ctimeNs?: string; issue?: string;
};
export type RealIndexRow = RealIndexObservation & { sequence: number; directoryVersion: number; parentVersion: number };

export type RealIndexCatalogue = { controlParent?: { path: string; identity: string }; opaque?: boolean; opaqueDirectories?: boolean };

type RealIndexRef = {
  batch: string; rootIdentity: string; sequence: number; floor: number; full: boolean; realRevision: string | null; identitySequence: number;
  clean?: boolean;
  visible?: true;
  controlParent?: RealIndexCatalogue['controlParent'];
};

declare module './workspace-store.ts' {
  interface WorkspaceState { realIndex?: RealIndexRef }
}

type Marker = {
  goal_id: string; root_identity: string; sequence: number; base_sequence: number; floor: number; full: number;
  run_epoch: number; owner_pid: number; owner_identity: string; state: number; digest: string | null;
};
type PathRow = {
  raw_path: string; path_key: string; parent_key: string; mode: number | null; size: number | null; object: string | null;
  identity: string | null; mtime_ns: string | null; ctime_ns: string | null; issue: string | null; verified: number;
  file_id: string | null; base_file_id: string | null; revision: string | null;
};

type Scope = [goal: string, root: string, floor: number, through: number];
const chunk = 256;
const chunkBytes = 4 * 1024 * 1024;
export const realIndexTables = ['workspace_real_index_batches', 'workspace_real_index_paths', 'workspace_real_index_dirs'] as const;

function ensureIndex(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_real_index_batches (
    batch TEXT PRIMARY KEY, goal_id TEXT NOT NULL, root_identity TEXT NOT NULL, sequence INTEGER NOT NULL,
    base_sequence INTEGER NOT NULL, floor INTEGER NOT NULL, full INTEGER NOT NULL,
    run_epoch INTEGER NOT NULL, owner_pid INTEGER NOT NULL, owner_identity TEXT NOT NULL, state INTEGER NOT NULL, digest TEXT
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS workspace_real_index_unsettled ON workspace_real_index_batches(state) WHERE state<2;
  CREATE UNIQUE INDEX IF NOT EXISTS workspace_real_index_confirmed ON workspace_real_index_batches(goal_id,root_identity,sequence DESC) WHERE state=2;
  CREATE TABLE IF NOT EXISTS workspace_real_index_paths (
    goal_id TEXT NOT NULL, root_identity TEXT NOT NULL, parent_key TEXT NOT NULL, name_key TEXT NOT NULL,
    sequence INTEGER NOT NULL, batch TEXT NOT NULL, path_key TEXT NOT NULL, raw_path TEXT NOT NULL,
    mode INTEGER, size INTEGER, object TEXT, identity TEXT, mtime_ns TEXT, ctime_ns TEXT, issue TEXT, verified INTEGER NOT NULL,
    file_id TEXT, base_file_id TEXT, revision TEXT,
    PRIMARY KEY(goal_id,root_identity,parent_key,name_key,sequence DESC,batch)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS workspace_real_index_subtree ON workspace_real_index_paths(goal_id,root_identity,path_key,sequence DESC,batch);
  CREATE INDEX IF NOT EXISTS workspace_real_index_identity ON workspace_real_index_paths(goal_id,root_identity,identity,sequence DESC) WHERE identity IS NOT NULL;
  CREATE INDEX IF NOT EXISTS workspace_real_index_directory ON workspace_real_index_paths(goal_id,root_identity,sequence DESC) WHERE mode=${directoryMode};
  CREATE INDEX IF NOT EXISTS workspace_real_index_path_owner ON workspace_real_index_paths(batch);
  CREATE INDEX IF NOT EXISTS workspace_real_index_issues ON workspace_real_index_paths(batch) WHERE issue IS NOT NULL;
  CREATE TABLE IF NOT EXISTS workspace_real_index_dirs (
    goal_id TEXT NOT NULL, root_identity TEXT NOT NULL, path_key TEXT NOT NULL, sequence INTEGER NOT NULL,
    batch TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(goal_id,root_identity,path_key,sequence DESC,batch)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS workspace_real_index_dir_owner ON workspace_real_index_dirs(batch);`);
}

const encode = (path: string) => JSON.stringify(path);
const key = (path: string) => encode(pathKey(path));
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const name = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const realRevision = (board: Board) => board.workspace?.realRev ?? board.workspace?.baselineId ?? null;
const identitySequence = (board: Board) => board.workspace?.inputHistory?.identitySequence ?? 0;

function reference(board: Board): RealIndexRef | undefined {
  const ws = board.workspace;
  const ref = ws?.realIndex;
  return ws && ref && ref.rootIdentity === ws.rootIdentity && ref.realRevision === realRevision(board) &&
    ref.identitySequence === identitySequence(board) ? ref : undefined;
}

export function realIndexCoverage(board: Board, db?: Database): boolean {
  return reference(board)?.full === true && (db === undefined || scopeFor(db, board) !== undefined);
}

/** A partial scan cannot certify coverage of issues left outside its ranges. */
export function realIndexDiscoveryCoverage(db: Database, board: Board): boolean {
  return reference(board)?.clean === true && realIndexCoverage(board, db);
}

function scopeFor(db: Database, board: Board): Scope | undefined {
  const ref = reference(board);
  if (!ref || !hasIndex(db)) return;
  const goal = board.workspace!.goalId;
  const published = marker(db, ref.batch);
  if (published?.state === 2 && published.goal_id === goal && published.root_identity === ref.rootIdentity &&
      published.sequence === ref.sequence && published.floor === ref.floor && published.full === Number(ref.full)) {
    return [goal, ref.rootIdentity, ref.floor, ref.sequence];
  }
}

const active = `JOIN workspace_real_index_batches b ON b.batch=r.batch AND b.state=2`;
const newest = `AND r.sequence=(SELECT x.sequence FROM workspace_real_index_paths x
  JOIN workspace_real_index_batches xb ON xb.batch=x.batch AND xb.state=2
  WHERE x.goal_id=r.goal_id AND x.root_identity=r.root_identity AND x.parent_key=r.parent_key AND x.name_key=r.name_key
    AND x.sequence BETWEEN ?3 AND ?4 ORDER BY x.sequence DESC LIMIT 1)`;
const range = 'r.goal_id=?1 AND r.root_identity=?2 AND r.sequence BETWEEN ?3 AND ?4';
const columns = 'r.raw_path,r.path_key,r.parent_key,r.mode,r.size,r.object,r.identity,r.mtime_ns,r.ctime_ns,r.issue,r.verified,r.file_id,r.base_file_id,r.revision';

function exact(db: Database, scope: Scope, path: string): PathRow | null {
  return db.query<PathRow, [...Scope, string, string]>(`SELECT ${columns} FROM workspace_real_index_paths r ${active}
    WHERE ${range} AND r.parent_key=?5 AND r.name_key=?6 ORDER BY r.sequence DESC LIMIT 1`)
    .get(...scope, key(parent(path)), key(name(path)));
}

function directoryVersion(db: Database, scope: Scope, directoryKey: string): number {
  return db.query<{ version: number }, [...Scope, string]>(`SELECT r.version FROM workspace_real_index_dirs r ${active}
    WHERE ${range} AND r.path_key=?5 ORDER BY r.sequence DESC LIMIT 1`).get(...scope, directoryKey)?.version ?? 0;
}

function project(db: Database, scope: Scope) {
  // Direct children usually share a parent; do not retain an index of all the
  // directories encountered by a streaming subtree or full-tree walk.
  let parentKey: string | undefined, parentVersion = 0;
  let previousDirectory: string | undefined, previousVersion = 0;
  return (row: PathRow): RealIndexRow => {
    const path = JSON.parse(row.raw_path) as string;
    if (row.parent_key !== parentKey) {
      parentKey = row.parent_key;
      parentVersion = parentKey === previousDirectory ? previousVersion : directoryVersion(db, scope, parentKey);
    }
    const version = row.mode !== directoryMode ? 0 : row.path_key === parentKey ? parentVersion :
      directoryVersion(db, scope, row.path_key);
    if (row.mode === directoryMode) {
      previousDirectory = row.path_key;
      previousVersion = version;
    }
    return { path, entry: entryOf(row, path), identity: row.identity, mtimeNs: row.mtime_ns ?? undefined,
      ctimeNs: row.ctime_ns ?? undefined, issue: row.issue ?? undefined, sequence: row.verified, directoryVersion: version, parentVersion };
  };
}

function entryOf(row: PathRow, path: string): TreeEntry | null {
  return row.mode === null ? null : { path, mode: row.mode, size: row.size!, object: row.object,
    ...(row.file_id !== null && { fileId: row.file_id }), ...(row.base_file_id !== null && { baseFileId: row.base_file_id }),
    ...(row.revision !== null && { revision: row.revision }) };
}

function indexedRows(db: Database, scope: Scope): Iterable<PathRow> {
  return db.query<PathRow, Scope>(`SELECT ${columns} FROM workspace_real_index_paths r ${active}
    WHERE ${range} ${newest} ORDER BY r.path_key`).iterate(...scope);
}

/** Stream one fixed real-index sequence; callers needing random lookup can build their own single index. */
export function* realIndexRows(db: Database, board: Board): IterableIterator<RealIndexRow> {
  const scope = scopeFor(db, board);
  if (!scope) return;
  const decode = project(db, scope);
  for (const row of indexedRows(db, scope)) yield decode(row);
}

export function realIndexPaths(db: Database, board: Board, paths: Iterable<string>, { subtrees = false } = {}): RealIndexRow[] {
  const scope = scopeFor(db, board);
  if (!scope) return [];
  const result: RealIndexRow[] = [];
  const decode = project(db, scope);
  const keys = new Set<string>();
  for (const path of paths) keys.add(pathKey(path));
  if (!subtrees) {
    for (const path of keys) {
      const row = exact(db, scope, path);
      if (row) result.push(decode(row));
    }
    return result;
  }
  if (keys.has('')) {
    for (const row of indexedRows(db, scope)) result.push(decode(row));
    return result;
  }
  const subtree = db.query<PathRow, [...Scope, string, string]>(`SELECT ${columns} FROM workspace_real_index_paths r ${active}
    WHERE ${range} AND r.path_key>=?5 AND r.path_key<?6 ${newest} ORDER BY r.path_key`);
  for (const path of [...keys].sort()) {
    let ancestor = parent(path);
    while (ancestor && !keys.has(ancestor)) ancestor = parent(ancestor);
    if (ancestor) continue;
    const row = exact(db, scope, path);
    if (row) result.push(decode(row));
    // JSON preserves raw JS names (including lone surrogates). '/' and '0' bound the exact descendant prefix.
    const prefix = encode(path).slice(0, -1);
    for (const child of subtree.iterate(...scope, `${prefix}/`, `${prefix}0`)) result.push(decode(child));
  }
  return result;
}

export function realIndexChildren(db: Database, board: Board, directory: string): RealIndexRow[] {
  const scope = scopeFor(db, board);
  if (!scope) return [];
  const rows = db.query<PathRow, [...Scope, string]>(`SELECT ${columns} FROM workspace_real_index_paths r ${active}
    WHERE ${range} AND r.parent_key=?5 AND r.name_key<>'""' ${newest} ORDER BY r.name_key`).iterate(...scope, key(directory));
  const result: RealIndexRow[] = [];
  const decode = project(db, scope);
  for (const row of rows) result.push(decode(row));
  return result;
}

export function* realIndexDirectories(db: Database, board: Board): IterableIterator<RealIndexRow> {
  const scope = scopeFor(db, board);
  if (!scope) return;
  const decode = project(db, scope);
  for (const row of db.query<PathRow, Scope>(`SELECT ${columns} FROM workspace_real_index_paths r ${active}
    WHERE ${range} AND r.mode=${directoryMode} ${newest}`).iterate(...scope)) yield decode(row);
}

export function realIndexIdentities(db: Database, board: Board, paths: Iterable<string>): Record<string, string | null> {
  const scope = scopeFor(db, board);
  const result: Record<string, string | null> = Object.create(null);
  if (scope) for (const path of paths) {
    const row = exact(db, scope, path);
    if (row?.raw_path === encode(path) && row.issue === null && row.verified) result[path] = row.identity;
  }
  return result;
}

export function realIndexIdentityPaths(db: Database, board: Board, identity: string): string[] {
  const scope = scopeFor(db, board);
  if (!scope) return [];
  return db.query<{ raw_path: string }, [...Scope, string]>(`SELECT r.raw_path FROM workspace_real_index_paths r ${active}
    WHERE ${range} AND r.identity=?5 AND r.verified>0 ${newest} ORDER BY r.path_key`).all(...scope, identity)
    .map(row => JSON.parse(row.raw_path) as string);
}

export type StagedDiscoveryIndex = { batch: string; digest: string; catalogue?: RealIndexCatalogue };
type DiscoveryBinding = { path: string; directory: boolean };
export type DiscoveryLookup = {
  complete: boolean;
  find(identity: string, limit: number): DiscoveryBinding[] | undefined;
  knownIdentities(identities: ReadonlySet<string>, limit: number): ReadonlySet<string> | undefined;
};

/** The fence also sees identities just verified by this scan, before its index pointer moves. */
export function realIndexDiscoveryLookup(db: Database, board: Board,
  { staged, visibleOnly }: { staged?: StagedDiscoveryIndex; visibleOnly?: true } = {}): DiscoveryLookup | undefined {
  const ref = reference(board);
  const scope = ref?.full && (ref.clean || visibleOnly && ref.visible) ? scopeFor(db, board) : undefined;
  const next = staged && preparedMarker(db, board, staged.batch, staged.digest);
  if (staged && !next || !scope && !next) return;
  const before = scope && db.query<Pick<PathRow, 'raw_path' | 'mode'>, [...Scope, string, string, number]>(`
    SELECT r.raw_path,r.mode FROM workspace_real_index_paths r ${active}
    WHERE ${range} AND r.identity BETWEEN ?5 AND ?6
      AND r.mode IS NOT NULL AND r.verified>0 AND r.issue IS NULL ${newest} LIMIT ?7`);
  const after = next && db.query<Pick<PathRow, 'raw_path' | 'mode'>, [string, string, string, string, number, string, number]>(`
    SELECT raw_path,mode FROM workspace_real_index_paths
    WHERE goal_id=?1 AND root_identity=?2 AND identity BETWEEN ?3 AND ?4 AND sequence=?5 AND batch=?6
      AND mode IS NOT NULL AND verified>0 AND issue IS NULL LIMIT ?7`);
  const controlParent = scope && ref?.controlParent;
  const observedParent = staged?.catalogue?.controlParent;
  const opaque = visibleOnly ? staged?.catalogue?.opaqueDirectories : staged?.catalogue?.opaque;
  const complete = (!staged || !!staged.catalogue && !opaque && !indexHasIssues(db, staged.batch)) &&
    (!!scope || !!next && next.full === 1 && next.floor === next.sequence);
  const device = /^(\d+):\d+:-?\d+$/.exec(board.workspace!.rootIdentity)?.[1];
  function prefixOf(identity: string, bare: boolean): string | undefined {
    if (device === undefined) return;
    if (bare) return `${device}:${identity}`;
    if (/^\d+:\d+$/.test(identity)) return identity;
  }
  return { complete, find(identity, limit) {
    const bare = /^\d+$/.test(identity);
    if (bare && device === undefined) return;
    const prefix = prefixOf(identity, bare);
    // POSIX providers may report a device/inode pair without the birth time.
    // ':' and ';' bound all stored incarnations of that pair, not neighbouring inode numbers.
    const low = prefix ? `${prefix}:` : identity, high = prefix ? `${prefix};` : identity;
    const bindings: DiscoveryBinding[] = [];
    const controlPath = controlParent && controlParent.identity >= low && controlParent.identity <= high ? controlParent.path : undefined;
    if (controlPath !== undefined) bindings.push({ path: controlPath, directory: true });
    if (before && scope) for (const row of before.all(...scope, low, high, limit)) {
      const path = JSON.parse(row.raw_path) as string;
      if (controlPath !== path) bindings.push({ path, directory: row.mode === directoryMode });
    }
    if (bindings.length < limit && after && next && staged) {
      if (observedParent && observedParent.identity >= low && observedParent.identity <= high &&
          !bindings.some(row => row.path === observedParent.path)) {
        bindings.push({ path: observedParent.path, directory: true });
      }
      for (const row of after.all(next.goal_id, next.root_identity, low, high, next.sequence, staged.batch, limit)) {
        const path = JSON.parse(row.raw_path) as string;
        if (!bindings.some(binding => binding.path === path)) bindings.push({ path, directory: row.mode === directoryMode });
        if (bindings.length >= limit) break;
      }
    }
    // A bare inode cannot prove absence on another device mounted below the root.
    return bare && !bindings.length ? undefined : bindings;
  }, knownIdentities(identities, limit) {
    const known = new Set<string>();
    const keys: (string | [string, string, string])[] = [];
    for (const identity of identities) {
      const bare = /^\d+$/.test(identity);
      const prefix = prefixOf(identity, bare);
      const low = prefix ? `${prefix}:` : identity, high = prefix ? `${prefix};` : identity;
      // Bare inodes and synthetic bindings need the normal resolver; they cannot be ruled out here.
      if (bare || controlParent && controlParent.identity >= low && controlParent.identity <= high ||
          observedParent && observedParent.identity >= low && observedParent.identity <= high) {
        known.add(identity);
        if (known.size > limit) return;
      } else keys.push(prefix ? [identity, low, high] : identity);
    }
    if (!keys.length) return known;
    const text = JSON.stringify(keys);
    // The caller already limits the received frame; POSIX prefix keys add up to two strings per identity.
    if (Buffer.byteLength(text) > 6 * 1024 * 1024) return;
    const inputs = (parameter: number) => `WITH input(identity,low,high) AS (
      SELECT CASE type WHEN 'array' THEN value ->> 0 ELSE value END,
        CASE type WHEN 'array' THEN value ->> 1 ELSE value END,
        CASE type WHEN 'array' THEN value ->> 2 ELSE value END
      FROM json_each(?${parameter}))`;
    if (scope) {
      const matches = db.query<{ identity: string }, [...Scope, string, number]>(`${inputs(5)}
        SELECT identity FROM input WHERE EXISTS (
          SELECT 1 FROM workspace_real_index_paths r INDEXED BY workspace_real_index_identity
          CROSS JOIN workspace_real_index_batches b
          WHERE ${range} AND r.identity IS NOT NULL AND r.identity BETWEEN input.low AND input.high
            AND b.batch=r.batch AND b.state=2 AND r.mode IS NOT NULL AND r.verified>0 AND r.issue IS NULL ${newest}) LIMIT ?6`);
      for (const { identity } of matches.iterate(...scope, text, limit + 1)) {
        known.add(identity);
        if (known.size > limit) return;
      }
    }
    if (next && staged) {
      const matches = db.query<{ identity: string }, [string, string, string, number, string, number]>(`${inputs(1)}
        SELECT identity FROM input WHERE EXISTS (SELECT 1 FROM workspace_real_index_paths r INDEXED BY workspace_real_index_identity
          WHERE r.goal_id=?2 AND r.root_identity=?3 AND r.sequence=?4 AND r.batch=?5
            AND r.identity IS NOT NULL AND r.identity BETWEEN input.low AND input.high
            AND r.mode IS NOT NULL AND r.verified>0 AND r.issue IS NULL) LIMIT ?6`);
      for (const { identity } of matches.iterate(text, next.goal_id, next.root_identity, next.sequence, staged.batch, limit + 1)) {
        known.add(identity);
        if (known.size > limit) return;
      }
    }
    return known;
  } };
}

function marker(db: Database, batch: string): Marker | null {
  return db.query<Marker, [string]>('SELECT * FROM workspace_real_index_batches WHERE batch=?').get(batch);
}

function preparedMarker(db: Database, board: Board, batch: string, digest: string): Marker | undefined {
  const ws = board.workspace!;
  const row = marker(db, batch);
  if (row && row.goal_id === ws.goalId && row.root_identity === ws.rootIdentity && row.run_epoch === ws.runEpoch &&
      row.state === 1 && row.digest === digest && row.base_sequence === (ws.realIndex?.sequence ?? 0)) return row;
}

function indexHasIssues(db: Database, batch: string): boolean {
  return !!db.query('SELECT 1 FROM workspace_real_index_paths WHERE batch=? AND issue IS NOT NULL LIMIT 1').get(batch);
}

export function* stagedRealIndexObservations(db: Database, batch: string): IterableIterator<RealIndexObservation> {
  if (!hasIndex(db) || marker(db, batch)?.state !== 1) {
    throw new Error('The verified real index observations are unavailable.');
  }
  for (const row of db.query<PathRow, [string]>(`SELECT ${columns} FROM workspace_real_index_paths r WHERE r.batch=?`).iterate(batch)) {
    const path = JSON.parse(row.raw_path) as string;
    yield { path, entry: entryOf(row, path), identity: row.identity, mtimeNs: row.mtime_ns ?? undefined,
      ctimeNs: row.ctime_ns ?? undefined, issue: row.issue ?? undefined };
  }
}

export function confirmedRealIndex(db: Database, goal: string, root: string, batch: string, digest: string): boolean {
  const row = hasIndex(db) && marker(db, batch);
  return !!row && row.state === 2 && row.goal_id === goal && row.root_identity === root && row.digest === digest;
}

/** Every intervening step is checked, so A -> B -> A is not confused with an untouched range. */
export function realIndexChangesDisjoint(db: Database, board: Board, batch: string, after: number,
  disjoint: (previous: RealIndexObservation | undefined, next: RealIndexObservation) => boolean,
  signal: AbortSignal): boolean {
  const scope = scopeFor(db, board);
  if (!scope || !reference(board)?.full || after < scope[2] || after > scope[3]) return false;
  const captured = marker(db, batch);
  if (captured?.state !== 1 || captured.goal_id !== scope[0] || captured.root_identity !== scope[1] ||
      captured.base_sequence !== after || captured.floor !== scope[2]) return false;
  const batches = db.query<Pick<Marker, 'sequence' | 'floor' | 'base_sequence'> & { batch: string }, Scope>(
    `SELECT batch,sequence,floor,base_sequence FROM workspace_real_index_batches
     WHERE goal_id=?1 AND root_identity=?2 AND sequence BETWEEN ?3 AND ?4 AND state=2 ORDER BY sequence`);
  const rows = db.query<PathRow, [string]>(`SELECT ${columns} FROM workspace_real_index_paths r WHERE r.batch=?`);
  const observe = (row: PathRow, path: string): RealIndexObservation => ({
    path, entry: entryOf(row, path), identity: row.identity, mtimeNs: row.mtime_ns ?? undefined,
    ctimeNs: row.ctime_ns ?? undefined, issue: row.issue ?? undefined,
  });
  let through = after;
  for (const step of batches.iterate(scope[0], scope[1], after + 1, scope[3])) {
    signal.throwIfAborted();
    if (step.sequence !== through + 1 || step.base_sequence !== through || step.floor !== scope[2]) return false;
    const prior: Scope = [scope[0], scope[1], scope[2], through];
    for (const row of rows.iterate(step.batch)) {
      signal.throwIfAborted();
      const path = JSON.parse(row.raw_path) as string;
      const previous = exact(db, prior, path);
      if (!disjoint(previous ? observe(previous, JSON.parse(previous.raw_path) as string) : undefined, observe(row, path))) return false;
    }
    through = step.sequence;
  }
  return through === scope[3];
}

export function stageRealIndex(db: Database, board: Board, batch: string, observations: Iterable<RealIndexObservation>,
  { full, signal, batchComplete }: { full: boolean; signal: AbortSignal; batchComplete?: () => void }): string {
  if (db.inTransaction) throw new Error('Real index staging requires independent, bounded transactions.');
  ensureIndex(db);
  const { goalId, rootIdentity, realIndex, runEpoch } = board.workspace!;
  const scope = scopeFor(db, board);
  const base = realIndex?.sequence ?? 0;
  const last = scope?.[3] ?? db.query<{ sequence: number }, [string, string]>(`
    SELECT sequence FROM workspace_real_index_batches WHERE goal_id=? AND root_identity=? AND state=2 ORDER BY sequence DESC LIMIT 1`)
    .get(goalId, rootIdentity)?.sequence ?? 0;
  const sequence = Math.max(last, base) + 1;
  const floor = full || !scope ? sequence : scope[2];
  const complete = full || scope !== undefined && realIndex!.full;
  const hash = createHash('sha256').update(JSON.stringify([goalId, rootIdentity, batch, base, sequence, full, floor]));
  const directories = new Map<string, number>();
  const writes: (() => void)[] = [];
  let bytes = 0;
  db.run('INSERT INTO workspace_real_index_batches VALUES (?,?,?,?,?,?,?,?,?,?,0,NULL)',
    [batch, goalId, rootIdentity, sequence, base, floor, Number(complete), runEpoch, process.pid, processIdentity(process.pid)]);
  const flush = db.transaction(() => {
    signal.throwIfAborted();
    if (marker(db, batch)?.state !== 0) throw new Error('Lost real index staging authority.');
    for (const write of writes) write();
  }).immediate;
  const drain = () => {
    if (!writes.length) return;
    flush();
    writes.length = 0;
    bytes = 0;
    batchComplete?.();
  };
  const queue = (write: () => void, size: number) => {
    writes.push(write);
    bytes += size;
    if (writes.length >= chunk || bytes >= chunkBytes) drain();
  };
  const insert = db.query(`INSERT INTO workspace_real_index_paths VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(goal_id,root_identity,parent_key,name_key,sequence,batch) DO UPDATE SET
      raw_path=excluded.raw_path, mode=excluded.mode, size=excluded.size, object=excluded.object, identity=excluded.identity,
      mtime_ns=excluded.mtime_ns, ctime_ns=excluded.ctime_ns, issue=excluded.issue, verified=excluded.verified,
      file_id=excluded.file_id, base_file_id=excluded.base_file_id, revision=excluded.revision
    WHERE (excluded.raw_path=workspace_real_index_paths.raw_path AND workspace_real_index_paths.issue IS NOT NULL) OR
      (excluded.mode IS NOT NULL AND excluded.issue IS NULL AND
        (workspace_real_index_paths.mode IS NULL OR workspace_real_index_paths.issue IS NOT NULL))`);
  const writeDirectory = db.query('INSERT INTO workspace_real_index_dirs VALUES (?,?,?,?,?,?)');
  for (const observation of observations) {
    signal.throwIfAborted();
    const { path: observedPath, issue } = observation;
    const previous = scope && exact(db, scope, observedPath);
    const proven = issue === undefined;
    const path = !proven && previous ? JSON.parse(previous.raw_path) as string : observedPath;
    const raw = encode(path), pathKey = key(path), dirKey = key(parent(path));
    const entry = !proven && previous ? entryOf(previous, path) : observation.entry;
    const identity = !proven && previous ? previous.identity : observation.identity;
    const mtime = proven ? observation.mtimeNs : previous?.mtime_ns;
    const ctime = proven ? observation.ctimeNs : previous?.ctime_ns;
    const verified = proven ? sequence : previous?.verified ?? 0;
    if (proven && ((previous?.raw_path ?? raw) !== raw || (previous?.mode === directoryMode) !== (entry?.mode === directoryMode) ||
        (previous?.identity ?? null) !== identity || (previous?.mode != null) !== (entry !== null))) {
      for (let directory = path; ; directory = parent(directory)) {
        if (directory !== path || entry?.mode === directoryMode || previous?.mode === directoryMode) {
          const k = key(directory);
          directories.set(k, sequence);
        }
        if (!directory) break;
      }
    }
    if (entry?.mode === directoryMode) {
      const version = scope ? directoryVersion(db, scope, pathKey) : 0;
      if (full && !directories.has(pathKey)) directories.set(pathKey, version || sequence);
      if (proven && (mtime !== previous?.mtime_ns || ctime !== previous?.ctime_ns)) directories.set(pathKey, sequence);
    }
    const leaf = key(name(path));
    const serialized = JSON.stringify([raw, entry, identity, mtime, ctime, issue, verified]);
    hash.update(serialized).update('\n');
    queue(() => insert.run(goalId, rootIdentity, dirKey, leaf, sequence, batch, pathKey, raw, entry?.mode ?? null, entry?.size ?? null,
      entry?.object ?? null, identity, mtime ?? null, ctime ?? null, issue ?? null, verified,
      entry?.fileId ?? null, entry?.baseFileId ?? null, entry?.revision ?? null), Buffer.byteLength(serialized));
  }
  if (full && !directories.has(key(''))) directories.set(key(''), scope ? directoryVersion(db, scope, key('')) || sequence : sequence);
  for (const [path, version] of directories) {
    hash.update(JSON.stringify([path, version])).update('\n');
    queue(() => writeDirectory.run(goalId, rootIdentity, path, sequence, batch, version), Buffer.byteLength(path));
  }
  drain();
  signal.throwIfAborted();
  const digest = hash.digest('hex');
  if (db.run('UPDATE workspace_real_index_batches SET digest=?,state=1 WHERE batch=? AND state=0', [digest, batch]).changes !== 1) {
    throw new Error('Lost real index staging authority.');
  }
  return digest;
}

/** Called after the paired history writes, in the same transaction; only the marker and pointer change here. */
export function confirmRealIndex(db: Database, board: Board, batch: string, digest: string, catalogue?: RealIndexCatalogue): void {
  if (!db.inTransaction) throw new Error('Real index confirmation requires a control transaction.');
  const ws = board.workspace!;
  const row = preparedMarker(db, board, batch, digest);
  if (!row) throw new Error('The prepared real index no longer extends the confirmed worktree.');
  const fresh = row.floor === row.sequence;
  // An excluded leaf cannot conceal a visible namespace transition. An opaque
  // directory can, so even the short-lived event fence needs stronger evidence there.
  const visible = row.full === 1 && !catalogue?.opaqueDirectories &&
    (fresh ? catalogue !== undefined : ws.realIndex?.clean === true || ws.realIndex?.visible === true) &&
    !indexHasIssues(db, batch);
  const clean = visible && !catalogue?.opaque && (fresh || ws.realIndex?.clean === true);
  const controlParent = catalogue?.controlParent ?? (fresh ? undefined : ws.realIndex?.controlParent);
  db.run('UPDATE workspace_real_index_batches SET state=2 WHERE batch=? AND state=1', [batch]);
  ws.realIndex = { batch, rootIdentity: ws.rootIdentity, sequence: row.sequence, floor: row.floor, full: row.full === 1,
    realRevision: realRevision(board), identitySequence: identitySequence(board), ...(clean ? { clean } : visible && { visible: true as const }),
    ...(controlParent && { controlParent }) };
}

function hasIndex(db: Database): boolean {
  return !!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_real_index_batches'").get();
}

export function discardRealIndex(db: Database, batch: string, goalId?: string): void {
  if (!hasIndex(db)) return;
  const tx = db.transaction((remove: () => number) => remove()).immediate;
  if (!tx(() => db.run('UPDATE workspace_real_index_batches SET state=-1 WHERE batch=? AND state<2 AND (? IS NULL OR goal_id=?)',
    [batch, goalId ?? null, goalId ?? null]).changes)) return;
  for (const [table, keys] of [
    ['workspace_real_index_paths', 'goal_id,root_identity,parent_key,name_key,sequence,batch'],
    ['workspace_real_index_dirs', 'goal_id,root_identity,path_key,sequence,batch'],
  ]) {
    const remove = db.query(`DELETE FROM ${table} WHERE batch=? AND (${keys}) IN (SELECT ${keys} FROM ${table} WHERE batch=? LIMIT ?)`);
    while (tx(() => remove.run(batch, batch, chunk).changes) === chunk) { /* bounded cleanup */ }
  }
  tx(() => db.run('DELETE FROM workspace_real_index_batches WHERE batch=? AND state=-1', [batch]).changes);
}

export function pendingRealIndexes(db: Database, goalId?: string): (Marker & { batch: string })[] {
  if (!hasIndex(db)) return [];
  return db.query<Marker & { batch: string }, string[]>(`SELECT * FROM workspace_real_index_batches
    WHERE state<2${goalId === undefined ? '' : ' AND goal_id=?'}`).all(...(goalId === undefined ? [] : [goalId]));
}

export function discardOrphanedRealIndexes(db: Database, board: Board): void {
  const ws = board.workspace!;
  for (const row of pendingRealIndexes(db, ws.goalId)) {
    if (row.root_identity === ws.rootIdentity &&
        (row.state < 0 || row.run_epoch < ws.runEpoch || processStopped(row.owner_pid, row.owner_identity))) {
      discardRealIndex(db, row.batch, ws.goalId);
    }
  }
}
