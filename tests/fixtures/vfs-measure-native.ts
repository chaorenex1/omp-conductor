import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sandbox } from './git-baseline.ts';
import type { VfsCaseContext } from './vfs-evidence.ts';
import { digestFile } from './vfs-storage.ts';

const source = fileURLToPath(new URL('../../', import.meta.url));
const driver = join(source, 'tests', 'vfs-budget-driver.cpp');
const native = join(source, 'native', 'workspace');
const core = join(native, 'core.cpp');

async function compile(ctx: VfsCaseContext, directory: string) {
  const win = process.platform === 'win32';
  const binary = join(directory, win ? 'vfs-budget-driver.exe' : 'vfs-budget-driver');
  let command: string[];
  let env: NodeJS.ProcessEnv | undefined;
  if (win) {
    const script = join(directory, 'compile.cmd');
    writeFileSync(script, `@echo off\r\nsetlocal\r\nset "VSCMD_SKIP_SENDTELEMETRY=1"\r\nif /i "%VSCMD_ARG_TGT_ARCH%"=="x64" goto compile\r\nfor /f "usebackq delims=" %%V in (\`"%ProgramFiles(x86)%\\Microsoft Visual Studio\\Installer\\vswhere.exe" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -find VC\\Auxiliary\\Build\\vcvars64.bat\`) do set "VCVARS=%%V"\r\nif not defined VCVARS exit /b 2\r\ncall "%VCVARS%" >nul || exit /b 2\r\n:compile\r\ncl /nologo /std:c++17 /EHsc /O2 /MT /utf-8 /DNOMINMAX /DOMP_WORKSPACE_BUDGET_TEST "%VFS_DRIVER%" "%VFS_CORE%" /Fe:vfs-budget-driver.exe /link advapi32.lib bcrypt.lib shell32.lib ole32.lib\r\nexit /b %ERRORLEVEL%\r\n`, { flag: 'wx' });
    env = { ...process.env, VFS_DRIVER: driver, VFS_CORE: core };
    command = [process.env.ComSpec ?? 'cmd.exe', '/d', '/c', 'compile.cmd'];
  } else {
    const linux = process.platform === 'linux';
    const libs = linux ? await ctx.run('budget-pkg-config', ['pkg-config', '--cflags', '--libs', 'libcrypto', 'sqlite3']) : undefined;
    if (libs) assert.equal(libs.exitCode, 0, libs.stderr.toString());
    const args = libs ? libs.stdout.toString().trim().split(/\s+/) : ['-framework', 'CoreFoundation', '-framework', 'CoreServices', '-lsqlite3'];
    command = [process.env.CXX ?? 'c++', '-std=c++17', '-O2', '-pthread', '-D_FILE_OFFSET_BITS=64', '-DOMP_WORKSPACE_BUDGET_TEST',
      driver, core, '-o', binary, ...args];
  }
  const result = await ctx.run('budget-diagnostic-compile', command, { cwd: directory, env, timeoutMs: 90_000 });
  assert.equal(result.exitCode, 0, `Could not compile the private native diagnostic: ${result.stdout}${result.stderr}`);
  return binary;
}

type Event = {
  phase: string;
  elapsedNs: number;
  limitBytes: number;
  normalBytes: number;
  usedBytes: number;
  reservedBytes: number;
  pinnedBytes: number;
  ioPinnedBytes: number;
  completionBytes: number;
  queued: number;
  waited: number;
  cancelled: number;
  admitted: number;
  admittedPeakBytes: number;
  sequence: number;
  temporaryWriteBytes?: number;
};

export async function verifyPinnedWrites(ctx: VfsCaseContext) {
  using build = sandbox();
  const sourceFiles = [driver, join(source, 'tests', 'core-budget-test.hpp'), core, join(native, 'core-budget.hpp')];
  const sources = await Promise.all(sourceFiles.map(async path => ({ path, ...await digestFile(path) })));
  const binary = await compile(ctx, build.dir);
  ctx.record('native-pressure-component', { fixture: 'actual Engine/View write path with compile-only pinned-window interception',
    compilerInput: sources, diagnosticImage: await digestFile(binary), productionComponent: false });
  const raw = 'native-budget-events.jsonl';
  const path = join(ctx.out, raw);
  const start = performance.now();
  const execution = await ctx.run('budget-diagnostic-execution', [binary, join(build.dir, 'core'), path], { timeoutMs: 40_000 });
  assert.equal(execution.exitCode, 0, `Native pressure diagnostic failed: ${execution.stdout}${execution.stderr}`);
  const events = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Event);
  assert.deepEqual(events.map(event => event.phase), ['baseline', 'all-pinned', 'head-queued', 'middle-queued', 'successor-queued',
    'middle-cancelled', 'head-cancelled', 'cold-spill-completed', 'successor-admitted', 'successor-completed', 'all-retried-drained', 'engine-released']);
  assert.deepEqual(events.filter(event => event.phase !== 'cold-spill-completed').map(event => event.queued), [0, 0, 1, 2, 3, 2, 1, 0, 0, 0, 0]);
  const [baseline, held] = events as [Event, Event, ...Event[]];
  assert(held.ioPinnedBytes > 0 && held.ioPinnedBytes === held.pinnedBytes && held.reservedBytes === 0);
  for (const event of events.slice(2, 7)) {
    assert.equal(event.pinnedBytes, held.pinnedBytes, `${event.phase} happened after release`);
    assert.equal(event.reservedBytes, 0, `${event.phase} left an uncommitted ticket`);
  }
  const drained = events.at(-2)!;
  const ended = events.at(-1)!;
  assert.equal(drained.cancelled - baseline.cancelled, 2);
  assert.equal(drained.waited - baseline.waited, 3);
  assert.equal(drained.admitted - baseline.admitted, 1);
  assert.equal(baseline.temporaryWriteBytes, 0);
  assert((events.find(event => event.phase === 'cold-spill-completed')?.temporaryWriteBytes ?? 0) > baseline.temporaryWriteBytes);
  assert.equal(events.find(event => event.phase === 'successor-admitted')?.ioPinnedBytes, held.ioPinnedBytes);
  assert.equal(drained.pinnedBytes, baseline.pinnedBytes);
  assert.equal(drained.reservedBytes, baseline.reservedBytes);
  assert.equal(ended.pinnedBytes + ended.usedBytes + ended.reservedBytes, 0);
  assert(events.every((event, index) => event.limitBytes === baseline.limitBytes && event.normalBytes === baseline.normalBytes &&
    event.admittedPeakBytes > 0 && event.admittedPeakBytes <= event.limitBytes && event.sequence >= (events[index - 1]?.sequence ?? 0) &&
    event.elapsedNs >= (events[index - 1]?.elapsedNs ?? 0)));
  ctx.record('native-pressure-events', { raw, events, elapsedMs: performance.now() - start });
}
