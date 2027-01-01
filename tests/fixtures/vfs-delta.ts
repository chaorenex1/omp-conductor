import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { chmodSync, constants, copyFileSync, existsSync, statfsSync, statSync, type Stats } from 'node:fs';
import { open, rm, type FileHandle } from 'node:fs/promises';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { executableMode, fileMode } from '../../src/baseline/baseline-files.ts';
import { prepareBaseline, type Baseline } from '../../src/baseline/baseline.ts';
import { mainBranchId } from '../../src/planning/names.ts';
import { readTeamDelivery } from '../../src/publication/team-delivery.ts';
import { worktreeCapabilities } from '../../src/publication/worktree-capabilities.ts';
import { withContentReader } from '../../src/storage/content-objects.ts';
import { findGitBlobSource, streamGitBlobAsync } from '../../src/storage/git-blob-sources.ts';
import { revisionEntry } from '../../src/storage/version-store.ts';
import type { CoordinatorProvider } from '../../src/workspace/provider.ts';
import { mountWorkspace, workspaceBackend, type Workspace } from '../../src/workspace/workspace.ts';
import { commit, control, dispatch, git, gitStatus, gitText, indexImage, item, mountedFiles, readBaseline, repository,
  sandbox, stopped, team, withMain, type Host } from './git-baseline.ts';
import { artifacts, compactArtifacts, stateDb } from './git-baseline-storage.ts';
import { type VfsCaseContext } from './vfs-evidence.ts';
import { digestFile, storageStats, writePatternFile } from './vfs-storage.ts';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const fileBytes = GiB;
const forkCount = 100;
const windowBytes = 256 * 1024;
const middle = fileBytes / 2 - 2017; // Crosses both the 4 KiB page and the fragment grid.
const distant = 13 * fileBytes / 16 + 83;
const cut = 3 * fileBytes / 4 + 37;
const grown = fileBytes + 8192;
const denseStart = 32 * MiB;
const gitFile = 'git-large.bin';
const savedFile = 'saved-large.bin';
const paths = [gitFile, savedFile] as const;
const teamName = 'LargeDeltaTeam';
const readOnly = 'OriginalReaderExpert';
const writerGroup = `Empty${forkCount}Branch`;
const stages = ['base', 'single', 'disjoint', 'overlap', 'regrow', 'dense'] as const;
const writers = stages.map((_, i) => `LargeWriter${i}Expert`);
const submitters = stages.map((_, i) => `LargeSubmitter${i}Expert`);
const baselineReadCounters = ['gitRequests', 'gitResponses', 'gitReadBytes', 'gitWindowHits', 'gitProcessLaunches',
  'gitProcessRestarts', 'gitHotHits', 'gitHotMisses', 'directReads', 'validatedObjectBytes', 'validatedObjects'] as const;

type Stage = typeof stages[number];
type Body = { bytes: number; digest: string };
type Range = { start: number; bytes: number; sha256: string };
type Image = { path: typeof paths[number]; body: Body; mode: number; representation: 'git' | 'loose' | 'delta'; ranges: Range[] };
type PendingVersion = { stage: Stage; images: Image[]; authorRevision: string; instance: string; rootIdentity: string };
type Version = { stage: Stage; authorRevision: string; mainRevision: string; group: string; expert: string;
  images: Image[]; deliveryKey: string; warmRoot: string };
type Protection = { id: string; goal_id: string; phase: string; root_identity: string; common_dir: string; common_identity: string;
  object_format: string; oid: string };
type GitSource = { oid: string; size: number; common_dir: string; common_identity: string; object_format: string };
type GitPin = { row: Protection; ref: string; source: GitSource; provider: string };
type CatalogStorage = {
  pageSize: number; pages: number; freePages: number; usedBytes: number;
  files: { path: string; bytes: number; allocated: number | null }[];
  fullRows: number; gitRows: number; blobBytes: number; deltaRows: number; descriptorBytes: number;
  loose: { files: number; bytes: number; allocated: number | null };
};
type DeltaRow = { digest: string; size: number; version: number; base_kind: number; base_digest: string; base_size: number;
  visible: number; git_pin: string; git_commit: string; git_oid: string; ranges: Uint8Array; seal: string };
type Edit = { start: number; bytes: number; byte: number };

function sha256(bytes: Uint8Array | string) { return createHash('sha256').update(bytes).digest('hex'); }
function objectsDb(root: string) { return new Database(join(control(root), 'objects.db'), { readonly: true, create: false, strict: true }); }
function result(value: unknown, label: string): Record<string, unknown> {
  assert(value && typeof value === 'object', `${label} has no tool receipt`);
  return value as Record<string, unknown>;
}
function fields(value: unknown, expected: Record<string, unknown>, label: string) {
  const receipt = result(value, label);
  for (const [name, field] of Object.entries(expected)) assert.deepEqual(receipt[name], field, `${label}: ${name}`);
  return receipt;
}
function branch(root: string, group: string) {
  const row = team(root, teamName).groups?.find(item => item.groupId === group && item.kind === 'branch');
  assert(row?.head && row.fork, `No branch revision for ${group}`);
  return row;
}
async function createBranch(coordinator: Host, group: string, members: string[]) {
  const reply = fields(await coordinator.execute('group', { action: 'create', name: group, memberNames: members }),
    { state: 'accepted' }, group);
  fields(reply.group, { groupId: group, memberNames: members }, group);
}

function catalog(root: string): CatalogStorage {
  using db = objectsDb(root);
  const count = (sql: string) => Number(db.query(sql).values()[0]![0]);
  const pageSize = count('PRAGMA page_size');
  const pages = count('PRAGMA page_count');
  const freePages = count('PRAGMA freelist_count');
  const files = artifacts(control(root), new Set([join(control(root), 'objects')]))
    .filter(row => /^objects\.db(?:-wal|-shm|-journal)?$/.test(row.path));
  return { pageSize, pages, freePages, usedBytes: (pages - freePages) * pageSize, files,
    fullRows: count('SELECT count(*) FROM content_objects'), gitRows: count('SELECT count(*) FROM git_blob_sources'),
    blobBytes: count('SELECT coalesce(sum(length(body)),0) FROM content_objects WHERE full_kind=1'),
    deltaRows: count('SELECT count(*) FROM content_deltas'),
    descriptorBytes: count('SELECT coalesce(sum(length(ranges)),0) FROM content_deltas'),
    loose: compactArtifacts(artifacts(join(control(root), 'objects'))) };
}

