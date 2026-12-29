import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fold, identity } from '../baseline/baseline-git.ts';
import { assertObjectKey, blobLimit, checkedContentPaths, contentDigest, readLoose, sealContentBytes, verifyBytes,
  type VerifyContentOptions } from './content-object-files.ts';
import { decodeRetainedLoose, retainedGitOid, type RetainedGitFormat } from './retained-loose.ts';
import { protectContentWriter, tryProtectContentWriter } from './workspace-object-maintenance.ts';

const table = 'retained_content_sources';
const metadata = 'id,byte_length,kind,snapshot_id,object_format,object_id,byte_semantics,length(compressed_bytes) AS compressed_size';
const busyLimit = 5000;
export type RetainedSourceMetadata = {
  id: string; byte_length: number; kind: 'git-loose'; snapshot_id: string; object_format: RetainedGitFormat;
  object_id: string; byte_semantics: 'git-blob-raw'; compressed_size: number;
};
type SourceRow = RetainedSourceMetadata & { compressed_bytes: Uint8Array };
export type RetainedSourceCandidate = Pick<SourceRow, 'id' | 'byte_length' | 'snapshot_id' | 'object_format' | 'object_id' | 'compressed_bytes'>;
type CasRow = { id: number; digest: string; size: number; kind: number; body: Uint8Array | null };
type MaterializeOptions = {
  signal?: AbortSignal; deadlineMs?: number; proof?: RetainedSourceMetadata; checkCatalog?: () => unknown; requireBlob?: boolean;
};
type ProtectedCatalog = { db: Database; check: () => unknown };
type ObjectPaths = { file: string; objects: string; check(): number };

