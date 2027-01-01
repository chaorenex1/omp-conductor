import { Database } from 'bun:sqlite';
import { createHash, randomUUID, type Hash } from 'node:crypto';
import type { Baseline } from '../baseline/baseline.ts';
import { digest, directoryMode } from '../baseline/baseline-git.ts';
import { baselineIdentities, pathKey, relatedPaths, setBaselineIdentities, treeDeltas, type FileDelta,
  type Tree, type TreeEntry } from '../collaboration/contribution-replay.ts';
import type { ScanTiming } from '../publication/scan-timing.ts';
import { ContributionError } from '../workspace/contribution-error.ts';
import { controlLocation, firstVersionGraphFormat, goalFormatColumn } from './control-db.ts';
import { processIdentity, processOwnerState } from './process-identity.ts';
import { assertObjectMaintenanceClear } from './workspace-object-maintenance.ts';
import { storageRead } from './storage-read-cache.ts';
import { initializeMerklePages, merklePageTable, MerklePages, visitMerklePages, type MerkleRow } from './merkle-pages.ts';
import { auditedJson, canonicalOrder, checkTree, chunkEntries, encodeVersion, imageDigests, missing, originChanged, packChanges, parseRow,
  reused, rowSeal, scoped, type BaselineBinding, type ChangeRow, type MerkleRevisionRoot, type PackedChanges,
  type PreparedRevision, type RevisionReference, type VersionBinding, type VersionParent, type VersionSource } from './version-codec.ts';
import { packPageDelta, samePacked } from './version-ordered.ts';
import { checkedPath, corrupt, decode, encode, hashPattern, parentPath, type PackedEntry } from './version-record.ts';

export type { BaselineBinding, PreparedRevision, RevisionReference, VersionBinding, VersionParent, VersionSource } from './version-codec.ts';
export const versionTables = ['workspace_version_baselines', 'workspace_versions', 'workspace_version_entries', 'workspace_version_stages',
  'workspace_version_stage_chunks', 'workspace_version_snapshots', 'workspace_version_snapshot_entries', 'workspace_version_pins',
  'workspace_version_roots', 'workspace_version_stage_pages', merklePageTable] as const;
const replayLimit = 1024;
const format = 1;
type Bound = Required<VersionBinding>;
type ReadBaseline = Pick<BaselineBinding, 'tree' | 'rootIdentity'> & Partial<Pick<BaselineBinding, 'workingTree'>>;

export function initializeVersionStore(db: Database): void {
  if (rootsPresent(db)) return;
  write(db, () => {
    db.exec(`CREATE TABLE IF NOT EXISTS workspace_version_baselines (
    goal_id TEXT PRIMARY KEY, baseline_tree TEXT NOT NULL, working_tree TEXT NOT NULL, root_identity TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS workspace_versions (
    goal_id TEXT NOT NULL, revision TEXT NOT NULL, baseline_tree TEXT NOT NULL, working_tree TEXT NOT NULL, root_identity TEXT NOT NULL,
    kind TEXT NOT NULL, parent TEXT, parent_tree TEXT, parent_image TEXT, parent_seal TEXT, source TEXT NOT NULL,
    tree TEXT NOT NULL, image TEXT NOT NULL, digest TEXT NOT NULL, entries INTEGER NOT NULL, chunks INTEGER NOT NULL,
    bytes INTEGER NOT NULL, depth INTEGER NOT NULL, seal TEXT NOT NULL, PRIMARY KEY(goal_id,revision)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS workspace_version_history ON workspace_versions(revision,baseline_tree,working_tree,root_identity);
  CREATE TABLE IF NOT EXISTS workspace_version_entries (
    goal_id TEXT NOT NULL, revision TEXT NOT NULL, path_key TEXT NOT NULL, parent_key TEXT NOT NULL, position INTEGER NOT NULL,
    path TEXT NOT NULL, body TEXT NOT NULL, seal TEXT NOT NULL, PRIMARY KEY(goal_id,revision,position)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS workspace_version_paths ON workspace_version_entries(goal_id,revision,path_key);
  CREATE INDEX IF NOT EXISTS workspace_version_children ON workspace_version_entries(goal_id,revision,parent_key);
  CREATE TABLE IF NOT EXISTS workspace_version_stages (
    goal_id TEXT NOT NULL, revision TEXT NOT NULL, ref TEXT NOT NULL, owner_pid INTEGER NOT NULL, owner_identity TEXT NOT NULL, sealed INTEGER NOT NULL,
    PRIMARY KEY(goal_id,revision)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS workspace_version_stage_chunks (
    goal_id TEXT NOT NULL, revision TEXT NOT NULL, position INTEGER NOT NULL, digest TEXT NOT NULL,
    entries INTEGER NOT NULL, bytes INTEGER NOT NULL, first_path TEXT NOT NULL, last_path TEXT NOT NULL,
    PRIMARY KEY(goal_id,revision,position)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS workspace_version_snapshots (
    goal_id TEXT NOT NULL, revision TEXT NOT NULL, state INTEGER NOT NULL, token TEXT NOT NULL, owner_pid INTEGER NOT NULL, owner_identity TEXT NOT NULL,
    format INTEGER NOT NULL, entries INTEGER NOT NULL, image TEXT NOT NULL, seal TEXT NOT NULL, replay_ms REAL NOT NULL,
    PRIMARY KEY(goal_id,revision)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS workspace_version_snapshot_entries (
    goal_id TEXT NOT NULL, revision TEXT NOT NULL, path_key TEXT NOT NULL, parent_key TEXT NOT NULL, position INTEGER NOT NULL,
    path TEXT NOT NULL, body TEXT NOT NULL, seal TEXT NOT NULL, PRIMARY KEY(goal_id,revision,position)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS workspace_snapshot_paths ON workspace_version_snapshot_entries(goal_id,revision,path_key);
  CREATE INDEX IF NOT EXISTS workspace_snapshot_children ON workspace_version_snapshot_entries(goal_id,revision,parent_key);
  CREATE TRIGGER IF NOT EXISTS workspace_sealed_stage_update BEFORE UPDATE ON workspace_version_entries WHEN EXISTS
    (SELECT 1 FROM workspace_version_stages WHERE goal_id=OLD.goal_id AND revision=OLD.revision AND sealed=1)
    BEGIN SELECT RAISE(ABORT,'sealed version stage'); END;
  CREATE TRIGGER IF NOT EXISTS workspace_sealed_stage_delete BEFORE DELETE ON workspace_version_entries WHEN EXISTS
    (SELECT 1 FROM workspace_version_stages WHERE goal_id=OLD.goal_id AND revision=OLD.revision AND sealed=1)
    BEGIN SELECT RAISE(ABORT,'sealed version stage'); END;
  CREATE TRIGGER IF NOT EXISTS workspace_sealed_stage_insert BEFORE INSERT ON workspace_version_entries WHEN EXISTS
    (SELECT 1 FROM workspace_version_stages WHERE goal_id=NEW.goal_id AND revision=NEW.revision AND sealed=1)
    BEGIN SELECT RAISE(ABORT,'sealed version stage'); END;
  CREATE TABLE IF NOT EXISTS workspace_version_pins (
    token TEXT PRIMARY KEY, goal_id TEXT NOT NULL, revision TEXT NOT NULL, purpose TEXT NOT NULL, range TEXT NOT NULL,
    owner_pid INTEGER NOT NULL, owner_identity TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS workspace_version_roots (
    goal_id TEXT NOT NULL, revision TEXT NOT NULL, mapping TEXT NOT NULL, seal TEXT NOT NULL, parent_seal TEXT,
    PRIMARY KEY(goal_id,revision)
  ) WITHOUT ROWID;`);
    if (db.query(`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='goals'`).get()) {
      db.exec(`CREATE INDEX IF NOT EXISTS workspace_version_goal_format ON goals
        (json_extract(snapshot,'$.board.workspace.goalId'),${goalFormatColumn(db)})`);
    }
    initializeMerklePages(db);
    db.exec(`CREATE TABLE IF NOT EXISTS workspace_version_stage_pages (
      goal_id TEXT NOT NULL, revision TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(goal_id,revision,digest)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS workspace_stage_page_digest ON workspace_version_stage_pages(digest);
    CREATE TRIGGER IF NOT EXISTS workspace_sealed_page_update BEFORE UPDATE ON ${merklePageTable} WHEN EXISTS (
      SELECT 1 FROM workspace_version_stage_pages p JOIN workspace_version_stages s USING(goal_id,revision)
      WHERE p.digest IN (OLD.digest,NEW.digest) AND s.sealed=1
    ) BEGIN SELECT RAISE(ABORT,'sealed staged Merkle page'); END;
    CREATE TRIGGER IF NOT EXISTS workspace_sealed_page_delete BEFORE DELETE ON ${merklePageTable} WHEN EXISTS (
      SELECT 1 FROM workspace_version_stage_pages p JOIN workspace_version_stages s USING(goal_id,revision)
      WHERE p.digest=OLD.digest AND s.sealed=1
    ) BEGIN SELECT RAISE(ABORT,'sealed staged Merkle page'); END;
    CREATE TRIGGER IF NOT EXISTS workspace_sealed_page_replace BEFORE INSERT ON ${merklePageTable} WHEN EXISTS (
      SELECT 1 FROM workspace_version_stage_pages p JOIN workspace_version_stages s USING(goal_id,revision)
      JOIN ${merklePageTable} stored ON stored.digest=p.digest
      WHERE p.digest=NEW.digest AND s.sealed=1 AND stored.body IS NOT NEW.body
    ) BEGIN SELECT RAISE(ABORT,'sealed staged Merkle page'); END;
    CREATE TRIGGER IF NOT EXISTS workspace_sealed_claim_update BEFORE UPDATE ON workspace_version_stage_pages WHEN EXISTS (
      SELECT 1 FROM workspace_version_stages s WHERE s.sealed=1 AND
        ((s.goal_id=OLD.goal_id AND s.revision=OLD.revision) OR (s.goal_id=NEW.goal_id AND s.revision=NEW.revision))
    ) BEGIN SELECT RAISE(ABORT,'sealed Merkle page claim'); END;
    CREATE TRIGGER IF NOT EXISTS workspace_sealed_claim_delete BEFORE DELETE ON workspace_version_stage_pages WHEN EXISTS (
      SELECT 1 FROM workspace_version_stages s WHERE s.sealed=1 AND s.goal_id=OLD.goal_id AND s.revision=OLD.revision
    ) BEGIN SELECT RAISE(ABORT,'sealed Merkle page claim'); END;
    CREATE TRIGGER IF NOT EXISTS workspace_sealed_claim_insert BEFORE INSERT ON workspace_version_stage_pages WHEN EXISTS (
      SELECT 1 FROM workspace_version_stages s WHERE s.sealed=1 AND s.goal_id=NEW.goal_id AND s.revision=NEW.revision
    ) BEGIN SELECT RAISE(ABORT,'sealed Merkle page claim'); END;`);
  });
}

function present(db: Database): boolean {
  return !!db.query(`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_versions'`).get();
}
function rootsPresent(db: Database): boolean {
  return !!db.query(`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_version_roots'`).get();
}
function goalFormat(db: Database, goalId: string): number | undefined {
  if (!db.query(`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='goals'`).get()) return;
  return db.query<{ format: number }, [string]>(`SELECT goal_format AS format FROM goals
    WHERE coalesce(json_extract(snapshot,'$.board.workspace.goalId'),json_extract(snapshot,'$.board.workspaceRemoved.goalId'))=?`).get(goalId)?.format;
}
function write<T>(db: Database, fn: () => T): T {
  return db.inTransaction ? fn() : db.transaction(fn).immediate();
}
function stable<T>(db: Database, fn: () => T): T {
  return db.inTransaction ? fn() : db.transaction(fn).deferred();
}

