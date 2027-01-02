import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { dlopen, ptr } from 'bun:ffi';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, renameSync,
  rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { grep } from '@oh-my-pi/pi-natives';
import { protocol } from '../bin/workspace-component.mjs';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { git } from '../src/baseline/baseline-git.ts';
import { processIdentity, processOwnerState } from '../src/storage/process-identity.ts';
import { readStoppedBranchCheckpoint } from '../src/workspace/mount-mapping.ts';
import { assertWorkspaceAvailable, mountWorkspace, nativeWorkspaceGroup, stoppedWorkspaceTail, type Workspace,
  type WorkspaceWritersReleased } from '../src/workspace/workspace.ts';

const live = test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1');

type FixtureOptions = { sharedText?: string; legacyCapture?: true };

function fixture({ sharedText = 'original', legacyCapture }: FixtureOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-winfsp-'));
  try {
    const directories = ['cold', 'hot', 'nested/changed', 'nested/深い'];
    for (const dir of directories) mkdirSync(join(root, dir), { recursive: true });
    for (const dir of directories) writeFileSync(join(root, dir, 'input.txt'), `baseline ${dir} needle-7397\n`);
    writeFileSync(join(root, 'shared.txt'), sharedText);
    writeFileSync(join(root, 'replace.txt'), 'old destination');
    writeFileSync(join(root, 'mapped.bin'), Buffer.alloc(4096, 0x61));
    git(root, ['init', '-q']).check();
    git(root, ['add', '.']).check();
    git(root, ['-c', 'user.name=WinFsp Test', '-c', 'user.email=winfsp@example.test', 'commit', '-qm', 'baseline']).check();
    return prepareBaseline(root, { legacyCapture });
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

async function withWorkspace(run: (workspace: Workspace, baseline: Baseline) => Promise<void>, options?: FixtureOptions) {
  await assertWorkspaceAvailable();
  const baseline = fixture(options);
  let workspace: Workspace | undefined;
  try {
    workspace = await mountWorkspace(baseline, 1);
    await run(workspace, baseline);
  } finally {
    await workspace?.close();
    rmSync(baseline.root, { recursive: true, force: true });
  }
}

async function expectRefusal(promise: Promise<unknown>, code: string, scope?: string) {
  const error = await promise.then(() => { throw new Error(`Expected ${code}, but the operation succeeded.`); }, (reason: unknown) => reason);
  expect(error).toMatchObject({ code, ...(scope && { message: expect.stringContaining(scope) }) });
}

async function childRead(cwd: string, file: string) {
  const child = Bun.spawn([process.execPath, '-e', 'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))', file], {
    cwd, stdout: 'pipe', stderr: 'pipe', windowsHide: true,
  });
  const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (exit) throw new Error(`Independent reader exited ${exit}: ${stderr}`);
  return stdout;
}

async function holdingFile(cwd: string, name: string, mapped: boolean) {
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$path = Join-Path (Get-Location).Path $env:WORKSPACE_TEST_FILE
$share = if ($env:WORKSPACE_TEST_MAP -eq '1') { [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete } else { [IO.FileShare]::None }
$file = [IO.File]::Open($path, 'Open', 'ReadWrite', $share)
if ($env:WORKSPACE_TEST_MAP -eq '1') {
  $map = [IO.MemoryMappedFiles.MemoryMappedFile]::CreateFromFile($file, "conductor-test-$PID", 0, 'ReadWrite', [IO.HandleInheritability]::None, $true)
  $view = $map.CreateViewAccessor()
  $file.Dispose()
}
try {
  [Console]::WriteLine('ready')
  [void][Console]::ReadLine()
  if ($null -ne $view) { $view.Write(7, [byte]0x5a); $view.Flush() }
} finally {
  if ($null -ne $view) { $view.Dispose(); $map.Dispose() } else { $file.Dispose() }
}`;
  const child = Bun.spawn(['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    cwd, env: { ...process.env, WORKSPACE_TEST_FILE: name, WORKSPACE_TEST_MAP: mapped ? '1' : '0' },
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', windowsHide: true,
  });
  const stderr = new Response(child.stderr).text();
  const reader = child.stdout.getReader();
  let message = '';
  try {
    while (!message.includes('\n')) {
      const next = await reader.read();
      if (next.done) throw new Error(`Win32 holder did not become ready: ${await stderr}`);
      message += Buffer.from(next.value).toString();
    }
    expect(message.trim()).toBe('ready');
  } catch (error) { child.kill(); throw error; }
  finally { reader.releaseLock(); }
  return async () => {
    child.stdin.write('\n');
    child.stdin.end();
    const exit = await child.exited;
    if (exit) throw new Error(`Win32 holder exited ${exit}: ${await stderr}`);
  };
}

live('mounts one real WinFsp volume with independent shared roots and stable directory moves', async () => {
  await withWorkspace(async (workspace, baseline) => {
    const [a, same, b] = await Promise.all([
      workspace.openView('group-a', 1), workspace.openView('group-a', 1), workspace.openView('group-b', 1),
    ]);
    expect(a).toEqual(same);
    const status = await workspace.status();
    expect(status.backend).toBe('winfsp');
    expect(a.rootIdentity).not.toBe(b.rootIdentity);
    expect(status.views['group-a'].rootIdentity).toBe(a.rootIdentity);
    expect(readdirSync(status.mountRoot)).toEqual([]);
    expect(existsSync(a.cwd)).toBe(true);
    expect(existsSync(b.cwd)).toBe(true);
    const ripgrep = Bun.which('rg');
    if (ripgrep) {
      const scan = Bun.spawnSync([ripgrep, '--hidden', '--no-ignore', 'needle-7397', '..'], { cwd: a.cwd, windowsHide: true });
      expect(scan.exitCode).toBe(1);
      expect(scan.stdout.toString()).toBe('');
      expect(scan.stderr.toString()).toBe('');
    }
    await expectRefusal(workspace.openView('group-a', 2), 'STALE_GENERATION');
    await expectRefusal(mountWorkspace(baseline, 2), 'WORKSPACE_ALREADY_MOUNTED');
    expect(await Promise.all([childRead(a.cwd, 'shared.txt'), childRead(same.cwd, 'shared.txt')])).toEqual(['original', 'original']);
    const search = await grep({ path: a.cwd, pattern: 'needle-7397', gitignore: false, hidden: true, followLinks: false });
    expect(search.matches).toHaveLength(4);
    expect(readdirSync(a.cwd).sort()).toEqual(['cold', 'hot', 'mapped.bin', 'nested', 'replace.txt', 'shared.txt']);

    readFileSync(join(a.cwd, 'hot/input.txt'));
    writeFileSync(join(a.cwd, 'nested/changed/input.txt'), 'group A');
    mkdirSync(join(a.cwd, 'nested/new'));
    writeFileSync(join(a.cwd, 'nested/new/file.txt'), 'new group A');
    for (const from of ['cold', 'hot', 'nested/changed', 'nested/new']) {
      renameSync(join(a.cwd, from), join(a.cwd, `${from}-moved`));
      expect(existsSync(join(a.cwd, from))).toBe(false);
    }
    expect(await childRead(a.cwd, 'nested/changed-moved/input.txt')).toBe('group A');
    expect(await childRead(b.cwd, 'nested/changed/input.txt')).toBe('baseline nested/changed needle-7397\n');
    expect(readFileSync(join(a.cwd, 'nested/new-moved/file.txt'), 'utf8')).toBe('new group A');
    expect(readFileSync(join(a.cwd, 'cold-moved/input.txt'), 'utf8')).toBe('baseline cold needle-7397\n');
    expect(() => renameSync(join(a.cwd, 'nested'), join(a.cwd, 'nested/inside'))).toThrow();
    expect(() => renameSync(join(a.cwd, 'shared.txt'), join(b.cwd, 'outside.txt'))).toThrow();
    expect(existsSync(join(b.cwd, 'outside.txt'))).toBe(false);

    const [baselineFile, alias, absent] = await workspace.inspect('group-a', ['shared.txt', 'SHARED.txt', 'no-file']);
    expect(alias).toEqual(baselineFile);
    expect(absent).toBeNull();
    expect(baselineFile).toMatchObject({ size: 8, mode: 0o100644, revision: '0', basename: 'shared.txt' });
    renameSync(join(a.cwd, 'shared.txt'), join(a.cwd, 'SHARED.TXT'));
    const [recased] = await workspace.inspect('group-a', ['ShArEd.TxT']);
    expect(recased).toMatchObject({ fileId: baselineFile!.fileId, basename: 'SHARED.TXT' });
    expect(BigInt(recased!.revision)).toBeGreaterThan(BigInt(baselineFile!.revision));
    const old = openSync(join(a.cwd, 'shared.txt'), 'r');
    try {
      renameSync(join(a.cwd, 'shared.txt'), join(a.cwd, 'replace.txt'));
      writeFileSync(join(a.cwd, 'shared.txt'), 'new file identity');
      expect(readFileSync(old, 'utf8')).toBe('original');
      expect(readFileSync(join(a.cwd, 'replace.txt'), 'utf8')).toBe('original');
      expect(readFileSync(join(b.cwd, 'replace.txt'), 'utf8')).toBe('old destination');
    } finally { closeSync(old); }
    const [recreated, renamed] = await workspace.inspect('group-a', ['shared.txt', 'replace.txt']);
    expect(recreated?.fileId).not.toBe(baselineFile?.fileId);
    expect(renamed?.fileId).toBe(baselineFile?.fileId);
    expect(BigInt(renamed!.revision)).toBeGreaterThan(BigInt(baselineFile!.revision));
    expect((await workspace.inspect('group-b', ['shared.txt']))[0]).toEqual(baselineFile);
    await expectRefusal(workspace.inspect('group-a', ['../private.txt']), 'INVALID_PATH');

    unlinkSync(join(a.cwd, 'replace.txt'));
    expect(existsSync(join(a.cwd, 'replace.txt'))).toBe(false);
    expect(existsSync(join(b.cwd, 'replace.txt'))).toBe(true);
    const transient = join(a.cwd, 'transient.txt');
    writeFileSync(transient, 'temporary overlay');
    unlinkSync(transient);
    const mapped = join(a.cwd, 'mapped.bin');
    writeFileSync(mapped, Buffer.alloc(4096, 0x7a));
    writeFileSync(mapped, Buffer.alloc(4096, 0x61));
    const checkpoint = await workspace.checkpoint('group-a');
    expect(checkpoint.changes.some(entry => entry.path === 'mapped.bin' || entry.path === 'transient.txt')).toBe(false);
    for (const path of ['mapped.bin', 'transient.txt']) {
      expect(checkpoint.revisions.find(revision => revision.path === path)?.revision).toMatch(/^[1-9]\d*$/);
    }
    expect(checkpoint.changes.find(entry => entry.path === 'replace.txt')).toMatchObject({ mode: 0, object: null });
    const snapshot = await workspace.snapshot('candidate-a', checkpoint.changes);
    expect(await workspace.snapshot('candidate-a', checkpoint.changes)).toBe(snapshot);
    await expectRefusal(workspace.snapshot('candidate-a', []), 'SNAPSHOT_ID_REUSED');
    expect(readFileSync(join(snapshot, 'shared.txt'), 'utf8')).toBe('new file identity');
    expect(() => writeFileSync(join(snapshot, 'shared.txt'), 'forbidden')).toThrow();
    expect(() => mkdirSync(join(snapshot, 'forbidden'))).toThrow();
    await workspace.close();
    expect(existsSync(status.mountRoot)).toBe(false);
    const recovered = await mountWorkspace(baseline, 2);
    try {
      const resumed = await recovered.openView('group-a', 2, checkpoint.id);
      expect(resumed.rootIdentity).not.toBe(a.rootIdentity);
      expect(resumed.cwd).not.toBe(a.cwd);
      expect(() => writeFileSync(join(a.cwd, 'shared.txt'), 'stale write')).toThrow();
      expect(await childRead(resumed.cwd, 'shared.txt')).toBe('new file identity');
    } finally { await recovered.close(); }
  });
}, 20_000);

live('keeps shared switched directories independent across WinFsp handles and restart', async () => {
  await withWorkspace(async (workspace, baseline) => {
    const ids = ['shared-a', 'shared-b'];
    const [a, b] = await Promise.all(ids.map(id => workspace.openView(id, 1)));
    const [hot, input] = await workspace.inspect(ids[0], ['hot', 'hot/input.txt']);
    const peer = baseline.entries.find(entry => entry.path === 'shared.txt')!;
    const changes = [
      { path: 'hot/input.txt', mode: 0, object: null, size: 0 },
      { path: 'hot', mode: 0, object: null, size: 0 },
      { path: 'HOT', mode: 0o40000, object: null, size: 0, fileId: hot!.fileId },
      { ...peer, path: 'HOT/Input.txt', fileId: input!.fileId },
    ];
    const hotPath = join(a.cwd, 'HOT'), movedPath = join(a.cwd, 'Moved');
    const reader = openSync(join(a.cwd, 'hot/input.txt'), 'r');
    try {
      for (const id of ids) await workspace.switchView!(id, 1, 0, changes);
      expect(readFileSync(reader, 'utf8')).toBe('baseline hot needle-7397\n');
      expect(readFileSync(join(a.cwd, 'hot/input.txt'), 'utf8')).toBe('original');
      expect(readdirSync(join(b.cwd, 'hot'))).toEqual(['Input.txt']);
      // WinFsp denies directory renames while any descendant handle is open.
      expect(() => renameSync(hotPath, movedPath)).toThrow();
    } finally { closeSync(reader); }

    renameSync(hotPath, movedPath);
    mkdirSync(join(a.cwd, 'hot'));
    expect(readdirSync(join(a.cwd, 'hot'))).toEqual([]);
    expect(readdirSync(movedPath)).toEqual(['Input.txt']);
    expect(existsSync(join(b.cwd, 'Moved'))).toBe(false);
    expect(readdirSync(join(b.cwd, 'HOT'))).toEqual(['Input.txt']);
    expect(readFileSync(join(b.cwd, 'hot/Input.txt'), 'utf8')).toBe('original');

    const [left, right] = await Promise.all(ids.map(id => workspace.checkpoint(id)));
    await workspace.close();
    const restored = await mountWorkspace(baseline, 2);
    try {
      const leftRoot = await restored.openView(ids[0], 2, left.id);
      const rightRoot = await restored.openView(ids[1], 2, right.id);
      expect(readdirSync(join(leftRoot.cwd, 'hot'))).toEqual([]);
      expect(readFileSync(join(leftRoot.cwd, 'Moved/input.txt'), 'utf8')).toBe('original');
      expect((await restored.inspect(ids[0], ['moved/INPUT.TXT']))[0]).toMatchObject({
        basename: 'Input.txt', fileId: input!.fileId,
      });
      expect(readdirSync(join(rightRoot.cwd, 'hot'))).toEqual(['Input.txt']);
      expect(existsSync(join(rightRoot.cwd, 'Moved'))).toBe(false);
    } finally { await restored.close(); }
  });
}, 20_000);

function expectElevation(pid: number, expected: boolean) {
  const kernel = dlopen('kernel32.dll', {
    OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'u64' },
    CloseHandle: { args: ['u64'], returns: 'i32' },
  });
  const security = dlopen('advapi32.dll', {
    OpenProcessToken: { args: ['u64', 'u32', 'ptr'], returns: 'i32' },
    GetTokenInformation: { args: ['u64', 'u32', 'ptr', 'u32', 'ptr'], returns: 'i32' },
  });
  const owner = kernel.symbols.OpenProcess(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
  const token = new BigUint64Array(1), elevated = new Uint32Array(1), size = new Uint32Array(1);
  try {
    expect(owner).not.toBe(0n);
    expect(security.symbols.OpenProcessToken(owner, 8, ptr(token))).not.toBe(0); // TOKEN_QUERY
    expect(security.symbols.GetTokenInformation(token[0], 20, ptr(elevated), 4, ptr(size))).not.toBe(0); // TokenElevation
    expect(size[0]).toBe(4);
    expect(elevated[0], `Unexpected elevation for PID ${pid}`).toBe(Number(expected));
  } finally {
    if (token[0]) kernel.symbols.CloseHandle(token[0]);
    if (owner) kernel.symbols.CloseHandle(owner);
    security.close();
    kernel.close();
  }
}

function workspaceGitPid(pid: number) {
  const children = Bun.spawnSync(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" -ErrorAction Stop | Select-Object Name,ProcessId | ConvertTo-Json -Compress`],
    { windowsHide: true });
  expect(children.exitCode, children.stderr.toString()).toBe(0);
  const rows: { Name: string; ProcessId: number }[] = [JSON.parse(children.stdout.toString())].flat();
  expect(rows.some(row => row.Name === 'omp-workspace.exe')).toBe(false);
  const git = rows.find(row => row.Name === 'git.exe');
  if (!git) throw new Error('Expected a live Git object reader.');
  return git.ProcessId;
}

live('resolves Node realpaths on WinFsp and refuses to unmount a held directory', async () => {
  expectElevation(process.pid, false);
  await withWorkspace(async workspace => {
    const view = await workspace.openView('group-a', 1);
    const { pid, backend, mountRoot } = await workspace.status();
    expect(backend).toBe('winfsp');
    expect(dirname(view.cwd)).toBe(mountRoot);
    expect(pid).not.toBe(process.pid);
    const identity = processIdentity(pid);
    expectElevation(pid, true);
    expect(readFileSync(join(view.cwd, 'shared.txt'), 'utf8')).toBe('original');
    expectElevation(workspaceGitPid(pid), false);
    const child = Bun.spawn(['node', '--input-type=module', '-e', `
      import { readFile, realpath, writeFile } from 'node:fs/promises';
      const paths = await Promise.all(['.', 'hot', 'hot/input.txt'].map(path => realpath(path)));
      await writeFile('child.txt', await readFile('shared.txt', 'utf8') + ' from Node');
      process.stdout.write(JSON.stringify({ cwd: process.cwd(), paths }));
    `], { cwd: view.cwd, stdout: 'pipe', stderr: 'pipe', windowsHide: true, timeout: 10_000 });
    const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(exit, stderr).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      cwd: view.cwd, paths: [view.cwd, join(view.cwd, 'hot'), join(view.cwd, 'hot/input.txt')],
    });
    expect(readFileSync(join(view.cwd, 'child.txt'), 'utf8')).toBe('original from Node');

    const kernel = dlopen('kernel32.dll', {
      CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'u64' },
      CloseHandle: { args: ['u64'], returns: 'bool' },
    });
    try {
      const handle = kernel.symbols.CreateFileW(ptr(Buffer.from(`${view.cwd}\0`, 'utf16le')), 1, 7, null, 3, 0x02000000, null);
      expect(BigInt(handle)).not.toBe(0xffffffffffffffffn);
      const idle = Promise.withResolvers<void>();
      const detach = workspace.onHandlesReleased!(idle.resolve);
      try {
        await expectRefusal(workspace.close(), 'VIEWS_BUSY', 'group-a:/');
        expect(processOwnerState(pid, identity)).toBe('active');
        expect(readFileSync(join(view.cwd, 'child.txt'), 'utf8')).toBe('original from Node');
      } finally { expect(kernel.symbols.CloseHandle(handle)).toBe(true); }
      await idle.promise;
      detach();
    } finally { kernel.close(); }
    await workspace.close();
    expect(processOwnerState(pid, identity)).toBe('stopped');
    expect(existsSync(mountRoot)).toBe(false);
  });
}, 180_000);

