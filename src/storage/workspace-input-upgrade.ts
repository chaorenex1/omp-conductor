import { Database, SQLiteError } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readBaselineRecord } from '../baseline/baseline-capture.ts';
import { directoryMode, executableMode, fileMode, readStable, writeAtomic } from '../baseline/baseline-files.ts';
import { checkPath, digest, identity, isControl, stat } from '../baseline/baseline-git.ts';
import type { Baseline } from '../baseline/baseline.ts';
import { overlayTree, treeHash, type FileDelta, type Tree, type TreeEntry } from '../collaboration/contribution-replay.ts';
import type { Board } from '../planning/model.ts';
import { externalFiles, type ExternalInput, type RealInput } from '../publication/external-input.ts';
import { legacyMainlineSteps, type LegacyInputBoard } from '../publication/legacy-input.ts';
import { verifyRecoveryPublication } from '../publication/publication-recovery.ts';
import { diskFingerprint } from '../publication/protected-disk.ts';
import type { Publication } from '../publication/publication-state.ts';
import { ContributionError, readLedger } from '../workspace/checkpoints.ts';
import { readLegacyContent, withContentReader } from './content-objects.ts';
import { firstContentObjectsFormat, firstFullWorkspaceFormat, firstGoalIntentFormat, firstInputHistoryFormat, firstMerkleFormat, firstVersionGraphFormat,
  type ControlGoal } from './control-db.ts';
import { discardPreparedExecutionReports, stageExecutionReports } from './execution-reports.ts';
import { discardPreparedInputHistory, externalInputs, initializeInputHistory, realIdentities, realInputs, sealInputHistory,
  stageExternalInput, stageRealIdentities, stageRealInput, visitInputHistoryObjects } from './input-history.ts';
import { prepareNativeInputUpgrade } from './input-upgrade-native.ts';
import { processIdentity, processOwnerState } from './process-identity.ts';
import { findRetainedSource, readVerifiedRetainedSource, verifyRetainedSource } from './retained-source-catalog.ts';
import { legacyRevisionTree, readRevisionPayload } from './version-legacy.ts';
import { visitLegacyVersionObjects } from './version-store.ts';
import { finishMerkleCutover, prepareMerkleCutover } from './workspace-merkle-upgrade.ts';
import { prepareVersionCutover, type VersionCutover } from './workspace-version-upgrade.ts';

export type InputUpgrade = {
  batch: string; sourceDigest: string; goalId: string; source: ControlGoal; target: number; directory: string; failureToken: string;
};
export type InputBackupAudit = {
  goalId: string; source: number; sourceDigest: string; target: number; database: string; objectDatabase?: string;
  graphSource?: string; objects: string[]; checkpoints: string[]; logs: Record<string, string>;
};
export type InputBackupReference = { directory: string; auditDigest: string };
export type PendingInputBackup = { directory: string; pending: true };
const sha256 = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const failureDirectory = 'input-history-abandoned';
const legacyEvidenceTables = ['workspace_receipts', 'workspace_publication_plans', 'workspace_publication_recovery_source',
  'workspace_proof_state', 'workspace_proof_checkpoints', 'workspace_proof_restore_stages', 'workspace_proof_bindings',
  'workspace_proof_calls', 'workspace_proof_fragments',
  'workspace_proof_pending', 'workspace_proof_fragment_transitions', 'workspace_proof_recoveries', 'workspace_proof_selections'];

export function inputBackupDirectory(goalRow: number, format: number, batch: string): string | undefined {
  if (Number.isSafeInteger(goalRow) && goalRow > 0 && Number.isSafeInteger(format) && format > 0 && uuid.test(batch)) {
    return `${goalRow}-${format}-${batch}`;
  }
}

function problem(goal: string, message: string): never {
  throw new ContributionError('AUDIT_UNKNOWN', `Goal ${goal}: ${message}`);
}

export function reserveInputUpgrade(db: Database, directory: string, source: ControlGoal, board: Board, target: number,
  assertSource: () => void): InputUpgrade {
  const { goalId } = board.workspace!;
  const batch = crypto.randomUUID(), failureToken = crypto.randomUUID();
  const sourceDigest = digest(source.snapshot);
  db.transaction(() => {
    assertSource();
    db.exec(`CREATE TABLE IF NOT EXISTS workspace_input_upgrades (
      batch TEXT PRIMARY KEY, goal_row_id INTEGER NOT NULL, goal_id TEXT NOT NULL, source_format INTEGER NOT NULL,
      source_digest TEXT NOT NULL, target_format INTEGER NOT NULL, owner_pid INTEGER NOT NULL, owner_identity TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('preparing','abandoned','committed')), backup TEXT, certification TEXT,
      failure_digest TEXT NOT NULL
    ); CREATE UNIQUE INDEX IF NOT EXISTS workspace_input_upgrade_active ON workspace_input_upgrades(goal_row_id)
      WHERE state='preparing'`);
    const prior = db.query<{ batch: string; owner_pid: number; owner_identity: string; failure_digest: string }, [number]>(`
      SELECT batch,owner_pid,owner_identity,failure_digest FROM workspace_input_upgrades
      WHERE goal_row_id=? AND state='preparing'`).get(source.id);
    if (prior) {
      let ownFailure = false;
      if (prior.owner_pid === process.pid && prior.owner_identity === processIdentity(process.pid) && /^[a-f0-9-]{36}$/.test(prior.batch)) {
        const folder = join(directory, failureDirectory);
        const parent = stat(folder);
        if (parent && !parent.isDirectory()) throw new Error('Unsafe input upgrade failure directory.');
        const proof = join(folder, `${prior.batch}.token`);
        const info = parent && stat(proof);
        ownFailure = !!info?.isFile() && info.size === 36n && digest(readStable(proof, info)) === prior.failure_digest;
      }
      if (!ownFailure && processOwnerState(prior.owner_pid, prior.owner_identity) !== 'stopped') {
        throw new ContributionError('RECOVERY_REQUIRED', 'Another format upgrade may still own this goal.');
      }
      db.run("UPDATE workspace_input_upgrades SET state='abandoned' WHERE batch=?", [prior.batch]);
    }
    db.run(`INSERT INTO workspace_input_upgrades VALUES (?,?,?,?,?,?,?,?, 'preparing',NULL,NULL,?)`,
      [batch, source.id, goalId, source.format, sourceDigest, target, process.pid, processIdentity(process.pid), digest(failureToken)]);
  }).immediate();
  return { batch, sourceDigest, goalId, source, target, directory, failureToken };
}

