import assert from 'node:assert/strict';
import type { Database } from 'bun:sqlite';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmdirSync, statfsSync, statSync,
  unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import type * as OwnerApi from '../../src/host/dispatch.ts';
import type * as BranchNames from '../../src/planning/names.ts';
import { processIdentity, processOwnerState } from '../../src/storage/process-identity.ts';
import type * as StoreApi from '../../src/storage/workspace-store.ts';
import type { WorkspaceLease, WorkspaceState, WorkspaceStore } from '../../src/storage/workspace-store.ts';
import type * as BranchApi from '../../src/workspace/branch-engine.ts';
import type { BranchInstall } from '../../src/workspace/branch-engine.ts';
import type * as CheckpointApi from '../../src/workspace/checkpoints.ts';
import type * as WorkspaceApi from '../../src/workspace/workspace.ts';
import type { Workspace, WorkspaceCheckpoint, WorkspaceStats, WorkspaceStatus, WorkspaceTail } from '../../src/workspace/workspace.ts';
import { checkout, inside, requireOutside, sha256, installedPackage } from '../team-acceptance-install.ts';
import { waitForReleasedWriters } from '../p2-recovery-fixture.ts';
import { evidenceError, vfsEvidence, writeEvidence, type VfsCaseContext } from './vfs-evidence.ts';
import { observe } from './vfs-measure.ts';
import { observeRestartScratch, restartScratchPresent, type RestartScratchEvidence } from './vfs-restart-scratch.ts';
import { digestFile, writePatternFile } from './vfs-storage.ts';

export type RestartCutPoint = 'before-tail' | 'durable-before-confirmation' | 'after-tail' | 'installed-before-receipt';
export type RestartCutOptions = { teamId: string; groupId: string; path: string; bytes?: string; opKey?: string; windowsPoolHelper?: string };
type FaultPoint = RestartCutPoint | 'busy-writer';
type FaultFixture = { fixture: { dir: string; cwd: string; node: string; packageRoot: string; env: NodeJS.ProcessEnv } };
type ChildInput = RestartCutOptions & { point: FaultPoint; label: string; root: string; fixtureDir: string; node: string;
  packageRoot: string; scratchRoots: string[]; gitRoot: string; providerImage: string };
type ActiveProvider = NonNullable<WorkspaceState['provider']> & { pid: number; identity: string };
type Pressure = { path: string; seed: number; bytes: number; digest: string };
type Cleanup = WorkspaceState['cleanupProgress'];
type Writer = { cwd: string; pid: number; dev: string; ino: string; body: string };
type WriterControl = { pid: number; ready(): Promise<Writer>; done(): Promise<number>; release(afterCut?: boolean): void };
type CutState = {
  head: string; sourceHead: string; pushedHead: string | null; workRev: number;
  checkpoint: { id: string; seq: number; object: string | null } | null;
  tail: WorkspaceTail; install: Omit<BranchInstall, 'token' | 'overlay' | 'fileChanges' | 'directoryIds'> | null;
  pushReceipt: { result: string; accepted_range: string | null } | null;
};
type Witness = { lease: WorkspaceLease; workerPid: number; workerIdentity: string; path: string; groupId: string;
  sourceGroupId: string; mount: WorkspaceStatus; stats: WorkspaceStats; providerIdentity: string; bytes: string;
  realDigest: string; realIndexDigest: string; before: CutState; atCut: CutState; writer?: Writer;
  pressure: Pressure; scratch: RestartScratchEvidence };
type StopProof = { worker: 'stopped'; provider: 'stopped'; oldMountAbsent: true; oldPoolAbsent: true; oldGitWindowsAbsent: true };
type DirtyStop = { writerIdentity: string; writerExitCode: number; writerCloseError: string | null;
  providerStoppedBeforeWriterRelease: true; kernelMount: string | null };
type CutWitness = Witness & { point: RestartCutPoint; checkpoint?: Pick<WorkspaceCheckpoint, 'id' | 'seq'>; dirtyStop?: DirtyStop };
type BusyWitness = Witness & { point: 'busy-writer'; writer: Writer; writerIdentity: string; writableHandles: number;
  blocked: Cleanup; released: Cleanup; nativeCloseError: string; drainError: string; writerExitCode: number; afterReleaseStats: WorkspaceStats };
export type RestartCutEvidence = CutWitness & { stopped: StopProof };
export type BusyWriterCutEvidence = BusyWitness & { stopped: StopProof };

const childTimeoutMs = 120_000;
const stageTimeoutMs = 45_000;
const stopTimeoutMs = 12_000;
const MiB = 1024 * 1024;
const reserveBytes = 128n * BigInt(MiB);
const pressurePath = 'pressure/restart-cut.bin';
const cutExit: Record<FaultPoint, number> = {
  'before-tail': 71, 'durable-before-confirmation': 72, 'after-tail': 73, 'installed-before-receipt': 74, 'busy-writer': 0,
};

function candidateModule<T>(root: string, file: string): Promise<T> {
  return import(pathToFileURL(join(root, file)).href) as Promise<T>;
}

