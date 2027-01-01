import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, rmdirSync, rmSync, statSync, statfsSync, writeFileSync, writeSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { providerPath } from '../../bin/workspace-component.mjs';
import { digest } from '../../src/baseline/baseline-git.ts';
import { processIdentity, processOwnerState } from '../../src/storage/process-identity.ts';
import { assertStoppedWorkspaceCheckpoint, assertWorkspaceAvailable, nativeWorkspaceGroup, stoppedWorkspaceTail,
  type Workspace, type WorkspaceStatus } from '../../src/workspace/workspace.ts';
import { repository, sandbox, withEnvironment } from './git-baseline.ts';
import { vfsEvidence, type VfsCaseContext } from './vfs-evidence.ts';
import { adviseColdRead, digestFile, withStorageFixture, writePatternFile, type StorageFixture } from './vfs-storage.ts';

const source = fileURLToPath(new URL('../../', import.meta.url));
const entry = fileURLToPath(import.meta.url);
const MiB = 1024 * 1024;
const group = 'vfs-fault';
const diskName = 'stable.bin';
const ignored = 'pressure.tmp';
const mountSeed = { [diskName]: Buffer.alloc(8192, 0x31), '.gitignore': '*.tmp\n' };

async function compile(ctx: VfsCaseContext, directory: string, provider = false) {
  const win = process.platform === 'win32';
  const name = provider ? 'omp-workspace.exe' : win ? 'vfs-fault.exe' : 'vfs-fault';
  const binary = join(directory, name);
  let argv: string[];
  const env = { ...process.env };
  if (win) {
    const script = join(directory, 'compile.cmd');
    const winfsp = provider
      ? 'for /f "tokens=2,*" %%A in (\'reg query HKLM\\SOFTWARE\\WinFsp /v InstallDir /reg:32 2^>nul\') do if "%%A"=="REG_SZ" set "WINFSP=%%B"\r\nif not exist "%WINFSP%\\inc\\winfsp\\winfsp.h" exit /b 3\r\n'
      : '';
    const input = provider
      ? '/I"%WINFSP%\\inc" "%VFS_SOURCE%\\tests\\vfs-fault-provider.cpp" "%VFS_SOURCE%\\native\\workspace\\winfsp.cpp"'
      : '"%VFS_SOURCE%\\tests\\vfs-fault.cpp"';
    writeFileSync(script, `@echo off\r\nsetlocal\r\nset "VSCMD_SKIP_SENDTELEMETRY=1"\r\nif /i "%VSCMD_ARG_TGT_ARCH%"=="x64" goto compile\r\nfor /f "usebackq delims=" %%V in (\`"%ProgramFiles(x86)%\\Microsoft Visual Studio\\Installer\\vswhere.exe" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -find VC\\Auxiliary\\Build\\vcvars64.bat\`) do set "VCVARS=%%V"\r\nif not defined VCVARS exit /b 2\r\ncall "%VCVARS%" >nul || exit /b 2\r\n:compile\r\n${winfsp}cl /nologo /std:c++17 /EHsc /O2 /MT /utf-8 /DNOMINMAX /DOMP_WORKSPACE_TEMPORARY_TEST ${input} "%VFS_SOURCE%\\native\\workspace\\core.cpp" /Fe:${name} /link advapi32.lib bcrypt.lib shell32.lib ole32.lib\r\nexit /b %ERRORLEVEL%\r\n`);
    argv = [process.env.ComSpec ?? 'cmd.exe', '/d', '/c', script];
    env.VFS_SOURCE = source;
  } else {
    const libs = process.platform === 'darwin' ? ['-framework', 'CoreFoundation', '-framework', 'CoreServices', '-lsqlite3'] :
      (await succeeded(ctx, 'native-pkg-config', ['pkg-config', '--cflags', '--libs', 'libcrypto', 'sqlite3'])).trim().split(/\s+/);
    argv = [process.env.CXX ?? 'c++', '-std=c++17', '-O2', '-pthread', '-D_FILE_OFFSET_BITS=64',
      '-DOMP_WORKSPACE_TEMPORARY_TEST', join(source, 'tests', 'vfs-fault.cpp'), join(source, 'native', 'workspace', 'core.cpp'),
      '-o', binary, ...libs];
  }
  await succeeded(ctx, provider ? 'diagnostic-provider-compile' : 'native-compile', argv, { cwd: directory, env, timeoutMs: 90_000 });
  return binary;
}

export function buildWindowsPoolProbe(ctx: VfsCaseContext, directory: string): Promise<string> {
  assert.equal(process.platform, 'win32');
  return compile(ctx, directory);
}

async function succeeded(ctx: VfsCaseContext, name: string, cmd: string[], options?: Parameters<VfsCaseContext['run']>[2]) {
  const result = await ctx.run(name, cmd, options);
  assert.equal(result.exitCode, 0, `${name} failed: ${result.stdout.toString()}${result.stderr.toString()}`);
  return result.stdout.toString();
}

async function refused(promise: Promise<unknown>, code: string) {
  const failed = await promise.then(() => undefined, (error: NodeJS.ErrnoException) => error);
  assert(failed && failed.code === code, `Expected ${code}, got ${failed ?? 'success'}`);
  return { code, message: failed.message };
}

async function stats(provider: Workspace) {
  assert(provider.stats, 'Mounted provider did not expose native statistics.');
  return provider.stats();
}

async function observe<T>(description: string, sample: () => T | undefined | Promise<T | undefined>) {
  const deadline = performance.now() + 6000;
  for (;;) {
    const value = await sample();
    if (value !== undefined) return value;
    assert(performance.now() < deadline, description);
    await Bun.sleep(25);
  }
}

