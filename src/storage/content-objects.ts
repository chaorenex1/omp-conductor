import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, fstatSync, opendirSync, openSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { directoryIdentity, fold, identity, stat } from '../baseline/baseline-git.ts';
import { assertObjectKey, blobLimit, checkedContentPaths, contentDigest, LooseObjectCollision, looseInfo, moveObjectNoReplace, objectTempName,
  readLoose, sealContentBytes, snapshotSharedBytes, stageLoose, syncObjectDirectory, verifyBytes, verifyLoose,
  type ContentSource, type StagedLoose, type VerifyContentOptions } from './content-object-files.ts';
import { controlGoal, controlLocation, readControlBoard } from './control-db.ts';
import { processIdentity, processOwnerState } from './process-identity.ts';
import { ensureRetainedSourceSchema, findRetainedSource, listRetainedSources, materializeRetainedSource,
  materializeRetainedSourceAsync, removeRetainedSource, verifyRetainedSource, type RetainedSourceMetadata } from './retained-source-catalog.ts';
import { cacheStorageRead, storageReadCacheStats } from './storage-read-cache.ts';
import { assertObjectMaintenanceClear, mkdirPrivateObjectDirectory, protectContentWriter } from './workspace-object-maintenance.ts';

export { blobLimit, discardStreamObjectTemp, type ContentSource, type VerifyContentOptions } from './content-object-files.ts';

const schema = `CREATE TABLE IF NOT EXISTS content_objects(id INTEGER PRIMARY KEY, digest TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, kind INTEGER NOT NULL, body BLOB, CHECK(size>=0 AND ((kind=0 AND body IS NULL) OR (kind=1 AND typeof(body)='blob' AND length(body)=size))))`;
const writerPragmas = 'PRAGMA synchronous = FULL; PRAGMA wal_autocheckpoint = 8192; PRAGMA cache_size = -2048';
const catalogSidecars = ['-wal', '-shm', '-journal'];
const columns = 'id,digest,size,kind';
const batchBudget = 4 * 1024 * 1024;
const contendedBudget = 1024 * 1024;
const batchRows = 4096;
const batchAge = 16;
const rowWeight = 128;
const busyLimit = 5000;
let stagedBytes = 0, peakStagedBytes = 0;

type CatalogRow = { id: number; digest: string; size: number; kind: number };
type BodyRow = CatalogRow & { body: Uint8Array | null };
type AvailableContent = { kind: 'blob'; bytes: Buffer } | { kind: 'loose'; size: number } |
  { kind: 'retained'; source: RetainedSourceMetadata };
export type ContentMetadata = { id: number; digest: string; size: number; kind: 'loose' | 'blob' } |
  { digest: string; size: number; kind: 'retained'; source: RetainedSourceMetadata };
export type ContentLocation = { size: number; kind: 'blob' } | { size: number; kind: 'loose'; path: string } |
  { size: number; kind: 'retained'; source: RetainedSourceMetadata };
export type ContentReader = {
  locate(digest: string, size?: number): ContentLocation;
  read(digest: string, size?: number): Buffer;
  readBlob(digest: string, size?: number, mode?: 'materialized'): Buffer;
  verify(digest: string, size?: number, options?: VerifyContentOptions): void;
};
export type ContentWriter = (source: ContentSource, signal?: AbortSignal) => void;
/** An earlier committed replay reservation can also protect its synchronous CAS writes. */
export type ContentWriteReservation = {
  db: Database; goalId: string; runEpoch: number; coordinator: string;
  protection: { groupId: string; fence: string } | { revision: string; pin: string };
};

function assertContentWriteReservation(root: string, reservation: ContentWriteReservation): void {
  const { db, goalId, runEpoch, coordinator, protection } = reservation;
  const denied = () => { throw new Error('Content writer lost its protected workspace operation.'); };
  if (!db.inTransaction || db.filename !== controlLocation(root).file) return denied();
  assertObjectMaintenanceClear(db);
  const row = controlGoal(db, goalId);
  const board = row && readControlBoard(row);
  const workspace = board?.workspace;
  const owner = workspace?.coordinator;
  if (!board || board.closed || !workspace || workspace.goalId !== goalId || workspace.root !== root || workspace.runEpoch !== runEpoch ||
      workspace.recovery || !owner || owner.session !== coordinator || processOwnerState(owner.pid, owner.identity) !== 'active') return denied();

  if ('pin' in protection) {
    if (db.query(`SELECT 1 FROM workspace_version_pins WHERE token=? AND goal_id=? AND revision=? AND purpose='selection'
      AND owner_pid=? AND owner_identity=?`).get(protection.pin, goalId, protection.revision, process.pid, processIdentity(process.pid))) return;
  } else {
    const group = board.groups?.find(group => group.groupId === protection.groupId);
    if (group && group.state !== 'discarded' && db.query(`SELECT 1 FROM workspace_proof_state WHERE goal_id=? AND group_id=?
      AND json_extract(payload,'$.fence.token')=? AND json_extract(payload,'$.fence.epoch')=?
      AND json_extract(payload,'$.fence.kind')='advance' AND (json_extract(payload,'$.fence.generation') IS NULL
        OR json_extract(payload,'$.fence.generation')=?)`)
      .get(goalId, protection.groupId, protection.fence, runEpoch, group.mountGeneration)) return;
  }
  denied();
}
/** writeMs includes SQLite's in-commit automatic checkpoint; explicit drains are measured separately. */
export type ContentBatchStats = { bytes: number; queueMs: number; writeMs: number; busyRetries: number; walPeakBytes?: number };
export type ContentWriteObserver = {
  reused?(bytes: number): void;
  written?(bytes: number): void;
  verified?(bytes: number): void;
  batch?(stats: ContentBatchStats): void;
};