function addedStorage(before: CatalogStorage, after: CatalogStorage) {
  const positive = (from: number, to: number) => Math.max(0, to - from);
  const prior = new Map(before.files.map(file => [file.path, file]));
  const perFile = after.files.map(file => {
    const old = prior.get(file.path);
    const allocated = file.allocated === null || old?.allocated === null ? null : positive(old?.allocated ?? 0, file.allocated);
    return { path: file.path, logical: positive(old?.bytes ?? 0, file.bytes), allocated };
  });
  const loose = positive(before.loose.bytes, after.loose.bytes);
  const looseAllocated = before.loose.allocated === null || after.loose.allocated === null
    ? null : positive(before.loose.allocated, after.loose.allocated);
  return { perFile, loose, looseAllocated, usedPagesBytes: positive(before.usedBytes, after.usedBytes),
    logical: loose + perFile.reduce((sum, file) => sum + file.logical, 0),
    allocated: looseAllocated === null || perFile.some(file => file.allocated === null) ? null
      : looseAllocated + perFile.reduce((sum, file) => sum + file.allocated!, 0) };
}

function forkStorage(root: string) {
  using db = stateDb(root);
  const tables = { workspace_merkle_pages: 'body', workspace_version_roots: 'mapping', workspace_version_entries: 'body',
    workspace_version_snapshot_entries: 'body', workspace_git_manifests: 'payload', workspace_baseline_payloads: 'payload' };
  const reads = Object.fromEntries(Object.entries(tables).map(([table, data]) => [table,
    db.query(`SELECT count(*) AS rows,coalesce(sum(length(${data})),0) AS bytes FROM ${table}`).get()]));
  const directory = control(root);
  return { reads, objects: catalog(root),
    controlFiles: artifacts(directory, new Set([join(directory, 'objects')])).filter(entry => /^state\.db(?:-wal|-shm)?$/.test(entry.path)) };
}

function gitProtection(root: string, baseline: Baseline, head: string, oid: string, body: Body): GitPin {
  using state = stateDb(root);
  using db = objectsDb(root);
  const workspace = team(root, teamName).workspace!;
  const row = state.query<Protection, [string]>('SELECT * FROM workspace_git_protections WHERE goal_id=?').get(workspace.goalId);
  assert(row && workspace.provider?.state === 'mounted');
  const repo = baseline.repository;
  assert(repo);
  assert.deepEqual([
    row.id, row.phase, row.oid, row.root_identity, row.common_dir, row.common_identity, row.object_format,
  ], [workspace.gitProtection, 'accepted', head, baseline.rootIdentity, repo.commonDir, repo.commonIdentity, repo.objectFormat]);
  const ref = `refs/omp-conductor/baselines/${sha256(JSON.stringify([row.root_identity, row.common_identity, row.goal_id]))}/${row.id}`;
  assert.equal(gitStatus(root, 'symbolic-ref', '-q', '--no-recurse', ref), 1, 'Protection must be a direct ref');
  assert.equal(gitText(root, 'show-ref', '--verify', '--hash', ref), head);
  assert.equal(gitText(root, 'rev-parse', `${head}:${gitFile}`), oid);
  const source = db.query<GitSource, [string]>(`SELECT oid,size,common_dir,common_identity,object_format
    FROM git_blob_sources WHERE digest=?`).get(body.digest);
  assert(source);
  assert.deepEqual(source, { oid, size: body.bytes, common_dir: row.common_dir,
    common_identity: row.common_identity, object_format: row.object_format });
  return { row, ref, source, provider: workspace.provider.instance };
}

function fullRow(db: Database, digest: string) {
  return db.query<{ size: number; full_kind: number; bodyBytes: number | null }, [string]>(
    'SELECT size,full_kind,length(body) AS bodyBytes FROM content_objects WHERE digest=?').get(digest);
}

function representation(root: string, image: Pick<Image, 'path' | 'body' | 'representation'>, base: Body, gitPin?: GitPin,
  visible = base.bytes) {
  using db = objectsDb(root);
  const { digest, bytes } = image.body;
  const delta = db.query<DeltaRow, [string]>('SELECT * FROM content_deltas WHERE digest=?').get(digest);
  const full = fullRow(db, digest);
  const loosePath = join(control(root), 'objects', digest);
  if (image.representation === 'loose') {
    assert.equal(delta, null, `Unexpected delta for full object ${digest}`);
    assert.deepEqual(full, { size: bytes, full_kind: 0, bodyBytes: null });
    const stat = statSync(loosePath);
    assert(stat.isFile() && stat.size === bytes);
    return { digest, bytes, depth: 0, kind: 'loose' };
  }
  if (image.representation === 'git') {
    assert.equal(delta, null);
    assert.deepEqual(db.query('SELECT size FROM git_blob_sources WHERE digest=?').get(digest), { size: bytes });
    assert.equal(full, null, `Unexpected full Git object ${digest}`);
    assert(!existsSync(loosePath), `Unexpected permanent Git body ${digest}`);
    return { digest, bytes, depth: 0, kind: 'git' };
  }
  assert.equal(full, null, `Unexpected full delta target ${digest}`);
  assert(!existsSync(loosePath), `Unexpected permanent delta target ${digest}`);
  assert(delta, `No delta recorded for ${image.path} ${digest}`);
  const { ranges, seal, ...binding } = delta;
  assert.deepEqual(binding, { digest, size: bytes, version: 1, base_kind: Number(!!gitPin), base_digest: base.digest,
    base_size: base.bytes, visible, git_pin: gitPin?.row.id ?? '', git_commit: gitPin?.row.oid ?? '', git_oid: gitPin?.source.oid ?? '' });
  const query = db.query<{ size: number }, [string]>('SELECT size FROM content_deltas WHERE digest=?');
  assert.equal(query.get(base.digest), null, 'Delta depends on a previous delta rather than the original full source');
  if (!gitPin) assert.deepEqual(fullRow(db, base.digest), { size: base.bytes, full_kind: 0, bodyBytes: null });
  const encoded = Buffer.from(ranges.buffer, ranges.byteOffset, ranges.byteLength);
  const header = `D1\n${[digest, bytes, binding.base_kind, base.digest, base.bytes, visible,
    binding.git_pin, binding.git_commit, binding.git_oid].join('\n')}\n`;
  assert.equal(seal, createHash('sha256').update(header).update(encoded).digest('hex'));
  assert(encoded.length > 0 && encoded.length % 49 === 0 && encoded.length <= 4096 * 49);
  const fragments = new Map<string, number>();
  let priorEnd = 0;
  for (let at = 0; at < encoded.length; at += 49) {
    const tag = encoded[at];
    const start = Number(encoded.readBigUInt64LE(at + 1));
    const length = Number(encoded.readBigUInt64LE(at + 9));
    const fragment = encoded.toString('hex', at + 17, at + 49);
    assert(Number.isSafeInteger(start) && Number.isSafeInteger(length) && start >= priorEnd && length > 0 && length <= bytes - start);
    priorEnd = start + length;
    if (tag === 0) {
      assert.equal(fragment, '0'.repeat(64));
      continue;
    }
    assert.equal(tag, 1);
    assert(length <= windowBytes && Math.floor(start / windowBytes) === Math.floor((priorEnd - 1) / windowBytes));
    assert.notEqual(fragment, digest);
    assert.equal(query.get(fragment), null, 'A fragment depends on another delta');
    const row = fullRow(db, fragment);
    assert(row?.size === length && (row.full_kind === 1 ? row.bodyBytes === length :
      row.full_kind === 0 && row.bodyBytes === null && statSync(join(control(root), 'objects', fragment)).size === length));
    fragments.set(fragment, length);
  }
  assert(fragments.size > 0);
  return { ...binding, seal, depth: 1, kind: 'delta', descriptorBytes: encoded.length, ranges: encoded.length / 49,
    fragments: Object.fromEntries(fragments), uniqueFragmentBytes: [...fragments.values()].reduce((sum, length) => sum + length, 0) };
}