async function assertUniformFile(path: string, bytes: number, value: number) {
  const chunk = Buffer.alloc(MiB, value);
  const hash = createHash('sha256');
  for (let remaining = bytes; remaining > 0; remaining -= chunk.length) hash.update(chunk.subarray(0, remaining));
  assert.deepEqual(await digestFile(path), { bytes, digest: hash.digest('hex') },
    'A syscall-accepted range was replaced, zero-filled, or never written.');
}

async function waitForWriters(provider: Workspace) {
  return observe('The capacity writer did not settle', async () => {
    const status = await provider.status();
    return status.views[group]?.writableHandles === 0 ? status : undefined;
  });
}

async function quiescentStats(provider: Workspace) {
  return observe('Private write reservations did not drain', async () => {
    const counters = await stats(provider);
    return counters.privateBufferBytes === 0 ? counters : undefined;
  });
}

async function verifyRetry(provider: Workspace, path: string, write: () => Promise<void>, bytes: number, value: number) {
  const before = await quiescentStats(provider);
  await write();
  await waitForWriters(provider);
  const fd = openSync(path, 'r');
  let cachePolicy: string;
  try { cachePolicy = adviseColdRead(fd); }
  finally { closeSync(fd); }
  const written = await quiescentStats(provider);
  await assertUniformFile(path, bytes, value);
  const after = await quiescentStats(provider);
  assert(written.temporaryWriteBytes > before.temporaryWriteBytes && after.temporaryReadBytes > written.temporaryReadBytes &&
    after.temporaryUsedBytes > 0, 'Retry fit only in RAM or did not reread real temporary extents.');
  return { before, written, after, cachePolicy };
}

function capacityResult(output: string) {
  assert.match(output, /^PASS native-capacity error=ENOSPC prior=[0-9a-f]{64} initialReservation=0 failedReservation=0 retriedWriteBytes=[1-9][0-9]* kernel=.+$/m);
  return output.trim().split(/\r?\n/);
}

async function launchWindowsCapacity(ctx: VfsCaseContext, directory: string, helper: string, volume: string) {
  const overlay = join(directory, 'diagnostic-component');
  const module = join(overlay, 'bin', 'workspace-component.mjs');
  const native = join(overlay, 'native', 'workspace');
  const build = join(native, 'build');
  mkdirSync(join(overlay, 'bin'), { recursive: true });
  mkdirSync(build, { recursive: true });
  copyFileSync(join(source, 'bin', 'workspace-component.mjs'), module);
  copyFileSync(join(source, 'native', 'workspace', 'core.hpp'), join(native, 'core.hpp'));
  const exe = await compile(ctx, build, true);
  writeFileSync(join(build, 'quota-root.txt'), `${volume}\n`, { flag: 'wx' });

  // Only this child's ordinary host Control resolves the isolated binary.
  // Other imports, the collection path and the production component stay intact.
  const preload = join(overlay, 'preload.ts');
  const importer = join(source, 'src', 'workspace', 'workspace.ts');
  writeFileSync(preload, `
import { normalize } from 'node:path';
Bun.plugin({
  name: 'isolated WinFsp quota diagnostic',
  setup(build) {
    build.onResolve({ filter: /^\\.\\.\\/\\.\\.\\/bin\\/workspace-component\\.mjs$/ }, ({ importer }) => {
      if (normalize(importer).toLowerCase() === ${JSON.stringify(importer.toLowerCase())}) {
        return { path: ${JSON.stringify(module)} };
      }
    });
  },
});
`, { flag: 'wx' });
  const out = join(ctx.out, 'mounted-windows-quota');
  mkdirSync(out);
  const output = await succeeded(ctx, 'winfsp-mounted-capacity', [process.execPath, '--preload', preload, entry,
    'windows-mounted-capacity', out, exe, helper, volume], { timeoutMs: 60_000 });
  assert.match(output, /^MOUNTED WINFSP ENOSPC AND SPILL RETRY$/m);
  ctx.record('real-mounted-capacity', { fixture: 'compile-only bounded backing root',
    platformCallback: 'WinFsp native WriteFile, no buffering or failure injection',
    image: await digestFile(exe), evidenceDirectory: out });
}

