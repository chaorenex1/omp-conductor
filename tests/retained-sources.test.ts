import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';
import { git, headEntries, inspectRepository } from '../src/baseline/baseline-git.ts';
import { contributionObjects, describeDelta } from '../src/collaboration/contribution-replay.ts';
import { blobLimit, initializeContentObjects, listContentObjects, readContent, readContentAsync, removeContentObjectRows,
  verifyContent, withContentReader, writeContent } from '../src/storage/content-objects.ts';
import { upgradeExistingControl } from '../src/storage/control-db.ts';
import { captureGitSources, verifyGitSources } from '../src/storage/git-blob-sources.ts';
import { retainGitLooseSourcesForCapture } from '../src/storage/retained-sources.ts';
import { storageReadCacheStats } from '../src/storage/storage-read-cache.ts';
import { collectWorkspaceObjects } from '../src/storage/workspace-collection.ts';
import { contentWriterTable, protectContentWriter } from '../src/storage/workspace-object-maintenance.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { prepareStartupBaseline } from '../src/tools/project.ts';
import { mountWorkspace } from '../src/workspace/workspace.ts';
import { compareRange, contentBaseline, contentBytes, contentCatalogPath, looseContentPath } from './content-interoperability-fixture.ts';
import { posixP2 } from './p2-recovery-fixture.ts';
import { countRows, databasePath, gitState, inspectSqlite } from './scan-background-fixture.ts';

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const looseGitPath = (root: string, oid: string) => join(root, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
const fileMode = 0o100644;

async function fixture(run: (root: string) => void | Promise<void>) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omp-retained-input-')));
  try { await run(root); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

function retained(db: Database, id: string) {
  return db.query(`SELECT byte_length,kind,snapshot_id,object_format,object_id,byte_semantics,compressed_bytes
    FROM retained_content_sources WHERE id=?`).get(id);
}

function cas(db: Database, id: string) {
  return db.query('SELECT size,full_kind AS kind,body FROM content_objects WHERE digest=?').get(id);
}

function expectCas(db: Database, bytes: Buffer) {
  const id = digest(bytes);
  expect(cas(db, id)).toEqual({ size: bytes.length, kind: 1, body: new Uint8Array(bytes) });
  expect(retained(db, id)).toBeNull();
}

type Proof = { id: string; size: number; oid: string; snapshot: string; format: 'sha1' | 'sha256'; compressed: Buffer };

function proof(bytes: Buffer, format: Proof['format'] = 'sha1'): Proof {
  const raw = Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]);
  const compressed = deflateSync(raw);
  return { id: digest(bytes), size: bytes.length, oid: createHash(format).update(raw).digest('hex'),
    snapshot: digest(compressed), format, compressed };
}

function insert(db: Database, { id, size, oid, snapshot, format, compressed }: Proof) {
  db.run(`INSERT INTO retained_content_sources
    (id,byte_length,kind,snapshot_id,object_format,object_id,byte_semantics,compressed_bytes)
    VALUES (?,?,'git-loose',?,?,?,'git-blob-raw',?)`, [id, size, snapshot, format, oid, compressed]);
}

function initGit(root: string) {
  git(root, ['init', '-q', '--object-format=sha1', '--initial-branch=main', '--template=']).check();
  git(root, ['config', 'core.autocrlf', 'false']).check();
}

function commit(root: string, label: string) {
  git(root, ['-c', 'user.name=Retained Input Fixture', '-c', 'user.email=retained@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', label]).check();
}

function openCatalog(root: string) {
  initializeContentObjects(root);
  return new Database(contentCatalogPath(root), { readwrite: true, strict: true });
}

