import { afterAll, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { directoryIdentity, type GitRepository } from '../src/baseline/baseline-git.ts';
import { initializeContentObjects, readContent, withContentReader, withContentWriter, writeContent } from '../src/storage/content-objects.ts';
import { captureGitSources } from '../src/storage/git-blob-sources.ts';
import { contentBoundary, contentCatalog, contentCatalogPath, contentDigest, contentFixture, contentRow,
  looseContentPath } from './content-interoperability-fixture.ts';
import vectors from './fixtures/content-d1-vector.json';

const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1');
const root = resolve(import.meta.dir, '..');
let build: string | undefined;
let executable: string | undefined;

afterAll(() => {
  if (build) rmSync(build, { recursive: true, force: true });
});

function compileFixture() {
  if (executable) return executable;
  build ??= mkdtempSync(join(tmpdir(), 'omp-clone-core-'));
  const fixture = join(root, 'tests', 'workspace-core.cpp');
  const core = join(root, 'native', 'workspace', 'core.cpp');
  const output = join(build, process.platform === 'win32' ? 'clone-core.exe' : 'clone-core');
  let command: string[];
  if (process.platform === 'win32') {
    const script = join(build, 'compile.cmd');
    let setup = '';
    if (process.env.VSCMD_ARG_TGT_ARCH?.toLowerCase() !== 'x64' || !Bun.which('cl.exe')) {
      const vswhere = join(process.env['ProgramFiles(x86)'] ?? '', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
      if (!existsSync(vswhere)) throw new Error('The checkpoint clone fixture requires MSVC x64 build tools (vswhere not found).');
      const result = Bun.spawnSync([vswhere, '-latest', '-products', '*', '-requires',
        'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-find', 'VC\\Auxiliary\\Build\\vcvars64.bat']);
      const vcvars = result.stdout.toString().trim();
      if (result.exitCode !== 0 || !vcvars) throw new Error('The checkpoint clone fixture could not locate vcvars64.bat.');
      setup = `call "${vcvars}" >nul || exit /b 1\r\n`;
    }
    writeFileSync(script, `@echo off\r\nsetlocal\r\nset VSCMD_SKIP_SENDTELEMETRY=1\r\n${setup}` +
      `cl /nologo /std:c++17 /EHsc /utf-8 /DNOMINMAX /DOMP_WORKSPACE_CLONE_TEST "${fixture}" "${core}" /Fe:"${output}" /link bcrypt.lib\r\n`);
    command = [process.env.ComSpec ?? 'cmd.exe', '/d', '/c', 'compile.cmd'];
  } else {
    const platform = process.platform === 'darwin' ? ['-framework', 'CoreFoundation', '-framework', 'CoreServices'] : ['-lcrypto'];
    command = [process.env.CXX ?? 'c++', '-std=c++17', '-pthread', '-D_FILE_OFFSET_BITS=64', '-DOMP_WORKSPACE_CLONE_TEST',
      fixture, core, '-o', output, '-lsqlite3', ...platform];
  }
  const result = Bun.spawnSync(command, { cwd: build, timeout: 60_000 });
  if (result.exitCode !== 0) throw new Error(`Could not compile checkpoint clone fixture:\n${result.stdout}${result.stderr}`);
  return executable = output;
}

function exercise(name: string, overrides?: NodeJS.ProcessEnv, ...args: string[]) {
  const env = overrides ? { ...process.env, ...overrides } : process.env;
  const result = Bun.spawnSync([compileFixture(), name, ...args], { env, timeout: 20_000 });
  const stdout = result.stdout.toString();
  if (result.exitCode !== 0) throw new Error(`${name} exited ${result.exitCode}:\n${stdout}${result.stderr}`);
  process.stdout.write(stdout);
  return stdout;
}

live('checkpoint native clone', () => {
  const evidence = exercise('checkpoint-native-clone');
  expect(evidence).toContain('PASS checkpoint native clone bytes, truncate/regrow and same-digest race');
  const attempts = [...evidence.matchAll(/^CLONE method=\S+ outcome=(\d+) bytes=(\d+) code=(\d+) native=(\d+) digest=[a-f0-9]{64}$/gm)];
  expect(attempts).toHaveLength(2); // Both the dense overwrite and truncate/regrow tried the real clone path.
  for (const [, outcome, bytes, code, native] of attempts) {
    if (outcome === '0') {
      expect(Number(bytes)).toBeGreaterThan(0);
      expect([code, native]).toEqual(['0', '1']);
    } else {
      expect(['1', '2', '3']).toContain(outcome!);
      expect(bytes).toBe('0');
      expect(Number(code)).toBeGreaterThan(0);
    }
  }
  expect(evidence).toContain(attempts.some(([, outcome]) => outcome === '0') ?
    'PASS real checkpoint clone hit' : 'SKIP real checkpoint clone hit');
}, 90_000);

live('clone fallback and failure', () => {
  const evidence = exercise('clone-fallback-and-failure');
  expect(evidence).toContain('PASS clone fallback and failure preserved confirmed journal, source and retry');
  expect(evidence).toMatch(/PASS real volume fallback|SKIP real unsupported-path evidence/);
  const volume = process.env.OMP_WORKSPACE_CLONE_FALLBACK_DIR ?? (
    process.platform === 'linux' && existsSync('/dev/shm') &&
    statSync('/dev/shm').dev !== statSync(process.env.OMP_WORKSPACE_CLONE_TEST_DIR ?? tmpdir()).dev ? '/dev/shm' : undefined);
  if (!evidence.includes('PASS real volume fallback') && volume) {
    expect(exercise('clone-fallback-and-failure', { OMP_WORKSPACE_CLONE_TEST_DIR: volume })).toContain('PASS real volume fallback');
  }
}, 90_000);

type ContentVector = Omit<(typeof vectors)[number], 'baseByte' | 'fragments'>;
const patchVector = vectors[0]!;
const truncateVector = vectors[1]!;
const fullBlob = Buffer.from('004431007f80ff', 'hex');

function patchBytes() {
  const patch = Buffer.alloc(patchVector.size);
  patch.fill(patchVector.baseByte, 0, patchVector.visible);
  patch.fill(0, 4095, 4106);
  patch.fill(113, contentBoundary - 6, contentBoundary + 6);
  patch.fill(113, contentBoundary + 140, contentBoundary + 146);
  assert.equal(contentDigest(patch), patchVector.digest);
  return patch;
}

function overlappingVector(patch: Buffer) {
  const boundary = contentBoundary;
  const bytes = Buffer.alloc(patch.length + 17);
  patch.copy(bytes, 0, 0, boundary + 145);
  bytes.fill(0, boundary - 5, boundary - 2);
  bytes.fill(114, boundary - 2, boundary + 2);
  bytes.fill(115, boundary + 141, boundary + 144);
  // Encode independently of either production codec. The split crosses the fixed
  // file grid and the last fragment preserves data beyond the base's visible prefix.
  const fields = [
    [4095, 11, null],
    [boundary - 6, 1, 'q'],
    [boundary - 5, 3, null],
    [boundary - 2, 2, 'rr'],
    [boundary, 6, 'rrqqqq'],
    [boundary + 140, 5, 'qsssq'],
  ] as const;
  const ranges = Buffer.alloc(49 * fields.length);
  for (const [index, [start, length, body]] of fields.entries()) {
    const record = 49 * index;
    ranges.writeBigUInt64LE(BigInt(start), record + 1);
    ranges.writeBigUInt64LE(BigInt(length), record + 9);
    if (body !== null) {
      ranges[record] = 1;
      ranges.write(contentDigest(Buffer.from(body)), record + 17, 32, 'hex');
    }
  }
  const digest = contentDigest(bytes);
  const { baseDigest, baseSize, visible } = patchVector;
  const header = ['D1', digest, bytes.length, 0, baseDigest, baseSize, visible, '', '', '', ''];
  const vector: ContentVector = { digest, size: bytes.length, baseDigest, baseSize, visible, ranges: ranges.toString('hex'),
    seal: contentDigest(Buffer.concat([Buffer.from(header.join('\n')), ranges])) };
  return { bytes, vector };
}

function deltaRow(db: Database, digest: string) {
  return db.query(`SELECT digest,size,version,base_kind AS baseKind,base_digest AS baseDigest,base_size AS baseSize,visible,
    git_pin AS pin,git_commit AS "commit",git_oid AS oid,typeof(ranges) AS rangeType,lower(hex(ranges)) AS ranges,seal
    FROM content_deltas WHERE digest=?`).get(digest);
}

function assertDeltaVector(root: string, db: Database, vector: ContentVector, bytes: Buffer) {
  const { digest, size, baseDigest, baseSize, visible, ranges, seal } = vector;
  expect(deltaRow(db, digest)).toEqual({
    digest, size, version: 1, baseKind: 0, baseDigest, baseSize, visible, pin: '', commit: '', oid: '', rangeType: 'blob', ranges, seal,
  });
  expect(contentRow(db, digest)).toBeNull();
  expect(existsSync(looseContentPath(root, digest))).toBeFalse();
  expect(readContent(root, digest, size)).toEqual(bytes);
  withContentReader(root, reader => {
    expect(reader.locate(digest, size)).toEqual({ kind: 'delta', size, seal });
    for (const offset of [0, 4093, contentBoundary - 7, visible - 2, contentBoundary + 138, size - 3, size]) {
      if (offset > size) continue;
      const length = Math.min(23, size - offset);
      expect(reader.readRange(digest, size, offset, length)).toEqual(bytes.subarray(offset, offset + length));
    }
  });
}

live('C++ writes canonical D1 and full objects; a staged TS full writer reuses the D1 winner', () => {
  using fixture = contentFixture();
  const { root } = fixture;
  initializeContentObjects(root);
  using db = contentCatalog(root);
  const patch = patchBytes();
  const { bytes: overlap, vector } = overlappingVector(patch);
  const objects = dirname(looseContentPath(root, patchVector.digest));
  withContentWriter(root, stage => {
    stage({ object: patchVector.digest, size: patch.length, bytes: patch });
    const [temporary] = readdirSync(objects);
    assert(temporary && temporary !== patchVector.digest);
    expect(statSync(join(objects, temporary)).size).toBe(patch.length);
    expect(contentRow(db, patchVector.digest)).toBeNull();
    expect(deltaRow(db, patchVector.digest)).toBeNull();
    expect(exercise('write-content-vectors', undefined, dirname(contentCatalogPath(root)))).toContain(
      'PASS native content vectors persisted full, zero-range and overlapping delta bytes');
    expect(deltaRow(db, patchVector.digest)).toMatchObject({ seal: patchVector.seal });
  });
  expect(readdirSync(objects)).toEqual([patchVector.baseDigest]);
  const base = Buffer.alloc(patchVector.baseSize, patchVector.baseByte);
  expect(contentRow(db, patchVector.baseDigest)).toMatchObject({ kind: 0, bodyType: 'null', size: base.length });
  expect(readContent(root, patchVector.baseDigest)).toEqual(base);
  const blobDigest = contentDigest(fullBlob);
  expect(contentRow(db, blobDigest)).toMatchObject({ kind: 1, bodyType: 'blob', bodySize: fullBlob.length });
  expect(readContent(root, blobDigest)).toEqual(fullBlob);
  assertDeltaVector(root, db, patchVector, patch);
  assertDeltaVector(root, db, truncateVector, base.subarray(0, truncateVector.size));
  assertDeltaVector(root, db, vector, overlap);
}, 90_000);

live('C++ reads TS D1 and full winners and rejects a warm non-hit fragment despite a full decoy', () => {
  using fixture = contentFixture();
  const { root } = fixture;
  initializeContentObjects(root);
  using db = contentCatalog(root);
  const patch = patchBytes();
  const base = Buffer.alloc(patchVector.baseSize, patchVector.baseByte);
  const truncated = base.subarray(0, truncateVector.size);
  expect(writeContent(root, base)).toBe(patchVector.baseDigest);
  expect(writeContent(root, truncated)).toBe(truncateVector.digest);
  expect(writeContent(root, fullBlob)).toBe(contentDigest(fullBlob));
  for (const fragment of patchVector.fragments) {
    expect(writeContent(root, Buffer.alloc(fragment.size, fragment.byte))).toBe(fragment.digest);
  }
  const { digest, size, baseDigest, baseSize, visible, ranges, seal } = patchVector;
  db.run(`INSERT INTO content_deltas(digest,size,version,base_kind,base_digest,base_size,visible,git_pin,git_commit,git_oid,ranges,seal)
    VALUES (?,?,1,0,?,?,?,'','','',?,?)`, [digest, size, baseDigest, baseSize, visible, Buffer.from(ranges, 'hex'), seal]);
  const winner = contentRow(db, truncateVector.digest);
  assert(winner?.kind === 0);
  const location = dirname(contentCatalogPath(root));
  expect(exercise('write-content-vectors', undefined, location)).toContain('PASS native content vectors persisted');
  expect(deltaRow(db, truncateVector.digest)).toBeNull();
  expect(contentRow(db, truncateVector.digest)).toEqual(winner);
  expect(readContent(root, truncateVector.digest)).toEqual(truncated);
  assertDeltaVector(root, db, patchVector, patch);

  const decoy = looseContentPath(root, digest);
  writeFileSync(decoy, patch, { flag: 'wx' });
  expect(exercise('read-content-vectors', undefined, location)).toContain(
    'PASS native rejected a corrupted non-hit fragment after warm reads');
  withContentReader(root, reader => {
    expect(() => reader.readRange(digest, size, 0, 1)).toThrow(/digest/);
    expect(() => reader.verify(digest, size)).toThrow(/digest/);
  });
  expect(() => writeContent(root, patch)).toThrow(/digest/);
  expect(contentRow(db, digest)).toBeNull();
  expect(deltaRow(db, digest)).toMatchObject({ seal });
  expect(readFileSync(decoy)).toEqual(patch);
  expect(readContent(root, truncateVector.digest)).toEqual(truncated);

  const fragment = patchVector.fragments[0]!;
  expect(db.run('UPDATE content_objects SET id=9007199254740992,body=? WHERE digest=?',
    [Buffer.alloc(fragment.size, fragment.byte), fragment.digest]).changes).toBe(1);
  expect(exercise('read-vector-with-unsafe-fragment-id', undefined, location)).toContain(
    'PASS native rejected a required fragment with an unsafe row ID');
  expect(() => withContentReader(root, reader => reader.readRange(digest, size, 0, 1))).toThrow(/catalog row/);
}, 120_000);

live('an unsafe generated fragment ID does not publish a native checkpoint', () => {
  expect(exercise('checkpoint-rejects-unsafe-row-id')).toContain(
    'PASS unsafe generated fragment row ID rolled back without publishing a checkpoint');
}, 90_000);

live('Git-backed flush retries an unrelated edit', () => {
  const git = Bun.which('git');
  if (!git) throw new Error('Git is required for the native checkpoint fixture.');
  const directory = mkdtempSync(join(tmpdir(), 'omp-clone-git-'));
  try {
    const repo = realpathSync(directory);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
    const run = (args: string[], stdin?: Buffer) => {
      const result = Bun.spawnSync([git, ...args], { env, stdin, timeout: 5_000 });
      if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
      return result.stdout.toString().trim();
    };
    run(['init', '--bare', '--object-format=sha1', '--template=', repo]);
    const gitDir = ['--git-dir', repo];
    const original = Buffer.alloc(8193, 'g');
    const oid = run([...gitDir, 'hash-object', '-w', '--stdin'], original);
    const tree = run([...gitDir, 'mktree'], Buffer.from(`100644 blob ${oid}\tclone.bin\n`));
    const commit = run([...gitDir, '-c', 'user.name=Clone Test', '-c', 'user.email=clone@example.test',
      '-c', 'commit.gpgsign=false', 'commit-tree', tree, '-m', 'clone fixture']);
    run([...gitDir, 'update-ref', 'refs/heads/fixture', commit]);

    using fixture = contentFixture();
    const { root: workspace } = fixture;
    const rootIdentity = directoryIdentity(workspace), commonIdentity = directoryIdentity(repo);
    const repository: GitRepository = { worktree: workspace, gitDir: repo, commonDir: repo, scope: '', objectFormat: 'sha1',
      worktreeIdentity: rootIdentity, gitIdentity: commonIdentity, commonIdentity, indexPath: join(repo, 'index') };
    initializeContentObjects(workspace);
    const digest = contentDigest(original);
    const sources = captureGitSources(workspace, repository, [{ path: 'clone.bin', oid, mode: 0o100644 }]);
    expect(sources.get(oid)).toEqual({ object: digest, size: original.length });
    using catalog = contentCatalog(workspace);
    expect(contentRow(catalog, digest)).toBeNull();
    expect(existsSync(looseContentPath(workspace, digest))).toBeFalse();
    writeContent(workspace, Buffer.from('unrelated'));
    expect(exercise('git-flush-retry', {
      ...env,
      OMP_WORKSPACE_GIT_EXE: realpathSync(git),
      OMP_WORKSPACE_GIT_COMMON_DIR: repo,
      OMP_WORKSPACE_GIT_COMMON_IDENTITY: commonIdentity,
      OMP_WORKSPACE_GIT_OBJECT_FORMAT: 'sha1',
      OMP_WORKSPACE_GIT_ROOT_IDENTITY: rootIdentity,
    }, dirname(contentCatalogPath(workspace)))).toContain('PASS Git-backed flush retained matching file revisions under repeated edits');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 90_000);
