import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';

function privateDir(root, name) {
  const key = createHash('sha256').update(root).digest('hex');
  return join(homedir(), '.omp', 'conductor', name, key);
}

// OMP's isolation runner requires a Git parent even when the input is a loose
// folder. Never initialize Git in the user's directory, or clone its ancestor.
export function nativeSeed(root) {
  if (existsSync(join(root, '.git'))) {
    const head = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root, windowsHide: true, stdio: 'ignore' });
    if (head.error) throw head.error;
    if (head.status === 0) return;
    if (head.status !== 1) throw new Error('无法验证项目 Git 仓库，拒绝启动隔离任务。');
  }
  const seed = privateDir(root, 'seeds');
  if (existsSync(seed)) return seed;
  mkdirSync(dirname(seed), { recursive: true });
  const tmp = mkdtempSync(seed + '-');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const git = (args, input) => execFileSync('git', args, { cwd: tmp, env, input, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    git(['init', '-q', '-b', 'main', '--template=']);
    git(['fast-import', '--quiet'], 'commit refs/heads/main\ncommitter Conductor <local@invalid> 1000000000 +0000\ndata 4\nseed\n\ndone\n');
    renameSync(tmp, seed);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return seed;
}

// Only the OMP owner can unmount or delete its files. Once it has exited,
// Windows may still block removal of an empty directory (e.g. LSP cwd).
// Keep those receipts across runs; never kill a process by name or delete data.
export function sweep(root, start = true) {
  const journal = privateDir(root, 'cleanup');
  if (start) {
    mkdirSync(journal, { recursive: true });
    process.env.OMP_CONDUCTOR_CLEANUP = journal;
  } else if (!existsSync(journal)) return;
  let pending = 0;
  for (const file of readdirSync(journal)) {
    if (!/^[\da-f-]{36}\.json$/.test(file)) continue;
    const path = join(journal, file);
    try {
      const { pid, id, cwd } = JSON.parse(readFileSync(path, 'utf8'));
      const base = dirname(cwd);
      if (!Number.isSafeInteger(pid) || pid < 1 || !id || basename(cwd) !== 'm' || !/^t[0-9a-f]{9}$/.test(basename(base))) continue;
      try { process.kill(pid, 0); continue; } catch (error) { if (error.code !== 'ESRCH') continue; }
      const marker = join(base, '.omp-isolation-owner.json');
      if (existsSync(base)) {
        if (relative(base, realpathSync.native(base)) || existsSync(join(base, '.omp-retained-backend.json'))) { pending++; continue; }
        if (existsSync(marker)) {
          const owner = JSON.parse(readFileSync(marker, 'utf8'));
          if (owner.pid !== pid || owner.id !== id) { pending++; continue; }
        }
        if (existsSync(cwd)) {
          if (relative(cwd, realpathSync.native(cwd))) { pending++; continue; }
          rmdirSync(cwd);
        }
        if (existsSync(marker)) unlinkSync(marker);
        if (!readdirSync(base).length) rmdirSync(base);
      }
      unlinkSync(path);
    } catch (error) {
      if (error.code !== 'ENOENT') pending++;
    }
  }
  if (pending) console.error(`Conductor：${pending} 个工作区仍被占用或未清空，保留记录，下次启动再回收。`);
}
