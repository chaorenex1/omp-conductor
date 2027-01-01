import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dlopen } from 'bun:ffi';
import { processIdentity, processOwnerState } from '../../src/storage/process-identity.ts';

export type ProcessOwner = { pid: number; identity: string };
export type ProcessSample = ProcessOwner & {
  source: string;
  rssBytes: number | null;
  peakRssBytes: number | null;
  privateResidentBytes: number | null;
  privateCommitBytes: number | null;
  physicalFootprintBytes: number | null;
  peakPhysicalFootprintBytes: number | null;
  handles: number | null;
  diskReadBytes: number | null;
  diskWriteBytes: number | null;
};
type ProcessCounters = Omit<ProcessSample, keyof ProcessOwner>;
export type SystemCacheSample = { source: string; bytes: number | null };
export type ProcessMeter = {
  sample(pid: number, options?: { identity?: string; details?: boolean }): ProcessSample | null;
  systemCache(): SystemCacheSample;
  [Symbol.dispose](): void;
};
export type LatencySummary = {
  samples: number;
  minMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
};
type Sampler = {
  sample(pid: number, details: boolean): ProcessCounters | null;
  systemCache(): SystemCacheSample;
  [Symbol.dispose](): void;
};

const emptyCounters = {
  rssBytes: null, peakRssBytes: null, privateResidentBytes: null, privateCommitBytes: null,
  physicalFootprintBytes: null, peakPhysicalFootprintBytes: null, handles: null, diskReadBytes: null, diskWriteBytes: null,
};

function readOptional(path: string): string | null {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
}

function counter(text: string | null, key: string, scale = 1) {
  const value = text === null ? null : new RegExp(`^${key}:\\s*(\\d+)${scale === 1024 ? '\\s+kB' : ''}$`, 'm').exec(text);
  return value ? Number(value[1]) * scale : null;
}

function linux(): Sampler {
  return {
    sample(pid, details) {
      const root = `/proc/${pid}`;
      const status = readOptional(`${root}/status`);
      if (!status) return null;
      const rollup = details ? readOptional(`${root}/smaps_rollup`) : null;
      const io = details ? readOptional(`${root}/io`) : null;
      const clean = counter(rollup, 'Private_Clean', 1024);
      const dirty = counter(rollup, 'Private_Dirty', 1024);
      let handles: number | null = null;
      if (details) try { handles = readdirSync(`${root}/fd`).length; }
      catch (error) {
        if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
      return { ...emptyCounters, source: 'Linux procfs status; optional smaps_rollup, fd and io',
        rssBytes: counter(status, 'VmRSS', 1024), peakRssBytes: counter(status, 'VmHWM', 1024), handles,
        privateResidentBytes: clean !== null && dirty !== null ? clean + dirty : null,
        diskReadBytes: counter(io, 'read_bytes'), diskWriteBytes: counter(io, 'write_bytes') };
    },
    // Cached is system-wide file/page cache (including tmpfs), not the provider's footprint.
    systemCache: () => ({ source: 'Linux system-wide /proc/meminfo Cached', bytes: counter(readOptional('/proc/meminfo'), 'Cached', 1024) }),
    [Symbol.dispose]() {},
  };
}

function windows(): Sampler {
  const dll = dlopen('kernel32.dll', {
    OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'u64' },
    CloseHandle: { args: ['u64'], returns: 'i32' },
    K32GetProcessMemoryInfo: { args: ['u64', 'ptr', 'u32'], returns: 'i32' },
    K32GetPerformanceInfo: { args: ['ptr', 'u32'], returns: 'i32' },
    GetProcessHandleCount: { args: ['u64', 'ptr'], returns: 'i32' },
  });
  const api = dll.symbols;
  const memory = Buffer.alloc(80); // PROCESS_MEMORY_COUNTERS_EX (64-bit ABI).
  const perf = Buffer.alloc(104); // PERFORMANCE_INFORMATION (64-bit ABI).
  const handles = new Uint32Array(1);
  memory.writeUInt32LE(memory.length);
  perf.writeUInt32LE(perf.length);
  return {
    sample(pid, details) {
      const handle = api.OpenProcess(0x0410, 0, pid);
      if (!handle) return null;
      try {
        if (!api.K32GetProcessMemoryInfo(handle, memory, memory.length)) return null;
        return { ...emptyCounters, source: 'Windows GetProcessMemoryInfo/PROCESS_MEMORY_COUNTERS_EX',
          rssBytes: Number(memory.readBigUInt64LE(16)), peakRssBytes: Number(memory.readBigUInt64LE(8)),
          privateCommitBytes: Number(memory.readBigUInt64LE(72)),
          handles: details && api.GetProcessHandleCount(handle, handles) ? handles[0]! : null };
      } finally { api.CloseHandle(handle); }
    },
    systemCache() {
      const source = 'Windows system-wide GetPerformanceInfo SystemCache';
      const available = api.K32GetPerformanceInfo(perf, perf.length);
      return { source, bytes: available ? Number(perf.readBigUInt64LE(48) * perf.readBigUInt64LE(80)) : null };
    },
    [Symbol.dispose]() { dll.close(); },
  };
}