type BaselineRow = { goal_id: string; baseline_tree: string; working_tree: string; root_identity: string };
function baselineScope(db: Database, goalId: string, revision: string): Bound {
  const row = present(db) && db.query<BaselineRow, [string]>('SELECT * FROM workspace_version_baselines WHERE goal_id=?').get(goalId);
  if (!row) throw missing(revision);
  return { goalId, baselineTree: row.baseline_tree, workingTree: row.working_tree, rootIdentity: row.root_identity };
}

export function versionBaselineBinding(db: Database, goalId: string): BaselineBinding {
  const { baselineTree, workingTree, rootIdentity } = baselineScope(db, goalId, goalId);
  return { tree: baselineTree, rootIdentity, workingTree: { tree: workingTree } };
}

function bind(db: Database, binding: VersionBinding, revision: string): Bound {
  const scope = baselineScope(db, binding.goalId, revision);
  if (binding.baselineTree !== scope.baselineTree || binding.rootIdentity !== scope.rootIdentity ||
      (binding.workingTree !== undefined && binding.workingTree !== scope.workingTree)) throw missing(revision);
  return scope;
}
function scopeOf(db: Database, baseline: ReadBaseline, revision: string, goalId?: string): Bound {
  if (goalId !== undefined) return bind(db,
    { goalId, baselineTree: baseline.tree, rootIdentity: baseline.rootIdentity, workingTree: baseline.workingTree?.tree }, revision);
  // Legacy call shape may resolve only one exact indexed goal; never guess from the latest goal or old rows.
  const workingTree = baseline.workingTree?.tree;
  const matches = workingTree && present(db) && db.query<{ goal_id: string }, [string, string, string, string]>(`SELECT goal_id FROM workspace_versions
    WHERE revision=? AND baseline_tree=? AND working_tree=? AND root_identity=? LIMIT 2`)
    .all(revision, baseline.tree, workingTree, baseline.rootIdentity);
  if (!matches || matches.length !== 1) throw missing(revision);
  return bind(db, { goalId: matches[0]!.goal_id, baselineTree: baseline.tree, rootIdentity: baseline.rootIdentity, workingTree }, revision);
}

type VersionRow = BaselineRow & { revision: string; kind: RevisionReference['kind']; parent: string | null; parent_tree: string | null;
  parent_image: string | null; parent_seal: string | null; source: string; tree: string; image: string; digest: string;
  entries: number; chunks: number; bytes: number; depth: number; seal: string };
type Version = RevisionReference & { seal: string; parentSeal: string | null; depth: number; mapping?: string; mappingSeal?: string; pagesDigest?: string };
const refSeal = (ref: RevisionReference, parentSeal: string | null, depth = 0, mapping?: string, mappingProof?: string) =>
  digest(JSON.stringify([ref.proof ? 2 : format, ref.goalId, ref.revision, ref.baselineTree, ref.workingTree, ref.rootIdentity,
    ref.kind, ref.parent, ref.parentTree, ref.parentImage, parentSeal, ref.source.kind, ref.source.id,
    ref.tree, ref.image, ref.digest, ref.entries, ref.chunks, ref.bytes, depth, ...(mapping ? [mapping, mappingProof] : [])]));
const validMerkleReceipt = (root: MerkleRevisionRoot) => hashPattern.test(root.mapping) && hashPattern.test(root.seal) &&
  (root.parentSeal === null || hashPattern.test(root.parentSeal)) && hashPattern.test(root.pagesDigest);
function validateRef(ref: RevisionReference): void {
  if (!ref?.goalId || !ref.baselineTree || !ref.workingTree || !ref.rootIdentity || !ref.revision ||
      !['baseline', 'start', 'delta'].includes(ref.kind) || (ref.kind === 'baseline') !== (ref.revision === ref.baselineTree) ||
      typeof ref.source?.kind !== 'string' || !ref.source.kind || typeof ref.source.id !== 'string' || !ref.source.id ||
      !hashPattern.test(ref.digest) || (ref.proof === 'merkle'
        ? ref.image !== null || ref.tree !== null || ref.parentTree !== null || ref.parentImage !== null ||
          (ref.root !== undefined && (!ref.root || !validMerkleReceipt(ref.root)))
        : ref.proof !== undefined || ref.root !== undefined || !ref.tree || !ref.image || !hashPattern.test(ref.tree) || !hashPattern.test(ref.image)) ||
      ![ref.entries, ref.chunks, ref.bytes].every(value => Number.isSafeInteger(value) && value >= 0) ||
      (ref.kind === 'delta' ? !ref.parent || ref.parent === ref.revision || (!ref.proof &&
        (!ref.parentTree || !hashPattern.test(ref.parentTree) || !ref.parentImage || !hashPattern.test(ref.parentImage)))
        : ref.parent !== null || ref.parentTree !== null || ref.parentImage !== null)) {
    throw corrupt(ref?.revision ?? 'unknown', 'invalid immutable header');
  }
}
function visible(db: Database, scope: Bound, revision: string): Version | undefined {
  const row = db.query<VersionRow, [string, string]>('SELECT * FROM workspace_versions WHERE goal_id=? AND revision=?').get(scope.goalId, revision);
  if (!row) return;
  if (row.baseline_tree !== scope.baselineTree || row.working_tree !== scope.workingTree || row.root_identity !== scope.rootIdentity) {
    throw corrupt(revision, 'inconsistent goal or baseline binding');
  }
  const merkle = row.depth === -1;
  const ref: RevisionReference = { ...scope, revision, kind: row.kind, parent: row.parent, parentTree: row.parent_tree, parentImage: row.parent_image,
    source: auditedJson<VersionSource>(row.source, revision), tree: merkle ? null : row.tree, image: merkle ? null : row.image,
    digest: row.digest, entries: row.entries, chunks: row.chunks, bytes: row.bytes, ...(merkle && { proof: 'merkle' }) };
  validateRef(ref);
  const proof = merkle ? auditedJson<unknown>(row.image, revision) : undefined;
  if ((row.parent_seal !== null) !== (ref.parent !== null) || (merkle ? !hashPattern.test(row.tree) || !Array.isArray(proof) ||
    proof.length !== 2 || !proof.every(value => typeof value === 'string' && hashPattern.test(value)) || JSON.stringify(proof) !== row.image :
    !Number.isInteger(row.depth) || row.depth < 0 || row.depth > replayLimit) ||
    row.seal !== refSeal(ref, row.parent_seal, row.depth, merkle ? row.tree : undefined, merkle ? row.image : undefined)) {
    throw corrupt(revision, 'header digest differs');
  }
  return { ...ref, seal: row.seal, parentSeal: row.parent_seal, depth: row.depth,
    ...(merkle && { mapping: row.tree, mappingSeal: (proof as string[])[0], pagesDigest: (proof as string[])[1] }) };
}
function header(db: Database, scope: Bound, revision: string): Version {
  const version = visible(db, scope, revision);
  if (!version) throw missing(revision);
  return version;
}
function parentOf(db: Database, scope: Bound, version: Version): Version | undefined {
  if (version.parent === null) return;
  const parent = header(db, scope, version.parent);
  if (parent.seal !== version.parentSeal || (!version.proof && (parent.tree !== version.parentTree || parent.image !== version.parentImage))) {
    throw corrupt(version.revision, 'parent identity or image differs');
  }
  return parent;
}
export function assertVersionExists(db: Database, binding: VersionBinding, revision: string): void {
  storageRead(db, () => openedRoot(db, bind(db, binding, revision), revision));
}

type DensePreimage = { entries: ReadonlyMap<string, PackedEntry>; origins: ReadonlyMap<string, string> | undefined };
type InitialBinding = BaselineBinding & Partial<Pick<Baseline, 'gitBaseline' | 'headTree'>>;
type InitialImage = DensePreimage & { committedIgnore?: PackedEntry | null };
type PreparedEvidence = { initial?: InitialImage; parent?: DensePreimage; parentRootSeal?: string; parentVersionSeal?: string; parentReceipt?: RevisionReference };
const preparedBodies = new WeakMap<PreparedRevision, PreparedEvidence>();

function sealPrepared(scope: Bound, revision: string, kind: RevisionReference['kind'], source: VersionSource,
  parent: string | null, result: { tree: string; image: string } | null,
  { chunks, entries, bytes, digest: body }: PackedChanges, evidence: PreparedEvidence = {}): PreparedRevision {
  const ref: RevisionReference = { ...scope, revision, kind, parent, parentTree: null, parentImage: null,
    source: Object.freeze({ kind: source.kind, id: source.id }),
    tree: result?.tree ?? null, image: result?.image ?? null, digest: body, entries, chunks: chunks.length, bytes,
    ...(!result && { proof: 'merkle' }) };
  const prepared = Object.freeze({ ref: Object.freeze(ref), chunks: Object.freeze(chunks) });
  preparedBodies.set(prepared, evidence);
  return prepared;
}

function denseImage(tree: Tree, revision: string, signal?: AbortSignal): DensePreimage {
  const entries = new Map<string, PackedEntry>();
  for (const [path, entry] of tree) {
    signal?.throwIfAborted();
    if (entry.path !== path) throw corrupt(revision, 'prepared parent image differs');
    entries.set(path, encode(entry)!);
  }
  const origins = baselineIdentities(tree);
  return { entries, origins: origins && new Map(origins) };
}

function prepare(baseline: InitialBinding, revision: string, tree: Tree,
  goalId: string, source: VersionSource, kind: RevisionReference['kind'], parent: VersionParent | null, signal?: AbortSignal, legacy = false) {
  if (!goalId || !revision || !source.kind || !source.id || (revision === baseline.tree) !== (kind === 'baseline') || parent?.parent === revision) {
    throw reused(revision);
  }
  if (!legacy && !parent && baseline.gitBaseline?.version === 1) {
    // An initial mapping has no change interval. Seal the image in the root, not a second per-goal path log.
    checkTree(tree, signal);
    const initial: InitialImage = denseImage(tree, revision, signal);
    if (baseline.gitBaseline.overlay && initial.entries.has('.gitignore')) {
      initial.committedIgnore = encode(baseline.headTree?.entries.find(entry => entry.path === '.gitignore'));
    }
    return sealPrepared(scoped(baseline, goalId), revision, kind, source, null, null, packChanges([]), { initial });
  }
  const encoded = encodeVersion(tree, parent, signal, legacy);
  return sealPrepared(scoped(baseline, goalId), revision, kind, source, parent?.parent ?? null, encoded.result, encoded.body,
    { parent: parent ? denseImage(parent.before, revision, signal) : undefined, parentReceipt: parent?.parentReceipt });
}

export function prepareRevision(baseline: BaselineBinding, revision: string, tree: Tree, parent: VersionParent, signal?: AbortSignal): PreparedRevision {
  return prepare(baseline, revision, tree, parent.goalId, parent.source, 'delta', parent, signal);
}

export interface RevisionDeltaInput {
  revision: string;
  files: readonly FileDelta[];
  parent: Omit<VersionParent, 'before'>;
  /** Supplied origins override inherited paths; exactOrigins replaces the full origin map. */
  origins?: ReadonlyMap<string, string>;
}

