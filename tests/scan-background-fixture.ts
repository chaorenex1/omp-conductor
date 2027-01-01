import { strict as assert } from 'node:assert';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { currentGoalFormat, latestControlGoal, readControlBoard } from '../src/storage/control-db.ts';
import { merklePageTable } from '../src/storage/merkle-pages.ts';

export const MiB = 1024 * 1024;
export const generated = 'generated';
export const largePath = `${generated}/zz-large.dat`;
const block = 64 * 1024;
const sizes = [128, 512, 4096, 16 * 1024, 49 * 1024] as const;
const fileMode = 0o100644;

export type Image = { object: string; size: number; mode: number };
export type Files = Map<string, Image>;

export function writeImage(root: string, path: string, size: number, generation: number): Image {
  const chunk = Buffer.allocUnsafe(Math.min(size, block));
  const seed = createHash('sha256').update(`${path}\0${generation}`).digest();
  chunk.fill(seed);
  const hash = createHash('sha256');
  const fd = openSync(join(root, path), 'w');
  try {
    for (let written = 0; written < size;) {
      const length = Math.min(chunk.length, size - written);
      const count = writeSync(fd, chunk, 0, length);
      assert(count > 0, `Could not write ${path}`);
      hash.update(chunk.subarray(0, count));
      written += count;
    }
  } finally { closeSync(fd); }
  return { object: hash.digest('hex'), size, mode: fileMode };
}

export function gitState(root: string) {
  return { head: git(root, ['rev-parse', 'HEAD']).text(), index: readFileSync(join(root, '.git', 'index')) };
}

export function scanFixture(count: number, largeBytes: number, profile: 'mixed' | 'small' = 'mixed') {
  const root = mkdtempSync(join(tmpdir(), 'omp-scan-background-'));
  const dispose = () => rmSync(root, { recursive: true, force: true });
  try {
    git(root, ['init', '-q', '--initial-branch=main', '--template=']).check();
    git(root, ['config', 'core.autocrlf', 'false']).check();
    writeFileSync(join(root, '.gitignore'), `/${generated}/\n`);
    const initial: Files = new Map();
    for (let i = 0; i < count; i++) {
      const dir = `${generated}/${String(Math.floor(i / 128)).padStart(5, '0')}`;
      if (i % 128 === 0) mkdirSync(join(root, dir), { recursive: true });
      const path = `${dir}/file-${String(i).padStart(6, '0')}.dat`;
      initial.set(path, writeImage(root, path, profile === 'small' ? 512 : sizes[i % sizes.length]!, 0));
    }
    if (largeBytes) initial.set(largePath, writeImage(root, largePath, largeBytes, 0));
    // Generated inputs belong to real scans, not the committed baseline.
    git(root, ['add', '--', '.gitignore']).check();
    git(root, ['-c', 'user.name=Scan Fixture', '-c', 'user.email=scan@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-qm', 'initial', '--', '.gitignore']).check();
    const originalGit = gitState(root);
    return {
      root, initial, checkGit: () => assert.deepEqual(gitState(root), originalGit), [Symbol.dispose]: dispose,
      rewrite(generation: number, base: Files = initial, paths: Iterable<string> = base.keys()) {
        const expected = new Map(base);
        for (const path of paths) expected.set(path, writeImage(root, path, base.get(path)!.size, generation));
        return expected;
      },
    };
  } catch (error) { dispose(); throw error; }
}

export const databasePath = (root: string) => join(root, '.omp', 'conductor', 'state.db');

export function inspectSqlite<T>(root: string, inspect: (db: Database) => T): T {
  using db = new Database(databasePath(root), { readonly: true, strict: true });
  return db.transaction(() => inspect(db)).deferred();
}

export function countRows(db: Database, table: string, where = '1') {
  if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) return 0;
  return db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get()!.n;
}

export interface PageStorage { pages: number; encodedBytes: number; maxPageBytes: number; }
export interface VersionRootEvidence { mapping: string; rootSeal: string; parentRootSeal: string | null; }

export function pageStorage(db: Database): PageStorage {
  return db.query<PageStorage, []>(
    `SELECT count(*) AS pages, coalesce(sum(length(body)),0) AS encodedBytes,
      coalesce(max(length(body)),0) AS maxPageBytes FROM ${merklePageTable}`).get()!;
}

export function versionRoot(db: Database, goalId: string, revision: string): VersionRootEvidence {
  const row = db.query<VersionRootEvidence, [string, string]>(
    `SELECT mapping,seal AS rootSeal,parent_seal AS parentRootSeal
      FROM workspace_version_roots WHERE goal_id=? AND revision=?`).get(goalId, revision);
  assert(row, `Missing immutable page root for ${revision}`);
  return row;
}

export function confirmed(root: string, format = currentGoalFormat) {
  return inspectSqlite(root, db => {
    const row = latestControlGoal(db).get()!;
    assert.equal(row.format, format);
    const ws = readControlBoard(row).workspace!;
    return {
      goalId: ws.goalId, epoch: ws.runEpoch, owner: ws.coordinator?.session, baseline: ws.baselineId,
      head: ws.head, real: ws.realRev, history: ws.inputHistory,
      baselines: countRows(db, 'workspace_baselines'),
      scans: countRows(db, 'workspace_input_scans', 'state<2'),
      stagingBaselines: countRows(db, 'workspace_baseline_captures'),
      stagedBaselineBodies: countRows(db, 'workspace_baseline_captures', `metadata IS NOT NULL AND
        (payload IS NOT NULL OR EXISTS (SELECT 1 FROM workspace_baseline_payloads p WHERE p.id=workspace_baseline_captures.id
          AND p.goal_id=workspace_baseline_captures.goal_id))`),
      realSteps: countRows(db, 'workspace_input_steps', "chain='real'"),
      externalSteps: countRows(db, 'workspace_input_steps', "chain='external'"),
      revisions: countRows(db, 'workspace_versions', "kind<>'baseline'"),
      chunks: countRows(db, 'workspace_version_stage_chunks', `EXISTS (SELECT 1 FROM workspace_version_stages s
        WHERE s.goal_id=workspace_version_stage_chunks.goal_id AND s.revision=workspace_version_stage_chunks.revision)`),
    };
  });
}

export function confirmedInput(root: string) {
  const { epoch: _epoch, owner: _owner, scans: _scans, stagingBaselines: _pending,
    stagedBaselineBodies: _bodies, chunks: _chunks, ...visible } = confirmed(root);
  return visible;
}

export function assertImages(images: Iterable<[string, { object: string | null; size: number; mode: number }]>, expected: Files) {
  const visible = new Map([...images].filter(([path, image]) => path.startsWith(`${generated}/`) && image.mode !== 0o040000));
  assert.equal(visible.size, expected.size);
  for (const [path, image] of expected) {
    const entry = visible.get(path);
    assert(entry, `Missing image for ${path}`);
    assert.equal(entry.size, image.size, path);
    assert.equal(entry.object, image.object, path);
    assert.equal(entry.mode, image.mode, path);
  }
}

export async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const data of createReadStream(path)) hash.update(data);
  return hash.digest('hex');
}

export async function assertPhysicalImages(cwd: string, expected: Files) {
  let files = 0;
  async function visit(prefix: string) {
    for (const entry of readdirSync(join(cwd, prefix), { withFileTypes: true })) {
      const path = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) { await visit(path); continue; }
      const image = expected.get(path);
      assert(entry.isFile() && image, `Unexpected file ${path}`);
      assert.equal(await hashFile(join(cwd, path)), image.object, path);
      files++;
    }
  }
  await visit(generated);
  assert.equal(files, expected.size);
}