test('startup takes packed and loose raw Git sources without mirroring mutable worktree inputs', () => fixture(async root => {
  initGit(root);
  const put = (path: string, bytes: Buffer | string) => writeFileSync(join(root, path), bytes);
  const packed = Buffer.alloc(4096, 'p');
  put('packed.bin', packed);
  git(root, ['add', 'packed.bin']).check();
  commit(root, 'packed blob');
  const packedOid = git(root, ['rev-parse', 'HEAD:packed.bin']).text();
  git(root, ['repack', '-ad']).check();
  git(root, ['prune-packed']).check();
  expect(existsSync(looseGitPath(root, packedOid))).toBeFalse();

  const clean = Buffer.alloc(8192, 'a'), dirtyHead = Buffer.alloc(4096, 'd'), dirty = Buffer.alloc(4096, 'D');
  const stagedHead = Buffer.alloc(4096, 's'), stagedIndex = Buffer.alloc(4096, 'i'), stagedDisk = Buffer.alloc(4096, 'w');
  const duplicateUntracked = Buffer.alloc(4096, 'u'), duplicateIgnored = Buffer.alloc(4096, 'x');
  const lf = Buffer.from('normalized carriages\n'.repeat(256)), crlf = Buffer.from(lf.toString().replaceAll('\n', '\r\n'));
  const filtered = Buffer.from('the clean filter sees these worktree bytes\n'.repeat(128));
  const filteredBlob = Buffer.from(`${proof(filtered).oid}\n`);
  const tiny = Buffer.from('less than the minimum savings');
  const large = Buffer.alloc(blobLimit + 1, 'L');
  const dependency = Buffer.from('dependency image\n'.repeat(256));
  git(root, ['config', 'filter.fixture.clean', 'git hash-object --stdin']).check();
  git(root, ['config', 'filter.fixture.required', 'true']).check();
  put('.gitattributes', '*.crlf text eol=crlf\n*.filtered filter=fixture\n');
  put('.gitignore', '/ignored.bin\n/node_modules/\n');
  for (const [path, bytes] of Object.entries({ 'clean.bin': clean, 'dirty.bin': dirtyHead, 'staged.bin': stagedHead,
    'tracked-untracked.bin': duplicateUntracked, 'tracked-ignored.bin': duplicateIgnored, 'normalized.crlf': crlf,
    'transformed.filtered': filtered, 'tiny.txt': tiny, 'large.bin': large })) put(path, bytes);
  git(root, ['add', '--all']).check();
  commit(root, 'loose blobs');
  const cleanOid = git(root, ['rev-parse', 'HEAD:clean.bin']).text();
  expect(existsSync(looseGitPath(root, cleanOid))).toBeTrue();
  put('dirty.bin', dirty); // Same length as the Git blob is not proof of equal bytes.
  put('staged.bin', stagedIndex);
  git(root, ['add', 'staged.bin']).check();
  put('staged.bin', stagedDisk);
  put('untracked.bin', duplicateUntracked);
  const untracked = Buffer.from('unique untracked sentinel');
  put('untracked-unique.bin', untracked);
  put('ignored.bin', duplicateIgnored);
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  put('node_modules/module.js', dependency);
  const before = gitState(root);

  const store = openWorkspaceStore(root);
  using close = { [Symbol.dispose]: () => store.close() };
  store.start('Read original Git bytes without copying the mutable working tree');
  const lease = store.claimCoordinator('retained-source-capture');
  try { await prepareStartupBaseline({ root, store, lease }); }
  finally { store.releaseCoordinator(lease); }
  expect(gitState(root)).toEqual(before);
  const baseline = store.baseline();
  const work = new Map(baseline.entries.map(entry => [entry.path, entry.object]));
  for (const [path, bytes] of Object.entries({ 'clean.bin': clean, 'dirty.bin': dirtyHead, 'staged.bin': stagedHead,
    'normalized.crlf': lf, 'transformed.filtered': filteredBlob, 'tiny.txt': tiny, 'large.bin': large, 'packed.bin': packed })) {
    const id = digest(bytes);
    expect(work.get(path)).toBe(id);
    expect(readContent(root, id, bytes.length)).toEqual(bytes);
  }
  for (const path of ['untracked.bin', 'untracked-unique.bin', 'ignored.bin', 'node_modules/module.js']) expect(work.has(path)).toBeFalse();
  expect(readFileSync(join(root, 'dirty.bin'))).toEqual(dirty);
  expect(readFileSync(join(root, 'staged.bin'))).toEqual(stagedDisk);
  expect(readFileSync(join(root, 'normalized.crlf'))).toEqual(crlf);
  using db = new Database(contentCatalogPath(root), { readonly: true, strict: true });
  expect(db.query('SELECT count(*) AS n FROM content_objects').get()).toEqual({ n: 0 });
  expect(db.query('SELECT count(*) AS n FROM retained_content_sources').get()).toEqual({ n: 0 });
  expect(db.query('SELECT oid FROM git_blob_sources WHERE digest=?').get(digest(clean))).toEqual({ oid: cleanOid });
  expect(db.query('SELECT oid FROM git_blob_sources WHERE digest=?').get(digest(untracked))).toBeNull();
  expect(readdirSync(join(root, '.omp', 'conductor', 'objects')).filter(name => /^[0-9a-f]{64}$/.test(name))).toEqual([]);
}), 15_000);

