import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Baseline } from '../src/baseline/baseline.ts';
import { captureProject } from '../src/baseline/baseline-capture.ts';
import { git } from '../src/baseline/baseline-git.ts';
import { WorkspaceOwner } from '../src/host/dispatch.ts';
import { assertWorkspaceAvailable, mountWorkspace, type Workspace, type WorkspaceStatus } from '../src/workspace/workspace.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';

export const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' ||
  (process.platform !== 'linux' && process.platform !== 'darwin') ||
  (process.arch !== 'x64' && process.arch !== 'arm64'));

export const backend = process.platform === 'linux' ? 'fuse3' : 'macfuse';
export const volumeType = process.platform === 'linux' ? 'fuse.omp-workspace' : 'macfuse';

export function command(argv: string[], cwd: string) {
  const [exe, ...args] = argv;
  const result = spawnSync(exe!, args, { cwd, encoding: 'utf8', timeout: 12_000 });
  if (result.error || result.status !== 0) {
    throw new Error(`${argv.join(' ')} failed (${result.error?.message ?? result.status ?? result.signal}):\n${result.stdout ?? ''}${result.stderr ?? ''}`);
  }
  return result.stdout;
}

export function mountedType(root: string, pid: number | 'self' = 'self') {
  if (process.platform === 'linux') {
    for (const line of readFileSync(`/proc/${pid}/mountinfo`, 'utf8').split('\n')) {
      const [mount, fs] = line.split(' - ');
      const point = mount.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, digits: string) => String.fromCharCode(parseInt(digits, 8)));
      if (point === root) return fs?.split(' ')[0];
    }
    return undefined;
  }
  for (const line of command(['/sbin/mount'], '/').split('\n')) {
    const type = line.split(` on ${root} (`)[1];
    if (type) return type.split(/[,)]/)[0];
  }
  return undefined;
}

export async function refusal(request: Promise<unknown>, code: string) {
  await expect(request).rejects.toMatchObject({ code });
}

export function errno(run: () => unknown, ...codes: string[]) {
  try { run(); }
  catch (error) {
    expect(codes).toContain((error as NodeJS.ErrnoException).code ?? '');
    return;
  }
  throw new Error(`System call unexpectedly succeeded; expected ${codes.join(' or ')}.`);
}

function removeCrashedMount(root: string) {
  if (mountedType(root) === volumeType) {
    const unmount = process.platform === 'linux' ? ['fusermount3', '-u', '-z', root] : ['/sbin/umount', root];
    try {
      command(unmount, '/');
      console.warn(`P3 ${backend}: disconnected test mount required owner cleanup at ${root}.`);
    } catch (error) {
      if (mountedType(root) === volumeType) throw error;
    }
  }
  try { rmdirSync(root); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

type Fixture = {
  folder: string;
  baseline: Baseline;
  workspace: Workspace;
  teamId: string;
  mount(epoch: number): Promise<Workspace>;
  crash(workspace: Workspace, status: WorkspaceStatus): Promise<void>;
};

export async function withUnixWorkspace(seed: (root: string) => void, run: (fixture: Fixture) => Promise<void>) {
  await assertWorkspaceAvailable();
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'omp-p3-unix-')));
  const root = join(folder, 'project');
  const providers = new Set<Workspace>();
  const crashedMounts: string[] = [];
  const failures: unknown[] = [];
  let store: WorkspaceStore | undefined;
  try {
    mkdirSync(root);
    seed(root);
    git(root, ['init', '-q', '--initial-branch=main']).check();
    git(root, ['add', '--force', '.']).check();
    git(root, ['-c', 'user.name=Workspace Test', '-c', 'user.email=workspace@example.test',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'fixture']).check();
    const team = store = openWorkspaceStore(root);
    team.start('Verify a real POSIX workspace');
    const lease = team.claimCoordinator('fixture-coordinator');
    await captureProject(team, lease);
    const baseline = team.baseline();
    const owner = new WorkspaceOwner(team, root, lease, 'Coordinator', 'fixture-coordinator');
    const workspace = await owner.ensureProvider();
    providers.add(workspace);
    const teamId = team.view().workspace!.nativeScope!;
    await run({ folder, baseline, workspace, teamId,
      async mount(epoch) {
        const provider = await mountWorkspace(team.baseline(), epoch, {
          instance: crypto.randomUUID(), teamId, onSpawn: ({ pid }) => expect(pid).toBeGreaterThan(0),
        });
        providers.add(provider);
        return provider;
      },
      async crash(provider, status) {
        expect(mountedType(status.mountRoot)).toBe(volumeType);
        process.kill(status.pid, 'SIGKILL');
        crashedMounts.push(status.mountRoot);
        providers.delete(provider);
        await refusal(provider.status(), 'PROVIDER_LOST');
      },
    });
  } catch (error) {
    failures.push(error);
  }
  const closed = await Promise.allSettled([...providers].map(async provider => provider.close()));
  for (const result of closed) if (result.status === 'rejected') failures.push(result.reason);
  for (const root of crashedMounts) {
    try { removeCrashedMount(root); }
    catch (error) { failures.push(error); }
  }
  try { store?.close(); }
  catch (error) { failures.push(error); }
  try { rmSync(folder, { recursive: true, force: true }); }
  catch (error) { failures.push(error); }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, `POSIX workspace fixture failed: ${failures.map(String).join('; ')}`);
}
