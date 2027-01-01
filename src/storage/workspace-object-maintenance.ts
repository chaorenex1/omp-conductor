import { Database } from 'bun:sqlite';
import { closeSync, constants, fsyncSync, fstatSync, mkdirSync, openSync, readSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { dirname, join, toNamespacedPath } from 'node:path';
import { dlopen, ptr, type Library } from 'bun:ffi';
import { directoryIdentity, identity, stat } from '../baseline/baseline-git.ts';
import { ContributionError } from '../workspace/checkpoints.ts';
import { checkedContentPaths, objectTempName, syncObjectDirectory } from './content-object-files.ts';
import { controlLocation } from './control-db.ts';
import { orphanedInputScans } from './input-history.ts';
import { assertNoLostControl, assertObjectAdmission } from './object-upgrade.ts';
import { processIdentity, processOwnerState } from './process-identity.ts';
import { pendingRealIndexes } from './real-index.ts';

export interface ObjectMaintenance {
  token: string;
  kind: 'adoption' | 'collection';
  owner_pid: number | null;
  owner_identity: string | null;
  payload: string;
  position: number;
}

export function readObjectMaintenance(db: Database): ObjectMaintenance | null {
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_object_maintenance'").get()) return null;
  return db.query<ObjectMaintenance, []>('SELECT token,kind,owner_pid,owner_identity,payload,position FROM workspace_object_maintenance WHERE id=1').get();
}

export function objectMaintenanceBlocker(db: Database): string | undefined {
  return maintenanceBlocker(readObjectMaintenance(db));
}

function maintenanceBlocker(pending: ObjectMaintenance | null): string | undefined {
  return pending?.kind === 'collection' ? 'An object collection has not settled. Use /collect-team to inspect or finish it.'
    : pending ? 'The object catalogue is being prepared. Resume the interrupted project start only after its owner stops.' : undefined;
}

export function assertObjectMaintenanceClear(db: Database): void {
  const reason = objectMaintenanceBlocker(db);
  if (reason) throw new ContributionError('RECOVERY_REQUIRED', reason);
}

export const contentWriterTable = 'workspace_content_writers';
export const objectBootstrapTable = 'workspace_object_bootstrap';
export const contentSpoolTable = 'workspace_content_spools';

const directoryApi = {
  CreateDirectoryW: { args: ['ptr', 'ptr'], returns: 'i32' },
  GetLastError: { args: [], returns: 'u32' },
  LocalFree: { args: ['u64'], returns: 'u64' },
} as const;
const securityApi = {
  ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ['ptr', 'u32', 'ptr', 'ptr'], returns: 'i32' },
} as const;
let windowsDirectories: { kernel: Library<typeof directoryApi>; security: Library<typeof securityApi> } | undefined;

/** Protect unpublished resources even when the workspace inherits a shared NTFS ACL. */
export function mkdirPrivateObjectDirectory(path: string): void {
  if (process.platform !== 'win32') { mkdirSync(path, { mode: 0o700 }); return; }
  const { kernel, security } = windowsDirectories ??= {
    kernel: dlopen('kernel32.dll', directoryApi), security: dlopen('advapi32.dll', securityApi),
  };
  const descriptor = Buffer.alloc(8);
  const acl = Buffer.from('D:P(A;OICI;FA;;;OW)(A;OICI;FA;;;SY)\0', 'utf16le');
  if (!security.symbols.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(acl), 1, ptr(descriptor), null)) {
    throw new Error('Cannot establish a private object directory security descriptor.');
  }
  const native = descriptor.readBigUInt64LE();
  try {
    const attributes = Buffer.alloc(24); // Win64 SECURITY_ATTRIBUTES, without handle inheritance.
    attributes.writeUInt32LE(attributes.length);
    descriptor.copy(attributes, 8);
    if (!kernel.symbols.CreateDirectoryW(ptr(Buffer.from(`${toNamespacedPath(path)}\0`, 'utf16le')), ptr(attributes))) {
      const error = kernel.symbols.GetLastError();
      throw new Error(`Cannot acquire a private object directory (Win32 ${error}): ${path}`);
    }
  } finally { kernel.symbols.LocalFree(native); }
}

