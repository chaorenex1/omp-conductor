import { strict as assert } from 'node:assert';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, mkdtempSync, openSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { digest, directoryIdentity, git, inspectRepository } from '../src/baseline/baseline-git.ts';
import { gitProtectionSchema } from '../src/storage/git-protection.ts';
import { createObjectSchema } from '../src/storage/object-schema.ts';

const executable = process.argv[2] && realpathSync(resolve(process.argv[2]));
const installedGit = Bun.which('git');
assert(executable && installedGit, 'Pass the compiled native Git reader fixture; Git must be installed.');
const gitExe = realpathSync(installedGit);
const root = realpathSync(mkdtempSync(join(tmpdir(), 'omp-native-git-reader-')));

async function exercise(args: string[], env = process.env, deadline = 8_000) {
  const child = Bun.spawn([executable!, ...args], {
    cwd: root, env, stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(deadline), windowsHide: true,
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  assert.equal(code, 0, `${args[0]}: ${stderr}`);
  assert.match(stdout, /^PASS /);
  console.log(stdout.trimEnd());
}

async function largeReplay() {
  const worktree = join(root, 'large-replay');
  mkdirSync(worktree);
  git(worktree, ['init', '--quiet', '--object-format=sha1']).check();
  const common = realpathSync(join(worktree, '.git'));
  const chunk = Buffer.alloc(1024 * 1024);
  const bodies = [0, 1].flatMap(index => {
    const file = `large-${index}.bin`, size = 128 * chunk.length + 36 + index;
    const fd = openSync(join(worktree, file), 'wx');
    const hash = createHash('sha256');
    try {
      for (let at = 0; at < size; at += chunk.length) {
        const block = chunk.subarray(0, Math.min(size - at, chunk.length));
        block.fill((at / chunk.length + 1 + index) % 251);
        writeFileSync(fd, block);
        hash.update(block);
      }
    } finally { closeSync(fd); }
    return [git(worktree, ['hash-object', '-w', file]).text(), hash.digest('hex'), String(size)];
  });
  await exercise(['large-replay', gitExe, common, directoryIdentity(common), ...bodies], process.env, 20_000);
}

async function exactProtection(format: 'sha1' | 'sha256') {
  const worktree = join(root, `protected-${format}`);
  const project = join(worktree, 'project'), storage = join(project, '.omp', 'conductor');
  mkdirSync(join(project, 'z-last'), { recursive: true });
  const blob = Buffer.alloc(512 * 1024, 'q');
  writeFileSync(join(project, 'z-last', 'large.bin'), blob);
  writeFileSync(join(worktree, 'outside.bin'), Buffer.alloc(blob.length, 'o'));
  for (let i = 0; i < 66; i++) {
    const child = join(project, `a-${i}`);
    mkdirSync(child);
    writeFileSync(join(child, 'name.txt'), String(i));
  }
  git(worktree, ['init', '--quiet', '--ref-format=files', `--object-format=${format}`]).check();
  git(worktree, ['add', '.']).check();
  const commitArgs = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet'];
  git(worktree, [...commitArgs, '-m', 'protected scoped fixture']).check();
  const anchor = inspectRepository(project);
  assert.equal(anchor.kind, 'existing');
  const { repository, rootIdentity, head: commit } = anchor;
  const { commonDir, commonIdentity } = repository;
  const oid = git(worktree, ['rev-parse', `${commit}:project/z-last/large.bin`]).text();
  const outside = git(worktree, ['rev-parse', `${commit}:outside.bin`]).text();
  const secondMember = git(worktree, ['rev-parse', `${commit}:project/a-0/name.txt`]).text();
  const pin = 'a1f1a1f1-1234-4000-8000-0123456789ab', goalId = 'protected-team';
  const ref = `refs/omp-conductor/baselines/${digest(JSON.stringify([rootIdentity, commonIdentity, goalId]))}/${pin}`;
  const refPath = join(commonDir, ref);
  git(worktree, ['update-ref', ref, commit]).check();
  git(worktree, [...commitArgs, '--allow-empty', '-m', 'advance HEAD past immutable pin']).check();
  assert.notEqual(git(worktree, ['rev-parse', 'HEAD']).text(), commit);
  mkdirSync(storage, { recursive: true });
  using db = new Database(join(storage, 'state.db'));
  db.exec(`PRAGMA journal_mode=WAL;
    ${gitProtectionSchema};
    CREATE TABLE goals(id INTEGER PRIMARY KEY, goal_format INTEGER NOT NULL, snapshot TEXT NOT NULL);
    CREATE TABLE workspace_baselines(goal_id TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE workspace_baseline_reviews(goal_id TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL);`);
  const projectBinding = { root: project, rootIdentity, repository };
  const setBoard = (board: unknown) => db.run('INSERT OR REPLACE INTO goals (id,goal_format,snapshot) VALUES(1,11,?)', [JSON.stringify({ board })]);
  db.run('INSERT INTO workspace_git_protections VALUES(?,?,?,?,?,?,?,?)',
    [pin, goalId, rootIdentity, commonDir, commonIdentity, format, commit, 'accepted']);
  db.run('INSERT INTO workspace_baselines VALUES(?,?)', [goalId, JSON.stringify({ head: commit })]);
  setBoard({ workspace: { ...projectBinding, goalId, gitProtection: pin, baselineId: 'pinned-fixture' } });
  const packed = ['protected', gitExe, commonDir, commonIdentity, project, rootIdentity, format, pin,
    commit, oid, digest(blob), String(blob.length), outside, secondMember];
  await exercise([...packed, 'accepted', refPath]);
  git(worktree, ['update-ref', 'refs/heads/symbolic-test', commit]).check();
  git(worktree, ['symbolic-ref', ref, 'refs/heads/symbolic-test']).check();
  await exercise([...packed, 'symbolic']);
  git(worktree, ['update-ref', '--no-deref', ref, commit]).check();
  git(worktree, ['pack-refs', '--all']).check();
  git(worktree, ['gc', '--prune=now']).check();
  db.transaction(() => {
    setBoard({ closed: true, workspaceRemoved: { goalId, gitProtection: pin, at: 1, anchor: projectBinding } });
    db.run("UPDATE workspace_git_protections SET phase='removed' WHERE id=?", [pin]);
    db.run('DELETE FROM workspace_baselines WHERE goal_id=?', [goalId]);
  }).immediate();
  await exercise([...packed, 'removed']);
}

try {
  await exercise(['stall']);
  git(root, ['init', '--quiet', '--object-format=sha1']).check();
  const common = realpathSync(join(root, '.git'));
  const identity = directoryIdentity(common);
  const blob = Buffer.alloc(512 * 1024, 'q');
  writeFileSync(join(root, 'large.bin'), blob);
  git(root, ['add', 'large.bin']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'packed fixture']).check();
  const oid = git(root, ['rev-parse', 'HEAD:large.bin']).text();
  git(root, ['gc', '--prune=now']).check();
  const packDir = join(common, 'objects', 'pack');
  const file = readdirSync(packDir).find(name => name.endsWith('.pack'));
  assert(file);

  const catalog = join(root, 'catalog');
  mkdirSync(join(catalog, 'objects'), { recursive: true });
  const manifest = join(catalog, 'manifest');
  using db = new Database(join(catalog, 'objects.db'));
  db.exec('PRAGMA journal_mode=WAL;');
  createObjectSchema(db);
  const rootIdentity = directoryIdentity(root);
  const insert = db.query('INSERT INTO git_blob_sources(digest,size,oid,object_format,common_dir,common_identity,verification) VALUES(?,?,?,?,?,?,?)');
  const files = Array.from({ length: 96 }, (_, index) => {
    const name = `eager-${index}.txt`, body = `fixture-${index}\n`;
    writeFileSync(join(root, name), body);
    return { name, body };
  });
  const ids = git(root, ['hash-object', '-w', '--stdin-paths'], {
    input: files.map(({ name }) => `${name}\n`).join(''),
  }).text().split(/\r?\n/u);
  assert.equal(ids.length, files.length);
  const entries = files.map(({ body }, index) => {
    const hash = digest(body);
    const size = Buffer.byteLength(body), oid = ids[index];
    const verification = digest(JSON.stringify(['git-blob-source-v1', rootIdentity, hash, size, oid, 'sha1', common, identity]));
    insert.run(hash, size, oid, 'sha1', common, identity, verification);
    return `${hash} ${Buffer.byteLength(body)}\n`;
  });
  writeFileSync(manifest, entries.join(''));
  await exercise(['eager', catalog, manifest, join(common, 'config')], { ...process.env, OMP_WORKSPACE_GIT_EXE: gitExe,
    OMP_WORKSPACE_GIT_COMMON_DIR: common, OMP_WORKSPACE_GIT_COMMON_IDENTITY: identity, OMP_WORKSPACE_GIT_OBJECT_FORMAT: 'sha1',
    OMP_WORKSPACE_GIT_ROOT_IDENTITY: rootIdentity });
  const packed = [gitExe, common, identity, oid, digest(blob), String(blob.length)];
  const incremental = git(root, ['multi-pack-index', 'write', '--incremental']);
  if (incremental.code === 129 && /unknown option.*incremental/.test(incremental.detail)) {
    console.log('SKIP incremental MIDX: installed Git cannot write an incremental index');
  } else {
    incremental.check();
    const directory = join(packDir, 'multi-pack-index.d');
    const layers = readdirSync(directory).filter(name => /^multi-pack-index-[0-9a-f]{40}\.midx$/.test(name));
    assert(layers.length > 0, 'Git did not write the incremental MIDX layer');
    await exercise(['incremental-midx', ...packed, ...['multi-pack-index-chain', ...layers].map(name => join(directory, name))]);
  }
  await exercise(['pack-change', ...packed, join(packDir, file)]);
  await largeReplay();
  await exactProtection('sha1');
  await exactProtection('sha256');
} finally {
  rmSync(root, { recursive: true, force: true });
}