export function abandonInputUpgrade(db: Database, upgrade: InputUpgrade): void {
  try {
    db.run("UPDATE workspace_input_upgrades SET state='abandoned' WHERE batch=? AND state='preparing'", [upgrade.batch]);
  } catch (error) {
    if (!(error instanceof SQLiteError) || (error.errno & 0xff) !== 5 && (error.errno & 0xff) !== 6) throw error;
    // SQLite may still be locked after the failed switch. This exact one-use
    // credential survives Worker exit without unlocking a live preparation.
    const folder = join(upgrade.directory, failureDirectory);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!stat(folder)?.isDirectory()) throw new Error('Unsafe input upgrade failure directory.');
    writeAtomic(join(folder, `${upgrade.batch}.token`), upgrade.failureToken, false);
  }
}

function sameArtifact(before: BigIntStats | undefined, after: BigIntStats | undefined): boolean {
  return before === undefined ? after === undefined : !!after && identity(before) === identity(after) &&
    before.mode === after.mode && before.size === after.size && before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs;
}

function fileDigest(path: string, expectedSize?: number) {
  const before = stat(path);
  if (!before?.isFile() || (expectedSize !== undefined && BigInt(expectedSize) !== before.size)) {
    throw new Error(`Missing or invalid immutable data at ${path}.`);
  }
  const fd = openSync(path, 'r');
  try {
    const verify = () => {
      const current = fstatSync(fd, { bigint: true });
      if (identity(current) !== identity(before) || current.size !== before.size ||
          current.ctimeNs !== before.ctimeNs || current.mtimeNs !== before.mtimeNs) {
        throw new Error(`Immutable data changed at ${path}.`);
      }
    };
    verify();
    const buffer = Buffer.allocUnsafe(Math.min(Number(before.size), 64 * 1024));
    const hash = createHash('sha256');
    let total = 0;
    for (let count: number; (count = readSync(fd, buffer)) > 0;) {
      total += count;
      hash.update(buffer.subarray(0, count));
    }
    verify();
    if (BigInt(total) !== before.size) throw new Error(`Incomplete immutable data at ${path}.`);
    return { hash: hash.digest('hex'), info: before };
  } finally { closeSync(fd); }
}

export function verifyInputBackupDatabase(file: string, expected: string): void {
  if (!sha256.test(expected) || fileDigest(file).hash !== expected) {
    throw new Error(`Unverified input history backup database ${basename(file)}; refusing collection.`);
  }
}

