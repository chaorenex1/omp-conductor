import { dlopen, ptr } from 'bun:ffi';
import { Database } from 'bun:sqlite';
import { existsSync, lstatSync, readFileSync, readdirSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { contentDigest } from '../content-interoperability-fixture.ts';
import { control } from './git-baseline.ts';

type CatalogObject = { digest: string; size: number; kind: number; body: number | null };
export type GitSource = { digest: string; size: number; oid: string; object_format: string; common_dir: string; common_identity: string };
type Artifact = { path: string; bytes: number; allocated: number | null };

export function stateDb(root: string, readonly = true) {
  return new Database(join(control(root), 'state.db'), { readonly, create: false, strict: true });
}

function has(db: Database, table: string) {
  return !!db.query('SELECT 1 FROM sqlite_schema WHERE type=\'table\' AND name=?').get(table);
}

function size(path: string) { return lstatSync(path, { throwIfNoEntry: false })?.size ?? 0; }

function sqliteUsage(db: Database, path: string) {
  const number = (pragma: string) => Number(db.query(pragma).values()[0]![0]);
  const pageSize = number('PRAGMA page_size');
  const pages = number('PRAGMA page_count');
  const freePages = number('PRAGMA freelist_count');
  return { pageSize, pages, freePages, usedBytes: (pages - freePages) * pageSize, fileBytes: size(path), walBytes: size(`${path}-wal`) };
}

export function objectInventory(root: string) {
  const path = join(control(root), 'objects.db');
  if (!existsSync(path)) return { cas: [] as CatalogObject[], sources: [] as GitSource[], retained: [] as { digest: string; bytes: number }[], pages: null };
  using db = new Database(path, { readonly: true, strict: true });
  return {
    cas: has(db, 'content_objects') ? db.query<CatalogObject, []>(
      'SELECT digest, size, full_kind AS kind, length(body) AS body FROM content_objects ORDER BY digest').all() : [],
    sources: has(db, 'git_blob_sources') ? db.query<GitSource, []>(
      'SELECT digest, size, oid, object_format, common_dir, common_identity FROM git_blob_sources ORDER BY digest').all() : [],
    retained: has(db, 'retained_content_sources') ? db.query<{ digest: string; bytes: number }, []>(
      'SELECT id AS digest, length(compressed_bytes) AS bytes FROM retained_content_sources ORDER BY id').all() : [],
    pages: sqliteUsage(db, path),
  };
}

export function artifacts(root: string, excluded: ReadonlySet<string> = new Set()): Artifact[] {
  if (excluded.has(root) || !existsSync(root)) return [];
  const kernel = process.platform === 'win32' ? dlopen('kernel32.dll', {
    CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'u64' },
    GetFileInformationByHandleEx: { args: ['u64', 'i32', 'ptr', 'u32'], returns: 'bool' },
    CloseHandle: { args: ['u64'], returns: 'bool' },
  }) : undefined;
  const standardInfo = kernel ? Buffer.alloc(24) : undefined;
  function allocated(path: string, entry: Stats): number | null {
    if (!kernel || !standardInfo) return entry.blocks >= 0 ? Number(entry.blocks) * 512 : null;
    if (!entry.isFile()) return null;
    // FILE_READ_ATTRIBUTES, all sharing, OPEN_EXISTING, no following reparse points.
    const handle = kernel.symbols.CreateFileW(ptr(Buffer.from(`${path}\0`, 'utf16le')), 0x80, 7, null, 3, 0x00200000, null);
    if (handle === 0xffffffffffffffffn) return null;
    try {
      // FileStandardInfo.AllocationSize is independent of EndOfFile.
      return kernel.symbols.GetFileInformationByHandleEx(handle, 1, ptr(standardInfo), standardInfo.byteLength)
        ? Number(standardInfo.readBigUInt64LE(0)) : null;
    } finally { kernel.symbols.CloseHandle(handle); }
  }
  const files: Artifact[] = [];
  function walk(dir: string, leaf: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (excluded.has(full)) continue;
      const path = leaf ? `${leaf}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, path);
      else {
        const stat = lstatSync(full);
        files.push({ path, bytes: stat.size, allocated: allocated(full, stat) });
      }
    }
  }
  try { walk(root, ''); return files; }
  finally { kernel?.close(); }
}

export function compactArtifacts(files: readonly Artifact[]) {
  return { files: files.length, bytes: files.reduce((n, file) => n + file.bytes, 0),
    allocated: files.some(file => file.allocated === null) ? null : files.reduce((n, file) => n + file.allocated!, 0) };
}

export function assertNoSentinel(root: string, files: readonly Artifact[], needles: readonly Buffer[]) {
  for (const { path } of files) {
    const full = join(root, path);
    if (!lstatSync(full).isFile()) continue;
    const body = readFileSync(full);
    if (needles.some(needle => body.includes(needle))) throw new Error(`Found source bytes in persisted artifact ${path}.`);
  }
}

export function growth(root: string, marker: RegExp) {
  using db = stateDb(root);
  const payloads = db.query<{ goal_id: string; payload: string }, []>(
    'SELECT goal_id, payload FROM workspace_baseline_payloads ORDER BY goal_id').all();
  const manifests = db.query<{ id: string; payload: string }, []>('SELECT id, payload FROM workspace_git_manifests ORDER BY id').all();
  const occurrences = (body: string | Uint8Array) => (typeof body === 'string' ? body : Buffer.from(body).toString()).match(marker)?.length ?? 0;
  const pages = has(db, 'workspace_merkle_pages') ? db.query<{ digest: string; body: Uint8Array }, []>(
    'SELECT digest, body FROM workspace_merkle_pages ORDER BY digest').all().map(({ digest, body }) => ({
      digest, bytes: body.byteLength, paths: occurrences(body),
    })) : [];
  const rows = (table: string) => has(db, table) ? db.query<{ path: string }, []>(`SELECT path FROM ${table}`).all() : [];
  const versions = rows('workspace_version_entries');
  const snapshots = rows('workspace_version_snapshot_entries');
  const mappings = has(db, 'workspace_version_roots') ? db.query<{ goal_id: string; revision: string; mapping: string; seal: string }, []>(
    'SELECT goal_id, revision, mapping, seal FROM workspace_version_roots ORDER BY goal_id,revision').all() : [];
  const { cas, sources, pages: objectsDb } = objectInventory(root);
  return {
    manifests: manifests.map(({ id, payload }) => ({ id, bytes: Buffer.byteLength(payload), paths: occurrences(payload) })),
    bindings: payloads.map(({ goal_id, payload }) => ({ goal: goal_id,
      ...JSON.parse(payload).gitBaseline as { manifest: string; overlay?: { object: string; size: number } },
      bytes: Buffer.byteLength(payload), paths: occurrences(payload) })),
    mappings, versions: { roots: mappings.length, rows: versions.length, snapshotRows: snapshots.length,
      unchangedRows: [...versions, ...snapshots].reduce((n, { path }) => n + occurrences(path), 0) },
    pages, cas, sources: sources.length, stateDb: sqliteUsage(db, join(control(root), 'state.db')), objectsDb,
  };
}

export function addedPages(before: { pages: { digest: string }[] }, after: { pages: { digest: string; bytes: number; paths: number }[] }) {
  const prior = new Set(before.pages.map(page => page.digest));
  const extra = after.pages.filter(page => !prior.has(page.digest));
  return { pages: extra.length, bytes: extra.reduce((n, page) => n + page.bytes, 0), paths: extra.reduce((n, page) => n + page.paths, 0) };
}

export function newlyStored(root: string, before: readonly Artifact[], after: readonly Artifact[]) {
  const prior = new Map(before.map(row => [row.path, row.bytes]));
  return after.filter(row => prior.get(row.path) !== row.bytes).map(row => ({ ...row,
    sha256: lstatSync(join(root, row.path)).isFile() ? contentDigest(readFileSync(join(root, row.path))) : null,
  }));
}
