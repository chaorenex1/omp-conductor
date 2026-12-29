// bun tests/sqlite-reader-benchmark.ts [totalMiB=32] [rounds=1] [diskParent=system temp]
import { Database } from 'bun:sqlite';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statfsSync, statSync } from 'node:fs';
import { cpus, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const MiB = 1024 * 1024;
const rowBytes = 16 * 1024;
const foregroundBytes = 64;
const pageBytes = 4096;
const cacheKiB = 2048;
const faultCacheKiB = 256;
const batchSizes = [1, 4, 16];
const walBytes = (file: string) => statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0;
const emit = (row: object) => console.log(JSON.stringify(row));

function open(file: string, create = false, cache = cacheKiB) {
  const db = new Database(file, { strict: true, ...(create ? { create: true } : { readwrite: true }) });
  try {
    if (create) db.exec(`PRAGMA page_size=${pageBytes}; PRAGMA journal_mode=WAL`);
    db.exec(`PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0; PRAGMA busy_timeout=0; PRAGMA cache_size=-${cache}`);
    for (const [name, value] of Object.entries({ journal_mode: 'wal', synchronous: 2, page_size: pageBytes,
      wal_autocheckpoint: 0, busy_timeout: 0, cache_size: -cache })) {
      assert.deepEqual(db.query(`PRAGMA ${name}`).values(), [[value]], `Unexpected SQLite setting: ${name}`);
    }
    if (create) db.exec(`CREATE TABLE payload (id INTEGER PRIMARY KEY, body BLOB NOT NULL);
      CREATE TABLE foreground (id INTEGER PRIMARY KEY, body BLOB NOT NULL)`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function template(size: number) {
  const body = Buffer.allocUnsafe(size);
  let state = 0x7f4a7c15;
  for (let i = 0; i < size; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    body[i] = state & 0xff;
  }
  return body;
}

// Each page contains row-specific bytes; the rest is reproducible pseudorandom data.
function stamp(body: Buffer, id: number) {
  for (let offset = 0; offset < body.length; offset += pageBytes) body.writeUInt32LE(id + offset, offset);
  return body;
}

type Table = 'payload' | 'foreground';
function inserter(db: Database, table: Table, bytes: number) {
  const insert = db.query<never, [number, Buffer]>(`INSERT INTO ${table} VALUES (?, ?)`);
  const body = template(bytes);
  return (first: number, count: number) => {
    for (let id = first; id < first + count; id++) insert.run(id, stamp(body, id));
  };
}

function verify(file: string, payloadRows: number, foregroundRows: number) {
  using db = open(file);
  assert.deepEqual(db.query('PRAGMA integrity_check').values(), [['ok']]);
  function table(name: Table, first: number, count: number, bytes: number) {
    const expected = template(bytes);
    let id = first;
    for (const row of db.query<{ id: number; body: Uint8Array }, []>(`SELECT id, body FROM ${name} ORDER BY id`).iterate()) {
      assert(id < first + count, `Unexpected ${name} row ${row.id}`);
      assert.equal(row.id, id, `${name} row sequence`);
      assert.equal(Buffer.compare(row.body, stamp(expected, id)), 0, `${name} row ${id} bytes`);
      id++;
    }
    assert.equal(id, first + count, `${name} row count`);
  }
  table('payload', 0, payloadRows, rowBytes);
  table('foreground', 1, foregroundRows, foregroundBytes);
  return db.query<{ version: string }, []>('SELECT sqlite_version() AS version').get()!.version;
}

function checkpoint(db: Database, file: string, mode: 'PASSIVE' | 'TRUNCATE') {
  const start = performance.now();
  const result = db.query<{ busy: number; log: number; checkpointed: number }, []>(`PRAGMA wal_checkpoint(${mode})`).get();
  const ms = performance.now() - start;
  assert(result && result.log >= result.checkpointed && result.checkpointed >= 0, `Invalid ${mode} checkpoint result`);
  return { ...result, blockedFrames: result.log - result.checkpointed, walBytes: walBytes(file), ms };
}

type Command = { type: 'probe' | 'write'; id: number };
type Reply = { type: 'ready' } | { type: 'busy'; id: number; probeMs: number } |
  { type: 'committed'; id: number; foregroundTxnMs: number } |
  { type: 'fault-open'; committedRows: number; pendingRows: number; committedWalBytes: number; pendingWalBytes: number };
const reply = (message: Reply) => emit(message);

async function writerChild(file: string) {
  using db = open(file);
  const insert = inserter(db, 'foreground', foregroundBytes);
  let pending: number | undefined;
  reply({ type: 'ready' });
  for await (const line of createInterface({ input: process.stdin })) {
    const cmd = JSON.parse(line) as Command;
    if (cmd.type === 'probe') {
      assert.equal(pending, undefined);
      const start = performance.now();
      try {
        db.exec('BEGIN IMMEDIATE');
      } catch (error) {
        if ((error as { code?: string } | null)?.code !== 'SQLITE_BUSY') throw error;
      }
      const probeMs = performance.now() - start;
      assert(!db.inTransaction, 'Foreground process acquired the lock before the bulk commit');
      pending = cmd.id;
      reply({ type: 'busy', id: cmd.id, probeMs });
    } else {
      assert(cmd.type === 'write' && cmd.id === pending, 'Foreground retry did not match its blocked attempt');
      const start = performance.now();
      db.exec('BEGIN IMMEDIATE');
      insert(cmd.id, 1);
      db.exec('COMMIT');
      reply({ type: 'committed', id: cmd.id, foregroundTxnMs: performance.now() - start });
      pending = undefined;
    }
  }
  assert.equal(pending, undefined, 'Foreground child ended with a write still queued');
}

async function faultChild(file: string) {
  const committedRows = MiB / rowBytes;
  const pendingRows = 2 * committedRows;
  // Force uncommitted pages to spill into the WAL before the parent kills this process.
  const db = open(file, true, faultCacheKiB);
  const insert = inserter(db, 'payload', rowBytes);
  db.exec('BEGIN IMMEDIATE');
  insert(0, committedRows);
  db.exec('COMMIT');
  const committedWalBytes = walBytes(file);
  db.exec('BEGIN IMMEDIATE');
  insert(committedRows, pendingRows);
  const pendingWalBytes = walBytes(file);
  assert(db.inTransaction && committedWalBytes > 0 && pendingWalBytes > committedWalBytes, 'Fault fixture did not spill uncommitted WAL frames');
  reply({ type: 'fault-open', committedRows, pendingRows, committedWalBytes, pendingWalBytes });
  await Bun.stdin.stream().getReader().read();
  throw new Error('Fault child was not forcibly terminated with its transaction open');
}

async function* lines(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of stream) {
    const rows = (pending + decoder.decode(chunk, { stream: true })).split('\n');
    pending = rows.pop()!;
    yield* rows;
  }
  pending += decoder.decode();
  if (pending) yield pending;
}

function startChild(mode: '--writer' | '--fault', file: string) {
  const proc = Bun.spawn([process.execPath, import.meta.path, mode, file], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'inherit', windowsHide: true, signal: AbortSignal.timeout(120_000),
  });
  const messages = lines(proc.stdout);
  return {
    proc,
    send(command: Command) { proc.stdin.write(JSON.stringify(command) + '\n'); proc.stdin.flush(); },
    async receive() {
      const row = await messages.next();
      assert(!row.done, `${mode} child exited before acknowledging its operation`);
      return JSON.parse(row.value) as Reply;
    },
    stop() {
      if (proc.exitCode === null) proc.kill('SIGKILL');
      return proc.exited;
    },
  };
}

async function faultControl(file: string) {
  const child = startChild('--fault', file);
  let message: Reply;
  let exitCode: number;
  try {
    message = await child.receive();
  } finally { exitCode = await child.stop(); }
  assert(message.type === 'fault-open');
  assert.notEqual(exitCode, 0, 'Fault child closed normally');
  assert.equal(walBytes(file), message.pendingWalBytes, 'WAL changed before fault reopen');
  const start = performance.now();
  const sqlite = verify(file, message.committedRows, 0);
  return { ...message, type: 'fault-recovered', exitCode, sqlite, reopenVerifyMs: performance.now() - start };
}

function tail(samples: number[]) {
  samples.sort((a, b) => a - b);
  const n = samples.length;
  return { n, p50Ms: samples[Math.ceil(n * 0.50) - 1], p95Ms: samples[Math.ceil(n * 0.95) - 1], maxMs: samples[n - 1] };
}

async function measure(file: string, held: boolean, batchMiB: number, totalRows: number) {
  using writer = open(file, true);
  const insert = inserter(writer, 'payload', rowBytes);
  insert(0, 1);
  const seed = checkpoint(writer, file, 'TRUNCATE');
  assert(seed.busy === 0 && seed.walBytes === 0, 'Could not drain the seed WAL before taking the reader snapshot');
  using reader = open(file);
  reader.exec('PRAGMA query_only=ON');
  const latest = reader.query<{ id: number }, []>('SELECT id FROM payload ORDER BY id DESC LIMIT 1');
  function read(expected: number) {
    const start = performance.now();
    const [row] = latest.all(); // Step through SQLITE_DONE so the implicit snapshot cannot outlive the read.
    const ms = performance.now() - start;
    assert.equal(row?.id, expected, 'Reader snapshot boundary');
    return ms;
  }

  const batchRows = batchMiB * MiB / rowBytes;
  const child = startChild('--writer', file);
  try {
    assert.equal((await child.receive()).type, 'ready');
    const start = performance.now();
    if (held) reader.exec('BEGIN');
    const firstReadMs = read(0);
    const samples = [];
    for (let first = 1, id = 1; first <= totalRows; first += batchRows, id++) {
      const begin = performance.now();
      writer.exec('BEGIN IMMEDIATE');
      const queued = performance.now();
      // Keep the lock until the child confirms a real nonblocking SQLITE_BUSY.
      child.send({ type: 'probe', id });
      const insertStart = performance.now();
      insert(first, batchRows);
      const insertMs = performance.now() - insertStart;
      const overlapReadMs = read(held ? 0 : first - 1);
      const gateStart = performance.now();
      const busy = await child.receive();
      const probeGateMs = performance.now() - gateStart;
      assert(busy.type === 'busy' && busy.id === id, 'Expected a matching foreground lock collision');
      const commitStart = performance.now();
      writer.exec('COMMIT');
      const committed = performance.now();
      child.send({ type: 'write', id });
      const foreground = await child.receive();
      const foregroundQueueToAckMs = performance.now() - queued;
      assert(foreground.type === 'committed' && foreground.id === id, 'Queued foreground write did not commit');
      const postCommitReadMs = read(held ? 0 : first + batchRows - 1);
      const passive = checkpoint(writer, file, 'PASSIVE');
      assert(passive.busy === 0 && (passive.blockedFrames > 0) === held, 'Unexpected PASSIVE checkpoint progress');
      samples.push({ id, beginMs: queued - begin, insertMs, probeGateMs, probeMs: busy.probeMs,
        commitMs: committed - commitStart, bulkTxnMs: committed - begin, foregroundTxnMs: foreground.foregroundTxnMs,
        foregroundQueueToAckMs, overlapReadMs, postCommitReadMs, passive });
    }
    const beforeRelease = checkpoint(writer, file, 'TRUNCATE');
    assert.equal(beforeRelease.busy, held ? 1 : 0, 'TRUNCATE busy result did not match the reader lifetime');
    const releaseStart = performance.now();
    if (held) reader.exec('COMMIT');
    const releaseMs = performance.now() - releaseStart;
    const afterReleaseReadMs = read(totalRows);
    const drain = checkpoint(writer, file, 'PASSIVE');
    assert(drain.busy === 0 && drain.blockedFrames === 0, 'Reader release did not let PASSIVE drain');
    if (held) assert(beforeRelease.blockedFrames > 0 && drain.checkpointed === beforeRelease.log, 'Missing held-reader drain evidence');
    const truncate = checkpoint(writer, file, 'TRUNCATE');
    assert(truncate.busy === 0 && truncate.walBytes === 0, 'Final WAL truncation failed');
    const caseMs = performance.now() - start;
    child.proc.stdin.end();
    assert.equal(await child.proc.exited, 0, 'Foreground writer child failed');
    return { caseMs, firstReadMs, beforeRelease, releaseMs, afterReleaseReadMs, drain, truncate, samples,
      maxWalBytes: Math.max(...samples.map(batch => batch.passive.walBytes)),
      maxBlockedFrames: Math.max(...samples.map(batch => batch.passive.blockedFrames)),
      bulkTxnTail: tail(samples.map(batch => batch.bulkTxnMs)), commitTail: tail(samples.map(batch => batch.commitMs)),
      foregroundQueueTail: tail(samples.map(batch => batch.foregroundQueueToAckMs)),
      foregroundTxnTail: tail(samples.map(batch => batch.foregroundTxnMs)) };
  } finally { await child.stop(); }
}

async function main() {
  const [total = '32', repeat = '1', parent = tmpdir(), extra] = process.argv.slice(2);
  const totalMiB = Number(total), rounds = Number(repeat);
  assert(extra === undefined && Number.isInteger(totalMiB) && totalMiB >= 16 && totalMiB <= 256 && totalMiB % 16 === 0 &&
    Number.isInteger(rounds) && rounds >= 1 && rounds <= 10,
    'Usage: bun tests/sqlite-reader-benchmark.ts [totalMiB=32, multiple of 16 in 16..256] [rounds=1, 1..10] [diskParent]');
  const diskParent = resolve(parent);
  const filesystemType = statfsSync(diskParent).type;
  assert(process.platform !== 'linux' || ![0x01021994, 0x858458f6].includes(filesystemType >>> 0),
    'diskParent must be a disk-backed directory, not tmpfs or ramfs');
  const fixture = mkdtempSync(join(diskParent, 'conductor-sqlite-readers-'));
  try {
    const totalRows = totalMiB * MiB / rowBytes;
    emit({ type: 'environment', bun: Bun.version, platform: process.platform, arch: process.arch, osRelease: release(),
      cpu: cpus()[0]?.model, filesystemType, totalMiB, totalRows, rounds, rowBytes, foregroundBytes, pageBytes,
      journalMode: 'WAL', synchronous: 'FULL', cacheKiB, faultCacheKiB, batchSizes, walAutocheckpoint: 0, busyTimeoutMs: 0,
      checkpointPolicy: 'PASSIVE per batch; TRUNCATE before release; PASSIVE and TRUNCATE after release',
      foregroundQueue: 'Real cross-process SQLITE_BUSY probe, then retry on bulk-commit acknowledgement; queue latency includes IPC',
      cachePolicy: 'fresh SQLite file per case; OS cache not dropped' });
    emit(await faultControl(join(fixture, 'fault.db')));
    for (let round = 1; round <= rounds; round++) for (const batchMiB of round % 2 ? batchSizes : [...batchSizes].reverse()) {
      for (const held of round % 2 ? [false, true] : [true, false]) {
        const file = join(fixture, 'sample.db');
        const metrics = await measure(file, held, batchMiB, totalRows);
        const foregroundRows = metrics.samples.length;
        const start = performance.now();
        const sqlite = verify(file, totalRows + 1, foregroundRows);
        emit({ type: 'case', round, reader: held ? 'held' : 'autocommit', batchMiB, sqlite, ...metrics,
          verifiedPayloadRows: totalRows + 1, verifiedForegroundRows: foregroundRows, reopenVerifyMs: performance.now() - start });
        rmSync(file);
      }
    }
  } finally { rmSync(fixture, { recursive: true, force: true }); }
}

const mode = process.argv[2];
if (mode === '--writer') await writerChild(process.argv[3]);
else if (mode === '--fault') await faultChild(process.argv[3]);
else await main();
