// Loaded early by Bun only in the disposable installed-team fixture. Never log
// arguments, filenames, SQL, payloads, hashes, or exception text from the host.
import { Database, Statement } from 'bun:sqlite';
import { Hash } from 'node:crypto';
import fs, * as fsModule from 'node:fs';
import fsPromises, * as promisesModule from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const clock = () => Number(process.hrtime.bigint()) / 1e6;
const fold = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
const pathKey = (path: string) => fold(resolve(path));
const intervalMs = 5;
const sampleMs = 250;
const digestLimit = 16_384;

interface Span { calls: number; totalMs: number; maxMs: number }
function span(): Span { return { calls: 0, totalMs: 0, maxMs: 0 }; }
function record(row: Span, ms: number) {
  row.calls++;
  row.totalMs += ms;
  row.maxMs = Math.max(row.maxMs, ms);
}
interface Meter { calls: number; failures: number; knownBytes: number; unknownByteCounts: number }
function meter(): Meter { return { calls: 0, failures: 0, knownBytes: 0, unknownByteCounts: 0 }; }
function bytes(value: unknown, encoding?: unknown): number | null {
  if (typeof value === 'string') return Buffer.byteLength(value, typeof encoding === 'string' ? encoding as BufferEncoding : undefined);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value.byteLength;
  return null;
}
function observe(row: Meter, size: number | null) {
  row.calls++;
  if (size === null) row.unknownByteCounts++;
  else row.knownBytes += size;
}
function wrap(target: object, key: string | symbol, run: (original: Function, self: unknown, args: unknown[]) => unknown) {
  const original = Reflect.get(target, key);
  if (typeof original !== 'function') return false;
  const replacement = new Proxy(original, { apply: run });
  try { return Reflect.set(target, key, replacement); }
  catch { return false; }
}

async function windowsCounters() {
  if (process.platform !== 'win32' || process.arch !== 'x64') return null;
  try {
    const { dlopen } = await import('bun:ffi');
    const kernel = dlopen('kernel32.dll', {
      GetCurrentProcess: { args: [], returns: 'u64' },
      GetProcessIoCounters: { args: ['u64', 'ptr'], returns: 'i32' },
      K32GetProcessMemoryInfo: { args: ['u64', 'ptr', 'u32'], returns: 'i32' },
    });
    const api = kernel.symbols;
    const handle = api.GetCurrentProcess();
    const io = Buffer.alloc(48), memory = Buffer.alloc(72);
    memory.writeUInt32LE(memory.length);
    return {
      sample() {
        return {
          processIo: api.GetProcessIoCounters(handle, io) ? {
            readOperations: Number(io.readBigUInt64LE(0)), writeOperations: Number(io.readBigUInt64LE(8)),
            readBytes: Number(io.readBigUInt64LE(24)), writeBytes: Number(io.readBigUInt64LE(32)),
          } : null,
          peakWorkingSetBytes: api.K32GetProcessMemoryInfo(handle, memory, memory.length) ? Number(memory.readBigUInt64LE(8)) : null,
        };
      },
      close: () => kernel.close(),
    };
  } catch { return null; }
}