function durableDatabaseBackup(db: Database, file: string) {
  db.query('VACUUM INTO ?').run(file);
  const fd = openSync(file, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  chmodSync(file, 0o400);
  return fileDigest(file);
}

function discardAbandonedInputBackups(db: Database, parent: string, upgrade: InputUpgrade): void {
  const candidates = db.query<{ batch: string; goal_row_id: number; source_format: number; backup: string }, [number]>(`
    SELECT batch,goal_row_id,source_format,backup FROM workspace_input_upgrades
    WHERE goal_row_id=? AND state='abandoned' AND backup IS NOT NULL`).all(upgrade.source.id);
  for (const { batch, goal_row_id, source_format, backup } of candidates) {
    const pending = JSON.parse(backup) as PendingInputBackup | InputBackupReference;
    if (!pending || typeof pending !== 'object') problem(upgrade.goalId, 'The abandoned backup record is invalid.');
    if (!('pending' in pending)) continue;
    const expected = inputBackupDirectory(goal_row_id, source_format, batch);
    if (!expected || pending.pending !== true || pending.directory !== expected) {
      problem(upgrade.goalId, 'The abandoned backup directory is not owned by its preparation.');
    }
    const path = join(parent, pending.directory);
    const folder = stat(path);
    if (folder) {
      if (!folder.isDirectory()) problem(upgrade.goalId, 'The abandoned backup is not a regular directory.');
      const files = readdirSync(path).map(name => {
        const file = join(path, name);
        const expected = /^(?:state\.db|objects\.db)(?:-(?:wal|shm|journal))?$|^(?:initialization\.json|identities\.next|audit\.json|[a-f0-9]{64}\.tail)$/.test(name)
          || name.startsWith('.tmp-') && uuid.test(name.slice(5));
        if (!expected || !stat(file)?.isFile()) problem(upgrade.goalId, `Unexpected abandoned backup artifact ${name}.`);
        return file;
      });
      for (const file of files) {
        if (process.platform === 'win32') chmodSync(file, 0o600);
        unlinkSync(file);
      }
      rmdirSync(path);
    }
    // Retain the abandoned allocation as evidence of ownership even after removing its files.
  }
}

/** A busy project's data_version also changes on unrelated teams' writes. Compare only the stopped source's evidence. */
function assertOriginalRows(db: Database, backup: Database, upgrade: InputUpgrade, board: Board, baseline?: Baseline): void {
  const { goalId, source } = upgrade;
  const hasTable = backup.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  const changed = () => { throw new Error('The migration source changed; request a new coordinator claim.'); };
  function match(table: string, filter: string, ...scope: Array<string | number>) {
    if (!hasTable.get(table)) return;
    if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) return changed();
    const order = backup.query<{ name: string; pk: number }, []>(`PRAGMA table_info(${table})`).all()
      .filter(column => column.pk).sort((a, b) => a.pk - b.pk).map(column => `"${column.name}"`).join(',') || 'rowid';
    const sql = `SELECT * FROM ${table} WHERE ${filter} ORDER BY ${order}`;
    const live = db.query(sql).iterate(...scope)[Symbol.iterator]();
    try {
      for (const row of backup.query(sql).iterate(...scope)) {
        const current = live.next();
        if (current.done || !isDeepStrictEqual(current.value, row)) return changed();
      }
      if (!live.next().done) return changed();
    } finally { live.return?.(); }
  }
  if (readBaselineRecord(db, goalId)?.payload !== readBaselineRecord(backup, goalId)?.payload) return changed();
  for (const table of [...legacyEvidenceTables, 'workspace_operation_queue', 'workspace_draft_cancellations']) {
    match(table, 'goal_id=?', goalId);
  }
  for (const table of ['workspace_goal_migrations', 'workspace_legacy_workflow', 'workspace_legacy_cutover']) {
    match(table, 'goal_row_id=?', source.id);
  }
  if (baseline && hasTable.get('workspace_main_revisions')) {
    const scope = [baseline.tree, baseline.workingTree.tree, baseline.rootIdentity];
    const filter = 'baseline_tree=? AND working_tree=? AND root_identity=?';
    match('workspace_main_revisions', filter, ...scope);
    match('workspace_main_revision_chunks', `revision IN (SELECT revision FROM workspace_main_revisions WHERE ${filter})`, ...scope);
  }
  if (source.format >= firstVersionGraphFormat) {
    for (const table of ['workspace_version_baselines', 'workspace_versions', 'workspace_version_entries',
      'workspace_version_stages', 'workspace_version_stage_chunks']) match(table, 'goal_id=?', goalId);
  }
  if (source.format >= firstInputHistoryFormat) {
    const batch = board.workspace!.inputHistory!.batch;
    for (const part of ['history', 'steps', 'paths', 'sources', 'identities']) match(`workspace_input_${part}`, 'batch=?', batch);
    for (const part of ['sets', 'items']) match(`workspace_input_delta_${part}`,
      `set_id IN (SELECT set_id FROM workspace_input_steps WHERE batch=? UNION SELECT set_id FROM workspace_input_sources WHERE batch=?)`,
      batch, batch);
  }
}