function prepareDeltas(db: Database, baseline: BaselineBinding, inputs: readonly RevisionDeltaInput[], signal?: AbortSignal,
  timing?: ScanTiming) {
  return storageRead(db, () => {
    const bindings = new Map<string, Bound>();
    const parents = new Map<Bound, Map<string, Committable>>();
    let prev: { input: RevisionDeltaInput; mapping: string; body: PackedChanges } | undefined;
    return inputs.map(input => {
      const { revision, parent, files, origins } = input;
      signal?.throwIfAborted();
      if (!parent.goalId || !revision || revision === baseline.tree || !parent.source.kind || !parent.source.id || parent.parent === revision) {
        throw reused(revision);
      }
      const started = timing ? performance.now() : 0;
      let scope = bindings.get(parent.goalId);
      if (!scope) {
        scope = bind(db, scoped(baseline, parent.goalId), parent.parent);
        bindings.set(parent.goalId, scope);
        parents.set(scope, new Map());
      }
      let resolved = parents.get(scope)!.get(parent.parent);
      if (!resolved) {
        resolved = committable(db, scope, parent.parent);
        parents.get(scope)!.set(parent.parent, resolved);
      }
      const { root } = resolved;
      if (!root) throw corrupt(parent.parent, 'missing immutable page root');
      if (parent.parentReceipt) assertReceipt(resolved, parent.parentReceipt, parent.parent);
      const body = prev?.mapping === root.mapping && prev.input.files === files && prev.input.origins === origins &&
        prev.input.parent.exactOrigins === parent.exactOrigins ? prev.body :
        packPageDelta(new MerklePages(db, { revision, signal }), root.mapping, revision, files, origins, !!parent.exactOrigins, signal);
      if (timing) timing.index = (timing.index ?? 0) + performance.now() - started;
      prev = { input, mapping: root.mapping, body };
      return sealPrepared(scope, revision, 'delta', parent.source, parent.parent, null, body,
        { parentRootSeal: root.seal, parentVersionSeal: resolved.version.seal });
    });
  });
}

export function prepareRevisionDelta(db: Database, baseline: BaselineBinding, revision: string, files: readonly FileDelta[],
  parent: Omit<VersionParent, 'before'>, signal?: AbortSignal, timing?: ScanTiming, origins?: ReadonlyMap<string, string>): PreparedRevision {
  return prepareDeltas(db, baseline, [{ revision, files, parent, origins }], signal, timing)[0]!;
}

export function prepareRevisionDeltas(db: Database, baseline: BaselineBinding, first: RevisionDeltaInput, second: RevisionDeltaInput,
  signal?: AbortSignal, timing?: ScanTiming): [PreparedRevision, PreparedRevision] {
  const result = prepareDeltas(db, baseline, [first, second], signal, timing);
  return [result[0]!, result[1]!];
}

export function prepareVersionStart(baseline: InitialBinding, revision: string, tree: Tree, goalId: string, source: VersionSource,
  signal?: AbortSignal): PreparedRevision {
  return prepare(baseline, revision, tree, goalId, source, 'start', null, signal);
}

type BaselineIndexInput = InitialBinding & { entries: readonly TreeEntry[] };
function baselineRevision(baseline: BaselineIndexInput, goalId: string, signal?: AbortSignal, legacy = false): PreparedRevision {
  const tree: Tree = new Map();
  for (const entry of baseline.entries) tree.set(entry.path, entry);
  if (tree.size !== baseline.entries.length) throw corrupt(baseline.tree, 'duplicate baseline path');
  return prepare(baseline, baseline.tree, tree, goalId, { kind: 'baseline', id: baseline.tree }, 'baseline', null, signal, legacy);
}
function stageBaseline(db: Database, baseline: BaselineIndexInput, goalId: string, signal?: AbortSignal, assertAuthority?: () => void): RevisionReference {
  return stage(db, baselineRevision(baseline, goalId, signal, goalFormat(db, goalId) === firstVersionGraphFormat), signal, undefined, assertAuthority);
}
export function stageVersionBaseline(db: Database, baseline: BaselineIndexInput, goalId: string, signal?: AbortSignal,
  assertAuthority?: () => void): RevisionReference {
  if (db.inTransaction) throw new Error('Baseline staging requires independent transactions.');
  return stageBaseline(db, baseline, goalId, signal, assertAuthority);
}
export function confirmVersionBaseline(db: Database, baseline: BaselineBinding, goalId: string, receipt?: RevisionReference): void {
  if (!db.inTransaction) throw new Error('Baseline confirmation requires the control transaction.');
  const binding = scoped(baseline, goalId);
  const existing = db.query('SELECT 1 FROM workspace_version_baselines WHERE goal_id=?').get(goalId);
  if (!receipt) {
    if (existing) {
      const { version } = openedRoot(db, bind(db, binding, baseline.tree), baseline.tree);
      if (!version.proof) return;
      throw corrupt(baseline.tree, 'missing authenticated baseline stage receipt');
    }
    const row = stageRow(db, goalId, baseline.tree);
    if (row?.sealed !== 1) throw corrupt(baseline.tree, 'baseline preparation has not completed');
    receipt = auditedJson<RevisionReference>(row.ref, baseline.tree);
    if (receipt.proof) throw corrupt(baseline.tree, 'missing authenticated baseline stage receipt');
  }
  if (receipt.kind !== 'baseline' || receipt.revision !== baseline.tree || !sameScope(receipt, binding)) {
    throw corrupt(baseline.tree, 'staged baseline binding differs');
  }
  if (!existing) db.run('INSERT INTO workspace_version_baselines VALUES (?,?,?,?)',
    [goalId, receipt.baselineTree, receipt.workingTree, receipt.rootIdentity]);
  attach(db, receipt);
}
export function initializeVersionBaseline(db: Database, baseline: BaselineIndexInput, goalId: string): void {
  const receipt = stageBaseline(db, baseline, goalId);
  write(db, () => confirmVersionBaseline(db, baseline, goalId, receipt));
}

function sameScope(a: Bound, b: Bound): boolean {
  return a.goalId === b.goalId && a.baselineTree === b.baselineTree && a.rootIdentity === b.rootIdentity && a.workingTree === b.workingTree;
}
type StageRow = { ref: string; owner_pid: number; owner_identity: string; sealed: number; receipt?: Readonly<MerkleRevisionRoot>; pageCount?: number };
function stageRow(db: Database, goal: string, revision: string): StageRow | null {
  const row = db.query<StageRow, [string, string]>('SELECT ref,owner_pid,owner_identity,sealed FROM workspace_version_stages WHERE goal_id=? AND revision=?')
    .get(goal, revision);
  if (!row?.ref.startsWith('{"ref":')) return row;
  const { ref, pageCount } = auditedJson<{ ref: RevisionReference; pageCount: number }>(row.ref, revision);
  validateRef(ref);
  const { root: receipt, ...intent } = ref;
  if (ref.proof !== 'merkle' || !receipt || !Number.isSafeInteger(pageCount) || pageCount < 0) {
    throw corrupt(revision, 'invalid staged Merkle receipt or page manifest');
  }
  return { ...row, ref: JSON.stringify(intent), receipt, pageCount };
}
type RootRow = { mapping: string; seal: string; parent_seal: string | null };
type Committable = { version: Version; root: RootRow | undefined };
const rootSeal = (version: Version, mapping: string, parent: string | null) =>
  digest(JSON.stringify(['workspace-merkle-root', 1, version.goalId, version.revision,
    version.proof ? refSeal(version, version.parentSeal, version.depth) : version.seal, parent, mapping]));
function rootRow(db: Database, version: Version): RootRow | undefined {
  const row = rootsPresent(db) && db.query<RootRow, [string, string]>(`SELECT mapping,seal,parent_seal FROM workspace_version_roots
    WHERE goal_id=? AND revision=?`).get(version.goalId, version.revision);
  if (!row) return;
  if (!hashPattern.test(row.mapping) || (row.parent_seal === null) !== (version.parent === null) ||
      (version.mapping && (version.mapping !== row.mapping || version.mappingSeal !== row.seal)) ||
      row.seal !== rootSeal(version, row.mapping, row.parent_seal)) throw corrupt(version.revision, 'page root binding differs');
  return row;
}
function checkedRoot(db: Database, version: Version, parent: RootRow | undefined): RootRow {
  const root = rootRow(db, version);
  if (!root) throw corrupt(version.revision, 'missing immutable page root');
  if (root.parent_seal !== (parent?.seal ?? null)) throw corrupt(version.revision, 'parent page root binding differs');
  new MerklePages(db, { revision: version.revision }).assertRoot(root.mapping);
  return root;
}
function openedRoot(db: Database, scope: Bound, revision: string | Version, allowLegacy = true): Committable {
  const version = typeof revision === 'string' ? header(db, scope, revision) : revision;
  const parent = parentOf(db, scope, version);
  // An interrupted upgrade may have built roots, but it has not changed what format 10 reads.
  if (allowLegacy && !version.proof && goalFormat(db, scope.goalId) === firstVersionGraphFormat) return { version, root: undefined };
  return { version, root: checkedRoot(db, version, parent && rootRow(db, parent)) };
}
function provisionalVersion(db: Database, ref: RevisionReference, parent?: Version): Version {
  if (parent && !ref.proof && (parent.tree !== ref.parentTree || parent.image !== ref.parentImage)) {
    throw corrupt(ref.revision, 'prepared parent image differs');
  }
  const depth = ref.proof ? -1 : !parent ? 0 : completeSnapshot(db, ref, parent) ? 1 : parent.depth + 1;
  if (depth > replayLimit) throw corrupt(ref.revision, 'legacy stage exceeds the verified replay limit');
  const parentSeal = parent?.seal ?? null;
  return { ...ref, depth, parentSeal, seal: refSeal(ref, parentSeal, depth) };
}
function committable(db: Database, scope: Bound, revision: string, visiting?: Set<string>): Committable {
  const committed = visible(db, scope, revision);
  if (committed) return openedRoot(db, scope, committed, false);
  const row = stageRow(db, scope.goalId, revision);
  if (!row || row.sealed !== 1) throw missing(revision);
  if (visiting?.has(revision)) throw corrupt(revision, 'cyclic staged ancestry');
  (visiting ??= new Set()).add(revision);
  const ref = auditedJson<RevisionReference>(row.ref, revision);
  validateRef(ref);
  if (ref.revision !== revision || !sameScope(ref, scope)) throw corrupt(revision, 'staged goal binding differs');
  const parent = ref.parent ? committable(db, scope, ref.parent, visiting) : undefined;
  const version = provisionalVersion(db, ref, parent?.version);
  const root = checkedRoot(db, version, parent?.root);
  return { version: sealVersionRoot(version, root, row.receipt), root };
}
function sealVersionRoot(version: Version, root: RootRow | undefined, receipt: Readonly<MerkleRevisionRoot> | undefined): Version {
  if (!version.proof) return version;
  if (!root || !receipt || root.seal !== receipt.seal || root.mapping !== receipt.mapping || root.parent_seal !== receipt.parentSeal) {
    throw corrupt(version.revision, 'page root differs from its staged receipt');
  }
  return { ...version, mapping: root.mapping, mappingSeal: root.seal, pagesDigest: receipt.pagesDigest,
    seal: refSeal(version, version.parentSeal, version.depth, root.mapping, JSON.stringify([root.seal, receipt.pagesDigest])) };
}
function proofMatches(resolved: Committable, expected: Readonly<MerkleRevisionRoot> | undefined): boolean {
  if (!resolved.version.proof) return expected === undefined;
  const root = resolved.root;
  return !!root && !!expected && expected.mapping === root.mapping && expected.seal === root.seal &&
    expected.parentSeal === root.parent_seal && expected.pagesDigest === resolved.version.pagesDigest;
}
function assertReceipt(resolved: Committable, receipt: RevisionReference, revision: string): void {
  validateRef(receipt);
  if (receipt.revision !== revision || refText(receipt) !== refText(resolved.version) || !proofMatches(resolved, receipt.root)) {
    throw corrupt(revision, 'prepared parent receipt differs');
  }
}
function sealedRef(ref: RevisionReference, root: RootRow, pagesDigest: string): RevisionReference {
  return Object.freeze({ ...ref, root: Object.freeze({ mapping: root.mapping, seal: root.seal, parentSeal: root.parent_seal, pagesDigest }) });
}
function verifyStagePages(db: Database, version: RevisionReference, expected: number): void {
  // Page bodies were authenticated when stored. The stage claims prohibit updates/deletion
  // of those exact rows until confirmation; this indexed check also catches missing storage.
  const evidence = db.query<{ count: number; missing: number | null }, [string, string]>(`SELECT count(*) AS count,
    sum(p.digest IS NULL) AS missing FROM workspace_version_stage_pages c LEFT JOIN ${merklePageTable} p ON p.digest=c.digest
    WHERE c.goal_id=? AND c.revision=?`).get(version.goalId, version.revision);
  if (evidence?.count !== expected || evidence?.missing) throw corrupt(version.revision, 'missing staged Merkle page or page claim');
}
function saveRoot(db: Database, version: Version, mapping: string, parent: RootRow | undefined): RootRow {
  const parentSeal = parent?.seal ?? null;
  const seal = rootSeal(version, mapping, parentSeal);
  db.query('INSERT INTO workspace_version_roots VALUES (?,?,?,?,?)')
    .run(version.goalId, version.revision, mapping, seal, parentSeal);
  return { mapping, seal, parent_seal: parentSeal };
}
function pageTree(pages: MerklePages, root: string, signal?: AbortSignal): Tree {
  const tree: Tree = new Map();
  const origins = new Map<string, string>();
  for (const row of pages.rows(root)) {
    signal?.throwIfAborted();
    if (row.entry) tree.set(row.path, decode(row.path, row.entry));
    if (row.origin !== null) origins.set(row.path, row.origin);
  }
  setBaselineIdentities(tree, origins);
  return tree;
}
function initialMapping(pages: MerklePages, { entries, origins, committedIgnore }: InitialImage): string {
  // Inserting a local-only rule into the bulk sort would shift every subsequent leaf boundary.
  // Pack the committed namespace first and path-copy just the overlay's lookup and listing pages.
  function* rows(): IterableIterator<MerkleRow> {
    for (const [path, value] of entries) {
      const entry = path === '.gitignore' && committedIgnore !== undefined ? committedIgnore : value;
      const origin = origins?.get(path) ?? null;
      if (entry || origin !== null) yield { path, entry, origin };
    }
    for (const [path, origin] of origins ?? []) if (!entries.has(path)) yield { path, entry: null, origin };
  }
  const mapping = pages.build(rows());
  return committedIgnore === undefined ? mapping : pages.edit(mapping, [{ path: '.gitignore', entry: entries.get('.gitignore')! }]);
}

