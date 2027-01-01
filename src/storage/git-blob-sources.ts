import { Database } from 'bun:sqlite';
import { createHash, type Hash } from 'node:crypto';
import { readdirSync, realpathSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { directoryIdentity, fold, identity, stat, type GitEntry, type GitRepository } from '../baseline/baseline-git.ts';
import { boundedGitBatch, streamGitBatch, streamGitBatchSync, type GitBatchVisit } from './content-object-git-batch.ts';
import { assertObjectKey, blobLimit, checkedContentPaths, type ContentWindowVisit, type VerifyContentOptions } from './content-object-files.ts';
import { assertObjectSchema } from './object-schema.ts';

const table = 'git_blob_sources';
const columns = 'digest,size,oid,object_format,common_dir,common_identity';
const batchLimit = 4096;
const bufferedLimit = 1024 * 1024;
const headerLimit = 128;
const identityPattern = process.platform === 'win32' ? /^\d+:\d+$/ : /^\d+:\d+:-?\d+$/;

type GitLocation = Pick<GitBlobSource, 'object_format' | 'common_dir' | 'common_identity'>;
export type GitBlobSource = {
  digest: string; size: number; oid: string; object_format: GitRepository['objectFormat'];
  common_dir: string; common_identity: string;
};
type VerifiedGitBlobSource = GitBlobSource & { verification: string };
type GitSourceImage = { oid: string | null; object: string | null; size: number };
type GitRequest = { oid: string; size?: number; digest?: string };
type CaptureControl = { signal?: AbortSignal; assertAuthority?: () => void; onBytes?: (count: number) => void };
type BatchOptions = { read?: true; headersOnly?: true; onBytes?: (count: number) => void;
  visit?: ContentWindowVisit; onBlob?: (oid: string, digest: string, size: number) => void };

function hasSchema(db: Database) {
  return db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) !== null;
}

function validOid(format: GitBlobSource['object_format'], oid: unknown): oid is string {
  return typeof oid === 'string' && oid.length === (format === 'sha256' ? 64 : 40) && !/[^0-9a-f]/.test(oid);
}

function checkSource(source: GitBlobSource, digest: string, size?: number): GitBlobSource {
  assertObjectKey(digest, size);
  if (source.digest !== digest || !Number.isSafeInteger(source.size) || source.size < 0 ||
      (size !== undefined && source.size !== size) || (source.object_format !== 'sha1' && source.object_format !== 'sha256') ||
      !validOid(source.object_format, source.oid) || typeof source.common_dir !== 'string' || !isAbsolute(source.common_dir) ||
      source.common_dir.includes('\0') || typeof source.common_identity !== 'string' ||
      /[^0-9:-]/.test(source.common_identity) || !identityPattern.test(source.common_identity)) {
    throw new Error(`Corrupt Conductor Git blob source metadata: ${digest}`);
  }
  return source;
}

// Recorded after hashing Git bytes, not derived from a catalog row on lookup.
function sourceVerification(rootIdentity: string, source: GitBlobSource) {
  return createHash('sha256').update(JSON.stringify(['git-blob-source-v1', rootIdentity, source.digest, source.size,
    source.oid, source.object_format, source.common_dir, source.common_identity])).digest('hex');
}

function checkVerification(rootIdentity: string, row: VerifiedGitBlobSource) {
  if (row.verification !== sourceVerification(rootIdentity, row)) {
    throw new Error(`Corrupt Conductor Git blob source binding: ${row.digest}`);
  }
}

export function findGitBlobSource(db: Database, rootIdentity: string, digest: string, size?: number): GitBlobSource | undefined {
  if (!hasSchema(db)) return;
  const row = db.query<VerifiedGitBlobSource, [string]>(`SELECT ${columns},verification FROM ${table} WHERE digest=?`).get(digest);
  if (!row) return;
  checkSource(row, digest, size);
  checkVerification(rootIdentity, row);
  const { verification: _, ...source } = row;
  return source;
}

export function listGitBlobSources(db: Database): GitBlobSource[] {
  if (!hasSchema(db)) return [];
  return db.query<GitBlobSource, []>(`SELECT ${columns} FROM ${table} ORDER BY digest`).all()
    .map(row => checkSource(row, row.digest));
}