async function writeAt(file: FileHandle, buffer: Buffer, bytes: number, start: number) {
  for (let offset = 0; offset < bytes;) {
    const { bytesWritten } = await file.write(buffer, offset, bytes - offset, start + offset);
    assert(bytesWritten > 0, `No write progress at ${start + offset}`);
    offset += bytesWritten;
  }
}

async function readAt(file: FileHandle, buffer: Buffer, bytes: number, start: number) {
  for (let offset = 0; offset < bytes;) {
    const { bytesRead } = await file.read(buffer, offset, bytes - offset, start + offset);
    assert(bytesRead > 0, `Unexpected EOF at ${start + offset}`);
    offset += bytesRead;
  }
}

async function writeFrom(source: string, target: string, offset: number, bytes: number, create = false, oracle?: string) {
  const buffer = Buffer.allocUnsafe(windowBytes);
  const input = await open(source, 'r');
  try {
    const output = await open(target, create ? 'wx' : 'r+', 0o644);
    try {
      const expected = oracle === undefined ? undefined : await open(oracle, 'r+');
      try {
        for (let start = 0; start < bytes; start += windowBytes) {
          const count = Math.min(windowBytes, bytes - start);
          await readAt(input, buffer, count, start);
          await writeAt(output, buffer, count, start + offset);
          if (expected) await writeAt(expected, buffer, count, start + offset);
        }
      } finally { await expected?.close(); }
    } finally { await output.close(); }
  } finally { await input.close(); }
}

function edits(stage: Stage, variant: number): Edit[] {
  switch (stage) {
    case 'single': return [{ start: middle, bytes: 4096, byte: 0x32 + variant }];
    case 'disjoint': return [{ start: 101 * MiB + 9, bytes: 3072, byte: 0x56 + variant }, { start: distant, bytes: 4096, byte: 0x78 + variant }];
    case 'overlap': return [{ start: middle + 2011, bytes: 4096, byte: 0x9a + variant }, { start: distant + 13, bytes: 8192, byte: 0xbc + variant }];
    case 'regrow': return [{ start: cut + 64 * 1024 + 47, bytes: 4096, byte: 0xde + variant }];
    default: return [];
  }
}

async function patch(path: string, ranges: Edit[], regrow = false) {
  const file = await open(path, 'r+');
  try {
    if (regrow) {
      await file.truncate(cut);
      await file.truncate(grown);
    }
    for (const { start, bytes, byte } of ranges) await writeAt(file, Buffer.alloc(bytes, byte), bytes, start);
  } finally { await file.close(); }
}

function rangeStarts(stage: Stage, size: number) {
  // A fixed seed keeps the probes reproducible without aligning them to the write grid.
  const random = [0x37afb19d, 0x013a2de8].map(seed => seed % (size - 1024));
  const witness = stage === 'regrow' ? [cut - 509, cut + 1025, cut + 64 * 1024 - 13, distant] :
    stage === 'disjoint' || stage === 'overlap' ? [101 * MiB - 29, distant + 9, middle + 1987] : [middle - 97];
  return [...random, ...witness, size - 1024];
}

async function readRanges(path: string, starts: number[]): Promise<Range[]> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024);
    const ranges: Range[] = [];
    for (const start of starts) {
      await readAt(handle, buffer, buffer.length, start);
      ranges.push({ start, bytes: buffer.length, sha256: sha256(buffer) });
    }
    return ranges;
  } finally { await handle.close(); }
}

function assertPhysicalMode(info: Stats, expected: number, label: string) {
  assert(info.isFile(), `${label}: expected a regular file`);
  const physical = info.mode & (constants.S_IFMT | (process.platform === 'win32' ? 0o200 : 0o777));
  assert((physical & 0o200) !== 0, `${label}: regular file is no longer owner-writable`);
  // Windows stat reports writability but does not represent Git's execute bit.
  if (process.platform !== 'win32') {
    assert.equal(physical & 0o100 ? executableMode : fileMode, expected, `${label}: physical executable mode`);
  }
  return physical;
}

async function expectedImage(oracle: string, path: Image['path'], stage: Stage, mode: number, knownBody?: Body): Promise<Image> {
  const body = knownBody ?? await digestFile(oracle);
  const representation = stage === 'base' ? path === gitFile ? 'git' : 'loose' : stage === 'dense' ? 'loose' : 'delta';
  const ranges = await readRanges(oracle, rangeStarts(stage, body.bytes));
  if (stage === 'regrow') {
    const zeroDigest = sha256(Buffer.alloc(1024));
    for (const start of [cut + 1025, distant, body.bytes - 1024]) {
      assert.equal(ranges.find(range => range.start === start)?.sha256, zeroDigest, 'Truncate/regrow oracle revived a discarded range');
    }
  }
  return { path, body, mode, ranges, representation };
}

