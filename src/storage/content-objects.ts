import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, fstatSync, opendirSync, openSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import { directoryIdentity, fold, identity, stat } from '../baseline/baseline-git.ts';
import { assertLooseBinding, assertObjectKey, blobLimit, checkedContentPaths, contentDigest, LooseObjectCollision, looseInfo, moveObjectNoReplace, objectTempName,
  readLoose, sealContentBytes, snapshotSharedBytes, stageLoose, streamLoose, streamLooseAsync,
  syncObjectDirectory, verifyBytes, verifyLoose, type ContentSource, type StagedLoose, type VerifyContentOptions } from './content-object-files.ts';
import { decodeContentDelta, invalidDelta, maxDeltaRangeBytes, reconstructContentDelta, type ContentDelta,
  type ContentDependency, type ContentVisit, type DeltaBase, type DeltaRow } from './content-deltas.ts';
import { controlGoal, controlLocation, readControlBoard } from './control-db.ts';
import { findGitBlobSource, listGitBlobSources, matchesGitBlobSource, readGitBlob, readGitBlobAsync, removeGitBlobSource,
  sameGitBlobSource, streamGitBlob, streamGitBlobAsync, verifyGitBlob, type GitBlobSource } from './git-blob-sources.ts';
import { verifyGitDeltaProtection } from './git-protection.ts';
import { assertObjectSchema, createObjectSchema } from './object-schema.ts';
import { assertObjectInitialization, markObjectProject } from './object-upgrade.ts';
import { processIdentity, processOwnerState } from './process-identity.ts';
import { findRetainedSource, listRetainedSources, materializeRetainedSource, materializeRetainedSourceAsync,
  readVerifiedRetainedSource, removeRetainedSource, verifyRetainedSource, type RetainedSourceMetadata } from './retained-source-catalog.ts';
import { cacheStorageRead, storageReadCacheStats } from './storage-read-cache.ts';
import { assertObjectMaintenanceClear, mkdirPrivateObjectDirectory, protectContentWriter } from './workspace-object-maintenance.ts';

export { blobLimit, discardStreamObjectTemp, type ContentSource, type VerifyContentOptions } from './content-object-files.ts';
export type { ContentDependency } from './content-deltas.ts';

const writerPragmas = 'PRAGMA synchronous = FULL; PRAGMA wal_autocheckpoint = 8192; PRAGMA cache_size = -2048';
const catalogSidecars = ['-wal', '-shm', '-journal'];
const columns = 'id,digest,size,full_kind AS kind';
const bodyColumns = `${columns}, CASE WHEN full_kind=1 AND typeof(body)='blob' AND length(body)<=${blobLimit}
  THEN body END AS body, typeof(body) AS bodyType`;
const batchBudget = 4 * 1024 * 1024;
const contendedBudget = 1024 * 1024;
const batchRows = 4096;
const batchAge = 16;
const rowWeight = 128;
const busyLimit = 5000;
let stagedBytes = 0, peakStagedBytes = 0;

type CatalogRow = { id: number; digest: string; size: number; kind: number };
type BodyRow = CatalogRow & { body: Uint8Array | null; bodyType: string };
type SourceContent = { kind: 'retained'; source: RetainedSourceMetadata } | { kind: 'git'; source: GitBlobSource };
type AvailableContent = { kind: 'blob'; bytes: Buffer } | { kind: 'loose'; size: number } |
  { kind: 'delta'; delta: ContentDelta } | SourceContent;
type CatalogContent = { id: number; kind: 'loose' | 'blob' } | { kind: 'retained'; source: RetainedSourceMetadata } |
  { kind: 'delta'; seal: string; base: DeltaBase; descriptorBytes: number };
export type ContentMetadata = { digest: string; size: number } & (
  (CatalogContent & { gitSource?: GitBlobSource }) | { kind: 'git'; source: GitBlobSource; gitSource?: undefined });
export type ContentRetirement = ContentMetadata |
  (Extract<ContentMetadata, { kind: 'delta' }> & { preserveGitSource: true; gitSource: GitBlobSource });
export type ContentLocation = { size: number } &
  ({ kind: 'blob' } | { kind: 'loose'; path: string } | { kind: 'delta'; seal: string } | SourceContent);