live('unmounts on the first close after native modules have been unloaded', async () => {
  await withWorkspace(async workspace => {
    const { cwd } = await workspace.openView('modules', 1);
    const image = readFileSync(join(process.env.SystemRoot!, 'System32', 'version.dll'));
    const kernel = dlopen('kernel32.dll', {
      LoadLibraryExW: { args: ['ptr', 'ptr', 'u32'], returns: 'u64' },
      FreeLibrary: { args: ['u64'], returns: 'bool' },
    });
    try {
      for (let i = 0; i < 6; i++) {
        const path = join(cwd, `extension-${i}.pyd`);
        writeFileSync(path, image);
        // Map a real executable image without running its initialization code.
        const module = kernel.symbols.LoadLibraryExW(ptr(Buffer.from(`${path}\0`, 'utf16le')), null, 1);
        expect(BigInt(module)).not.toBe(0n);
        expect(kernel.symbols.FreeLibrary(module)).toBe(true);
      }
      await workspace.close();
      expect(existsSync(cwd)).toBe(false);
    } finally { kernel.close(); }
  });
});

live('honors native exclusive shares and refuses checkpoint or unmount while retained mappings can write', async () => {
  await withWorkspace(async workspace => {
    const a = await workspace.openView('group-a', 1);
    const b = await workspace.openView('group-b', 1);
    const releaseExclusive = await holdingFile(a.cwd, 'shared.txt', false);
    try {
      expect(() => readFileSync(join(a.cwd, 'shared.txt'))).toThrow();
      expect(() => unlinkSync(join(a.cwd, 'shared.txt'))).toThrow();
      expect(await childRead(b.cwd, 'shared.txt')).toBe('original');
      await expectRefusal(workspace.close(), 'VIEWS_BUSY');
    } finally { await releaseExclusive(); }

    const [baselineFile] = await workspace.inspect('group-a', ['mapped.bin']);
    const releaseMapping = await holdingFile(a.cwd, 'mapped.bin', true);
    const idle = Promise.withResolvers<void>();
    const detach = workspace.onHandlesReleased!(idle.resolve);
    try {
      expect((await workspace.inspect('group-a', ['mapped.bin']))[0]).toEqual(baselineFile);
      await expectRefusal(workspace.checkpoint('group-a'), 'WRITERS_PENDING');
      await expectRefusal(workspace.close(), 'VIEWS_BUSY', 'group-a:/mapped.bin');
      expect(await workspace.watchHandles!()).toContain('group-a:/mapped.bin');
      await expectRefusal(workspace.checkpoint('group-a'), 'WRITERS_PENDING');
    } finally { await releaseMapping(); }
    await idle.promise;
    detach();
    expect(readFileSync(join(a.cwd, 'mapped.bin'))[7]).toBe(0x5a);
    expect(readFileSync(join(b.cwd, 'mapped.bin'))[7]).toBe(0x61);
    const [updatedFile] = await workspace.inspect('group-a', ['mapped.bin']);
    expect(updatedFile?.fileId).toBe(baselineFile?.fileId);
    expect(BigInt(updatedFile!.revision)).toBeGreaterThan(BigInt(baselineFile!.revision));
    const checkpoint = await workspace.checkpoint('group-a');
    expect(checkpoint.changes).toEqual([{
      path: 'mapped.bin', size: 4096, mode: 0o100644, object: expect.stringMatching(/^[a-f\d]{64}$/),
      fileId: expect.stringMatching(/^[1-9]\d*$/), revision: expect.stringMatching(/^[1-9]\d*$/),
      baseFileId: expect.stringMatching(/^[1-9]\d*$/),
    }]);
  });
}, 20_000);