async function windowsMountedCapacity(ctx: VfsCaseContext, exe: string, helper: string, volume: string) {
  await withStorageFixture(root => repository(root, mountSeed), async fixture => {
    const provider = await fixture.mount(1);
    const { cwd } = await provider.openView(group, 1);
    const file = join(cwd, diskName);
    const target = join(cwd, ignored);
    const old = Buffer.from(mountSeed[diskName]);
    old.write('previously confirmed');
    writeFileSync(file, old);
    await waitForWriters(provider);
    const checkpoint = await provider.checkpoint(group);
    const nativeGroup = nativeWorkspaceGroup(group, fixture.teamId);
    assert(checkpoint.changes.some(row => row.path === diskName && row.object === digest(old)));
    const budget = (await stats(provider)).privateResidentBudgetBytes;

    const failed = await succeeded(ctx, 'uncached-disk-full', [helper, 'windows-capacity', target, 'fill', String(budget + 16 * MiB)]);
    const rejected = /^MOUNT-WRITE error=(112|39) accepted=([1-9][0-9]*)$/m.exec(failed);
    assert(rejected, 'The actual WinFsp callback did not expose a disk-full condition.');
    const accepted = Number(rejected[2]);
    assert(accepted <= budget + 4 * MiB, 'Mounted write exceeded the verified capped backing.');
    const status = await waitForWriters(provider);
    assert.equal(status.views[group]?.ioFault, undefined, 'A synchronous disk-full error poisoned the mounted branch.');
    const atFailure = await quiescentStats(provider);
    assert(atFailure.temporaryUsedBytes > 0);
    const backing = await windowsPool(ctx, 'quota-owner-backing', helper, fixture.identity(provider), status, exe);
    assert.equal(backing.volume, String(statSync(volume, { bigint: true }).dev), 'Diagnostic pool was not on certified MemFS.');
    await assertUniformFile(target, accepted, 0x7c);
    assert(readFileSync(file).equals(old));
    const projected = await provider.checkpoint(group);
    assert.deepEqual(projected.changes, checkpoint.changes);
    assertStoppedWorkspaceCheckpoint(fixture.root, fixture.baseline.tree, nativeGroup, { ...checkpoint, generation: 1 });

    rmSync(target);
    const retryBytes = budget + MiB;
    const retry = await verifyRetry(provider, target, async () => {
      const response = await succeeded(ctx, 'uncached-spill-retry', [helper, 'windows-capacity', target, 'retry', String(retryBytes)]);
      assert(response.split(/\r?\n/).includes(`MOUNT-WRITE error=0 accepted=${retryBytes}`), 'Native retry result did not match the requested length.');
    }, retryBytes, 0x2a);
    const retried = Buffer.from(old);
    retried.write('retry after real ENOSPC');
    writeFileSync(file, retried);
    await waitForWriters(provider);
    const receipt = await provider.checkpoint(group);
    assert(receipt.changes.some(row => row.path === diskName && row.object === digest(retried)));
    assert(readFileSync(file).equals(retried));

    await fixture.close(provider);
    await verifyStopped(ctx, 'close', fixture, provider, status);
    assert.deepEqual(readdirSync(volume), [], 'Pool backing survived the diagnostic provider’s last close.');
    ctx.record('mount-transaction', { win32: Number(rejected[1]), accepted, atFailure, backing,
      retryBytes, retry, old: checkpoint.id, new: receipt.id, releasedBacking: true });
  });
  console.log('MOUNTED WINFSP ENOSPC AND SPILL RETRY');
}

async function windowsCapacity(ctx: VfsCaseContext, directory: string, exe: string) {
  const install = process.env['ProgramFiles(x86)'];
  const memfs = install && join(install, 'WinFsp', 'bin', 'memfs-x64.exe');
  if (!memfs || !existsSync(memfs)) {
    ctx.record('capacity-prerequisite', { status: 'unavailable', requirement: 'WinFsp MemFS installed with its directory-mount executable' });
    throw new Error('T-A05 needs WinFsp MemFS to provide a genuinely capped disposable filesystem.');
  }
  const mount = join(directory, 'capped-volume');
  const root = join(mount, 'pool');
  const argv = [memfs, '-n', '8', '-s', String(4 * MiB), '-F', 'OMP-Capacity', '-m', mount];
  const backend = Bun.spawn(argv, { stdout: 'pipe', stderr: 'pipe', windowsHide: true });
  const stdout = new Response(backend.stdout).text(), stderr = new Response(backend.stderr).text();
  try {
    const underlying = statSync(directory, { bigint: true }).dev;
    await observe('MemFS did not create a distinct private mounted volume', () => {
      assert.equal(backend.exitCode, null, 'MemFS exited before creating its mount');
      const volume = statSync(mount, { bigint: true, throwIfNoEntry: false });
      return volume && volume.dev !== underlying ? true : undefined;
    });
    mkdirSync(root);
    const output = await succeeded(ctx, 'native-real-windows-enospc', [exe, 'capacity', join(directory, 'native'), root]);
    assert.deepEqual(readdirSync(root), [], 'Delete-on-close pool name survived the native capacity subprocess.');
    ctx.record('native-real-capacity', { backing: 'WinFsp MemFS', policy: 'real per-file allocation cap',
      scope: 'fault-build Core using real WinFsp MemFS; mounted WinFsp callback exercised separately',
      capBytes: 4 * MiB, maxNodes: 8, pid: backend.pid, result: capacityResult(output), rootAfterClose: [] });
    await launchWindowsCapacity(ctx, directory, exe, root);
    assert.deepEqual(readdirSync(root), [], 'The mounted diagnostic provider did not release its exact quota backing.');
  } finally {
    if (backend.exitCode === null && backend.signalCode === null) backend.kill();
    const [exit, out, error] = await Promise.all([backend.exited, stdout, stderr]);
    ctx.record('capacity-volume-process', { argv, pid: backend.pid, exit, signal: backend.signalCode, stdout: out, stderr: error });
    // Never recurse into a disconnected mount. WinFsp normally removes the junction itself.
    try { rmdirSync(mount); }
    catch (failure) { if ((failure as NodeJS.ErrnoException).code !== 'ENOENT') throw failure; }
  }
}