function createRoot(db: Database, version: Version, parent: RootRow | undefined, signal?: AbortSignal,
  onStoredPage?: (digest: string) => void, initial?: InitialImage): RootRow {
  const pages = new MerklePages(db, { revision: version.revision, signal, onStoredPage });
  const rows = checkedChanges(db, version, version);
  if (initial) {
    for (const [path] of rows) throw corrupt(version.revision, `unexpected initial change at ${path}`);
    return saveRoot(db, version, initialMapping(pages, initial), parent);
  }
  function* buildRows(): IterableIterator<MerkleRow> {
    for (const [path, , entry, , origin] of rows) yield { path, entry, origin };
  }
  const mapping = !parent ? pages.build(buildRows()) : pages.edit(parent.mapping,
    (function* () {
      for (const [path, before, after, was, now] of rows) {
        signal?.throwIfAborted();
        if (!version.proof) {
          // The original ordered migration proof and the imported parent are independently verified.
          const entry = pages.entry(parent!.mapping, path);
          if (!samePacked(before, entry?.path === path ? encode(entry) : null) || was !== pages.origin(parent!.mapping, path)) {
            throw corrupt(version.revision, `preimage differs at ${path}`);
          }
        }
        if (!samePacked(before, after) || was !== now) {
          yield { path, ...(!samePacked(before, after) && { entry: after }), ...(was !== now && { origin: now }) };
        }
      }
    })());
  return saveRoot(db, version, mapping, parent);
}
const refText = (r: RevisionReference) => JSON.stringify([r.goalId, r.revision, refSeal(r, null)]);
type IndexedRow = { position: number; path: string; path_key: string; parent_key: string; body: string; seal: string };
type BodyTable = 'workspace_version_entries' | 'workspace_version_snapshot_entries';
function indexRow(db: Database, table: BodyTable, scope: Bound, revision: string, position: number, body: string, path: string): void {
  db.query(`INSERT INTO ${table} VALUES (?,?,?,?,?,?,?,?)`).run(scope.goalId, revision, pathKey(path), pathKey(parentPath(path)),
    position, path, body, rowSeal(scope.goalId, revision, position, body));
}
function checkedRow(scope: Bound, revision: string, indexed: IndexedRow): ChangeRow {
  if (indexed.seal !== rowSeal(scope.goalId, revision, indexed.position, indexed.body)) throw corrupt(revision, 'path row digest differs');
  const change = parseRow(indexed.body, revision);
  if (indexed.path !== change[0] || indexed.path_key !== pathKey(change[0]) || indexed.parent_key !== pathKey(parentPath(change[0]))) {
    throw corrupt(revision, 'path index disagrees with sealed path');
  }
  return change;
}

type ChunkRow = { position: number; digest: string; entries: number; bytes: number; first_path: string; last_path: string };
function checkChunks(db: Database, ref: RevisionReference): void {
  let next = 0, rows = 0, bytes = 0, last: string | undefined;
  const digestOfChunks = createHash('sha256');
  for (const chunk of db.query<ChunkRow, [string, string]>(`SELECT position,digest,entries,bytes,first_path,last_path
    FROM workspace_version_stage_chunks WHERE goal_id=? AND revision=? ORDER BY position`).iterate(ref.goalId, ref.revision)) {
    if (chunk.position !== next++ || chunk.entries < 1 || chunk.entries > chunkEntries ||
        (last !== undefined && last >= chunk.first_path) || chunk.first_path > chunk.last_path) throw corrupt(ref.revision, 'out-of-order stage chunk');
    last = chunk.last_path;
    digestOfChunks.update(chunk.digest).update('\n');
    rows += chunk.entries;
    bytes += chunk.bytes;
  }
  if (next !== ref.chunks || rows !== ref.entries || bytes !== ref.bytes || digestOfChunks.digest('hex') !== ref.digest) {
    throw corrupt(ref.revision, 'staged chunks are incomplete or differ from the prepared digest');
  }
}
function sameDenseImage(db: Database, revision: string, mapping: string, expected: DensePreimage, signal?: AbortSignal): boolean {
  let entries = 0, origins = 0;
  for (const { path, entry, origin } of new MerklePages(db, { revision, signal }).rows(mapping)) {
    signal?.throwIfAborted();
    if (entry) entries++;
    if (origin !== null) origins++;
    if (!samePacked(entry, expected.entries.get(path) ?? null) || origin !== (expected.origins?.get(path) ?? null)) return false;
  }
  return entries === expected.entries.size && origins === (expected.origins?.size ?? 0);
}

function stage(db: Database, prepared: PreparedRevision, signal?: AbortSignal, batchComplete?: () => void,
  assertAuthority?: () => void): RevisionReference {
  const evidence = preparedBodies.get(prepared);
  if (!evidence) throw corrupt(prepared.ref.revision, 'version body was not prepared by the canonical encoder');
  const { ref, chunks } = prepared;
  validateRef(ref);
  signal?.throwIfAborted();
  const verifiedParent = ref.proof && ref.parent ? storageRead(db, () => {
    const parent = committable(db, bind(db, ref, ref.revision), ref.parent!);
    if (!parent.root) throw corrupt(ref.revision, 'missing immutable parent page root');
    if (evidence.parentReceipt) assertReceipt(parent, evidence.parentReceipt, ref.parent!);
    if ((evidence.parentRootSeal && parent.root.seal !== evidence.parentRootSeal) ||
      (evidence.parentVersionSeal && parent.version.seal !== evidence.parentVersionSeal)) throw corrupt(ref.revision, 'prepared parent image differs');
    if (evidence.parent && !sameDenseImage(db, ref.revision, parent.root.mapping, evidence.parent, signal)) {
      throw corrupt(ref.revision, 'prepared parent image differs');
    }
    return { root: parent.root.seal, version: parent.version.seal };
  }) : undefined;
  let position = 0, nextChunk = 0, previous: string | undefined;
  const serialized = JSON.stringify(ref);
  const owner = processIdentity(process.pid);
  const fresh = write(db, () => {
    initializeVersionStore(db);
    assertObjectMaintenanceClear(db);
    assertAuthority?.();
    const current = visible(db, ref, ref.revision);
    if (current) {
      if (refText(current) !== refText(ref)) throw reused(ref.revision);
      const { root } = openedRoot(db, ref, current);
      if (ref.proof && root?.parent_seal !== (verifiedParent?.root ?? null)) throw reused(ref.revision);
      if (evidence.initial && !sameDenseImage(db, ref.revision, root!.mapping, evidence.initial, signal)) throw reused(ref.revision);
      return ref.proof ? sealedRef(ref, root!, current.pagesDigest!) : ref;
    }
    const old = stageRow(db, ref.goalId, ref.revision);
    if (old) {
      if (old.ref !== serialized) throw reused(ref.revision);
      if (old.sealed === 1) {
        checkChunks(db, ref);
        if (!ref.proof) return ref;
        const { root } = committable(db, ref, ref.revision);
        if (root?.parent_seal !== (verifiedParent?.root ?? null)) throw reused(ref.revision);
        if (evidence.initial && !sameDenseImage(db, ref.revision, root.mapping, evidence.initial, signal)) throw reused(ref.revision);
        verifyStagePages(db, ref, old.pageCount!);
        return sealedRef(ref, root!, old.receipt!.pagesDigest);
      }
      // A fresh capture authorized by the same goal may resume the identical durable prefix.
      // The capture-authority callback fences any displaced worker, including same-PID workers.
      if (ref.kind === 'baseline' && old.sealed === 0 && assertAuthority) {
        for (const row of db.query<ChunkRow, [string, string]>(`SELECT * FROM workspace_version_stage_chunks
          WHERE goal_id=? AND revision=? ORDER BY position`).iterate(ref.goalId, ref.revision)) {
          const expected = chunks[nextChunk];
          if (row.position !== nextChunk++ || expected === undefined || digest(expected) !== row.digest ||
              row.bytes !== Buffer.byteLength(expected) || (previous !== undefined && previous >= row.first_path)) {
            throw corrupt(ref.revision, 'staged baseline prefix differs from the verified capture');
          }
          previous = row.last_path;
          position += row.entries;
        }
        db.run('UPDATE workspace_version_stages SET owner_pid=?,owner_identity=? WHERE goal_id=? AND revision=?',
          [process.pid, owner, ref.goalId, ref.revision]);
        return true as const;
      }
      throw new ContributionError('RECOVERY_REQUIRED', `Unfinished version stage for ${ref.revision} must settle before retry.`);
    }
    if (ref.kind !== 'baseline') bind(db, ref, ref.revision);
    db.run('INSERT INTO workspace_version_stages VALUES (?,?,?,?,?,0)', [ref.goalId, ref.revision, serialized, process.pid, owner]);
    return true as const;
  });
  if (fresh !== true) return fresh;
  function checkOwner() {
    assertObjectMaintenanceClear(db);
    assertAuthority?.();
    const row = stageRow(db, ref.goalId, ref.revision);
    if (row?.ref !== serialized || row.owner_pid !== process.pid || row.owner_identity !== owner || row.sealed) {
      throw corrupt(ref.revision, 'stage ownership changed');
    }
  }
  for (let i = nextChunk; i < chunks.length; i++) {
    signal?.throwIfAborted();
    const chunk = chunks[i]!;
    const rows = auditedJson<unknown>(chunk, ref.revision);
    if (!Array.isArray(rows) || !rows.length || rows.length > chunkEntries || Buffer.byteLength(chunk) > 4 * 1024 * 1024 ||
        JSON.stringify(rows) !== chunk) throw corrupt(ref.revision, 'invalid staged chunk');
    write(db, () => {
      checkOwner();
      const first = position;
      let firstPath = '';
      for (const data of rows) {
        const body = JSON.stringify(data);
        const change = parseRow(body, ref.revision);
        const [path, before, after, originBefore, originAfter] = change;
        if (previous !== undefined && previous >= path || ref.kind !== 'delta' && (before || originBefore || (!after && !originAfter))) {
          throw corrupt(ref.revision, 'invalid change order or origin');
        }
        if (position === first) firstPath = path;
        indexRow(db, 'workspace_version_entries', ref, ref.revision, position++, body, path);
        previous = path;
      }
      db.run('INSERT INTO workspace_version_stage_chunks VALUES (?,?,?,?,?,?,?,?)',
        [ref.goalId, ref.revision, i, digest(chunk), rows.length, Buffer.byteLength(chunk), firstPath, previous!]);
    });
    batchComplete?.();
  }
  signal?.throwIfAborted();
  return write(db, () => {
    checkOwner();
    let receipt = ref, body = serialized;
    if (ref.proof) {
      const parent = ref.parent ? committable(db, ref, ref.parent) : undefined;
      if (parent?.root?.seal !== verifiedParent?.root || parent?.version.seal !== verifiedParent?.version) {
        throw corrupt(ref.revision, 'prepared parent page root changed');
      }
      const produced = new Set<string>();
      const root = createRoot(db, provisionalVersion(db, ref, parent?.version), parent?.root, signal, hash => { produced.add(hash); }, evidence.initial);
      const pages = [...produced].sort();
      const claim = db.query('INSERT INTO workspace_version_stage_pages VALUES (?,?,?)');
      for (const hash of pages) claim.run(ref.goalId, ref.revision, hash);
      receipt = sealedRef(ref, root, digest(JSON.stringify(pages)));
      body = JSON.stringify({ ref: receipt, pageCount: pages.length });
    } else checkChunks(db, ref);
    db.run('UPDATE workspace_version_stages SET sealed=1,ref=? WHERE goal_id=? AND revision=?', [body, ref.goalId, ref.revision]);
    return receipt;
  });
}