live('records an immutable read failure against only the affected branch and rejects later proof', async () => {
  await withWorkspace(async (workspace, baseline) => {
    const a = await workspace.openView('group-a', 1, undefined, false, crypto.randomUUID());
    const b = await workspace.openView('group-b', 1);
    const [before] = await workspace.inspect('group-a', ['shared.txt']);
    const source = baseline.entries.find(entry => entry.path === 'shared.txt')!;
    const db = new Database(join(baseline.root, '.omp', 'conductor', 'objects.db'), { create: false });
    try {
      expect(db.query('DELETE FROM content_objects WHERE digest = ? AND full_kind = 1').run(source.object!).changes).toBe(1);
    } finally { db.close(); }

    expect(readdirSync(a.cwd)).toContain('shared.txt');
    const ready = (await workspace.status()).views['group-a'];
    expect(ready.proof).toMatchObject({ group: 'group-a', checkpointId: a.proof?.checkpointId });
    expect(ready.ioFault).toBeUndefined();
    expect(() => readFileSync(join(a.cwd, 'shared.txt'))).toThrow();
    const status = await workspace.status();
    const fault = status.views['group-a'].ioFault;
    expect(fault).toMatchObject({ operation: 'read', fileId: before!.fileId, offset: '0' });
    expect(fault!.seq).toBeGreaterThan(0);
    expect(fault!.length).toBeGreaterThanOrEqual(source.size);
    expect(status.views['group-a'].proof).toBeUndefined();
    expect(status.views['group-b'].ioFault).toBeUndefined();

    const incomplete = await grep({ path: a.cwd, pattern: 'needle-7397|original', gitignore: false, hidden: true, followLinks: false });
    expect(incomplete.matches).toHaveLength(4);
    expect(incomplete.matches.some(match => match.path === 'shared.txt')).toBe(false);
    await expectRefusal(workspace.inspect('group-a', ['hot/input.txt']), 'WORKSPACE_IO_FAULT');
    await expectRefusal(workspace.checkpoint('group-a'), 'WORKSPACE_IO_FAULT');
    expect(await childRead(b.cwd, 'hot/input.txt')).toContain('needle-7397');
  }, { legacyCapture: true });
}, 20_000);