// Only an explicitly provisioned dedicated volume may be filled, never /tmp,
// /dev/shm or a general-purpose volume. Memory-backed capacity does not prove
// any decrease in machine memory consumption.
function verifyLinuxQuota(volume: string, directory: string) {
  assert(isAbsolute(volume) && realpathSync(volume) === volume &&
    !['/', '/tmp', '/var/tmp', '/dev/shm', '/run', '/run/shm'].includes(volume), 'Unsafe test quota path.');
  const row = mountedLinux(volume);
  assert(row?.includes(' - tmpfs '), 'Expected a private tmpfs mounted at exactly the quota path.');
  const info = statSync(volume);
  assert(info.isDirectory() && (info.mode & 0o777) === 0o700 && info.uid === process.geteuid!(),
    'Expected a dedicated owner-only temporary volume.');
  assert.notEqual(info.dev, statSync(directory).dev, 'Quota path shares the fixture’s ordinary backing volume.');
  const stat = statfsSync(volume);
  assert(stat.type === 0x01021994 && stat.blocks * stat.bsize === 4 * MiB && stat.bavail === stat.blocks,
    'Refusing to write without an empty, kernel-capped 4 MiB test volume.');
  assert.deepEqual(readdirSync(volume), [], 'Refusing to fill a volume that contains other data.');
  return { row, capBytes: 4 * MiB, directory: volume, uid: info.uid, policy: 'real tmpfs capacity, memory-backed', stat };
}

async function linuxMountedCapacity(ctx: VfsCaseContext, volume: string) {
  await withStorageFixture(root => repository(root, mountSeed), async fixture => {
    const cap = statfsSync(volume);
    assert.equal(cap.type, 0x01021994, 'Refusing to use a non-tmpfs path for the capacity probe.');
    assert.equal(cap.blocks * cap.bsize, 4 * MiB, 'Refusing to write without the exact bounded volume.');
    const separateTemp = process.env.TMPDIR;
    assert(separateTemp !== volume, 'Durable workspace fixture must not use the constrained temporary volume.');
    const provider = await withEnvironment({ TMPDIR: volume }, () => fixture.mount(1));
    const { cwd } = await provider.openView(group, 1);
    const file = join(cwd, diskName);
    const old = Buffer.from(mountSeed[diskName]);
    old.write('previously confirmed');
    writeFileSync(file, old);
    await waitForWriters(provider);
    const checkpoint = await provider.checkpoint(group);
    const nativeGroup = nativeWorkspaceGroup(group, fixture.teamId);
    assert(checkpoint.changes.some(row => row.path === diskName && row.object === digest(old)));
    const target = join(cwd, ignored);
    const data = Buffer.alloc(MiB, 0x7c);
    const status = await provider.status();
    const writer = openSync(target, 'wx');
    let accepted = 0, failure: string | undefined, checkedPool = false;
    try {
      while (accepted < 24 * MiB && !failure) {
        try {
          const count = writeSync(writer, data, 0, data.length, accepted);
          assert(count > 0 && count <= data.length, 'Invalid accepted prefix from mounted write.');
          accepted += count;
          if (!checkedPool && (await stats(provider)).temporaryWriteBytes > 0) {
            assert.equal(linuxPool(status, volume).length, 1,
              'Refusing to proceed: the real provider did not back the first spill with the capped volume.');
            checkedPool = true;
          }
        } catch (error) {
          failure = (error as NodeJS.ErrnoException).code;
          if (failure !== 'ENOSPC') throw error;
        }
      }
      assert.equal(failure, 'ENOSPC', 'Actual mounted write did not surface the kernel capacity error.');
      assert.equal(fstatSync(writer).size, accepted, 'The mounted file differs from the syscall-accepted prefix.');
    } finally { closeSync(writer); }
    await waitForWriters(provider);
    await assertUniformFile(target, accepted, 0x7c);
    assert(readFileSync(file).equals(old));
    const atFailure = await quiescentStats(provider);
    assert(atFailure.temporaryWriteBytes > 0 && atFailure.temporaryUsedBytes > 0);
    const projected = await provider.checkpoint(group);
    assert.deepEqual(projected.changes, checkpoint.changes, 'Failed ignored writes changed confirmed content.');
    assertStoppedWorkspaceCheckpoint(fixture.root, fixture.baseline.tree, nativeGroup, { ...checkpoint, generation: 1 });
    const pool = linuxPool(status, volume);
    assert(pool.length === 1 && pool[0]!.allocated > 0, 'There was no real anonymous allocation on the capped volume.');
    const full = statfsSync(volume);
    assert(full.bavail < cap.bavail, 'The bounded volume did not show changed available space.');
    rmSync(target);
    const retryBytes = atFailure.privateResidentBudgetBytes + MiB;
    assert(retryBytes <= 24 * MiB, 'Retry input exceeds this disposable fixture’s working-set cap.');
    data.fill(0x2a);
    const retry = await verifyRetry(provider, target, async () => {
      const fd = openSync(target, 'wx');
      try {
        for (let offset = 0; offset < retryBytes;) {
          const n = Math.min(data.length, retryBytes - offset);
          const count = writeSync(fd, data, 0, n, offset);
          assert(count > 0 && count <= n, 'Invalid retry write length.');
          offset += count;
        }
      } finally { closeSync(fd); }
    }, retryBytes, 0x2a);
    const retried = Buffer.from(old);
    retried.write('retry after real ENOSPC');
    writeFileSync(file, retried);
    const receipt = await provider.checkpoint(group);
    assert(receipt.changes.some(row => row.path === diskName && row.object === digest(retried)));
    assert(readFileSync(file).equals(retried));
    await fixture.close(provider);
    assert.equal(statfsSync(volume).bavail, cap.bavail, 'Capacity was not reclaimed when the pool closed.');
    ctx.record('real-mounted-capacity', { errno: failure, accepted, checkpoint: checkpoint.id,
      receipt: receipt.id, pool, atFailure, retry, cap, full, released: statfsSync(volume) });
  });
}