test('upgraded native-only catalogs verify large, packed, empty and SHA-256 Git blobs without mirroring bodies', () => fixture(async root => {
  git(root, ['init', '-q', '--object-format=sha256', '--initial-branch=main', '--template=']).check();
  git(root, ['config', 'core.autocrlf', 'false']).check();
  const large = contentBytes(1024 * 1024 + 37, 840), empty = Buffer.alloc(0);
  const inputs: Record<string, Buffer> = { 'a.bin': large, 'duplicate.bin': large, 'z.bin': empty };
  for (const [path, bytes] of Object.entries(inputs)) writeFileSync(join(root, path), bytes);
  git(root, ['add', '--all']).check();
  commit(root, 'deduplicated binary inputs');
  git(root, ['repack', '-ad']).check();
  git(root, ['prune-packed']).check();
  const state = inspectRepository(root);
  expect(state.kind).toBe('existing');
  const repository = state.repository!;
  const entries = headEntries(repository, git(root, ['rev-parse', 'HEAD^{tree}']).text());
  // The predecessor's native-only bootstrap had a full-object table but no source tables.
  mkdirSync(join(root, '.omp', 'conductor', 'objects'), { recursive: true });
  {
    using oldState = new Database(databasePath(root));
    oldState.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE goals(id INTEGER PRIMARY KEY, format INTEGER NOT NULL, snapshot TEXT NOT NULL);
      CREATE UNIQUE INDEX goals_team ON goals(json_extract(snapshot,'$.board.workspace.goalId')) WHERE json_valid(snapshot);`);
    using oldCatalog = new Database(contentCatalogPath(root));
    oldCatalog.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE content_objects(id INTEGER PRIMARY KEY, digest TEXT NOT NULL UNIQUE, size INTEGER NOT NULL,
        kind INTEGER NOT NULL, body BLOB, CHECK(size>=0 AND ((kind=0 AND body IS NULL) OR
          (kind=1 AND typeof(body)='blob' AND length(body)=size))));`);
  }
  upgradeExistingControl(root);
  using db = openCatalog(root);
  using writer = { [Symbol.dispose]: protectContentWriter(root) };
  const controller = new AbortController();
  expect(() => captureGitSources(root, repository, entries, {
    signal: controller.signal, onBytes: () => controller.abort(),
  })).toThrow(expect.objectContaining({ name: 'AbortError' }));
  expect(listContentObjects(root)).toEqual([]);
  let observed = 0;
  const control = { onBytes: (count: number) => { observed += count; } };
  const first = captureGitSources(root, repository, entries, control);
  expect(observed).toBe(large.length);
  observed = 0;
  expect(captureGitSources(root, repository, entries, control)).toEqual(first);
  expect(observed).toBe(0);
  verifyGitSources(root, repository, entries.map(entry => ({ ...entry, ...first.get(entry.oid)! })));
  expect(first.size).toBe(2);
  for (const { path, oid } of entries) {
    const bytes = inputs[path]!;
    const id = digest(bytes);
    const size = bytes.length;
    expect(first.get(oid)).toEqual({ object: id, size });
    expect(oid).toBe(proof(bytes, 'sha256').oid);
    expect(withContentReader(root, reader => reader.locate(id, size))).toMatchObject({ kind: 'git', size });
    const read = readContent(root, id, size);
    expect(read.equals(bytes)).toBeTrue();
    read.fill(0xff);
    expect((await readContentAsync(root, id, size)).equals(bytes)).toBeTrue();
    let verified = -1;
    verifyContent(root, id, size, { onBytes: count => { verified = count; } });
    expect(verified).toBe(size);
    expect(cas(db, id)).toBeNull();
    expect(retained(db, id)).toBeNull();
    expect(existsSync(looseContentPath(root, id))).toBeFalse();
  }
}), 9_000);

test('Git capture rejects a damaged active catalog without restoring a missing source table', () => fixture(root => {
  initGit(root);
  writeFileSync(join(root, 'source'), 'Git source to capture');
  git(root, ['add', 'source']).check();
  commit(root, 'Git source');
  const repository = inspectRepository(root).repository!;
  const entries = headEntries(repository, git(root, ['rev-parse', 'HEAD^{tree}']).text());
  using db = openCatalog(root);
  using writer = { [Symbol.dispose]: protectContentWriter(root) };
  db.exec('DROP TABLE git_blob_sources');
  expect(() => captureGitSources(root, repository, entries)).toThrow(/object catalog schema: git_blob_sources/i);
  expect(db.query("SELECT name FROM sqlite_schema WHERE name='git_blob_sources'").get()).toBeNull();
}));