live('an attested empty file with a missing sealed body fails its first WinFsp readable open', async () => {
  await withWorkspace(async (workspace, baseline) => {
    const name = 'shared.txt';
    const { object } = baseline.entries.find(entry => entry.path === name)!;
    {
      using catalog = new Database(join(baseline.root, '.omp', 'conductor', 'objects.db'), { readwrite: true, strict: true });
      expect(catalog.run('DELETE FROM content_objects WHERE digest=? AND full_kind=1 AND size=0', [object!]).changes).toBe(1);
    }
    const opened = await workspace.openView('empty', 1, undefined, false, crypto.randomUUID());
    const [entry] = await workspace.inspect('empty', [name]);
    expect(entry).toMatchObject({ size: 0 });
    expect(opened.proof).toMatchObject({ group: 'empty', generation: 1, seq: 0 });
    expect(readdirSync(opened.cwd)).toContain(name);
    const before = (await workspace.status()).views.empty;
    expect(before.proof).toEqual(opened.proof);
    expect(before.ioFault).toBeUndefined();

    expect(() => {
      const fd = openSync(join(opened.cwd, name), 'r');
      try { readSync(fd, Buffer.alloc(1), 0, 1, 0); } finally { closeSync(fd); }
    }).toThrow();
    const status = await workspace.status();
    const fault = status.views.empty.ioFault;
    expect(fault).toMatchObject({ operation: 'read', fileId: entry!.fileId, offset: '0', length: 0 });
    expect(fault!.seq).toBeGreaterThan(0);
    expect(status.views.empty.proof).toBeUndefined();
  }, { legacyCapture: true, sharedText: '' });
}, 20_000);