async function realCapacity(ctx: VfsCaseContext, directory: string, exe: string) {
  if (process.platform === 'win32') return windowsCapacity(ctx, directory, exe);
  if (process.platform === 'linux') {
    const volume = process.env.OMP_VFS_TEST_QUOTA_DIR;
    if (!volume) {
      ctx.record('capacity-prerequisite', { status: 'unavailable',
        requirement: 'Set OMP_VFS_TEST_QUOTA_DIR to an empty owner-only 4 MiB tmpfs in a disposable mount namespace.' });
      throw new Error('T-A05 needs an independently provisioned private Linux quota mount (no elevation is attempted).');
    }
    ctx.record('capacity-volume', verifyLinuxQuota(volume, directory));
    const output = await succeeded(ctx, 'native-real-linux-enospc', [exe, 'capacity', join(directory, 'native'), volume]);
    ctx.record('native-real-capacity', { backing: 'private tmpfs', capBytes: 4 * MiB, result: capacityResult(output) });
    verifyLinuxQuota(volume, directory);
    await linuxMountedCapacity(ctx, volume);
    verifyLinuxQuota(volume, directory);
    return;
  }
  ctx.record('capacity-prerequisite', { status: 'unavailable', requirement: 'Disposable bounded macOS test volume' });
  throw new Error('No safe bounded macOS capacity volume is provisioned by this fixture.');
}

export async function case05(ctx: VfsCaseContext) {
  await assertWorkspaceAvailable();
  const component = providerPath();
  ctx.record('candidate-component', { path: component, image: await digestFile(component) });
  using directory = sandbox();
  const exe = await compile(ctx, directory.dir);
  const output = await succeeded(ctx, 'native-pool-faults', [exe, 'faults', join(directory.dir, 'injected')]);
  for (const fault of ['short-write', 'short-read', 'read-error', 'cancel', 'same-file', 'replacement']) {
    const line = output.split(/\r?\n/).find(row => row.startsWith(`PASS ${fault} `));
    assert(line, `Fault ${fault} did not produce an assertion receipt.`);
    ctx.record(`fault-${fault}`, { scope: 'compile-only Core + real temporary pool', receipt: line });
  }
  if (process.platform === 'win32') {
    await withStorageFixture(root => repository(root, mountSeed), async fixture => {
      const provider = await fixture.mount(1);
      const { cwd } = await provider.openView(group, 1);
      const filename = join(cwd, ignored);
      const expected = await writePatternFile(filename, 12 * MiB + 17, 0xa106);
      assert.deepEqual(await digestFile(filename), expected);
      const observed = await stats(provider);
      assert(observed.temporaryWriteBytes > 0 && observed.temporaryReadBytes > 0, 'Production WinFsp candidate did not spill and reread.');
      ctx.record('production-mounted-normal', { mount: await provider.status(), expected, observed,
        capacityFaultOnThisMount: 'not exercised: production Windows pool uses the OS-owned temporary directory' });
    });
  }
  await realCapacity(ctx, directory.dir, exe);
}

