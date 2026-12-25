import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { NativeGoal, Revision } from './model.ts';

const windows = process.platform === 'win32';
const zero = '0'.repeat(40);
const mainRef = 'refs/heads/main';
const pinRef = (head: string) => `refs/conductor/versions/${head}`;
const key = (path: string) => windows ? path.toLowerCase() : path;
const includes = (prefix: string, path: string) => path === prefix || path.startsWith(`${prefix}/`);
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
};
const overlaps = (a: string, b: string) => inside(a, b) || inside(b, a);
const statePath = (path: string) => includes('.omp/conductor', path.toLowerCase());
const isOid = (s: string) => /^[\da-f]{40}$/.test(s);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const stat = (path: string) => lstat(path).catch(error => { if (!missing(error)) throw error; });
const controlRoot = async () => join(await realpath(homedir()), '.omp', 'conductor', 'native');
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const records = (data: Buffer) => data.length ? decode.decode(data).slice(0, -1).split('\0') : [];
const nul = (paths: string[]) => paths.length ? paths.join('\0') + '\0' : '';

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

function pathParts(path: string) {
  const parts = path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /^\.git$/i.test(part) ||
    /[\\<>:"|?*\x00-\x1f]|[. ]$/.test(part) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error(`不支持的 Git 工作区路径：${path}`);
  }
  return parts;
}