live('rejects a stale Win32 delete disposition and preserves legacy delete through another handle cleanup', async () => {
  await withWorkspace(async workspace => {
    const a = await workspace.openView('group-a', 1);
    const b = await workspace.openView('group-b', 1);
    const file = join(a.cwd, 'shared.txt');
    const kernel = dlopen('kernel32.dll', {
      CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'u64' },
      SetFileInformationByHandle: { args: ['u64', 'u32', 'ptr', 'u32'], returns: 'bool' },
      WriteFile: { args: ['u64', 'ptr', 'u32', 'ptr', 'ptr'], returns: 'bool' },
      FlushFileBuffers: { args: ['u64'], returns: 'bool' },
      CloseHandle: { args: ['u64'], returns: 'bool' },
    });
    const openForDelete = (path: string, deleteOnClose = false) => {
      const handle = kernel.symbols.CreateFileW(ptr(Buffer.from(`${path}\0`, 'utf16le')), deleteOnClose ? 0x40010000 : 0x10000,
        7, null, 3, deleteOnClose ? 0x04000000 : 0, null);
      if (handle === 0xffffffffffffffffn) throw new Error('CreateFileW could not acquire the shared DELETE handle.');
      return handle;
    };
    const disposition = (handle: bigint, remove: boolean) =>
      kernel.symbols.SetFileInformationByHandle(handle, 4, ptr(Buffer.from([Number(remove), 0, 0, 0])), 4);
    try {
      const stale = openForDelete(file);
      try {
        writeFileSync(file, 'new revision');
        expect(disposition(stale, true)).toBe(false);
      } finally { kernel.symbols.CloseHandle(stale); }
      expect(readFileSync(file, 'utf8')).toBe('new revision');

      const cancel = openForDelete(file);
      try {
        expect(disposition(cancel, true)).toBe(true);
        expect(disposition(cancel, false)).toBe(true);
      } finally { kernel.symbols.CloseHandle(cancel); }
      expect(readFileSync(file, 'utf8')).toBe('new revision');

      const reader = openSync(file, 'r');
      try {
        const accepted = openForDelete(file);
        try { expect(disposition(accepted, true)).toBe(true); }
        finally { kernel.symbols.CloseHandle(accepted); }
        expect(readFileSync(reader, 'utf8')).toBe('new revision');
      } finally { closeSync(reader); }
      expect(existsSync(file)).toBe(false);

      const onClose = join(a.cwd, 'replace.txt');
      const temporary = openForDelete(onClose, true);
      try {
        const bytes = Buffer.from('temporary contents');
        const written = Buffer.alloc(4);
        expect(kernel.symbols.WriteFile(temporary, ptr(bytes), bytes.length, ptr(written), null)).toBe(true);
        expect(written.readUInt32LE()).toBe(bytes.length);
        expect(kernel.symbols.FlushFileBuffers(temporary)).toBe(true);
      } finally { kernel.symbols.CloseHandle(temporary); }
      expect(existsSync(onClose)).toBe(false);
      const status = await workspace.status();
      expect(status.views['group-a'].ioFault).toBeUndefined();
      expect(await childRead(b.cwd, 'shared.txt')).toBe('original');
    } finally { kernel.close(); }
  });
}, 20_000);

