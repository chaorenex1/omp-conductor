import { strict as assert } from 'node:assert';
import { readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { contentCatalogPath } from './content-interoperability-fixture.ts';
import { databasePath } from './scan-background-fixture.ts';

export const elapsed = (start: number) => performance.now() - start;
export const emit = (row: unknown) => console.log(JSON.stringify(row));

export function distribution(raw: readonly number[]) {
  const sorted = raw.toSorted((a, b) => a - b);
  return { count: raw.length, raw, max: sorted.at(-1) ?? null, ...(sorted.length > 1 && {
    median: (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
  }) };
}

export type SampleFailure = { name: string; message: string; code?: string };

export function failure(reason: unknown): SampleFailure {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  return { name: error.name, message: error.message, code };
}

export function fileBytes(path: string) { return statSync(path, { throwIfNoEntry: false })?.size ?? 0; }

function treeBytes(path: string): number {
  let total = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) total += treeBytes(child);
    else if (entry.isFile()) total += fileBytes(child);
  }
  return total;
}

export type CaptureSpace = { controlDb: number; objectDb: number; looseObjects: number; temporary: number;
  controlWal: number; objectWal: number };

/** Quiescent apparent sizes; not allocation, throughput or physical writes. */
export function captureSpace(root: string): CaptureSpace {
  const state = databasePath(root), catalog = contentCatalogPath(root), control = dirname(state);
  let looseObjects = 0, temporary = 0;
  for (const entry of statSync(control, { throwIfNoEntry: false }) ? readdirSync(control, { withFileTypes: true }) : []) {
    const path = join(control, entry.name);
    if (entry.name === 'objects' && entry.isDirectory()) {
      for (const file of readdirSync(path, { withFileTypes: true })) {
        if (file.isDirectory()) temporary += treeBytes(join(path, file.name));
        else if (file.isFile() && /^[a-f0-9]{64}$/.test(file.name)) looseObjects += fileBytes(join(path, file.name));
        else if (file.isFile()) temporary += fileBytes(join(path, file.name));
      }
    } else if (entry.isDirectory() && /^\.objects-/.test(entry.name)) temporary += treeBytes(path);
    else if (entry.isFile() && entry.name.endsWith('-journal')) temporary += fileBytes(path);
  }
  return { controlDb: fileBytes(state), objectDb: fileBytes(catalog), looseObjects, temporary,
    controlWal: fileBytes(`${state}-wal`), objectWal: fileBytes(`${catalog}-wal`) };
}

export type StorageEvidence = { before: CaptureSpace; after: CaptureSpace; delta: Record<string, number>;
  objectWalPeakBytes: number | null; controlWalPeakBytes: null; temporaryPeakBytes: null };

export function storageEvidence(before: CaptureSpace, after: CaptureSpace,
  objectWalPeakBytes: number | null = null): StorageEvidence {
  const delta = Object.fromEntries(Object.entries(after).map(([key, bytes]) => [key, bytes - before[key as keyof typeof before]]));
  return { before, after, delta, objectWalPeakBytes, controlWalPeakBytes: null, temporaryPeakBytes: null };
}

export const physicalIo = { readBytes: null, writeBytes: null, writeAmplification: null,
  reason: 'System-level read/write counters are not exposed by these drivers; file sizes are not physical I/O.' };

export type SampleMemory = { coordinatorRssSampledPeakBytes: number; endRssBytes: number; processPrivateBytes: null;
  sharedReadOnlyPageBytes: null; privateDirtyBytes: null; childRssPeakBytes: null; inFlightBufferPeakBytes: number | null;
  sqliteCacheBytes: null; reason: string };

export function sampleMemory() {
  // Do not treat the coordinator RSS sample as private, shared or worker memory.
  let sampledRssBytes = process.memoryUsage.rss();
  const timer = setInterval(() => { sampledRssBytes = Math.max(sampledRssBytes, process.memoryUsage.rss()); }, 5);
  timer.unref();
  return (inFlightBufferPeakBytes: number | null = null): SampleMemory => {
    clearInterval(timer);
    const endRssBytes = process.memoryUsage.rss();
    return { coordinatorRssSampledPeakBytes: Math.max(sampledRssBytes, endRssBytes), endRssBytes,
      processPrivateBytes: null, sharedReadOnlyPageBytes: null, privateDirtyBytes: null, childRssPeakBytes: null,
      inFlightBufferPeakBytes, sqliteCacheBytes: null, reason: 'Coordinator RSS is sampled, not a residency breakdown.' };
  };
}

export function summarizeSamples(rows: ReadonlyMap<string, readonly number[]>) {
  for (const [phase, raw] of rows) emit({ type: 'summary', phase, totalMs: distribution(raw) });
}

export function recordSample(rows: Map<string, number[]>, phase: string, totalMs: number) {
  assert(Number.isFinite(totalMs) && totalMs >= 0);
  const existing = rows.get(phase);
  if (existing) existing.push(totalMs);
  else rows.set(phase, [totalMs]);
}