function requested(resources?: string[]) {
  for (const path of resources ?? []) {
    pathParts(path);
    if (statePath(path) || path.toLowerCase() === '.omp') throw new Error(`不可占用协调器目录：${path}`);
  }
  return resources?.map(key);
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

async function gitEntry(dir: string) {
  const entry = await stat(join(dir, '.git'));
  if (!entry || !(entry.isFile() || entry.isDirectory())) throw new Error('隔离工作区必须有普通的 .git 文件或目录。');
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

async function freeze(repo: string, tree: string, parents: string[]) {
  const version = (await git(repo, ['commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', `Conductor ${crypto.randomUUID()}`], { repo })).check().toString().trim();
  (await git(repo, ['update-ref', pinRef(version), version, zero], { repo })).check();
  return version;
}

type Entry = { path: string; mode: string; oid: string; skipped?: boolean };
function entries(data: Buffer, kind: 'index' | 'source' | 'tree' = 'index'): Entry[] {
  return records(data).flatMap(record => {
    const tab = record.indexOf('\t');
    const path = record.slice(tab + 1);
    if (statePath(path)) return [];
    const [mode, first, second] = record.slice(kind === 'source' ? 2 : 0, tab).split(' ');
    if (kind !== 'tree' && second !== '0') throw new Error(`Git 索引存在未解决的冲突：${path}`);
    if (mode !== '100644' && mode !== '100755') throw new Error(`不支持符号链接或嵌套 Git 仓库：${path}`);
    return [{ path, mode, oid: kind === 'tree' ? second : first, skipped: kind === 'source' && record.startsWith('S ') }];
  });
}

function checkNames(paths: Iterable<string>) {
  const seen = new Map<string, string>();
  for (const path of paths) {
    const parts = pathParts(path);
    if (!windows) continue;
    let prefix = '';
    for (const part of parts) {
      prefix = prefix ? `${prefix}/${part}` : part;
      const previous = seen.get(key(prefix));
      if (previous && previous !== prefix) throw new Error(`Git 路径大小写冲突：${previous}、${prefix}`);
      seen.set(key(prefix), prefix);
    }
  }
}

// Cache directory checks, but never descend through a symbolic link or NTFS junction.
function workFiles(root: string, exact: boolean) {
  const dirs = new Map<string, Map<string, string | null> | boolean>();
  return async (path: string) => {
    const parts = pathParts(path);
    let dir = root;
    for (const part of parts) {
      let names = dirs.get(dir);
      if (names === undefined) {
        const info = await stat(dir);
        if (info?.isSymbolicLink()) {
          if (exact) return;
          throw new Error(`不支持符号链接或接合点：${dir}`);
        }
        names = !!info?.isDirectory();
        if (names && windows) {
          names = new Map();
          for (const name of await readdir(dir)) {
            const folded = key(name);
            names.set(folded, names.has(folded) ? null : name);
          }
        }
        dirs.set(dir, names);
      }
      if (names === false) return;
      const actual = names === true ? part : names.get(key(part));
      if (actual === null) throw new Error(`Git 路径大小写冲突：${path}`);
      if (actual === undefined) return;
      dir = join(dir, actual);
    }
    const info = await stat(dir);
    if (!info || info.isDirectory()) return; // A tracked file may have become a directory.
    if (!info.isFile()) {
      if (exact) return;
      throw new Error(`不支持非普通文件：${path}`);
    }
    return windows ? relative(root, dir).split(sep).join('/') : path;
  };
}

async function snapshot(repo: string, work: string, base?: string, resources?: string[], kind: 'work' | 'source' | 'exact' = 'work') {
  return withIndex(repo, work, async run => {
    await run(['read-tree', base ?? '--empty']);
    const source = kind === 'source';
    const exact = kind === 'exact';
    const paths = ['--', ...(resources ?? []).map(path => `:(top,literal${windows ? ',icase' : ''})${path}`)];
    const args = ['ls-files', '-z', '--others', '--exclude-standard', '--exclude=/.omp/conductor', ...paths];
    const extra = source ? (await git(work, ['-c', 'core.ignorecase=false', ...args])).check() :
      await run(exact ? ['ls-files', '-z', '--others', '--directory'] : args);
    // Exact checkout checks do not ignore even untracked build outputs or empty directories.
    if (exact && extra.length) return '';
    const others = records(extra);
    const tracked = source ? entries((await git(work, ['ls-files', '-z', '-t', '--stage'])).check(), 'source') :
      entries(await run(['ls-files', '-z', '--stage', ...paths]));
    const files = workFiles(work, exact);
    const present = new Set<string>(), executable = new Set<string>(), removed: string[] = [];
    for (const { path, mode, skipped } of tracked) {
      const actual = await files(path);
      if (skipped && !actual) throw new Error(`稀疏检出缺少 Git 跟踪文件：${path}`);
      if (actual) {
        present.add(actual);
        if (windows && mode === '100755' && (source || actual !== path)) executable.add(actual);
      }
      if (base && actual !== path) removed.push(path);
    }
    for (const path of others) {
      if (statePath(path)) continue;
      if (path.endsWith('/')) throw new Error(`不支持嵌套 Git 仓库：${path}`);
      const actual = await files(path);
      if (!actual) throw new Error(`读取快照时文件消失：${path}`);
      present.add(actual);
    }
    checkNames(present);
    if (removed.length) await run(['update-index', '--force-remove', '-z', '--stdin'], nul(removed));
    if (present.size) await run(['update-index', '--add', '--replace', '-z', '--stdin'], nul([...present]));
    if (executable.size) {
      // A Windows filesystem does not expose Git's executable bit; carry it over on import and case-only moves.
      const indexed = entries(await run(['ls-files', '-z', '--stage']));
      await run(['update-index', '-z', '--index-info'], nul(indexed.filter(({ path }) => executable.has(path))
        .map(({ oid, path }) => `100755 ${oid}\t${path}`)));
    }
    return (await run(['write-tree'])).toString().trim();
  });
}

export async function initializeNative(root: string): Promise<NativeGoal> {
  root = await realpath(root);
  if (!(await stat(root))?.isDirectory()) throw new Error('原生项目必须使用目录。');
  const control = await controlRoot();
  // Check the nearest existing ancestor before mkdir can follow a link into the source.
  let ancestor = control;
  while (!await stat(ancestor)) ancestor = dirname(ancestor);
  if (overlaps(root, control) || await realpath(ancestor) !== ancestor) throw new Error('原项目与原生控制库不能重叠或使用链接。');
  const project = `native-${crypto.randomUUID()}`;
  const folder = join(control, project);
  const repo = join(folder, 'versions.git');
  await mkdir(control, { recursive: true });
  await mkdir(folder);
  try {
    (await git(folder, ['init', '--bare', '--object-format=sha1', '--initial-branch=main', '--template=', repo], { repo })).check();
    await mkdir(join(repo, 'info'), { recursive: true });
    // Snapshot worktree bytes, not Git's clean/smudge conversions or configured merge drivers.
    await writeFile(join(repo, 'info', 'attributes'), '* -text !eol !crlf !filter !ident !working-tree-encoding !merge !diff\n');
    const marker = await stat(join(root, '.git'));
    if (marker) {
      await gitEntry(root);
      const info = (await git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'])).check().toString().trim();
      const configured = await git(root, ['config', '--path', '--get', 'core.excludesFile']);
      if (configured.code !== 1) configured.check();
      const global = configured.code === 0 ? resolve(root, configured.out.toString().trim()) :
        join(process.env.XDG_CONFIG_HOME || join(process.env.HOME || homedir(), '.config'), 'git', 'ignore');
      for (const [from, to] of [[resolve(root, info), join(repo, 'info', 'exclude')], [global, join(repo, 'global-excludes')]]) {
        if (await stat(from)) await copyFile(from, to);
      }
    }
    const tree = await snapshot(repo, root, undefined, undefined, marker ? 'source' : 'work');
    const head = await freeze(repo, tree, []);
    (await git(repo, ['update-ref', mainRef, head, zero], { repo })).check();
    await writeFile(join(folder, 'source'), root);
    return { backend: 'native', project, repo, root, main: head, head, branch: 'main' };
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

async function materialize(repo: string, dir: string, head: string, checkout: boolean) {
  return withIndex(repo, dir, async run => {
    await run(['read-tree', head]);
    const paths = await readdir(dir);
    if (checkout) {
      // The caller has already verified OMP's ownership marker for this disposable directory.
      for (const path of paths) if (path.toLowerCase() !== '.git') await rm(join(dir, path), { recursive: true, force: true });
    } else if (paths.length) throw new Error('只可导出到空目录。');
    await run(['checkout-index', '--all']);
    return checkout ? 0 : records(await run(['ls-files', '-z'])).length;
  });
}

export async function checkoutNative(goal: NativeGoal, head: string, cwd: string): Promise<void> {
  const repo = await repoFor(goal);
  const dir = await separateDirectory(goal, cwd);
  await gitEntry(dir);
  await pinned(repo, head);
  const expected = (await git(repo, ['rev-parse', `${head}^{tree}`], { repo })).check().toString().trim();
  if (await snapshot(repo, dir, head, undefined, 'exact') === expected) return;
  await materialize(repo, dir, head, true);
  if (await snapshot(repo, dir, head, undefined, 'exact') !== expected) throw new Error('隔离工作区与已冻结的 Git 树不一致。');
}

async function auditTree(repo: string, base: string, head: string, resources: string[]) {
  if (base === head) return;
  const changes = (await git(repo, ['diff-tree', '-r', '--no-commit-id', '--no-renames', '--name-only', '-z', base, head], { repo })).check();
  for (const path of records(changes)) {
    if (statePath(path) || !resources.some(resource => includes(resource, key(path)))) throw new Error(`超出原生工单的可写范围：${path}`);
  }
}

export async function captureNative(goal: NativeGoal, cwd: string, base: string, resources?: string[]): Promise<string> {
  const repo = await repoFor(goal);
  const dir = await separateDirectory(goal, cwd);
  await gitEntry(dir);
  await pinned(repo, base);
  const scope = requested(resources);
  if (scope?.length === 0) return base;
  const tree = await snapshot(repo, dir, base, resources);
  const baseTree = (await git(repo, ['rev-parse', `${base}^{tree}`], { repo })).check().toString().trim();
  if (tree === baseTree) return base;
  if (scope) {
    await auditTree(repo, base, tree, scope);
    if (windows) checkNames(entries((await git(repo, ['ls-tree', '-rz', tree], { repo })).check(), 'tree').map(({ path }) => path));
  }
  return freeze(repo, tree, [base]);
}

export async function auditNative(goal: NativeGoal, base: string, head: string, resources: string[]): Promise<void> {
  const repo = await repoFor(goal);
  await pinned(repo, base);
  if (head !== base) await pinned(repo, head);
  await auditTree(repo, base, head, requested(resources)!);
}

export class NativeConflict extends Error {
  constructor(paths: string) { super(`原生 Git 合并冲突${paths ? `：${paths}` : '。'}`); }
}

export async function candidateNative(goal: NativeGoal, approved: Revision, resources: string[]): Promise<Revision> {
  const repo = await repoFor(goal);
  const scope = requested(resources)!;
  for (const head of new Set([approved.base, approved.head, goal.head])) await pinned(repo, head);
  await auditTree(repo, approved.base, approved.head, scope);
  const branch = `integration-${crypto.randomUUID()}`;
  if (approved.base === approved.head || goal.head === approved.head) return { branch, base: goal.head, head: goal.head };
  const result = await git(repo, ['merge-tree', '--write-tree', '--name-only', '--no-messages', `--merge-base=${approved.base}`, goal.head, approved.head], { repo });
  if (result.code === 1) throw new NativeConflict(result.out.toString().trim().split('\n').slice(1).join('\n'));
  const tree = result.check().toString().trim();
  await auditTree(repo, goal.head, tree, scope);
  const current = (await git(repo, ['rev-parse', `${goal.head}^{tree}`], { repo })).check().toString().trim();
  if (tree === current) return { branch, base: goal.head, head: goal.head };
  checkNames(entries((await git(repo, ['ls-tree', '-rz', tree], { repo })).check(), 'tree').map(({ path }) => path));
  return { branch, base: goal.head, head: await freeze(repo, tree, [goal.head, approved.head]) };
}

async function publication(repo: string, goal: NativeGoal) {
  const current = (await git(repo, ['show-ref', '--verify', '--hash', mainRef], { repo })).check().toString().trim();
  const status = current === goal.head ? 'published' : current === goal.main ? 'pending' : 'conflict';
  return { current, status } as const;
}

export async function publicationNative(goal: NativeGoal): Promise<{current: string; status: 'published' | 'pending' | 'conflict'}> {
  const repo = await repoFor(goal);
  for (const head of new Set([goal.main, goal.head])) await pinned(repo, head);
  return publication(repo, goal);
}

export async function publishNative(goal: NativeGoal): Promise<string> {
  const repo = await repoFor(goal);
  for (const head of new Set([goal.main, goal.head])) await pinned(repo, head);
  const state = await publication(repo, goal);
  if (state.status === 'published') return state.current;
  if (state.status === 'conflict') throw new Error(`发布冲突：原生 main 已推进到 ${state.current}。`);
  const update = await git(repo, ['update-ref', mainRef, goal.head, goal.main], { repo });
  if (update.code) {
    const after = await publication(repo, goal);
    if (after.status === 'published') return after.current;
    if (after.status === 'conflict') throw new Error(`发布冲突：原生 main 已推进到 ${after.current}。`);
    update.check();
  }
  return goal.head;
}

export async function exportNative(goal: NativeGoal, destination: string): Promise<{file_count: number}> {
  if (!goal.published) throw new Error('请先完成项目发布。');
  const repo = await repoFor(goal);
  const dir = await separateDirectory(goal, destination);
  await pinned(repo, goal.published);
  return { file_count: await materialize(repo, dir, goal.published, false) };
}
