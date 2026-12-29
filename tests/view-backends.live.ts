// Opt-in: bun tests/view-backends.live.ts. No OMP session or user profile is used.
import { dlopen } from 'bun:ffi';
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as Native from '@oh-my-pi/pi-natives';
import type { IsoBackendKind } from '@oh-my-pi/pi-natives';

type Inventory = { files: { path: string; logicalBytes: number }[]; fileCount: number; logicalBytes: number };
const target = 'src/target.txt';
const original = 'original target\n';
const untouched = [['assets/a.bin', 256 * 1024], ['assets/b.bin', 512 * 1024], ['docs/notes.bin', 1024 * 1024]] as const;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const elapsed = (start: number) => Math.round((performance.now() - start) * 1000) / 1000;
const text = (path: string) => readFileSync(path, 'utf8');

function inventory(root: string): Inventory {
  const files: { path: string; logicalBytes: number }[] = [];
  function walk(prefix: string) {
    for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path);
      else files.push({ path, logicalBytes: statSync(join(root, path)).size });
    }
  }
  walk('');
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, fileCount: files.length, logicalBytes: files.reduce((total, f) => total + f.logicalBytes, 0) };
}

function volumeInfo(path: string) {
  // Unlike fsutil fsinfo, these read-only queries do not require elevation.
  const kernel = dlopen('kernel32.dll', {
    GetVolumePathNameW: { args: ['ptr', 'ptr', 'u32'], returns: 'i32' },
    GetVolumeInformationW: { args: ['ptr', 'ptr', 'u32', 'ptr', 'ptr', 'ptr', 'ptr', 'u32'], returns: 'i32' },
    GetLastError: { args: [], returns: 'u32' },
  });
  try {
    const { GetVolumePathNameW, GetVolumeInformationW, GetLastError } = kernel.symbols;
    const mount = new Uint16Array(32768);
    const name = new Uint16Array(261);
    const flags = new Uint32Array(1);
    if (!GetVolumePathNameW(Buffer.from(`${path}\0`, 'utf16le'), mount, mount.length)) {
      return { error: 'GetVolumePathNameW', win32: GetLastError() };
    }
    if (!GetVolumeInformationW(mount, null, 0, null, null, flags, name, name.length)) {
      return { error: 'GetVolumeInformationW', win32: GetLastError() };
    }
    return {
      mount: String.fromCharCode(...mount.subarray(0, mount.indexOf(0))),
      fileSystem: String.fromCharCode(...name.subarray(0, name.indexOf(0))),
      flags: `0x${flags[0].toString(16)}`,
      supportsBlockRefcounting: Boolean(flags[0] & 0x08000000), // FILE_SUPPORTS_BLOCK_REFCOUNTING
    };
  } finally {
    kernel.close();
  }
}

function fsutil(...args: string[]) {
  try {
    const result = Bun.spawnSync([join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'fsutil.exe'), ...args],
      { timeout: 3000, stdout: 'pipe', stderr: 'pipe' });
    return { args, exitCode: result.exitCode, stdout: result.stdout.toString().trim(), stderr: result.stderr.toString().trim() };
  } catch (error) {
    return { args, error: message(error) };
  }
}