type Owner = { pid: number; identity: string };
type SpoolKind = 'native' | 'git';
type ContentSpool = {
  operation: string; kind: SpoolKind; owner_pid: number; owner_identity: string; parents: string; spool_identity: string | null;
  cleanup_pid: number | null; cleanup_identity: string | null; quarantine: string | null;
  witness_identity: string | null; stream_identity: string | null; input_identity: string | null;
};

function contentSpoolPaths(root: string, operation: string, kind: SpoolKind) {
  const { objects } = checkedContentPaths(root);
  const native = objectTempName(operation); // Validate the operation before deriving either path.
  const name = kind === 'native' ? native : `.git-stage-${operation}`;
  const directory = join(objects, name);
  const parents = JSON.stringify([root, join(root, '.omp'), dirname(objects), objects].map(directoryIdentity));
  return { objects, directory, parents, temporary: `${name}/stream` };
}

type SpoolPathProof = Pick<ContentSpool, 'operation' | 'kind' | 'parents' | 'spool_identity' |
  'witness_identity' | 'stream_identity' | 'input_identity'>;

const noFollow = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW;
const nativeFileIdentity = (info: BigIntStats) => `${info.dev}:${info.ino}`;

function readSpoolWitness(file: string, expected: string | null): string | null {
  const before = stat(file);
  if (!expected || !before?.isFile() || before.nlink !== 1n || identity(before) !== expected || before.size > 42n || !before.size) return null;
  const fd = openSync(file, constants.O_RDONLY | noFollow);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || identity(opened) !== expected || opened.size !== before.size) return null;
    const buffer = Buffer.allocUnsafe(43);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    const after = fstatSync(fd, { bigint: true });
    const named = stat(file);
    if (BigInt(size) !== opened.size || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs ||
        !named?.isFile() || named.nlink !== 1n || identity(named) !== expected || named.mtimeNs !== after.mtimeNs) return null;
    const value = buffer.toString('latin1', 0, size);
    return /^(?:0|[1-9]\d{0,19}):[1-9]\d{0,19}\n(?![\s\S])/.test(value) ? value.slice(0, -1) : null;
  } finally { closeSync(fd); }
}

function retireSpoolFiles(root: string, spool: SpoolPathProof): string | null {
  if (!spool.spool_identity) return null; // The creator did not prove that it acquired the reserved name.
  const p = contentSpoolPaths(root, spool.operation, spool.kind);
  const checkDirectory = (current = contentSpoolPaths(root, spool.operation, spool.kind)) => {
    const dir = stat(current.directory);
    if (current.parents !== spool.parents || (dir && (!dir.isDirectory() || identity(dir) !== spool.spool_identity))) return 'changed';
    return dir ? 'present' : 'absent';
  };
  const initial = checkDirectory(p);
  if (initial === 'changed') return 'The content spool directory identity changed.';
  let quarantine: string | null = null;
  function remove(name: string, expected: string | null, stream?: BigIntStats) {
    const state = checkDirectory();
    if (state === 'changed') { quarantine ??= 'The content spool directory identity changed.'; return; }
    if (state === 'absent') return;
    const file = join(p.directory, name);
    const info = stat(file);
    if (!info) return;
    if (!expected || !info.isFile() || !info.ino || info.nlink !== 1n ||
        (stream ? nativeFileIdentity(info) !== expected || identity(info) !== identity(stream) : identity(info) !== expected)) {
      quarantine ??= `The content spool ${name} has no matching ownership proof.`;
      return;
    }
    unlinkSync(file);
  }
  if (initial === 'present') {
    if (spool.kind === 'native') {
      const stream = stat(join(p.directory, 'stream'));
      if (stream) remove('stream', readSpoolWitness(join(p.directory, 'ownership'), spool.witness_identity), stream);
      // Retain the witness alongside any unverified stream for diagnosis.
      if (!quarantine) remove('ownership', spool.witness_identity);
    } else {
      remove('stream', spool.stream_identity);
      remove('input', spool.input_identity);
    }
    const state = checkDirectory();
    if (state === 'changed') quarantine ??= 'The content spool directory identity changed.';
    else if (state === 'present' && !quarantine) {
      try { rmdirSync(p.directory); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOTEMPTY' || code === 'EEXIST') quarantine = 'Unidentified resources remain in the content spool.';
        else if (code !== 'ENOENT') throw error;
      }
    }
  }
  // Flush the retained directory after partial cleanup and the parent after removal.
  const final = checkDirectory();
  if (final === 'changed') return quarantine ?? 'The content spool directory identity changed.';
  if (quarantine && final === 'present') syncObjectDirectory(p.directory);
  syncObjectDirectory(p.objects);
  return quarantine;
}

