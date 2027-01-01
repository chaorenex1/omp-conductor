import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { identity, stat, type GitEntry, type GitRepository } from '../baseline/baseline-git.ts';
import { blobLimit, checkedContentPaths } from './content-object-files.ts';
import { assertObjectSchema } from './object-schema.ts';
import { registerRetainedSources, type RetainedSourceCandidate } from './retained-source-catalog.ts';
import { decodeRetainedLoose, InvalidRetainedLoose, retainedGitOid } from './retained-loose.ts';
import { protectContentWriter } from './workspace-object-maintenance.ts';

const minimumSavings = 256;
const maxProbes = 20_000;
const compressedBudget = 32 * 1024 * 1024;
const expandedBudget = 64 * 1024 * 1024;
const noFollow = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW;

function looseUnavailable(error: unknown) {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM' || code === 'ELOOP' || code === 'EBUSY';
}

function looseStat(path: string) {
  try { return stat(path); }
  catch (error) { if (!looseUnavailable(error)) throw error; }
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return b.isFile() && a.ino !== 0n && identity(a) === identity(b) && a.mode === b.mode && a.size === b.size &&
    a.nlink === b.nlink && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}

function readGitLoose(path: string, before: BigIntStats) {
  const fd = openSync(path, constants.O_RDONLY | noFollow | constants.O_NONBLOCK);
  try {
    if (!sameFile(before, fstatSync(fd, { bigint: true }))) return;
    const bytes = Buffer.allocUnsafe(Number(before.size));
    for (let read = 0; read < bytes.length;) {
      const n = readSync(fd, bytes, read, bytes.length - read, read);
      if (!n) return;
      read += n;
    }
    const after = stat(path);
    if (after && sameFile(before, after) && sameFile(before, fstatSync(fd, { bigint: true }))) return bytes;
  } finally { closeSync(fd); }
}

/** The caller supplies frozen HEAD/index-agreeing candidates. Worktree reuse still requires native digest and size equality. */
export async function retainGitLooseSourcesForCapture(root: string, repository: GitRepository, candidates: readonly GitEntry[], options: {
  signal?: AbortSignal; deadlineMs?: number; assertAuthority?: () => void; prepareCatalog: () => void;
}): Promise<Map<string, { object: string; size: number }>> {
  const result = new Map<string, { object: string; size: number }>();
  if (!candidates.length) return result;
  const objects = join(repository.commonDir, 'objects');
  const deadline = performance.now() + (options.deadlineMs ?? 3000);
  options.signal?.throwIfAborted();
  options.assertAuthority?.();
  const objectRoot = looseStat(objects);
  if (!objectRoot?.isDirectory() || !objectRoot.ino) return result;
  const objectRootId = identity(objectRoot);
  const seen = new Set<string>();
  const batch: RetainedSourceCandidate[] = [];
  let batchBytes = 0, compressedRead = 0, expanded = 0;
  let release: (() => void) | undefined;
  let db: Database | undefined;
  let checkCatalog: (() => unknown) | undefined;

  function flush() {
    if (!batch.length) return;
    options.signal?.throwIfAborted();
    options.assertAuthority?.();
    if (!db) {
      // Unqualified captures do not leave the unpublished first-catalog fast path.
      release = protectContentWriter(root, undefined, undefined, options.assertAuthority);
      options.prepareCatalog();
      const paths = checkedContentPaths(root);
      paths.check();
      db = new Database(paths.file, { readwrite: true, strict: true });
      db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=8192');
      if (db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode !== 'wal') {
        throw new Error(`Conductor object catalog is not in WAL mode: ${paths.file}`);
      }
      paths.check();
      assertObjectSchema(db, root);
      checkCatalog = paths.check;
    }
    checkCatalog!();
    const retained = registerRetainedSources(db, batch);
    checkCatalog!();
    for (const source of batch) if (retained.has(source.id)) {
      result.set(source.object_id, { object: source.id, size: source.byte_length });
    }
    batch.length = 0;
    batchBytes = 0;
  }

  try {
    for (const entry of candidates) {
      const { oid, mode } = entry;
      if (seen.size >= maxProbes || compressedRead >= compressedBudget || expanded >= expandedBudget || performance.now() >= deadline) break;
      if ((mode !== 0o100644 && mode !== 0o100755) || !retainedGitOid(repository.objectFormat, oid) || seen.has(oid)) continue;
      seen.add(oid);
      if (seen.size === 1 || seen.size % 128 === 0) {
        if (seen.size !== 1) await Bun.sleep(0);
        options.signal?.throwIfAborted();
        options.assertAuthority?.();
        const current = looseStat(objects);
        if (!current?.isDirectory() || identity(current) !== objectRootId) break;
      }
      const parent = join(objects, oid.slice(0, 2));
      const file = join(parent, oid.slice(2));
      try {
        const dir = stat(parent);
        if (!dir?.isDirectory() || !dir.ino) continue;
        const before = stat(file);
        if (!before?.isFile() || !before.ino || before.size <= 0n || before.size > BigInt(blobLimit - minimumSavings)) continue;
        const cost = Number(before.size);
        if (cost > compressedBudget - compressedRead) break;
        compressedRead += cost;
        const compressed = readGitLoose(file, before);
        if (!compressed) continue;
        const after = stat(parent);
        if (!after?.isDirectory() || identity(after) !== identity(dir)) continue;
        const verified = decodeRetainedLoose(compressed, repository.objectFormat, oid);
        expanded += verified.bytes.length;
        if (verified.bytes.length - cost < minimumSavings) continue;
        batch.push({ id: verified.digest, byte_length: verified.bytes.length, object_format: repository.objectFormat, object_id: oid,
          snapshot_id: createHash('sha256').update(compressed).digest('hex'), compressed_bytes: compressed });
        batchBytes += cost;
      } catch (error) {
        // Loose Git storage is only a qualification hint. Packed, inaccessible or
        // concurrently repacked objects still go through the trusted capture path.
        if (error instanceof InvalidRetainedLoose) expanded += blobLimit; // Malformed streams can still consume inflate work.
        else if (!looseUnavailable(error)) throw error;
      }
      if (batch.length >= 256 || batchBytes >= 1024 * 1024) flush();
    }
    flush();
    return result;
  } finally {
    try { db?.close(); }
    finally { release?.(); }
  }
}