export type ContentReader = {
  locate(digest: string, size?: number): ContentLocation;
  read(digest: string, size?: number): Buffer;
  readBlob(digest: string, size?: number, mode?: 'materialized'): Buffer;
  /** Consume read-only borrowed windows into a private sink. Success is established only on return. */
  stream(digest: string, size: number | undefined, visit: ContentVisit, options?: VerifyContentOptions): void;
  readRange(digest: string, size: number | undefined, offset: number, length: number, options?: VerifyContentOptions): Buffer;
  verify(digest: string, size?: number, options?: VerifyContentOptions): void;
  hasDeltas(): boolean;
  deltaSeal(digest: string, size: number): string | undefined;
  verifyDelta(digest: string, size: number, seal?: string, options?: VerifyContentOptions): boolean;
  verifyDeltaAsync(digest: string, size: number, seal?: string, options?: VerifyContentOptions): Promise<boolean>;
  visitDependencies(digest: string, size: number, seal: string, visit: (dependency: ContentDependency) => void): void;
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
      createObjectSchema(db);
      markObjectProject(root, db);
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
  if (init) assertObjectInitialization(root);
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
    path.check();
    assertObjectSchema(db, root);
    if (mode !== 'read') db.exec(writerPragmas);
    const catalog = path.catalogKey;
    const dataVersion = db.query<{ data_version: number }, []>('PRAGMA data_version');
    const metadata = db.query<CatalogRow, [string]>(`SELECT ${columns} FROM content_objects WHERE digest=?`);
    const content = db.query<BodyRow, [string]>(`SELECT ${bodyColumns} FROM content_objects WHERE digest=?`);
    const deltaRows = db.query<DeltaRow & { full: number }, [string]>(`SELECT digest,
      CASE WHEN typeof(size)='integer' THEN size END AS size, CASE WHEN typeof(version)='integer' THEN version END AS version,
      CASE WHEN typeof(base_kind)='integer' THEN base_kind END AS base_kind,
      CASE WHEN length(base_digest)=64 THEN base_digest END AS base_digest,
      CASE WHEN typeof(base_size)='integer' THEN base_size END AS base_size,
      CASE WHEN typeof(visible)='integer' THEN visible END AS visible,
      CASE WHEN length(git_pin)<=36 THEN git_pin END AS git_pin,
      CASE WHEN length(git_commit)<=64 THEN git_commit END AS git_commit,
      CASE WHEN length(git_oid)<=64 THEN git_oid END AS git_oid,
      CASE WHEN typeof(ranges)='blob' AND length(ranges)<=${maxDeltaRangeBytes} THEN ranges END AS ranges,
      CASE WHEN length(seal)=64 THEN seal END AS seal,
      EXISTS(SELECT 1 FROM content_objects f WHERE f.digest=d.digest) AS full FROM content_deltas d WHERE digest=?`);
    function getDelta(digest: string, size?: number, seal?: string) {
      assertObjectKey(digest, size);
      const row = deltaRows.get(digest);
      if (!row) {
        if (seal !== undefined) return invalidDelta(digest, 'expected binding is missing');
        return;
      }
      if (row.full) return invalidDelta(digest, 'conflicting full object');
      const delta = decodeContentDelta(row, digest, size);
      if (seal !== undefined && delta.seal !== seal) return invalidDelta(digest, 'binding changed');
      return delta;
    }
    function get(digest: string, size?: number) {
      assertObjectKey(digest, size);
      const row = metadata.get(digest);
      return row ? checkRow(row, digest, size) : undefined;
    }
    function body(digest: string, size?: number) {
      const row = content.get(digest);
      if (!row) return;
      checkRow(row, digest, size);
      if (row.kind === 0 && row.bodyType !== 'null') throw new Error(`Conductor loose object has an unexpected catalog body: ${digest}`);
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
    function source(digest: string, size?: number): SourceContent {
      const retained = findRetainedSource(db, digest, size);
      if (retained) return { kind: 'retained', source: retained };
      return { kind: 'git', source: findGitBlobSource(db, path.rootIdentity, digest, size) ?? missing(digest) };
    }
    function confirmGitSource(proof: GitBlobSource) {
      path.check();
      if (!sameGitBlobSource(findGitBlobSource(db, path.rootIdentity, proof.digest, proof.size), proof)) {
        throw new Error(`The Conductor Git blob source changed while reading: ${proof.digest}`);
      }
    }
    function expectFull(digest: string, size: number) {
      // Metadata, body and D1 exclusion must be decided from one snapshot. Never recurse into D1.
      return db.transaction(() => {
        if (getDelta(digest, size)) return invalidDelta(digest, 'dependency is not a full object');
        return body(digest, size) ?? missing(digest);
      }).deferred();
    }
    function exactGitBase(base: Extract<DeltaBase, { kind: 'git' }>, target: string) {
      const source = findGitBlobSource(db, path.rootIdentity, base.digest, base.size);
      if (!source || source.oid !== base.oid) return invalidDelta(target, 'missing exact Git base');
      const validateProtection = verifyGitDeltaProtection(root, path.rootIdentity, source, base.pin, base.commit);
      return { source, validate() {
        confirmGitSource(source);
        validateProtection();
      } };
    }
    function deltaPlan(delta: ContentDelta, visit?: ContentVisit, options?: VerifyContentOptions) {
      options?.signal?.throwIfAborted();
      const { base } = delta;
      const { digest, size } = base;
      const plan = reconstructContentDelta(delta, fragment, visit, options);
      let fragments: Map<string, { id: number; size: number; file?: BigIntStats }> | undefined;
      let version: number | undefined;
      function fragment(key: string, length: number) {
        if (!fragments) {
          fragments = new Map();
          version = dataVersion.get()!.data_version;
        }
        const row = expectFull(key, length);
        const prior = fragments.get(key);
        const loose = row.kind === 0 ? loosePath(key) : undefined;
        if (!prior) {
          fragments.set(key, { id: row.id, size: length, file: loose === undefined ? undefined : looseInfo(loose, key, length) });
        } else if (row.id !== prior.id || length !== prior.size || (prior.file !== undefined) !== (loose !== undefined)) {
          return invalidDelta(delta.digest, 'fragment binding changed');
        }
        return loose === undefined ? blob(row) : readLoose(loose, key, length);
      }
      let verifyBinding: () => void;
      let git: GitBlobSource | undefined;
      if (base.kind === 'loose') {
        const row = expectFull(digest, size);
        if (row.kind !== 0) return invalidDelta(delta.digest, 'base is not a loose object');
        const file = loosePath(digest);
        const binding = looseInfo(file, digest, size);
        verifyBinding = () => {
          const current = expectFull(digest, size);
          if (current.kind !== 0 || current.id !== row.id) return invalidDelta(delta.digest, 'loose base binding changed');
          assertLooseBinding(file, digest, size, binding);
        };
      } else {
        const proof = exactGitBase(base, delta.digest);
        git = proof.source;
        verifyBinding = proof.validate;
      }
      const sourceOptions = options?.signal ? { signal: options.signal } : undefined;
      let finished = false;
      return { git, sourceOptions, baseWindow(bytes: Buffer, offset: number) {
        plan.base(bytes, offset);
        // Suffix output can invoke client callbacks. Finish it before the source checks its storage binding.
        if (offset + bytes.length === size) {
          plan.finish();
          finished = true;
        }
      }, complete() {
        if (!finished) return invalidDelta(delta.digest, 'incomplete base');
        verifyBinding();
        path.check();
        getDelta(delta.digest, delta.size, delta.seal);
        if (fragments) {
          const changed = dataVersion.get()!.data_version !== version;
          for (const [key, expected] of fragments) {
            options?.signal?.throwIfAborted();
            if (changed) {
              // Another connection can commit while we stream. Check the affected rows rather
              // than rejecting unrelated commits or holding a read transaction over I/O.
              const row = expectFull(key, expected.size);
              if (row.id !== expected.id || row.kind !== (expected.file ? 0 : 1)) {
                return invalidDelta(delta.digest, 'fragment binding changed');
              }
              if (!expected.file) checkedBlob(row);
            }
            if (expected.file) assertLooseBinding(loosePath(key), key, expected.size, expected.file);
          }
        }
        options?.signal?.throwIfAborted();
      } };
    }
    function streamDelta(delta: ContentDelta, visit?: ContentVisit, options?: VerifyContentOptions) {
      const { baseWindow, git, sourceOptions, complete } = deltaPlan(delta, visit, options);
      if (git) streamGitBlob(git, baseWindow, sourceOptions);
      else streamLoose(loosePath(delta.base.digest), delta.base.digest, delta.base.size, baseWindow, sourceOptions);
      complete();
    }
    async function streamDeltaAsync(delta: ContentDelta, visit?: ContentVisit, options?: VerifyContentOptions) {
      const { baseWindow, git, sourceOptions, complete } = deltaPlan(delta, visit, options);
      if (git) await streamGitBlobAsync(git, baseWindow, sourceOptions);
      else await streamLooseAsync(loosePath(delta.base.digest), delta.base.digest, delta.base.size, baseWindow, sourceOptions);
      complete();
    }
    function verify(digest: string, size?: number, options?: VerifyContentOptions,
      casOnly = false, legacyLoose = false, loose?: StagedLoose) {
      options?.signal?.throwIfAborted();
      const found = db.transaction(() => {
        const delta = getDelta(digest, size);
        if (delta) return { kind: 'delta' as const, delta };
        const row = body(digest, size);
        if (row) return { kind: 'full' as const, row };
        if (casOnly || legacyLoose) return missing(digest);
        return source(digest, size);
      }).deferred();
      if (found.kind === 'delta') {
        if (legacyLoose) throw new Error(`Legacy baseline requires a registered loose object: ${digest}`);
        streamDelta(found.delta, undefined, options);
      } else if (found.kind === 'full') {
        const { row } = found;
        if (row.kind === 1) {
          if (legacyLoose) throw new Error(`Legacy baseline requires a registered loose object: ${digest}`);
          checkedBlob(row);
          options?.onBytes?.(row.size);
        } else if (!loose?.stillVerified()) verifyLoose(loosePath(digest), digest, row.size, options);
      } else if (found.kind === 'git') {
        verifyGitBlob(found.source, options);
        confirmGitSource(found.source);
      } else if (!verifyRetainedSource(db, digest, found.source.byte_length, options)) {
        // Eager materialization may have atomically replaced the legacy proof.
        verify(digest, found.source.byte_length, options, true);
      }
      options?.signal?.throwIfAborted();
    }
    function available(digest: string, size: number | undefined, requireBlob: boolean, materialized = false): AvailableContent {
      return db.transaction((): AvailableContent => {
        const delta = getDelta(digest, size);
        if (delta) {
          if (requireBlob) throw new Error(`Expected a Conductor BLOB object: ${digest}`);
          return { kind: 'delta', delta };
        }
        const row = get(digest, size);
        if (!row) return materialized ? missing(digest) : source(digest, size);
        const load = () => body(digest, row.size) ?? missing(digest);
        if (row.kind === 0) {
          if (requireBlob) throw new Error(`Expected a Conductor BLOB object: ${digest}`);
          load(); // Reject a loose catalog row with an unexpected body.
          return { kind: 'loose', size: row.size };
        }
        // SQLite's data_version is local to each connection. Exact BLOB equality
        // proves a cross-connection hit without exporting a fresh body or rehashing.
        const bytes = cacheBlob(catalog, digest, () => blob(load()), cached => !!db.query(
          `SELECT 1 FROM content_objects WHERE id=? AND digest=? AND size=? AND full_kind=1 AND typeof(body)='blob' AND body=?`,
        ).get(row.id, digest, row.size, cached), sealContentBytes);
        return { kind: 'blob', bytes };
      }).deferred();
    }
    function read(digest: string, size: number | undefined, requireBlob: boolean, materialized = false) {
      const result = available(digest, size, requireBlob, materialized);
      if (result.kind === 'blob') return result.bytes;
      if (result.kind === 'loose') return readLoose(loosePath(digest), digest, result.size);
      if (result.kind === 'delta') {
        const bytes = Buffer.allocUnsafe(result.delta.size);
        let offset = 0;
        streamDelta(result.delta, chunk => { bytes.set(chunk, offset); offset += chunk.length; });
        return bytes;
      }
      if (result.kind === 'git') {
        const bytes = readGitBlob(result.source);
        confirmGitSource(result.source);
        return bytes;
      }
      const existing = protectMaterialization && { db, check: path.check };
      protectMaterialization?.();
      const bytes = materializeRetainedSource(root, digest, size, {
        proof: result.source, checkCatalog: path.check, requireBlob, catalog: existing,
      }) ?? missing(digest);
      return rememberBlob(catalog, digest, bytes);
    }
    function stream(digest: string, size: number | undefined, visit: ContentVisit, options?: VerifyContentOptions,
      checkLength?: (size: number) => void) {
      options?.signal?.throwIfAborted();
      const result = available(digest, size, false);
      if (result.kind === 'delta') {
        checkLength?.(result.delta.size);
        streamDelta(result.delta, visit, options);
      } else if (result.kind === 'loose') {
        checkLength?.(result.size);
        streamLoose(loosePath(digest), digest, result.size, visit, options);
      } else if (result.kind === 'git') {
        checkLength?.(result.source.size);
        streamGitBlob(result.source, visit, options);
        confirmGitSource(result.source);
      } else if (result.kind === 'blob') {
        checkLength?.(result.bytes.length);
        if (result.bytes.length) visit(result.bytes);
        options?.onBytes?.(result.bytes.length);
      } else {
        const size = result.source.byte_length;
        const bytes = readVerifiedRetainedSource(db, digest, size);
        if (bytes) {
          checkLength?.(size);
          visit(bytes);
          options?.onBytes?.(size);
        } else {
          // An eager writer may have atomically replaced the retained proof.
          const current = available(digest, size, false);
          checkLength?.(size);
          if (current.kind === 'blob') {
            visit(current.bytes);
            options?.onBytes?.(size);
          } else if (current.kind === 'loose') streamLoose(loosePath(digest), digest, size, visit, options);
          else return missing(digest);
        }
      }
      path.check();
      options?.signal?.throwIfAborted();
    }
    const reader: ContentReader = {
      locate(digest, size) {
        return db.transaction((): ContentLocation => {
          const delta = getDelta(digest, size);
          if (delta) return { size: delta.size, kind: 'delta', seal: delta.seal };
          const row = get(digest, size);
          if (!row) {
            const found = source(digest, size);
            return { ...found, size: found.kind === 'git' ? found.source.size : found.source.byte_length };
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
      stream,
      readRange(digest, size, offset, length, options) {
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
          throw new RangeError(`Invalid Conductor object range: ${digest}`);
        }
        let result!: Buffer;
        let position = 0;
        stream(digest, size, bytes => {
          const start = Math.max(position, offset), end = Math.min(position + bytes.length, offset + length);
          if (start < end) result.set(bytes.subarray(start - position, end - position), start - offset);
          position += bytes.length;
        }, options, actual => {
          if (offset > actual || length > actual - offset) throw new RangeError(`Conductor object range exceeds bounds: ${digest}`);
          result = Buffer.allocUnsafe(length);
        });
        return result;
      },
      verify(digest, size, options) { verify(digest, size, options); },
      hasDeltas() { return db.query('SELECT 1 FROM content_deltas LIMIT 1').get() !== null; },
      deltaSeal(digest, size) { return getDelta(digest, size)?.seal; },
      verifyDelta(digest, size, seal, options) {
        options?.signal?.throwIfAborted();
        const delta = getDelta(digest, size, seal);
        if (!delta) return false;
        streamDelta(delta, undefined, options);
        return true;
      },
      async verifyDeltaAsync(digest, size, seal, options) {
        options?.signal?.throwIfAborted();
        const delta = getDelta(digest, size, seal);
        if (!delta) return false;
        await streamDeltaAsync(delta, undefined, options);
        return true;
      },
      visitDependencies(digest, size, seal, visit) {
        const delta = getDelta(digest, size, seal)!;
        visit(delta.base);
        for (const range of delta.ranges) if (range.fragment !== undefined) {
          visit({ kind: 'fragment', digest: range.fragment, size: range.length });
        }
      },
    };
    function matchesGitPart(expected: ContentMetadata) {
      const proof = expected.kind === 'git' ? expected.source : expected.gitSource;
      return matchesGitBlobSource(db, expected.digest, expected.size, proof);
    }
    function retireGitPart(expected: ContentMetadata) {
      const proof = expected.kind === 'git' ? expected.source : expected.gitSource;
      if (proof && !removeGitBlobSource(db, proof)) {
        throw new Error(`The unreferenced Git blob source ${expected.digest} changed before collection.`);
      }
    }
    function retireSource(expected: Extract<ContentMetadata, { kind: 'retained' | 'git' }>): boolean {
      const { digest, size } = expected;
      if (db.query('SELECT 1 FROM content_deltas WHERE digest=?').get(digest) || get(digest, size) || !matchesGitPart(expected)) return false;
      if (expected.kind === 'git') {
        if (findRetainedSource(db, digest, size)) return false;
      } else if (digest !== expected.source.id || size !== expected.source.byte_length || !removeRetainedSource(db, expected.source)) return false;
      retireGitPart(expected);
      return true;
    }
    if (mode === 'batch') db.exec('PRAGMA busy_timeout = 0');
    return { db, path, reader, get, getDelta, exactGitBase, verify, available, read, streamDeltaAsync,
      confirmGitSource, matchesGitPart, retireGitPart, retireSource, close };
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

export async function withContentReaderAsync<T>(root: string, visit: (reader: ContentReader) => Promise<T>): Promise<T> {
  const { reader, path, close } = openCatalog(root, 'read');
  try {
    const result = await visit(reader);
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
  const { path, available, streamDeltaAsync, confirmGitSource, close } = openCatalog(root, 'read');
  let result: Exclude<AvailableContent, { kind: 'git' | 'delta' }>;
  try {
    const found = available(digest, size, options?.requireBlob ?? false);
    path.check();
    if (found.kind === 'delta') {
      const bytes = Buffer.allocUnsafe(found.delta.size);
      let offset = 0;
      await streamDeltaAsync(found.delta, chunk => { bytes.set(chunk, offset); offset += chunk.length; }, options);
      return bytes;
    }
    if (found.kind === 'git') {
      const bytes = await readGitBlobAsync(found.source, options?.signal);
      confirmGitSource(found.source);
      options?.signal?.throwIfAborted();
      return bytes;
    }
    result = found;
  } finally { close(); }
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
  const insert = db.query<never, [string, number, number, Buffer | null, string]>(
    `INSERT INTO content_objects(digest,size,full_kind,body)
     SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM content_deltas WHERE digest=?) ON CONFLICT(digest) DO NOTHING`);
  const tx = db.transaction((items: Iterable<CatalogCandidate>, budget: number): CatalogInsertResult => {
    let lost: Set<CatalogCandidate> | undefined;
    let rows = 0, bytes = 0;
    for (const item of items) {
      const weight = weightOf(item);
      if (rows >= batchRows || bytes + weight > budget) break;
      if (!insert.run(item.digest, item.size, item.bytes === null ? 0 : 1, item.bytes, item.digest).changes) (lost ??= new Set()).add(item);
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
  const { db, path, reader, getDelta, verify, close } = openCatalog(root, mode, protectMaterialization);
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
        reuse(key) {
          const delta = getDelta(key, size);
          if (!delta) return false;
          options?.assertAuthority?.();
          if (legacyLoose) throw new Error(`Legacy baseline requires a registered loose object: ${key}`);
          reader.verifyDelta(key, size, delta.seal, { signal, onBytes: observed?.verified });
          options?.assertAuthority?.();
          return true;
        },
      }, checkLoose);
      return typeof staged === 'string' ? staged : { digest: staged.object, size, bytes: null, loose: staged, since };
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
          if (!getDelta(loose!.object)) loose!.verifyExisting();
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
  observed?: ContentWriteObserver, options?: ContentBatchOptions): T {
  using protection = { [Symbol.dispose]: protectContentWriter(root) };
  const staging = createStaging(root, 'write', owner, observed, options);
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
      if (typeof item === 'string') return item;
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
  const { db, path, getDelta, verify, close } = openCatalog(root, 'write');
  try {
    if (getDelta(digest, size)) return verify(digest, size, undefined, true);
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
  const { db, path, verify, get, getDelta, close } = openCatalog(root, 'initialize');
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
        const delta = getDelta(digest);
        if (delta) { verify(digest, delta.size, undefined, true); continue; }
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
  const { db, path, getDelta, close } = openCatalog(root, 'read');
  try {
    const rows = db.transaction(() => {
      const cas = db.query<CatalogRow & { delta: number }, []>(`SELECT ${columns},0 AS delta FROM content_objects
        UNION ALL SELECT 0,digest,size,0,1 FROM content_deltas ORDER BY digest`).iterate();
      const retained = listRetainedSources(db);
      const git = listGitBlobSources(db);
      const result: ContentMetadata[] = [];
      let nextRetained = 0, nextGit = 0;
      function appendBefore(bound?: string) {
        for (;;) {
          const legacy = retained[nextRetained], source = git[nextGit];
          if (legacy && (!source || legacy.id <= source.digest) && (bound === undefined || legacy.id < bound)) {
            const row: ContentMetadata = { digest: legacy.id, size: legacy.byte_length, kind: 'retained', source: legacy };
            if (source?.digest === legacy.id) {
              if (source.size !== row.size) throw new Error(`Conflicting Conductor object size: ${row.digest}`);
              row.gitSource = source;
              nextGit++;
            }
            result.push(row);
            nextRetained++;
          } else if (source && (bound === undefined || source.digest < bound)) {
            result.push({ digest: source.digest, size: source.size, kind: 'git', source });
            nextGit++;
          } else break;
        }
      }
      for (const row of cas) {
        assertObjectKey(row.digest, row.size);
        appendBefore(row.digest);
        const source = git[nextGit];
        let object: ContentMetadata;
        if (row.delta) {
          const { digest, size, seal, base, descriptorBytes } = getDelta(row.digest, row.size)!;
          object = { digest, size, seal, base, descriptorBytes, kind: 'delta' };
        } else {
          checkRow(row, row.digest);
          object = { id: row.id, digest: row.digest, size: row.size, kind: row.kind === 1 ? 'blob' : 'loose' };
        }
        if (source?.digest === row.digest) {
          if (source.size !== row.size) throw new Error(`Conflicting Conductor object size: ${row.digest}`);
          object.gitSource = source;
          nextGit++;
        }
        result.push(object);
      }
      appendBefore();
      return result;
    }).deferred();
    path.check();
    return rows;
  } finally { close(); }
}

/** Collection must own the control-side exclusion and durably unlink loose content first. */
export function removeContentObjectRow(root: string, expected: ContentMetadata): boolean {
  const { db, path, reader, matchesGitPart, retireGitPart, retireSource, close } = openCatalog(root, 'write');
  try {
    assertObjectKey(expected.digest, expected.size);
    if (expected.kind === 'delta') throw new Error('A Conductor content delta requires batch retirement.');
    const version = db.query<{ data_version: number }, []>('PRAGMA data_version');
    const stamp = version.get()!.data_version;
    const predicate = 'id=? AND digest=? AND size=? AND full_kind=?';
    if (expected.kind === 'blob' && db.query(`SELECT 1 FROM content_objects WHERE ${predicate}`)
        .get(expected.id, expected.digest, expected.size, 1)) reader.verify(expected.digest, expected.size);
    if (expected.kind === 'retained' && !verifyRetainedSource(db, expected.digest, expected.size)) return false;
    const changed = db.transaction(() => {
      if (version.get()!.data_version !== stamp) return false;
      if (expected.kind === 'git' || expected.kind === 'retained') return retireSource(expected);
      if (!matchesGitPart(expected)) return false;
      const params = [expected.id, expected.digest, expected.size, expected.kind === 'blob' ? 1 : 0] as const;
      if (db.query(`DELETE FROM content_objects WHERE ${predicate}`).run(...params).changes !== 1) return false;
      retireGitPart(expected);
      return true;
    }).immediate();
    path.check();
    return changed;
  } finally { close(); }
}

function retirementBatch(db: Database) {
  if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='content_retirement'").get()) {
    return db.query<{ batch: string }, []>('SELECT batch FROM content_retirement WHERE id=1').get()?.batch;
  }
}

export function contentRetirementBatch(root: string): string | undefined {
  const { db, path, close } = openCatalog(root, 'read');
  try {
    const batch = retirementBatch(db);
    path.check();
    return batch;
  } finally { close(); }
}

/** Check all descriptors and exact Git grants before retiring a private ref. No content body I/O. */
export function assertDeltaSeals(root: string): void {
  const { db, path, getDelta, exactGitBase, close } = openCatalog(root, 'read');
  try {
    let rows = db.query<{ digest: string }, []>('SELECT digest FROM content_deltas ORDER BY digest LIMIT 128').all();
    const subsequent = db.query<{ digest: string }, [string]>('SELECT digest FROM content_deltas WHERE digest>? ORDER BY digest LIMIT 128');
    const checked = new Set<string>();
    while (rows.length) {
      for (const { digest } of rows) {
        const delta = getDelta(digest);
        if (!delta) return invalidDelta(digest, 'binding changed');
        const { base, seal, size } = delta;
        if (base.kind === 'git') {
          const binding = `${base.pin}:${base.commit}:${base.oid}:${base.digest}:${base.size}`;
          if (!checked.has(binding)) {
            exactGitBase(base, digest).validate();
            checked.add(binding);
          }
          getDelta(digest, size, seal);
        }
      }
      rows = subsequent.all(rows.at(-1)!.digest);
    }
    path.check();
  } finally { close(); }
}

/** One catalog transaction retires exact objects and records its replay identity. */
export function removeContentObjectRows(root: string, batch: string, expected: readonly ContentRetirement[],
  guard?: (apply: () => boolean) => boolean): boolean {
  const { db, path, reader, getDelta, matchesGitPart, retireGitPart, retireSource, close } = openCatalog(root, 'write');
  try {
    const version = db.query<{ data_version: number }, []>('PRAGMA data_version');
    const stamp = version.get()!.data_version;
    const find = db.query('SELECT 1 FROM content_objects WHERE id=? AND digest=? AND size=? AND full_kind=1');
    const retire = db.query('DELETE FROM content_objects WHERE id=? AND digest=? AND size=? AND full_kind=1');
    const retireDelta = db.query('DELETE FROM content_deltas WHERE digest=? AND size=? AND seal=?');
    if (retirementBatch(db) !== batch) for (const row of expected) {
      if (row.kind === 'delta') getDelta(row.digest, row.size, row.seal);
      else if (row.kind === 'blob' && find.get(row.id, row.digest, row.size)) reader.verify(row.digest, row.size);
      else if (row.kind === 'retained' && !verifyRetainedSource(db, row.digest, row.size)) {
        throw new Error(`The unreferenced retained source ${row.digest} changed before collection.`);
      }
    }
    const retireExact = db.transaction(() => {
      if (retirementBatch(db) === batch) return false;
      if (version.get()!.data_version !== stamp) throw new Error('The Conductor object catalog changed before collection.');
      db.exec('CREATE TABLE IF NOT EXISTS content_retirement (id INTEGER PRIMARY KEY CHECK(id=1), batch TEXT NOT NULL)');
      for (const row of expected) {
        if (row.kind === 'delta') {
          if (!matchesGitPart(row) || retireDelta.run(row.digest, row.size, row.seal).changes !== 1) {
            throw new Error(`The unreferenced content delta ${row.digest} changed before collection.`);
          }
          if (!('preserveGitSource' in row && row.preserveGitSource)) retireGitPart(row);
          continue;
        }
        if (row.kind === 'retained' || row.kind === 'git') {
          if (!retireSource(row)) {
            throw new Error(`The unreferenced ${row.kind} source ${row.digest} changed before collection.`);
          }
          continue;
        }
        if (row.kind !== 'blob' || !find.get(row.id, row.digest, row.size) || !matchesGitPart(row)) {
          throw new Error(`The unreferenced BLOB ${row.digest} changed before collection.`);
        }
        if (retire.run(row.id, row.digest, row.size).changes !== 1) {
          throw new Error(`The unreferenced BLOB ${row.digest} changed before catalogue retirement.`);
        }
        retireGitPart(row);
      }
      db.run('INSERT OR REPLACE INTO content_retirement VALUES (1,?)', [batch]);
      return true;
    });
    const apply = () => {
      path.check();
      const removed = retireExact.immediate();
      path.check();
      return removed;
    };
    return guard ? guard(apply) : apply();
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