function assertRevision(root: string, baseline: Baseline, goalId: string, revision: string, images: Image[]) {
  using db = stateDb(root);
  const rootRow = db.query<{ mapping: string; seal: string }, [string, string]>(
    'SELECT mapping,seal FROM workspace_version_roots WHERE goal_id=? AND revision=?').get(goalId, revision);
  assert(rootRow, `No immutable root for ${revision}`);
  for (const image of images) {
    const entry = revisionEntry(db, baseline, revision, image.path, goalId);
    assert(entry && entry.object === image.body.digest && entry.size === image.body.bytes, `Historical revision lost ${image.path}`);
    assert.equal(entry.mode, image.mode, `Historical revision ${revision}: ${image.path} mode`);
  }
  return rootRow;
}

async function cloneControl(ctx: VfsCaseContext, directory: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, OMP_WORKSPACE_CLONE_TEST_DIR: directory };
  delete env.OMP_WORKSPACE_CLONE_FALLBACK_DIR;
  const result = await ctx.run('native-clone-controls', [process.execPath, 'test', 'tests/native-clone.test.ts',
    '--test-name-pattern', '^(checkpoint native clone|clone fallback and failure)$'], {
    cwd: join(import.meta.dir, '..', '..'), env, timeoutMs: 5 * 60_000,
  });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  const log = result.stdout.toString();
  const attempts = [...log.matchAll(/^CLONE method=(\S+) outcome=([0-3]) bytes=(\d+) code=(\d+) native=([01]) digest=([a-f0-9]{64})$/gm)]
    .map(([, method, outcome, bytes, code, native, target]) => ({ method, target, bytes: Number(bytes), code: Number(code),
      native: native === '1', outcome: ['cloned', 'unsupported', 'cross-volume', 'ineligible'][Number(outcome)] }));
  assert.equal(attempts.length, 2, 'Expected real dense-overwrite and truncate/regrow clone observations');
  const hits = [...log.matchAll(/^HIT source=(\S+) target=(\S+)$/gm)].map(([, source, target]) => ({ source, target }));
  const clones = attempts.filter(attempt => attempt.outcome === 'cloned');
  assert.equal(hits.length, clones.length);
  assert(hits.every(hit => hit.source !== hit.target));
  for (const attempt of attempts) {
    if (attempt.outcome === 'cloned') assert(attempt.native && attempt.bytes > 0 && attempt.code === 0);
    else assert(attempt.bytes === 0 && attempt.code > 0);
  }
  assert.match(log, /PASS clone fallback and failure preserved confirmed journal, source and retry/);
  // Only the two clone-trace records are guaranteed to come from this volume;
  // the separate fallback test may also run on /dev/shm.
  const sameVolumeUnsupported = attempts.some(attempt => attempt.outcome === 'unsupported');
  ctx.record('clone-controls', { attempts, hits, sameVolumeUnsupported, evidence: 'commands/native-clone-controls/stdout.log' });
  assert(clones.length || sameVolumeUnsupported, 'This volume did not demonstrate a real clone or explicit unsupported fallback');
}

async function unprotectedGit(ctx: VfsCaseContext, root: string) {
  repository(root);
  const initial = await writePatternFile(join(root, gitFile), fileBytes, 0x180ad411);
  git(root, 'add', '--', gitFile);
  const head = commit(root);
  const oid = gitText(root, 'rev-parse', `${head}:${gitFile}`);
  const baseline = prepareBaseline(root);
  const group = 'standalone';
  const provider = await mountWorkspace(baseline, 1);
  try {
    const start = representation(root, { path: gitFile, body: initial, representation: 'git' }, initial);
    if (existsSync(join(control(root), 'state.db'))) {
      using state = stateDb(root);
      if (state.query("SELECT 1 FROM sqlite_schema WHERE name='workspace_git_protections'").get()) {
        assert.equal(state.query('SELECT id FROM workspace_git_protections LIMIT 1').get(), null, 'Standalone mount has a managed Git grant');
      }
    }
    const opened = await provider.openView(group, 1);
    assert.notEqual(opened.cwd, root);
    const write = [{ start: middle, bytes: 4096, byte: 0x81 }];
    await patch(join(opened.cwd, gitFile), write);
    const view = await writersDrained(provider, group);
    const saved = await provider.checkpoint(group, [gitFile]);
    assert(view.seq <= saved.seq);
    const entry = saved.changes.find(entry => entry.path === gitFile);
    assert(entry?.object && entry.object !== initial.digest && entry.size === initial.bytes);
    const expected = createHash('sha256');
    const unchanged = createHash('sha256');
    const original = await open(join(root, gitFile), 'r');
    const buffer = Buffer.allocUnsafe(windowBytes);
    try {
      for (let start = 0; start < initial.bytes; start += windowBytes) {
        const length = Math.min(windowBytes, initial.bytes - start);
        await readAt(original, buffer, length, start);
        const chunk = buffer.subarray(0, length);
        unchanged.update(chunk);
        const edit = write[0]!;
        const first = Math.max(edit.start, start), end = Math.min(edit.start + edit.bytes, start + length);
        if (first < end) buffer.fill(edit.byte, first - start, end - start);
        expected.update(chunk);
      }
    } finally { await original.close(); }
    const body = { bytes: entry.size, digest: entry.object };
    assert.equal(body.digest, expected.digest('hex'), 'Unprotected Git fallback changed unaffected bytes');
    assert.equal(unchanged.digest('hex'), initial.digest, 'Unprotected Git fallback changed the real baseline');
    assert.equal(statSync(join(root, gitFile)).size, initial.bytes);
    const ranges = await readRanges(join(opened.cwd, gitFile), [middle]);
    assert.equal(ranges[0]?.sha256, sha256(Buffer.alloc(1024, write[0]!.byte)));
    assert.equal(entry.mode, fileMode);
    const full = representation(root, { path: gitFile, body, representation: 'loose' }, initial);
    const source = await digestFile(join(control(root), 'objects', body.digest));
    assert.deepEqual(source, body);
    ctx.record('unprotected-git-full-fallback', { head, oid, start, registration: 'standalone', saved, full, source, ranges });
  } finally { await provider.close(); }
}

async function writersDrained(provider: Pick<Workspace, 'status'>, group: string, cwd?: string) {
  const deadline = performance.now() + 15_000;
  for (;;) {
    const views = (await provider.status()).views;
    const view = cwd ? Object.values(views).find(candidate => candidate.cwd === cwd) : views[group];
    assert(view && !view.ioFault, `No healthy native view for ${group}: ${JSON.stringify(view?.ioFault)}`);
    if (!view.writableHandles) return view;
    assert(performance.now() < deadline, `A writer did not drain for ${group}`);
    await Bun.sleep(15);
  }
}