export function sameGitBlobSource(a: GitBlobSource | undefined, b: GitBlobSource | undefined): boolean {
  return a === b || !!a && !!b && a.digest === b.digest && a.size === b.size && a.oid === b.oid &&
    a.object_format === b.object_format && a.common_dir === b.common_dir && a.common_identity === b.common_identity;
}

/** Collection can retire an orphaned or damaged source without consulting Git or trusting its proof. */
export function matchesGitBlobSource(db: Database, digest: string, size: number, expected: GitBlobSource | undefined): boolean {
  if (!hasSchema(db)) return expected === undefined;
  const row = db.query<GitBlobSource, [string]>(`SELECT ${columns} FROM ${table} WHERE digest=?`).get(digest);
  return sameGitBlobSource(row ? checkSource(row, digest, size) : undefined, expected);
}

export function removeGitBlobSource(db: Database, source: GitBlobSource): boolean {
  return db.run(`DELETE FROM ${table} WHERE digest=? AND size=? AND oid=? AND object_format=? AND common_dir=? AND common_identity=?`,
    [source.digest, source.size, source.oid, source.object_format, source.common_dir, source.common_identity]).changes === 1;
}

function location(repository: GitRepository): GitLocation {
  return { common_dir: repository.commonDir, common_identity: repository.commonIdentity, object_format: repository.objectFormat };
}

function sameStorageVersion(left: BigIntStats | undefined, right: BigIntStats | undefined): boolean {
  return left === right || !!left && !!right && identity(left) === identity(right) && left.size === right.size &&
    left.mode === right.mode && left.nlink === right.nlink && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function bindGitObjects({ common_dir: common, common_identity: expected }: GitLocation, requests: readonly GitRequest[],
  stableStorage: boolean) {
  const objects = join(common, 'objects');
  const pack = join(objects, 'pack');
  function commonIdentity() {
    if (fold(realpathSync(common)) !== fold(common) || directoryIdentity(common) !== expected) {
      throw new Error(`The Git common directory identity changed: ${common}`);
    }
  }
  commonIdentity();
  const objectsIdentity = directoryIdentity(objects);
  const prefixes = new Set<string>();
  for (const { oid } of requests) prefixes.add(oid.slice(0, 2));
  // Git can have consumed an object before the last caller window runs. Prove that its
  // storage still exists after that callback, not just that the delivered bytes matched.
  const versions = stableStorage ? new Map<string, BigIntStats | undefined>() : undefined;
  let bound = false;
  function check() {
    let seen = 0;
    function version(path: string, current: BigIntStats | undefined) {
      if (!versions) return;
      if (bound) {
        if (!versions.has(path) || !sameStorageVersion(versions.get(path), current)) {
          throw new Error(`The Git object storage changed during read: ${path}`);
        }
      } else versions.set(path, current);
      seen++;
    }
    function packs(directory: string, info: BigIntStats | undefined) {
      version(directory, info);
      if (!info) return;
      if (!info.isDirectory() || !info.ino) throw new Error(`Unsafe Git pack directory: ${directory}`);
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) throw new Error(`Unsafe Git pack directory: ${directory}`);
        if (!versions) continue;
        const path = join(directory, entry.name);
        const file = stat(path);
        if (!file || file.isSymbolicLink()) throw new Error(`Unsafe or changed Git pack entry: ${path}`);
        if (directory === pack && entry.name === 'multi-pack-index.d') packs(path, file);
        else version(path, file);
      }
    }
    commonIdentity();
    if (directoryIdentity(objects) !== objectsIdentity) throw new Error(`The Git object directory changed: ${objects}`);
    const info = join(objects, 'info');
    const infoStat = stat(info);
    if (infoStat && (!infoStat.isDirectory() || !infoStat.ino)) throw new Error(`Unsafe Git object info directory: ${info}`);
    if (stat(join(info, 'alternates')) || stat(join(info, 'http-alternates'))) {
      throw new Error(`Git object alternates cannot protect Conductor baseline content: ${objects}`);
    }
    packs(pack, stat(pack));
    const present = new Set<string>();
    for (const prefix of prefixes) {
      const dir = join(objects, prefix);
      const folder = stat(dir);
      if (!folder) continue;
      if (!folder.isDirectory() || !folder.ino) throw new Error(`Unsafe Git loose object directory: ${dir}`);
      present.add(prefix);
    }
    for (const { oid } of requests) {
      const prefix = oid.slice(0, 2);
      const hasPrefix = present.has(prefix);
      if (!hasPrefix && !versions) continue;
      const path = join(objects, prefix, oid.slice(2));
      const entry = hasPrefix ? stat(path) : undefined;
      if (entry && !entry.isFile()) throw new Error(`Unsafe Git loose object: ${path}`);
      version(path, entry);
    }
    if (versions && bound && seen !== versions.size) throw new Error(`The Git object storage changed during read: ${objects}`);
    bound = !!versions;
  }
  check();
  return check;
}