async function trial(native: typeof Native, kind: IsoBackendKind, base: string, lower: string, expected: Inventory) {
  const views = [join(base, 'a'), join(base, 'b')];
  mkdirSync(base);
  const start = performance.now();
  const starts = await Promise.all(views.map(async view => {
    const begun = performance.now();
    try {
      await native.isoStart(kind, lower, view);
      return { ok: true as const, ms: elapsed(begun) };
    } catch (error) {
      const detail = message(error);
      return { ok: false as const, ms: elapsed(begun), detail, unavailable: native.isoIsUnavailableError(detail) };
    }
  }));
  const startPairMs = elapsed(start);
  let observation;
  let error: string | undefined;
  try {
    if (starts.every(s => s.ok)) {
      const before = views.map(inventory);
      for (const view of before) assert.deepEqual(view, expected);
      // Compare extents only for block-clone. Opening a projected non-target file
      // to query extents could itself materialise it and invalidate a lazy test.
      const extentSample = kind === native.IsoBackendKind.WindowsBlockClone
        ? [lower, ...views].map(dir => fsutil('file', 'queryextents', join(dir, untouched[2][0]))) : undefined;
      const startIO = performance.now();
      const [a, b, source] = [...views, lower].map(dir => join(dir, target));
      const read = () => [a, b, source].map(text);
      const beforeWrites = read();
      assert.deepEqual(beforeWrites, [original, original, original]);
      writeFileSync(a, 'view A only\n');
      const afterA = read();
      assert.deepEqual(afterA, ['view A only\n', original, original]);
      writeFileSync(b, 'view B only\n');
      const afterB = read();
      assert.deepEqual(afterB, ['view A only\n', 'view B only\n', original]);
      observation = { inventoriesBeforeWrites: before, targetIOms: elapsed(startIO), beforeWrites, afterA, afterB, extentSample };
    }
  } catch (cause) {
    error = message(cause);
  }
  const stops = await Promise.all(views.map(async (view, index) => {
    const begun = performance.now();
    try {
      // A rejected start may still have left a directory behind.
      if (!starts[index].ok && !existsSync(view)) return { status: 'not-created' as const, absent: true, ms: elapsed(begun) };
      await native.isoStop(kind, view);
      const absentAfterStop = !existsSync(view);
      if (!absentAfterStop) rmSync(view, { recursive: true });
      return { status: 'stopped' as const, absentAfterStop, absent: !existsSync(view), ms: elapsed(begun) };
    } catch (cause) {
      // Do not recursively delete a path whose teardown did not succeed.
      return { status: 'failed' as const, absent: !existsSync(view), error: message(cause), ms: elapsed(begun) };
    }
  }));
  const cleaned = stops.every(stop => stop.status !== 'failed' && stop.absent);
  if (cleaned) rmSync(base, { recursive: true });
  return { kind, startPairMs, starts, observation, error, stops, cleaned };
}

async function experiment(root: string, evidencePath: string) {
  // Load native/index.js only in the child, after its temporary loader paths are set.
  const native = await import('@oh-my-pi/pi-natives');
  const kinds = native.IsoBackendKind;
  const requests = [['projfs', kinds.Projfs], ['block-clone', kinds.WindowsBlockClone], ['rcopy', kinds.Rcopy], ['auto', null]] as const;
  const labels = new Map<IsoBackendKind, string>([
    [kinds.Projfs, 'projfs'], [kinds.WindowsBlockClone, 'block-clone'], [kinds.Rcopy, 'rcopy'], [kinds.Apfs, 'apfs'],
    [kinds.Btrfs, 'btrfs'], [kinds.Zfs, 'zfs'], [kinds.LinuxReflink, 'reflink'], [kinds.Overlayfs, 'overlayfs'],
  ]);
  const label = (kind: IsoBackendKind) => labels.get(kind) ?? `unknown:${kind}`;
  const lower = join(root, 'lower');
  mkdirSync(join(lower, 'src'), { recursive: true });
  writeFileSync(join(lower, target), original);
  const payloads = untouched.map(([path, size]) => {
    const bytes = randomBytes(size);
    mkdirSync(dirname(join(lower, path)), { recursive: true });
    writeFileSync(join(lower, path), bytes);
    return { path, bytes };
  });
  const fixture = inventory(lower);
  const probes = requests.map(([requested, kind]) => ({
    requested, queried: label(kind ?? native.isoBackend()), result: native.isoProbe(kind),
  }));
  const results = [];
  let clean = true;
  let passed = true;
  for (const [requested, preferred] of requests) {
    const resolution = await native.isoResolve(preferred);
    const candidates = resolution.candidates.length ? resolution.candidates : [resolution.kind];
    // Test a skipped explicit backend separately, without promoting it into the resolver chain.
    const run = async (kind: IsoBackendKind, purpose: 'forced' | 'resolved') => {
      const result = await trial(native, kind, join(root, `${requested}-${purpose}-${label(kind)}`), lower, fixture);
      clean &&= result.cleaned;
      passed &&= result.cleaned && result.error === undefined;
      return { ...result, backend: label(kind), purpose };
    };
    const forced = preferred !== null && !candidates.includes(preferred) ? await run(preferred, 'forced') : undefined;
    const attempts = [];
    let actualBackend: string | null = null;
    let fellBack = resolution.fellBack;
    const fallbackReasons: string[] = [];
    if (resolution.fellBack && resolution.reason) fallbackReasons.push(resolution.reason);
    for (const candidate of candidates) {
      if (!clean) break;
      const attempt = await run(candidate, 'resolved');
      attempts.push(attempt);
      if (attempt.starts.every(s => s.ok)) {
        actualBackend = attempt.backend;
        fellBack ||= candidate !== resolution.kind;
        break;
      }
      const failures = attempt.starts.filter(s => !s.ok);
      if (failures.some(f => !f.unavailable)) break;
      fallbackReasons.push(...new Set(failures.map(f => f.detail)));
    }
    let baselineError: string | undefined;
    try {
      assert.equal(text(join(lower, target)), original);
      for (const { path, bytes } of payloads) assert.ok(readFileSync(join(lower, path)).equals(bytes), `baseline changed: ${path}`);
      assert.deepEqual(inventory(lower), fixture);
    } catch (cause) {
      baselineError = message(cause);
    }
    passed &&= actualBackend !== null && baselineError === undefined;
    results.push({ requested, resolution: { ...resolution, first: label(resolution.kind), order: candidates.map(label) },
      forced, attempts, actualBackend, fellBack, fallbackReason: fallbackReasons.join('; ') || null,
      baselineUnchanged: baselineError === undefined, baselineError });
    if (!clean) break;
  }
  const evidence = { platform: process.platform, arch: process.arch, osRelease: release(), bun: Bun.version,
    nativeEntry: import.meta.resolve('@oh-my-pi/pi-natives'), nativeBuild: native.__piNativesBuildVersion(),
    compiledDefault: label(native.isoBackend()), volume: volumeInfo(lower),
    fixture: { ...fixture, target, nonTargetFiles: untouched.length }, probes, results, passed, clean,
    boundaries: ['Plain files on one temporary volume; no Git metadata, OMP task lifecycle or ACL/security isolation tested.',
      'File sizes and enumerations are logical. A successful backend start is not proof of extent sharing or zero-copy.',
      'Non-target payloads are not read through the views. Optional fsutil extent queries may require extra privileges.',
      'Single small run; timings exclude addon loading and do not establish scaling or cold-cache costs.'] };
  writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
}