function scope(input: ChildInput) {
  const { fixtureDir, root, packageRoot, label, groupId, teamId, path, point } = input;
  assert(/^[a-z0-9][a-z0-9.-]*$/i.test(label) && groupId && teamId && Object.hasOwn(cutExit, point), 'Invalid cut scope');
  requireOutside(fixtureDir, [checkout, packageRoot]);
  assert(!inside(checkout, packageRoot), 'Cut requires the package installation, not source modules');
  const project = realpathSync.native(root);
  assert(relative(join(fixtureDir, 'project'), project) === '', 'Cut repository is not the owned disposable fixture project');
  assert(inside(fixtureDir, input.gitRoot) && !inside(project, input.gitRoot), 'Git replay scratch must remain in the private temporary directory');
  assert(/^[\w.-]+(?:\/[\w.-]+)*$/.test(path) && !path.split('/').some(part => part === '.' || part === '..' || part === '.omp'),
    'Cut requires a normal project path');
  if (point !== 'busy-writer') assert(input.bytes && Buffer.byteLength(input.bytes) <= 64 * 1024, 'Missing bounded cut input');
  if (point === 'installed-before-receipt') assert(input.opKey, 'Missing exact push operation key');
}

function freeBytes(path: string): string {
  const volume = statfsSync(path, { bigint: true });
  return (volume.bavail * volume.bsize).toString();
}

async function nativeMountRow(root: string) {
  if (process.platform === 'linux') {
    return readFileSync('/proc/self/mountinfo', 'utf8').split('\n').find(row =>
      row.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))) === root);
  }
  assert.equal(process.platform, 'darwin');
  const command = Bun.spawn(['/sbin/mount'], { stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(6_000) });
  const [exit, stdout, stderr] = await Promise.all([command.exited, new Response(command.stdout).text(), new Response(command.stderr).text()]);
  assert.equal(exit, 0, stderr);
  return stdout.split('\n').find(row => row.includes(` on ${root} (`));
}

async function cleanupCutMount(ctx: VfsCaseContext, label: string, cut: CutWitness, temporary: string, env: NodeJS.ProcessEnv,
  reason: 'failed-auto-teardown' | 'detached-directory') {
  assert(cut.dirtyStop?.providerStoppedBeforeWriterRelease && cut.writer);
  assert.equal(processOwnerState(cut.writer.pid, cut.dirtyStop.writerIdentity), 'stopped');
  assert.equal(processOwnerState(cut.workerPid, cut.workerIdentity), 'stopped');
  assert.equal(processOwnerState(cut.mount.pid, cut.providerIdentity), 'stopped');
  if (process.platform === 'win32') return;
  const root = cut.mount.mountRoot;
  assert(cut.dirtyStop.kernelMount && relative(realpathSync.native(temporary), dirname(root)) === '' &&
    /^omp-workspace-[a-z0-9]{8}$/i.test(basename(root)), 'Refusing to clean a mount outside the exact private fixture location');
  const row = await nativeMountRow(root);
  if (row) {
    assert.equal(reason, 'failed-auto-teardown', 'A mount appeared after the teardown observation; refusing to detach it');
    assert.equal(row, cut.dirtyStop.kernelMount, 'Refusing to detach a changed mount identity');
    const command = process.platform === 'linux' ? ['fusermount3', '-u', '-z', root] : ['/sbin/umount', root];
    const result = await ctx.run(`${label}-detach-owned-mount`, command, { env, timeoutMs: 6_000 });
    const after = await nativeMountRow(root);
    ctx.record(`${label}-detach`, { reason, before: row, after: after ?? null, exitCode: result.exitCode });
    assert.equal(after, undefined, `The exact disconnected mount still exists: ${result.stderr.toString()}`);
  }
  const residual = lstatSync(root, { throwIfNoEntry: false });
  if (!residual) return;
  assert(residual.isDirectory() && residual.uid === process.getuid?.() && (residual.mode & 0o777) === 0o700,
    'The residual mount directory is not an owned private directory');
  rmdirSync(root);
  ctx.record(`${label}-mount-directory-removed`, { reason, root, attached: false });
}

async function observeStopped(ctx: VfsCaseContext, label: string, witness: CutWitness | BusyWitness): Promise<StopProof> {
  const { mount, providerIdentity, workerPid, workerIdentity, scratch } = witness;
  let last: { worker: string; provider: string; mount?: string | boolean | null; scratchRemaining?: string[] } | undefined;
  try {
    return await observe<StopProof>('Exact cut processes, automatic mount teardown and pool/Git backing removal', async () => {
      const worker = processOwnerState(workerPid, workerIdentity);
      const provider = processOwnerState(mount.pid, providerIdentity);
      const sample: NonNullable<typeof last> = { worker, provider };
      last = sample;
      if (worker !== 'stopped' || provider !== 'stopped') return;
      // The kernel may detach an aborted POSIX mount without removing its
      // empty directory. Observe the kernel before any fixture cleanup.
      if (witness.point === 'before-tail' && process.platform !== 'win32') {
        sample.mount = await nativeMountRow(mount.mountRoot) ?? null;
        if (sample.mount) assert.equal(sample.mount, witness.dirtyStop?.kernelMount, 'Mount identity changed during teardown');
      } else sample.mount = !!lstatSync(mount.mountRoot, { throwIfNoEntry: false });
      sample.scratchRemaining = restartScratchPresent(scratch);
      if (sample.mount || sample.scratchRemaining.length) return;
      return { worker: 'stopped', provider: 'stopped', oldMountAbsent: true, oldPoolAbsent: true, oldGitWindowsAbsent: true };
    }, stopTimeoutMs);
  } catch (error) {
    ctx.record(`${label}-automatic-teardown-failed`, { last: last ?? null, error: evidenceError(error) });
    throw error;
  }
}