function checkRow(row: CatalogRow, digest: string, size?: number) {
  if (!Number.isSafeInteger(row.id) || row.id <= 0 || row.digest !== digest || !Number.isSafeInteger(row.size) || row.size < 0 ||
    (size !== undefined && size !== row.size) || (row.kind !== 0 && (row.kind !== 1 || row.size > blobLimit))) {
    throw new Error(`Corrupt Conductor object catalog row: ${digest}`);
  }
  return row;
}

/** Build the ordinary empty WAL store privately; no interrupted attempt can leave a partial active database. */
function publishEmptyCatalog(root: string, path: ReturnType<typeof checkedContentPaths>) {
  function activeExists() {
    if (path.bind()) return true;
    if (!catalogSidecars.some(suffix => stat(path.file + suffix))) return false;
    if (path.bind()) return true;
    throw new Error(`Conductor object catalog has recovery sidecars but no database: ${path.file}`);
  }
  if (activeExists()) return;
  const control = dirname(path.file);
  const privateDir = join(control, `.objects-init-${crypto.randomUUID()}`);
  const candidate = join(privateDir, 'objects.db');
  mkdirPrivateObjectDirectory(privateDir);
  const directoryId = directoryIdentity(privateDir);
  let fileId: string | undefined;
  function sealedCandidate() {
    const info = stat(candidate);
    if (directoryIdentity(privateDir) !== directoryId || !info?.isFile() || !info.size || info.nlink !== 1n ||
        identity(info) !== fileId || catalogSidecars.some(suffix => stat(candidate + suffix))) {
      throw new Error('The private Conductor object catalog was replaced or did not close cleanly.');
    }
    return info;
  }
  function discardCandidate() {
    // Unrecognized sidecars or a replaced path are not ours to remove.
    const dir = stat(privateDir);
    if (!dir?.isDirectory() || identity(dir) !== directoryId || catalogSidecars.some(suffix => stat(candidate + suffix))) return;
    const file = stat(candidate);
    if (file) {
      if (!file.isFile() || file.nlink !== 1n || identity(file) !== fileId) return;
      unlinkSync(candidate);
    }
    try { rmdirSync(privateDir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error; }
  }
  try {
    const fd = openSync(candidate, 'wx', 0o600);
    try { fileId = identity(fstatSync(fd, { bigint: true })); }
    finally { closeSync(fd); }

    const db = new Database(candidate, { readwrite: true, strict: true });
    try {
      if (db.query<{ journal_mode: string }, []>('PRAGMA journal_mode = WAL').get()?.journal_mode !== 'wal') {
        throw new Error('Cannot initialize a private WAL object catalog.');
      }
      db.exec(writerPragmas);
      db.exec(schema);
      ensureRetainedSourceSchema(db);
      const checkpoint = db.query<{ busy: number; log: number; checkpointed: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if (!checkpoint || checkpoint.busy || checkpoint.log || checkpoint.checkpointed) {
        throw new Error('Cannot drain the private Conductor object catalog.');
      }
    } finally { db.close(); }

    const sealed = sealedCandidate();
    const synced = openSync(candidate, constants.O_RDWR | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW));
    try {
      const info = fstatSync(synced, { bigint: true });
      if (identity(info) !== fileId || info.nlink !== 1n || info.size !== sealed.size || info.mtimeNs !== sealed.mtimeNs) {
        throw new Error('The private Conductor object catalog changed before it could be synchronized.');
      }
      fsyncSync(synced);
    } finally { closeSync(synced); }
    for (const dir of [path.objects, privateDir, control, dirname(control), root]) syncObjectDirectory(dir);

    if (activeExists()) return;
    const source = sealedCandidate();
    if (source.size !== sealed.size || source.mtimeNs !== sealed.mtimeNs || source.ctimeNs !== sealed.ctimeNs) {
      throw new Error('The synchronized Conductor object catalog changed before publication.');
    }
    if (moveObjectNoReplace(candidate, path.file)) {
      const installed = path.bind();
      if (!installed || identity(installed) !== fileId) throw new Error('The published Conductor object catalog was replaced.');
      syncObjectDirectory(control);
      syncObjectDirectory(privateDir);
    } else if (!path.bind()) throw new Error(`Missing Conductor object catalog after concurrent creation: ${path.file}`);
  } finally { discardCandidate(); }
}

function missing(digest: string): never {
  throw new Error(`Missing Conductor object catalog entry: ${digest}`);
}

function cacheBlob(catalog: string, digest: string, load: () => Buffer, matches: (bytes: Buffer) => boolean,
  detach?: (bytes: Buffer) => Buffer) {
  return cacheStorageRead({ owner: 0, generation: catalog }, 'content-blob', [digest], load,
    bytes => ({ kind: 'objects', weight: bytes.buffer.byteLength }), detach, matches);
}

function rememberBlob(catalog: string, digest: string, bytes: Buffer): Buffer {
  // Materialization already gave this caller exclusive ownership. Keep an
  // independent resident copy only if there is not already an exact entry.
  cacheBlob(catalog, digest, () => sealContentBytes(bytes), cached => cached.equals(bytes));
  return bytes;
}

function openCatalog(root: string, mode: 'read' | 'write' | 'batch' | 'initialize', protectMaterialization?: () => void) {
  const init = mode === 'initialize';
  const path = checkedContentPaths(root, init);
  if (!path.bind()) {
    if (!init) throw new Error(`Missing Conductor object catalog: ${path.file}`);
    publishEmptyCatalog(root, path);
  }
  const db = new Database(path.file, { strict: true, ...(mode === 'read' ? { readonly: true } : { readwrite: true }) });
  const close = () => db.close();
  try {
    // Concurrent baseline readers can be opening or recovering the WAL before a batch reaches the writer queue.
    db.exec(`PRAGMA busy_timeout = ${busyLimit}`);
    const modeRow = db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get();
    if (modeRow?.journal_mode !== 'wal') throw new Error(`Conductor object catalog is not in WAL mode: ${path.file}`);
    if (mode !== 'read') db.exec(writerPragmas);
    path.check();
    db.query(`SELECT ${columns},body FROM content_objects LIMIT 0`).all();
    if (init) ensureRetainedSourceSchema(db);
    const catalog = path.catalogKey;
    const metadata = db.query<CatalogRow, [string]>(`SELECT ${columns} FROM content_objects WHERE digest=?`);
    const content = db.query<BodyRow, [string]>(`SELECT ${columns},body FROM content_objects WHERE digest=?`);
    function get(digest: string, size?: number) {
      assertObjectKey(digest, size);
      const row = metadata.get(digest);
      return row ? checkRow(row, digest, size) : undefined;
    }
    function body(digest: string, size?: number) {
      const row = content.get(digest);
      if (!row) return;
      checkRow(row, digest, size);
      if (row.kind === 0 && row.body !== null) throw new Error(`Conductor loose object has an unexpected catalog body: ${digest}`);
      return row;
    }
    function checkedBlob(row: BodyRow) {
      if (row.kind !== 1 || !(row.body instanceof Uint8Array)) throw new Error(`Expected a Conductor BLOB object: ${row.digest}`);
      return verifyBytes(row.body, row.digest, row.size);
    }
    function blob(row: BodyRow) {
      const bytes = checkedBlob(row);
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    const loosePath = (digest: string) => join(path.objects, digest);
    function verify(digest: string, size?: number, options?: VerifyContentOptions,
      casOnly = false, legacyLoose = false, loose?: StagedLoose) {
      options?.signal?.throwIfAborted();
      assertObjectKey(digest, size);
      let row = body(digest, size);
      if (!row) {
        if (legacyLoose || casOnly) return missing(digest);
        // Recheck CAS in the same snapshot as its source: an eager winner retires the proof.
        row = db.transaction(() => {
          const current = body(digest, size);
          if (!current && !verifyRetainedSource(db, digest, size, options)) return missing(digest);
          return current;
        }).deferred();
      }
      if (row?.kind === 1) {
        if (legacyLoose) throw new Error(`Legacy baseline requires a registered loose object: ${digest}`);
        checkedBlob(row);
        options?.onBytes?.(row.size);
      } else if (row && !loose?.stillVerified()) verifyLoose(loosePath(digest), digest, row.size, options);
      options?.signal?.throwIfAborted();
    }
    function available(digest: string, size: number | undefined, requireBlob: boolean, materialized = false): AvailableContent {
      return db.transaction((): AvailableContent => {
        const row = get(digest, size);
        if (!row) {
          if (materialized) return missing(digest);
          return { kind: 'retained', source: findRetainedSource(db, digest, size) ?? missing(digest) };
        }
        const load = () => body(digest, row.size) ?? missing(digest);
        if (row.kind === 0) {
          if (requireBlob) throw new Error(`Expected a Conductor BLOB object: ${digest}`);
          load(); // Reject a loose catalog row with an unexpected body.
          return { kind: 'loose', size: row.size };
        }
        // SQLite's data_version is local to each connection. Exact BLOB equality
        // proves a cross-connection hit without exporting a fresh body or rehashing.
        const bytes = cacheBlob(catalog, digest, () => blob(load()), cached => !!db.query(
          `SELECT 1 FROM content_objects WHERE id=? AND digest=? AND size=? AND kind=1 AND typeof(body)='blob' AND body=?`,
        ).get(row.id, digest, row.size, cached), sealContentBytes);
        return { kind: 'blob', bytes };
      }).deferred();
    }
    function read(digest: string, size: number | undefined, requireBlob: boolean, materialized = false) {
      const result = available(digest, size, requireBlob, materialized);
      if (result.kind === 'blob') return result.bytes;
      if (result.kind === 'loose') return readLoose(loosePath(digest), digest, result.size);
      const existing = protectMaterialization && { db, check: path.check };
      protectMaterialization?.();
      const bytes = materializeRetainedSource(root, digest, size, {
        proof: result.source, checkCatalog: path.check, requireBlob, catalog: existing,
      }) ?? missing(digest);
      return rememberBlob(catalog, digest, bytes);
    }
    const reader: ContentReader = {
      locate(digest, size) {
        return db.transaction((): ContentLocation => {
          const row = get(digest, size);
          if (!row) {
            const source = findRetainedSource(db, digest, size) ?? missing(digest);
            return { size: source.byte_length, kind: 'retained', source };
          }
          if (row.kind === 1) return { size: row.size, kind: 'blob' };
          body(digest, row.size) ?? missing(digest);
          const path = loosePath(digest);
          looseInfo(path, digest, row.size);
          return { size: row.size, kind: 'loose', path };
        }).deferred();
      },
      read(digest, size) { return read(digest, size, false); },
      readBlob(digest, size, mode) { return read(digest, size, true, mode === 'materialized'); },
      verify(digest, size, options) { verify(digest, size, options); },
    };
    function retireSource(expected: Extract<ContentMetadata, { kind: 'retained' }>): boolean {
      const { digest, size, source } = expected;
      return digest === source.id && size === source.byte_length && !get(digest, size) &&
        verifyRetainedSource(db, digest, size) && removeRetainedSource(db, source);
    }
    if (mode === 'batch') db.exec('PRAGMA busy_timeout = 0');
    return { db, path, reader, get, verify, available, read, retireSource, close };
  } catch (error) { close(); throw error; }
}

export function initializeContentObjects(root: string): void {
  openCatalog(root, 'initialize').close();
}

export function requireContentObjects(root: string): void {
  openCatalog(root, 'read').close();
}

export function withContentReader<T>(root: string, visit: (reader: ContentReader) => T): T {
  const { reader, path, close } = openCatalog(root, 'read');
  try {
    const result = visit(reader);
    path.check();
    return result;
  } finally { close(); }
}

export function readContent(root: string, digest: string, size?: number): Buffer {
  const { read, path, close } = openCatalog(root, 'read');
  try {
    const bytes = read(digest, size, false);
    path.check();
    return bytes;
  } finally { close(); }
}

export async function readContentAsync(root: string, digest: string, size?: number,
  options?: { signal?: AbortSignal; requireBlob?: boolean }): Promise<Buffer> {
  options?.signal?.throwIfAborted();
  const { path, available, close } = openCatalog(root, 'read');
  let result: AvailableContent;
  try { result = available(digest, size, options?.requireBlob ?? false); path.check(); }
  finally { close(); }
  if (result.kind === 'retained') {
    const bytes = await materializeRetainedSourceAsync(root, digest, size, { ...options, proof: result.source, checkCatalog: path.check }) ??
      missing(digest);
    path.check();
    options?.signal?.throwIfAborted();
    return rememberBlob(path.catalogKey, digest, bytes);
  }
  const bytes = result.kind === 'blob' ? result.bytes : readLoose(join(path.objects, digest), digest, result.size);
  path.check();
  options?.signal?.throwIfAborted();
  return bytes;
}

export function verifyContent(root: string, digest: string, size?: number, options?: VerifyContentOptions): void {
  withContentReader(root, reader => reader.verify(digest, size, options));
}

type CatalogCandidate = { digest: string; size: number; bytes: Buffer | null; loose?: StagedLoose };
type CatalogInsertResult = { lost: Set<CatalogCandidate> | undefined; bytes: number; rows: number };
type StagedContent = CatalogCandidate & { since: number };
type StagingSource = Omit<ContentSource, 'object'> & { object?: string };
type ContentBatchOptions = { legacyLoose?: true; assertAuthority?: () => void } & (
  { relativeTemporary?: undefined; temporaryIdentity?: undefined; bindTemporary?: undefined } |
  { relativeTemporary: string; temporaryIdentity: string; bindTemporary?: (identity: string | null) => void });
export type ContentInput = Buffer | { size: number; stream(visit: (bytes: Buffer) => void): void };

function captureSource(input: ContentInput): StagingSource {
  return Buffer.isBuffer(input) ? { size: input.length, bytes: input } : input;
}

function weightOf(item: CatalogCandidate) {
  return rowWeight + (item.bytes?.length ?? 0);
}

function contentInserter(db: Database) {
  const insert = db.query<never, [string, number, number, Buffer | null]>(
    'INSERT INTO content_objects(digest,size,kind,body) VALUES(?,?,?,?) ON CONFLICT(digest) DO NOTHING');
  const tx = db.transaction((items: Iterable<CatalogCandidate>, budget: number): CatalogInsertResult => {
    let lost: Set<CatalogCandidate> | undefined;
    let rows = 0, bytes = 0;
    for (const item of items) {
      const weight = weightOf(item);
      if (rows >= batchRows || bytes + weight > budget) break;
      if (!insert.run(item.digest, item.size, item.bytes === null ? 0 : 1, item.bytes).changes) (lost ??= new Set()).add(item);
      else item.loose?.install();
      rows++;
      bytes += weight;
    }
    return { lost, bytes, rows };
  });
  return (items: Iterable<CatalogCandidate>, budget = batchBudget) => tx.immediate(items, budget);
}

function discardStaged(item: StagedContent) {
  if (item.bytes) stagedBytes -= item.bytes.length;
  item.loose?.close();
}

function createStaging(root: string, mode: 'batch' | 'write', owner?: string, observed?: ContentWriteObserver,
  options?: ContentBatchOptions, protectMaterialization?: () => void) {
  const ownerTemp = owner === undefined ? undefined : objectTempName(owner);
  const relative = options?.relativeTemporary;
  if (relative !== undefined && (!ownerTemp || relative !== `.git-stage-${owner}/stream` || !options?.temporaryIdentity)) {
    throw new Error('Invalid registered Conductor Git object temporary.');
  }
  const temp = relative ?? ownerTemp;
  const legacyLoose = options?.legacyLoose ?? false;
  const { db, path, reader, verify, close } = openCatalog(root, mode, protectMaterialization);
  const spool = relative === undefined ? undefined : join(path.objects, dirname(relative));
  function checkLoose() {
    path.check();
    if (spool && directoryIdentity(spool) !== options?.temporaryIdentity) {
      throw new Error('The registered Conductor Git object spool was replaced.');
    }
  }
  const items = new Map<string, StagedContent>();
  let loose: StagedLoose | undefined;
  let weight = 0;
  const insert = contentInserter(db);
  function repeat(digest: string, size: number) {
    const present = items.get(digest);
    if (!present) return false;
    if (present.size !== size) throw new Error(`Conflicting staged Conductor object size: ${digest}`);
    return true;
  }
  function prepare(source: Omit<StagingSource, 'object'> & { object?: undefined }, signal?: AbortSignal, retain?: boolean): StagedContent;
  function prepare(source: StagingSource, signal?: AbortSignal, retain?: boolean): StagedContent | string;
  function prepare(source: StagingSource, signal?: AbortSignal, retain = true): StagedContent | string {
    signal?.throwIfAborted();
    const since = performance.now();
    const { object, size, bytes, stream } = source;
    if (object !== undefined) assertObjectKey(object, size);
    else if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid Conductor object size.');
    if (bytes && bytes.length !== size) throw new Error(`Corrupt Conductor object source size: ${object}`);
    if (object !== undefined && repeat(object, size)) return object;

    if (legacyLoose || size > blobLimit) {
      checkLoose();
      const staged = stageLoose(path.objects, source, temp, {
        signal, onBytes: observed?.verified, bindTemporary: options?.bindTemporary,
      }, checkLoose);
      return { digest: staged.object, size, bytes: null, loose: staged, since };
    }
    let body: Buffer;
    if (bytes) body = retain ? sealContentBytes(bytes) : snapshotSharedBytes(bytes);
    else if (object === undefined && stream) {
      body = Buffer.allocUnsafeSlow(size);
      let offset = 0;
      stream(chunk => {
        signal?.throwIfAborted();
        if (chunk.length > size - offset) throw new Error('Conductor object stream exceeded its size.');
        body.set(chunk, offset);
        offset += chunk.length;
      });
      if (offset !== size) throw new Error('Truncated Conductor object stream.');
      signal?.throwIfAborted();
    } else throw new Error(`Missing bounded BLOB source bytes: ${object}`);
    const digest = object ?? createHash('sha256').update(body).digest('hex');
    if (object !== undefined) verifyBytes(body, object, size);
    stagedBytes += body.length;
    peakStagedBytes = Math.max(peakStagedBytes, stagedBytes);
    return { digest, size, bytes: body, since };
  }
  function clear() {
    const temp = loose;
    for (const item of items.values()) stagedBytes -= item.bytes?.length ?? 0;
    items.clear();
    weight = 0;
    loose = undefined;
    temp?.close();
  }
  return {
    key: fold(path.file), prepare, reader, check: path.check,
    get weight() { return weight; },
    get since() { return items.values().next().value?.since; },
    get rows() { return items.size; },
    needsLooseSlot(source: StagingSource) {
      return loose && (legacyLoose || source.size > blobLimit) && (source.object === undefined || !items.has(source.object));
    },
    wouldOverflow(item: StagedContent, budget: number) {
      return items.size > 0 && !items.has(item.digest) && (items.size >= batchRows || weight + weightOf(item) > budget);
    },
    add(item: StagedContent) {
      if (repeat(item.digest, item.size)) return false;
      items.set(item.digest, item);
      weight += weightOf(item);
      if (item.loose) loose = item.loose;
      return true;
    },
    commit(budget: number, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const walBefore = path.check();
      const queueMs = performance.now() - items.values().next().value!.since;
      let writeMs = 0;
      function attempt() {
        const started = performance.now();
        try { return insert(items.values(), budget); }
        finally { writeMs += performance.now() - started; }
      }
      let result: CatalogInsertResult;
      try {
        try { result = attempt(); }
        catch (error) {
          if (!(error instanceof LooseObjectCollision)) throw error;
          // A durable filename not yet registered by another writer may win the
          // rename. Validate it outside the write lock, then retry the insertion.
          loose!.verifyExisting();
          path.check();
          result = attempt();
        }
      } catch (error) {
        if (mode === 'batch' && !loose?.installed && isBusy(error)) throw new ObjectWriteBusy(error);
        throw error;
      }
      const walPeakBytes = Math.max(walBefore, path.check());
      const { lost, rows, bytes } = result;
      if (lost) for (const item of lost) verify(item.digest, item.size, { signal, onBytes: observed?.verified }, true, legacyLoose, item.loose);
      let remaining = rows;
      for (const item of items.values()) {
        if (!remaining--) break;
        items.delete(item.digest);
        weight -= weightOf(item);
        if (item.loose) loose = undefined;
        discardStaged(item);
        if (lost?.has(item) || (item.loose && !item.loose.installed)) observed?.reused?.(item.size);
        else observed?.written?.(item.size);
      }
      signal?.throwIfAborted();
      return { bytes, queueMs, writeMs, walPeakBytes };
    },
    clear,
    close() { try { clear(); } finally { close(); } },
  };
}

export function withContentWriter<T>(root: string, use: (writer: ContentWriter, flush: () => void) => T, owner?: string,
  observed?: ContentWriteObserver): T {
  using protection = { [Symbol.dispose]: protectContentWriter(root) };
  const staging = createStaging(root, 'write', owner, observed);
  let signal: AbortSignal | undefined;
  function flush() {
    while (staging.weight) {
      const stats = staging.commit(batchBudget, signal);
      observed?.batch?.({ ...stats, busyRetries: 0 });
    }
  }
  function stage(source: ContentSource, abort?: AbortSignal) {
    abort?.throwIfAborted();
    const since = staging.since;
    if (since !== undefined && (abort !== signal || staging.needsLooseSlot(source) || performance.now() - since >= batchAge)) flush();
    signal = abort;
    const item = staging.prepare(source, signal);
    if (typeof item === 'string') { observed?.reused?.(source.size); return; }
    let added = false;
    try {
      if (staging.wouldOverflow(item, batchBudget)) flush();
      signal?.throwIfAborted();
      added = staging.add(item);
      if (!added) observed?.reused?.(item.size);
    } finally { if (!added) discardStaged(item); }
  }
  try {
    const result = use(stage, flush);
    flush();
    staging.check();
    return result;
  } finally { staging.close(); }
}

export function withContentAccess<T>(root: string, use: (reader: ContentReader, write: (bytes: Buffer) => string) => T,
  reservation?: ContentWriteReservation): T {
  let registered = false;
  let release: (() => void) | undefined;
  function protect() {
    if (registered) return;
    if (reservation) assertContentWriteReservation(root, reservation);
    else release = protectContentWriter(root);
    registered = true;
  }
  const staging = createStaging(root, 'write', undefined, undefined, undefined, protect);
  try {
    const result = use(staging.reader, bytes => {
      protect();
      const item = staging.prepare({ size: bytes.length, bytes }, undefined, false);
      staging.add(item);
      const queue = queues.get(staging.key);
      if (queue) queue.pressureUntil = performance.now() + batchAge * 4;
      try {
        const stats = staging.commit(contendedBudget);
        if (queue) queue.walPeakBytes = Math.max(queue.walPeakBytes, stats.walPeakBytes);
        return item.digest;
      } finally {
        if (queue) queue.pressureUntil = performance.now() + batchAge * 4;
      }
    });
    staging.check();
    return result;
  } finally {
    try { staging.close(); } finally { release?.(); }
  }
}

export function writeContent(root: string, bytes: Buffer): string {
  return withContentAccess(root, (_reader, write) => write(bytes));
}

type CommitStats = Required<Omit<ContentBatchStats, 'busyRetries'>>;
type BatchJob = {
  bytes: number; readonly since: number; readyAt: number; retryUntil: number; retries: number;
  run: (budget: number) => CommitStats; report: (stats: ContentBatchStats) => void;
  done: () => void; fail: (error: unknown) => void; signal?: AbortSignal;
};
type ObjectQueue = {
  producers: number; active: boolean; jobs: BatchJob[]; queuedBytes: number;
  wake?: { at: number; cancel(): void }; pressureUntil: number;
  batches: number; queueMs: number; writeMs: number; busyRetries: number; walPeakBytes: number;
  drainMs: number; blockedFrames: number;
};
const queues = new Map<string, ObjectQueue>();
class ObjectWriteBusy extends Error {
  constructor(readonly underlying: unknown) { super('Conductor object writer is busy.', { cause: underlying }); }
}

function isBusy(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === 'SQLITE_BUSY' || code?.startsWith('SQLITE_BUSY_') === true;
}

function releaseQueue(key: string, queue: ObjectQueue) {
  if (!queue.producers && !queue.jobs.length && !queue.active) queues.delete(key);
}

function schedule(key: string, queue: ObjectQueue) {
  if (queue.active) return;
  let at = Infinity;
  for (const job of queue.jobs) if (job.readyAt < at) at = job.readyAt;
  if (at === Infinity) {
    queue.wake?.cancel();
    queue.wake = undefined;
    releaseQueue(key, queue);
    return;
  }
  if (queue.wake && queue.wake.at <= at) return;
  queue.wake?.cancel();
  const run = () => {
    queue.wake = undefined;
    const now = performance.now();
    const index = queue.jobs.findIndex(job => job.readyAt <= now);
    if (index < 0) { schedule(key, queue); return; }
    const job = queue.jobs.splice(index, 1)[0]!;
    queue.active = true;
    queue.queuedBytes -= job.bytes;
    try {
      job.signal?.throwIfAborted();
      const result = job.run(queue.pressureUntil > now || job.retries ? contendedBudget : batchBudget);
      queue.batches++;
      queue.queueMs += result.queueMs;
      queue.writeMs += result.writeMs;
      queue.walPeakBytes = Math.max(queue.walPeakBytes, result.walPeakBytes);
      job.report({ ...result, busyRetries: job.retries });
      job.signal?.throwIfAborted();
      job.bytes -= result.bytes;
      if (job.bytes) {
        job.readyAt = 0;
        job.retryUntil = performance.now() + busyLimit;
        job.retries = 0;
        queue.jobs.push(job);
        queue.queuedBytes += job.bytes;
      } else job.done();
    } catch (error) {
      if (error instanceof ObjectWriteBusy) {
        const busyAt = performance.now();
        queue.busyRetries++;
        queue.pressureUntil = busyAt + batchAge * 4;
        if (!job.signal?.aborted && busyAt < job.retryUntil) {
          job.readyAt = Math.min(job.retryUntil, busyAt + 4 * 2 ** Math.min(4, job.retries++));
          queue.jobs.push(job);
          queue.queuedBytes += job.bytes;
        } else job.fail(job.signal?.aborted ? job.signal.reason : error.underlying);
      } else job.fail(error);
    } finally {
      queue.active = false;
      schedule(key, queue);
    }
  };
  const delay = at - performance.now();
  if (delay > 0) {
    const timer = setTimeout(run, delay);
    queue.wake = { at, cancel: () => clearTimeout(timer) };
  } else {
    const immediate = setImmediate(run);
    queue.wake = { at, cancel: () => clearImmediate(immediate) };
  }
}

export function contentObjectQueueStats(root: string) {
  const queue = queues.get(fold(join(root, '.omp', 'conductor', 'objects.db')));
  let oldest = Infinity;
  if (queue) for (const job of queue.jobs) if (job.since < oldest) oldest = job.since;
  return { queuedBytes: queue?.queuedBytes ?? 0, oldestWaitMs: oldest < Infinity ? performance.now() - oldest : 0,
    batches: queue?.batches ?? 0, queueMs: queue?.queueMs ?? 0, writeMs: queue?.writeMs ?? 0, busyRetries: queue?.busyRetries ?? 0,
    walPeakBytes: queue?.walPeakBytes ?? 0, drainMs: queue?.drainMs ?? 0, blockedFrames: queue?.blockedFrames ?? 0 };
}

/** TS shares its BLOB budget with other storage reads; range pages reside in the native provider. */
export function contentObjectMemoryStats() {
  return { cleanBytes: storageReadCacheStats().objects.bytes, rangeBytes: 0, stagedBytes, peakStagedBytes };
}

export type ContentBatch = {
  stage(source: ContentSource): Promise<void>; capture(input: ContentInput): Promise<string>;
  flush(): Promise<void>; close(): void; [Symbol.dispose](): void;
};

/** Each producer owns one bounded batch. The queue commits one batch per turn, requeueing busy writers at the tail. */
export function createContentBatch(root: string, owner?: string, observed?: ContentWriteObserver, signal?: AbortSignal,
  options?: ContentBatchOptions): ContentBatch {
  signal?.throwIfAborted();
  const release = protectContentWriter(root);
  let staging: ReturnType<typeof createStaging>;
  try { staging = createStaging(root, 'batch', owner, observed, options); }
  catch (error) { release(); throw error; }
  const { key } = staging;
  const queue: ObjectQueue = queues.get(key) ?? {
    producers: 0, active: false, jobs: [], queuedBytes: 0, pressureUntil: 0,
    batches: 0, queueMs: 0, writeMs: 0, busyRetries: 0, walPeakBytes: 0, drainMs: 0, blockedFrames: 0,
  };
  queues.set(key, queue);
  queue.producers++;
  let closed = false;
  let receiving = false;
  let pending: Promise<void> | undefined;
  let automatic = false;
  let failure: { error: unknown } | undefined;
  let queued: BatchJob | undefined;
  let ageTimer: ReturnType<typeof setTimeout> | undefined;
  function requireOpen() {
    if (closed) throw new Error('The Conductor object batch is closed.');
    signal?.throwIfAborted();
    if (failure) throw failure.error;
  }
  async function autoFlush() {
    try { await enqueue(true); }
    catch (error) {
      // A shared abort can become visible before its event clears the timer.
      failure ??= { error };
    }
  }
  function armAgeTimer() {
    const since = staging.since;
    if (pending || since === undefined) return;
    const now = performance.now();
    const budget = queue.pressureUntil > now ? contendedBudget : batchBudget;
    const delay = since + batchAge - now;
    if (delay <= 0 || staging.rows >= batchRows || staging.weight >= budget) void autoFlush();
    else ageTimer ??= setTimeout(autoFlush, delay);
  }
  function enqueue(auto: boolean): Promise<void> {
    requireOpen();
    if (pending) return pending;
    if (!staging.weight) {
      staging.check();
      return Promise.resolve();
    }
    if (ageTimer) { clearTimeout(ageTimer); ageTimer = undefined; }
    automatic = auto;
    const { promise, resolve: done, reject: fail } = Promise.withResolvers<void>();
    const bytes = staging.weight;
    queued = {
      bytes, get since() { return staging.since!; }, readyAt: 0, retryUntil: performance.now() + busyLimit, retries: 0,
      signal, done, fail, report: stats => observed?.batch?.(stats),
      run(budget) {
        requireOpen();
        options?.assertAuthority?.();
        return staging.commit(budget, signal);
      },
    };
    queue.jobs.push(queued);
    queue.queuedBytes += bytes;
    schedule(key, queue);
    return pending = promise.catch(error => {
      if (auto) failure = { error };
      staging.clear();
      throw error;
    }).finally(() => { queued = undefined; pending = undefined; automatic = false; });
  }
  function cancel(reason: unknown) {
    if (ageTimer) { clearTimeout(ageTimer); ageTimer = undefined; }
    if (!queued) return;
    const index = queue.jobs.indexOf(queued);
    if (index < 0) return;
    queue.jobs.splice(index, 1);
    queue.queuedBytes -= queued.bytes;
    queued.fail(reason);
    schedule(key, queue);
  }
  const abort = () => cancel(signal!.reason);
  signal?.addEventListener('abort', abort, { once: true });
  function close() {
    if (closed) return;
    closed = true;
    signal?.removeEventListener('abort', abort);
    cancel(new Error('The Conductor object batch is closed.'));
    try { staging.close(); }
    finally {
      queue.producers--;
      releaseQueue(key, queue);
      release();
    }
  }
  async function stage(source: StagingSource): Promise<string> {
    requireOpen();
    if (receiving || (pending && !automatic)) throw new Error('The Conductor object batch is already flushing.');
    receiving = true;
    let item: StagedContent | undefined;
    try {
      if (staging.needsLooseSlot(source)) {
        if (source.bytes) source = { ...source, bytes: sealContentBytes(source.bytes) };
        await enqueue(false);
        requireOpen();
      }
      const prepared = staging.prepare(source, signal);
      if (typeof prepared === 'string') {
        armAgeTimer();
        if (pending) await pending;
        requireOpen();
        observed?.reused?.(source.size);
        return prepared;
      }
      item = prepared;
      if (pending || staging.wouldOverflow(item, queue.pressureUntil > performance.now() ? contendedBudget : batchBudget)) {
        await enqueue(false);
      }
      requireOpen();
      const digest = item.digest;
      if (staging.add(item)) item = undefined;
      else observed?.reused?.(item.size);
      armAgeTimer();
      if (failure) throw failure.error;
      return digest;
    } finally {
      receiving = false;
      if (item) discardStaged(item);
    }
  }
  return {
    async stage(source) { await stage(source); },
    capture: input => stage(captureSource(input)),
    flush: () => enqueue(false), close, [Symbol.dispose]: close,
  };
}

function legacyLoosePath(root: string, digest: string, size?: number) {
  assertObjectKey(digest, size);
  const { objects } = checkedContentPaths(root);
  return join(objects, digest);
}

export function verifyLegacyContent(root: string, digest: string, size?: number): void {
  verifyLoose(legacyLoosePath(root, digest, size), digest, size);
}

export function readLegacyContent(root: string, digest: string, size: number): Buffer {
  return readLoose(legacyLoosePath(root, digest, size), digest, size);
}

export function registerLooseContent(root: string, digest: string, size: number): void {
  assertObjectKey(digest, size);
  using protection = { [Symbol.dispose]: protectContentWriter(root) };
  const { db, path, verify, close } = openCatalog(root, 'write');
  try {
    verifyLoose(join(path.objects, digest), digest, size);
    syncObjectDirectory(path.objects);
    path.check();
    const { lost } = contentInserter(db)([{ digest, size, bytes: null }]);
    if (lost) verify(digest, size, undefined, true);
    path.check();
  } finally { close(); }
}

/** Only bootstrap or a stopped, authorized migration may examine unregistered legacy names. */
export function adoptLegacyObjects(root: string): void {
  const { db, path, verify, get, close } = openCatalog(root, 'initialize');
  try {
    const insert = contentInserter(db);
    const items: CatalogCandidate[] = [];
    function flush() {
      if (!items.length) return;
      syncObjectDirectory(path.objects);
      path.check();
      const { lost } = insert(items);
      if (lost) for (const { digest, size } of lost) verify(digest, size, undefined, true);
      items.length = 0;
    }
    const dir = opendirSync(path.objects);
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        const digest = entry.name;
        if (!contentDigest.test(digest)) continue;
        const row = get(digest);
        if (row?.kind === 0) { verify(digest, row.size, undefined, true); continue; }
        const size = verifyLoose(join(path.objects, digest), digest, row?.size);
        if (row) verify(digest, size, undefined, true);
        else items.push({ digest, size, bytes: null });
        if (items.length >= batchRows) flush();
      }
    } finally { dir.closeSync(); }
    flush();
    path.check();
  } finally { close(); }
}