assert.equal(process.platform, 'win32', 'This experiment is specific to native Windows.');
if (process.env.CONDUCTOR_VIEW_BACKEND_WORKER) {
  const root = process.env.CONDUCTOR_VIEW_BACKEND_WORKER;
  await experiment(root, `${root}.json`);
} else {
  const root = mkdtempSync(join(tmpdir(), 'conductor-view-backends-'));
  const evidencePath = `${root}.json`;
  // The loader stages a Windows DLL. Let the child exit before removing it,
  // and redirect all profile/cache directories for that child into the fixture.
  const child = Bun.spawnSync([process.execPath, resolve(fileURLToPath(import.meta.url))], {
    cwd: root, timeout: 25000, stdout: 'pipe', stderr: 'pipe', env: { ...process.env,
      HOME: root, USERPROFILE: root, LOCALAPPDATA: join(root, 'localappdata'), APPDATA: join(root, 'appdata'),
      XDG_DATA_HOME: join(root, 'xdg'), PI_NATIVES_DIR: join(root, 'natives'), CONDUCTOR_VIEW_BACKEND_WORKER: root },
  });
  const evidence = existsSync(evidencePath) ? JSON.parse(text(evidencePath)) as {
    clean: boolean; passed: boolean; results: { requested: string; actualBackend: string | null; fellBack: boolean; fallbackReason: string | null }[];
  } : null;
  const canRemove = child.exitCode === 0 && evidence?.clean;
  if (canRemove) rmSync(root, { recursive: true });
  const removed = !existsSync(root);
  writeFileSync(evidencePath, JSON.stringify({ ...evidence, runner: { exitCode: child.exitCode,
    stdout: child.stdout.toString(), stderr: child.stderr.toString(), temporaryRoot: root, removed } }, null, 2) + '\n');
  console.log(JSON.stringify({ evidencePath, removed, results: evidence?.results.map(({ requested, actualBackend, fellBack, fallbackReason }) =>
    ({ requested, actualBackend, fellBack, fallbackReason })) }, null, 2));
  assert.ok(child.exitCode === 0 && evidence?.passed && removed, `Experiment failed; see ${evidencePath}`);
}