live('shares native cache bytes and refreshes catalog and directory identities independently', async () => {
  await withWorkspace(async (workspace, baseline) => {
    const a = await workspace.openView('cache-a', 1);
    const b = await workspace.openView('cache-b', 1);
    const initial = await workspace.stats!();
    expect(initial.cleanBytes).toBe(0);
    expect(initial.indexBytes).toBeGreaterThan(0);
    expect(initial.sqliteBytes).toBeGreaterThan(0);

    expect(await childRead(a.cwd, 'shared.txt')).toBe('original');
    const warm = await workspace.stats!();
    expect(warm.wholeBytes).toBe(8);
    const data = Buffer.from('original');
    const digest = baseline.entries.find(entry => entry.path === 'shared.txt')!.object!;
    const db = new Database(join(baseline.root, '.omp', 'conductor', 'objects.db'), { create: false });
    try {
      db.transaction(() => {
        expect(db.query('DELETE FROM content_objects WHERE digest=?').run(digest).changes).toBe(1);
        db.query(`INSERT INTO content_objects(id,digest,size,full_kind,body)
          SELECT MAX(id)+2,?, ?,1,? FROM content_objects`).run(digest, data.length, data);
      })();
    } finally { db.close(); }
    expect(await childRead(b.cwd, 'shared.txt')).toBe('original');
    const shared = await workspace.stats!();
    expect(shared.cleanBytes).toBe(warm.cleanBytes);
    expect(shared.cleanHits).toBeGreaterThan(warm.cleanHits);
    expect(shared.cleanPeakBytes).toBeLessThanOrEqual(shared.cleanBudgetBytes);
    expect(shared.rangeBytes).toBe(0);
    expect(shared.sqlitePeakBytes).toBeGreaterThanOrEqual(shared.sqliteBytes);

    const dir = join(a.cwd, 'hot');
    expect(readdirSync(dir)).toEqual(['input.txt']);
    expect(existsSync(join(dir, 'new.txt'))).toBe(false);
    renameSync(dir, join(a.cwd, 'previous-hot'));
    mkdirSync(dir);
    writeFileSync(join(dir, 'new.txt'), 'reinstalled directory');
    expect(readdirSync(dir)).toEqual(['new.txt']);
    expect(readFileSync(join(dir, 'new.txt'), 'utf8')).toBe('reinstalled directory');
    expect(readdirSync(join(b.cwd, 'hot'))).toEqual(['input.txt']);
    const after = await workspace.stats!();
    expect(after.viewHandlesPeak).toBeGreaterThan(0);
    expect(after.budget.peak.usedBytes + after.budget.peak.reservedBytes).toBeLessThanOrEqual(after.budget.limitBytes);
  }, { legacyCapture: true });
}, 20_000);

live('rejects an incompatible control header before touching a project', async () => {
  const exe = join(import.meta.dir, '..', 'native', 'workspace', 'build', 'omp-workspace.exe');
  const input = Buffer.alloc(21);
  input.writeUInt32LE(17, 0);
  input.writeUInt32LE(protocol - 1, 4);
  input.writeUInt32LE(1, 8);
  input.writeBigUInt64LE(1n, 12);
  input.writeUInt8(1, 20);
  const child = Bun.spawn([exe], { stdin: input, stdout: 'pipe', stderr: 'pipe', windowsHide: true });
  const [exit, frame] = await Promise.all([child.exited, new Response(child.stdout).arrayBuffer()]);
  expect(exit).toBe(2);
  const reply = Buffer.from(frame);
  expect(reply.readUInt32LE(4)).toBe(protocol);
  expect(reply.readUInt8(20)).toBe(1);
  expect(reply.toString('utf8', 25, 25 + reply.readUInt32LE(21))).toBe('WORKSPACE_PROTOCOL');
});