export function listContentObjects(root: string): ContentMetadata[] {
  const { db, path, close } = openCatalog(root, 'read');
  try {
    const rows = db.transaction(() => {
      const cas = db.query<CatalogRow, []>(`SELECT ${columns} FROM content_objects ORDER BY digest`).iterate();
      const sources = listRetainedSources(db);
      const result: ContentMetadata[] = [];
      let next = 0;
      for (const row of cas) {
        assertObjectKey(row.digest, row.size);
        checkRow(row, row.digest);
        while (next < sources.length && sources[next]!.id < row.digest) {
          const source = sources[next++]!;
          result.push({ digest: source.id, size: source.byte_length, kind: 'retained', source });
        }
        result.push({ ...row, kind: row.kind === 1 ? 'blob' : 'loose' });
      }
      for (; next < sources.length; next++) {
        const source = sources[next]!;
        result.push({ digest: source.id, size: source.byte_length, kind: 'retained', source });
      }
      return result;
    }).deferred();
    path.check();
    return rows;
  } finally { close(); }
}

/** Collection must own the control-side exclusion and durably unlink loose content first. */
export function removeContentObjectRow(root: string, expected: ContentMetadata): boolean {
  const { db, path, reader, retireSource, close } = openCatalog(root, 'write');
  try {
    assertObjectKey(expected.digest, expected.size);
    const changed = db.transaction(() => {
      if (expected.kind === 'retained') return retireSource(expected);
      const predicate = 'id=? AND digest=? AND size=? AND kind=?';
      const params = [expected.id, expected.digest, expected.size, expected.kind === 'blob' ? 1 : 0] as const;
      if (expected.kind === 'blob' && db.query(`SELECT 1 FROM content_objects WHERE ${predicate}`).get(...params)) {
        reader.verify(expected.digest, expected.size);
      }
      return db.query(`DELETE FROM content_objects WHERE ${predicate}`).run(...params).changes === 1;
    }).immediate();
    path.check();
    return changed;
  } finally { close(); }
}