function batchVerifier(location: GitLocation, requests: readonly GitRequest[], options?: BatchOptions, signal?: AbortSignal) {
  const header = Buffer.allocUnsafe(headerLimit);
  let output: Buffer | undefined;
  let index = 0, headerBytes = 0, remaining: number | undefined, size = 0;
  let raw: Hash, git: Hash;
  const request = () => requests[index];
  function nextHeader() {
    const match = /^([0-9a-f]+) blob (0|[1-9][0-9]*)$/.exec(header.toString('latin1', 0, headerBytes));
    const expected = request();
    size = Number(match?.[2]);
    if (!expected || !match || match[0].length !== headerBytes || match[1] !== expected.oid || !Number.isSafeInteger(size) ||
        (expected.size !== undefined && expected.size !== size)) {
      throw new Error(`Invalid or missing Git blob ${expected?.oid ?? '(unexpected output)'}`);
    }
    headerBytes = 0;
    if (options?.headersOnly) { index++; return; }
    if (options?.read) output = Buffer.allocUnsafeSlow(size);
    remaining = size;
    raw = createHash('sha256');
    git = createHash(location.object_format).update(`blob ${size}\0`);
  }
  const visit: GitBatchVisit = chunk => {
    for (let offset = 0; offset < chunk.length;) {
      if (!request()) throw new Error('Unexpected bytes after the Git blob batch.');
      if (remaining === undefined) {
        const end = chunk.indexOf(10, offset);
        const length = (end < 0 ? chunk.length : end) - offset;
        if (length + headerBytes >= header.length) throw new Error(`Invalid Git blob header for ${request()!.oid}`);
        chunk.copy(header, headerBytes, offset, offset + length);
        headerBytes += length;
        if (end < 0) return;
        offset = end + 1;
        nextHeader();
      } else if (remaining) {
        const part = chunk.subarray(offset, offset + Math.min(remaining, chunk.length - offset, blobLimit));
        raw.update(part);
        git.update(part);
        if (output) part.copy(output, size - remaining);
        options?.onBytes?.(part.length);
        signal?.throwIfAborted();
        options?.visit?.(part, size - remaining);
        signal?.throwIfAborted();
        offset += part.length;
        remaining -= part.length;
      } else {
        const expected = request()!;
        const digest = raw.digest('hex');
        if (chunk[offset++] !== 10 || git.digest('hex') !== expected.oid ||
            (expected.digest !== undefined && digest !== expected.digest)) {
          throw new Error(`Corrupt Git blob ${expected.oid}${expected.digest ? ` for Conductor object ${expected.digest}` : ''}`);
        }
        options?.onBlob?.(expected.oid, digest, size);
        index++;
        remaining = undefined;
      }
    }
  };
  return { visit, finish() {
    if (index !== requests.length) throw new Error(`Incomplete Git blob ${request()!.oid}`);
    return output;
  } };
}