async function nativeRead(provider: Pick<CoordinatorProvider, 'inspect' | 'stats'>, group: string, cwd: string, image: Image) {
  const path = join(cwd, image.path);
  const before = await provider.stats();
  const [entry] = await provider.inspect(group, [image.path]);
  assert(entry);
  assert.equal(entry.mode, image.mode, `${group}/${image.path}: provider mode`);
  const stat = statSync(path);
  const physical = assertPhysicalMode(stat, image.mode, `${group}/${image.path}`);
  assert.equal(stat.size, image.body.bytes);
  const ranges = await readRanges(path, image.ranges.map(range => range.start));
  assert.deepEqual(ranges, image.ranges, 'Native reopened ranges do not match oracle');
  const after = await provider.stats();
  const gitReadBytes = after.gitReadBytes - before.gitReadBytes;
  assert(gitReadBytes <= (ranges.length + 2) * fileBytes, 'Native range read replayed the Git base more than once per requested window');
  return { bytes: stat.size, mode: entry.mode, physical, ranges, gitReadBytes, gitRequests: after.gitRequests - before.gitRequests,
    gitWindowFileBytes: after.gitWindowFileBytes, gitWindowFilePeakBytes: after.gitWindowFilePeakBytes };
}

async function tsRead(ctx: VfsCaseContext, root: string, image: Image, stage: Stage) {
  const sample = image.ranges[2]!;
  const worker = await ctx.run(`ts-read-${stage}-${image.path}`, [process.execPath, import.meta.path, '--full-reader', root,
    image.body.digest, String(image.body.bytes), String(sample.start), String(sample.bytes)], { timeoutMs: 120_000 });
  assert.equal(worker.exitCode, 0, worker.stderr.toString());
  const observed: unknown = JSON.parse(worker.stdout.toString());
  assert.deepEqual(observed, { body: image.body, range: sample, representation: image.representation });
  return observed;
}