/** The database copy is a SQLite snapshot, not a copy of a WAL database's main file. */
export function prepareInputUpgradeBackup(db: Database, directory: string, upgrade: InputUpgrade,
  board: LegacyInputBoard, baseline: Baseline | undefined, assertSource: () => void) {
  if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_input_history'").get()) {
    const stale = db.query<{ batch: string }, [string]>(`SELECT upgrade.batch FROM workspace_input_upgrades upgrade
      JOIN workspace_input_history history ON history.batch=upgrade.batch
      WHERE upgrade.goal_id=? AND upgrade.state='abandoned' AND history.staging IN (1,2,3)`).all(upgrade.goalId);
    // Only the batch identity is needed to discard invisible work.
    const obsolete = { ...board, workspace: { ...board.workspace!, inputHistory: { batch: '', realCount: 0, externalCount: 0, identitySequence: 0 } } };
    for (const old of stale) {
      obsolete.workspace.inputHistory.batch = old.batch;
      discardPreparedExecutionReports(db, upgrade.goalId, old.batch);
      discardPreparedInputHistory(db, obsolete);
    }
  }
  const parent = join(directory, 'input-history-backups');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!stat(parent)?.isDirectory()) throw new Error('Input history backup storage must be a regular directory.');
  discardAbandonedInputBackups(db, parent, upgrade);
  const name = inputBackupDirectory(upgrade.source.id, upgrade.source.format, upgrade.batch);
  if (!name) return problem(upgrade.goalId, 'The backup does not identify its preparation.');
  const backupDir = join(parent, name);
  if (stat(backupDir)) return problem(upgrade.goalId, 'The allocated backup directory is already occupied.');
  const allocated = JSON.stringify({ directory: name, pending: true } satisfies PendingInputBackup);
  const reservation = db.run("UPDATE workspace_input_upgrades SET backup=? WHERE batch=? AND state='preparing' AND backup IS NULL",
    [allocated, upgrade.batch]);
  if (reservation.changes !== 1) return problem(upgrade.goalId, 'The backup reservation changed.');
  mkdirSync(backupDir, { mode: 0o700 });
  const file = join(backupDir, 'state.db');
  const dataVersion = db.query<{ data_version: number }, []>('PRAGMA data_version');
  const originalVersion = dataVersion.get()!.data_version;
  const database = durableDatabaseBackup(db, file);
  const audit: InputBackupAudit = { goalId: upgrade.goalId, source: upgrade.source.format, sourceDigest: upgrade.sourceDigest,
    target: upgrade.target, database: database.hash, objects: [], checkpoints: [], logs: {} };
  const artifactIdentities = new Map<string, BigIntStats | undefined>([[file, database.info]]);
  function trackArtifact(path: string, info: BigIntStats | undefined, checkpointId?: string): void {
    if (artifactIdentities.has(path) && !sameArtifact(artifactIdentities.get(path), info)) {
      problem(upgrade.goalId, `Backup artifact ${basename(path)} changed during verification.`);
    }
    artifactIdentities.set(path, info);
    if (checkpointId) audit.checkpoints.push(checkpointId);
  }
  const copyLog = (name: string, trackOriginal = true) => {
    const path = name === 'initialization.json' ? join(directory, name) : join(directory, 'checkpoints', name);
    const info = stat(path);
    if (trackOriginal) trackArtifact(path, info);
    if (!info) return;
    if (!info.isFile()) problem(upgrade.goalId, `Unsafe backup journal ${name}.`);
    const contents = readStable(path, info);
    const copy = join(backupDir, name);
    writeAtomic(copy, contents, false);
    chmodSync(copy, 0o400);
    artifactIdentities.set(copy, stat(copy));
    audit.logs[name] = digest(contents);
    return contents;
  };
  copyLog('initialization.json');
  using backup = new Database(file, { readonly: true, strict: true });
  const source = backup.query<ControlGoal, [number]>('SELECT id,goal_format AS format,snapshot FROM goals WHERE id=?').get(upgrade.source.id);
  const integrity = backup.query<{ quick_check: string }, []>('PRAGMA quick_check(1)').get();
  if (!source || source.format !== upgrade.source.format || digest(source.snapshot) !== upgrade.sourceDigest || integrity?.quick_check !== 'ok') {
    problem(upgrade.goalId, 'The retained control backup does not match the source.');
  }
  const objects = new Map<string, number>();
  function markObject(path: string, object: string, size: number): void {
    if (!sha256.test(object) || !Number.isSafeInteger(size) || size < 0 || (objects.has(object) && objects.get(object) !== size)) {
      problem(upgrade.goalId, `Invalid object reference at ${path}.`);
    }
    objects.set(object, size);
  }
  // Only structured file images in these audit sources refer to the content store.
  function visit(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { for (const item of value) visit(item); return; }
    const { path, mode, size, object } = value as Partial<TreeEntry>;
    if (typeof path === 'string' && typeof mode === 'number' && typeof size === 'number' && typeof object === 'string') {
      markObject(path, object, size);
      return;
    }
    for (const field of Object.values(value)) visit(field);
  }
  const ws = board.workspace!;
  const retainedBaseline = readBaselineRecord(backup, ws.goalId);
  if (baseline ? !retainedBaseline || !isDeepStrictEqual(JSON.parse(retainedBaseline.payload), baseline) : retainedBaseline !== null) {
    problem(ws.goalId, 'The retained control backup does not contain the original baseline.');
  }
  if (baseline) {
    if (digest(JSON.stringify(baseline.entries)) !== baseline.tree || baseline.workingTree.tree !== baseline.tree) {
      problem(ws.goalId, 'The original baseline does not match its tree digest.');
    }
    visit(baseline.entries);
    visit(baseline.headTree.entries);
    visit(baseline.index.entries);
    if (backup.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_main_revisions'").get()) {
      for (const { revision, payload } of backup.query<{ revision: string; payload: string }, [string, string, string]>(`SELECT revision,payload
        FROM workspace_main_revisions WHERE baseline_tree=? AND working_tree=? AND root_identity=?`)
        .iterate(baseline.tree, baseline.workingTree.tree, baseline.rootIdentity)) {
        visit(readRevisionPayload(backup, revision, payload));
      }
    }
  }
  const existingGraph = upgrade.source.format >= firstVersionGraphFormat;
  if (existingGraph && baseline) visitLegacyVersionObjects(backup, ws.goalId, (object, size) => markObject('original version graph', object, size));
  const verifyNative = prepareNativeInputUpgrade({ board, db: backup, baseline, directory, copyLog, trackArtifact, markObject });
  for (const values of [board.publications, board.sealedBatches, board.worktreeWritebacks, board.realInputs, board.externalInputs, board.delivery]) {
    visit(values);
  }
  if (upgrade.source.format >= firstInputHistoryFormat) {
    visitInputHistoryObjects(backup, board, (object, size) => markObject('compact input history', object, size));
  }
  const hasTable = backup.query('SELECT 1 FROM sqlite_schema WHERE type=\'table\' AND name=?');
  for (const table of legacyEvidenceTables) {
    if (!hasTable.get(table)) continue;
    for (const { payload } of backup.query<{ payload: string }, [string]>(`SELECT payload FROM ${table} WHERE goal_id=?`).iterate(ws.goalId)) {
      visit(JSON.parse(payload));
    }
  }
  const objectDir = join(directory, 'objects');
  const objectDirectory = stat(objectDir);
  if (objects.size && !objectDirectory?.isDirectory()) problem(ws.goalId, 'Unsafe or missing object directory.');
  const verifiedObjects = new Map<string, BigIntStats>();
  const catalogue = join(directory, 'objects.db');
  const catalogueWal = `${catalogue}-wal`;
  const catalogueBackup = join(backupDir, 'objects.db');
  if (upgrade.source.format >= firstContentObjectsFormat) {
    using original = new Database(catalogue, { readonly: true, strict: true });
    original.exec('PRAGMA busy_timeout = 5000');
    const copied = durableDatabaseBackup(original, catalogueBackup);
    audit.objectDatabase = copied.hash;
    trackArtifact(catalogueBackup, copied.info);
  }
  using objectBackup = audit.objectDatabase ? new Database(catalogueBackup, { readonly: true, strict: true }) : undefined;
  if (objectBackup && objectBackup.query<{ quick_check: string }, []>('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') {
    problem(ws.goalId, 'The retained object catalogue failed its integrity check.');
  }
  const archivedObject = objectBackup?.query<{ size: number; kind: number; body: Uint8Array | null }, [string]>(
    'SELECT size,full_kind AS kind,body FROM content_objects WHERE digest=?');
  function backupBlob(object: string, size: number, body?: Uint8Array | null): Buffer {
    if (!(body instanceof Uint8Array) || body.byteLength !== size) {
      return problem(ws.goalId, `The original BLOB object ${object} was not retained with its verified bytes.`);
    }
    const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    if (digest(bytes) !== object) problem(ws.goalId, `The original BLOB object ${object} was not retained with its verified bytes.`);
    return bytes;
  }
  function readBackupObject(object: string, size: number): Buffer {
    if (objects.get(object) !== size) return problem(ws.goalId, `Unverified original object ${object} in migration replay.`);
    if (!objectBackup) return readLegacyContent(ws.root, object, size);
    const archived = archivedObject!.get(object);
    if (archived) {
      if (archived.size === size) {
        if (archived.kind === 1) return backupBlob(object, size, archived.body);
        if (archived.kind === 0 && archived.body === null) return readLegacyContent(ws.root, object, size);
      }
    } else {
      const bytes = readVerifiedRetainedSource(objectBackup, object, size);
      if (bytes) return bytes;
    }
    return problem(ws.goalId, `Unverified original object ${object} in migration replay.`);
  }
  withContentReader(ws.root, content => {
    for (const [object, size] of objects) {
      const location = content.locate(object, size);
      const archived = archivedObject?.get(object);
      if (location.kind === 'retained') {
        if (!objectBackup || archived || !isDeepStrictEqual(findRetainedSource(objectBackup, object, size), location.source) ||
            !verifyRetainedSource(objectBackup, object, size)) {
          problem(ws.goalId, `The original retained source of object ${object} was not retained with its verified bytes.`);
        }
      } else if (location.kind === 'git') {
        problem(ws.goalId, `The legacy input migration cannot use a Git-only source for object ${object}.`);
      } else if (location.kind === 'delta') {
        problem(ws.goalId, `The original full source of legacy object ${object} cannot be replaced by an incremental representation.`);
      } else if (archivedObject && (!archived || archived.size !== size || archived.kind !== Number(location.kind === 'blob'))) {
        problem(ws.goalId, `The original location of object ${object} was not retained by the catalogue backup.`);
      } else if (location.kind === 'blob') {
        backupBlob(object, size, archived?.body);
      } else {
        if (location.path !== join(objectDir, object) || (archived && archived.body !== null)) {
          problem(ws.goalId, `The original loose object ${object} was not retained as its authoritative location.`);
        }
        const verified = fileDigest(location.path, size);
        if (verified.hash !== object) problem(ws.goalId, `Object ${object} does not match its digest.`);
        verifiedObjects.set(location.path, verified.info);
      }
      audit.objects.push(object);
    }
  });
  const catalogueStamp = stat(catalogue);
  const catalogueWalStamp = stat(catalogueWal);
  function registerBackup(graphSource?: string): void {
    audit.graphSource = graphSource;
    const auditText = JSON.stringify(audit);
    const manifest = join(backupDir, 'audit.json');
    writeAtomic(manifest, auditText, false);
    chmodSync(manifest, 0o400);
    artifactIdentities.set(manifest, stat(manifest));
    if (process.platform !== 'win32') for (const path of [backupDir, parent, directory]) {
      const dir = openSync(path, 'r');
      try { fsyncSync(dir); } finally { closeSync(dir); }
    }
    const reference: InputBackupReference = { directory: basename(backupDir), auditDigest: digest(auditText) };
    const saved = db.run("UPDATE workspace_input_upgrades SET backup=? WHERE batch=? AND state='preparing' AND backup=?",
      [JSON.stringify(reference), upgrade.batch, allocated]);
    if (saved.changes !== 1) problem(upgrade.goalId, 'The verified backup lost its original reservation.');
  }
  if (existingGraph && upgrade.target >= firstMerkleFormat) {
    prepareMerkleCutover(db, backup, board, baseline, upgrade.batch, upgrade.sourceDigest, registerBackup, assertSource, (object, size) => {
      if (objects.get(object) !== size) problem(ws.goalId, `Migrated root refers to unverified object ${object}.`);
    });
  } else registerBackup();
  // Replaying historical drafts must not materialize live sources and invalidate its own upgrade fence.
  const versions = upgrade.target >= firstMerkleFormat && baseline
    ? prepareVersionCutover(db, backup, board, baseline, existingGraph, readBackupObject) : undefined;
  const certification = upgrade.source.format >= firstFullWorkspaceFormat || !baseline
    ? certifyLegacyInputs(backup, board, baseline, upgrade.source, versions) : undefined;
  return { certification, verify: () => {
    if (dataVersion.get()!.data_version !== originalVersion) {
      using original = new Database(file, { readonly: true, strict: true });
      assertOriginalRows(db, original, upgrade, board, baseline);
    }
    verifyNative();
    const currentCatalogue = stat(catalogue);
    const currentObjects = stat(objectDir);
    if (!currentCatalogue?.isFile() || !catalogueStamp || identity(currentCatalogue) !== identity(catalogueStamp) ||
        (objectDirectory && (!currentObjects?.isDirectory() || identity(currentObjects) !== identity(objectDirectory)))) {
      problem(ws.goalId, 'The object catalogue or directory identity changed before cutover.');
    }
    if (audit.objectDatabase &&
        (!sameArtifact(catalogueStamp, currentCatalogue) || !sameArtifact(catalogueWalStamp, stat(catalogueWal)))) {
      // Other teams may append immutable objects. Only the certified source objects matter here.
      withContentReader(ws.root, content => {
        for (const [object, size] of objects) if (!verifiedObjects.has(join(objectDir, object))) content.verify(object, size);
      });
    }
    // Loose objects and backup artifacts were hashed before staging. A directory
    // stamp alone does not catch an in-place edit.
    for (const [path, before] of verifiedObjects) if (!sameArtifact(before, stat(path))) {
      problem(ws.goalId, `Verified object ${basename(path)} changed before cutover.`);
    }
    for (const [path, before] of artifactIdentities) if (!sameArtifact(before, stat(path))) {
      problem(ws.goalId, `Backup artifact or journal ${basename(path)} changed before cutover.`);
    }
  } };
}