function sourceError(location: GitLocation, request: GitRequest, error: unknown): never {
  throw new Error(`Cannot read Conductor Git blob source ${request.oid}${request.digest ? ` (${request.digest})` : ''} ` +
    `from ${location.common_dir}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
}

function verifyBatch(location: GitLocation, requests: readonly GitRequest[], signal?: AbortSignal, options?: BatchOptions) {
  const headerOnly = options?.headersOnly === true;
  signal?.throwIfAborted();
  try {
    const check = bindGitObjects(location, requests, !!options?.visit);
    const verifier = batchVerifier(location, requests, options, signal);
    const command = { cwd: location.common_dir, oids: requests.map(({ oid }) => oid), check: headerOnly };
    let maxPacket = 0;
    if (!options?.visit && !signal) {
      for (const request of requests) maxPacket += headerOnly ? headerLimit : (request.size ?? Infinity) + headerLimit;
    }
    if (maxPacket && maxPacket <= bufferedLimit) verifier.visit(boundedGitBatch(command, maxPacket));
    else streamGitBatchSync(command, verifier.visit, signal);
    signal?.throwIfAborted();
    const output = verifier.finish();
    check();
    return output;
  } catch (error) {
    signal?.throwIfAborted();
    return sourceError(location, requests[0]!, error);
  }
}

export function verifyGitBlob(source: GitBlobSource, options?: VerifyContentOptions): void {
  verifyBatch(source, [source], options?.signal);
  options?.onBytes?.(source.size);
  options?.signal?.throwIfAborted();
}

export function readGitBlob(source: GitBlobSource): Buffer {
  return verifyBatch(source, [source], undefined, { read: true })!;
}

async function verifyBatchAsync(source: GitBlobSource, signal: AbortSignal | undefined, options: BatchOptions) {
  signal?.throwIfAborted();
  try {
    const requests = [source];
    const check = bindGitObjects(source, requests, !!options.visit);
    const verifier = batchVerifier(source, requests, options, signal);
    await streamGitBatch({ cwd: source.common_dir, oids: [source.oid] }, verifier.visit, signal);
    signal?.throwIfAborted();
    const bytes = verifier.finish();
    check();
    return bytes;
  } catch (error) {
    signal?.throwIfAborted();
    return sourceError(source, source, error);
  }
}

export async function readGitBlobAsync(source: GitBlobSource, signal?: AbortSignal): Promise<Buffer> {
  return (await verifyBatchAsync(source, signal, { read: true }))!;
}

/** Stream the supplied Git binding, never a lookup by content digest or a CAS substitute. */
export function streamGitBlob(source: GitBlobSource, visit: ContentWindowVisit, options?: VerifyContentOptions): void {
  options?.signal?.throwIfAborted();
  checkSource(source, source.digest);
  verifyBatch(source, [source], options?.signal, { visit, onBytes: options?.onBytes });
}

export async function streamGitBlobAsync(source: GitBlobSource, visit: ContentWindowVisit,
  options?: VerifyContentOptions): Promise<void> {
  options?.signal?.throwIfAborted();
  checkSource(source, source.digest);
  await verifyBatchAsync(source, options?.signal, { visit, onBytes: options?.onBytes });
}

function openSourceCatalog(root: string, write: boolean) {
  const paths = checkedContentPaths(root);
  paths.check();
  const db = new Database(paths.file, { strict: true, ...(write ? { readwrite: true } : { readonly: true }) });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    assertObjectSchema(db, root);
    if (write) db.exec('PRAGMA synchronous=FULL');
    if (db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode !== 'wal') {
      throw new Error(`Conductor object catalog is not in WAL mode: ${paths.file}`);
    }
    paths.check();
    return { db, check: paths.check, rootIdentity: paths.rootIdentity };
  } catch (error) { db.close(); throw error; }
}

/** The caller holds writer exclusion and a private ref protecting this enumerated commit. */
export function captureGitSources(root: string, repository: GitRepository, entries: readonly GitEntry[], control?: CaptureControl):
  Map<string, { object: string; size: number }> {
  const result = new Map<string, { object: string; size: number }>();
  function assertAuthority() { control?.signal?.throwIfAborted(); control?.assertAuthority?.(); }
  assertAuthority();
  if (!entries.length) return result;
  const repositoryLocation = location(repository);
  const oids = new Set<string>();
  for (const { oid } of entries) {
    if (!validOid(repository.objectFormat, oid)) throw new Error(`Invalid Git baseline blob OID: ${oid}`);
    oids.add(oid);
  }
  const { db, check, rootIdentity } = openSourceCatalog(root, true);
  try {
    const byOid = db.query<VerifiedGitBlobSource, [string, string, string, string]>(`SELECT ${columns},verification FROM ${table}
      WHERE common_dir=? AND common_identity=? AND object_format=? AND oid=?`);
    const conflictingSize = db.query<{ size: number }, [string, number, string, number]>(`
      SELECT size FROM content_objects WHERE digest=? AND size<>?
      UNION ALL SELECT size FROM content_deltas WHERE digest=? AND size<>?`);
    const insert = db.query(`INSERT INTO ${table} (${columns},verification) VALUES(?,?,?,?,?,?,?) ON CONFLICT(digest) DO NOTHING`);
    const store = db.transaction((sources: readonly GitBlobSource[]) => {
      for (const source of sources) {
        if (conflictingSize.get(source.digest, source.size, source.digest, source.size)) {
          throw new Error(`Conflicting Conductor object size: ${source.digest}`);
        }
        if (!insert.run(source.digest, source.size, source.oid, source.object_format, source.common_dir, source.common_identity,
          sourceVerification(rootIdentity, source)).changes &&
            !sameGitBlobSource(findGitBlobSource(db, rootIdentity, source.digest, source.size), source)) {
          throw new Error(`Conflicting Conductor Git blob source: ${source.digest}`);
        }
      }
    });
    const verified: GitBlobSource[] = [];
    const missing: GitRequest[] = [];
    function flush() {
      assertAuthority();
      check();
      if (verified.length) {
        // Reuse a previously hashed mapping, but still require Git to report a blob of the same size.
        verifyBatch(repositoryLocation, verified, control?.signal, { headersOnly: true });
        for (const { oid, digest, size } of verified) result.set(oid, { object: digest, size });
        verified.length = 0;
      }
      if (missing.length) {
        const sources: GitBlobSource[] = [];
        verifyBatch(repositoryLocation, missing, control?.signal, {
          onBytes: control?.onBytes,
          onBlob(oid, digest, size) { sources.push({ oid, digest, size, ...repositoryLocation }); },
        });
        assertAuthority();
        check();
        store.immediate(sources);
        for (const { oid, digest, size } of sources) result.set(oid, { object: digest, size });
        missing.length = 0;
      }
    }
    for (const oid of oids) {
      const source = byOid.get(repository.commonDir, repository.commonIdentity, repository.objectFormat, oid);
      if (source) {
        checkSource(source, source.digest);
        checkVerification(rootIdentity, source);
        verified.push(source);
      } else missing.push({ oid });
      if (verified.length + missing.length >= batchLimit) flush();
    }
    if (verified.length || missing.length) flush();
    assertAuthority();
    check();
    return result;
  } finally { db.close(); }
}

/** Validate the accepted commit's source bindings and their raw Git bytes without touching CAS. */
export function verifyGitSources(root: string, repository: GitRepository, entries: readonly GitSourceImage[], signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (!entries.length) return;
  const repositoryLocation = location(repository);
  const { db, check, rootIdentity } = openSourceCatalog(root, false);
  try {
    const query = db.query<VerifiedGitBlobSource, [string]>(`SELECT ${columns},verification FROM ${table} WHERE digest=?`);
    const seen = new Map<string, GitBlobSource>();
    const sources: GitBlobSource[] = [];
    for (const { oid, object, size } of entries) {
      signal?.throwIfAborted();
      if (!validOid(repository.objectFormat, oid) || object === null) throw new Error(`Invalid Git baseline blob identity: ${oid}`);
      assertObjectKey(object, size);
      let source = seen.get(object);
      if (!source) {
        const row = query.get(object);
        if (row) {
          source = checkSource(row, object, size);
          checkVerification(rootIdentity, row);
        }
      }
      if (!source || source.oid !== oid || source.size !== size || source.common_dir !== repository.commonDir ||
          source.common_identity !== repository.commonIdentity || source.object_format !== repository.objectFormat) {
        throw new Error(`Missing or unexpected Conductor Git blob source ${oid} (${object})`);
      }
      if (seen.has(object)) continue;
      seen.set(object, source);
      sources.push(source);
      if (sources.length >= batchLimit) { verifyBatch(repositoryLocation, sources, signal); sources.length = 0; }
    }
    if (sources.length) verifyBatch(repositoryLocation, sources, signal);
    check();
  } finally { db.close(); }
}
