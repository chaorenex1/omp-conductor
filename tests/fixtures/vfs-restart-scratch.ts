import assert from 'node:assert/strict';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, relative } from 'node:path';
import { processOwnerState } from '../../src/storage/process-identity.ts';
import type { WorkspaceStats, WorkspaceStatus } from '../../src/workspace/workspace.ts';
import type { VfsCaseContext } from './vfs-evidence.ts';
import { linuxPool, windowsScratchFiles } from './vfs-fault.ts';

export type RestartScratchFile = {
  path: string;
  device: string;
  fileId: string;
  logical: number;
  allocated: number | null;
  raw: unknown;
};
export type RestartScratchEvidence = {
  pool: RestartScratchFile & { kind: 'windows-delete-on-close' | 'linux-anonymous' | 'macos-unlinked' };
  gitWindows: RestartScratchFile[];
};
type ScratchLocation = { scratchRoots: readonly string[]; gitRoot: string; providerImage: string; windowsPoolHelper?: string };

export function restartScratchPresent(evidence: RestartScratchEvidence): string[] {
  return [evidence.pool, ...evidence.gitWindows].flatMap(({ path }) => lstatSync(path, { throwIfNoEntry: false }) ? [path] : []);
}

export async function observeRestartScratch(ctx: VfsCaseContext, label: string, mount: WorkspaceStatus, stats: WorkspaceStats,
  identity: string, { scratchRoots, gitRoot, providerImage, windowsPoolHelper }: ScratchLocation): Promise<RestartScratchEvidence> {
  const { pid, backend } = mount;
  assert.equal(processOwnerState(pid, identity), 'active', 'The measured provider identity is no longer active');
  const isPoolRoot = (path: string) => scratchRoots.some(root => relative(root, dirname(path)) === '');
  const isGitRoot = (path: string) => relative(gitRoot, dirname(path)) === '';
  let evidence: RestartScratchEvidence;
  if (process.platform === 'win32') {
    assert.equal(backend, 'winfsp');
    assert(windowsPoolHelper);
    const files = await windowsScratchFiles(ctx, `${label}-windows-scratch`, windowsPoolHelper, { pid, identity }, mount, providerImage);
    const toFile = (raw: typeof files[number]): RestartScratchFile => ({
      path: raw.path.replace(/^\\\\\?\\(?=[a-z]:\\)/i, ''), device: raw.volume, fileId: raw.file,
      logical: raw.logical, allocated: raw.allocated, raw,
    });
    const pools = files.filter(file => file.tag === 'POOL').map(toFile);
    assert.equal(pools.length, 1, `Expected one native pool for PID ${pid}: ${JSON.stringify(files)}`);
    evidence = { pool: { ...pools[0]!, kind: 'windows-delete-on-close' }, gitWindows: files.filter(file => file.tag === 'GIT').map(toFile) };
  } else if (process.platform === 'linux') {
    assert.equal(backend, 'fuse3');
    assert.equal(realpathSync.native(`/proc/${pid}/exe`), realpathSync.native(providerImage));
    const files = [...new Set([...scratchRoots, gitRoot])].flatMap(root => linuxPool(mount, root)
      .filter(entry => relative(root, dirname(entry.path)) === '').map(raw => {
        assert.equal(raw.links, 0, `Owned FUSE scratch is still linked: ${raw.path}`);
        const path = raw.path.slice(0, -' (deleted)'.length);
        return { path, device: raw.device, fileId: raw.fileId, logical: raw.logical, allocated: raw.allocated, raw };
      }));
    // Both implementations open anonymous files on ext4, so names cannot
    // distinguish those FDs. Reconcile the pool's native reported length and
    // physical allocation independently of the aggregate Git replay length.
    const pools = files.filter(file => isPoolRoot(file.path) && !basename(file.path).startsWith('.omp-git-') &&
      file.logical === stats.temporaryFileBytes && file.allocated > 0 &&
      (stats.temporaryAllocatedBytes === null || file.allocated === stats.temporaryAllocatedBytes));
    assert.equal(pools.length, 1, `Cannot identify the native pool uniquely: ${JSON.stringify({ files,
      temporaryFileBytes: stats.temporaryFileBytes, temporaryAllocatedBytes: stats.temporaryAllocatedBytes, gitWindowFileBytes: stats.gitWindowFileBytes })}`);
    const pool = pools[0]!;
    const gitWindows = files.filter(file => file !== pool);
    assert(!gitWindows.some(file => basename(file.path).startsWith('.omp-vfs-pool-')), 'A second named native pool cannot be counted as a Git window');
    evidence = { pool: { ...pool, kind: 'linux-anonymous' }, gitWindows };
  } else {
    assert.equal(backend, 'macfuse');
    const result = await ctx.run(`${label}-macos-scratch`, ['/usr/sbin/lsof', '-a', '-p', String(pid), '-s', '-FfDiknst'], { timeoutMs: 6000 });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    const pools: RestartScratchFile[] = [], gitWindows: RestartScratchFile[] = [];
    for (const raw of result.stdout.toString().split(/\nf/)) {
      const fields = new Map(raw.split('\n').map(line => [line[0], line.slice(1)]));
      const path = fields.get('n')?.replace(/ \(deleted\)$/, '');
      if (!path) continue;
      const leaf = basename(path);
      if (!/^\.omp-vfs-pool-[a-f0-9]{32}$/.test(leaf) && !/^\.omp-git-[A-Za-z0-9]{6}$/.test(leaf)) continue;
      const device = fields.get('D'), fileId = fields.get('i'), logical = fields.get('s');
      assert(device && fileId && logical && /^\d+$/.test(logical) && fields.get('k') === '0',
        `Missing exact macFUSE anonymous file identity: ${raw}`);
      (leaf.startsWith('.omp-git-') ? gitWindows : pools).push({ path, device, fileId, logical: Number(logical), allocated: null, raw });
    }
    assert.equal(pools.length, 1, 'Cannot identify the exact macFUSE anonymous pool');
    evidence = { pool: { ...pools[0]!, kind: 'macos-unlinked' }, gitWindows };
  }
  const { pool, gitWindows } = evidence;
  assert(isPoolRoot(pool.path), `Observed pool ${pool.path} is outside the preflighted directories ${scratchRoots.join(', ')}`);
  assert.equal(pool.logical, stats.temporaryFileBytes, 'Live pool handle does not match the reported file length');
  assert(pool.logical >= stats.temporaryUsedBytes && stats.temporaryUsedBytes > 0 && (pool.allocated === null || pool.allocated > 0));
  assert(gitWindows.every(file => isGitRoot(file.path)), `Observed Git scratch outside its preflighted root ${gitRoot}: ${JSON.stringify(gitWindows)}`);
  assert.equal(gitWindows.reduce((bytes, file) => bytes + file.logical, 0), stats.gitWindowFileBytes,
    `Git scratch handles did not account for native live window bytes: ${JSON.stringify(gitWindows)}`);
  const files = [pool, ...gitWindows];
  assert.equal(new Set(files.map(file => `${file.device}:${file.fileId}`)).size, files.length, 'Scratch identities are not distinct');
  if (process.platform !== 'win32') assert.deepEqual(restartScratchPresent(evidence), [], 'POSIX scratch must be unlinked at observation');
  assert.equal(processOwnerState(pid, identity), 'active', 'Measured provider stopped during scratch inspection');
  return evidence;
}
