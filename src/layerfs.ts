import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import type { LayerGoal, Revision, Ticket } from './model.ts';

type Answer = Record<string, unknown>;
export type Call = (args: string[], input?: string) => Promise<Answer>;
const windows = process.platform === 'win32';
const wsl = () => ['wsl.exe', ...(process.env.OMP_LAYERFS_DISTRO ? ['-d', process.env.OMP_LAYERFS_DISTRO] : []), '--cd', '~', '--exec'];

function run([file, ...args]: string[], input?: string) {
  const { promise, resolve, reject } = Promise.withResolvers<{ code: number | null; stdout: string; stderr: string }>();
  const child = spawn(file, args, { windowsHide: true, stdio: 'pipe' });
  let stdout = '', stderr = '';
  child.on('error', reject);
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  child.stdin.on('error', (err: NodeJS.ErrnoException) => { if (err.code !== 'EPIPE') reject(err); });
  child.on('close', code => resolve({ code, stdout, stderr }));
  child.stdin.end(input);
  return promise;
}

async function hostPath(path: string) {
  if (!windows) return path;
  const result = await run([...wsl(), 'wslpath', '-a', path]);
  if (result.code !== 0 || !result.stdout.trim().startsWith('/')) throw new Error(`WSL 路径转换失败：${result.stderr}`);
  return result.stdout.trimEnd();
}

let bundled: Promise<string> | undefined;

async function bundledProgram() {
  if (!windows && (process.platform !== 'linux' || process.arch !== 'x64')) return 'layerfs';
  const assets = new URL('../vendor/layerfs/', import.meta.url);
  const [archive, digest, installer] = await Promise.all([
    hostPath(fileURLToPath(new URL('linux-x64.tar.gz', assets))),
    readFile(new URL('linux-x64.sha256', assets), 'utf8'),
    readFile(new URL('../bin/layerfs-runtime.sh', import.meta.url), 'utf8'),
  ]);
  if (!/^[0-9a-f]{64}$/.test(digest.trim())) throw new Error('LayerFS 包校验信息无效，请重新安装。');
  const result = await run([...(windows ? wsl() : []), 'sh', '-s', '--', archive, digest.trim()], installer.replaceAll('\r\n', '\n'));
  if (result.code !== 0 || !result.stdout.trim()) {
    throw new Error(`内置 LayerFS 启动失败。请检查 ${windows ? 'WSL2、' : ''}Linux 运行库，或设置 OMP_LAYERFS_BIN 指向 LayerFS 2。${result.stderr.trim()}`);
  }
  return result.stdout.trimEnd();
}

export class Refusal extends Error {
  constructor(readonly code: string, message: string) { super(`LayerFS ${code}: ${message}`); }
}

// The CLI emits a single JSON object. Refusals are on stderr; exec returns the guest's exit code.
async function cli(caller: string, args: string[], input?: string): Promise<Answer> {
  const program = process.env.OMP_LAYERFS_BIN || await (bundled ??= bundledProgram().catch(error => {
    bundled = undefined;
    throw error;
  }));
  const cmd = windows ? [...wsl(), 'env', ...(process.env.LAYERFS_ROOT ? [`LAYERFS_ROOT=${process.env.LAYERFS_ROOT}`] : []), program] : [program];
  const { code, stdout, stderr } = await run([...cmd, ...args, '--caller', caller, '--json'], input);
  const body = stdout.trim() || stderr.trim();
  let value: unknown;
  try { value = JSON.parse(body); } catch {
    throw new Error(`LayerFS ${args[0]} ${args[1]} (exit ${code}): ${body.slice(0, 800) || '没有 JSON 回执，请检查 OMP_LAYERFS_BIN'}`);
  }
  if (!object(value)) throw new Error('LayerFS 回执格式错误。');
  if (typeof value.error === 'string') throw new Refusal(value.error, JSON.stringify(value));
  if (code !== 0 && !(args[0] === 'workspace' && args[1] === 'exec' && code !== null && value.exit_code === code)) {
    throw new Error(`LayerFS ${args[0]} ${args[1]} 未成功 (exit ${code}): ${stderr.slice(0, 800)}`);
  }
  return value;
}