test('Git source reads fail closed on malformed bindings or bytes and collect exact rows with legacy CAS', () => fixture(async root => {
  initGit(root);
  const bytes = Buffer.from('exact immutable bytes\\n'.repeat(200));
  const other = Buffer.from('wrong immutable bytes\\n'.repeat(200));
  const id = digest(bytes);
  writeFileSync(join(root, 'source'), bytes);
  writeFileSync(join(root, 'other'), other);
  git(root, ['add', '--all']).check();
  commit(root, 'ordered source fixtures');
  const { repository } = inspectRepository(root);
  const entries = headEntries(repository!, git(root, ['rev-parse', 'HEAD^{tree}']).text());
  const { oid } = entries.find(entry => entry.path === 'source')!;
  const otherOid = entries.find(entry => entry.path === 'other')!.oid;
  using db = openCatalog(root);
  const release = protectContentWriter(root);
  try { captureGitSources(root, repository!, entries); }
  finally { release(); }

  git(root, ['update-ref', `refs/replace/${oid}`, otherOid]).check();
  const injected = process.env.GIT_OBJECT_DIRECTORY;
  process.env.GIT_OBJECT_DIRECTORY = join(root, 'decoy-objects');
  try { expect(readContent(root, id, bytes.length)).toEqual(bytes); }
  finally {
    if (injected === undefined) delete process.env.GIT_OBJECT_DIRECTORY;
    else process.env.GIT_OBJECT_DIRECTORY = injected;
  }

  // A same-size valid object from the same database is not the accepted raw digest.
  const updateOid = db.query('UPDATE git_blob_sources SET oid=? WHERE digest=?');
  updateOid.run('0'.repeat(40), digest(other));
  updateOid.run(otherOid, id);
  await expect(readContentAsync(root, id, bytes.length)).rejects.toThrow(/corrupt.*Git blob source binding/i);
  updateOid.run(oid, id);
  updateOid.run(otherOid, digest(other));

  const loose = looseGitPath(root, oid);
  const backup = `${loose}.fixture`;
  renameSync(loose, backup);
  try {
    writeFileSync(loose, readFileSync(looseGitPath(root, otherOid)));
    expect(() => verifyContent(root, id, bytes.length)).toThrow(/corrupt git blob/i);
  } finally { rmSync(loose); renameSync(backup, loose); }
  const aborter = new AbortController();
  const cancelled = readContentAsync(root, id, bytes.length, { signal: aborter.signal });
  aborter.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });

  const common = repository!.commonDir;
  const original = `${common}-fixture`;
  renameSync(common, original);
  try {
    mkdirSync(common);
    expect(() => readContent(root, id, bytes.length)).toThrow(/Git common directory identity changed/);
  } finally { rmSync(common, { recursive: true, force: true }); renameSync(original, common); }

  rmSync(loose);
  expect(() => readContent(root, id, bytes.length)).toThrow(/missing Git blob/);
  const legacy = proof(bytes);
  insert(db, legacy);
  expect(listContentObjects(root).find(row => row.digest === id)).toMatchObject({ kind: 'retained', gitSource: { oid } });
  expect(readContent(root, id, bytes.length)).toEqual(bytes); // Legacy is independently recoverable.
  expectCas(db, bytes);
  const candidates = listContentObjects(root);
  expect(candidates.find(row => row.digest === id)).toMatchObject({ kind: 'blob', gitSource: { oid } });
  db.run('UPDATE git_blob_sources SET common_identity=? WHERE digest=?', [process.platform === 'win32' ? '1:1' : '1:1:1', id]);
  expect(() => removeContentObjectRows(root, 'stale', candidates)).toThrow(/changed before collection/);
  expect(cas(db, id)).not.toBeNull();
  expect(removeContentObjectRows(root, 'exact', listContentObjects(root))).toBeTrue();
  expect(listContentObjects(root)).toEqual([]);
  expect(existsSync(looseGitPath(root, otherOid))).toBeTrue();
}));

test('Git source capture rejects a reused mapping redirected to a same-size CAS object', () => fixture(root => {
  initGit(root);
  const source = Buffer.from('original source');
  const substitution = Buffer.from('unrelated bytes');
  const id = digest(source);
  writeFileSync(join(root, 'source'), source);
  git(root, ['add', 'source']).check();
  commit(root, 'original source');
  const { repository } = inspectRepository(root);
  using db = openCatalog(root);
  let entries = headEntries(repository!, git(root, ['rev-parse', 'HEAD^{tree}']).text());
  using writer = { [Symbol.dispose]: protectContentWriter(root) };
  captureGitSources(root, repository!, entries);
  const substitute = writeContent(root, substitution);
  expect(cas(db, substitute)).toMatchObject({ size: source.length });
  db.run('UPDATE git_blob_sources SET digest=? WHERE digest=?', [substitute, id]);

  writeFileSync(join(root, 'new-file'), 'next commit');
  git(root, ['add', 'new-file']).check();
  commit(root, 'reuse original OID');
  entries = headEntries(repository!, git(root, ['rev-parse', 'HEAD^{tree}']).text());
  expect(() => captureGitSources(root, repository!, entries)).toThrow(/corrupt.*Git blob source binding/i);
  expect(readContent(root, substitute, source.length)).toEqual(substitution);
}));