function compareImages(a: TreeEntry | null, b: TreeEntry | null, physical = false): boolean {
  return a?.mode === b?.mode && a?.size === b?.size && a?.object === b?.object &&
    (physical || !a?.fileId || !b?.fileId || a.fileId === b.fileId);
}

function checkDelta(goal: string, revision: string, tree: Tree, files: readonly FileDelta[], physical = false): void {
  const paths = new Set<string>();
  for (const { path, before, after } of files) {
    checkPath(path);
    if (isControl(path) || paths.has(path) || (before && before.path !== path) || (after && after.path !== path) ||
        !compareImages(tree.get(path) ?? null, before, physical)) {
      problem(goal, `Revision ${revision} has a conflicting ${physical ? 'real ' : ''}preimage at ${path}.`);
    }
    paths.add(path);
    for (const image of [before, after]) if (image && (image.mode === directoryMode ? image.object !== null || image.size !== 0 :
      ![fileMode, executableMode].includes(image.mode) || !image.object || !sha256.test(image.object) ||
        !Number.isSafeInteger(image.size) || image.size < 0)) problem(goal, `Revision ${revision} has an invalid file image at ${path}.`);
  }
}

function checkPublication(goal: string, publication: Publication): void {
  if (!publication.diskReceipts.length) return; // Older synthetic handoffs deliberately have no physical effects.
  const files = new Map(publication.files.map(file => [file.path, file]));
  for (const receipt of publication.diskReceipts) {
    const file = files.get(receipt.path);
    if (!file || receipt.beforeFingerprint !== diskFingerprint(file.before) || receipt.afterFingerprint !== diskFingerprint(file.after)) {
      problem(goal, `Publication ${publication.batchId} has a conflicting receipt at ${receipt.path}.`);
    }
    files.delete(receipt.path);
  }
  if (files.size) problem(goal, `Publication ${publication.batchId} lacks a receipt for ${files.keys().next().value}.`);
}

