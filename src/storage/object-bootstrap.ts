import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, fstatSync, openSync, opendirSync, readSync, rmdirSync, unlinkSync,
  writeFileSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import { directoryIdentity, identity, stat } from '../baseline/baseline-git.ts';
import { assertObjectKey, blobLimit, checkedContentPaths, looseInfo, moveObjectNoReplace, objectTempName, syncObjectDirectory } from './content-object-files.ts';
import { createContentBatch, initializeContentObjects, requireContentObjects, withContentReader } from './content-objects.ts';
import { controlLocation } from './control-db.ts';
import { assertObjectSchema, projectCatalogId } from './object-schema.ts';
import { processIdentity, processOwnerState } from './process-identity.ts';
import { assertObjectMaintenanceClear, mkdirPrivateObjectDirectory, objectBootstrapTable as table } from './workspace-object-maintenance.ts';

type Owner = { pid: number; identity: string };
export interface ObjectBootstrap {
  directory: string;
  database: string;
  databaseIdentity: string;
  enroll(child: Owner): void;
  publish(manifest: { entries: Iterable<readonly [string, number]> }): boolean;
  replay(manifest: { entries: ReadonlyMap<string, number> }, signal?: AbortSignal): Promise<void>;
  close(): void;
}
type FrozenFile = { id: string; size: string; mtime: string };
type InstallManifest = { catalog: FrozenFile; batch: FrozenFile; digest: string; receipts: number };
type Custody = {
  goal_id: string; eligible: number; operation: string | null;
  owner_pid: number | null; owner_identity: string | null; child_pid: number | null; child_identity: string | null;
  control_identity: string | null; object_identity: string | null; state_identity: string | null;
  private_identity: string | null; catalog_identity: string | null; manifest: string | null; settled: number;
  installed_catalog: string | null;
};

const walFiles = ['-wal', '-shm', '-journal'];
const privateFiles = new Set(['objects.db', ...walFiles.map(suffix => `objects.db${suffix}`), 'install.manifest']);
const noFollow = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW;
const own = (): Owner => ({ pid: process.pid, identity: processIdentity(process.pid) });
const stopped = (pid: number | null, owner: string | null) => pid === null ? owner === null
  : processOwnerState(pid, owner ?? undefined) === 'stopped';

function readCustody(db: Database): Custody | null {
  return db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
    ? db.query<Custody, []>(`SELECT * FROM ${table} WHERE id=1`).get() : null;
}

function fileInfo(path: string) {
  const info = stat(path);
  if (info && (!info.isFile() || !info.ino || info.nlink !== 1n)) throw new Error(`Unsafe object catalogue file: ${path}`);
  return info;
}

function snapshot(info: BigIntStats): FrozenFile {
  return { id: identity(info), size: String(info.size), mtime: String(info.mtimeNs) };
}

function matches(info: BigIntStats, expected: FrozenFile): boolean {
  return identity(info) === expected.id && String(info.size) === expected.size && String(info.mtimeNs) === expected.mtime;
}

function sidecars(file: string): boolean {
  return walFiles.some(suffix => !!fileInfo(file + suffix));
}

function stateIdentity(db: Database): string {
  const info = fileInfo(db.filename);
  if (!info) throw new Error('The control database disappeared during the first object capture.');
  return identity(info);
}

function controlParents(root: string, control: string) {
  return JSON.stringify([root, join(root, '.omp'), control].map(directoryIdentity));
}

function paths(root: string, operation: string, row: Custody) {
  const { directory: control } = controlLocation(root);
  const active = join(control, 'objects.db');
  objectTempName(operation);
  const privateDir = join(control, `.objects-bootstrap-${operation}`);
  const database = join(privateDir, 'objects.db');
  const manifest = join(privateDir, 'install.manifest');
  const objects = join(control, 'objects');
  function checkParents(db: Database) {
    // Check every ancestor, including the loose-object namespace, before any path effect.
    checkedContentPaths(root);
    if (controlParents(root, control) !== row.control_identity || directoryIdentity(objects) !== row.object_identity ||
        stateIdentity(db) !== row.state_identity) throw new Error('The first object capture storage identity changed.');
  }
  function checkPrivate() {
    if (!row.private_identity || directoryIdentity(privateDir) !== row.private_identity) {
      throw new Error('The private object catalogue directory identity changed.');
    }
  }
  return { control, active, objects, privateDir, database, manifest, checkParents, checkPrivate };
}