live('an ordinary directory mount starts from HEAD, not the index or uncommitted files', async () => {
  const { root } = fixture();
  let workspace: Workspace | undefined;
  try {
    const tracked = join(root, 'shared.txt');
    writeFileSync(tracked, 'staged bytes');
    git(root, ['add', 'shared.txt']).check();
    writeFileSync(tracked, 'unstaged bytes');
    writeFileSync(join(root, 'untracked.txt'), 'user-only content');
    const baseline = prepareBaseline(root);
    workspace = await mountWorkspace(baseline, 1);
    const { cwd } = await workspace.openView('main', 1);
    expect(readFileSync(join(cwd, 'shared.txt'), 'utf8')).toBe('original');
    expect(existsSync(join(cwd, 'untracked.txt'))).toBeFalse();
    expect(existsSync(join(cwd, '.omp', 'conductor'))).toBe(false);
    expect((await workspace.checkpoint('main')).changes).toEqual([]);
    expect(git(root, ['show', 'HEAD:shared.txt']).text()).toBe('original');
    expect(git(root, ['show', ':shared.txt']).text()).toBe('staged bytes');
    expect(readFileSync(tracked, 'utf8')).toBe('unstaged bytes');
    expect(readFileSync(join(root, 'untracked.txt'), 'utf8')).toBe('user-only content');
  } finally {
    await workspace?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);

live('WinFsp directory mounts give teams independent leases, captures and crash checkpoints', async () => {
  const baseline = fixture();
  const teamA = crypto.randomUUID(), teamB = crypto.randomUUID();
  const kernel = dlopen('kernel32.dll', { GetLogicalDrives: { args: [], returns: 'u32' } });
  const mount = (teamId: string, epoch: number) => mountWorkspace(baseline, epoch, {
    teamId, instance: crypto.randomUUID(), onSpawn: ({ pid }) => expect(pid).toBeGreaterThan(0),
  });
  let first: Workspace | undefined, second: Workspace | undefined;
  try {
    const drives = kernel.symbols.GetLogicalDrives();
    await assertWorkspaceAvailable();
    first = await mount(teamA, 1);
    second = await mount(teamB, 1);
    await expectRefusal(mount(teamA, 2), 'WORKSPACE_ALREADY_MOUNTED');
    const [viewA, viewB] = await Promise.all([first.openView('main', 1), second.openView('main', 1)]);
    const mountA = (await first.status()).mountRoot, mountB = (await second.status()).mountRoot;
    expect(mountA).not.toBe(mountB);
    for (const [point, view] of [[mountA, viewA], [mountB, viewB]] as const) {
      expect(isAbsolute(point)).toBe(true);
      expect(basename(point)).toMatch(/^omp-workspace-[a-f\d]{32}$/);
      expect(dirname(view.cwd)).toBe(point);
      expect(statSync(point).isDirectory()).toBe(true);
    }
    expect(kernel.symbols.GetLogicalDrives()).toBe(drives);
    const held = openSync(join(viewA.cwd, 'mapped.bin'), 'r+');
    const released = Promise.withResolvers<WorkspaceWritersReleased>();
    const unsubscribe = first.onWritersReleased!(released.resolve);
    try {
      writeFileSync(join(viewA.cwd, 'shared.txt'), 'team A draft');
      await expectRefusal(first.checkpoint('main'), 'WRITERS_PENDING', 'at mapped.bin');
      await expectRefusal(first.checkpoint('main', ['mapped.bin']), 'WRITERS_PENDING', 'at mapped.bin');
      const selected = await first.checkpoint('main', ['shared.txt']);
      expect(selected.changes).toEqual([expect.objectContaining({ path: 'shared.txt' })]);
      expect((await second.checkpoint('main')).changes).toEqual([]);
      expect(readFileSync(join(viewB.cwd, 'shared.txt'), 'utf8')).toBe('original');
      writeFileSync(held, 'last writer changed these bytes');
    } finally { closeSync(held); }
    try { expect(await released.promise).toEqual({ groupId: 'main', generation: 1 }); }
    finally { unsubscribe(); }
    const afterRelease = stoppedWorkspaceTail(baseline.root, baseline.tree, nativeWorkspaceGroup('main', teamA))!;
    expect(afterRelease.dirty).toBe(false);
    await first.close();
    expect(existsSync(mountA)).toBe(false);
    expect(readFileSync(join(viewB.cwd, 'shared.txt'), 'utf8')).toBe('original');
    const group = nativeWorkspaceGroup('main', teamA);
    const manifest = join(baseline.root, '.omp', 'conductor', 'checkpoints', `${afterRelease.id}.checkpoint`);
    const original = readFileSync(manifest);
    const damaged = Buffer.from(original);
    damaged[damaged.length - 1] ^= 1;
    writeFileSync(manifest, damaged);
    try {
      expect(() => readStoppedBranchCheckpoint(baseline.root, baseline.tree, group, afterRelease, baseline)).toThrow(/checkpoint or receipt/);
    } finally { writeFileSync(manifest, original); }
    const durable = readStoppedBranchCheckpoint(baseline.root, baseline.tree, group, afterRelease, baseline);
    expect(durable.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'shared.txt', baseFileId: expect.any(String) }),
      expect.objectContaining({ path: 'mapped.bin', baseFileId: expect.any(String) }),
    ]));
    first = await mount(teamA, 2);
    const restored = await first.openView('main', 2, durable.id, false, crypto.randomUUID());
    expect(restored.proof?.checkpointId).toBe(durable.id);
    expect(readFileSync(join(restored.cwd, 'shared.txt'), 'utf8')).toBe('team A draft');
    expect(readFileSync(join(restored.cwd, 'mapped.bin'), 'utf8').startsWith('last writer changed these bytes')).toBe(true);
    expect(kernel.symbols.GetLogicalDrives()).toBe(drives);
  } finally {
    await Promise.all([first?.close(), second?.close()]);
    kernel.close();
    rmSync(baseline.root, { recursive: true, force: true });
  }
}, 15_000);