function spoolTablePresent(db: Database): boolean {
  return !!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(contentSpoolTable);
}

function retireContentSpool(root: string, db: Database, operation: string, kind: SpoolKind, ownScope = false): boolean {
  const pid = process.pid, owner = processIdentity(pid);
  const spool = db.transaction(() => {
    const row = db.query<ContentSpool, [string, SpoolKind]>(`SELECT * FROM ${contentSpoolTable} WHERE operation=? AND kind=?`).get(operation, kind);
    if (!row || row.quarantine !== null) return;
    const closedOwnScope = ownScope && kind === 'git' && row.owner_pid === pid && row.owner_identity === owner;
    if ((!closedOwnScope && processOwnerState(row.owner_pid, row.owner_identity) !== 'stopped') ||
        (row.cleanup_pid !== null && processOwnerState(row.cleanup_pid, row.cleanup_identity ?? undefined) !== 'stopped')) return false;
    db.run(`UPDATE ${contentSpoolTable} SET cleanup_pid=?,cleanup_identity=? WHERE operation=? AND kind=?`, [pid, owner, operation, kind]);
    return row;
  }).immediate();
  if (!spool) return spool !== false;
  try {
    const quarantine = retireSpoolFiles(root, spool);
    if (quarantine) db.run(`UPDATE ${contentSpoolTable} SET quarantine=?,cleanup_pid=NULL,cleanup_identity=NULL
      WHERE operation=? AND kind=? AND cleanup_pid=? AND cleanup_identity=?`, [quarantine, operation, kind, pid, owner]);
    else db.run(`DELETE FROM ${contentSpoolTable} WHERE operation=? AND kind=? AND cleanup_pid=? AND cleanup_identity=?`, [operation, kind, pid, owner]);
  } catch (error) {
    db.run(`UPDATE ${contentSpoolTable} SET cleanup_pid=NULL,cleanup_identity=NULL WHERE operation=? AND kind=? AND cleanup_pid=? AND cleanup_identity=?`,
      [operation, kind, pid, owner]);
    throw error;
  }
  return true;
}

/** Reclaim bound spools only after the recorded process and any previous cleaner stop. */
export function recoverContentSpools(root: string, db: Database, operation?: string): boolean {
  if (!spoolTablePresent(db)) return true;
  if (operation) {
    const native = retireContentSpool(root, db, operation, 'native');
    return retireContentSpool(root, db, operation, 'git') && native;
  }
  const page = db.query<Pick<ContentSpool, 'operation' | 'kind'>, [string, string]>(`SELECT operation,kind FROM ${contentSpoolTable}
    WHERE quarantine IS NULL AND (operation,kind)>(?,?) ORDER BY operation,kind LIMIT 64`);
  let after = '', kind = '', settled = true;
  for (;;) {
    const rows = page.all(after, kind);
    if (!rows.length) return settled;
    for (const row of rows) {
      if (!retireContentSpool(root, db, row.operation, row.kind)) settled = false;
      ({ operation: after, kind } = row);
    }
  }
}

/** An epoch may retire only its own baseline captures and legacy real-input scans. */
export function recoverTeamContentSpools(root: string, db: Database, goalId: string): void {
  if (!spoolTablePresent(db)) return;
  const captures = db.query<{ id: string }, [string]>(
    `SELECT DISTINCT capture.id FROM workspace_baseline_captures capture
      JOIN ${contentSpoolTable} spool ON spool.operation=capture.id WHERE capture.goal_id=? AND spool.quarantine IS NULL`).all(goalId);
  for (const { id } of captures) {
    if (!recoverContentSpools(root, db, id)) throw new ContributionError('RECOVERY_REQUIRED', 'A team baseline content writer has not stopped.');
  }
  for (const { scan } of orphanedInputScans(db, undefined, goalId)) {
    if (!recoverContentSpools(root, db, scan)) {
      throw new ContributionError('RECOVERY_REQUIRED', 'A team input content writer has not stopped.');
    }
  }
}

