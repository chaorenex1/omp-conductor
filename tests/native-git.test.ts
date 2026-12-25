import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  auditNative, candidateNative, captureNative, checkoutNative, exportNative, initializeNative, NativeConflict,
  publicationNative, publishNative,
} from '../src/native-git.ts';
import type { NativeGoal, Revision } from '../src/model.ts';

const windows = process.platform === 'win32';

function git(root: string, ...args: string[]) {
  const result = Bun.spawnSync(['git', '-c', 'user.name=Native Test', '-c', 'user.email=test@localhost', '-c', 'core.autocrlf=false', ...args], { cwd: root });
  if (result.exitCode) throw new Error(`git ${args[0]}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

async function put(dir: string, path: string, data: string | Uint8Array) {
  const file = join(dir, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, data);
}

async function fixture(run: (f: {
  root: string; initialize: () => Promise<NativeGoal>; dir: (name: string, work?: boolean) => Promise<string>;
}) => Promise<void>) {
  const temp = await mkdtemp(join(tmpdir(), 'conductor-native-'));
  const goals: NativeGoal[] = [];
  const dir = async (name: string, work = false) => {
    const path = join(temp, name);
    await mkdir(path);
    if (work) await put(path, '.git/omp-metadata', 'original checkout metadata');
    return path;
  };
  try {
    const root = await dir('source');
    await run({ root, dir, initialize: async () => {
      const goal = await initializeNative(root);
      goals.push(goal);
      return goal;
    } });
  } finally {
    for (const goal of goals) await rm(dirname(goal.repo), { recursive: true, force: true });
    await rm(temp, { recursive: true, force: true });
  }
}

test('Git baseline models current raw bytes, excludes ignored/control files and does not touch the source index', async () => {
  await fixture(async ({ root, dir, initialize }) => {
    git(root, 'init', '--template=');
    await put(root, '.gitignore', 'node_modules/\nignored*\n');
    await put(root, '.gitattributes', 'text.txt text eol=lf\n');
    await put(root, '.git/info/exclude', 'local.ignore\n');
    await put(root, '.git/info/custom ignore', 'global.ignore\n');
    git(root, 'config', 'core.excludesFile', '.git/info/custom ignore');
    await put(root, 'text.txt', 'committed\n');
    await put(root, 'ignored-tracked', 'tracked\n');
    await put(root, 'removed', 'gone\n');
    await put(root, '.omp/conductor/legacy.db', 'not a delivery artifact');
    git(root, 'add', '-f', '.');
    git(root, 'commit', '-qm', 'initial');
    const sourceHead = git(root, 'rev-parse', 'HEAD');
    await put(root, 'text.txt', 'staged\n');
    git(root, 'add', 'text.txt');
    await put(root, 'text.txt', 'worktree\r\n');
    await rm(join(root, 'removed'));
    await put(root, 'untracked.bin', Uint8Array.of(0, 10, 13, 255));
    await put(root, 'node_modules/pkg/output', 'skip');
    await put(root, 'local.ignore', 'skip');
    await put(root, 'global.ignore', 'skip');
    const before = await readFile(join(root, '.git/index'));
    const goal = await initialize();
    const work = await dir('work', true);
    await put(work, 'old', 'stale checkout contents');
    await checkoutNative(goal, goal.head, work);

    expect((await readdir(work)).sort()).toEqual(['.git', '.gitattributes', '.gitignore', 'ignored-tracked', 'text.txt', 'untracked.bin']);
    expect(await readFile(join(work, 'text.txt'), 'utf8')).toBe('worktree\r\n');
    expect(await readFile(join(work, 'untracked.bin'))).toEqual(Buffer.from([0, 10, 13, 255]));
    expect(await readFile(join(work, '.git/omp-metadata'), 'utf8')).toBe('original checkout metadata');
    const file = join(work, 'text.txt');
    const timestamp = new Date('2000-01-01');
    await utimes(file, timestamp, timestamp);
    await checkoutNative(goal, goal.head, work);
    expect((await stat(file)).mtimeMs).toBe(timestamp.getTime());
    await mkdir(join(work, 'empty'));
    await put(work, 'node_modules/pkg/output', 'not in the checkout');
    await checkoutNative(goal, goal.head, work);
    expect(await readdir(work)).not.toContain('empty');
    expect(await readdir(work)).not.toContain('node_modules');
    await put(work, 'node_modules/pkg/output', 'not in the snapshot');
    await put(work, 'local.ignore', 'excluded by the source Git info/exclude');
    await put(work, 'global.ignore', 'excluded by the source Git core.excludesFile');
    expect(await captureNative(goal, work, goal.head)).toBe(goal.head);
    expect(await readFile(join(root, '.git/index'))).toEqual(before);
    expect(git(root, 'rev-parse', 'HEAD')).toBe(sourceHead);
  });
}, 12000);

test('initialization refuses to turn absent sparse paths into delivery deletions', async () => {
  await fixture(async ({ root, initialize }) => {
    git(root, 'init', '--template=');
    await put(root, 'sparse/file', 'tracked but not materialized');
    git(root, 'add', 'sparse/file');
    git(root, 'update-index', '--skip-worktree', 'sparse/file');
    await rm(join(root, 'sparse/file'));
    await expect(initialize()).rejects.toThrow('sparse/file');
  });
});

test('concurrent selective snapshots preserve binary, deletion and rename endpoints without taking siblings', async () => {
  await fixture(async ({ root, dir, initialize }) => {
    await put(root, 'src/a[1]/old.bin', Uint8Array.of(0, 255));
    await put(root, 'src/a[1]/delete', 'original');
    await put(root, 'src/a[1]-other/edit', 'original');
    const goal = await initialize();
    const work = await dir('work', true);
    await checkoutNative(goal, goal.head, work);
    await rename(join(work, 'src/a[1]/old.bin'), join(work, 'src/a[1]/new.bin'));
    await rm(join(work, 'src/a[1]/delete'));
    await put(work, 'src/a[1]-other/edit', 'other expert');
    const [first, second] = await Promise.all([
      captureNative(goal, work, goal.head, ['src/a[1]']), captureNative(goal, work, goal.head, ['src/a[1]-other']),
    ]);
    await auditNative(goal, goal.head, first, ['src/a[1]']);
    await auditNative(goal, goal.head, second, ['src/a[1]-other']);
    await expect(auditNative(goal, goal.head, first, ['src/a[1]/new.bin'])).rejects.toThrow('范围');
    await expect(auditNative(goal, goal.head, first, ['src/a[1]/delete', 'src/a[1]/old.bin'])).rejects.toThrow('src/a[1]/new.bin');
    await checkoutNative(goal, first, work);
    expect(await readdir(join(work, 'src/a[1]'))).toEqual(['new.bin']);
    expect(await readFile(join(work, 'src/a[1]/new.bin'))).toEqual(Buffer.from([0, 255]));
    expect(await readFile(join(work, 'src/a[1]-other/edit'), 'utf8')).toBe('original');
    expect(await captureNative(goal, work, first, ['src/absent'])).toBe(first);
    await checkoutNative(goal, second, work);
    expect(await readFile(join(work, 'src/a[1]/delete'), 'utf8')).toBe('original');
    expect(await readFile(join(work, 'src/a[1]-other/edit'), 'utf8')).toBe('other expert');
  });
}, 12000);

test.if(windows)('case-only renames retain ignored tracked files and the executable mode on Windows', async () => {
  await fixture(async ({ root, dir, initialize }) => {
    git(root, 'init', '--template=');
    await put(root, '.gitignore', 'run.cmd\nRUN.cmd\n');
    await put(root, 'RUN.cmd', 'echo example\r\n');
    git(root, 'add', '-f', '.');
    git(root, 'update-index', '--chmod=+x', 'RUN.cmd');
    await rename(join(root, 'RUN.cmd'), join(root, 'rename.tmp'));
    await rename(join(root, 'rename.tmp'), join(root, 'run.cmd'));
    const goal = await initialize();
    const work = await dir('work', true);
    await checkoutNative(goal, goal.head, work);
    expect((await readdir(work)).sort()).toEqual(['.git', '.gitignore', 'run.cmd']);
    await rename(join(work, 'run.cmd'), join(work, 'rename.tmp'));
    await rename(join(work, 'rename.tmp'), join(work, 'RUN.cmd'));
    const renamed = await captureNative(goal, work, goal.head, ['run.cmd']);
    expect(renamed).not.toBe(goal.head);
    expect(git(goal.repo, 'ls-tree', renamed, 'RUN.cmd')).toMatch(/^100755 blob /);
    await checkoutNative(goal, renamed, work);
    expect((await readdir(work)).sort()).toEqual(['.git', '.gitignore', 'RUN.cmd']);
  });
}, 12000);

test('integration uses the signed explicit base and keeps binary conflicts out of checked-out and published trees', async () => {
  await fixture(async ({ root, dir, initialize }) => {
    await put(root, 'deliver.bin', Uint8Array.of(0, 1));
    await put(root, 'dependency', 'initial');
    const goal = await initialize();
    const work = await dir('work', true);
    await checkoutNative(goal, goal.head, work);
    await put(work, 'dependency', 'source-only fork');
    const base = await captureNative(goal, work, goal.head);
    await put(work, 'deliver.bin', Uint8Array.of(0, 2));
    const approved: Revision = { branch: 'approved', base, head: await captureNative(goal, work, base, ['deliver.bin']) };
    await checkoutNative(goal, goal.head, work);
    await put(work, 'dependency', 'integrated directly');
    const integrated = await captureNative(goal, work, goal.head);
    const result = await candidateNative({ ...goal, head: integrated }, approved, ['deliver.bin']);
    await checkoutNative(goal, result.head, work);
    expect(await readFile(join(work, 'dependency'), 'utf8')).toBe('integrated directly');
    expect(await readFile(join(work, 'deliver.bin'))).toEqual(Buffer.from([0, 2]));

    await checkoutNative(goal, integrated, work);
    await put(work, 'deliver.bin', Uint8Array.of(0, 3));
    const conflicted = await captureNative(goal, work, integrated);
    await expect(candidateNative({ ...goal, head: conflicted }, approved, ['deliver.bin'])).rejects.toBeInstanceOf(NativeConflict);
    expect(await readFile(join(work, 'deliver.bin'))).toEqual(Buffer.from([0, 3]));
    expect(await publicationNative({ ...goal, head: conflicted })).toEqual({ status: 'pending', current: goal.main });
  });
}, 15000);

test('publication is CAS and idempotent, and only its pinned result may be exported to an empty external directory', async () => {
  await fixture(async ({ root, dir, initialize }) => {
    await put(root, 'file', 'original');
    const goal = await initialize();
    const work = await dir('work', true);
    await checkoutNative(goal, goal.head, work);
    await put(work, 'file', 'first candidate');
    const first = { ...goal, head: await captureNative(goal, work, goal.head) };
    await put(work, 'file', 'second candidate');
    const second = { ...goal, head: await captureNative(goal, work, goal.head) };
    const outcomes = await Promise.allSettled([publishNative(first), publishNative(second)]);
    expect(outcomes.map(outcome => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
    const [winner, loser, content] = outcomes[0].status === 'fulfilled' ? [first, second, 'first candidate'] as const : [second, first, 'second candidate'] as const;
    expect(await publishNative(winner)).toBe(winner.head);
    expect(await publicationNative(loser)).toEqual({ status: 'conflict', current: winner.head });
    const dest = await dir('export');
    await expect(exportNative(winner, dest)).rejects.toThrow('发布');
    const published = { ...winner, head: loser.head, published: winner.head };
    expect(await exportNative(published, dest)).toEqual({ file_count: 1 });
    expect(await readFile(join(dest, 'file'), 'utf8')).toBe(content);
    await expect(exportNative(published, dest)).rejects.toThrow('空目录');
    await expect(exportNative(published, root)).rejects.toThrow('拒绝');
    expect(await readFile(join(root, 'file'), 'utf8')).toBe('original');
  });
}, 12000);

test('checkout refuses the original, private repo and unknown pins, and cannot follow links into source', async () => {
  await fixture(async ({ root, dir, initialize }) => {
    await put(root, 'secret', 'original');
    const goal = await initialize();
    const work = await dir('work', true);
    await put(work, 'verify-pinning-first', 'leave untouched');
    await expect(checkoutNative(goal, '1'.repeat(40), work)).rejects.toThrow('冻结版本');
    expect(await readFile(join(work, 'verify-pinning-first'), 'utf8')).toBe('leave untouched');
    await expect(checkoutNative(goal, goal.head, root)).rejects.toThrow('拒绝');
    await expect(checkoutNative(goal, goal.head, goal.repo)).rejects.toThrow('拒绝');
    await expect(checkoutNative({ ...goal, root: work }, goal.head, root)).rejects.toThrow('对象库');
    await checkoutNative(goal, goal.head, work);
    await symlink(root, join(work, 'external'), windows ? 'junction' : 'dir');
    await expect(captureNative(goal, work, goal.head)).rejects.toThrow();
    await checkoutNative(goal, goal.head, work);
    expect((await readdir(work)).sort()).toEqual(['.git', 'secret']);
    await rm(join(work, 'secret'));
    await symlink(root, join(work, 'secret'), windows ? 'junction' : 'dir');
    await checkoutNative(goal, goal.head, work);
    expect(await readFile(join(work, 'secret'), 'utf8')).toBe('original');
    expect(await readFile(join(root, 'secret'), 'utf8')).toBe('original');
    const nested = join(work, 'nested');
    await put(nested, 'nested-file', 'different repository');
    git(nested, 'init', '--template=');
    git(nested, 'add', '.');
    git(nested, 'commit', '-qm', 'nested');
    await expect(captureNative(goal, work, goal.head)).rejects.toThrow('嵌套 Git');
  });
}, 12000);