export function stageRevision(db: Database, prepared: PreparedRevision, signal: AbortSignal, batchComplete: () => void): RevisionReference {
  if (db.inTransaction) throw new Error('Version staging requires independent transactions.');
  return stage(db, prepared, signal, batchComplete);
}
function removeRows(db: Database, table: BodyTable | 'workspace_version_stage_chunks', goalId: string, revision: string, guard: () => boolean): void {
  let more: boolean;
  do {
    more = write(db, () => guard() && db.run(`DELETE FROM ${table} WHERE goal_id=? AND revision=? AND position IN
      (SELECT position FROM ${table} WHERE goal_id=? AND revision=? ORDER BY position LIMIT 256)`, [goalId, revision, goalId, revision]).changes === 256);
  } while (more);
}
export function discardStagedRevision(db: Database, revision: string, goalId: string): void {
  if (!present(db)) return;
  const unfinished = () => {
    if (db.query('SELECT 1 FROM workspace_versions WHERE goal_id=? AND revision=?').get(goalId, revision)) return false;
    assertObjectMaintenanceClear(db);
    return true;
  };
  // Unseal before deleting any paths, so a confirmation can never publish midway through cleanup.
  write(db, () => {
    if (!unfinished()) return;
    db.run('UPDATE workspace_version_stages SET sealed=-1 WHERE goal_id=? AND revision=?', [goalId, revision]);
    if (rootsPresent(db)) {
      db.run('DELETE FROM workspace_version_roots WHERE goal_id=? AND revision=?', [goalId, revision]);
      db.run('DELETE FROM workspace_version_stage_pages WHERE goal_id=? AND revision=?', [goalId, revision]);
    }
  });
  removeRows(db, 'workspace_version_entries', goalId, revision, unfinished);
  removeRows(db, 'workspace_version_stage_chunks', goalId, revision, unfinished);
  write(db, () => { if (unfinished()) db.run('DELETE FROM workspace_version_stages WHERE goal_id=? AND revision=?', [goalId, revision]); });
}

function attach(db: Database, ref: RevisionReference): void {
  validateRef(ref);
  const binding = bind(db, ref, ref.revision);
  const { root: receipt, ...intent } = ref;
  const existing = visible(db, binding, ref.revision);
  if (existing) {
    if (refText(existing) !== refText(ref) || !proofMatches(openedRoot(db, binding, existing), receipt)) throw reused(ref.revision);
    return;
  }
  assertObjectMaintenanceClear(db);
  const stage = stageRow(db, ref.goalId, ref.revision);
  if (stage?.sealed !== 1 || stage.ref !== JSON.stringify(intent) || (ref.proof && !receipt)) {
    throw corrupt(ref.revision, 'missing authenticated stage receipt');
  }
  checkChunks(db, ref);
  const parent = ref.parent ? openedRoot(db, binding, ref.parent) : undefined;
  const provisional = provisionalVersion(db, intent, parent?.version);
  const root = !ref.proof && goalFormat(db, ref.goalId) === firstVersionGraphFormat ? undefined : checkedRoot(db, provisional, parent?.root);
  const version = sealVersionRoot(provisional, root, stage.receipt);
  if (!proofMatches({ version, root }, receipt)) throw corrupt(ref.revision, 'missing authenticated stage receipt');
  if (ref.proof) verifyStagePages(db, version, stage.pageCount!);
  db.run('INSERT INTO workspace_versions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [ref.goalId, ref.revision, ref.baselineTree,
    ref.workingTree, ref.rootIdentity, ref.kind, ref.parent, ref.parentTree, ref.parentImage, version.parentSeal, JSON.stringify(ref.source),
    version.mapping ?? ref.tree!, ref.proof ? JSON.stringify([version.mappingSeal, version.pagesDigest]) : ref.image!,
    ref.digest, ref.entries, ref.chunks, ref.bytes, version.depth, version.seal]);
  db.run('DELETE FROM workspace_version_stages WHERE goal_id=? AND revision=?', [ref.goalId, ref.revision]);
  if (ref.proof) db.run('DELETE FROM workspace_version_stage_pages WHERE goal_id=? AND revision=?', [ref.goalId, ref.revision]);
}

export function confirmStagedRevision(db: Database, ref: RevisionReference): void {
  if (!db.inTransaction) throw new Error('Version confirmation requires the control transaction.');
  if (ref.kind === 'baseline') throw corrupt(ref.revision, 'baseline needs scoped confirmation');
  attach(db, ref);
}
export function insertRevision(db: Database, prepared: PreparedRevision): void {
  if (prepared.ref.kind === 'baseline') throw corrupt(prepared.ref.revision, 'baseline needs scoped confirmation');
  const receipt = stage(db, prepared);
  write(db, () => confirmStagedRevision(db, receipt));
}

type Snapshot = { state: number; format: number; entries: number; image: string; seal: string };
const snapshotSeal = (version: Version, entries: number) => digest(JSON.stringify([format, version.seal, version.image, entries]));
function snapshotRow(db: Database, scope: Bound, revision: string): Snapshot | null {
  return db.query<Snapshot, [string, string]>(`SELECT state,format,entries,image,seal
    FROM workspace_version_snapshots WHERE goal_id=? AND revision=?`).get(scope.goalId, revision);
}
function completeSnapshot(db: Database, scope: Bound, version: Version): Snapshot | undefined {
  const row = snapshotRow(db, scope, version.revision);
  if (!row || row.state === 0 || row.state === 2) return;
  if (row.state !== 1) throw corrupt(version.revision, 'unknown snapshot state');
  if (row.format !== format || !Number.isSafeInteger(row.entries) || row.entries < 0 || row.image !== version.image ||
      row.seal !== snapshotSeal(version, row.entries)) throw corrupt(version.revision, 'snapshot header differs from its version');
  return row;
}
function* versionRows<Row>(db: Database, sql: string, scope: Bound, revision: string): IterableIterator<Row> {
  // Ordered replay advances several cursors for the same SQL independently.
  const statement = db.prepare<Row, [string, string]>(sql);
  try { yield* statement.iterate(scope.goalId, revision); }
  finally { statement.finalize(); }
}
function bodyRows(db: Database, table: BodyTable, scope: Bound, revision: string): IterableIterator<IndexedRow> {
  return versionRows(db, `SELECT position,path,path_key,parent_key,body,seal FROM ${table}
    WHERE goal_id=? AND revision=? ORDER BY position`, scope, revision);
}
function* checkedChanges(db: Database, scope: Bound, version: RevisionReference): IterableIterator<ChangeRow> {
  const chunks = versionRows<ChunkRow>(db, `SELECT position,digest,entries,bytes,first_path,last_path
    FROM workspace_version_stage_chunks WHERE goal_id=? AND revision=? ORDER BY position`, scope, version.revision);
  const hash = createHash('sha256');
  let position = 0, nextChunk = 0, bytes = 0, previous: string | undefined;
  let chunk: ChunkRow | undefined, count = 0, size = 0;
  let running: Hash;
  try {
    for (const row of bodyRows(db, 'workspace_version_entries', scope, version.revision)) {
      if (!chunk) {
        const next = chunks.next();
        if (next.done || next.value.position !== nextChunk++ || next.value.entries < 1 || next.value.entries > chunkEntries) {
          throw corrupt(version.revision, 'missing or invalid log chunk');
        }
        chunk = next.value;
        running = createHash('sha256').update('[');
        size = 2;
        if (chunk.first_path !== row.path) throw corrupt(version.revision, 'log chunk starts at the wrong path');
      }
      if (row.position !== position++ || previous !== undefined && previous >= row.path) throw corrupt(version.revision, 'unordered log rows');
      previous = row.path;
      const change = checkedRow(scope, version.revision, row);
      const sep = count++ ? ',' : '';
      running!.update(sep).update(row.body);
      size += Buffer.byteLength(row.body) + sep.length;
      if (count === chunk.entries) {
        const actual = running!.update(']').digest('hex');
        if (actual !== chunk.digest || chunk.last_path !== row.path || chunk.bytes !== size) throw corrupt(version.revision, 'log chunk digest differs');
        hash.update(actual).update('\n');
        bytes += size;
        count = 0;
        chunk = undefined;
      }
      yield change;
    }
    if (chunk || !chunks.next().done || position !== version.entries || nextChunk !== version.chunks || bytes !== version.bytes ||
        hash.digest('hex') !== version.digest) throw corrupt(version.revision, 'log is incomplete or corrupt');
  } finally {
    chunks.return?.();
  }
}
function* checkedSnapshotRows(db: Database, scope: Bound, version: Version, entries: number): IterableIterator<ChangeRow> {
  let position = 0, previous: string | undefined;
  for (const row of bodyRows(db, 'workspace_version_snapshot_entries', scope, version.revision)) {
    const change = checkedRow(scope, version.revision, row);
    const [path, before, after, originBefore, originAfter] = change;
    if (row.position !== position++ || previous !== undefined && previous >= path || before || originBefore || (!after && !originAfter)) {
      throw corrupt(version.revision, 'unordered or invalid snapshot rows');
    }
    previous = path;
    yield change;
  }
  if (position !== entries) throw corrupt(version.revision, 'incomplete snapshot');
}
function snapshotImage(db: Database, scope: Bound, version: Version, entries: number, signal?: AbortSignal) {
  const tree: Tree = new Map();
  const origins = new Map<string, string>();
  for (const [path, , after, , originAfter] of checkedSnapshotRows(db, scope, version, entries)) {
    signal?.throwIfAborted();
    if (after) tree.set(path, decode(path, after));
    if (originAfter !== null) origins.set(path, originAfter);
  }
  verifyImage(version, tree, origins, signal);
  return { tree, origins };
}
function verifyImage(version: Version, tree: Tree, origins: ReadonlyMap<string, string>, signal?: AbortSignal): void {
  const image = imageDigests(tree, origins, signal);
  if (version.tree !== image.tree || version.image !== image.image) throw corrupt(version.revision, 'canonical tree digest differs');
}