live('cancellation after elevation stops the exact process before mounting', async () => {
  const baseline = fixture();
  const cancel = new AbortController();
  const reason = new Error('Cancelled before hello');
  let owner: { pid: number; identity: string } | undefined;
  try {
    const result = await mountWorkspace(baseline, 1, {
      instance: crypto.randomUUID(), signal: cancel.signal,
      onSpawn(process) {
        owner = process;
        expect(processOwnerState(owner.pid, owner.identity)).toBe('active');
        cancel.abort(reason);
      },
    }).catch(error => error);
    expect(result).toBe(reason);
    expect(processOwnerState(owner!.pid, owner!.identity)).toBe('stopped');
  } finally { rmSync(baseline.root, { recursive: true, force: true }); }
}, 180_000);

live('does not reuse cached control success after the owning WinFsp provider dies', async () => {
  const baseline = fixture();
  try {
    const workspace = await mountWorkspace(baseline, 1);
    const view = await workspace.openView('group-a', 1);
    const status = await workspace.status();
    const kernel = dlopen('kernel32.dll', {
      OpenProcess: { args: ['u32', 'bool', 'u32'], returns: 'u64' },
      WaitForSingleObject: { args: ['u64', 'u32'], returns: 'u32' },
      CloseHandle: { args: ['u64'], returns: 'bool' },
    });
    try {
      expect(statSync(status.mountRoot).isDirectory()).toBe(true);
      expect(dirname(view.cwd)).toBe(status.mountRoot);
      expect(await childRead(view.cwd, 'shared.txt')).toBe('original');
      const provider = kernel.symbols.OpenProcess(0x00100000, false, status.pid);
      expect(BigInt(provider)).not.toBe(0n);
      try {
        // The ordinary host cannot terminate an administrator process by PID.
        // Disconnect both streams and observe the exact mounted process exit.
        if (!('abort' in workspace) || typeof workspace.abort !== 'function') throw new Error('Missing owner transport.');
        await workspace.abort();
        expect(kernel.symbols.WaitForSingleObject(provider, 0)).toBe(0);
      } finally { kernel.symbols.CloseHandle(provider); }
      await expectRefusal(workspace.status(), 'PROVIDER_LOST');
      await expectRefusal(workspace.openView('group-a', 1), 'PROVIDER_LOST');
      expect(existsSync(status.mountRoot)).toBe(false);
    } finally { kernel.close(); }
  } finally { rmSync(baseline.root, { recursive: true, force: true }); }
}, 180_000);

live('releases the mounted workspace and Git reader when its host dies during status verification', async () => {
  const { root } = fixture();
  const owner = Bun.spawn([process.execPath, '-e', `
    import { prepareBaseline } from './src/baseline/baseline.ts';
    import { mountWorkspace } from './src/workspace/workspace.ts';
    const mount = await mountWorkspace(prepareBaseline(process.argv[1]), 1);
    const { cwd } = await mount.openView('orphan-test', 1);
    if (await Bun.file(cwd + '/shared.txt').text() !== 'original') throw new Error('Unexpected mounted bytes.');
    const { pid, mountRoot } = await mount.status();
    console.log(JSON.stringify({ pid, mountRoot }));
    for (;;) await mount.status();
  `, root], { cwd: dirname(import.meta.dir), stdout: 'pipe', stderr: 'inherit', windowsHide: true });
  try {
    const { value } = await owner.stdout.getReader().read();
    if (!value) throw new Error(`Host exited before mounting: ${await owner.exited}`);
    const { pid, mountRoot } = JSON.parse(Buffer.from(value).toString()) as { pid: number; mountRoot: string };
    const identity = processIdentity(pid);
    const gitPid = workspaceGitPid(pid);
    const gitIdentity = processIdentity(gitPid);
    expect(existsSync(mountRoot)).toBe(true);
    const kernel = dlopen('kernel32.dll', {
      OpenProcess: { args: ['u32', 'bool', 'u32'], returns: 'u64' },
      WaitForSingleObject: { args: ['u64', 'u32'], returns: 'u32' },
      CloseHandle: { args: ['u64'], returns: 'bool' },
    });
    const handles = [pid, gitPid].map(id => kernel.symbols.OpenProcess(0x00100000, false, id));
    try {
      owner.kill('SIGKILL');
      await owner.exited;
      for (const handle of handles) expect(kernel.symbols.WaitForSingleObject(handle, 10_000)).toBe(0);
    } finally {
      for (const handle of handles) if (handle) kernel.symbols.CloseHandle(handle);
      kernel.close();
    }
    expect(processOwnerState(pid, identity)).toBe('stopped');
    expect(processOwnerState(gitPid, gitIdentity)).toBe('stopped');
    expect(existsSync(mountRoot)).toBe(false);
  } finally {
    if (owner.exitCode === null) owner.kill();
    await owner.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 180_000);
