import { lstat, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { NativeGoal } from '../planning/model.ts';

const windows = process.platform === 'win32';
const pinRef = (head: string) => `refs/conductor/versions/${head}`;
const key = (path: string) => windows ? path.toLowerCase() : path;
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
};
const overlaps = (a: string, b: string) => inside(a, b) || inside(b, a);
const isOid = (s: string) => /^[\da-f]{40}$/.test(s);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const stat = (path: string) => lstat(path).catch(error => { if (!missing(error)) throw error; });
const controlRoot = async () => join(await realpath(homedir()), '.omp', 'conductor', 'native');
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const records = (data: Buffer) => data.length ? decode.decode(data).slice(0, -1).split('\0') : [];

async function git(cwd: string, args: string[], options: { repo?: string; work?: string; index?: string; input?: string } = {}) {
  const { repo, work, index, input } = options;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const privateGit = repo ? [
    `--git-dir=${repo}`, ...(work ? [`--work-tree=${work}`] : []),
    '-c', 'core.autocrlf=false', '-c', `core.filemode=${!windows}`, '-c', 'core.ignorecase=false',
    '-c', 'core.protectNTFS=true', '-c', 'core.symlinks=true', '-c', 'merge.renormalize=false',
    '-c', `core.excludesFile=${join(repo, 'global-excludes')}`, '-c', `core.hooksPath=${join(repo, 'no-hooks')}`,
  ] : [];
  const proc = Bun.spawn(['git', '--no-optional-locks', ...privateGit, ...args], {
    cwd, env: { ...env, ...(repo ? { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null' } : {}),
      ...(index ? { GIT_INDEX_FILE: index } : {}), GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C',
      GIT_AUTHOR_NAME: 'Conductor', GIT_AUTHOR_EMAIL: 'conductor@localhost',
      GIT_COMMITTER_NAME: 'Conductor', GIT_COMMITTER_EMAIL: 'conductor@localhost' },
    stdin: input === undefined ? 'ignore' : Buffer.from(input), stdout: 'pipe', stderr: 'pipe',
  });
  const [code, data, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text()]);
  const out = Buffer.from(data);
  return { code, out, check() {
    if (code !== 0) throw new Error(`Git ${args[0]} (${code}): ${stderr.trim() || out.toString().trim()}`);
    return out;
  } };
}

async function repoFor(goal: NativeGoal) {
  if (!/^native-[0-9a-f-]{36}$/.test(goal.project) || !isAbsolute(goal.root)) throw new Error('无效的原生项目标识。');
  const control = await controlRoot();
  const repo = join(control, goal.project, 'versions.git');
  if (goal.repo !== repo || overlaps(goal.root, control) || await realpath(repo) !== repo ||
      await readFile(join(dirname(repo), 'source'), 'utf8') !== goal.root) {
    throw new Error('拒绝访问不属于此原生项目的 Git 对象库。');
  }
  return repo;
}

async function separateDirectory(goal: NativeGoal, path: string) {
  if (!isAbsolute(path)) throw new Error('工作区与导出目录必须使用绝对路径。');
  const dir = await realpath(path);
  const original = await realpath(goal.root).catch(error => { if (!missing(error)) throw error; return goal.root; });
  if (key(dir) !== key(resolve(path)) || !(await stat(dir))?.isDirectory() ||
      overlaps(dir, goal.root) || overlaps(dir, original) || overlaps(dir, await controlRoot())) {
    throw new Error('拒绝使用链接、原项目或控制库作为原生工作区或导出目录。');
  }
  return dir;
}

async function pinned(repo: string, head: string) {
  if (!isOid(head)) throw new Error(`无效的原生版本：${head}`);
  const result = await git(repo, ['show-ref', '--verify', '--hash', pinRef(head)], { repo });
  if (result.code || result.out.toString().trim() !== head) throw new Error(`原生项目没有冻结版本：${head}`);
}

async function withIndex<T>(repo: string, work: string, fn: (run: (args: string[], input?: string) => Promise<Buffer>) => Promise<T>) {
  const temp = await mkdtemp(join(dirname(repo), 'index-'));
  try {
    return await fn(async (args, input) => (await git(repo, args, { repo, work, index: join(temp, 'index'), input })).check());
  } finally { await rm(temp, { recursive: true, force: true }); }
}

export async function exportNative(goal: NativeGoal, destination: string): Promise<{file_count: number}> {
  if (!goal.published) throw new Error('请先完成项目发布。');
  const repo = await repoFor(goal);
  const dir = await separateDirectory(goal, destination);
  await pinned(repo, goal.published);
  const head = goal.published;
  return withIndex(repo, dir, async run => {
    await run(['read-tree', head]);
    if ((await readdir(dir)).length) throw new Error('只可导出到空目录。');
    await run(['checkout-index', '--all']);
    return { file_count: records(await run(['ls-files', '-z'])).length };
  });
}