export function assertContentSpoolsSettled(db: Database): void {
  if (spoolTablePresent(db) && db.query(`SELECT 1 FROM ${contentSpoolTable} WHERE quarantine IS NULL LIMIT 1`).get()) {
    throw new ContributionError('RECOVERY_REQUIRED', 'A content writer spool has not settled. Reconcile after its owner stops.');
  }
}

function protectContentSpool(root: string, controlFile: string, owner: Owner, operation: string, kind: SpoolKind, admit?: (db: Database) => void) {
  const { objects, directory, parents, temporary } = contentSpoolPaths(root, operation, kind);
  const db = stat(controlFile) ? new Database(controlFile, { readwrite: true, strict: true }) : undefined;
  if (!db && admit) throw new Error('Content spool admission requires a control database.');
  if (!db) assertNoLostControl(root);
  const proof: SpoolPathProof = { operation, kind, parents, spool_identity: null, witness_identity: null, stream_identity: null, input_identity: null };
  let ownershipIdentity: string | undefined;
  let reserved = false;
  try {
    if (db) {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL');
      db.transaction(() => {
        assertObjectAdmission(db);
        assertObjectMaintenanceClear(db);
        admit?.(db);
        db.exec(`CREATE TABLE IF NOT EXISTS ${contentSpoolTable} (
          operation TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('native','git')), owner_pid INTEGER NOT NULL, owner_identity TEXT NOT NULL,
          parents TEXT NOT NULL, spool_identity TEXT, witness_identity TEXT, stream_identity TEXT, input_identity TEXT,
          cleanup_pid INTEGER, cleanup_identity TEXT, quarantine TEXT, PRIMARY KEY(operation,kind)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS workspace_content_spools_pending ON ${contentSpoolTable}(operation,kind) WHERE quarantine IS NULL`);
        db.run(`INSERT INTO ${contentSpoolTable} (operation,kind,owner_pid,owner_identity,parents) VALUES (?,?,?,?,?)`,
          [operation, kind, owner.pid, owner.identity, parents]);
      }).immediate();
      reserved = true;
    }
    mkdirPrivateObjectDirectory(directory); // An existing name is never taken over by another attempt.
    proof.spool_identity = directoryIdentity(directory);
    if (contentSpoolPaths(root, operation, kind).parents !== parents) throw new Error('The content spool parents changed.');
    db?.run(`UPDATE ${contentSpoolTable} SET spool_identity=? WHERE operation=? AND kind=?`, [proof.spool_identity, operation, kind]);
    if (kind === 'native') {
      const fd = openSync(join(directory, 'ownership'), constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | noFollow, 0o600);
      try {
        const witness = fstatSync(fd, { bigint: true });
        if (!witness.isFile() || !witness.ino || witness.nlink !== 1n || witness.size !== 0n) throw new Error('Unsafe native spool witness.');
        proof.witness_identity = identity(witness);
        ownershipIdentity = nativeFileIdentity(witness);
        db?.run(`UPDATE ${contentSpoolTable} SET witness_identity=? WHERE operation=? AND kind=?`, [proof.witness_identity, operation, kind]);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      syncObjectDirectory(directory);
    }
    syncObjectDirectory(objects);
  } catch (error) {
    try {
      if (kind === 'git') {
        // The setup has not returned a writable scope, so our own reservation can be retired even while this process lives.
        let quarantine: string | null = null;
        try { quarantine = retireSpoolFiles(root, proof); }
        catch (cleanupError) {
          quarantine = 'The failed Git spool setup could not be physically retired.';
          throw cleanupError;
        } finally {
          if (reserved) {
            const ownerKey = [operation, kind, owner.pid, owner.identity] as const;
            if (quarantine) db!.run(`UPDATE ${contentSpoolTable} SET quarantine=?
              WHERE operation=? AND kind=? AND owner_pid=? AND owner_identity=? AND cleanup_pid IS NULL`, [quarantine, ...ownerKey]);
            else db!.run(`DELETE FROM ${contentSpoolTable}
              WHERE operation=? AND kind=? AND owner_pid=? AND owner_identity=? AND cleanup_pid IS NULL`, [...ownerKey]);
          }
        }
      }
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Content spool setup and retirement failed.');
    } finally { db?.close(); }
    throw error;
  }
  function bindGitSlot(column: 'stream_identity' | 'input_identity', value: string | null) {
    if (contentSpoolPaths(root, operation, kind).parents !== parents || directoryIdentity(directory) !== proof.spool_identity) {
      throw new Error('The Git content spool directory identity changed.');
    }
    if (db && db.run(`UPDATE ${contentSpoolTable} SET ${column}=? WHERE operation=? AND kind='git' AND owner_pid=? AND owner_identity=?
      AND quarantine IS NULL`, [value, operation, owner.pid, owner.identity]).changes !== 1) {
      throw new Error('The Git content spool reservation changed.');
    }
    proof[column] = value;
  }
  function close() {
    try {
      if (db) {
        if (!retireContentSpool(root, db, operation, kind, kind === 'git')) throw new Error('The content spool writer has not stopped.');
      } else {
        if (kind === 'native' && processOwnerState(owner.pid, owner.identity) !== 'stopped') throw new Error('The content spool writer has not stopped.');
        retireSpoolFiles(root, proof);
      }
    } finally { db?.close(); }
  }
  return { directory, temporary, identity: proof.spool_identity!, ownershipIdentity,
    bindStream: (value: string | null) => bindGitSlot('stream_identity', value),
    bindInput: (value: string | null) => bindGitSlot('input_identity', value), close, [Symbol.dispose]: close };
}

export function protectGitObjectSpool(root: string, operation: string) {
  return protectContentSpool(root, controlLocation(root).file, { pid: process.pid, identity: processIdentity(process.pid) }, operation, 'git');
}

export function assertObjectBootstrapSettled(db: Database, goalId?: string): void {
  if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(objectBootstrapTable) &&
      db.query(`SELECT 1 FROM ${objectBootstrapTable} WHERE operation IS NOT NULL AND (? IS NULL OR goal_id=?)`)
        .get(goalId ?? null, goalId ?? null)) {
    throw new ContributionError('RECOVERY_REQUIRED', 'The first object catalogue has not settled. Resume the interrupted baseline capture after its writers stop.');
  }
}