/** One catalogue transaction retires the exact database-backed objects and records its replay identity. */
export function removeContentObjectRows(root: string, batch: string, expected: readonly ContentMetadata[]): boolean {
  const { db, path, reader, retireSource, close } = openCatalog(root, 'write');
  try {
    const removed = db.transaction(() => {
      db.exec('CREATE TABLE IF NOT EXISTS content_retirement (id INTEGER PRIMARY KEY CHECK(id=1), batch TEXT NOT NULL)');
      if (db.query('SELECT 1 FROM content_retirement WHERE id=1 AND batch=?').get(batch)) return false;
      const find = db.query('SELECT 1 FROM content_objects WHERE id=? AND digest=? AND size=? AND kind=1');
      const retire = db.query('DELETE FROM content_objects WHERE id=? AND digest=? AND size=? AND kind=1');
      for (const row of expected) {
        if (row.kind === 'retained') {
          if (!retireSource(row)) {
            throw new Error(`The unreferenced retained source ${row.digest} changed before collection.`);
          }
          continue;
        }
        if (row.kind !== 'blob' || !find.get(row.id, row.digest, row.size)) {
          throw new Error(`The unreferenced BLOB ${row.digest} changed before collection.`);
        }
        reader.verify(row.digest, row.size);
        if (retire.run(row.id, row.digest, row.size).changes !== 1) {
          throw new Error(`The unreferenced BLOB ${row.digest} changed before catalogue retirement.`);
        }
      }
      db.run('INSERT OR REPLACE INTO content_retirement VALUES (1,?)', [batch]);
      return true;
    }).immediate();
    path.check();
    return removed;
  } finally { close(); }
}