export async function restartScratchRoots(ctx: VfsCaseContext, label: string, temporary: string, env: NodeJS.ProcessEnv) {
  if (process.platform === 'win32') {
    assert((env.SystemRoot ?? env.SYSTEMROOT) && env.USERPROFILE && env.LOCALAPPDATA,
      'Missing the disposable Windows profile environment');
    const volume = await ctx.run(`${label}-pool-directory`, [process.execPath, '--no-env-file', '--no-install',
      join(import.meta.dir, 'vfs-restart-cut-known-folder.ts')], { cwd: temporary, env, timeoutMs: 8_000 });
    assert.equal(volume.exitCode, 0, volume.stderr.toString());
    const { directory, roots } = JSON.parse(volume.stdout.toString()) as { directory: string; roots: string[] };
    assert(isAbsolute(directory) && roots.length && roots.every(root => isAbsolute(root)), 'Missing native LocalAppData backing roots');
    return roots;
  }
  // TMPDIR is the first real candidate. If it is unsuitable, keep the
  // platform fallback roots under the same reserve check before any write.
  let fallback = ['/tmp', '/var/tmp'];
  if (process.platform === 'darwin') {
    const result = await ctx.run(`${label}-pool-directory`, ['/usr/bin/getconf', 'DARWIN_USER_TEMP_DIR'], { env, timeoutMs: 6_000 });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    const directory = result.stdout.toString().trim();
    assert(isAbsolute(directory), 'macOS user temporary directory not observed');
    fallback = [directory, '/private/tmp', '/private/var/tmp'];
  }
  return [...new Set([temporary, ...fallback].flatMap(path =>
    lstatSync(path, { throwIfNoEntry: false }) ? [realpathSync.native(path)] : []))];
}

async function runCutProcess(ctx: VfsCaseContext, h: FaultFixture, label: string, point: FaultPoint, options: RestartCutOptions) {
  const { fixture } = h;
  const install = installedPackage(join(fixture.packageRoot, 'bin', 'omp-conductor.mjs'));
  const packageRoot = install.pkgDir;
  const manifest = install.pkgEvidence.component;
  const target = `${process.platform}-${process.arch}`;
  const providerImage = join(packageRoot, 'native', 'workspace', 'dist', target,
    process.platform === 'win32' ? 'omp-workspace.exe' : 'omp-workspace');
  const base = requireOutside(join(ctx.out, 'restart-cuts'), [checkout, packageRoot, fixture.cwd]);
  mkdirSync(base, { recursive: true });
  const directory = join(base, label);
  mkdirSync(directory);
  const inputFile = join(directory, 'input.json');
  const outputFile = join(directory, 'witness.json');
  const temporary = fixture.env.TMPDIR ?? fixture.env.TEMP;
  assert(temporary, 'Cut requires the owned fixture temporary directory');
  const gitRoot = realpathSync.native(temporary);
  assert(inside(fixture.dir, gitRoot) && !inside(fixture.cwd, gitRoot), 'Cut temporary directory is outside the disposable fixture');
  const roots = await restartScratchRoots(ctx, label, gitRoot, fixture.env);
  assert(roots.length > 0, 'No candidate backing directory available for disk preflight');
  const volumes = [...new Set([fixture.cwd, gitRoot, directory, ...roots])];
  const diskBefore = volumes.map(path => ({ path, freeBytes: freeBytes(path) }));
  ctx.record(`${label}-cut-preflight`, { point, disk: diskBefore, reserveBytes: reserveBytes.toString(), packageRoot,
    componentSha256: manifest.sha256 });
  for (const disk of diskBefore) assert(BigInt(disk.freeBytes) >= reserveBytes, `Insufficient free space for cut at ${disk.path}`);
  const helper = options.windowsPoolHelper && requireOutside(options.windowsPoolHelper, [checkout, packageRoot, fixture.cwd]);
  if (process.platform === 'win32') assert(helper, 'Use the T-A20 shared WinFsp pool observer');
  const input: ChildInput = { ...options, point, label, root: fixture.cwd, fixtureDir: fixture.dir, node: fixture.node, packageRoot,
    scratchRoots: roots, gitRoot, providerImage, windowsPoolHelper: helper };
  scope(input);
  writeEvidence(inputFile, input);
  const result = await ctx.run(`${label}-cut-process`, [process.execPath, '--no-env-file', '--no-install', import.meta.path, inputFile, outputFile],
    { cwd: directory, env: fixture.env, timeoutMs: childTimeoutMs });
  assert.equal(result.exitCode, cutExit[point], `Cut ${label} did not exit at ${point}: ${result.stderr.toString()}`);
  const witness = JSON.parse(readFileSync(outputFile, 'utf8')) as CutWitness | BusyWitness;
  assert.equal(witness.point, point);
  assert.equal(witness.lease.goalId, options.teamId);
  assert.equal(witness.sourceGroupId, options.groupId);
  assert.equal(witness.path, options.path);
  assert.equal(witness.mount.epoch, witness.lease.runEpoch);
  assert(witness.mount.pid !== witness.workerPid && witness.workerPid !== process.pid);
  assert(witness.mount.views[witness.groupId]?.rootIdentity.startsWith(`${witness.mount.instance}:`));
  ctx.record(`${label}-cut-witness`, { ...witness, mode: 'installed-component-fault-adjunct', exitCode: result.exitCode,
    raw: relative(ctx.out, outputFile) });
  let stopped: StopProof;
  try { stopped = await observeStopped(ctx, label, witness); }
  catch (failure) {
    if (witness.point === 'before-tail') try {
      await cleanupCutMount(ctx, label, witness, temporary, fixture.env, 'failed-auto-teardown');
    } catch (cleanup) {
      throw new AggregateError([failure, cleanup], 'Automatic teardown failed; owned cleanup also failed');
    }
    throw failure;
  }
  const retained = await inspectStoppedCut(input, witness);
  ctx.record(`${label}-cut-stopped`, { stopped, retained, oldMount: witness.mount.mountRoot, teardown: 'automatic',
    disk: volumes.map(path => ({ path, freeBytes: freeBytes(path) })) });
  if (witness.point === 'before-tail') await cleanupCutMount(ctx, label, witness, temporary, fixture.env, 'detached-directory');
  return { ...witness, stopped };
}