test('Git-only readers reject a replacement repository containing the exact accepted blob', () => fixture(async root => {
  initGit(root);
  const bytes = Buffer.from('exact accepted Git blob');
  const id = digest(bytes);
  writeFileSync(join(root, 'source'), bytes);
  git(root, ['add', 'source']).check();
  commit(root, 'original repository');
  const { repository } = inspectRepository(root);
  const entries = headEntries(repository!, git(root, ['rev-parse', 'HEAD^{tree}']).text());
  using db = openCatalog(root);
  using writer = { [Symbol.dispose]: protectContentWriter(root) };
  captureGitSources(root, repository!, entries);

  const otherRoot = join(root, 'other-repository');
  mkdirSync(otherRoot);
  initGit(otherRoot);
  writeFileSync(join(otherRoot, 'source'), bytes);
  git(otherRoot, ['add', 'source']).check();
  commit(otherRoot, 'replacement repository');
  expect(git(otherRoot, ['rev-parse', 'HEAD:source']).text()).toBe(entries[0]!.oid);
  const other = inspectRepository(otherRoot).repository!;
  rmSync(looseGitPath(root, entries[0]!.oid));
  db.run('UPDATE git_blob_sources SET common_dir=?,common_identity=? WHERE digest=?', [other.commonDir, other.commonIdentity, id]);

  expect(() => withContentReader(root, reader => reader.locate(id, bytes.length))).toThrow(/Git blob source binding/);
  expect(() => readContent(root, id, bytes.length)).toThrow(/Git blob source binding/);
  expect(() => verifyContent(root, id, bytes.length)).toThrow(/Git blob source binding/);
  await expect(readContentAsync(root, id, bytes.length)).rejects.toThrow(/Git blob source binding/);

  using otherDb = openCatalog(otherRoot);
  using otherWriter = { [Symbol.dispose]: protectContentWriter(otherRoot) };
  captureGitSources(otherRoot, other, entries);
  const otherVerification = otherDb.query<{ verification: string }, [string]>(
    'SELECT verification FROM git_blob_sources WHERE digest=?').get(id)!.verification;
  db.run('UPDATE git_blob_sources SET verification=? WHERE digest=?', [otherVerification, id]);
  expect(() => readContent(root, id, bytes.length)).toThrow(/Git blob source binding/);
}));

test('many tiny Git blobs do not consume the expansion budget of a later compressible blob', () => fixture(async root => {
  initGit(root);
  for (let i = 0; i < 257; i++) writeFileSync(join(root, `${String(i).padStart(3, '0')}.txt`), `tiny-${i}`);
  const bytes = Buffer.alloc(4096, 'z');
  writeFileSync(join(root, 'z.txt'), bytes);
  git(root, ['add', '--all']).check();
  commit(root, 'tiny inputs before one economical Git blob');
  const { repository } = inspectRepository(root);
  const candidates = headEntries(repository!, git(root, ['rev-parse', 'HEAD^{tree}']).text());
  expect(candidates.at(-1)?.path).toBe('z.txt');
  const proofByOid = await retainGitLooseSourcesForCapture(root, repository!, candidates, {
    deadlineMs: 10_000, prepareCatalog: () => initializeContentObjects(root),
  });
  const id = digest(bytes);
  expect([...proofByOid]).toEqual([[candidates.at(-1)!.oid, { object: id, size: bytes.length }]]);
  using db = new Database(contentCatalogPath(root), { readonly: true, strict: true });
  expect(cas(db, id)).toBeNull();
  expect(retained(db, id)).not.toBeNull();
  expect(readContent(root, id, bytes.length)).toEqual(bytes);
  expectCas(db, bytes);
}), 15_000);

test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' || !(posixP2 || (process.platform === 'win32' && process.arch === 'x64')))(
  'a mounted provider reads retained ranges across groups and publishes the same CAS object to Bun', () => fixture(async root => {
    const path = 'mount.txt', bytes = Buffer.from('historical ranges live here\n'.repeat(512));
    const baseline = contentBaseline(root, new Map([[path, bytes]]));
    using db = openCatalog(root);
    const source = proof(bytes, 'sha256');
    expect(db.run('DELETE FROM content_objects WHERE digest=?', [source.id]).changes).toBe(1);
    insert(db, source);
    writeFileSync(join(root, path), Buffer.alloc(bytes.length, 'z'));
    const workspace = await mountWorkspace(baseline, 1);
    try {
      const a = await workspace.openView('retained-reader-a', 1), b = await workspace.openView('retained-reader-b', 1);
      const cold = await workspace.stats!();
      expect(cas(db, source.id)).toBeNull();
      const fd = openSync(join(a.cwd, path), 'r');
      try { compareRange(fd, bytes, 4093, 31); }
      finally { closeSync(fd); }
      expectCas(db, bytes);
      const warm = await workspace.stats!();
      expect(warm.retainedObjectLoads).toBe(cold.retainedObjectLoads + 1);
      expect(warm.validatedObjects).toBe(cold.validatedObjects + 1);
      expect(warm.validatedObjectBytes).toBe(cold.validatedObjectBytes + bytes.length);
      expect(readFileSync(join(b.cwd, path))).toEqual(bytes);
      expect(readContent(root, source.id, source.size)).toEqual(bytes);
      const shared = await workspace.stats!();
      expect(shared.retainedObjectLoads).toBe(warm.retainedObjectLoads);
      expect(shared.validatedObjects).toBe(warm.validatedObjects);
    } finally { await workspace.close(); }
  }), 15_000);