/** Make a producer visible before writing the first object, without locking either DB during I/O. */
export function protectContentWriter(root: string, owner?: Owner, operation?: string,
  admit?: (db: Database) => void): (() => void) & { ownershipIdentity?: string } {
  const { file } = controlLocation(root);
  if (owner && processOwnerState(owner.pid, owner.identity) !== 'active') {
    throw new Error('The content object writer has not established its process identity.');
  }
  if (operation !== undefined) {
    if (!owner) throw new Error('A native content spool requires its writer identity.');
    const spool = protectContentSpool(root, file, owner, operation, 'native', admit);
    return Object.assign(spool.close, { ownershipIdentity: spool.ownershipIdentity });
  }
  const registration = reserveStandaloneWriter(root, file, 5000, owner, admit);
  return () => {
    if (!registration) return;
    try { registration.retire(); }
    finally { registration.db.close(); }
  };
}

type ContentWriterRegistration = { db: Database; retire(): void };

function reserveStandaloneWriter(root: string, file: string, timeout: number, owner?: Owner,
  admit?: (db: Database) => void, deferCollection = false): ContentWriterRegistration | null | undefined {
  // Standalone catalogues have no control database and cannot collect archives.
  if (!stat(file)) {
    if (admit) throw new Error('Content writer admission requires a control database.');
    assertNoLostControl(root);
    return;
  }
  const token = crypto.randomUUID();
  const { pid, identity } = owner ?? { pid: process.pid, identity: processIdentity(process.pid) };
  const db = new Database(file, { readwrite: true, strict: true });
  try {
    db.exec(`PRAGMA busy_timeout=${timeout}`);
    const registered = db.transaction(() => {
      assertObjectAdmission(db);
      const pending = readObjectMaintenance(db);
      if (deferCollection && pending?.kind === 'collection') return false;
      const reason = maintenanceBlocker(pending);
      if (reason) throw new ContributionError('RECOVERY_REQUIRED', reason);
      admit?.(db);
      db.exec(`CREATE TABLE IF NOT EXISTS ${contentWriterTable} (
        token TEXT PRIMARY KEY, owner_pid INTEGER NOT NULL, owner_identity TEXT NOT NULL
      ) WITHOUT ROWID`);
      db.run(`INSERT INTO ${contentWriterTable} VALUES (?,?,?)`, [token, pid, identity]);
      return true;
    }).immediate();
    if (!registered) { db.close(); return null; }
  } catch (error) { db.close(); throw error; }
  return { db, retire() {
    db.run(`DELETE FROM ${contentWriterTable} WHERE token=? AND owner_pid=? AND owner_identity=?`, [token, pid, identity]);
  } };
}