export function ensureRetainedSourceSchema(db: Database): void {
  db.transaction(() => db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
    id TEXT PRIMARY KEY CHECK(length(id)=64 AND id NOT GLOB '*[^0-9a-f]*'),
    byte_length INTEGER NOT NULL CHECK(typeof(byte_length)='integer' AND byte_length BETWEEN 1 AND ${blobLimit}),
    kind TEXT NOT NULL CHECK(kind='git-loose'),
    snapshot_id TEXT NOT NULL CHECK(length(snapshot_id)=64 AND snapshot_id NOT GLOB '*[^0-9a-f]*'),
    object_format TEXT NOT NULL CHECK(object_format IN ('sha1','sha256')),
    object_id TEXT NOT NULL CHECK(length(object_id)=CASE object_format WHEN 'sha1' THEN 40 ELSE 64 END AND object_id NOT GLOB '*[^0-9a-f]*'),
    byte_semantics TEXT NOT NULL CHECK(byte_semantics='git-blob-raw'),
    compressed_bytes BLOB NOT NULL CHECK(typeof(compressed_bytes)='blob' AND length(compressed_bytes)>0 AND length(compressed_bytes)<byte_length)
  ) WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS retained_content_sources_retire AFTER INSERT ON content_objects BEGIN
    DELETE FROM ${table} WHERE id=NEW.digest;
  END;
  CREATE TRIGGER IF NOT EXISTS retained_content_sources_retire_update AFTER UPDATE OF digest ON content_objects
  WHEN OLD.digest != NEW.digest BEGIN
    DELETE FROM ${table} WHERE id=NEW.digest;
  END;`)).immediate();
}

function hasSchema(db: Database) {
  return db.query('SELECT 1 FROM sqlite_schema WHERE type=\'table\' AND name=?').get(table) !== null;
}

function corrupt(digest: string, cause?: unknown): never {
  throw new Error(`Corrupt Conductor retained object source: ${digest}`, { cause });
}

function checkMetadata<T extends RetainedSourceMetadata>(row: T, digest: string, size?: number): T {
  if (row.id !== digest || !contentDigest.test(digest) || row.kind !== 'git-loose' || row.byte_semantics !== 'git-blob-raw' ||
      (row.object_format !== 'sha1' && row.object_format !== 'sha256') || !retainedGitOid(row.object_format, row.object_id) ||
      !contentDigest.test(row.snapshot_id) || !Number.isSafeInteger(row.byte_length) || row.byte_length < 1 || row.byte_length > blobLimit ||
      !Number.isSafeInteger(row.compressed_size) || row.compressed_size < 1 || row.compressed_size >= row.byte_length ||
      (size !== undefined && size !== row.byte_length)) return corrupt(digest);
  return row;
}

function loadSource(db: Database, digest: string, size?: number) {
  if (!hasSchema(db)) return;
  const row = db.query<SourceRow, [string]>(`SELECT ${metadata},compressed_bytes FROM ${table} WHERE id=?`).get(digest);
  if (row) return checkMetadata(row, digest, size);
}

function readSource(source: SourceRow) {
  if (!(source.compressed_bytes instanceof Uint8Array) || source.compressed_bytes.byteLength !== source.compressed_size ||
      createHash('sha256').update(source.compressed_bytes).digest('hex') !== source.snapshot_id) return corrupt(source.id);
  try {
    const verified = decodeRetainedLoose(source.compressed_bytes, source.object_format, source.object_id, source.byte_length);
    if (verified.digest === source.id) return verified.bytes;
  } catch (error) { return corrupt(source.id, error); }
  return corrupt(source.id);
}

export function findRetainedSource(db: Database, digest: string, size?: number): RetainedSourceMetadata | undefined {
  assertObjectKey(digest, size);
  if (!hasSchema(db)) return;
  const row = db.query<RetainedSourceMetadata, [string]>(`SELECT ${metadata} FROM ${table} WHERE id=?`).get(digest);
  if (row) return checkMetadata(row, digest, size);
}

/** Read a retained proof without changing storage. The caller must consult CAS first. */
export function readVerifiedRetainedSource(db: Database, digest: string, size?: number): Buffer | undefined {
  assertObjectKey(digest, size);
  const source = loadSource(db, digest, size);
  if (source) return readSource(source);
}

export function verifyRetainedSource(db: Database, digest: string, size?: number, options?: VerifyContentOptions): boolean {
  options?.signal?.throwIfAborted();
  const bytes = readVerifiedRetainedSource(db, digest, size);
  if (!bytes) return false;
  options?.onBytes?.(bytes.length);
  options?.signal?.throwIfAborted();
  return true;
}

export function listRetainedSources(db: Database): RetainedSourceMetadata[] {
  if (!hasSchema(db)) return [];
  return db.query<RetainedSourceMetadata, []>(`SELECT ${metadata} FROM ${table}
    WHERE NOT EXISTS(SELECT 1 FROM content_objects WHERE digest=${table}.id) ORDER BY id`).all().map(row => checkMetadata(row, row.id));
}

/** Only a collection owner with the existing control-side exclusion may discard a source. */
export function removeRetainedSource(db: Database, expected: RetainedSourceMetadata): boolean {
  if (!hasSchema(db)) return false;
  return db.run(`DELETE FROM ${table} WHERE id=? AND snapshot_id=? AND byte_length=? AND length(compressed_bytes)=?
    AND object_format=? AND object_id=? AND kind=? AND byte_semantics=?`, [expected.id, expected.snapshot_id, expected.byte_length,
    expected.compressed_size, expected.object_format, expected.object_id, expected.kind, expected.byte_semantics]).changes === 1;
}

/** The producer has already checked the exact source bytes; serialize against eager writers. */
export function registerRetainedSources(db: Database, sources: Iterable<RetainedSourceCandidate>): Set<string> {
  const winner = db.query<{ size: number }, [string]>('SELECT size FROM content_objects WHERE digest=?');
  const insert = db.query(`INSERT INTO ${table} (id,byte_length,kind,snapshot_id,object_format,object_id,byte_semantics,compressed_bytes)
    VALUES (?,?,'git-loose',?,?,?,'git-blob-raw',?) ON CONFLICT(id) DO NOTHING`);
  const conflicts: RetainedSourceCandidate[] = [];
  const available = db.transaction(() => {
    const inserted = new Set<string>();
    for (const source of sources) {
      const current = winner.get(source.id);
      if (current) {
        if (current.size !== source.byte_length) throw new Error(`Corrupt Conductor object catalog row: ${source.id}`);
        continue; // Capture's ordinary CAS path validates the winning body.
      }
      if (insert.run(source.id, source.byte_length, source.snapshot_id, source.object_format, source.object_id, source.compressed_bytes).changes) {
        inserted.add(source.id);
      } else conflicts.push(source);
    }
    return inserted;
  }).immediate();
  for (const source of conflicts) {
    // Verify any earlier proof without holding the write lock.
    const state = inspect(db, source.id, source.byte_length);
    if (state.winner) continue;
    if (!state.source) throw new Error(`Conductor retained source disappeared during registration: ${source.id}`);
    readSource(state.source);
    available.add(source.id);
  }
  return available;
}

function casRow(db: Database, digest: string) {
  return db.query<CasRow, [string]>('SELECT id,digest,size,kind,body FROM content_objects WHERE digest=?').get(digest);
}

function readWinner(paths: ObjectPaths, row: CasRow, digest: string, size?: number, requireBlob?: boolean): Buffer {
  if (!Number.isSafeInteger(row.id) || row.id <= 0 || row.digest !== digest || !Number.isSafeInteger(row.size) || row.size < 0 ||
      (size !== undefined && row.size !== size)) throw new Error(`Corrupt Conductor object catalog row: ${digest}`);
  if (row.kind === 0 && row.body === null) {
    if (requireBlob) throw new Error(`Expected a Conductor BLOB object: ${digest}`);
    return readLoose(join(paths.objects, digest), digest, row.size);
  }
  if (row.kind === 1 && row.size <= blobLimit && row.body instanceof Uint8Array) {
    return verifyBytes(Buffer.from(row.body.buffer, row.body.byteOffset, row.body.byteLength), digest, row.size);
  }
  throw new Error(`Corrupt Conductor object catalog row: ${digest}`);
}

function checkDeadline(signal: AbortSignal | undefined, deadline: number) {
  signal?.throwIfAborted();
  if (performance.now() >= deadline) throw new DOMException('Conductor retained object source read timed out.', 'TimeoutError');
}

function withCatalog<T>(paths: ObjectPaths, write: boolean, timeout: number, visit: (db: Database) => T): T {
  paths.check();
  using db = new Database(paths.file, { strict: true, ...(write ? { readwrite: true } : { readonly: true }) });
  db.exec(`PRAGMA busy_timeout=${timeout}`);
  if (db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode !== 'wal') {
    throw new Error(`Conductor object catalog is not in WAL mode: ${paths.file}`);
  }
  if (write) db.exec('PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=8192');
  paths.check();
  const result = visit(db);
  paths.check();
  return result;
}

function inspect(db: Database, digest: string, size?: number) {
  return db.transaction(() => {
    const winner = casRow(db, digest);
    return winner ? { winner } : { source: loadSource(db, digest, size) };
  }).deferred();
}

function inspectProof(db: Database, digest: string, size?: number) {
  return db.transaction(() => {
    const winner = casRow(db, digest);
    return winner ? { winner } : { proof: findRetainedSource(db, digest, size) };
  }).deferred();
}

function complete(db: Database, source: SourceRow, bytes: Buffer, check: () => void) {
  return db.transaction(() => {
    check();
    const winner = casRow(db, source.id);
    if (winner) return { winner };
    // Do not install a source that was retired or replaced during verification.
    const current = db.query(`SELECT 1 FROM ${table} WHERE id=? AND snapshot_id=? AND byte_length=? AND compressed_bytes=?
      AND kind=? AND object_format=? AND object_id=? AND byte_semantics=?`).get(source.id, source.snapshot_id, source.byte_length,
      source.compressed_bytes, source.kind, source.object_format, source.object_id, source.byte_semantics);
    if (!current) throw new Error(`Conductor retained source changed during materialization: ${source.id}`);
    db.run('INSERT INTO content_objects(digest,size,kind,body) VALUES(?,?,1,?)', [source.id, source.byte_length, bytes]);
    // Eager insertion uses the same retirement trigger. Require the same atomic result here.
    db.run(`DELETE FROM ${table} WHERE id=? AND snapshot_id=?`, [source.id, source.snapshot_id]);
    check();
    return { bytes };
  }).immediate();
}

function assertSameProof(current: RetainedSourceMetadata | undefined, expected: RetainedSourceMetadata): asserts current is RetainedSourceMetadata {
  if (!current || current.id !== expected.id || current.byte_length !== expected.byte_length || current.kind !== expected.kind ||
      current.byte_semantics !== expected.byte_semantics || current.compressed_size !== expected.compressed_size ||
      current.snapshot_id !== expected.snapshot_id || current.object_format !== expected.object_format || current.object_id !== expected.object_id) {
    throw new Error(`Conductor retained source changed before materialization: ${expected.id}`);
  }
}
/** Existing materialized winners are always read from CAS, even when corrupt. */
export function materializeRetainedSource(root: string, digest: string, size?: number,
  options?: MaterializeOptions & { catalog?: ProtectedCatalog }): Buffer | undefined {
  assertObjectKey(digest, size);
  const deadline = performance.now() + (options?.deadlineMs ?? busyLimit);
  const paths = checkedContentPaths(root);
  const catalog = options?.catalog;
  const check = () => { checkDeadline(options?.signal, deadline); paths.check(); options?.checkCatalog?.(); catalog?.check(); };
  check();
  const state = catalog ? inspect(catalog.db, digest, size) : withCatalog(paths, false, Math.max(0, Math.floor(deadline - performance.now())),
    db => inspect(db, digest, size));
  if (state.winner) {
    const bytes = readWinner(paths, state.winner, digest, size ?? options?.proof?.byte_length, options?.requireBlob);
    check();
    return bytes;
  }
  if (options?.proof) assertSameProof(state.source, options.proof);
  if (!state.source) return;
  const source = state.source;
  using protection = { [Symbol.dispose]: catalog ? () => {} : protectContentWriter(root) };
  check();
  const verified = readSource(source);
  check();
  const install = (db: Database) => complete(db, source, verified, check);
  const installed = catalog ? install(catalog.db) : withCatalog(paths, true, Math.max(0, Math.floor(deadline - performance.now())), install);
  const bytes = installed.winner ? readWinner(paths, installed.winner, digest, source.byte_length, options?.requireBlob) : installed.bytes;
  check();
  return bytes;
}

function isBusy(error: unknown) {
  const failure = error as { code?: string; errno?: number } | null;
  return failure?.code?.startsWith('SQLITE_BUSY') || (failure?.errno !== undefined && (failure.errno & 0xff) === 5);
}

type Waiter = { signal: AbortSignal; deadline: number };
type FlightWork = { waiters: Set<Waiter>; retire?: () => boolean };
type Flight = { promise: Promise<{ bytes: Buffer; kind: number }>; work: FlightWork };
const flights = new Map<string, Flight>();

async function runFlight(root: string, paths: ObjectPaths, proof: RetainedSourceMetadata, work: FlightWork) {
  function check() {
    const now = performance.now();
    for (const waiter of work.waiters) if (!waiter.signal.aborted && now < waiter.deadline) { paths.check(); return; }
    throw new DOMException('Conductor retained object source has no active readers.', 'AbortError');
  }
  check();
  const { id, byte_length } = proof;
  // Before yielding, either reserve the writer or own independently verified snapshot bytes.
  let retire = tryProtectContentWriter(root);
  let pinned: { source: SourceRow; bytes: Buffer } | undefined;
  if (!retire) {
    const state = withCatalog(paths, false, 0, db => inspect(db, id, byte_length));
    if (state.winner) return { bytes: readWinner(paths, state.winner, id, byte_length), kind: state.winner.kind };
    assertSameProof(state.source, proof);
    pinned = { source: state.source, bytes: readSource(state.source) };
    do {
      await Bun.sleep(10);
      check();
      retire = tryProtectContentWriter(root);
    } while (!retire);
  }
  work.retire = retire;
  try {
    await Bun.sleep(0);
    check();
    if (pinned) {
      const state = withCatalog(paths, false, 0, db => inspectProof(db, id, byte_length));
      if (state.winner) return { bytes: readWinner(paths, state.winner, id, byte_length), kind: state.winner.kind };
      // Collection can have settled before admission. Deliver the historical snapshot but do not recreate the object.
      if (!state.proof) return { bytes: pinned.bytes, kind: 1 };
      assertSameProof(state.proof, proof);
    } else {
      const state = withCatalog(paths, false, 0, db => inspect(db, id, byte_length));
      if (state.winner) return { bytes: readWinner(paths, state.winner, id, byte_length), kind: state.winner.kind };
      assertSameProof(state.source, proof);
      pinned = { source: state.source, bytes: readSource(state.source) };
    }
    const { source, bytes } = pinned;
    for (;;) {
      check();
      try {
        const installed = withCatalog(paths, true, 0, db => complete(db, source, bytes, check));
        return installed.winner
          ? { bytes: readWinner(paths, installed.winner, id, byte_length), kind: installed.winner.kind }
          : { bytes: installed.bytes, kind: 1 };
      } catch (error) {
        if (!isBusy(error)) throw error;
        await Bun.sleep(10);
      }
    }
  } finally {
    // Cleanup outlives subscriber cancellation; a contended release must not block the event loop.
    while (!retire()) await Bun.sleep(10);
  }
}

/** Calls for the same catalog, digest and retained proof share verification and CAS installation. */
export async function materializeRetainedSourceAsync(root: string, digest: string, size?: number,
  options?: MaterializeOptions): Promise<Buffer | undefined> {
  assertObjectKey(digest, size);
  const budget = options?.deadlineMs ?? busyLimit;
  const deadline = performance.now() + budget;
  const timed = AbortSignal.timeout(budget);
  const signal = options?.signal ? AbortSignal.any([options.signal, timed]) : timed;
  checkDeadline(signal, deadline);
  options?.checkCatalog?.();
  const paths = checkedContentPaths(root);
  const bound = paths.bind();
  if (!bound) throw new Error(`Missing Conductor object catalog: ${paths.file}`);
  const initial = withCatalog(paths, false, 0, db => inspectProof(db, digest, size));
  checkDeadline(signal, deadline);
  options?.checkCatalog?.();
  if (initial.winner) {
    const bytes = readWinner(paths, initial.winner, digest, size ?? options?.proof?.byte_length, options?.requireBlob);
    paths.check();
    options?.checkCatalog?.();
    checkDeadline(signal, deadline);
    return bytes;
  }
  if (options?.proof) assertSameProof(initial.proof, options.proof);
  if (!initial.proof) return;
  const proof = initial.proof;
  const key = `${fold(paths.file)}\0${identity(bound)}\0${digest}\0${proof.snapshot_id}\0${proof.object_format}\0${proof.object_id}`;
  const waiter = { signal, deadline };
  let flight = flights.get(key);
  if (!flight || !flight.work.waiters.size) {
    const work: FlightWork = { waiters: new Set([waiter]) };
    const created: Flight = { work, promise: runFlight(root, paths, proof, work) };
    flights.set(key, created);
    const forget = () => { if (flights.get(key) === created) flights.delete(key); };
    void created.promise.then(forget, forget);
    flight = created;
  } else flight.work.waiters.add(waiter);
  const { work } = flight;
  const { waiters } = work;
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  function finish() {
    signal.removeEventListener('abort', abort);
    waiters.delete(waiter);
  }
  function abort() {
    finish();
    try { if (!waiters.size) work.retire?.(); }
    catch (error) {
      reject(new AggregateError([signal.reason, error], 'Retained source read cancellation and writer retirement failed.'));
      return;
    }
    reject(signal.reason);
  }
  signal.addEventListener('abort', abort, { once: true });
  void flight.promise.then(({ bytes, kind }) => {
    if (signal.aborted) return;
    finish();
    try {
      checkDeadline(signal, deadline);
      paths.check();
      options?.checkCatalog?.();
      if (options?.requireBlob && kind !== 1) throw new Error(`Expected a Conductor BLOB object: ${digest}`);
      const dedicated = !(bytes.buffer instanceof SharedArrayBuffer) && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
      resolve(waiters.size || !dedicated ? sealContentBytes(bytes) : bytes);
    } catch (error) { reject(error); }
  }, error => {
    if (signal.aborted) return;
    finish();
    try { checkDeadline(signal, deadline); }
    catch (expired) { reject(expired); return; }
    reject(error);
  });
  return promise;
}