test('retained readers reject wrong length, snapshot, Git OID and raw bytes without poisoning the CAS', () => fixture(root => {
  using db = openCatalog(root);
  const bytes = Buffer.alloc(4096, 'm'), other = proof(Buffer.alloc(bytes.length, 'n'));
  const valid = proof(bytes);
  const trailing = Buffer.concat([valid.compressed, Buffer.from([0])]);
  for (const invalid of [
    { ...valid, snapshot: other.snapshot },
    { ...valid, oid: other.oid },
    { ...other, id: valid.id },
    { ...valid, compressed: trailing, snapshot: digest(trailing) },
  ]) {
    insert(db, invalid);
    expect(() => withContentReader(root, reader => reader.verify(valid.id, valid.size))).toThrow(valid.id);
    expect(() => readContent(root, valid.id, valid.size)).toThrow(valid.id);
    expect(cas(db, valid.id)).toBeNull();
    expect(retained(db, valid.id)).not.toBeNull();
    db.run('DELETE FROM retained_content_sources WHERE id=?', [valid.id]);
  }
  insert(db, valid);
  expect(() => readContent(root, valid.id, valid.size + 1)).toThrow(valid.id);
  expect(cas(db, valid.id)).toBeNull();
  expect(readContent(root, valid.id, valid.size)).toEqual(bytes);
  expectCas(db, bytes);
}));

test('replay and cached BLOB reads materialize exact bytes, isolate mutable returns, and reject an edited or missing CAS winner', () => fixture(root => {
  using db = openCatalog(root);
  // Unique unchanged lines let replay prove the alignment without spending its budget on repeated lines.
  const tail = '\n' + Array.from({ length: 512 }, (_, i) => `Line ${i}: This content is unchanged.\n`).join('');
  const before = Buffer.from(`a${tail}`), after = Buffer.from(`b${tail}`);
  const seed = proof(before, 'sha256');
  insert(db, seed);
  const path = 'message.txt';
  const input = { path, mode: fileMode, size: before.length, object: seed.id };
  const output = { ...input, object: writeContent(root, after) };
  expect(describeDelta({ path, before: input, after: output }, contributionObjects(root)).spans).toEqual([
    { start: 0, end: 1, outputStart: 0, outputEnd: 1 },
  ]);
  expectCas(db, before);

  withContentReader(root, reader => {
    reader.readBlob(seed.id, seed.size).fill(0);
    expect(reader.read(seed.id, seed.size)).toEqual(before);
    // Simulate independently damaged storage with both rows present. A valid retained proof cannot hide a bad CAS winner.
    insert(db, seed);
    db.run('UPDATE content_objects SET body=? WHERE digest=?', [Buffer.alloc(seed.size, 'z'), seed.id]);
    expect(() => reader.readBlob(seed.id, seed.size)).toThrow(/corrupt.*digest/i);
    db.run('DELETE FROM retained_content_sources WHERE id=?', [seed.id]);
    db.run('DELETE FROM content_objects WHERE digest=?', [seed.id]);
    expect(() => reader.read(seed.id, seed.size)).toThrow(/missing.*catalog entry/i);
  });
}));

test('public sync and async reads share only verified immutable BLOB bytes across calls', () => fixture(async root => {
  using db = openCatalog(root);
  const bytes = Buffer.from('materialized content shared across readers\n'.repeat(128));
  const source = proof(bytes);
  const { id, size } = source;
  insert(db, source);

  const materialized = await readContentAsync(root, id, size, { requireBlob: true });
  expect(materialized).toEqual(bytes);
  expectCas(db, bytes);
  const hits = storageReadCacheStats().objects.hits;

  materialized.fill(0x11);
  const sync = readContent(root, id, size);
  expect(sync).toEqual(bytes);
  expect(storageReadCacheStats().objects.hits).toBe(hits + 1);
  sync.fill(0x22);
  const async = await readContentAsync(root, id, size);
  expect(async).toEqual(bytes);
  expect(storageReadCacheStats().objects.hits).toBe(hits + 2);
  async.fill(0x33);
  expect(readContent(root, id, size)).toEqual(bytes);
  expect(storageReadCacheStats().objects.hits).toBe(hits + 3);

  expect(db.run('UPDATE content_objects SET body=? WHERE digest=?', [Buffer.alloc(size, 'x'), id]).changes).toBe(1);
  expect(() => readContent(root, id, size)).toThrow(/corrupt.*digest/i);
  await expect(readContentAsync(root, id, size, { requireBlob: true })).rejects.toThrow(/corrupt.*digest/i);
  expect(db.run('UPDATE content_objects SET body=? WHERE digest=?', [bytes, id]).changes).toBe(1);
  expect(await readContentAsync(root, id, size)).toEqual(bytes);
  expect(readContent(root, id, size)).toEqual(bytes);
  expect(db.run('DELETE FROM content_objects WHERE digest=?', [id]).changes).toBe(1);
  await expect(readContentAsync(root, id, size)).rejects.toThrow(/missing.*catalog entry/i);
  expect(() => readContent(root, id, size)).toThrow(/missing.*catalog entry/i);
}));