async function instrument(root: string, out: string, probeRun: string) {
  const started = clock();
  const execUptimeMs = process.uptime() * 1000;
  const windows = await windowsCounters();
  const append = fs.appendFileSync;
  const stringify = JSON.stringify;
  const output = join(out, `team-resources-host-${process.pid}-${Math.round(started * 1_000)}.jsonl`);
  const emit = (type: string, data: object) => {
    try { append(output, stringify({ type, monoMs: clock(), probeRun, pid: process.pid, ppid: process.ppid, ...data }) + '\n'); }
    catch { /* Counts must not change the scenario's exit or make an incomplete probe appear complete. */ }
  };
  emit('start', { bun: Bun.version, execUptimeMs });

  const project = pathKey(root);
  const control = join(project, '.omp', 'conductor');
  function below(parent: string, name: unknown) {
    if (name instanceof URL) {
      if (name.protocol !== 'file:') return false;
      try { name = fileURLToPath(name); }
      catch { return false; }
    }
    if (typeof name !== 'string') return false;
    const child = relative(parent, pathKey(name));
    return child === '' || (child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child));
  }
  const hooks: string[] = [];
  const read = meter(), write = meter();
  const descriptors = new Set<number>();
  if (wrap(fs, 'openSync', (original, self, args) => {
    const fd: number = Reflect.apply(original, self, args);
    if (below(project, args[0])) descriptors.add(fd);
    else descriptors.delete(fd);
    return fd;
  })) hooks.push('fs.openSync');
  if (wrap(fs, 'closeSync', (original, self, args) => {
    const result = Reflect.apply(original, self, args);
    if (typeof args[0] === 'number') descriptors.delete(args[0]);
    return result;
  })) hooks.push('fs.closeSync');
  for (const [key, totals] of [['readSync', read], ['writeSync', write]] as const) {
    if (wrap(fs, key, (original, self, args) => {
      const fd = args[0];
      if (typeof fd !== 'number' || !descriptors.has(fd)) return Reflect.apply(original, self, args);
      try {
        const result: number = Reflect.apply(original, self, args);
        observe(totals, result);
        return result;
      } catch (error) { totals.failures++; throw error; }
    })) hooks.push(`fs.${key}`);
  }
  function file(target: object, key: string, side: 'read' | 'write', async: boolean, returnsBytes = false) {
    const totals = side === 'read' ? read : write;
    if (wrap(target, key, (original, self, args) => {
      if (!(typeof args[0] === 'number' ? descriptors.has(args[0]) : below(project, args[0]))) return Reflect.apply(original, self, args);
      const opts = args[side === 'read' ? 1 : 2];
      const encoding = typeof opts === 'string' ? opts : (opts && typeof opts === 'object' ? Reflect.get(opts, 'encoding') : undefined);
      const done = (value: unknown) => observe(totals, side === 'read' ? bytes(value, encoding) :
        returnsBytes && typeof value === 'number' ? value : bytes(args[1], encoding));
      try {
        const result = Reflect.apply(original, self, args);
        if (async) void result.then(done, () => { totals.failures++; });
        else done(result);
        return result;
      } catch (error) { totals.failures++; throw error; }
    })) hooks.push(`${target === fs ? 'fs' : target === Bun ? 'bun' : 'fs.promises'}.${key}`);
  }
  file(fs, 'readFileSync', 'read', false);
  file(fs, 'writeFileSync', 'write', false);
  file(fs, 'appendFileSync', 'write', false);
  file(fsPromises, 'readFile', 'read', true);
  file(fsPromises, 'writeFile', 'write', true);
  file(fsPromises, 'appendFile', 'write', true);
  file(Bun, 'write', 'write', true, true);
  try { syncBuiltinESMExports(); hooks.push('module.syncBuiltinESMExports'); }
  catch { /* This Bun version may expose only the default builtin bindings. */ }

  const hash = { updates: 0, knownInputBytes: 0, digests: 0, comparableDigests: 0, repeatDigests: 0, trackingSaturated: false };
  const seen = new Set<string>();
  if (wrap(Hash.prototype, 'update', (original, self, args) => {
    const result = Reflect.apply(original, self, args);
    hash.updates++;
    hash.knownInputBytes += bytes(args[0], args[1]) ?? 0;
    return result;
  })) hooks.push('crypto.Hash.update');
  if (wrap(Hash.prototype, 'digest', (original, self, args) => {
    const result = Reflect.apply(original, self, args);
    hash.digests++;
    const value = Buffer.isBuffer(result) ? result.toString('hex') : args[0] === 'hex' && typeof result === 'string' ? result : null;
    if (value !== null) {
      hash.comparableDigests++;
      if (seen.has(value)) hash.repeatDigests++;
      else if (seen.size < digestLimit) seen.add(value);
      else hash.trackingSaturated = true;
    }
    return result;
  })) hooks.push('crypto.Hash.digest');

  const sqlite = { execution: span(), busyOrLocked: span(), instrumentedStatements: 0 };
  const snapshot = { read: span(), rows: 0, minBytes: null as number | null, lastBytes: null as number | null, maxBytes: null as number | null,
    parse: span(), stringify: span() };
  let sqliteDepth = 0;
  function sqliteCall(kind: 'snapshot' | 'checkpoint' | 'other', original: Function, self: unknown, args: unknown[]) {
    const begin = clock();
    sqliteDepth++;
    try {
      const result = Reflect.apply(original, self, args);
      const ms = clock() - begin;
      record(sqlite.execution, ms);
      if (kind === 'snapshot') {
        record(snapshot.read, ms);
        for (const row of Array.isArray(result) ? result : [result]) {
          if (typeof row?.snapshot !== 'string') continue;
          const size = Buffer.byteLength(row.snapshot);
          snapshot.rows++;
          snapshot.lastBytes = size;
          snapshot.minBytes = Math.min(snapshot.minBytes ?? size, size);
          snapshot.maxBytes = Math.max(snapshot.maxBytes ?? size, size);
        }
      } else if (kind === 'checkpoint') {
        const row = Array.isArray(result) ? result[0] : result;
        if (row && typeof row.busy === 'number' && typeof row.log === 'number' && typeof row.checkpointed === 'number') {
          emit('checkpoint', { ms, busy: row.busy, logFrames: row.log, checkpointedFrames: row.checkpointed });
        }
      }
      return result;
    } catch (error) {
      const ms = clock() - begin;
      record(sqlite.execution, ms);
      if (error instanceof Error && 'code' in error && typeof error.code === 'string' &&
        /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/.test(error.code)) record(sqlite.busyOrLocked, ms);
      throw error;
    } finally { sqliteDepth--; }
  }
  const instrumented = new WeakSet<Statement>();
  function prepareProbe(original: Function, self: unknown, args: unknown[]) {
    const statement = Reflect.apply(original, self, args);
    if (!(statement instanceof Statement) || instrumented.has(statement) || !(self instanceof Database) ||
      !below(control, self.filename) || typeof args[0] !== 'string') return statement;
    const sql = args[0];
    const kind = /^\s*PRAGMA\s+(?:main\.)?wal_checkpoint\b/i.test(sql) ? 'checkpoint' :
      /^\s*SELECT\s+[^;]*\bsnapshot\b[^;]*\bFROM\s+goals\b/i.test(sql) ? 'snapshot' : 'other';
    // Bun assigns these methods on each Statement based on its number of bind
    // parameters. A prototype patch misses those own methods and wrapping
    // a cached query again would double count its execution.
    let installed = false;
    for (const key of ['get', 'all', 'run', 'values', 'raw']) {
      if (wrap(statement, key, (execute, receiver, params) =>
        sqliteDepth ? Reflect.apply(execute, receiver, params) : sqliteCall(kind, execute, receiver, params))) installed = true;
    }
    instrumented.add(statement);
    if (installed) sqlite.instrumentedStatements++;
    return statement;
  }
  for (const key of ['query', 'prepare']) {
    if (wrap(Database.prototype, key, prepareProbe)) hooks.push(`sqlite.Database.${key}`);
  }
  // Bun 1.4 also uses this symbol for its internal BEGIN/COMMIT statements.
  // Keep ordinary query/prepare instrumentation independent of that implementation detail.
  const ownedPrepare = Object.getOwnPropertySymbols(Database.prototype).find(key => key.description === 'prepareOwned');
  if (ownedPrepare && wrap(Database.prototype, ownedPrepare, prepareProbe)) hooks.push('sqlite.Database.prepareOwned');
  for (const key of ['exec', 'run']) if (wrap(Database.prototype, key, (original, self, args) =>
    !sqliteDepth && self instanceof Database && below(control, self.filename)
      ? sqliteCall('other', original, self, args) : Reflect.apply(original, self, args))) {
    hooks.push(`sqlite.Database.${key}`);
  }

  if (wrap(JSON, 'parse', (original, self, args) => {
    if (typeof args[0] !== 'string' || !args[0].startsWith('{"board":')) return Reflect.apply(original, self, args);
    const begin = clock();
    const result = Reflect.apply(original, self, args);
    record(snapshot.parse, clock() - begin);
    return result;
  })) hooks.push('JSON.parse(board-envelope)');
  if (wrap(JSON, 'stringify', (original, self, args) => {
    const data = args[0];
    if (data === null || typeof data !== 'object' || !Object.hasOwn(data, 'board')) return Reflect.apply(original, self, args);
    const begin = clock();
    const result = Reflect.apply(original, self, args);
    if (typeof result === 'string' && result.startsWith('{"board":')) record(snapshot.stringify, clock() - begin);
    return result;
  })) hooks.push('JSON.stringify(board-envelope)');

  let due = clock() + intervalMs, ticks = 0, maxDelayMs: number | null = null;
  const lag = setInterval(() => {
    const now = clock();
    maxDelayMs = Math.max(maxDelayMs ?? 0, now - due);
    due = now + intervalMs;
    ticks++;
  }, intervalMs).unref();
  let initialCpu: NodeJS.CpuUsage | undefined, initialThreadCpu: NodeJS.CpuUsage | null = null;
  const sample = (type: 'sample' | 'exit', code?: number) => {
    const threadCpu = 'threadCpuUsage' in process ? process.threadCpuUsage : undefined;
    const cpu = process.cpuUsage();
    let mainThreadCpu: NodeJS.CpuUsage | null = null;
    try { if (typeof threadCpu === 'function') mainThreadCpu = threadCpu.call(process); }
    catch { /* Bun/platform does not expose thread CPU here. */ }
    if (!initialCpu) { initialCpu = cpu; initialThreadCpu = mainThreadCpu; }
    const otherThreadsCpuUs = initialThreadCpu && mainThreadCpu ? {
      user: cpu.user - initialCpu.user - (mainThreadCpu.user - initialThreadCpu.user),
      system: cpu.system - initialCpu.system - (mainThreadCpu.system - initialThreadCpu.system),
    } : null;
    const memory = process.memoryUsage();
    emit(type, { sincePreloadMs: clock() - started, code, cpu, mainThreadCpu, memory, windows: windows?.sample() ?? null, ticks, maxDelayMs,
      otherThreadsCpuUs: otherThreadsCpuUs && otherThreadsCpuUs.user >= 0 && otherThreadsCpuUs.system >= 0 ? otherThreadsCpuUs : null,
      ...(type === 'exit' && { exitSinceLastTickMs: clock() - (due - intervalMs) }), fs: { read, write }, hash, sqlite, snapshot });
  };
  const namedBindings: string[] = [];
  for (const hook of hooks) {
    const [api, method, rest] = hook.split('.');
    if (api !== 'fs') continue;
    if (!rest && Reflect.get(fsModule, method) === Reflect.get(fs, method)) namedBindings.push(hook);
    if (method === 'promises' && rest && Reflect.get(promisesModule, rest) === Reflect.get(fsPromises, rest)) namedBindings.push(hook);
  }
  emit('installed-hooks', { hooks, namedBindings, intervalMs, sampleMs });
  sample('sample');
  const timer = setInterval(() => sample('sample'), sampleMs).unref();
  process.once('exit', code => {
    clearInterval(timer);
    clearInterval(lag);
    sample('exit', code);
    windows?.close();
  });
}

