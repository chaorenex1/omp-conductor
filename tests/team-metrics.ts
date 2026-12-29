import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { InstalledFixture } from './autonomous-team-evidence.ts';
import { json, type Json } from './p0-driver.ts';

const diskIntervalMs = 250;
const controlDirectories: Record<string, true> = { objects: true, checkpoints: true, 'input-history-backups': true };
const diskEntryLimit = 2_048;
const preloadPath = join(import.meta.dir, 'team-metrics-preload.ts');
const preloadFlag = `--preload=${/\s/.test(preloadPath) ? pathToFileURL(preloadPath).href : preloadPath}`;
const daemonPreloadPath = join(import.meta.dir, 'team-trace-daemon-preload.ts');
const daemonPreloadFlag = `--preload=${/\s/.test(daemonPreloadPath) ? pathToFileURL(daemonPreloadPath).href : daemonPreloadPath}`;
const now = () => Number(process.hrtime.bigint()) / 1e6;

async function tolerateMissing<T>(result: Promise<T>) {
  try { return await result; }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

type DiskPhase = 'before' | 'running' | 'after';
interface DiskSample {
  phase: DiskPhase; startMs: number; endMs: number; files: number; logicalBytes: number; allocatedBytes: number | null;
  sqliteBytes: Record<string, number>; walBytes: number; races: number; truncated: boolean;
}
async function diskSample(root: string, phase: DiskPhase): Promise<DiskSample> {
  const startMs = now();
  const state = await tolerateMissing(lstat(root));
  let files = 0, visited = 0, races = state && !state.isDirectory() ? 1 : 0, bytes = 0, blocks = 0;
  let truncated = false;
  const sqliteBytes: Record<string, number> = {};
  async function walk(dir: string, top: boolean) {
    const names = await tolerateMissing(readdir(dir));
    if (!names) { races++; return; }
    for (const name of names) {
      if (visited++ === diskEntryLimit) { truncated = true; return; }
      const path = join(dir, name);
      const stat = await tolerateMissing(lstat(path));
      if (!stat) { races++; continue; }
      if (stat.dev !== state?.dev || stat.isSymbolicLink()) continue;
      if (stat.isDirectory() && (!top || Object.hasOwn(controlDirectories, name))) await walk(path, false);
      else if (stat.isFile()) {
        files++;
        bytes += stat.size;
        blocks += stat.blocks;
        if (top && /^[\w-]+\.db(?:-(?:wal|shm|journal))?$/.test(name)) sqliteBytes[name] = stat.size;
      }
      if (truncated) return;
    }
  }
  if (state?.isDirectory()) await walk(root, true);
  return { phase, startMs, endMs: now(), files, logicalBytes: bytes, allocatedBytes: process.platform === 'win32' ? null : blocks * 512,
    sqliteBytes, walBytes: Object.entries(sqliteBytes).reduce((total, [key, size]) => key.endsWith('-wal') ? total + size : total, 0), races, truncated };
}

function measuredNumber(value: unknown, key: string) {
  if (!value || typeof value !== 'object') return false;
  const field = Reflect.get(value, key);
  return typeof field === 'number' && Number.isFinite(field) && field >= 0;
}

function hasHostCounters(row: Json) {
  const field = (value: unknown, key: string) => value && typeof value === 'object' ? Reflect.get(value, key) : null;
  return measuredNumber(row, 'sincePreloadMs') && measuredNumber(row, 'ticks') &&
    measuredNumber(row.cpu, 'user') && measuredNumber(row.cpu, 'system') && measuredNumber(row.memory, 'rss') &&
    measuredNumber(field(row.fs, 'read'), 'calls') && measuredNumber(field(row.fs, 'write'), 'calls') &&
    measuredNumber(row.hash, 'digests') && measuredNumber(field(row.sqlite, 'execution'), 'calls') && measuredNumber(row.snapshot, 'rows');
}

type ProbeFixture = Pick<InstalledFixture, 'cwd' | 'env' | 'evidence' | 'installedCli'>;
export function startTeamMetrics(f: ProbeFixture) {
  const { env, evidence } = f;
  assert(env.HOME && env.PI_CODING_AGENT_DIR && !env.BUN_OPTIONS, 'Team metrics need a clean disposable fixture environment');
  const probeRun = randomUUID();
  const daemon = evidence.daemonObservation;
  const probeEnv = { BUN_OPTIONS: preloadFlag, CONDUCTOR_TEAM_METRICS_ROOT: f.cwd, CONDUCTOR_TEAM_METRICS_CLI: f.installedCli,
    CONDUCTOR_TEAM_METRICS_OUT: evidence.dir, CONDUCTOR_TEAM_METRICS_RUN: probeRun,
    ...(daemon && { CONDUCTOR_TEAM_DAEMON_PRELOAD: daemonPreloadFlag, CONDUCTOR_TEAM_DAEMON_DIR: daemon.directory,
      CONDUCTOR_TEAM_DAEMON_OUT: daemon.evidenceDirectory, CONDUCTOR_TEAM_DAEMON_CLI: f.installedCli }) };
  Object.assign(env, probeEnv);
  const stateRoot = join(f.cwd, '.omp', 'conductor');
  const disk: DiskSample[] = [];
  let diskErrors = 0, inFlight: Promise<void> | undefined;
  function sample(phase: DiskPhase) {
    inFlight = diskSample(stateRoot, phase).then(data => {
      appendFileSync(join(evidence.dir, 'team-resources-disk.jsonl'), JSON.stringify(data) + '\n');
      disk.push(data);
    }).catch(() => { diskErrors++; }).finally(() => { inFlight = undefined; });
    return inFlight;
  }
  const ready = sample('before');
  const timer = setInterval(() => { if (!inFlight) void sample('running'); }, diskIntervalMs).unref();
  return {
    ready,
    async finish() {
      clearInterval(timer);
      for (const key of Object.keys(probeEnv)) delete env[key];
      await inFlight;
      await sample('after');
      const launchTrace = evidence.trace.filter(row => ['rpc-spawn', 'pty-spawn', 'print-spawn', 'rpc-exit', 'pty-exit', 'print-exit'].includes(String(row.event)))
        .map(({ seq, tMs, event, pid, code, exit, exitCode, signal, spawnMs, wallMs }) => ({ seq, tMs, event, pid, code, exit, exitCode, signal, spawnMs, wallMs }));
      const spawns = launchTrace.filter(row => String(row.event).endsWith('-spawn'));
      const hostFiles = readdirSync(evidence.dir).filter(name => /^team-resources-host-\d+-\d+\.jsonl$/.test(name)).sort();
      let malformedHostRows = 0;
      const processes = hostFiles.map(file => {
        const rows: Json[] = [];
        for (const line of readFileSync(join(evidence.dir, file), 'utf8').split('\n')) {
          if (!line) continue;
          try { rows.push(json(line)); }
          catch { malformedHostRows++; }
        }
        const start = rows[0]?.type === 'start' ? rows[0] : null;
        const activation = start?.probeRun === probeRun && start.pid === Number(file.split('-')[3]) &&
          typeof start.ppid === 'number' && start.ppid > 0 && typeof start.bun === 'string';
        const sameHost = (row: Json) => !!activation && row.pid === start?.pid && row.ppid === start?.ppid && row.probeRun === probeRun;
        const hooks = rows.find(row => sameHost(row) && row.type === 'installed-hooks' &&
          Array.isArray(row.hooks) && row.hooks.length > 0) ?? null;
        const initialSample = rows.find(row => sameHost(row) && row.type === 'sample' && hasHostCounters(row)) ?? null;
        const terminal = rows.at(-1);
        const exit = terminal && sameHost(terminal) && terminal.type === 'exit' && Number.isInteger(terminal.code) &&
          hasHostCounters(terminal) ? terminal : null;
        const lastSample = rows.findLast(row => sameHost(row) && (row.type === 'sample' || row.type === 'exit')) ?? null;
        let peakSampledRssBytes: number | null = null;
        for (const row of rows) {
          const memory = row.memory;
          if (sameHost(row) && memory && typeof memory === 'object' && 'rss' in memory && typeof memory.rss === 'number' && memory.rss > 0) {
            peakSampledRssBytes = Math.max(peakSampledRssBytes ?? 0, memory.rss);
          }
        }
        const parents = spawns.filter(row => activation && row.pid === start?.ppid);
        return { file, activation, start, hooks, initialSample, exit, lastSample, peakSampledRssBytes,
          launcherSeq: parents.length === 1 ? parents[0]!.seq : null,
          checkpointResults: rows.filter(row => sameHost(row) && row.type === 'checkpoint') };
      });
      const boardCalls = new Map<string, Json>();
      const rpcBoardCalls = new Map<string, Json>();
      const boardResponses: Json[] = [];
      for (const row of evidence.trace) {
        if (row.event === 'rpc-board-wire' && typeof row.id === 'string') {
          if (row.frame === 'tool_execution_start') rpcBoardCalls.set(row.id, row);
          const start = row.frame === 'tool_execution_end' ? rpcBoardCalls.get(row.id) : undefined;
          boardResponses.push({ frame: row.frame, tool: row.tool, wireBytes: row.wireBytes, parseMs: row.parseMs, tMs: row.tMs, seq: row.seq,
            ...(start && { startSeq: start.seq, rpcObservedMs: typeof start.tMs === 'number' && typeof row.tMs === 'number' ? row.tMs - start.tMs : null }) });
        }
        if ((row.name !== 'board' && row.name !== 'board_query') || typeof row.id !== 'string') continue;
        if (row.event === 'tool-issued') boardCalls.set(row.id, row);
        if (row.event === 'tool-result') {
          const call = boardCalls.get(row.id);
          if (call) boardResponses.push({ source: 'scripted-model tool round trip (includes orchestration and transport)',
            issueSeq: call.seq, resultSeq: row.seq, tool: row.name, responseBytes: typeof row.text === 'string' ? Buffer.byteLength(row.text) : null,
            roundTripMs: typeof call.tMs === 'number' && typeof row.tMs === 'number' ? row.tMs - call.tMs : null });
        }
      }
      const before = disk.find(row => row.phase === 'before'), after = disk.find(row => row.phase === 'after');
      const validDisk = disk.filter(row => !row.truncated && !row.races);
      const peak = (key: 'logicalBytes' | 'walBytes' | 'allocatedBytes') => {
        let maximum: number | null = null;
        for (const row of validDisk) if (row[key] !== null) maximum = Math.max(maximum ?? 0, row[key]);
        return maximum;
      };
      const sampleComplete = (row: DiskSample | undefined): row is DiskSample => !!row && !row.truncated && !row.races;
      const invocations = spawns.map(spawn => {
        const hosts = processes.filter(proc => proc.launcherSeq === spawn.seq);
        const exits = launchTrace.filter(row => row.event === String(spawn.event).replace(/-spawn$/, '-exit') &&
          row.pid === spawn.pid && typeof spawn.seq === 'number' && typeof row.seq === 'number' && row.seq > spawn.seq);
        const host = hosts.length === 1 ? hosts[0] : undefined;
        return { spawnSeq: spawn.seq, exitSeq: exits.length === 1 ? exits[0]!.seq : null, hostFile: host?.file ?? null,
          missing: [
            ...(exits.length === 1 ? [] : ['unique launcher exit']),
            ...(host ? [] : ['unique installed preload activation']),
            ...(host?.hooks ? [] : ['installed hooks']),
            ...(host?.initialSample ? [] : ['initial host sample']),
            ...(host?.exit ? [] : ['final host counters']),
          ] };
      });
      const observed = processes.some(row => row.launcherSeq !== null && row.activation);
      const orphanExitSeqs = launchTrace.filter(row => String(row.event).endsWith('-exit') &&
        !invocations.some(invocation => invocation.exitSeq === row.seq)).map(row => row.seq);
      const diskEndpoints = { before: sampleComplete(before), after: sampleComplete(after) };
      const complete = observed && !malformedHostRows && !orphanExitSeqs.length && processes.every(row => row.launcherSeq !== null) &&
        invocations.every(row => !row.missing.length) && diskEndpoints.before && diskEndpoints.after;
      writeFileSync(join(evidence.dir, 'team-resources.json'), JSON.stringify({
        status: complete ? 'observed' : observed ? 'partial' : 'unobserved', probeRun, malformedHostRows,
        launchTrace, invocations, orphanExitSeqs, processes, boardResponses,
        disk: { file: 'team-resources-disk.jsonl', intervalMs: diskIntervalMs, samples: disk.length, completeSamples: validDisk.length,
          errors: diskErrors, endpoints: diskEndpoints, peakLogicalBytes: peak('logicalBytes'), peakWalBytes: peak('walBytes'),
          peakAllocatedBytes: peak('allocatedBytes'), growthLogicalBytes: sampleComplete(before) && sampleComplete(after) ? after.logicalBytes - before.logicalBytes : null },
        scope: {
          launcher: 'Disposable driver spawn/exit evidence joined by PID to the installed CLI preload gated by project/CLI identity and scoped to this run marker. Each invocation must have its own activation, hooks and final counters; the case also needs usable before/after disk samples.',
          stall: 'Largest observed lateness of a 5 ms timer in the installed Bun main JS VM. Includes scheduling jitter, excludes pre-preload and requires timer execution; no inference about an unfinished trailing stall.',
          cpu: 'Bun-host process.user/system CPU (microseconds), including threads but not descendants. Other host-thread CPU subtracts the main-thread CPU delta from the process CPU delta after the first sample; null if unavailable or inconsistent. Last sample after abnormal exit is an incomplete lower bound.',
          memory: 'Sampled Bun-host resident/JS memory. Windows x64 may also supply the OS lifetime peak working set; neither is a process-tree total.',
          fileIo: 'Instrumented project-path Node fs whole-file sync/promises, synchronous descriptor reads/writes for observed openSync handles, and path-based Bun.write; logical bytes, not device I/O. Excludes mounts outside the project, other descriptors, streams, native and child processes. Only patched named/default builtin bindings contribute.',
          windowsProcessIo: 'Windows x64 process-wide I/O transfer counts (including cached I/O, pipes, network, and other devices); not disk-only, not path-scoped, and not child-process totals.',
          hashes: 'Successful node:crypto Hash update/digest calls in the Bun-host main JS VM; repeats compare buffer/hex digest values with a bounded private set. No digest values retained on disk; excludes other APIs, threads, and native hashing.',
          sqlite: 'Project control SQLite exec/run and prepared-statement calls (excluding lazy iteration) in the Bun main VM. Internal transaction statements contribute when the prepareOwned hook is present. Busy/locked timings are failed-call wall time, not exclusive lock wait. Checkpoint rows come from actual host calls.',
          disk: 'Sampled file logical sizes in the real control directory (top-level files plus objects/checkpoints/input-history-backups on the same device); skips symlinks, mounts outside those paths, and all other trees. Allocation is null on Windows. Peaks may miss changes between samples.',
          board: 'Observed SQLite snapshot rows and board-envelope JSON in the main JS VM; RPC transport frame bytes and parse where measured, and scripted tool response sizes/times are separate scopes.',
          propagation: 'See wait-chain.json (segments, groupObservations, publications); first verification is not the exact install time.',
        }, unavailable: { wholeProcessTreeCpu: null, providerCpu: null, exactMainThreadBlocking: null, physicalIo: null,
          allRepeatedHashes: null, exclusiveSqliteLockWait: null, exactProcessTreeMemoryPeak: null, exactDiskPeak: null,
          exactProviderPropagation: null },
      }, null, 2) + '\n');
    },
  };
}