function writers(root: string) {
  return inspectSqlite(root, db => countRows(db, contentWriterTable));
}

async function untilWriters(root: string, expected: number) {
  const deadline = AbortSignal.timeout(2000);
  while (writers(root) !== expected) {
    deadline.throwIfAborted();
    await yieldTurn(); // Observe an on-disk ownership record while the object transaction is blocked.
  }
}

test.skipIf(!['linux', 'darwin'].includes(process.platform) && !(process.platform === 'win32' && process.arch === 'x64'))(
  'uncontended reads pin a source; contended reads survive collection without restoring the orphan', () => fixture(async root => {
    const baseline = contentBaseline(root, new Map([['anchor.txt', Buffer.from('archived baseline')]]));
    const store = openWorkspaceStore(root);
    using close = { [Symbol.dispose]: () => store.close() };
    store.start('Archive with an unreachable retained source');
    const lease = store.claimCoordinator('retained-collection-race');
    try {
      store.setBaseline(baseline, lease);
      store.mutate(board => { board.closed = true; }, lease);
    } finally { store.releaseCoordinator(lease); }

    using db = openCatalog(root);
    const bytes = Buffer.alloc(4096, 'g'), source = proof(bytes);
    insert(db, source);
    const preview = collectWorkspaceObjects(store);
    expect(preview.byKind.retained.candidates).toBe(1);
    const pending = readContentAsync(root, source.id, source.size);
    try {
      // This is deliberately synchronous: yielding first gives a late writer registration a chance to hide the race.
      expect(() => collectWorkspaceObjects(store, preview.approval)).toThrow(/object writer has not stopped/i);
      expect(retained(db, source.id)).not.toBeNull();
    } finally { await Promise.allSettled([pending]); }
    expect(await pending).toEqual(bytes);
    expectCas(db, bytes);
    expect(writers(root)).toBe(0);

    const orphan = Buffer.alloc(4096, 'o'), unpinned = proof(orphan);
    insert(db, unpinned);
    const competing = collectWorkspaceObjects(store);
    expect(competing.byKind).toMatchObject({ blob: { candidates: 1 }, retained: { candidates: 1 } });

    using control = new Database(databasePath(root), { readwrite: true, strict: true });
    control.exec('BEGIN IMMEDIATE');
    const waiting = readContentAsync(root, unpinned.id, unpinned.size, { requireBlob: true });
    try {
      control.exec('ROLLBACK');
      // Collect on the same turn, before the reader can retry admission.
      expect(collectWorkspaceObjects(store, competing.approval).collected).toBe(2);
      expect(retained(db, unpinned.id)).toBeNull();
      expect(cas(db, unpinned.id)).toBeNull();
    } finally { await Promise.allSettled([waiting]); }
    expect(await waiting).toEqual(orphan);
    expect(retained(db, unpinned.id)).toBeNull();
    expect(cas(db, unpinned.id)).toBeNull();
    expect(() => readContent(root, unpinned.id, unpinned.size)).toThrow(/missing.*catalog entry/i);
    expect(writers(root)).toBe(0);
  }));

test('aborts promptly while state.db is locked without registering a writer or publishing an object', () => fixture(async root => {
  const store = openWorkspaceStore(root);
  using close = { [Symbol.dispose]: () => store.close() };
  store.start('Hold the control writer lock while materialization waits for admission');
  using db = openCatalog(root);
  const bytes = Buffer.alloc(4096, 'k'), source = proof(bytes);
  insert(db, source);
  using control = new Database(databasePath(root), { readwrite: true, strict: true });
  control.exec('BEGIN IMMEDIATE');
  const started = performance.now();
  // Exercise actual event-loop responsiveness while SQLite is busy, not just an already-aborted signal.
  const signal = AbortSignal.timeout(40);
  try {
    const error = await readContentAsync(root, source.id, source.size, { signal }).catch(error => error);
    expect(error).toBe(signal.reason);
    expect(error).toMatchObject({ name: 'TimeoutError' });
    expect(performance.now() - started).toBeLessThan(2_500);
    expect(writers(root)).toBe(0);
    expect(cas(db, source.id)).toBeNull();
    expect(retained(db, source.id)).not.toBeNull();
  } finally { control.exec('ROLLBACK'); }
  expect(await readContentAsync(root, source.id, source.size)).toEqual(bytes);
  expectCas(db, bytes);
  expect(writers(root)).toBe(0);
}), 10_000);