// Only the chosen installed CLI activates host metrics. Descendants get only
// the daemon process observer, which is scoped to the exact private worker entry.
const { OMP_CONDUCTOR_ROOT: root, CONDUCTOR_TEAM_METRICS_ROOT: expectedRoot, CONDUCTOR_TEAM_METRICS_CLI: cli,
  CONDUCTOR_TEAM_METRICS_OUT: out, CONDUCTOR_TEAM_METRICS_RUN: probeRun } = process.env;
if (Bun.isMainThread && root && expectedRoot && cli && out && probeRun && process.argv[1] &&
  pathKey(root) === pathKey(expectedRoot) && pathKey(process.argv[1]) === pathKey(cli)) {
  const daemonPreload = process.env.CONDUCTOR_TEAM_DAEMON_PRELOAD;
  for (const key of ['BUN_OPTIONS', 'CONDUCTOR_TEAM_METRICS_ROOT', 'CONDUCTOR_TEAM_METRICS_CLI', 'CONDUCTOR_TEAM_METRICS_OUT', 'CONDUCTOR_TEAM_METRICS_RUN',
    'CONDUCTOR_TEAM_DAEMON_PRELOAD']) {
    delete process.env[key];
  }
  if (daemonPreload && process.env.OMP_DAEMON_DIR === process.env.CONDUCTOR_TEAM_DAEMON_DIR && process.env.OMP_DAEMON_TCP === undefined) {
    process.env.BUN_OPTIONS = daemonPreload;
  }
  await instrument(root, out, probeRun);
}