async function savedVersions(ctx: VfsCaseContext, root: string, folder: string) {
  const original = new Map<Image['path'], Body>();
  const oracles = new Map(paths.map(path => [path, join(folder, `oracle-${path}`)]));
  const smallFiles = Object.fromEntries(Array.from({ length: 128 }, (_, index) => [`tree/p${index}/witness.txt`, `base:${index}\n`]));
  repository(root, smallFiles);
  const gitPath = join(root, gitFile);
  const gitBody = await writePatternFile(gitPath, fileBytes, 0x6a25e01b);
  if (process.platform !== 'win32') chmodSync(gitPath, 0o755);
  copyFileSync(gitPath, oracles.get(gitFile)!);
  git(root, 'add', '--', gitFile);
  const head = commit(root);
  const oid = gitText(root, 'rev-parse', `${head}:${gitFile}`);
  const gitMode = Number.parseInt(gitText(root, 'ls-tree', head, '--', gitFile).split(' ')[0]!, 8);
  assert.equal(gitMode, process.platform === 'win32' ? fileMode : executableMode);
  const initialPhysicalMode = assertPhysicalMode(statSync(gitPath), gitMode, gitPath);
  const index = indexImage(root);
  assert(index);
  const gitInput = { path: gitFile, body: gitBody, representation: 'git' } as const;
  original.set(gitFile, gitBody);
  const savedOracle = oracles.get(savedFile)!;
  const savedBody = await writePatternFile(savedOracle, fileBytes, 0x42bcbc81);
  original.set(savedFile, savedBody);
  const savedPhysical = assertPhysicalMode(statSync(savedOracle), fileMode, savedOracle);
  ctx.record('saved-source-input', { body: savedBody, mode: fileMode, physical: savedPhysical });
  const expectedPaths = [gitFile, ...Object.keys(smallFiles)].sort();
  const versions: Version[] = [];
  const notices: { kind: string; message: string }[] = [];
  await withMain(root, async main => {
    let instance = '';
    let goalId = '';
    let priorAuthor = '';
    let priorMain = '';
    const progress: { baseline?: Baseline; pending?: PendingVersion } = {};
    const verifyGit = () => {
      assert.equal(gitText(root, 'rev-parse', 'HEAD'), head);
      assert.equal(gitText(root, 'symbolic-ref', 'HEAD'), 'refs/heads/fixture');
      assert.deepEqual(indexImage(root), index);
    };
    await dispatch(main, [item(teamName)], async coordinator => {
      const start = team(root, teamName);
      const baseRevision = start.workspace!.head;
      assert(baseRevision);
      priorAuthor = priorMain = baseRevision;
      goalId = start.workspace!.goalId;
      const baseline = progress.baseline = readBaseline(root, teamName);
      assert.equal(baseline.head, head);
      const provider = coordinator.observeWorkspace?.();
      assert(provider);
      const status = await provider.status();
      instance = status.instance;
      assert(status.pid !== process.pid && status.backend === workspaceBackend && status.mountRoot !== root);
      const pin = gitProtection(root, baseline, head, oid, gitBody);
      assert.equal(pin.provider, instance);
      ctx.record('protected-git-input', { head, oid, body: gitBody, mode: gitMode, physical: initialPhysicalMode, ...pin, status });
      const beforeForks = forkStorage(root);
      const forks: string[] = [];
      for (let i = 1; i <= forkCount; i++) {
        const group = `Empty${i}Branch`;
        await createBranch(coordinator, group, i === forkCount ? [...writers, ...submitters] : i === 1 ? [readOnly] : []);
        forks.push(group);
      }
      const rows = team(root, teamName).groups?.filter(group => group.kind === 'branch');
      assert(rows && rows.length === forkCount);
      for (const row of rows) {
        assert.equal(row.fork, baseRevision);
        assert.equal(row.head, baseRevision);
        assert(!row.checkpointId && !row.view && row.workRev === 0);
      }
      assert.deepEqual(rows.map(row => row.groupId).sort(), forks.sort());
      const afterForks = forkStorage(root);
      assert.deepEqual(afterForks.reads, beforeForks.reads, 'Empty branches copied version roots, tree pages, or baseline paths');
      assert.deepEqual(afterForks.objects, beforeForks.objects, 'Empty branches copied or rewrote persisted content');
      ctx.record('exactly-100-empty-forks', { head, baseRevision, groups: forks, beforeForks, afterForks });
      await dispatch(coordinator, [item(readOnly)], async originalBranch => {
        const beforeEnumeration = await provider.stats();
        assert.deepEqual(mountedFiles(originalBranch.ctx.cwd), expectedPaths);
        const afterEnumeration = await provider.stats();
        for (const [path, expected] of Object.entries(smallFiles)) {
          assert.deepEqual(await digestFile(join(originalBranch.ctx.cwd, path)), { bytes: Buffer.byteLength(expected), digest: sha256(expected) });
        }
        const afterSmallReads = await provider.stats();
        const path = join(originalBranch.ctx.cwd, gitFile);
        const physical = assertPhysicalMode(statSync(path), gitMode, path);
        const [entry] = await provider.inspect('Empty1Branch', [gitFile]);
        assert.equal(entry?.mode, gitMode);
        const before = await provider.stats();
        const limitBytes = 2 * fileBytes;
        const windowFileLimit = 2 * (64 * MiB + 128 * 1024);
        const started = performance.now();
        let previous = before;
        let previousOffset = 0;
        ctx.record('mounted-git-baseline-before-open', { path, oid, fileBytes, windowBytes, limitBytes, windowFileLimit,
          backend: status.backend, instance, pid: status.pid, beforeEnumeration, afterEnumeration, afterSmallReads, before });
        const sample = async (phase: 'opened' | 'read' | 'closed', offset: number) => {
          const now = await provider.stats();
          const total = Object.fromEntries(baselineReadCounters.map(key => [key, now[key] - before[key]]));
          const interval = Object.fromEntries(baselineReadCounters.map(key => [key, now[key] - previous[key]]));
          const stats = Object.fromEntries(baselineReadCounters.map(key => [key, now[key]]));
          const gitReadBytes = now.gitReadBytes - before.gitReadBytes;
          const { gitWindowFileBytes, gitWindowFilePeakBytes } = now;
          const windowFiles = { gitWindowFileBytes, gitWindowFilePeakBytes };
          ctx.record(`mounted-git-baseline-${phase}-${offset}`, { path, oid, phase, offset, previousOffset, limitBytes, windowFileLimit,
            elapsedMs: performance.now() - started, stats, total, interval, windowFiles });
          assert(gitReadBytes <= limitBytes,
            `Git baseline exceeded exact validation plus one forward replay: ${gitReadBytes} > ${limitBytes} Git bytes at ${phase} offset ${offset}`);
          assert(gitWindowFileBytes <= gitWindowFilePeakBytes && gitWindowFilePeakBytes >= previous.gitWindowFilePeakBytes &&
            gitWindowFilePeakBytes <= windowFileLimit,
            `Invalid Git window file usage at ${phase} offset ${offset}: live ${gitWindowFileBytes}, peak ${gitWindowFilePeakBytes}`);
          previous = now;
          previousOffset = offset;
          return { gitReadBytes, windowFiles };
        };
        const input = await open(path, 'r');
        const hash = createHash('sha256');
        try {
          await sample('opened', 0);
          const buffer = Buffer.allocUnsafe(windowBytes);
          for (let start = 0; start < fileBytes; start += windowBytes) {
            await readAt(input, buffer, buffer.length, start);
            hash.update(buffer);
            const end = start + buffer.length;
            if (end === 4 * MiB || end % (64 * MiB) === 0) await sample('read', end);
          }
          assert.equal((await input.read(buffer, 0, 1, fileBytes)).bytesRead, 0, 'Git baseline contains an unexpected tail');
        } finally { await input.close(); }
        const { gitReadBytes, windowFiles } = await sample('closed', fileBytes);
        assert(windowFiles.gitWindowFilePeakBytes > 0, 'A full read of the large Git file reported no window file usage');
        const restored = { bytes: fileBytes, digest: hash.digest('hex') };
        assert.deepEqual(restored, gitBody);
        const representationAfterRead = representation(root, gitInput, gitBody);
        ctx.record('mounted-full-git-baseline', { restored, paths: expectedPaths.length, mode: entry?.mode, physical,
          gitReadBytes, windowFiles, representationAfterRead });
      })[0]!;
    })[0]!;
    await stopped(root, teamName);
    const fixedBaseline = progress.baseline;
    assert(fixedBaseline && goalId);

    for (let phase = 0; phase <= stages.length; phase++) {
      const saved = progress.pending;
      assert.equal(saved?.stage, stages[phase - 1]);
      await dispatch(main, [item(teamName)], async coordinator => {
        const provider = coordinator.observeWorkspace?.();
        assert(provider);
        const status = await provider.status();
        assert.notEqual(status.instance, instance, 'A large-file version did not get a fresh native provider');
        instance = status.instance;
        const pin = gitProtection(root, fixedBaseline, head, oid, gitBody);
        assert.equal(pin.provider, instance);
        assert.equal(team(root, teamName).workspace!.head, priorMain);
        if (saved) {
          const { stage, images, authorRevision } = saved;
          const selected = stage === 'base' ? [savedFile] : [...paths];
          const observed: { path: Image['path']; native: unknown; ts: unknown }[] = [];
          await dispatch(coordinator, [item(submitters[phase - 1]!)], async submitter => {
            assert.equal(branch(root, writerGroup).head, authorRevision);
            const reopened = await writersDrained(provider, writerGroup, submitter.ctx.cwd);
            assert.notEqual(reopened.rootIdentity, saved.rootIdentity);
            assert.notEqual(status.instance, saved.instance);
            for (const image of images) observed.push({ path: image.path,
              native: await nativeRead(provider, writerGroup, submitter.ctx.cwd, image), ts: await tsRead(ctx, root, image, stage) });
            const push = fields(await submitter.execute('handoff', { outcome: 'submit', kind: 'files', summary: `Merge ${stage} large-file versions`,
              opKey: `push-${stage}`, paths: [] }), { state: 'succeeded', disposition: 'merged' }, `push-${stage}`);
            fields(push.save, { state: 'no_change', head: authorRevision, paths: [] }, `push-save-${stage}`);
            fields(push.push, { state: 'merged', paths: selected }, `merged-${stage}`);
            ctx.record(`cold-author-${stage}`, { saved, mount: { instance: status.instance, epoch: status.epoch,
              rootIdentity: reopened.rootIdentity }, observed, push });
          })[0]!;
          assert.equal(branch(root, writerGroup).pushedHead, authorRevision);
          const board = team(root, teamName);
          const mainRevision = board.workspace!.head!;
          assert.notEqual(mainRevision, priorMain);
          const mounted = await provider.inspect(mainBranchId(board), paths);
          for (const [i, image] of images.entries()) {
            assert.equal(mounted[i]?.mode, image.mode, `Merged ${image.path} mode`);
          }
          const revisions = [authorRevision, mainRevision].map(revision => assertRevision(root, fixedBaseline, goalId, revision, images));
          const deliveryKey = `deliver-${stage}`;
          const preDelivery = catalog(root);
          const gitBeforeDelivery = representation(root, gitInput, gitBody);
          const delivered = await coordinator.execute('project', { action: 'deliver', opKey: deliveryKey, paths: selected });
          fields(delivered, { opKey: deliveryKey, state: 'delivered', revision: mainRevision, written: selected,
            accepted: selected, remaining: [], conflicts: [] }, deliveryKey);
          const postDelivery = catalog(root);
          ctx.record(`delivery-storage-${stage}`, { before: preDelivery, after: postDelivery, added: addedStorage(preDelivery, postDelivery) });
          const gitAfterDelivery = representation(root, gitInput, gitBody);
          const pinAfterDelivery = gitProtection(root, fixedBaseline, head, oid, gitBody);
          assert.deepEqual(pinAfterDelivery, pin, 'Explicit delivery changed the accepted source binding');
          const bindingsAfterDelivery = images.map(image => representation(root, image, original.get(image.path)!,
            image.path === gitFile ? pinAfterDelivery : undefined, stage === 'regrow' ? cut : fileBytes));
          const disk = [];
          for (const image of images) {
            const path = join(root, image.path);
            const body = await digestFile(path);
            const physical = assertPhysicalMode(statSync(path), image.mode, path);
            assert.deepEqual(body, image.body, `Real delivery mismatch for ${stage}/${image.path}`);
            disk.push({ path: image.path, ...body, physical });
          }
          {
            using db = stateDb(root);
            assert.deepEqual(readTeamDelivery(db, goalId, deliveryKey), delivered, `durable-${deliveryKey}`);
          }
          verifyGit();
          const group = `KeepVersion${phase}Branch`;
          const expert = `KeepVersion${phase}Expert`;
          await createBranch(coordinator, group, [expert]);
          let warmRoot = '';
          await dispatch(coordinator, [item(expert)], async keep => {
            assert.equal(branch(root, group).fork, mainRevision);
            warmRoot = (await writersDrained(provider, group, keep.ctx.cwd)).rootIdentity;
            for (const image of images) assert.equal(statSync(join(keep.ctx.cwd, image.path)).size, image.body.bytes);
          })[0]!;
          versions.push({ stage, authorRevision, mainRevision, images, group, expert, deliveryKey, warmRoot });
          ctx.record(`delivered-${stage}`, { authorRevision, mainRevision, revisions, mounted, delivered, disk, bindingsAfterDelivery,
            git: { before: gitBeforeDelivery, after: gitAfterDelivery, pin: pinAfterDelivery } });
          priorMain = mainRevision;
          delete progress.pending;
        }

        const stage = stages[phase];
        if (!stage) return;
        await dispatch(coordinator, [item(writers[phase]!)], async author => {
          assert.notEqual(author.ctx.cwd, coordinator.ctx.cwd);
          assert.equal(branch(root, writerGroup).head, priorAuthor);
          if (stage === 'base') assert.deepEqual(mountedFiles(author.ctx.cwd), expectedPaths);
          const before = catalog(root);
          const gitBeforeSave = representation(root, gitInput, gitBody);
          const statBefore = await provider.stats();
          const images: Image[] = [];
          for (const [variant, path] of paths.entries()) {
            const oracle = oracles.get(path)!;
            const mounted = join(author.ctx.cwd, path);
            if (stage === 'base') {
              if (path === savedFile) await writeFrom(oracle, mounted, 0, fileBytes, true);
            } else if (stage === 'dense') {
              const scratch = join(folder, 'dense-suffix');
              await writePatternFile(scratch, grown - denseStart, 0xbe52a31b + variant);
              try { await writeFrom(scratch, mounted, denseStart, grown - denseStart, false, oracle); }
              finally { await rm(scratch); }
            } else {
              const write = edits(stage, variant);
              await patch(oracle, write, stage === 'regrow');
              await patch(mounted, write, stage === 'regrow');
            }
            const mode = path === gitFile ? gitMode : fileMode;
            const image = await expectedImage(oracle, path, stage, mode, stage === 'base' ? original.get(path)! : undefined);
            assert.equal(image.body.bytes, stage === 'regrow' || stage === 'dense' ? grown : fileBytes);
            images.push(image);
          }
          const changedPaths = stage === 'base' ? [savedFile] : [...paths];
          const view = await writersDrained(provider, writerGroup, author.ctx.cwd);
          const ready = fields(await author.execute('handoff', { outcome: 'ready', summary: `Save ${stage} large-file versions`,
            opKey: `ready-${stage}`, paths: changedPaths }), { state: 'succeeded', disposition: 'saved' }, `ready-${stage}`);
          const authorRevision = branch(root, writerGroup).head!;
          assert.notEqual(authorRevision, priorAuthor);
          fields(ready.save, { state: 'saved', head: authorRevision, paths: changedPaths }, `save-${stage}`);
          const after = catalog(root);
          const added = addedStorage(before, after);
          const gitAfterSave = representation(root, gitInput, gitBody);
          const bindings = images.map(image => representation(root, image, original.get(image.path)!,
            image.path === gitFile ? pin : undefined, stage === 'regrow' ? cut : fileBytes));
          if (stage !== 'base' && stage !== 'dense') {
            assert.equal(added.loose, 0, 'A local edit installed a full loose object');
            assert.equal(after.deltaRows - before.deltaRows, paths.length, 'Expected one independent delta per source');
            assert(added.usedPagesBytes + added.loose < fileBytes && added.logical < fileBytes,
              'Local edits used a full file worth of newly persistent bytes');
            assert(added.allocated !== null && added.allocated < fileBytes,
              'Physical occupation could not be measured or grew by a full file');
          }
          const rootRow = assertRevision(root, fixedBaseline, goalId, authorRevision, images);
          const statAfter = await provider.stats();
          ctx.record(`saved-${stage}`, { authorRevision, rootRow, ready, images, bindings, before, after, added, gitBeforeSave, gitAfterSave,
            provider: { instance, rootIdentity: view.rootIdentity, gitReadBytes: statAfter.gitReadBytes - statBefore.gitReadBytes,
              gitWindowFileBytes: statAfter.gitWindowFileBytes, gitWindowFilePeakBytes: statAfter.gitWindowFilePeakBytes,
              temporaryFileHighWaterBytes: statAfter.temporaryFileHighWaterBytes,
              temporaryAllocatedHighWaterBytes: statAfter.temporaryAllocatedHighWaterBytes, budgetPeak: statAfter.budget.peak } });
          priorAuthor = authorRevision;
          progress.pending = { stage, images, authorRevision, instance, rootIdentity: view.rootIdentity };
        })[0]!;
      })[0]!;
      await stopped(root, teamName);
    }
    assert.equal(versions.length, stages.length);
    const persisted = catalog(root);
    // Use the actual managed route again, after all newer versions and delivery receipts exist.
    await dispatch(main, [item(teamName)], async coordinator => {
      const provider = coordinator.observeWorkspace?.();
      assert(provider);
      const status = await provider.status();
      assert.notEqual(status.instance, instance, 'Historical reopen reused the original provider');
      const pin = gitProtection(root, fixedBaseline, head, oid, gitBody);
      assert.equal(pin.provider, status.instance);
      // Read the exact Git source after all deliveries, not a same-digest loose preimage.
      const source = (() => {
        using db = objectsDb(root);
        return findGitBlobSource(db, fixedBaseline.rootIdentity, gitBody.digest, fileBytes);
      })();
      assert(source && source.oid === oid && source.common_identity === pin.row.common_identity);
      const hash = createHash('sha256');
      let streamed = 0;
      await streamGitBlobAsync(source, bytes => { streamed += bytes.length; hash.update(bytes); }, { signal: AbortSignal.timeout(120_000) });
      const exactGit = { bytes: streamed, digest: hash.digest('hex') };
      assert.deepEqual(exactGit, gitBody);
      ctx.record('protected-git-after-deliveries', { exactGit, pin, representation: representation(root, gitInput, gitBody) });
      for (const version of versions) {
        const { stage, mainRevision, authorRevision, group, expert, images, deliveryKey, warmRoot } = version;
        const bindings = images.map(image => representation(root, image, original.get(image.path)!,
          image.path === gitFile ? pin : undefined, stage === 'regrow' ? cut : fileBytes));
        const roots = [authorRevision, mainRevision].map(revision => assertRevision(root, fixedBaseline, goalId, revision, images));
        await dispatch(coordinator, [item(expert)], async history => {
          assert.equal(branch(root, group).head, mainRevision);
          const view = await writersDrained(provider, group, history.ctx.cwd);
          assert.notEqual(view.rootIdentity, warmRoot);
          const read = [];
          for (const image of images) read.push({ path: image.path, ...await nativeRead(provider, group, history.ctx.cwd, image) });
          using db = stateDb(root);
          const delivery = readTeamDelivery(db, goalId, deliveryKey);
          fields(delivery, { state: 'delivered', revision: mainRevision }, `reopened-${deliveryKey}`);
          ctx.record(`reopened-${stage}`, { authorRevision, mainRevision, roots, bindings, read, delivery,
            provider: { before: instance, after: status.instance, pid: status.pid, epoch: status.epoch, backend: status.backend,
              warmRoot, coldRoot: view.rootIdentity } });
        })[0]!;
      }
    })[0]!;
    await stopped(root, teamName);
    const afterReopen = catalog(root);
    for (const field of ['fullRows', 'gitRows', 'blobBytes', 'deltaRows', 'descriptorBytes', 'loose'] as const) {
      assert.deepEqual(afterReopen[field], persisted[field], `Cold read changed durable representation: ${field}`);
    }
    verifyGit();
    ctx.record('final-storage-and-git', { persisted, afterReopen, head, indexSha256: sha256(index), notices,
      versions: versions.map(({ stage, authorRevision, mainRevision }) => ({ stage, authorRevision, mainRevision })) });
  }, (message, kind) => notices.push({ message, kind }));
}