export async function runRestartCut(ctx: VfsCaseContext, h: FaultFixture, label: string, point: RestartCutPoint,
  options: RestartCutOptions): Promise<RestartCutEvidence> {
  const evidence = await runCutProcess(ctx, h, label, point, options);
  assert(evidence.point !== 'busy-writer');
  return evidence;
}

export async function runBusyWriterCut(ctx: VfsCaseContext, h: FaultFixture, label: string,
  options: RestartCutOptions): Promise<BusyWriterCutEvidence> {
  const evidence = await runCutProcess(ctx, h, label, 'busy-writer', options);
  assert(evidence.point === 'busy-writer');
  return evidence;
}

/** Check the old coordinator authority separately from the installed late expert result. */
export async function assertStaleCutLease(ctx: VfsCaseContext, h: FaultFixture, label: string, cut: RestartCutEvidence) {
  const { openWorkspaceStore } = await candidateModule<typeof StoreApi>(h.fixture.packageRoot, 'src/storage/workspace-store.ts');
  const store = openWorkspaceStore(h.fixture.cwd, cut.lease.goalId);
  try {
    const before = store.view();
    assert(before.workspace && before.workspace.runEpoch > cut.lease.runEpoch, 'The old epoch has not been replaced');
    assert.throws(() => store.assertLease(cut.lease), /Coordinator lease is not current/);
    let mutationEntered = false;
    assert.throws(() => store.mutate(() => { mutationEntered = true; }, cut.lease), /Coordinator lease is not current/);
    assert(!mutationEntered, 'An old epoch entered a mutation callback');
    assert.deepEqual(store.view(), before, 'A stale request changed the recovered board');
    ctx.record(`${label}-stale-cut-lease`, { rejectedEpoch: cut.lease.runEpoch, currentEpoch: before.workspace.runEpoch,
      currentInstance: before.workspace.provider?.instance ?? null, mutationEntered });
  } finally { store.close(); }
}

function smallText(path: string) {
  const stat = statSync(path);
  assert(stat.isFile() && stat.size <= 64 * 1024, 'Expected bounded fixture text');
  return readFileSync(path, 'utf8');
}

function saveWitness(path: string, witness: CutWitness | BusyWitness) {
  const fd = openSync(path, 'wx');
  try { writeFileSync(fd, JSON.stringify(witness) + '\n'); fsyncSync(fd); }
  finally { closeSync(fd); }
}

function writerProcess(node: string, cwd: string, path: string, witness: string, hold: boolean, bytes?: string): WriterControl {
  const child = Bun.spawn([node, join(import.meta.dir, 'vfs-restart-cut-writer.mjs'), cwd, path, witness],
    { cwd, stdin: 'pipe', stdout: 'ignore', stderr: 'inherit', windowsHide: true, signal: AbortSignal.timeout(stageTimeoutMs) });
  child.stdin.write(JSON.stringify({ bytes, hold }) + '\n');
  if (!hold) child.stdin.end();
  else child.stdin.flush();
  const done = async () => {
    const exitCode = await child.exited;
    assert.equal(exitCode, 0, `Dedicated writer ${child.pid} did not close its handle`);
    return exitCode;
  };
  const ready = () => observe('Dedicated writer open and mounted cwd', () => {
    const file = lstatSync(witness, { throwIfNoEntry: false });
    if (!file) {
      assert.equal(child.exitCode, null, 'Dedicated writer exited before its open-handle witness');
      return;
    }
    assert(file.isFile() && file.size <= 256 * 1024);
    const data = JSON.parse(readFileSync(witness, 'utf8')) as Writer;
    assert.equal(data.pid, child.pid);
    assert.equal(relative(cwd, data.cwd), '');
    const rootStat = statSync(cwd, { bigint: true });
    assert.equal(data.dev, String(rootStat.dev));
    assert.equal(data.ino, String(rootStat.ino));
    return data;
  }, 10_000);
  let released = false;
  const release = (afterCut = false) => {
    if (!hold || released || child.exitCode !== null) return;
    released = true;
    child.stdin.write(afterCut ? 'release-after-cut\n' : 'release\n');
    child.stdin.end();
  };
  return { pid: child.pid, ready, done, release };
}