export function objectCollectionSpace(root: string) {
  const { db, path } = openCatalog(root, 'read');
  try {
    const { freelist_count: reusablePages } = db.query<{ freelist_count: number }, []>('PRAGMA freelist_count').get()!;
    const { page_size: pageSize } = db.query<{ page_size: number }, []>('PRAGMA page_size').get()!;
    const databaseBytes = Number(stat(path.file)!.size);
    const walBytes = path.check();
    return { reusablePages, pageSize, databaseBytes, walBytes };
  } finally { db.close(); }
}

export function checkpointContentObjects(root: string, mode: 'passive' | 'truncate' = 'passive') {
  const { db, path } = openCatalog(root, 'write');
  try {
    // No waiting on readers: SQLite only truncates after acquiring its exclusive WAL lock.
    db.exec('PRAGMA busy_timeout = 0');
    const before = path.check();
    const started = performance.now();
    const row = db.query<{ busy: number; log: number; checkpointed: number }, []>(
      mode === 'truncate' ? 'PRAGMA wal_checkpoint(TRUNCATE)' : 'PRAGMA wal_checkpoint(PASSIVE)',
    ).get()!;
    const drainMs = performance.now() - started;
    const walBytes = path.check();
    const walPeakBytes = Math.max(before, walBytes);
    const blockedFrames = Math.max(0, row.log - row.checkpointed);
    const queue = queues.get(fold(path.file));
    if (queue) {
      queue.drainMs += drainMs;
      queue.blockedFrames = Math.max(queue.blockedFrames, blockedFrames);
      queue.walPeakBytes = Math.max(queue.walPeakBytes, walPeakBytes);
    }
    return { ...row, walBytes, walPeakBytes, blockedFrames, drainMs };
  } finally { db.close(); }
}