export type InputCertification = {
  realRev?: string; head?: string; realTree?: string; sharedTree?: string;
  sequences: { real: number; shared: number };
};

function archivedRecovery(source: Database, goalRow: number, goalId: string, input: ExternalInput): boolean {
  if (input.realRevision !== undefined || !input.observed) return false;
  const hasTable = source.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  for (const table of ['workspace_goal_migrations', 'workspace_legacy_workflow', 'workspace_legacy_cutover']) {
    if (!hasTable.get(table)) continue;
    const prior = source.query<{ value: string }, [number, number, string, string]>(
      `SELECT item.value FROM ${table} archive, json_each(archive.snapshot,'$.board.externalInputs') item
      WHERE archive.goal_row_id=? AND archive.format<=? AND json_extract(archive.snapshot,'$.board.workspace.goalId')=?
        AND json_extract(item.value,'$.revision')=?`).get(goalRow, firstFullWorkspaceFormat, goalId, input.revision);
    if (prior && isDeepStrictEqual(JSON.parse(prior.value), input)) return true;
  }
  return false;
}

function certifyLegacyInputs(source: Database, board: LegacyInputBoard, baseline: Baseline | undefined, original: ControlGoal,
  versions?: VersionCutover): InputCertification {
  const { goalId, head, realRev, realIdentities: legacyIdentities } = board.workspace!;
  const compact = original.format >= firstInputHistoryFormat;
  const real = compact ? realInputs(source, board) : board.realInputs ?? [];
  const shared = compact ? externalInputs(source, board) : board.externalInputs ?? [];
  const identities = compact ? realIdentities(source, board) : legacyIdentities;
  if (!Array.isArray(real) || !Array.isArray(shared) || (identities !== undefined && (!identities || typeof identities !== 'object' || Array.isArray(identities)))) {
    problem(goalId, 'Malformed legacy input history.');
  }
  let realTree: string | undefined, sharedTree: string | undefined;
  if (baseline) {
    if (!head) problem(goalId, 'The shared head is missing.');
    const realRevisions = new Map<string, RealInput | undefined>([[baseline.tree, undefined]]);
    const writebacks = new Map<string, RealInput[]>();
    let realParent = baseline.tree, replayedReal = overlayTree(baseline.entries, []);
    for (const step of real) {
      if (step.previousRev !== realParent) problem(goalId, `Real revision ${step.revision} does not follow ${realParent}.`);
      if (!step.revision || realRevisions.has(step.revision)) problem(goalId, `Duplicate real revision ${step.revision}.`);
      realRevisions.set(step.revision, step);
      if (step.writebackId) {
        const prior = writebacks.get(step.writebackId);
        if (prior) prior.push(step);
        else writebacks.set(step.writebackId, [step]);
      }
      // Logical native IDs do not authenticate physical disk preimages.
      checkDelta(goalId, step.revision, replayedReal, step.files, true);
      const next = new Map(replayedReal);
      for (const { path, after } of step.files) if (after) next.set(path, after); else next.delete(path);
      versions?.real(step, replayedReal, next);
      replayedReal = next;
      realParent = step.revision;
    }
    realTree = treeHash(versions ? replayedReal : overlayTree([...replayedReal.values()], []));
    if ((realRev ?? baseline.tree) !== realParent) problem(goalId, `The real input chain does not reach ${realRev ?? '(missing revision)'}.`);
    const steps = legacyMainlineSteps({ ...board, externalInputs: shared }, baseline.tree, head);
    if (steps.length !== shared.length + (board.publications?.length ?? 0)) problem(goalId, 'The shared mainline contains unreachable steps.');
    const sharedOrdinals = new Map([[baseline.tree, 0]]);
    let previous = overlayTree(baseline.entries, []);
    for (const step of steps) {
      const revision = 'batchId' in step ? step.publishedRev : step.revision;
      sharedOrdinals.set(revision, sharedOrdinals.size);
      if ('realRevision' in step && step.realRevision && !realRevisions.has(step.realRevision)) {
        problem(goalId, `Shared revision ${revision} refers to missing real revision ${step.realRevision}.`);
      }
      if ('batchId' in step) checkPublication(goalId, step);
      checkDelta(goalId, revision, previous, step.files);
      const stored = versions ? versions.stored(revision) : legacyRevisionTree(source, baseline, revision);
      if (original.format >= firstGoalIntentFormat && 'recovery' in step && step.recovery) {
        const { recovery } = step;
        const legacy = archivedRecovery(source, original.id, goalId, step);
        const realRevision = legacy ? step.revision : step.realRevision;
        verifyRecoveryPublication(source, board, step, previous, stored, legacy ? { legacy: true } : undefined);
        const writeback = writebacks.get(recovery.batchId);
        const landed = writeback?.length === 1 ? writeback[0] : undefined;
        const observed = realRevision ? realRevisions.get(realRevision) : undefined;
        const external = externalFiles(step);
        if (recovery.files.length && (!landed || !isDeepStrictEqual(landed.fragments, recovery.fragments) ||
          landed.files.length !== recovery.files.length || landed.files.some(({ path, before, after }, i) => {
            const file = recovery.files[i]!;
            return file.path !== path || !compareImages(file.before, before, true) || !compareImages(file.after, after, true);
          }))) problem(goalId, `Recovery ${recovery.batchId} has mismatched physical writeback or attribution.`);
        if (external.length && (!observed || observed.writebackId || !isDeepStrictEqual(observed.files, external))) {
          problem(goalId, `Recovery ${recovery.batchId} has mismatched external observations at ${realRevision ?? '(missing revision)'}.`);
        }
      }
      let size = previous.size;
      const changed = new Map(step.files.map(({ path, before, after }) => {
        size += Number(after !== null) - Number(before !== null);
        return [path, after] as const;
      }));
      for (const [path, entry] of stored) {
        if (!compareImages(entry, changed.has(path) ? changed.get(path)! : previous.get(path) ?? null)) {
          problem(goalId, `Revision ${revision} disagrees with its stored tree at ${path}.`);
        }
      }
      if (size !== stored.size) problem(goalId, `Revision ${revision} disagrees with its stored tree paths.`);
      versions?.shared(step, previous, stored);
      previous = stored;
    }
    sharedTree = treeHash(previous);
    if (versions) versions.finish(sharedOrdinals, realRevisions);
    else {
      const revisions = new Set([head]);
      for (const group of board.groups ?? []) {
        const ledger = readLedger(board, source, group.groupId);
        const through = ledger?.state.realThrough;
        if (through !== undefined) {
          // The comparator records the shared target, not its physical revision.
          const start = sharedOrdinals.get(group.syncedRev), end = sharedOrdinals.get(through);
          if (start === undefined || end === undefined || start > end) {
            problem(goalId, `Group ${group.groupId} has an invalid shared input boundary ${group.syncedRev} → ${through}.`);
          }
        }
        for (const revision of [group.head, group.syncedRev, group.source.head, ledger?.state.checkpoint?.head]) {
          if (revision && !revisions.has(revision)) {
            legacyRevisionTree(source, baseline, revision);
            revisions.add(revision);
          }
        }
      }
    }
  } else if (head !== undefined || realRev !== undefined || real.length || shared.length || Object.keys(identities ?? {}).length ||
    board.groups?.some(group => group.checkpointId || readLedger(board, source, group.groupId)?.state.restoreCheckpointId)) {
    problem(goalId, 'Input history has no original baseline.');
  }
  if (identities) for (const [path, value] of Object.entries(identities)) {
    checkPath(path);
    if (isControl(path) || (value !== null && (typeof value !== 'string' || !value))) problem(goalId, `Invalid real identity at ${path}.`);
  }
  return { realRev: realRev ?? baseline?.tree, head, realTree, sharedTree,
    sequences: { real: real.length, shared: shared.length + (board.publications?.length ?? 0) } };
}