test('concurrent retained reads share one writer, cancel individually, and return isolated bytes', () => fixture(async root => {
  const store = openWorkspaceStore(root);
  using close = { [Symbol.dispose]: () => store.close() };
  store.start('Observe retained-content writer exclusions');
  protectContentWriter(root)();
  using control = new Database(databasePath(root), { readwrite: true, strict: true });
  control.exec(`CREATE TABLE test_writer_admissions (token TEXT PRIMARY KEY);
    CREATE TRIGGER test_log_writer_admission AFTER INSERT ON ${contentWriterTable}
      BEGIN INSERT INTO test_writer_admissions VALUES (NEW.token); END;`);
  using db = openCatalog(root);
  const bytes = Buffer.alloc(32 * 1024, 'a'), retainedProof = proof(bytes);
  const { id, size } = retainedProof;
  insert(db, retainedProof);
  const controller = new AbortController();
  const reason = new Error('subscriber cancelled');
  db.exec('BEGIN IMMEDIATE');
  const survivor = readContentAsync(root, id, size);
  const cancelled = readContentAsync(root, id, size, { signal: controller.signal }).catch(error => error);
  const peer = readContentAsync(root, id, size, { requireBlob: true });
  const settled = Promise.allSettled([survivor, cancelled, peer]);
  try {
    await untilWriters(root, 1);
    controller.abort(reason);
    expect(await cancelled).toBe(reason);
    expect(writers(root)).toBe(1);
    expect(cas(db, id)).toBeNull();
    expect(retained(db, id)).not.toBeNull();
  } finally {
    db.exec('ROLLBACK');
    await settled;
  }
  const [first, second] = await Promise.all([survivor, peer]);
  expect(first).toEqual(bytes);
  first.fill(0);
  expect(second).toEqual(bytes);
  expectCas(db, bytes);
  expect(countRows(control, 'test_writer_admissions')).toBe(1);
  expect(writers(root)).toBe(0);
}));

test('last-subscriber cancellation and source revocation never publish CAS; a corrupt racing winner stays authoritative', () => fixture(async root => {
  const store = openWorkspaceStore(root);
  using close = { [Symbol.dispose]: () => store.close() };
  store.start('Observe cancellation and competing retained-content reads');
  using db = openCatalog(root);
  const bytes = Buffer.alloc(4096, 'b'), retainedProof = proof(bytes);
  const { id, size } = retainedProof;
  insert(db, retainedProof);
  const controller = new AbortController();
  const reason = new Error('last subscriber cancelled');

  db.exec('BEGIN IMMEDIATE');
  const interrupted = readContentAsync(root, id, size, { signal: controller.signal }).catch(error => error);
  try {
    await untilWriters(root, 1);
    controller.abort(reason);
    expect(await interrupted).toBe(reason);
    await untilWriters(root, 0);
    expect(cas(db, id)).toBeNull();
    expect(retained(db, id)).not.toBeNull();
  } finally { controller.abort(); db.exec('ROLLBACK'); await interrupted; }

  for (const competing of ['revoked', 'changed-proof', 'corrupt-winner'] as const) {
    db.exec('BEGIN IMMEDIATE');
    const pending = readContentAsync(root, id, size).catch(error => error);
    let committed = false;
    try {
      await untilWriters(root, 1);
      if (competing === 'revoked') db.run('DELETE FROM retained_content_sources WHERE id=?', [id]);
      else if (competing === 'changed-proof') db.run('UPDATE retained_content_sources SET snapshot_id=? WHERE id=?', ['0'.repeat(64), id]);
      else db.run('INSERT INTO content_objects(digest,full_kind,size,body) VALUES(?,1,?,?)', [id, size, Buffer.alloc(size)]);
      db.exec('COMMIT');
      committed = true;
    } finally { if (!committed) db.exec('ROLLBACK'); await pending; }
    expect(await pending).toBeInstanceOf(Error);
    expect(writers(root)).toBe(0);
    if (competing === 'corrupt-winner') {
      expect(retained(db, id)).toBeNull();
      expect(cas(db, id)).toEqual({ size, kind: 1, body: new Uint8Array(size) });
      expect(() => readContent(root, id, size)).toThrow(/corrupt.*digest/i);
    } else {
      expect(cas(db, id)).toBeNull();
      if (competing === 'changed-proof') db.run('DELETE FROM retained_content_sources WHERE id=?', [id]);
      expect(retained(db, id)).toBeNull();
      insert(db, retainedProof);
    }
  }
}));