function writerReservationBusy(error: unknown) {
  const failure = error as { code?: string; errno?: number } | null;
  return failure?.code?.startsWith('SQLITE_BUSY') || (failure?.errno !== undefined && (failure.errno & 0xff) === 5);
}

/** An async reader reserves without waiting for a state writer or a collection to settle. */
export function tryProtectContentWriter(root: string): (() => boolean) | undefined {
  let registration: ContentWriterRegistration | null | undefined;
  try { registration = reserveStandaloneWriter(root, controlLocation(root).file, 0, undefined, undefined, true); }
  catch (error) {
    if (writerReservationBusy(error)) return;
    throw error;
  }
  if (registration === null) return; // Collection has acquired exclusion.
  if (!registration) return () => true; // A standalone catalog has no collector.
  const { db, retire } = registration;
  let released = false;
  return () => {
    if (released) return true;
    try { retire(); }
    catch (error) {
      if (writerReservationBusy(error)) return false;
      released = true;
      db.close();
      throw error;
    }
    released = true;
    db.close();
    return true;
  };
}

/** The capture reservation pins acquired content until baseline installation or interrupted-stage cleanup. */
export function assertBaselineCaptureSettled(db: Database, goalId?: string): void {
  const pending = goalId === undefined ? db.query('SELECT 1 FROM workspace_baseline_captures LIMIT 1').get()
    : db.query('SELECT 1 FROM workspace_baseline_captures WHERE goal_id=? LIMIT 1').get(goalId);
  if (pending) throw new ContributionError('RECOVERY_REQUIRED', 'An earlier baseline capture has not settled.');
}

export function assertObjectWritersStopped(db: Database): void {
  assertObjectBootstrapSettled(db);
  assertContentSpoolsSettled(db);
  if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(contentWriterTable)) {
    for (const writer of db.query<{ owner_pid: number; owner_identity: string }, []>(
      `SELECT DISTINCT owner_pid,owner_identity FROM ${contentWriterTable}`).iterate()) {
      if (processOwnerState(writer.owner_pid, writer.owner_identity) !== 'stopped') {
        throw new ContributionError('RECOVERY_REQUIRED', 'An earlier content object writer has not stopped.');
      }
    }
  }
  for (const scan of orphanedInputScans(db)) if (scan.state !== -1 && processOwnerState(scan.owner_pid, scan.owner_identity) !== 'stopped') {
    throw new ContributionError('RECOVERY_REQUIRED', 'An earlier real-input object writer has not stopped.');
  }
  for (const batch of pendingRealIndexes(db)) if (batch.state !== -1 && processOwnerState(batch.owner_pid, batch.owner_identity) !== 'stopped') {
    throw new ContributionError('RECOVERY_REQUIRED', 'An earlier real-index object writer has not stopped.');
  }
  assertBaselineCaptureSettled(db);
}

export function maintenanceStopped(pending: ObjectMaintenance): boolean {
  return pending.owner_pid === null ? pending.owner_identity === null
    : Number.isSafeInteger(pending.owner_pid) && pending.owner_pid > 0 &&
      processOwnerState(pending.owner_pid, pending.owner_identity ?? undefined) === 'stopped';
}

export function reserveObjectMaintenance(db: Database, kind: ObjectMaintenance['kind'], token: string, payload: string): void {
  if (!db.inTransaction) throw new Error('Object maintenance reservations require a control transaction.');
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_object_maintenance (
    id INTEGER PRIMARY KEY CHECK(id=1), token TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('adoption','collection')),
    owner_pid INTEGER, owner_identity TEXT, payload TEXT NOT NULL, position INTEGER NOT NULL
  )`);
  db.run('INSERT INTO workspace_object_maintenance VALUES (1,?,?,?,?,?,0)', [token, kind, process.pid, processIdentity(process.pid), payload]);
}

export function ownsObjectMaintenance(pending: ObjectMaintenance | null, kind: ObjectMaintenance['kind'], token: string): pending is ObjectMaintenance {
  return !!pending && pending.kind === kind && pending.token === token && pending.owner_pid === process.pid &&
    pending.owner_identity === processIdentity(process.pid);
}