function darwin(): Sampler {
  const dll = dlopen('/usr/lib/libSystem.B.dylib', {
    proc_pid_rusage: { args: ['i32', 'i32', 'ptr'], returns: 'i32' },
  });
  const data = Buffer.alloc(296); // rusage_info_v4; footprint high-water is not peak RSS.
  const u64 = (offset: number) => Number(data.readBigUInt64LE(offset));
  return {
    sample(pid) {
      if (dll.symbols.proc_pid_rusage(pid, 4, data) !== 0) return null;
      return { ...emptyCounters, source: 'macOS proc_pid_rusage/RUSAGE_INFO_V4', rssBytes: u64(64),
        physicalFootprintBytes: u64(72), peakPhysicalFootprintBytes: u64(240),
        diskReadBytes: u64(144), diskWriteBytes: u64(152) };
    },
    systemCache: () => ({ source: 'macOS system cache not sampled by proc_pid_rusage', bytes: null }),
    [Symbol.dispose]() { dll.close(); },
  };
}

/** Bind samples to a process identity, so an exit or recycled PID cannot become a zero sample. */
export function processMeter(): ProcessMeter {
  const sampler = process.platform === 'win32' ? windows() : process.platform === 'darwin' ? darwin() : linux();
  return {
    sample(pid: number, options: { identity?: string; details?: boolean } = {}): ProcessSample | null {
      let identity = options.identity;
      if (identity === undefined) {
        try { identity = processIdentity(pid); }
        catch { return null; }
      } else if (processOwnerState(pid, identity) !== 'active') return null;
      const result = sampler.sample(pid, options.details === true);
      return result && processOwnerState(pid, identity) === 'active' ? { pid, identity, ...result } : null;
    },
    systemCache: () => sampler.systemCache(),
    [Symbol.dispose]() { sampler[Symbol.dispose](); },
  };
}

export async function timed<T>(operation: () => T | Promise<T>) {
  const start = performance.now();
  const value = await operation();
  return { value, elapsedMs: performance.now() - start };
}

export function latencySummary(values: readonly number[]): LatencySummary {
  assert(values.every(value => Number.isFinite(value) && value >= 0), 'Expected nonnegative elapsed milliseconds');
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = (q: number) => sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] ?? null;
  return { samples: values.length, minMs: sorted[0] ?? null, p50Ms: quantile(0.5), p95Ms: quantile(0.95),
    p99Ms: quantile(0.99), maxMs: sorted.at(-1) ?? null };
}

/** Callers choose cadence and retention; do not overlap expensive samples. */
export async function duringSampling<T>(work: () => Promise<T>, sample: () => void | Promise<void>, intervalMs = 250) {
  let pending: Promise<void> | undefined;
  let failed = false;
  let failure: unknown;
  const timer = setInterval(() => {
    if (pending || failed) return;
    pending = Promise.resolve().then(sample).catch(error => { failed = true; failure = error; }).finally(() => { pending = undefined; });
  }, intervalMs);
  try {
    const value = await work();
    clearInterval(timer);
    await pending;
    if (failed) throw failure;
    return value;
  } finally {
    clearInterval(timer);
    await pending;
  }
}

export async function observe<T>(description: string, sample: () => T | undefined | Promise<T | undefined>, timeoutMs: number) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const observed = await sample();
    if (observed !== undefined) return observed;
    const remaining = deadline - performance.now();
    assert(remaining > 0, description);
    await Bun.sleep(Math.min(remaining, 20));
  }
}