/** Only the first goal can defer publishing the catalogue. Existing stores use the regular WAL path. */
export function canDeferFirstObjectCatalog(root: string, db: Database): boolean {
  if (db.query('SELECT 1 FROM goals LIMIT 1').get()) return false;
  const { file, objects } = checkedContentPaths(root, true);
  if (fileInfo(file) || sidecars(file)) return false;
  const dir = opendirSync(objects);
  try { if (dir.readSync()) return false; }
  finally { dir.closeSync(); }
  const control = dirname(file);
  for (const path of [objects, control, dirname(control), root]) syncObjectDirectory(path);
  return true;
}

export function deferFirstObjectCatalog(db: Database, goalId: string): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
    id INTEGER PRIMARY KEY CHECK(id=1), goal_id TEXT NOT NULL, eligible INTEGER NOT NULL DEFAULT 1,
    operation TEXT, owner_pid INTEGER, owner_identity TEXT, child_pid INTEGER, child_identity TEXT,
    control_identity TEXT, object_identity TEXT, state_identity TEXT, private_identity TEXT, catalog_identity TEXT, manifest TEXT,
    settled INTEGER NOT NULL DEFAULT 0, installed_catalog TEXT
  )`);
  db.run(`INSERT INTO ${table} (id,goal_id) VALUES (1,?)`, [goalId]);
}

export function isFirstObjectCatalogDeferred(db: Database, goalId: string): boolean {
  const row = readCustody(db);
  return row?.goal_id === goalId && row.eligible === 1;
}

export function finishFirstObjectCatalog(db: Database, goalId: string, expectedActive?: string): void {
  const custody = readCustody(db);
  const row = custody?.goal_id === goalId ? custody : undefined;
  if (!row && expectedActive === undefined) return;
  const active = fileInfo(join(dirname(db.filename), 'objects.db'));
  if (expectedActive !== undefined && (!active || identity(active) !== expectedActive)) {
    throw new Error('The active object catalogue was replaced before baseline confirmation.');
  }
  if (!row) return;
  if (!active || (row.installed_catalog && (row.installed_catalog !== identity(active) ||
      !row.manifest || (JSON.parse(row.manifest) as InstallManifest).catalog.id !== row.installed_catalog))) {
    throw new Error('The first object catalogue is missing or replaced before baseline confirmation.');
  }
  if (!row.operation) db.run(`DELETE FROM ${table} WHERE id=1`);
  else db.run(`UPDATE ${table} SET eligible=0 WHERE id=1`);
}

export function ensureBaselineObjectCatalog(root: string): void {
  const { file, directory } = controlLocation(root);
  using db = new Database(file, { readonly: true, strict: true });
  const custody = readCustody(db);
  if (custody?.eligible !== 1 || custody.installed_catalog) {
    if (custody?.installed_catalog) {
      const active = fileInfo(join(directory, 'objects.db'));
      if (!active || identity(active) !== custody.installed_catalog) throw new Error('The installed first object catalogue was replaced.');
    }
    requireContentObjects(root);
  } else initializeContentObjects(root);
}

function clearCustody(db: Database, operation: string) {
  db.transaction(() => {
    db.run(`DELETE FROM ${table} WHERE operation=? AND eligible=0`, [operation]);
    db.run(`UPDATE ${table} SET operation=NULL,owner_pid=NULL,owner_identity=NULL,child_pid=NULL,child_identity=NULL,
      control_identity=NULL,object_identity=NULL,state_identity=NULL,private_identity=NULL,catalog_identity=NULL,
      manifest=CASE WHEN installed_catalog IS NULL THEN NULL ELSE manifest END,settled=0 WHERE operation=?`, [operation]);
  }).immediate();
}

function checkManifest(path: string, manifest: InstallManifest, verify?: (digest: string, size: number) => void) {
  const before = fileInfo(path);
  if (!before || !matches(before, manifest.batch)) throw new Error('The installed object catalogue manifest changed.');
  const fd = openSync(path, constants.O_RDONLY | noFollow);
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let pending = '', receipts = 0;
    for (let n; (n = readSync(fd, chunk, 0, chunk.length, null)) !== 0;) {
      hash.update(chunk.subarray(0, n));
      if (verify) {
        const data = pending + chunk.toString('ascii', 0, n);
        let begin = 0;
        for (let end; (end = data.indexOf('\n', begin)) >= 0; begin = end + 1) {
          if (end <= begin + 65 || data[begin + 64] !== ' ') throw new Error('Invalid object catalogue manifest record.');
          const digest = data.slice(begin, begin + 64), size = Number(data.slice(begin + 65, end));
          assertObjectKey(digest, size);
          verify(digest, size);
          ++receipts;
        }
        pending = data.slice(begin);
        if (pending.length > 82) throw new Error('Invalid object catalogue manifest record.');
      }
    }
    if ((verify && (pending || receipts !== manifest.receipts)) || !matches(fstatSync(fd, { bigint: true }), manifest.batch) ||
        hash.digest('hex') !== manifest.digest) {
      throw new Error('The installed object catalogue manifest cannot be verified.');
    }
  } finally { closeSync(fd); }
}

function settle(db: Database, root: string, row: Custody, operation: string) {
  const p = paths(root, operation, row);
  p.checkParents(db);
  if (!stopped(row.child_pid, row.child_identity)) throw new Error('The native object catalogue writer has not stopped.');
  if (row.installed_catalog) {
    const active = fileInfo(p.active);
    if (!active || identity(active) !== row.installed_catalog) throw new Error('The installed first object catalogue was replaced.');
  }
  if (!row.settled) {
    let installed: string | null = null;
    const manifest = row.manifest ? JSON.parse(row.manifest) as InstallManifest : undefined;
    if (manifest) {
      p.checkPrivate();
      if (manifest.catalog.id !== row.catalog_identity) throw new Error('The install manifest does not identify the reserved object catalogue.');
      const active = fileInfo(p.active), privateDb = fileInfo(p.database);
      if (active && identity(active) === manifest.catalog.id) {
        // A rename can take effect before its control receipt commits. Never roll it back.
        if (manifest.receipts < 1 || privateDb) {
          throw new Error('The first object catalogue installation no longer matches its durable manifest.');
        }
        if (matches(active, manifest.catalog)) checkManifest(p.manifest, manifest);
        else {
          // A normal WAL writer may have reached the installed file before the lost control receipt.
          withContentReader(root, reader => checkManifest(p.manifest, manifest, (digest, size) => reader.verify(digest, size)));
        }
        syncObjectDirectory(p.control);
        syncObjectDirectory(p.privateDir);
        installed = manifest.catalog.id;
      } else if (!privateDb || !matches(privateDb, manifest.catalog)) {
        throw new Error('Neither object catalogue path contains the file named in the install manifest.');
      }
    }
    // Once this receipt is durable, recovery need not reopen or rehash the manifest while deleting it.
    db.run(`UPDATE ${table} SET settled=1,installed_catalog=? WHERE operation=?`, [installed, operation]);
  }
  if (row.private_identity && stat(p.privateDir)) {
    p.checkPrivate();
    const files: [string, string][] = [];
    let isolate = false;
    const dir = opendirSync(p.privateDir);
    try {
      for (let entry; (entry = dir.readSync());) {
        // A crash between exclusive create and inode registration may leave an unproven file.
        // No child can have used it; leave that entire unpublished directory untouched.
        if (!row.catalog_identity) { isolate = true; break; }
        const file = join(p.privateDir, entry.name);
        const info = privateFiles.has(entry.name) && fileInfo(file);
        if (!info || (entry.name === 'objects.db' && identity(info) !== row.catalog_identity)) {
          throw new Error('The private object catalogue contains an unowned resource.');
        }
        files.push([file, identity(info)]);
      }
    } finally { dir.closeSync(); }
    if (!isolate) {
      for (const [file, expected] of files) {
        p.checkPrivate();
        const info = fileInfo(file);
        if (!info || identity(info) !== expected) throw new Error('The private object catalogue resource identity changed.');
        unlinkSync(file);
      }
      p.checkPrivate();
      rmdirSync(p.privateDir);
    }
  }
  if (row.private_identity) syncObjectDirectory(p.control);
  clearCustody(db, operation);
}

/** Reclaim only resources bound before native writes, after both recorded owners are proven stopped. */
export function recoverObjectBootstrap(root: string, db: Database, operation?: string, goalId?: string): boolean {
  const row = readCustody(db);
  if (!row?.operation || (operation && row.operation !== operation) || (goalId && row.goal_id !== goalId)) return true;
  const token = row.operation;
  const owner = own();
  const claimed = db.transaction(() => {
    const current = readCustody(db);
    if (!current?.operation || current.operation !== token) return;
    if (!stopped(current.owner_pid, current.owner_identity) || !stopped(current.child_pid, current.child_identity)) return false;
    db.run(`UPDATE ${table} SET owner_pid=?,owner_identity=? WHERE operation=?`, [owner.pid, owner.identity, token]);
    return current;
  }).immediate();
  if (!claimed) return claimed !== false;
  try { settle(db, root, claimed, token); }
  catch (error) {
    db.run(`UPDATE ${table} SET owner_pid=NULL,owner_identity=NULL WHERE operation=? AND owner_pid=? AND owner_identity=?`,
      [token, owner.pid, owner.identity]);
    throw error;
  }
  return true;
}

function writeManifest(path: string, catalog: FrozenFile, entries: Iterable<readonly [string, number]>): InstallManifest | undefined {
  const fd = openSync(path, 'wx', 0o600);
  try {
    const hash = createHash('sha256');
    let receipts = 0, pending = '';
    function flush() {
      hash.update(pending);
      writeFileSync(fd, pending);
      pending = '';
    }
    for (const [digest, size] of entries) {
      assertObjectKey(digest, size);
      ++receipts;
      pending += `${digest} ${size}\n`;
      if (pending.length >= 64 * 1024) flush();
    }
    if (!receipts) return;
    if (pending) flush();
    fsyncSync(fd);
    return { catalog, batch: snapshot(fstatSync(fd, { bigint: true })), digest: hash.digest('hex'), receipts };
  } finally { closeSync(fd); }
}

/** Opt in only for a capture on the recorded first goal and before any active catalogue exists. */
export function beginObjectBootstrap(root: string, operation: string, assertAuthority: () => void): ObjectBootstrap | undefined {
  const { file, directory: control } = controlLocation(root);
  objectTempName(operation);
  const db = new Database(file, { readwrite: true, strict: true });
  const owner = own();
  let row: Custody | undefined;
  try {
    db.exec('PRAGMA busy_timeout=0; PRAGMA synchronous=FULL');
    const initial = readCustody(db);
    if (!initial?.eligible || initial.installed_catalog) { db.close(); return; }
    const catalog = checkedContentPaths(root);
    if (fileInfo(catalog.file) || sidecars(catalog.file)) { db.close(); return; }
    row = db.transaction(() => {
      assertAuthority();
      assertObjectMaintenanceClear(db);
      const current = readCustody(db);
      if (!current?.eligible || current.operation || current.installed_catalog || fileInfo(catalog.file) || sidecars(catalog.file) ||
          !db.query('SELECT 1 FROM workspace_baseline_captures WHERE id=? AND goal_id=?').get(operation, current.goal_id)) return;
      const control_identity = controlParents(root, control), object_identity = directoryIdentity(catalog.objects), state_identity = stateIdentity(db);
      db.run(`UPDATE ${table} SET operation=?,owner_pid=?,owner_identity=?,control_identity=?,object_identity=?,state_identity=? WHERE id=1`,
        [operation, owner.pid, owner.identity, control_identity, object_identity, state_identity]);
      return { ...current, operation, owner_pid: owner.pid, owner_identity: owner.identity, control_identity, object_identity, state_identity };
    }).immediate();
    if (!row) { db.close(); return; }
    const custody = row;
    db.exec('PRAGMA busy_timeout=5000');
    const p = paths(root, operation, custody);
    p.checkParents(db);
    try { mkdirPrivateObjectDirectory(p.privateDir); }
    catch {
      // No child saw the private path. A filesystem that cannot grant custody can use the active writer.
      clearCustody(db, operation);
      db.close();
      return;
    }
    const dirId = directoryIdentity(p.privateDir);
    db.run(`UPDATE ${table} SET private_identity=? WHERE operation=?`, [dirId, operation]);
    custody.private_identity = dirId;
    p.checkPrivate();
    const fd = openSync(p.database, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow, 0o600);
    let candidate: BigIntStats, catalogId: string;
    try {
      candidate = fstatSync(fd, { bigint: true });
      if (!candidate.isFile() || !candidate.ino || candidate.nlink !== 1n || candidate.size !== 0n) {
        throw new Error('The reserved object catalogue is not an exclusive empty file.');
      }
      catalogId = identity(candidate);
      db.run(`UPDATE ${table} SET catalog_identity=? WHERE operation=?`, [catalogId, operation]);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    syncObjectDirectory(p.privateDir);
    syncObjectDirectory(p.control);
    function assertOwner() {
      const current = readCustody(db);
      if (!current || current.operation !== operation || current.owner_pid !== owner.pid || current.owner_identity !== owner.identity) {
        throw new Error('The first object catalogue custody changed.');
      }
      return current;
    }
    return {
      directory: p.privateDir, database: p.database, databaseIdentity: `${candidate.dev}:${candidate.ino}`,
      enroll(child: Owner) {
        assertAuthority();
        p.checkParents(db);
        p.checkPrivate();
        const initial = fileInfo(p.database);
        if (assertOwner().child_pid !== null || processOwnerState(child.pid, child.identity) !== 'active' ||
            !initial || initial.size !== 0n || identity(initial) !== catalogId || sidecars(p.database)) {
          throw new Error('The private native object catalogue writer cannot establish exclusive custody.');
        }
        db.run(`UPDATE ${table} SET child_pid=?,child_identity=? WHERE operation=?`, [child.pid, child.identity, operation]);
      },
      publish({ entries }: { entries: Iterable<readonly [string, number]> }): boolean {
        assertAuthority();
        const current = assertOwner();
        if (current.child_pid === null || !stopped(current.child_pid, current.child_identity) || current.manifest || current.settled) {
          throw new Error('The private object catalogue writer has not finalized its batch.');
        }
        p.checkParents(db);
        p.checkPrivate();
        if (fileInfo(p.active) || sidecars(p.active)) return false;
        const privateDb = fileInfo(p.database);
        if (!privateDb || identity(privateDb) !== catalogId || sidecars(p.database)) {
          throw new Error('The reserved object catalogue was replaced or is not drained.');
        }
        const stamp = snapshot(privateDb);
        {
          // The writer has exited. Close the WAL connection before sealing and moving the single file.
          using source = new Database(p.database, { readwrite: true, strict: true });
          assertObjectSchema(source);
          if (source.query<{ application_id: number }, []>('PRAGMA application_id').get()?.application_id !== projectCatalogId ||
              source.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode !== 'wal') {
            throw new Error('The private native object catalog is not a project WAL catalog.');
          }
        }
        const fd = openSync(p.database, constants.O_RDWR | noFollow);
        try {
          if (!matches(fstatSync(fd, { bigint: true }), stamp)) throw new Error('The private object catalogue was replaced.');
          fsyncSync(fd);
        } finally { closeSync(fd); }
        const manifest = writeManifest(p.manifest, stamp, entries);
        if (!manifest) return false;
        syncObjectDirectory(p.objects);
        syncObjectDirectory(p.privateDir);
        db.transaction(() => {
          assertAuthority();
          if (assertOwner().manifest) throw new Error('The first object catalogue install manifest is already sealed.');
          db.run(`UPDATE ${table} SET manifest=? WHERE operation=?`, [JSON.stringify(manifest), operation]);
        }).immediate();
        p.checkParents(db);
        p.checkPrivate();
        const source = fileInfo(p.database), seal = fileInfo(p.manifest);
        if (!source || !matches(source, stamp) || !seal || !matches(seal, manifest.batch) || sidecars(p.database)) {
          throw new Error('The sealed object catalogue or its manifest was replaced.');
        }
        assertAuthority();
        if (fileInfo(p.active) || sidecars(p.active)) return false;
        try { if (!moveObjectNoReplace(p.database, p.active)) return false; }
        catch (error) {
          // A sharing violation or unsupported no-replace move can fall back only if it left our private file untouched.
          const stillPrivate = fileInfo(p.database);
          if (stillPrivate && matches(stillPrivate, stamp)) return false;
          throw error;
        }
        const installed = fileInfo(p.active);
        if (!installed || identity(installed) !== stamp.id) throw new Error('The first object catalogue install identity changed.');
        syncObjectDirectory(p.control);
        syncObjectDirectory(p.privateDir);
        db.run(`UPDATE ${table} SET settled=1,installed_catalog=? WHERE operation=?`, [stamp.id, operation]);
        return true;
      },
      async replay({ entries }, signal) {
        function checkAuthority() {
          signal?.throwIfAborted();
          assertAuthority();
        }
        checkAuthority();
        const current = assertOwner();
        if (current.settled || current.child_pid === null || !stopped(current.child_pid, current.child_identity)) {
          throw new Error('The private object catalogue is not available for replay.');
        }
        if (!entries.size) { ensureBaselineObjectCatalog(root); return; }
        p.checkParents(db);
        p.checkPrivate();
        const privateDb = fileInfo(p.database);
        if (!privateDb || identity(privateDb) !== catalogId || sidecars(p.database)) {
          throw new Error('The reserved object catalogue is missing or unsealed before replay.');
        }
        const stamp = snapshot(privateDb);
        if (current.manifest && !matches(privateDb, (JSON.parse(current.manifest) as InstallManifest).catalog)) {
          throw new Error('The sealed object catalogue changed before replay.');
        }
        ensureBaselineObjectCatalog(root);
        {
          using source = new Database(p.database, { readonly: true, strict: true });
          const opened = fileInfo(p.database);
          if (!opened || !matches(opened, stamp)) throw new Error('The private object catalogue was replaced before replay.');
          assertObjectSchema(source);
          const blob = source.query<{ body: Uint8Array }, [string, number]>(`SELECT body FROM content_objects
            WHERE digest=? AND size=? AND full_kind=1 AND typeof(body)='blob' AND length(body)=size`);
          const loose = source.query<{ found: number }, [string, number]>(`SELECT 1 AS found FROM content_objects
            WHERE digest=? AND size=? AND full_kind=0 AND body IS NULL`);
          using batch = createContentBatch(root, undefined, undefined, signal, { assertAuthority: checkAuthority });
          for (const [object, size] of entries) {
            checkAuthority();
            assertObjectKey(object, size);
            if (size > blobLimit) {
              if (!loose.get(object, size)) throw new Error(`Missing private loose object receipt: ${object}`);
              // The native writer already installed the loose filename in the shared namespace.
              looseInfo(join(p.objects, object), object, size);
              await batch.stage({ object, size });
            } else {
              const row = blob.get(object, size);
              if (!(row?.body instanceof Uint8Array)) throw new Error(`Missing private BLOB object receipt: ${object}`);
              const bytes = Buffer.from(row.body.buffer, row.body.byteOffset, row.body.byteLength);
              await batch.stage({ object, size, bytes });
            }
          }
          await batch.flush();
        }
        checkAuthority();
        p.checkParents(db);
        p.checkPrivate();
        const retained = fileInfo(p.database);
        if (!retained || !matches(retained, stamp)) {
          throw new Error('The private object catalogue changed during active replay.');
        }
      },
      close() {
        try { settle(db, root, assertOwner(), operation); }
        finally {
          try {
            // The child may still be live. Release only the worker's ownership, retaining the child and its paths.
            db.run(`UPDATE ${table} SET owner_pid=NULL,owner_identity=NULL WHERE operation=? AND owner_pid=? AND owner_identity=?`,
              [operation, owner.pid, owner.identity]);
          } finally { db.close(); }
        }
      },
    };
  } catch (error) {
    try {
      if (row) db.run(`UPDATE ${table} SET owner_pid=NULL,owner_identity=NULL WHERE operation=?`, [operation]);
    } finally { db.close(); }
    const code = (error as { code?: string } | null)?.code;
    if (!row && (code === 'SQLITE_BUSY' || code?.startsWith('SQLITE_BUSY_'))) return;
    throw error;
  }
}