export function linuxPool(status: WorkspaceStatus, directory: string) {
  const proc = `/proc/${status.pid}/fd`;
  return readdirSync(proc).flatMap(fd => {
    const path = join(proc, fd);
    try {
      const name = readlinkSync(path);
      if (!name.startsWith(`${directory}/`) || !name.endsWith(' (deleted)')) return [];
      const f = statSync(path, { bigint: true });
      const info = readFileSync(`/proc/${status.pid}/fdinfo/${fd}`, 'utf8');
      if (readlinkSync(path) !== name) return [];
      const flags = /^flags:\s+([0-7]+)/m.exec(info);
      assert(flags && (parseInt(flags[1]!, 8) & 0o2000000) !== 0, 'Pool fd was not close-on-exec.');
      return [{ fd, path: name, links: Number(f.nlink), logical: Number(f.size), allocated: Number(f.blocks * 512n), info,
        device: String(f.dev), fileId: String(f.ino) }];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  });
}

function mountedLinux(root: string) {
  return readFileSync('/proc/self/mountinfo', 'utf8').split('\n').find(line => {
    const name = line.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    return name === root;
  });
}

async function windowsScratchProbe(ctx: VfsCaseContext, name: string, helper: string, owner: { pid: number; identity: string },
  status: WorkspaceStatus, expectedImage: string, mode: 'windows-pool' | 'windows-scratch') {
  const { pid, identity } = owner;
  assert.equal(status.pid, pid);
  const output = await succeeded(ctx, name, [helper, mode, String(pid), identity], { timeoutMs: 6000 });
  const rows = output.trimEnd().split(/\r?\n/).map(line => line.split('\t'));
  const images = rows.filter(([tag]) => tag === 'IMAGE');
  assert.equal(images.length, 1, 'Missing exact process executable identity.');
  assert.equal(realpathSync.native(images[0]![1]!).toLowerCase(), realpathSync.native(expectedImage).toLowerCase(),
    'Unexpected executable owns the measured scratch files.');
  return rows.flatMap(([tag, volume, file, allocated, logical, path]) => {
    if (tag !== 'POOL' && tag !== 'GIT') return [];
    assert(volume && file && path && /^\d+$/.test(allocated ?? '') && /^\d+$/.test(logical ?? ''), 'Incomplete physical scratch identity.');
    return [{ tag, pid, identity, volume, file, allocated: Number(allocated), logical: Number(logical), path }];
  });
}

export async function windowsPool(ctx: VfsCaseContext, name: string, helper: string, owner: { pid: number; identity: string },
  status: WorkspaceStatus, expectedImage: string) {
  const paths = await windowsScratchProbe(ctx, name, helper, owner, status, expectedImage, 'windows-pool');
  assert.equal(paths.length, 1, 'Expected one identifiable backing file in this provider’s live handle table.');
  const { tag, ...pool } = paths[0]!;
  assert(tag === 'POOL' && pool.allocated > 0 && pool.logical > 0, 'Incomplete physical pool identity.');
  return pool;
}

export function windowsScratchFiles(ctx: VfsCaseContext, name: string, helper: string, owner: { pid: number; identity: string },
  status: WorkspaceStatus, expectedImage: string) {
  return windowsScratchProbe(ctx, name, helper, owner, status, expectedImage, 'windows-scratch');
}

async function verifyPool(ctx: VfsCaseContext, stage: string, helper: string, fixture: StorageFixture, provider: Workspace,
  status: WorkspaceStatus, directory: string, component: string) {
  const counters = await stats(provider);
  assert(counters.temporaryWriteBytes > 0 && counters.temporaryUsedBytes > 0 &&
    counters.temporaryAllocatedBytes !== null && counters.temporaryAllocatedBytes > 0,
    'Candidate did not retain actual physically allocated temporary data.');
  if (process.platform === 'win32') {
    const backing = await windowsPool(ctx, `${stage}-owned-windows-file`, helper, fixture.identity(provider), status, component);
    ctx.record(`${stage}-pool`, { counters, backing });
    return backing.path.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
  }
  if (process.platform === 'linux') {
    const backing = linuxPool(status, directory);
    assert(backing.length === 1 && backing[0]!.links === 0 && backing[0]!.allocated > 0,
      'The true FUSE provider did not own an open, physically allocated and unlinked pool on the private scratch volume.');
    ctx.record(`${stage}-pool`, { counters, backing });
    return undefined;
  }
  const { pid, identity } = fixture.identity(provider);
  assert.equal(status.pid, pid);
  assert.equal(processOwnerState(pid, identity), 'active');
  const files = await succeeded(ctx, `${stage}-owned-mac-files`, ['/usr/sbin/lsof', '-a', '-p', String(pid), '-Ffnt'],
    { timeoutMs: 6000 });
  assert.equal(processOwnerState(pid, identity), 'active');
  const names = files.split('\n').filter(line => line.startsWith('n') && line.includes('/.omp-vfs-pool-'));
  assert.equal(names.length, 1, 'macFUSE backing could not be proven from the exact provider’s open files.');
  ctx.record(`${stage}-pool`, { counters, pid, identity, name: names[0] });
  return undefined;
}

async function nativeWriter(ctx: VfsCaseContext, fixture: StorageFixture, path: string, exe: string,
  provider: Workspace, mapped: boolean, original: Buffer) {
  const name = mapped ? 'writable-shared-mapping' : 'open-file-handle';
  const argv = [exe, mapped ? 'mapping' : 'handle', path];
  const child = Bun.spawn(argv, { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', windowsHide: true,
    signal: AbortSignal.timeout(20_000) });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  const stderr = new Response(child.stderr).text();
  let transcript = '', kernel: unknown;
  let refusals: unknown;
  try {
    while (!transcript.includes('\n')) {
      const item = await reader.read();
      assert(!item.done, 'Native writer terminated before it proved its open state.');
      transcript += decoder.decode(item.value, { stream: true });
    }
    assert.equal(transcript.trim(), `READY pid=${child.pid} fileHandleOpen=${mapped ? 0 : 1} mapped=${mapped ? 1 : 0}`);
    if (process.platform === 'linux') {
      const proc = `/proc/${child.pid}`;
      const fds = readdirSync(`${proc}/fd`).map(fd => readlinkSync(`${proc}/fd/${fd}`)).filter(value => value === path);
      const maps = readFileSync(`${proc}/maps`, 'utf8').split('\n').filter(row => row.endsWith(` ${path}`));
      assert.equal(fds.length, mapped ? 0 : 1, 'Kernel descriptor inventory disagrees with native readiness.');
      if (mapped) assert(maps.some(row => /^\S+ rw-s /.test(row)), 'Kernel did not observe the writable shared mapping.');
      kernel = { fds, maps };
    }
    const writer = (await provider.status()).views[group]?.writableHandles;
    assert(writer && writer > 0, 'Provider did not fence the native writer.');
    refusals = {
      writer,
      capture: await refused(provider.capture(group), 'WRITERS_PENDING'),
      checkpoint: await refused(provider.checkpoint(group), 'WRITERS_PENDING'),
      close: await refused(provider.close(), 'VIEWS_BUSY'),
    };
    assert(readFileSync(join(fixture.root, diskName)).equals(mountSeed[diskName]));
    child.stdin.write('w');
    child.stdin.end();
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      transcript += decoder.decode(item.value, { stream: true });
    }
    transcript += decoder.decode();
    assert.equal(await child.exited, 0, 'Native writer failed to release cleanly.');
    assert.match(transcript, /^PASS released-native-writer offset=4092 bytes=16$/m);
    const released = await observe('Provider did not observe the last native writer release', async () => {
      const status = await provider.status();
      return status.views[group]?.writableHandles === 0 ? status : undefined;
    });
    const expected = Buffer.from(original);
    expected.write('fault-late-write', 4092);
    assert(readFileSync(path).equals(expected), 'Writes after the file descriptor closed were not retained.');
    const receipt = await provider.checkpoint(group);
    assert(receipt.changes.some(row => row.path === diskName && row.object === digest(expected)), 'Late native edit not in the receipt.');
    ctx.record(`${name}-release`, { released, receipt, digest: digest(expected) });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    const [exit, diagnostic] = await Promise.all([child.exited, stderr]);
    reader.releaseLock();
    ctx.record(name, { argv, pid: child.pid, exit, signal: child.signalCode, transcript, stderr: diagnostic, kernel, refusals });
  }
}