export async function case14(ctx: VfsCaseContext) {
  const area = sandbox();
  try {
    const physical = worktreeCapabilities(area.dir);
    const fs = statfsSync(area.dir);
    const available = fs.bsize * fs.bavail;
    const memory = totalmem();
    const minAvailable = 16 * GiB;
    ctx.record('capacity', { directory: area.dir, filesystem: fs.type, blockBytes: fs.bsize, available, minAvailable, memory, physical,
      workload: { fileBytes, windowBytes, forkCount, nonRepeatingSeeds: [0x180ad411, 0x6a25e01b, 0x42bcbc81, 0xbe52a31b, 0xbe52a31c] } });
    assert(physical.volume && !physical.issue, 'No verified local fixture volume');
    assert(available >= minAvailable, 'T-A14 needs 16 GiB available on the disposable fixture volume');
    assert(memory >= 2 * GiB, 'T-A14 full-array compatibility reader needs at least 2 GiB host memory');
    await cloneControl(ctx, area.dir);
    const standalone = area.folder('standalone');
    await unprotectedGit(ctx, standalone);
    await rm(standalone, { recursive: true });
    await savedVersions(ctx, area.folder('project'), area.dir);
    area[Symbol.dispose]();
  } catch (error) {
    // Retain the disposable repository and sealed receipts for independent QA; the
    // managed and standalone provider lifecycles above already ran their cleanup.
    ctx.record('retained-disposable-fixture', { directory: area.dir });
    throw error;
  }
}

if (import.meta.main) {
  const [action, root, digest, wantedSize, rangeStart, rangeLength] = process.argv.slice(2);
  assert(action === '--full-reader' && root && digest && wantedSize && rangeStart && rangeLength);
  const size = Number(wantedSize), start = Number(rangeStart), bytes = Number(rangeLength);
  // Only the public full-array caller owns a whole body, one subprocess at a time.
  const read = withContentReader(root, reader => {
    const representation = reader.locate(digest, size).kind;
    const range = reader.readRange(digest, size, start, bytes);
    const body = reader.read(digest, size);
    assert(Buffer.isBuffer(body) && body.length === size);
    return { representation, body: { bytes: body.length, digest: sha256(body) }, range: { start, bytes: range.length, sha256: sha256(range) } };
  });
  console.log(JSON.stringify(read));
}