/** Only the certified encoding is installed; the source owns all references until commit. */
export function prepareInputCutover(db: Database, upgrade: InputUpgrade, board: LegacyInputBoard,
  certification: InputCertification | undefined): void {
  const { goalId, realIdentities: identities, inputHistory } = board.workspace!;
  const { realInputs: real = [], externalInputs: shared = [] } = board;
  if (!certification || inputHistory !== undefined) problem(goalId, 'The pre-cutover input history is not a certified legacy snapshot.');
  initializeInputHistory(db, board, upgrade.batch, { staging: true });
  for (const step of real) stageRealInput(db, board, step);
  for (const step of shared) stageExternalInput(db, board, step);
  if (identities) stageRealIdentities(db, board, identities);
  function sameEncoding(original: readonly unknown[], restored: readonly unknown[]) {
    return original.length === restored.length && original.every((step, n) => JSON.stringify(step) === JSON.stringify(restored[n]));
  }
  if (!sameEncoding(real, realInputs(db, board)) || !sameEncoding(shared, externalInputs(db, board)) ||
      !isDeepStrictEqual({ ...identities }, { ...realIdentities(db, board) })) {
    problem(goalId, 'Prepared steps, attribution, receipts or path identities do not preserve their original encoding.');
  }
  delete board.realInputs;
  delete board.externalInputs;
  delete board.workspace!.realIdentities;
  const executionReports = stageExecutionReports(db, board);
  db.run("UPDATE workspace_input_upgrades SET certification=? WHERE batch=? AND state='preparing'", [
    JSON.stringify({ ...certification, inputHistory: board.workspace!.inputHistory, executionReports }), upgrade.batch,
  ]);
}

