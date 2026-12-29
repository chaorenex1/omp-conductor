// bun tests/content-stress-benchmark.ts [batches/writer=3] [objects/batch=8] [rounds=1] [writers=8,16,32] [--native]
import { strict as assert } from 'node:assert';
import { closeSync, openSync, readSync, statfsSync, writeFileSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { parentPort, Worker, workerData } from 'node:worker_threads';
import { createContentBatch, initializeContentObjects, readContent, type ContentBatchStats } from '../src/storage/content-objects.ts';
import { assertWorkspaceAvailable, mountWorkspace } from '../src/workspace/workspace.ts';
import { catalogCheckpoint, contentBaseline, contentBoundary, contentBytes, contentCatalog, contentDigest, contentFixture,
  contentRow, contentWalBytes } from './content-interoperability-fixture.ts';

const mib = 1024 * 1024;
const mix = [97, 883, 4_096, 2_351, 16_384, 654, 49_152, 2_057];
const sharedBody = contentBytes(8_192, 9_881);
const sharedId = contentDigest(sharedBody);
const waitFlag = 0;
const activeCounter = 1;
const activePeak = 2;
type Shape = { batches: number; objects: number };
type Input = { object: string; bytes: Buffer; size: number; copy(fd: number): void };
type BatchSample = { writer: number; batch: number; endToEndMs: number; walBytes: number; commits: ContentBatchStats[] };
type Request = { root: string; writer: number; shape: Shape; barrier: SharedArrayBuffer };
type Reply = { kind: 'ready' } | { kind: 'done'; samples: BatchSample[] };
const emit = (record: Record<string, unknown>) => console.log(JSON.stringify(record));

function source(shape: Shape, writer: number, turn: number, slot: number): Input {
  const ordinal = (writer * shape.batches + turn) * shape.objects + slot;
  const size = slot === 0 ? sharedBody.length : ordinal % 32 === 7 ? contentBoundary + 1 :
    ordinal % 16 === 3 ? contentBoundary : mix[ordinal % mix.length]!;
  const bytes = slot === 0 ? sharedBody : contentBytes(size, 100_000 + ordinal);
  return { size, bytes, object: slot === 0 ? sharedId : contentDigest(bytes), copy: fd => writeFileSync(fd, bytes) };
}

async function producing(root: string, shape: Shape, writer: number, start: () => void | Promise<void>, flags: Int32Array) {
  const work = Array.from({ length: shape.batches }, (_, turn) =>
    Array.from({ length: shape.objects }, (_, slot) => source(shape, writer, turn, slot)));
  let commits: ContentBatchStats[] = [];
  using batch = createContentBatch(root, crypto.randomUUID(), { batch: timing => { commits.push(timing); } });
  await start();
  const active = Atomics.add(flags, activeCounter, 1) + 1;
  for (let previous = Atomics.load(flags, activePeak); active > previous; previous = Atomics.load(flags, activePeak)) {
    if (Atomics.compareExchange(flags, activePeak, previous, active) === previous) break;
  }
  try {
    const samples: BatchSample[] = [];
    for (const [turn, inputs] of work.entries()) {
      commits = [];
      const started = performance.now();
      for (const input of inputs) await batch.stage(input);
      await batch.flush();
      samples.push({ writer, batch: turn, endToEndMs: performance.now() - started, walBytes: contentWalBytes(root), commits });
    }
    return samples;
  } finally { Atomics.sub(flags, activeCounter, 1); }
}

function workers(root: string, shape: Shape, count: number, flags: Int32Array<SharedArrayBuffer>) {
  const running: Worker[] = [];
  const readiness: Promise<void>[] = [];
  const results: Promise<BatchSample[]>[] = [];
  const stop = () => Promise.all(running.map(worker => worker.terminate()));
  try {
    for (let writer = 0; writer < count; writer++) {
      const request: Request = { root, writer, shape, barrier: flags.buffer };
      const member = new Worker(new URL(import.meta.url), { workerData: request });
      running.push(member);
      const ready = Promise.withResolvers<void>();
      const result = Promise.withResolvers<BatchSample[]>();
      readiness.push(ready.promise);
      results.push(result.promise);
      const fail = (error: Error) => { ready.reject(error); result.reject(error); };
      member.on('error', fail);
      member.on('exit', code => fail(new Error(`Writer ${writer} exited before completing: ${code}`)));
      member.on('message', (message: Reply) => {
        if (message.kind === 'ready') ready.resolve();
        else result.resolve(message.samples);
      });
    }
  } catch (error) {
    void Promise.allSettled([...readiness, ...results]);
    void stop();
    throw error;
  }
  return {
    ready: Promise.all(readiness),
    done: Promise.all(results),
    start() { Atomics.store(flags, waitFlag, 1); Atomics.notify(flags, waitFlag); },
    stop,
  };
}

function sharedScheduler(root: string, shape: Shape, count: number, flags: Int32Array<SharedArrayBuffer>) {
  const gate = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  let started = 0;
  const done = Promise.all(Array.from({ length: count }, (_, writer) => producing(root, shape, writer, () => {
    if (++started === count) ready.resolve();
    return gate.promise;
  }, flags)));
  return { ready: ready.promise, done, start: () => gate.resolve(), async stop() { gate.resolve(); await done.catch(() => {}); } };
}

function stats(values: number[]) {
  const sorted = values.sort((a, b) => a - b);
  return { samples: sorted.length, p50: sorted[Math.ceil(sorted.length * .50) - 1],
    p95: sorted[Math.ceil(sorted.length * .95) - 1], max: sorted.at(-1) };
}

async function schedulingSample(shape: Shape, count: number, round: number, schedule: 'shared' | 'independent') {
  using fixture = contentFixture();
  const { root } = fixture;
  initializeContentObjects(root);
  using catalog = contentCatalog(root);
  const sqlite = catalog.query('SELECT sqlite_version() AS version').get();
  const pageSize = catalog.query('PRAGMA page_size').get();
  const journal = catalog.query('PRAGMA journal_mode').get();
  catalog.exec('PRAGMA busy_timeout=0');
  // Keep this connection idle so connection teardown cannot hide the physical WAL size.
  assert.equal(catalogCheckpoint(catalog, 'TRUNCATE').busy, 0);
  const flags = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
  const group = schedule === 'independent' ? workers(root, shape, count, flags) : sharedScheduler(root, shape, count, flags);
  const limit = Promise.withResolvers<never>();
  const timeout = setTimeout(() => limit.reject(new Error(`${schedule} ${count}-writer workload exceeded 45 seconds`)), 45_000);
  let walPeak = 0;
  const watcher = setInterval(() => { walPeak = Math.max(walPeak, contentWalBytes(root)); }, 2);
  let samples: BatchSample[];
  let elapsedMs: number;
  try {
    await Promise.race([group.ready, group.done, limit.promise]);
    const started = performance.now();
    group.start();
    samples = (await Promise.race([group.done, limit.promise])).flat();
    elapsedMs = performance.now() - started;
  } finally {
    clearInterval(watcher);
    clearTimeout(timeout);
    await group.stop();
  }
  assert.equal(samples.length, count * shape.batches);
  const commits = samples.flatMap(sample => sample.commits);
  assert(commits.length > 0, 'production batch observer did not report a commit');
  const seen = new Set<string>();
  const counts = new Map<number, number>();
  let logicalBytes = 0;
  let uniqueBytes = 0;
  for (let writer = 0; writer < count; writer++) for (let turn = 0; turn < shape.batches; turn++) for (let obj = 0; obj < shape.objects; obj++) {
    const { object, bytes, size } = source(shape, writer, turn, obj);
    logicalBytes += size;
    counts.set(size, (counts.get(size) ?? 0) + 1);
    if (seen.has(object)) continue;
    seen.add(object);
    uniqueBytes += size;
    const row = contentRow(catalog, object);
    assert(row, `missing catalog row after ${schedule} contention: ${object}`);
    assert.equal(row.size, size, object);
    assert.equal(row.kind, size <= contentBoundary ? 1 : 0, object);
    assert(readContent(root, object, size).equals(bytes), `wrong content after ${schedule} contention: ${object}`);
  }
  assert.deepEqual(catalog.query('SELECT count(*) AS n FROM content_objects').get(), { n: seen.size });
  const walBytesBeforeCheckpoint = contentWalBytes(root);
  const passive = catalogCheckpoint(catalog, 'PASSIVE');
  const truncate = catalogCheckpoint(catalog, 'TRUNCATE');
  assert.deepEqual(truncate, { busy: 0, log: 0, checkpointed: 0 });
  assert.equal(contentWalBytes(root), 0);
  const endToEndMs = stats(samples.map(row => row.endToEndMs));
  const queueMs = stats(commits.map(row => row.queueMs));
  const writeMs = stats(commits.map(row => row.writeMs));
  emit({ type: 'scheduling', schedule, round, writers: count, activeWritersPeak: Atomics.load(flags, activePeak), ...shape,
    elapsedMs, endToEndMs, queueMs, writeMs, worstQueueWaitMs: queueMs.max,
    requestsPerSecond: samples.length * 1000 / elapsedMs, logicalMiBPerSecond: logicalBytes * 1000 / (mib * elapsedMs),
    busyRetries: commits.reduce((total, row) => total + row.busyRetries, 0), sqlite, pageSize, journal,
    walSampledPeakBytes: Math.max(walPeak, walBytesBeforeCheckpoint, ...samples.map(row => row.walBytes)), walBytesBeforeCheckpoint,
    passive, truncate, filesystemType: statfsSync(root).type, objectsVerified: seen.size, sizeCounts: [...counts].sort((a, b) => a[0] - b[0]),
    logicalBytes, uniqueBytes, deduplicatedBytes: logicalBytes - uniqueBytes, samples });
}

async function nativeSample(round: number) {
  await assertWorkspaceAvailable();
  using fixture = contentFixture();
  const { root } = fixture;
  const sizes = [8 * 1024, 64 * 1024, contentBoundary, 1 * mib];
  const reads = [4_096, 65_536];
  const filesPerRange = 8;
  const filesPerSize = reads.length * filesPerRange;
  const input = new Map<string, Buffer>(sizes.flatMap((size, i) => Array.from({ length: filesPerSize }, (_, j) =>
    [`file-${size}-${j}`, contentBytes(size, 50_000 + i * filesPerSize + j)] as const)));
  const baseline = contentBaseline(root, input);
  const workspace = await mountWorkspace(baseline, 1);
  try {
    const view = await workspace.openView('benchmark', 1);
    const { backend, pid } = await workspace.status();
    using catalog = contentCatalog(root);
    const result: Record<string, unknown>[] = [];
    for (const [range, length] of reads.entries()) {
      const scratch = Buffer.alloc(length);
      for (const size of sizes) {
        const cold: number[] = [];
        const warm: number[] = [];
        for (let j = 0; j < filesPerRange; j++) {
          const name = `file-${size}-${range * filesPerRange + j}`;
          const expected = input.get(name)!;
          const fd = openSync(join(view.cwd, name), 'r');
          const offset = 4_093;
          const wanted = expected.subarray(offset, offset + length);
          try {
            for (let repeat = 0; repeat < 5; repeat++) {
              const start = performance.now();
              const bytes = readSync(fd, scratch, 0, length, offset);
              (repeat > 0 ? warm : cold).push((performance.now() - start) * 1000);
              assert.equal(bytes, wanted.length);
              assert(scratch.subarray(0, bytes).equals(wanted), name);
            }
          } finally { closeSync(fd); }
        }
        result.push({ storage: size <= contentBoundary ? 'blob' : 'loose', size, requestedBytes: length,
          returnedBytes: Math.min(length, size - 4_093), firstRequestUs: stats(cold), repeatRequestUs: stats(warm), cold, warm });
      }
    }
    const edited = contentBytes(contentBoundary, 51_000);
    writeFileSync(join(view.cwd, 'checkpoint-output'), edited);
    const started = performance.now();
    const point = await workspace.checkpoint('benchmark');
    const checkpointMs = performance.now() - started;
    const digest = contentDigest(edited);
    assert.equal(point.changes.find(row => row.path === 'checkpoint-output')?.object, digest);
    assert(readContent(root, digest, edited.length).equals(edited));
    catalog.exec('PRAGMA busy_timeout=0');
    const walBytesBeforeCheckpoint = contentWalBytes(root);
    const passive = catalogCheckpoint(catalog, 'PASSIVE');
    const truncate = catalogCheckpoint(catalog, 'TRUNCATE');
    assert.deepEqual(truncate, { busy: 0, log: 0, checkpointed: 0 });
    assert.equal(contentWalBytes(root), 0);
    const status = (await workspace.status()).views.benchmark;
    assert(status);
    assert.equal(status.writableHandles, 0);
    emit({ type: 'native', round, backend, pid, checkpointMs, checkpointSeq: status.seq, walBytesBeforeCheckpoint,
      passive, truncate, result, warmDefinition: 'repeat the same range on the same descriptor; OS caches are not dropped',
      internalCacheCounters: 'not exposed by provider control protocol' });
  } finally { await workspace.close(); }
}

function integer(text: string, name: string, min: number, max: number) {
  const value = Number(text);
  assert(Number.isSafeInteger(value) && value >= min && value <= max, `${name} must be in ${min}–${max}`);
  return value;
}

if (parentPort) {
  const port = parentPort;
  const request = workerData as Request;
  const flags = new Int32Array(request.barrier);
  const samples = await producing(request.root, request.shape, request.writer, () => {
    port.postMessage({ kind: 'ready' } satisfies Reply);
    Atomics.wait(flags, waitFlag, 0);
  }, flags);
  port.postMessage({ kind: 'done', samples } satisfies Reply);
} else {
  const options = process.argv.slice(2);
  const native = options.includes('--native');
  const positional = options.filter(arg => arg !== '--native');
  assert(positional.length <= 4, 'usage: content-stress-benchmark.ts [batches/writer] [objects/batch] [rounds] [writer-counts] [--native]');
  const [batches = '3', objects = '8', repetitions = '1', writerCounts = '8,16,32'] = positional;
  const counts = writerCounts.split(',').map(value => integer(value, 'writer count', 1, 32));
  const shape = { batches: integer(batches, 'batches/writer', 1, 16), objects: integer(objects, 'objects/batch', 1, 32) };
  const rounds = integer(repetitions, 'rounds', 1, 8);
  emit({ type: 'environment', bun: Bun.version, platform: process.platform, arch: process.arch, os: release(), cpu: cpus()[0]?.model,
    cores: cpus().length, memoryBytes: totalmem(), rounds, shape, counts, native,
    workload: 'equal deterministic object mix per pair; shared deduplicated BLOB in every batch, periodic boundary and loose objects',
    schedules: { shared: 'production FIFO, distinct source owners in one runtime', independent: 'one production scheduler and independent SQLite connection per Bun Worker' },
    walPeak: 'sampled during workload and after writes; idle observer, no long read transaction; WAL may reset between samples' });
  for (let round = 1; round <= rounds; round++) {
    const order = round % 2 === 0 ? ['independent', 'shared'] as const : ['shared', 'independent'] as const;
    for (const count of counts) for (const schedule of order) await schedulingSample(shape, count, round, schedule);
    if (native) await nativeSample(round);
  }
}