async function verifyStopped(ctx: VfsCaseContext, stage: string, fixture: StorageFixture, provider: Workspace,
  status: WorkspaceStatus, mountRow?: string) {
  const { pid, identity } = fixture.identity(provider);
  assert.equal(status.pid, pid);
  await observe(`Provider PID ${pid} was not observed stopped`, () => {
    return processOwnerState(pid, identity) === 'stopped' ? true : undefined;
  });
  let cleanup = 'native';
  if (process.platform === 'linux' && stage === 'crash') {
    // FUSE auto_unmount can detach the exact mount after this snapshot but
    // before fusermount3 checks mtab. Decide by the kernel, not its stderr.
    const before = mountedLinux(status.mountRoot);
    if (before) {
      assert(mountRow && before === mountRow, 'Refusing to unmount a changed mount identity.');
      const result = await ctx.run('release-disconnected-fuse', ['fusermount3', '-u', '-z', status.mountRoot]);
      const after = mountedLinux(status.mountRoot);
      ctx.record('fuse-detach', { before, after: after ?? null, exitCode: result.exitCode });
      assert(!after || after === before, 'Mount identity changed during FUSE cleanup.');
      assert.equal(after, undefined, `The disconnected FUSE mount remains (exit ${result.exitCode}): ${result.stderr.toString()}`);
      cleanup = result.exitCode === 0
        ? 'exact disconnected FUSE mount released by owner'
        : 'kernel mount disappeared during owner cleanup attempt';
    } else cleanup = 'FUSE automatic teardown observed before owner cleanup';
  } else if (process.platform === 'darwin' && stage === 'crash' && existsSync(status.mountRoot)) {
    const current = (await succeeded(ctx, 'mac-mount-after-crash', ['/sbin/mount'])).split('\n')
      .find(line => line.includes(` on ${status.mountRoot} (`));
    if (current) {
      assert.equal(current, mountRow, 'Refusing to unmount a changed macFUSE mount identity.');
      await succeeded(ctx, 'release-disconnected-macfuse', ['/sbin/umount', status.mountRoot]);
      cleanup = 'exact disconnected macFUSE mount released by owner';
    }
  }
  if (process.platform === 'linux') assert.equal(mountedLinux(status.mountRoot), undefined);
  if (stage === 'crash') {
    try { rmdirSync(status.mountRoot); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  assert.equal(lstatSync(status.mountRoot, { throwIfNoEntry: false }), undefined, 'Mount path survived provider retirement.');
  ctx.record(`${stage}-stopped`, { pid, identity, instance: status.instance, root: status.mountRoot,
    rootIdentity: status.rootIdentity, cleanup, mountRow: mountRow ?? null });
}

export async function case06(ctx: VfsCaseContext) {
  await assertWorkspaceAvailable();
  const component = providerPath();
  ctx.record('candidate-component', { path: component, image: await digestFile(component) });
  using directory = sandbox();
  const exe = await compile(ctx, directory.dir);
  const result = await succeeded(ctx, 'native-pool-inheritance', [exe, 'inheritance', join(directory.dir, 'inheritance')]);
  assert.match(result, /^PASS pool-inheritance method=\S+ child=[1-9][0-9]* allocated=[1-9][0-9]* logical=[1-9][0-9]*(?: outsideOpenError=(?:5|32) finalBackingAbsent=1)?$/m);
  ctx.record('pool-non-inheritance', { exactNativeHandle: result.trim() });

  await withStorageFixture(root => repository(root, mountSeed), async fixture => {
    const temp = join(fixture.folder, 'scratch');
    mkdirSync(temp, { mode: 0o700 });
    const create = (epoch: number) => withEnvironment({ TMPDIR: temp, TMP: temp, TEMP: temp }, () => fixture.mount(epoch));
    const provider = await create(1);
    const { cwd } = await provider.openView(group, 1);
    const status = await provider.status();
    const pressure = join(cwd, ignored);
    const expected = await writePatternFile(pressure, 12 * MiB + 17, 0xa106);
    assert.deepEqual(await digestFile(pressure), expected);
    const backingBeforeClose = await verifyPool(ctx, 'before-close', exe, fixture, provider, status, temp, component);
    const file = join(cwd, diskName);
    await nativeWriter(ctx, fixture, file, exe, provider, false, mountSeed[diskName]);
    // A fresh, distinct edit is needed so a failed mmap write cannot pass
    // because the previous descriptor already left the expected bytes.
    const separate = Buffer.alloc(8192, 0x63);
    writeFileSync(file, separate);
    await nativeWriter(ctx, fixture, file, exe, provider, true, separate);
    const beforeRelease = await stats(provider);
    rmSync(pressure);
    const released = await observe('Deleted temporary allocations did not relinquish their references', async () => {
      const counters = await stats(provider);
      return counters.temporaryUsedBytes < beforeRelease.temporaryUsedBytes &&
        counters.temporaryAllocatedBytes !== null && beforeRelease.temporaryAllocatedBytes !== null &&
        counters.temporaryAllocatedBytes < beforeRelease.temporaryAllocatedBytes ? counters : undefined;
    });
    ctx.record('last-live-reference', { beforeRelease, released });
    await fixture.close(provider);
    await verifyStopped(ctx, 'close', fixture, provider, status);
    if (backingBeforeClose) {
      assert.equal(lstatSync(backingBeforeClose, { throwIfNoEntry: false }), undefined, 'Exact backing file survived a clean close.');
      ctx.record('close-backing-absent', { path: backingBeforeClose });
    }
    assert.deepEqual(readdirSync(temp), [], 'Clean close left files in the fixture’s isolated temporary directory.');

    const doomed = await create(2);
    const prior = await providerReceipt(fixture, group, 1);
    const doomedView = await doomed.openView(group, 2, prior.id);
    const ordinary = Buffer.from('confirmed ordinary draft across crash');
    writeFileSync(join(doomedView.cwd, 'confirmed.txt'), ordinary);
    const confirmed = await doomed.checkpoint(group);
    assert(confirmed.changes.some(entry => entry.path === 'confirmed.txt' && entry.object === digest(ordinary)));
    const ephemeral = join(doomedView.cwd, ignored);
    const ephemeralEvidence = await writePatternFile(ephemeral, 12 * MiB + 17, 0xa107);
    assert.deepEqual(await digestFile(ephemeral), ephemeralEvidence);
    const projected = await doomed.checkpoint(group);
    assert.deepEqual(projected.changes, confirmed.changes, 'Temporary writes became part of the confirmed receipt.');
    assert(!projected.revisions.some(entry => entry.path === ignored), 'Temporary path appeared in the durable namespace.');
    const crashStatus = await doomed.status();
    const backingBeforeCrash = await verifyPool(ctx, 'before-crash', exe, fixture, doomed, crashStatus, temp, component);
    const mountRow = process.platform === 'linux' ? mountedLinux(crashStatus.mountRoot) :
      process.platform === 'darwin' ? (await succeeded(ctx, 'mac-mount-before-crash', ['/sbin/mount'])).split('\n')
        .find(line => line.includes(` on ${crashStatus.mountRoot} (`)) : undefined;
    if (process.platform !== 'win32') assert(mountRow, 'Expected a real mounted filesystem before crashing it.');
    const { pid, identity } = fixture.identity(doomed);
    const unrelated = Bun.spawn([process.execPath, '-e', 'process.stdin.resume()'], { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' });
    const unrelatedIdentity = processIdentity(unrelated.pid);
    try {
      assert.equal(crashStatus.pid, pid);
      assert.equal(processOwnerState(pid, identity), 'active', 'Refusing to kill a PID not owned by this fixture.');
      process.kill(pid, 'SIGKILL');
      const transport = await refused(doomed.status(), 'PROVIDER_LOST');
      await verifyStopped(ctx, 'crash', fixture, doomed, crashStatus, mountRow);
      fixture.forget(doomed);
      assert.equal(processOwnerState(unrelated.pid, unrelatedIdentity), 'active');
      ctx.record('exact-crash-target', { pid, identity, transport, unrelated: { pid: unrelated.pid, identity: unrelatedIdentity } });
    } finally {
      unrelated.stdin.end();
      assert.equal(await unrelated.exited, 0, 'Unrelated control process was unexpectedly terminated.');
    }
    if (backingBeforeCrash) {
      assert.equal(lstatSync(backingBeforeCrash, { throwIfNoEntry: false }), undefined, 'Exact backing file survived provider crash.');
      ctx.record('crash-backing-absent', { path: backingBeforeCrash });
    }
    assert.deepEqual(readdirSync(temp), [], 'Crash left a replayable pool or an unremoved private mount directory.');

    const observed = await providerReceipt(fixture, group, 2);
    assert.equal(observed.id, projected.id);
    const resumed = await create(3);
    await refused(resumed.openView(group, 2, projected.id), 'STALE_GENERATION');
    const recovered = await resumed.openView(group, 3, projected.id);
    assert.notEqual(recovered.rootIdentity, doomedView.rootIdentity);
    assert(!existsSync(join(recovered.cwd, ignored)), 'Temporary pool bytes appeared in cold recovery.');
    assert(readFileSync(join(recovered.cwd, 'confirmed.txt')).equals(ordinary));
    assert.deepEqual(await resumed.capture(group), projected);
    assert.deepEqual(readFileSync(join(fixture.root, diskName)), mountSeed[diskName]);
    assert(!existsSync(join(fixture.root, 'confirmed.txt')), 'Mount altered the underlying Git worktree.');
    const after = await stats(resumed);
    assert.equal(after.temporaryUsedBytes, 0, 'Recovery retained pool payloads from the dead owner.');
    ctx.record('crash-and-remount', { observed, confirmed, projected, newMount: await resumed.status(), recoveredDigest: digest(ordinary),
      ephemeralBeforeCrash: ephemeralEvidence, ephemeralExistsAfterRemount: false, after });
    await fixture.close(resumed);
  });
}

async function providerReceipt(fixture: StorageFixture, id: string, generation: number) {
  const tail = await observe(`No durable generation ${generation} receipt was observed`, () => {
    const value = stoppedWorkspaceTail(fixture.root, fixture.baseline.tree, nativeWorkspaceGroup(id, fixture.teamId));
    return value?.generation === generation && !value.dirty ? value : undefined;
  });
  assert.match(tail.id, /^[a-f0-9]{64}$/);
  return tail;
}

if (import.meta.main) {
  const [mode, out, provider, helper, volume] = process.argv.slice(2);
  assert(process.platform === 'win32' && mode === 'windows-mounted-capacity' && out && provider && helper && volume,
    'This internal diagnostic is only run by T-A05.');
  await windowsMountedCapacity(vfsEvidence({ caseId: 'T-A05', out }).ctx, provider, helper, volume);
}