function receipt(db: Database, input: ChildInput) {
  if (!input.opKey || !db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_branch_operations'").get()) return null;
  return db.query<{ result: string; accepted_range: string | null }, [string, string, string]>(
    "SELECT result,accepted_range FROM workspace_branch_operations WHERE goal_id=? AND group_id=? AND kind='push' AND op_key=?",
  ).get(input.teamId, input.groupId, input.opKey);
}

function snapshotCut(store: WorkspaceStore, input: ChildInput, groupId: string, readLedger: typeof CheckpointApi.readLedger,
  workspace: Pick<typeof WorkspaceApi, 'stoppedWorkspaceTail' | 'nativeWorkspaceGroup'>, lease?: WorkspaceLease): CutState {
  return store.read((board, db) => {
    const { nativeScope, baselineId } = board.workspace!;
    const tx = readLedger(board, db, groupId);
    const source = readLedger(board, db, input.groupId);
    assert(baselineId && tx && source);
    const tail = workspace.stoppedWorkspaceTail(input.root, baselineId, workspace.nativeWorkspaceGroup(groupId, nativeScope));
    assert(tail);
    const saved = tx.state.checkpoint;
    const intent = tx.state.branchInstall;
    return { head: tx.group.head, sourceHead: source.group.head, pushedHead: source.group.pushedHead ?? null,
      workRev: tx.group.workRev, tail, checkpoint: saved ? { id: saved.id, seq: saved.seq,
        object: saved.changes.find(entry => entry.path === input.path)?.object ?? null } : null,
      install: intent ? { epoch: intent.epoch, generation: intent.generation, groupId: intent.groupId,
        opKey: intent.opKey, source: intent.source, base: intent.base, main: intent.main, from: intent.from,
        mapping: intent.mapping, revision: intent.revision, paths: intent.paths, appliedPaths: intent.appliedPaths } : null,
      pushReceipt: receipt(db, input) };
  }, lease);
}

async function inspectStoppedCut(input: ChildInput, witness: CutWitness | BusyWitness) {
  const [{ openWorkspaceStore }, { readLedger }, workspace] = await Promise.all([
    candidateModule<typeof StoreApi>(input.packageRoot, 'src/storage/workspace-store.ts'),
    candidateModule<typeof CheckpointApi>(input.packageRoot, 'src/workspace/checkpoints.ts'),
    candidateModule<typeof WorkspaceApi>(input.packageRoot, 'src/workspace/workspace.ts'),
  ]);
  const store = openWorkspaceStore(input.root, input.teamId);
  try {
    const current = store.view().workspace;
    assert(current?.runEpoch === witness.lease.runEpoch);
    if (witness.point === 'busy-writer') {
      assert(!current.provider && !current.coordinator && !current.recovery);
      assert.deepEqual(current.cleanupProgress, witness.released);
      return { released: current.cleanupProgress };
    }
    assert(current.coordinator?.pid === witness.workerPid && current.coordinator.identity === witness.workerIdentity &&
      current.coordinator.session === witness.lease.session && current.provider?.instance === witness.mount.instance &&
      current.provider.pid === witness.mount.pid && current.provider.identity === witness.providerIdentity && !current.recovery,
    'The exact stopped epoch no longer owns its recovery evidence');
    const durable = snapshotCut(store, input, witness.groupId, readLedger, workspace);
    assert.deepEqual(durable, witness.atCut, 'The durable checkpoint or push receipt changed as the cut processes stopped');
    return durable;
  } finally { store.close(); }
}

async function cutChild(input: ChildInput, output: string) {
  scope(input);
  assert.equal(relative(input.gitRoot, realpathSync.native(tmpdir())), '', 'Child Git replay root differs from its preflighted temporary directory');
  const { root, packageRoot, node, teamId, groupId: sourceGroupId, point, path, bytes, opKey } = input;
  const load = <T>(file: string) => candidateModule<T>(packageRoot, `src/${file}.ts`);
  const [{ openWorkspaceStore }, { WorkspaceOwner }, { mainBranchId }, { recoverGroup, checkpointBranch, readLedger },
    { pushBranch }, workspace] = await Promise.all([
      load<typeof StoreApi>('storage/workspace-store'),
      load<typeof OwnerApi>('host/dispatch'),
      load<typeof BranchNames>('planning/names'),
      load<typeof CheckpointApi>('workspace/checkpoints'),
      load<typeof BranchApi>('workspace/branch-engine'),
      load<typeof WorkspaceApi>('workspace/workspace'),
    ]);
  const store = openWorkspaceStore(root, teamId);
  let owner: InstanceType<typeof WorkspaceOwner> | undefined;
  let provider: Workspace | undefined;
  try {
    const board = store.view();
    const ws = board.workspace;
    assert(ws?.goalId === teamId && ws.baselineId && !board.closed && !ws.provider && !ws.coordinator && !ws.recovery,
      'The cut requires a cleanly stopped team originally created by installed OMP');
    const mainId = mainBranchId(board);
    assert(board.groups?.some(group => group.groupId === sourceGroupId && group.kind && group.state !== 'discarded'));
    const groupId = point === 'installed-before-receipt' ? mainId : sourceGroupId;
    if (point === 'installed-before-receipt') assert.notEqual(mainId, sourceGroupId, 'Merge source must be an expert branch');
    const baselineId = ws.baselineId;
    const baseline = store.baseline();
    assert.equal(relative(baseline.root, root), '');
    const realDigest = sha256(smallText(join(root, path)));
    const realIndexDigest = sha256(readFileSync(baseline.repository.indexPath));
    const lease = store.claimCoordinator(`T-A20-cut-${input.label}-${crypto.randomUUID()}`);
    owner = new WorkspaceOwner(store, root, lease, ws.teamName ?? 'RestartCutOwner', 'Main');
    provider = await owner.ensureProvider();
    const mountedProvider = provider;
    const signal = AbortSignal.timeout(stageTimeoutMs);
    const mounted = await recoverGroup(store, provider, groupId, { signal });
    let sourceCwd = mounted.cwd;
    if (sourceGroupId !== groupId) sourceCwd = (await recoverGroup(store, provider, sourceGroupId, { signal })).cwd;
    const nativeGroup = workspace.nativeWorkspaceGroup(groupId, ws.nativeScope);
    const registration = store.view().workspace?.provider;
    assert(registration?.state === 'mounted' && registration.pid && registration.identity);
    const activeProvider: ActiveProvider = { ...registration, pid: registration.pid, identity: registration.identity };
    const stats = provider.stats?.bind(provider);
    assert(stats, 'The candidate does not expose the actual provider resource counters');
    const readStats = stats;
    const initialStats = await readStats();
    const pressureSize = initialStats.privateResidentBudgetBytes + 4 * MiB;
    assert(initialStats.privateResidentBudgetBytes > 0 && Number.isSafeInteger(pressureSize) && pressureSize <= 96 * MiB,
      'Cannot exceed the candidate resident budget within the bounded cut fixture');
    const pressureFile = join(mounted.cwd, pressurePath);
    const pressureSeed = 0xa200 + cutExit[point];
    const setupDisk = [...new Set([root, input.gitRoot, ...input.scratchRoots])].map(path => ({ path, freeBytes: freeBytes(path) }));
    for (const item of setupDisk) assert(BigInt(item.freeBytes) >= reserveBytes + 2n * BigInt(pressureSize),
      `Insufficient free space to exceed the measured resident budget at ${item.path}`);
    writeEvidence(join(dirname(output), 'pressure-preflight.json'), { setupDisk, pressureSize,
      residentBudgetBytes: initialStats.privateResidentBudgetBytes });
    assert(!lstatSync(join(root, pressurePath), { throwIfNoEntry: false }), 'The ignored input already exists in the real worktree');
    assert(!lstatSync(pressureFile, { throwIfNoEntry: false }), 'The ignored input survived the original stopped mount');
    mkdirSync(dirname(pressureFile), { recursive: true });
    const pressure = { ...await writePatternFile(pressureFile, pressureSize, pressureSeed, 64 * 1024),
      path: pressurePath, seed: pressureSeed };
    await waitForReleasedWriters(provider, groupId);
    const pressureCheckpoint = await checkpointBranch(store, provider, lease, groupId, signal);
    assert(![...pressureCheckpoint.changes, ...pressureCheckpoint.revisions].some(entry => entry.path === pressurePath),
      'The ignored physical input leaked into a checkpoint');
    assert.deepEqual(await digestFile(pressureFile), { bytes: pressure.bytes, digest: pressure.digest });
    const atStart = await provider.status();
    const view = atStart.views[groupId];
    const bound = store.view().groups?.find(group => group.groupId === groupId)?.view;
    assert(view && bound && bound.epoch === lease.runEpoch && view.cwd === mounted.cwd && bound.cwd === view.cwd &&
      view.generation === bound.generation && view.rootIdentity === mounted.rootIdentity && bound.rootIdentity === view.rootIdentity &&
      atStart.instance === registration.instance && atStart.pid === registration.pid && atStart.rootIdentity === registration.rootIdentity);
    const priorBytes = smallText(join(mounted.cwd, path));
    const before = snapshotCut(store, input, groupId, readLedger, workspace, lease);
    assert(before.checkpoint && !before.tail.dirty && !before.install && !before.pushReceipt);
    assert.equal(before.tail.id, before.checkpoint.id);
    assert.equal(before.tail.seq, before.checkpoint.seq);
    assert.equal(before.tail.generation, view.generation);
    let writer: Writer | undefined;
    async function currentWitness(heldWriter?: Writer): Promise<Witness> {
      const mount = await mountedProvider.status();
      const live = mount.views[groupId];
      assert(live && !live.ioFault);
      assert.deepEqual({ instance: mount.instance, epoch: mount.epoch, pid: mount.pid, mountRoot: mount.mountRoot, root: mount.rootIdentity },
        { instance: atStart.instance, epoch: lease.runEpoch, pid: atStart.pid, mountRoot: atStart.mountRoot, root: atStart.rootIdentity });
      assert.deepEqual({ cwd: live.cwd, generation: live.generation, root: live.rootIdentity },
        { cwd: view.cwd, generation: view.generation, root: view.rootIdentity });
      assert.deepEqual(store.view().workspace?.provider, activeProvider);
      assert.equal(processOwnerState(activeProvider.pid, activeProvider.identity), 'active');
      assert.equal(sha256(smallText(join(root, path))), realDigest, 'Virtual work escaped to the real worktree');
      assert.equal(sha256(readFileSync(baseline.repository.indexPath)), realIndexDigest, 'Virtual work changed the real index');
      assert.equal(statSync(pressureFile).size, pressure.bytes, 'Ignored bytes were cleared before mount exit');
      const counters = await readStats();
      assert(counters.temporaryUsedBytes > 0 && counters.temporaryFileHighWaterBytes >= counters.temporaryUsedBytes &&
        counters.temporaryWriteBytes > 0 && counters.temporaryReadBytes > 0,
        'The ignored file did not exercise real writes and reads through live spill extents');
      const scratchDir = join(dirname(output), 'scratch');
      mkdirSync(scratchDir);
      const { ctx } = vfsEvidence({ caseId: 'T-A20', out: scratchDir });
      const scratch = await observeRestartScratch(ctx, 'owned-cut', mount, counters, activeProvider.identity, input);
      return { lease, path, groupId, sourceGroupId, mount, providerIdentity: activeProvider.identity,
        workerPid: process.pid, workerIdentity: processIdentity(process.pid), bytes: heldWriter?.body ?? smallText(join(mounted.cwd, path)),
        realDigest, realIndexDigest, before, atCut: snapshotCut(store, input, groupId, readLedger, workspace, lease),
        stats: counters, writer, pressure, scratch };
    }
    const writerWitness = join(dirname(output), 'writer.json');
    async function stopAt(cut: RestartCutPoint, confirmation?: WorkspaceCheckpoint, held?: WriterControl): Promise<never> {
      assert.equal(point, cut);
      const observed = await currentWitness(held ? writer : undefined);
      const { atCut, mount } = observed;
      const live = mount.views[groupId]!;
      assert.equal(observed.bytes, bytes, 'Mounted readback did not observe the requested effect');
      assert.equal(live.checkpoint.dirty, atCut.tail.dirty);
      assert.equal(live.checkpoint.checkpointId, atCut.tail.id);
      assert.equal(live.checkpoint.seq, atCut.tail.seq);
      assert(!live.checkpoint.uncertain);
      if (cut !== 'installed-before-receipt') assert.equal(atCut.install, null);
      assert.equal(atCut.head, before.head, 'A checkpoint or pending installation advanced the main/branch head');
      assert.equal(atCut.sourceHead, before.sourceHead);
      assert.equal(atCut.pushedHead, before.pushedHead);
      assert.equal(atCut.pushReceipt, null);
      let dirtyStop: DirtyStop | undefined;
      if (cut === 'before-tail') {
        assert(held && writer?.pid === held.pid && live.writableHandles > 0, 'The dirty tail was not owned by the mounted writer');
        assert(atCut.tail.dirty && atCut.tail.id === before.tail.id && atCut.tail.seq === before.tail.seq && live.seq > atCut.tail.seq,
          'Dirty live bytes did not leave the prior durable tail as the only known checkpoint');
        assert.deepEqual(atCut.checkpoint, before.checkpoint);
        assert.equal(atCut.workRev, before.workRev);
        const kernelMount = process.platform === 'win32' ? null : await nativeMountRow(mount.mountRoot);
        assert(process.platform === 'win32' || kernelMount, 'Missing the live kernel mount identity before interruption');
        const writerIdentity = processIdentity(held.pid);
        writeEvidence(join(dirname(output), 'dirty-boundary.json'), { ...observed, writerIdentity, kernelMount });
        // Abort the installed Control's own spawned provider, not a PID
        // looked up by name, while the writer still owns the open handle.
        // Ordinary owner EOF teardown could itself release the native handles.
        assert('abort' in mountedProvider && typeof mountedProvider.abort === 'function');
        assert.equal(processOwnerState(held.pid, writerIdentity), 'active');
        assert.equal(processOwnerState(mount.pid, activeProvider.identity), 'active');
        mountedProvider.abort();
        await observe('The cut provider did not exit with its writer held', () =>
          processOwnerState(mount.pid, activeProvider.identity) === 'stopped' ? true : undefined, stopTimeoutMs);
        assert.equal(processOwnerState(held.pid, writerIdentity), 'active');
        held.release(true);
        const writerExitCode = await held.done();
        assert.equal(processOwnerState(held.pid, writerIdentity), 'stopped');
        const { closeError } = JSON.parse(readFileSync(`${writerWitness}.closed`, 'utf8')) as { closeError: string | null };
        dirtyStop = { writerIdentity, writerExitCode, writerCloseError: closeError, providerStoppedBeforeWriterRelease: true,
          kernelMount: kernelMount ?? null };
      } else {
        assert.equal(live.writableHandles, 0);
        assert(confirmation && !atCut.tail.dirty && atCut.tail.id === confirmation.id && atCut.tail.seq === confirmation.seq &&
          live.seq === confirmation.seq && confirmation.seq > before.tail.seq && confirmation.id !== before.tail.id);
        workspace.assertStoppedWorkspaceCheckpoint(root, baselineId, nativeGroup, atCut.tail);
        if (cut === 'after-tail') {
          assert.deepEqual(atCut.checkpoint, { id: confirmation.id, seq: confirmation.seq, object: sha256(bytes!) });
          assert.equal(atCut.workRev, before.workRev + 1);
        } else if (cut === 'durable-before-confirmation') {
          assert.deepEqual(atCut.checkpoint, before.checkpoint);
          assert.equal(atCut.workRev, before.workRev);
        } else {
          const intent = atCut.install;
          assert(intent && intent.opKey === opKey && intent.groupId === sourceGroupId && intent.source === before.sourceHead &&
            intent.main === before.head && intent.epoch === lease.runEpoch && intent.generation === live.generation &&
            intent.appliedPaths.includes(path) && atCut.checkpoint?.id === intent.from.id && atCut.checkpoint.seq === intent.from.seq &&
            atCut.tail.seq === intent.from.seq + 1 && intent.revision.revision !== before.head, 'No exact durable reservation for the real install');
        }
      }
      const checkpoint = confirmation && { id: confirmation.id, seq: confirmation.seq };
      saveWitness(output, { ...observed, point: cut, checkpoint, dirtyStop });
      // No owner drain: leave this exact stopped registration for reconciliation.
      process.exit(cutExit[cut]);
    }
    if (point === 'installed-before-receipt') {
      assert.equal(smallText(join(sourceCwd, path)), bytes, 'The normally saved branch does not have the requested merge image');
      assert.notEqual(priorBytes, bytes, 'The target already has those bytes; no real mainline installation would occur');
      const switchView = provider.switchView?.bind(provider);
      assert(switchView);
      provider.switchView = async (...args) => {
        assert.equal(args[0], groupId);
        const installed = await switchView(...args);
        return stopAt(point, installed);
      };
      const unexpected = await pushBranch(store, provider, lease, sourceGroupId, opKey!, signal);
      throw new Error(`Push completed without the real switch witness: ${JSON.stringify(unexpected)}`);
    }
    if (point === 'busy-writer') {
      const hold = writerProcess(node, mounted.cwd, path, writerWitness, true);
      let writerExitCode: number;
      let observed: Witness;
      let blocked: Cleanup;
      let nativeCloseError: string;
      let drainError: string;
      let writerIdentity: string;
      try {
        writer = await hold.ready();
        writerIdentity = processIdentity(hold.pid);
        if (bytes !== undefined) assert.equal(writer.body, bytes);
        assert.equal(writer.body, priorBytes);
        const count = (await provider.status()).views[groupId]?.writableHandles;
        assert(count, 'The dedicated process did not own an actual writable handle');
        const nativeRefusal = await provider.close().then(() => null, (error: unknown) => error);
        assert(nativeRefusal instanceof Error && 'code' in nativeRefusal && nativeRefusal.code === 'VIEWS_BUSY',
          'Native close did not return VIEWS_BUSY for the verified live writer');
        nativeCloseError = nativeRefusal.message;
        let failure: unknown;
        try { await owner.drain(); } catch (error) { failure = error; }
        assert(failure instanceof Error && /writable handles/i.test(failure.message) && failure.message.includes(`${groupId}: ${count}`),
          'Cleanup did not explicitly refuse the live writer');
        drainError = failure.message;
        const ws = store.view().workspace;
        blocked = ws?.cleanupProgress;
        assert(ws?.coordinator?.session === lease.session && ws.runEpoch === lease.runEpoch && blocked?.stage === 'blocked' &&
          blocked.blockers.some(item => item.resource === 'writable-handles' && item.code === 'VIEWS_BUSY'));
        assert.equal(processOwnerState(hold.pid, writerIdentity), 'active');
        observed = await currentWitness(writer);
        assert.equal(observed.mount.views[groupId]!.writableHandles, count);
        assert.deepEqual(observed.atCut, before);
      } finally { hold.release(); writerExitCode = await hold.done(); }
      assert.equal(processOwnerState(hold.pid, writerIdentity), 'stopped');
      await waitForReleasedWriters(provider, groupId);
      assert.equal((await provider.status()).views[groupId]!.writableHandles, 0);
      unlinkSync(pressureFile);
      await waitForReleasedWriters(provider, groupId);
      const afterReleaseStats = await observe('Released pressure ranges became neither reusable nor reclaimed', async () => {
        const current = await readStats();
        if (current.temporaryUsedBytes < observed.stats.temporaryUsedBytes &&
            (current.temporaryFreeBytes > observed.stats.temporaryFreeBytes ||
              current.temporaryFileBytes < observed.stats.temporaryFileBytes)) return current;
      }, 5_000);
      await owner.drain();
      const after = store.view().workspace;
      assert(after && !after.provider && !after.coordinator && !after.recovery);
      const released = after.cleanupProgress;
      assert(released?.stage === 'released' && !released.blockers.length && released.runEpoch === lease.runEpoch);
      assert.equal(processOwnerState(activeProvider.pid, activeProvider.identity), 'stopped');
      assert.deepEqual({ head: store.view().groups?.find(group => group.groupId === groupId)?.head, real: sha256(smallText(join(root, path))),
        index: sha256(readFileSync(baseline.repository.indexPath)) },
      { head: before.head, real: realDigest, index: realIndexDigest });
      saveWitness(output, { ...observed, point, writer, writerIdentity, writableHandles: observed.mount.views[groupId]!.writableHandles,
        blocked, released, nativeCloseError, drainError, writerExitCode, afterReleaseStats });
      return;
    }
    assert.notEqual(priorBytes, bytes);
    if (point === 'before-tail') {
      const hold = writerProcess(node, mounted.cwd, path, writerWitness, true, bytes!);
      try {
        writer = await hold.ready();
        assert.equal(writer.body, bytes);
        return await stopAt(point, undefined, hold);
      } finally { hold.release(); await hold.done(); }
    }
    const write = writerProcess(node, mounted.cwd, path, writerWitness, false, bytes!);
    await write.done();
    writer = await write.ready();
    assert.equal(writer.body, bytes);
    await waitForReleasedWriters(provider, groupId);
    if (point === 'durable-before-confirmation') {
      const checkpoint = provider.checkpoint.bind(provider);
      provider.checkpoint = async (...args) => {
        assert.equal(args[0], groupId);
        return stopAt(point, await checkpoint(...args));
      };
    }
    const confirmed = await checkpointBranch(store, provider, lease, groupId, signal);
    await stopAt('after-tail', confirmed);
  } catch (error) {
    // A failed assertion is not a cut. Close our own provider, preserving any
    // outstanding protection if it cannot be retired by its original owner.
    if (owner) try { await owner.drain(); } catch (cleanup) {
      try { await provider?.close(); } catch (close) { throw new AggregateError([error, cleanup, close], 'Cut fixture failed during teardown'); }
      throw new AggregateError([error, cleanup], 'Cut fixture left protected recovery state');
    }
    throw error;
  } finally { store.close(); }
}

if (import.meta.main) {
  const [, , input, output] = process.argv;
  assert(input && output && dirname(input) === dirname(output) && relative(process.cwd(), dirname(input)) === '');
  await cutChild(JSON.parse(readFileSync(input, 'utf8')) as ChildInput, output);
}