function object(value: unknown): value is Answer {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function commit(answer: Answer): string {
  if (typeof answer.commit !== 'string' || !/^[0-9a-f]{66}$/.test(answer.commit)) throw new Error('LayerFS 未返回完整版本编号。');
  return answer.commit;
}

export function client(project: string, caller = 'conductor'): Call {
  return ([family, op, ...args], input) => {
    const scoped = family !== 'workspace' || op === 'mount';
    return cli(caller, [family, op, ...(scoped ? [project] : []), ...args], input);
  };
}

export function unique(prefix: string) {
  return `${prefix}-${crypto.randomUUID()}`;
}

export async function initialize(cwd: string, target: string): Promise<LayerGoal> {
  let project = target;
  if (target === 'auto') {
    project = `conductor/${unique('project')}`;
    await cli('conductor', ['home', 'init']);
    try { await cli('conductor', ['store', 'create', 'conductor']); }
    catch (err) { if (!(err instanceof Refusal && err.code === 'Exists')) throw err; }
    // LayerFS imports ignored files too. Never snapshot the live coordination DB or its WAL.
    const temp = await mkdtemp(join(tmpdir(), 'conductor-import-'));
    const folder = join(temp, 'source');
    try {
      await cp(cwd, folder, { recursive: true, verbatimSymlinks: true, filter(source) {
        const path = relative(cwd, source).split(sep).join('/').toLowerCase();
        return path !== '.omp/conductor' && path !== '.git';
      } });
      await client(project)(['project', 'init', await hostPath(folder)]);
    } finally { await rm(temp, { force: true, recursive: true }); }
  } else if (!/^[a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.-]*$/.test(project)) {
    throw new Error('LayerFS 项目格式：--layerfs=store/project。');
  }
  const main = commit(await client(project)(['branch', 'get', 'main']));
  return { project, main, branch: 'main', head: main };
}

export async function exportTree(layer: LayerGoal, destination: string) {
  if (!layer.published) throw new Error('请先完成项目发布。');
  return client(layer.project)(['project', 'export', await hostPath(destination), '--branch', 'main', '--at', layer.published]);
}

export async function fork(call: Call, source: { branch: string; head: string }, name: string): Promise<Revision> {
  const head = commit(await call(['branch', 'fork', name, source.branch, '--at', source.head]));
  if (head !== source.head) throw new Error('LayerFS 分支起点与授权版本不一致。');
  return { branch: name, base: head, head };
}

// This is a LayerFS path, not a path on the coordinator's host. Never resolve it against host symlinks.
export function scope(ticket: Ticket, path: string) {
  if (ticket.access !== 'produce' || !path || /[\\:\0]/.test(path) || path.split('/').some(p => !p || p === '.' || p === '..') ||
      /^\.omp\/conductor(?:\/|$)/i.test(path) || !ticket.resources.some(prefix => path === prefix || path.startsWith(`${prefix}/`))) {
    throw new Error(`超出工单 ${ticket.id} 的可写范围：${path}`);
  }
}

export async function audit(call: Call, ticket: Ticket, { base, head }: Revision, workspace?: string) {
  if (!workspace && head === base) return;
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const args = workspace ? ['workspace', 'changes', workspace] : ['commit', 'diff', head, '--from', base];
    const page = await call([...args, '--detail', ...(cursor ? ['--cursor', cursor] : [])]);
    if (page.partial || !Array.isArray(page.items) || (!workspace && (page.to !== head || page.from !== base))) {
      throw new Error('LayerFS diff 不完整或版本不匹配。');
    }
    for (const row of page.items) {
      if (!object(row) || typeof row.path !== 'string') throw new Error('LayerFS diff 缺少路径。');
      const path = row.path.replace(/^\//, '');
      // Adding a file creates missing directories and updates its parent's mtime, not its permissions.
      if (row.type === 'dir' && (row.change === 'added' || row.change === 'mtime') &&
          ticket.resources.some(resource => resource.startsWith(`${path}/`))) continue;
      scope(ticket, path);
    }
    if (page.next_cursor == null) return;
    if (typeof page.next_cursor !== 'string' || !page.next_cursor || cursors.has(page.next_cursor)) throw new Error('LayerFS diff 分页游标异常。');
    cursor = page.next_cursor;
    cursors.add(cursor);
  } while (cursor);
}

// Merge only the revision the reviewer signed off. --expected guards the destination, not the source.
export async function candidate(call: Call, layer: LayerGoal, ticket: Ticket, approved: Revision) {
  const source = await fork(call, approved, unique('approved'));
  const branch = unique('integration');
  const answer = await call(['branch', 'merge', layer.branch, source.branch, '--into', branch, '--expected', layer.head]);
  if (answer.overwritten_count || (Array.isArray(answer.overwritten) && answer.overwritten.length)) {
    throw new Refusal('Conflict', `拒绝自动覆盖：${JSON.stringify(answer.overwritten)}`);
  }
  const version = { branch, base: layer.head, head: commit(answer) };
  await audit(call, ticket, version);
  return version;
}

export async function publication(layer: LayerGoal) {
  const call = client(layer.project);
  const current = commit(await call(['branch', 'get', 'main']));
  if (current === layer.main) return { current, status: layer.head === current ? 'published' : 'pending' };
  // A lost reply can follow a successful publish. A failed lookup is not proof of conflict.
  const actual = await call(['commit', 'get', current, '--branch', 'main', '--detail']);
  if (commit(actual) !== current || !('source_commit' in actual)) throw new Error('无法确认 main 的来源，请重试发布。');
  return { current, status: actual.source_commit === layer.head ? 'published' : 'conflict' };
}

export async function publish(layer: LayerGoal) {
  const { current, status } = await publication(layer);
  if (status === 'published') return current;
  if (status === 'conflict') {
    throw new Refusal('Conflict', `main 已移动到 ${current}，未覆盖其他提交。用户可用 /archive-conflict 原因 保留分支并归档。`);
  }
  return commit(await client(layer.project)(['branch', 'publish', layer.branch, '--at', layer.head, '--expected', layer.main]));
}