function legacyMaterialize(db: Database, scope: Bound, revision: string): Tree {
  const chain = [...ancestry(db, scope, revision)].reverse();
  const tree: Tree = new Map();
  const origins = new Map<string, string>();
  for (const version of chain) {
    if (version.proof) throw corrupt(version.revision, 'not a legacy graph version');
    applyLegacyRows(db, version, tree, origins);
  }
  return tree;
}
function applyLegacyRows(db: Database, version: Version, tree: Tree, origins: Map<string, string>): void {
  for (const [path, before, after, was, now] of checkedChanges(db, version, version)) {
    if (!samePacked(encode(tree.get(path)), before) || (origins.get(path) ?? null) !== was) {
      throw corrupt(version.revision, `preimage differs at ${path}`);
    }
    if (after) tree.set(path, decode(path, after)); else tree.delete(path);
    if (now !== null) origins.set(path, now); else origins.delete(path);
  }
  checkTree(tree);
  verifyImage(version, tree, origins);
  setBaselineIdentities(tree, origins);
}

/** Original proof reader: ignores imported roots and adaptive snapshots. */
export function legacyGraphRevisionTree(db: Database, baseline: ReadBaseline, rev: string, goalId: string): Tree {
  return stable(db, () => legacyMaterialize(db, scopeOf(db, baseline, rev, goalId), rev));
}

type LegacyImage = { tree: Tree; origins: Map<string, string> };
const verifiedLegacyImages = new WeakMap<Tree, string>();

/** Visit parent before child. The callback borrows the map for the duration of the call. */
export function visitLegacyVersionTrees(db: Database, baseline: BaselineBinding, goalId: string,
  visit: (revision: string, tree: Tree) => void, resume?: (revision: string) => (() => Tree) | Tree | undefined): void {
  const scope = bind(db, scoped(baseline, goalId), baseline.tree);
  const versions = new Map<string, Version>();
  const children = new Map<string, string[]>();
  const revisions: string[] = [];
  for (const { revision } of db.query<{ revision: string }, [string]>(`SELECT revision FROM workspace_versions
    WHERE goal_id=? ORDER BY revision`).iterate(goalId)) {
    const version = header(db, scope, revision);
    if (version.proof) throw corrupt(revision, 'not a legacy graph version');
    versions.set(revision, version);
    if (!version.parent) { revisions.push(revision); continue; }
    const siblings = children.get(version.parent);
    if (siblings) siblings.push(revision); else children.set(version.parent, [revision]);
  }
  if (versions.size && !versions.has(scope.baselineTree)) throw corrupt(scope.baselineTree, 'missing legacy baseline version');
  const images = new Map<string, { left: number; result: LegacyImage | (() => Tree) }>();
  let visited = 0;
  revisions.reverse();
  while (revisions.length) {
    const version = versions.get(revisions.pop()!)!;
    visited++;
    const next = children.get(version.revision);
    if (next) for (let i = next.length - 1; i >= 0; i--) revisions.push(next[i]!);
    const resumed = resume?.(version.revision);
    let previous: LegacyImage | undefined;
    if (version.parent) {
      const parent = versions.get(version.parent)!;
      if (parent.seal !== version.parentSeal || parent.tree !== version.parentTree || parent.image !== version.parentImage) {
        throw corrupt(version.revision, 'parent identity or image differs');
      }
      const held = images.get(version.parent)!;
      if (--held.left === 0) images.delete(version.parent);
      if (!resumed) {
        if (typeof held.result === 'function') {
          const tree = held.result();
          const origins = new Map(baselineIdentities(tree));
          setBaselineIdentities(tree, origins);
          held.result = { tree, origins };
        }
        previous = held.left ? { tree: new Map(held.result.tree), origins: new Map(held.result.origins) } : held.result;
      }
    }
    if (resumed) {
      if (next) images.set(version.revision, { result: typeof resumed === 'function' ? resumed : () => resumed, left: next.length });
      continue;
    }
    const image = previous ?? { tree: new Map(), origins: new Map() };
    applyLegacyRows(db, version, image.tree, image.origins);
    verifiedLegacyImages.set(image.tree, version.seal);
    try { visit(version.revision, image.tree); }
    finally { verifiedLegacyImages.delete(image.tree); }
    if (next) images.set(version.revision, { result: image, left: next.length });
  }
  if (visited !== versions.size) throw corrupt(scope.baselineTree, 'legacy graph contains missing or cyclic ancestry');
}

export function importVersionRoot(db: Database, baseline: BaselineBinding, revision: string, goalId: string, tree?: Tree, staged = false): void {
  write(db, () => {
    initializeVersionStore(db);
    assertObjectMaintenanceClear(db);
    const scope = staged ? scoped(baseline, goalId) : bind(db, scoped(baseline, goalId), revision);
    let version: Version;
    let parent: Committable | undefined;
    if (staged) {
      const row = stageRow(db, goalId, revision);
      if (row?.sealed !== 1) throw corrupt(revision, 'legacy stage is not sealed');
      const ref = auditedJson<RevisionReference>(row.ref, revision);
      validateRef(ref);
      if (ref.proof || ref.revision !== revision || !sameScope(ref, scope)) throw corrupt(revision, 'legacy stage binding differs');
      parent = ref.parent ? committable(db, scope, ref.parent) : undefined;
      version = provisionalVersion(db, ref, parent?.version);
    } else {
      version = header(db, scope, revision);
      if (version.proof) throw corrupt(revision, 'not a legacy graph version');
      const ancestor = parentOf(db, scope, version);
      if (ancestor) parent = openedRoot(db, scope, ancestor.revision, false);
    }
    if (parent && !parent.root) throw corrupt(revision, 'missing imported parent page root');
    if (rootRow(db, version)) {
      checkedRoot(db, version, parent?.root);
      return;
    }
    if (tree) {
      if (verifiedLegacyImages.get(tree) !== version.seal) {
        checkTree(tree);
        verifyImage(version, tree, baselineIdentities(tree) ?? new Map());
      }
    } else {
      const actual = parent?.root ? pageTree(new MerklePages(db, { revision }), parent.root.mapping) : new Map<string, TreeEntry>();
      applyLegacyRows(db, version, actual, new Map(baselineIdentities(actual)));
    }
    // The original header, operation receipts and body remain the authority for old proofs.
    createRoot(db, version, parent?.root);
  });
}
export function importedVersionTree(db: Database, baseline: ReadBaseline, rev: string, goalId: string): Tree {
  return storageRead(db, () => {
    const { root } = openedRoot(db, scopeOf(db, baseline, rev, goalId), rev, false);
    return pageTree(new MerklePages(db, { revision: rev }), root!.mapping);
  });
}
export function assertVersionRoot(db: Database, baseline: ReadBaseline, rev: string, goalId: string, staged = false): void {
  storageRead(db, () => {
    const scope = scoped({ ...baseline, workingTree: baseline.workingTree ?? versionBaselineBinding(db, goalId).workingTree }, goalId);
    if (staged) {
      if (stageRow(db, goalId, rev)?.sealed !== 1) throw corrupt(rev, 'missing sealed version stage');
      committable(db, scope, rev);
    } else openedRoot(db, bind(db, scope, rev), rev, false);
  });
}
export function revisionTree(db: Database, baseline: ReadBaseline, rev: string, goalId?: string): Tree {
  return storageRead(db, () => {
    const scope = scopeOf(db, baseline, rev, goalId);
    const { root } = openedRoot(db, scope, rev);
    return root ? pageTree(new MerklePages(db, { revision: rev }), root.mapping) : legacyMaterialize(db, scope, rev);
  });
}

export function revisionEntry(db: Database, baseline: ReadBaseline, rev: string, path: string, goalId: string): TreeEntry | undefined {
  checkedPath(path);
  return storageRead(db, () => {
    const scope = scopeOf(db, baseline, rev, goalId);
    const { root } = openedRoot(db, scope, rev);
    if (root) return new MerklePages(db, { revision: rev }).entry(root.mapping, path);
    const tree = legacyMaterialize(db, scope, rev);
    if (process.platform !== 'win32') return tree.get(path);
    const key = pathKey(path);
    for (const entry of tree.values()) if (pathKey(entry.path) === key) return entry;
  });
}
function selectedEntries(paths: Iterable<string>, entryAt: (path: string) => TreeEntry | undefined,
  originAt?: (path: string) => string | null | undefined): Tree {
  const tree: Tree = new Map();
  const origins = originAt && new Map<string, string>();
  const hits = new Map<string, TreeEntry | undefined>();
  for (const path of paths) {
    checkedPath(path);
    const key = pathKey(path);
    if (!hits.has(key)) hits.set(key, entryAt(path));
    const entry = hits.get(key);
    if (entry) tree.set(path, entry.path === path ? entry : { ...entry });
    const origin = originAt?.(path);
    if (origin) origins!.set(path, origin);
  }
  if (origins) setBaselineIdentities(tree, origins);
  return tree;
}

export function revisionEntries(db: Database, baseline: ReadBaseline, rev: string, paths: Iterable<string>, goalId: string,
  exactOrigins = false): Tree {
  return storageRead(db, () => {
    const scope = scopeOf(db, baseline, rev, goalId);
    const { root } = openedRoot(db, scope, rev);
    if (root) {
      const pages = new MerklePages(db, { revision: rev });
      return selectedEntries(paths, path => pages.entry(root.mapping, path), exactOrigins ? path => pages.origin(root.mapping, path) : undefined);
    }
    const legacy = legacyMaterialize(db, scope, rev), origins = baselineIdentities(legacy);
    const folded = process.platform === 'win32' ? new Map([...legacy.values()].map(entry => [pathKey(entry.path), entry])) : legacy;
    return selectedEntries(paths, path => folded.get(pathKey(path)), exactOrigins ? path => origins?.get(path) : undefined);
  });
}

/** Extend an affected path set with raw members and retained origins of changed directory namespaces. */
export function includeRevisionSubtrees(db: Database, baseline: ReadBaseline, revisions: Iterable<string>,
  directories: ReadonlySet<string>, goalId: string, paths: Set<string>): void {
  if (!directories.size) return;
  const folded = new Map<string, string>();
  for (const directory of directories) folded.set(pathKey(directory), directory);
  const roots: string[] = [];
  for (const [key, directory] of folded) {
    let parent = parentPath(key);
    while (parent && !folded.has(parent)) parent = parentPath(parent);
    if (!parent) roots.push(directory);
  }
  storageRead(db, () => {
    for (const revision of revisions) {
      const scope = scopeOf(db, baseline, revision, goalId);
      const { root } = openedRoot(db, scope, revision);
      if (root) {
        const pages = new MerklePages(db, { revision });
        for (const directory of roots) for (const row of pages.rows(root.mapping, directory)) paths.add(row.path);
      } else {
        const tree = legacyMaterialize(db, scope, revision);
        for (const path of tree.keys()) if (roots.some(directory => relatedPaths(directory, path))) paths.add(path);
        for (const path of baselineIdentities(tree)?.keys() ?? []) {
          if (roots.some(directory => relatedPaths(directory, path))) paths.add(path);
        }
      }
    }
  });
}