export function certifyContentCutover(db: Database, upgrade: InputUpgrade, board: Board, certification: InputCertification | undefined): void {
  if (!certification || !board.workspace?.inputHistory) problem(upgrade.goalId, 'The compact source has no verified history reference.');
  db.run("UPDATE workspace_input_upgrades SET certification=? WHERE batch=? AND state='preparing'", [
    JSON.stringify({ ...certification, inputHistory: board.workspace.inputHistory }), upgrade.batch,
  ]);
}

export function commitInputUpgrade(db: Database, upgrade: InputUpgrade, board: Board): void {
  if (upgrade.source.format < firstInputHistoryFormat && upgrade.target >= firstInputHistoryFormat) sealInputHistory(db, board);
  const result = db.run(`UPDATE workspace_input_upgrades SET state='committed' WHERE batch=? AND goal_row_id=?
    AND source_digest=? AND state='preparing' AND json_type(backup,'$.auditDigest')='text' AND (? < ? OR certification IS NOT NULL)`,
  [upgrade.batch, upgrade.source.id, upgrade.sourceDigest, upgrade.target, firstInputHistoryFormat]);
  if (result.changes !== 1) problem(upgrade.goalId, 'The verified backup or cutover certificate is missing.');
  if (upgrade.source.format >= firstVersionGraphFormat && upgrade.target >= firstMerkleFormat) finishMerkleCutover(db, upgrade.goalId);
}
