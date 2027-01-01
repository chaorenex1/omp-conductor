import { Database } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';

export const contentBoundary = 256 * 1024;
export const contentCatalogPath = (root: string) => join(root, '.omp', 'conductor', 'objects.db');
export const looseContentPath = (root: string, digest: string) => join(dirname(contentCatalogPath(root)), 'objects', digest);
export const contentDigest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export const contentWalBytes = (root: string) => statSync(`${contentCatalogPath(root)}-wal`, { throwIfNoEntry: false })?.size ?? 0;

export function contentFixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-content-')));
  return { root, [Symbol.dispose]() { rmSync(root, { recursive: true, force: true }); } };
}

export function contentCatalog(root: string) {
  return new Database(contentCatalogPath(root), { create: false, strict: true });
}

export function contentRow(db: Database, digest: string) {
  return db.query<{ id: number; digest: string; size: number; kind: number; bodyType: string; bodySize: number | null }, [string]>(`
    SELECT id, digest, size, full_kind AS kind, typeof(body) AS bodyType, length(body) AS bodySize FROM content_objects WHERE digest = ?`).get(digest);
}

export function catalogCheckpoint(db: Database, mode: 'PASSIVE' | 'TRUNCATE') {
  return db.query<{ busy: number; log: number; checkpointed: number }, []>(`PRAGMA wal_checkpoint(${mode})`).get()!;
}

export function contentBytes(size: number, seed: number) {
  const bytes = Buffer.allocUnsafe(size);
  // Deterministic, position-sensitive data makes a misplaced range observable.
  let state = seed | 0;
  for (let i = 0; i < size; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[i] = state & 0xff;
  }
  return bytes;
}

export function compareRange(fd: number, expected: Buffer, offset: number, length: number) {
  const scratch = Buffer.alloc(length, 0xa5);
  const count = readSync(fd, scratch, 0, length, offset);
  const wanted = expected.subarray(offset, offset + length);
  assert.equal(count, wanted.length, `read length at ${offset} + ${length}`);
  assert(scratch.subarray(0, count).equals(wanted), `wrong mounted bytes at ${offset} + ${length}`);
  assert(scratch.subarray(count).every(byte => byte === 0xa5), `EOF wrote outside returned bytes at ${offset} + ${length}`);
  return count;
}

export function contentBaseline(root: string, files: ReadonlyMap<string, Buffer>, source: 'legacy' | 'git' = 'legacy') {
  git(root, ['init', '-q', '--initial-branch=fixture', '--template=']).check();
  git(root, ['config', 'core.autocrlf', 'false']).check();
  for (const [name, bytes] of files) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  git(root, ['add', '--force', '.']).check();
  git(root, ['-c', 'user.name=Content Test', '-c', 'user.email=content@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture']).check();
  return prepareBaseline(root, source === 'legacy' ? { legacyCapture: true } : undefined);
}