/** A prepared dependency may read a nonpublic parent only through its exact sealed receipt. */
export function stagedRevisionEntries(db: Database, baseline: ReadBaseline, receipt: RevisionReference, paths: Iterable<string>,
  exactOrigins = false): Tree {
  return storageRead(db, () => {
    const { goalId, revision } = receipt;
    const scope = scopeOf(db, baseline, revision, goalId);
    const resolved = committable(db, scope, revision);
    assertReceipt(resolved, receipt, revision);
    const mapping = resolved.root!.mapping;
    const pages = new MerklePages(db, { revision });
    return selectedEntries(paths, path => pages.entry(mapping, path), exactOrigins ? path => pages.origin(mapping, path) : undefined);
  });
}
export function revisionChildren(db: Database, baseline: ReadBaseline, rev: string, directory: string, goalId: string): TreeEntry[] {
  if (directory) checkedPath(directory);
  return storageRead(db, () => {
    const scope = scopeOf(db, baseline, rev, goalId);
    const { root } = openedRoot(db, scope, rev);
    if (root) return new MerklePages(db, { revision: rev }).children(root.mapping, directory).sort(canonicalOrder);
    const key = pathKey(directory);
    return [...legacyMaterialize(db, scope, rev).values()].filter(entry => pathKey(parentPath(entry.path)) === key).sort(canonicalOrder);
  });
}

function ancestry(db: Database, scope: Bound, rev: string): IterableIterator<Version> {
  function* follow() {
    const seen = new Set<string>();
    for (let cursor: Version | undefined = header(db, scope, rev); cursor; cursor = parentOf(db, scope, cursor)) {
      if (seen.has(cursor.revision)) throw corrupt(rev, 'cyclic lineage');
      seen.add(cursor.revision);
      yield cursor;
    }
  }
  return follow();
}
/** Read sealed revision provenance without hydrating any path mappings. */
export function visitVersionSources(db: Database, baseline: ReadBaseline, goalId: string, head: string,
  visit: (revision: string, source: VersionSource) => boolean): void {
  storageRead(db, () => {
    const scope = scopeOf(db, baseline, head, goalId);
    for (const version of ancestry(db, scope, head)) {
      // The header authenticates the source; recheck the exact attached root before consuming it.
      openedRoot(db, scope, version);
      if (!visit(version.revision, version.source)) break;
    }
  });
}

/** Exact non-baseline names previously saved on this lineage, including saved deletions. */
export function savedVersionPaths(db: Database, baseline: BaselineBinding, goalId: string, head: string): string[] {
  if (head === baseline.tree) return [];
  return storageRead(db, () => {
    const scope = scopeOf(db, baseline, head, goalId);
    const names = new Map<string, string>();
    for (const version of ancestry(db, scope, head)) {
      if (version.kind === 'baseline') break;
      for (const [path, before, after] of checkedChanges(db, scope, version)) {
        if (!before && after) names.set(pathKey(path), path);
      }
    }
    if (!names.size) return [];
    for (const path of revisionEntries(db, baseline, baseline.tree, names.values(), goalId).keys()) names.delete(pathKey(path));
    return [...names.values()];
  });
}

export function versionChangesDisjoint(db: Database, binding: VersionBinding, from: string, to: string, expectedSteps: number | undefined,
  disjoint: (change: ChangeRow) => boolean, signal?: AbortSignal): boolean {
  return stable(db, () => {
    const scope = bind(db, binding, to);
    openedRoot(db, scope, from);
    if (from !== to) openedRoot(db, scope, to);
    let steps = 0;
    for (const version of ancestry(db, scope, to)) {
      signal?.throwIfAborted();
      if (version.revision === from) {
        if (expectedSteps !== undefined && steps !== expectedSteps) throw corrupt(to, 'observed version distance differs');
        return true;
      }
      if (!version.parent || expectedSteps !== undefined && steps >= expectedSteps) break;
      steps++;
      for (const change of checkedChanges(db, scope, version)) {
        signal?.throwIfAborted();
        if (!disjoint(change)) return false;
      }
    }
    throw corrupt(to, `${from} is not the expected ancestor`);
  });
}
export function versionChangesSince(db: Database, binding: VersionBinding, from: string, to: string, expectedSteps?: number): string[] {
  const paths = new Set<string>();
  versionChangesDisjoint(db, binding, from, to, expectedSteps, ([path]) => {
    paths.add(path);
    return true;
  });
  return [...paths].sort();
}
/** Directory identity hydration is not a replacement unless the interval contains an actual retirement. */
function retiredBetween(db: Database, scope: Bound, before: string, after: string, paths: Set<string>): Set<string> {
  const a = ancestry(db, scope, before), b = ancestry(db, scope, after);
  const left = new Map<string, Version>(), right = new Map<string, Version>();
  let common: string | undefined;
  for (;;) {
    const l = a.next(), r = b.next();
    if (l.done && r.done) return new Set();
    if (!l.done) left.set(l.value.revision, l.value);
    if (!r.done) right.set(r.value.revision, r.value);
    common = !l.done && right.has(l.value.revision) ? l.value.revision : !r.done && left.has(r.value.revision) ? r.value.revision : undefined;
    if (common) break;
  }
  const retired = new Set<string>();
  const roots = new Map<string, RootRow | undefined>();
  const pages = new MerklePages(db, { revision: after });
  const rootOf = (version: Version) => {
    if (!roots.has(version.revision)) roots.set(version.revision, openedRoot(db, scope, version).root);
    return roots.get(version.revision);
  };
  const exact = (mapping: string, path: string) => {
    const entry = pages.entry(mapping, path);
    return entry?.path === path ? encode(entry) : null;
  };
  for (const branch of [left, right]) for (const version of branch.values()) {
    if (version.revision === common || !version.parent || retired.size === paths.size) break;
    const parent = left.get(version.parent) ?? right.get(version.parent) ?? parentOf(db, scope, version)!;
    const a = rootOf(parent), b = rootOf(version);
    if (a && b) {
      if (a.mapping === b.mapping) continue;
      for (const path of paths) {
        if (!retired.has(path) && originChanged(exact(a.mapping, path), exact(b.mapping, path))) retired.add(path);
      }
    } else {
      // Archived F10 endpoints have already verified the old graph's complete proof.
      const index = db.query<IndexedRow, [string, string, string]>(`SELECT position,path,path_key,parent_key,body,seal
        FROM workspace_version_entries INDEXED BY workspace_version_paths WHERE goal_id=? AND revision=? AND path_key=?`);
      for (const path of paths) {
        if (retired.has(path)) continue;
        for (const row of index.iterate(scope.goalId, version.revision, pathKey(path))) {
          if (row.path !== path) continue;
          const [, prior, next] = checkedRow(scope, version.revision, row);
          if (originChanged(prior, next)) retired.add(path);
        }
      }
    }
  }
  return retired;
}
export function revisionChanges(db: Database, baseline: ReadBaseline, before: string, after: string, goalId: string,
  paths?: readonly string[], { explicitFileIds = false, mappingPaths }: { explicitFileIds?: boolean; mappingPaths?: Set<string> } = {}): FileDelta[] {
  for (const path of paths ?? []) checkedPath(path);
  return storageRead(db, () => {
    const scope = scopeOf(db, baseline, after, goalId);
    const left = openedRoot(db, scope, before);
    const right = before === after ? left : openedRoot(db, scope, after);
    if (before === after || paths?.length === 0) return [];
    let from: Tree, to: Tree;
    if (!left.root || !right.root) {
      from = left.root ? pageTree(new MerklePages(db, { revision: before }), left.root.mapping) : legacyMaterialize(db, scope, before);
      to = right.root ? pageTree(new MerklePages(db, { revision: after }), right.root.mapping) : legacyMaterialize(db, scope, after);
      if (mappingPaths) {
        const oldIds = baselineIdentities(from), newIds = baselineIdentities(to);
        for (const ids of [oldIds, newIds]) for (const path of ids?.keys() ?? []) {
          if (oldIds?.get(path) !== newIds?.get(path) && (!paths || paths.some(scope => relatedPaths(scope, path)))) mappingPaths.add(path);
        }
      }
    } else {
      const pages = new MerklePages(db, { revision: after });
      const a = left.root.mapping, b = right.root.mapping;
      if (a === b) return [];
      from = new Map(); to = new Map();
      const oldIds = new Map<string, string>(), newIds = new Map<string, string>();
      const include = (row: MerkleRow | null, tree: Tree, origins: Map<string, string>) => {
        if (!row) return;
        if (row.entry) tree.set(row.path, decode(row.path, row.entry));
        if (row.origin !== null) origins.set(row.path, row.origin);
      };
      const includeChange = ({ before, after }: { before: MerkleRow | null; after: MerkleRow | null }) => {
        mappingPaths?.add((before ?? after)!.path);
        include(before, from, oldIds);
        include(after, to, newIds);
      };
      if (!paths) for (const change of pages.diff(a, b)) {
        includeChange(change);
      } else {
        const scopes = new Set(paths.map(pathKey));
        const ancestors = new Set<string>();
        for (const path of scopes) {
          let covered = false;
          for (let parent = parentPath(path); parent; parent = parentPath(parent)) {
            if (scopes.has(parent)) { covered = true; break; }
          }
          if (covered) continue;
          for (const change of pages.diff(a, b, path)) includeChange(change);
          for (let parent = parentPath(path); parent && !ancestors.has(parent); parent = parentPath(parent)) ancestors.add(parent);
        }
        for (const path of ancestors) for (const [root, tree, origins] of [[a, from, oldIds], [b, to, newIds]] as const) {
          const entry = pages.entry(root, path);
          if (!entry) continue;
          tree.set(entry.path, entry);
          const origin = pages.origin(root, entry.path);
          if (origin !== null) origins.set(entry.path, origin);
        }
      }
      setBaselineIdentities(from, oldIds);
      setBaselineIdentities(to, newIds);
    }
    const legacyPaths = mappingPaths && (!left.root || !right.root) ? paths ? new Set<string>() : mappingPaths : undefined;
    const files = treeDeltas(from, to, undefined, legacyPaths);
    if (mappingPaths && paths && legacyPaths) {
      for (const path of legacyPaths) if (paths.some(scope => relatedPaths(scope, path))) mappingPaths.add(path);
    }
    const imageChanges = files.length;
    const compared = new Set(files.map(file => file.path));
    const hydrated = new Set<string>();
    for (const [path, prior] of from) {
      const next = to.get(path);
      if (compared.has(path) || !next || prior.fileId === next.fileId) continue;
      if (prior.mode === directoryMode && next.mode === directoryMode) hydrated.add(path);
      else if (explicitFileIds && next.mode !== directoryMode && next.fileId !== undefined) {
        // The native seed must install an explicit target ID even when V0's ID is unbound and the bytes match.
        files.push({ path, before: prior, after: next });
      }
    }
    if (hydrated.size) for (const path of retiredBetween(db, scope, before, after, hydrated)) {
      files.push({ path, before: from.get(path)!, after: to.get(path)! });
    }
    const selected = paths && (!left.root || !right.root) ? files.filter(file => paths.some(path => relatedPaths(path, file.path))) : files;
    return files.length !== imageChanges ? selected.sort(canonicalOrder) : selected;
  });
}

export type VersionPin = { token: string; goal_id: string; revision: string; purpose: string; range: string; owner_pid: number; owner_identity: string };
export function acquireVersionPin(db: Database, baseline: Pick<Baseline, 'tree' | 'rootIdentity'>, goalId: string, revision: string,
  options: { purpose: string; range?: readonly string[] }): string {
  const owner = processIdentity(process.pid);
  for (const path of options.range ?? []) checkedPath(path);
  if (!options.purpose) throw new Error('Version pin requires an explicit purpose.');
  return write(db, () => {
    assertObjectMaintenanceClear(db);
    assertVersionExists(db, { goalId, baselineTree: baseline.tree, rootIdentity: baseline.rootIdentity }, revision);
    const token = randomUUID();
    db.run('INSERT INTO workspace_version_pins VALUES (?,?,?,?,?,?,?)',
      [token, goalId, revision, options.purpose, JSON.stringify(options.range ?? []), process.pid, owner]);
    return token;
  });
}
export function releaseVersionPin(dbOrRoot: Database | string, token: string): void {
  const own = typeof dbOrRoot === 'string';
  const db = typeof dbOrRoot === 'string' ? new Database(controlLocation(dbOrRoot).file, { readwrite: true }) : dbOrRoot;
  try {
    if (own) db.exec('PRAGMA busy_timeout=3000');
    write(db, () => db.run('DELETE FROM workspace_version_pins WHERE token=? AND owner_pid=? AND owner_identity=?',
      [token, process.pid, processIdentity(process.pid)]));
  } finally { if (own) db.close(); }
}
export function versionPins(db: Database): VersionPin[] {
  return present(db) ? db.query<VersionPin, []>('SELECT * FROM workspace_version_pins ORDER BY token').all() : [];
}
export function clearStoppedVersionPins(db: Database): number {
  return write(db, () => {
    let cleared = 0;
    for (const pin of versionPins(db)) if (processOwnerState(pin.owner_pid, pin.owner_identity) === 'stopped') {
      cleared += db.run('DELETE FROM workspace_version_pins WHERE token=? AND owner_pid=? AND owner_identity=?',
        [pin.token, pin.owner_pid, pin.owner_identity]).changes;
    }
    return cleared;
  });
}

/** The migration owner may restart only its own unpublished format-10 namespace. */
export function discardVersionMigration(db: Database, goalId: string): void {
  if (db.inTransaction) throw new Error('Migration cleanup requires independent transactions.');
  if (!present(db)) return;
  const eligible = () => {
    assertObjectMaintenanceClear(db);
    const goal = db.query<{ format: number }, [string]>('SELECT goal_format AS format FROM goals WHERE json_extract(snapshot,\'$.board.workspace.goalId\')=?').get(goalId);
    if (!goal || goal.format >= firstVersionGraphFormat || db.query('SELECT 1 FROM workspace_version_pins WHERE goal_id=?').get(goalId)) {
      throw new Error(`Cannot discard registered version history for ${goalId}.`);
    }
    return true;
  };
  const versions = db.query<{ revision: string }, [string, string, string]>(`SELECT revision FROM workspace_versions WHERE goal_id=?
    UNION SELECT revision FROM workspace_version_stages WHERE goal_id=?
    UNION SELECT revision FROM workspace_version_snapshots WHERE goal_id=?`).all(goalId, goalId, goalId);
  for (const { revision } of versions) {
    write(db, () => {
      eligible();
      db.run('UPDATE workspace_version_stages SET sealed=-1 WHERE goal_id=? AND revision=?', [goalId, revision]);
      db.run('UPDATE workspace_version_snapshots SET state=2 WHERE goal_id=? AND revision=?', [goalId, revision]);
      if (rootsPresent(db)) {
        db.run(`DELETE FROM workspace_version_roots AS r WHERE goal_id=? AND revision=?
          AND NOT EXISTS (SELECT 1 FROM workspace_versions v WHERE v.goal_id=r.goal_id AND v.revision=r.revision)`, [goalId, revision]);
        db.run('DELETE FROM workspace_version_stage_pages WHERE goal_id=? AND revision=?', [goalId, revision]);
      }
    });
    for (const table of ['workspace_version_entries', 'workspace_version_stage_chunks', 'workspace_version_snapshot_entries'] as const) {
      removeRows(db, table, goalId, revision, eligible);
    }
    write(db, () => {
      eligible();
      db.run('DELETE FROM workspace_versions WHERE goal_id=? AND revision=?', [goalId, revision]);
      if (rootsPresent(db)) db.run('DELETE FROM workspace_version_roots WHERE goal_id=? AND revision=?', [goalId, revision]);
      db.run('DELETE FROM workspace_version_stages WHERE goal_id=? AND revision=?', [goalId, revision]);
      db.run('DELETE FROM workspace_version_snapshots WHERE goal_id=? AND revision=?', [goalId, revision]);
    });
  }
  write(db, () => { eligible(); db.run('DELETE FROM workspace_version_baselines WHERE goal_id=?', [goalId]); });
}

type MarkObject = (object: string, size: number) => void;
function markChange(change: ChangeRow, mark: MarkObject): void {
  const [, before, after] = change;
  if (before?.[1]) mark(before[1], before[2]);
  if (after?.[1]) mark(after[1], after[2]);
}
function visitLegacyEvidence(db: Database, version: Version, mark: MarkObject): void {
  for (const change of checkedChanges(db, version, version)) markChange(change, mark);
  const snapshot = completeSnapshot(db, version, version);
  if (snapshot) for (const entry of snapshotImage(db, version, version, snapshot.entries).tree.values()) {
    if (entry.object) mark(entry.object, entry.size);
  }
}
function* allStages(db: Database, goalId?: string) {
  const sql = `SELECT goal_id,revision FROM workspace_version_stages ${goalId === undefined ? '' : 'WHERE goal_id=?'}`;
  for (const row of db.query<{ goal_id: string; revision: string }, string[]>(sql).iterate(...(goalId === undefined ? [] : [goalId]))) {
    const stage = stageRow(db, row.goal_id, row.revision)!;
    const ref = auditedJson<RevisionReference>(stage.ref, row.revision);
    validateRef(ref);
    if (ref.goalId !== row.goal_id || ref.revision !== row.revision || ![-1, 0, 1].includes(stage.sealed)) {
      throw corrupt(row.revision, 'staged goal binding differs');
    }
    yield { ref, sealed: stage.sealed, pageCount: stage.pageCount };
  }
}
function visitStagedEvidence(db: Database, ref: RevisionReference, sealed: number, mark: MarkObject): void {
  if (sealed === 1) for (const change of checkedChanges(db, ref, ref)) markChange(change, mark);
  else for (const row of bodyRows(db, 'workspace_version_entries', ref, ref.revision)) markChange(checkedRow(ref, ref.revision, row), mark);
}

/** Snapshot/object evidence is checked separately from the old graph's ordered version proof. */
export function visitLegacyVersionObjects(db: Database, goalId: string, mark: MarkObject): void {
  if (!present(db)) return;
  stable(db, () => {
    const scope = baselineScope(db, goalId, goalId);
    for (const row of db.query<{ revision: string }, [string]>('SELECT revision FROM workspace_versions WHERE goal_id=?').iterate(goalId)) {
      const version = header(db, scope, row.revision);
      if (version.proof) throw corrupt(version.revision, 'not a legacy graph version');
      parentOf(db, scope, version);
      visitLegacyEvidence(db, version, mark);
    }
    for (const { ref, sealed } of allStages(db, goalId)) {
      if (ref.proof || !sameScope(ref, scope)) throw corrupt(ref.revision, 'legacy stage binding differs');
      visitStagedEvidence(db, ref, sealed, mark);
    }
  });
}

/** Published versions, pinned readers and interrupted writes are roots, not the page/object catalogues. */
export function visitVersionObjects(db: Database, mark: MarkObject, markPage?: (digest: string) => boolean | void,
  retiredMerkleGoals?: ReadonlySet<string>): void {
  if (!present(db)) return;
  const byGoal = new Map<string, Bound>();
  function* mappings(hasRoots: boolean): IterableIterator<string> {
    const supplemental = hasRoots ? db.query('SELECT 1 FROM workspace_version_roots WHERE goal_id=? AND revision=?') : undefined;
    for (const { goal_id, revision } of db.query<{ goal_id: string; revision: string }, []>('SELECT goal_id,revision FROM workspace_versions').iterate()) {
      const scope = byGoal.get(goal_id);
      if (!scope) throw corrupt(revision, 'missing goal binding');
      const { version, root } = openedRoot(db, scope, revision);
      if (!version.proof) visitLegacyEvidence(db, version, mark);
      const retained = root ?? (!retiredMerkleGoals?.has(goal_id) && supplemental?.get(goal_id, revision)
        ? openedRoot(db, scope, version, false).root : undefined);
      if (retained) yield retained.mapping;
    }
    for (const { ref, sealed, pageCount } of allStages(db)) {
      if (sealed === 1 && (ref.proof || (!retiredMerkleGoals?.has(ref.goalId) &&
          (goalFormat(db, ref.goalId) !== firstVersionGraphFormat || supplemental?.get(ref.goalId, ref.revision))))) {
        const { root } = committable(db, ref, ref.revision);
        if (!root) throw corrupt(ref.revision, 'missing immutable staged page root');
        yield root.mapping;
        if (ref.proof) {
          verifyStagePages(db, ref, pageCount!);
          for (const { digest } of db.query<{ digest: string }, [string, string]>(`SELECT digest FROM workspace_version_stage_pages
            WHERE goal_id=? AND revision=?`).iterate(ref.goalId, ref.revision)) yield digest;
        }
      }
      if (!ref.proof || sealed !== 1) visitStagedEvidence(db, ref, sealed, mark);
    }
  }
  stable(db, () => {
    // The collection caller has proved cursor ownership; only original format-10 goals can have supplemental roots retired.
    for (const goalId of retiredMerkleGoals ?? []) {
      if (goalFormat(db, goalId) !== firstVersionGraphFormat) throw corrupt(goalId, 'cannot retire page roots outside original format 10');
    }
    const hasRoots = rootsPresent(db);
    if (hasRoots) {
      const orphan = db.query<{ revision: string }, [string]>(`SELECT r.revision FROM workspace_version_roots r
        WHERE NOT EXISTS (SELECT 1 FROM workspace_versions v WHERE v.goal_id=r.goal_id AND v.revision=r.revision)
          AND NOT EXISTS (SELECT 1 FROM workspace_version_stages s WHERE s.goal_id=r.goal_id AND s.revision=r.revision AND s.sealed=1)
          AND r.goal_id NOT IN (SELECT value FROM json_each(?))
        LIMIT 1`).get(JSON.stringify(retiredMerkleGoals ? [...retiredMerkleGoals] : []));
      if (orphan) throw corrupt(orphan.revision, 'page root has no published version or sealed stage');
      const claim = db.query<{ revision: string }, []>(`SELECT c.revision FROM workspace_version_stage_pages c
        WHERE NOT EXISTS (SELECT 1 FROM workspace_version_stages s WHERE s.goal_id=c.goal_id AND s.revision=c.revision AND s.sealed=1)
        LIMIT 1`).get();
      if (claim) throw corrupt(claim.revision, 'page claim has no sealed stage');
    }
    for (const row of db.query<BaselineRow, []>('SELECT * FROM workspace_version_baselines').iterate()) {
      const scope = { goalId: row.goal_id, baselineTree: row.baseline_tree, workingTree: row.working_tree, rootIdentity: row.root_identity };
      openedRoot(db, scope, scope.baselineTree);
      byGoal.set(scope.goalId, scope);
    }
    for (const pin of versionPins(db)) {
      const scope = byGoal.get(pin.goal_id);
      if (!scope) throw corrupt(pin.revision, 'read protection has no goal binding');
      openedRoot(db, scope, pin.revision);
    }
    const roots = mappings(hasRoots);
    const first = roots.next();
    if (first.done) return;
    function* retained() {
      yield first.value;
      yield* roots;
    }
    const seen = markPage ? undefined : new Set<string>();
    visitMerklePages(db, retained(), { markPage: markPage ?? (hash => {
      if (seen!.has(hash)) return false;
      seen!.add(hash);
    }), markObject: mark });
  });
}
