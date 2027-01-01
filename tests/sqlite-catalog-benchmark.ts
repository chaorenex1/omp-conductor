// bun tests/sqlite-catalog-benchmark.ts [objects=20000] [presets=baseline] [rounds=1]
import { Database } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { readdirSync, statfsSync, statSync } from 'node:fs';
import { cpus, release, tmpdir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { blobLimit, createContentBatch, initializeContentObjects } from '../src/storage/content-objects.ts';
import { catalogCheckpoint, contentBytes, contentCatalog, contentCatalogPath, contentDigest, contentFixture,
  contentWalBytes } from './content-interoperability-fixture.ts';
import { captureSpace, failure, physicalIo, recordSample, sampleMemory, storageEvidence, summarizeSamples } from './capture-evidence.ts';

const sizes = [128, 512, 4_096, 16_384, 50_176];
type Journal = 'wal' | 'delete';
type Policy = { batchMiB: number; autoPages: number; cacheMiB: number; binary: boolean; fresh?: Journal;
  metadataInTransaction?: true; dedup?: 'precheck' | 'conflict-only' };
const baseline: Policy = { batchMiB: 1, autoPages: 1_000, cacheMiB: 2, binary: false };
const presets = {
  baseline,
  batch4: { ...baseline, batchMiB: 4 },
  batch16: { ...baseline, batchMiB: 16 },
  auto8192: { ...baseline, autoPages: 8_192 },
  batch4auto8192: { ...baseline, batchMiB: 4, autoPages: 8_192 },
  batch16auto8192: { ...baseline, batchMiB: 16, autoPages: 8_192 },
  noauto: { ...baseline, autoPages: 0 },
  cache16: { ...baseline, cacheMiB: 16 },
  binary: { ...baseline, binary: true },
  freshwal: { ...baseline, autoPages: 0, fresh: 'wal' },
  freshdelete: { ...baseline, autoPages: 0, fresh: 'delete' },
  freshwaltx: { ...baseline, autoPages: 0, fresh: 'wal', metadataInTransaction: true },
  freshdeletetx: { ...baseline, autoPages: 0, fresh: 'delete', metadataInTransaction: true },
  dedupprecheck: { ...baseline, batchMiB: 4, autoPages: 8_192, dedup: 'precheck' },
  dedupconflict: { ...baseline, batchMiB: 4, autoPages: 8_192, dedup: 'conflict-only' },
  product: null,
} satisfies Record<string, Policy | null>;
type Preset = keyof typeof presets;
type Key = string | Uint8Array;
type Input = { object: string; binary: Buffer; bytes: Buffer; size: number };
type Meta = { id: number; digest: Key; size: number; kind: number };
type Row = Meta & { rid: number; body: Uint8Array };
const columns = 'id,digest,size,full_kind AS kind';
const metadataSql = `SELECT ${columns} FROM content_objects WHERE digest=?`;
const insertSql = 'INSERT INTO content_objects(digest,size,full_kind,body) VALUES(?,?,?,?) ON CONFLICT(digest) DO NOTHING';
const mib = 1024 * 1024;
const rowWeight = 128;
const elapsed = (start: number) => performance.now() - start;
const emit = (sample: Record<string, unknown>) => console.log(JSON.stringify(sample));
const key = (input: Input, binary: boolean) => binary ? input.binary : input.object;

function requireVirgin(db: Database) {
  assert.equal(db.query('SELECT 1 FROM content_objects LIMIT 1').get(), null, 'catalog must be virgin');
}

function setJournal(db: Database, mode: Journal) {
  const row = db.query<{ journal_mode: string }, []>(`PRAGMA journal_mode=${mode}`).get();
  assert.equal(row?.journal_mode, mode, `failed to switch catalog to ${mode}`);
}

function sqliteSettings(db: Database, expectedJournal: Journal = 'wal') {
  const { journal_mode: journal } = db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()!;
  const { synchronous } = db.query<{ synchronous: number }, []>('PRAGMA synchronous').get()!;
  const { page_size: pageSize } = db.query<{ page_size: number }, []>('PRAGMA page_size').get()!;
  const { wal_autocheckpoint: autoPages } = db.query<{ wal_autocheckpoint: number }, []>('PRAGMA wal_autocheckpoint').get()!;
  const { cache_size: cacheSetting } = db.query<{ cache_size: number }, []>('PRAGMA cache_size').get()!;
  const { version } = db.query<{ version: string }, []>('SELECT sqlite_version() AS version').get()!;
  assert.equal(journal, expectedJournal);
  assert.equal(pageSize, 4_096);
  return { version, journal, synchronous, pageSize, autoPages, cacheSetting };
}

function useBinaryDigest(root: string) {
  using db = contentCatalog(root);
  db.exec('PRAGMA synchronous=FULL');
  requireVirgin(db);
  const { sql } = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE name='content_objects'").get()!;
  // Preserve the product constraints, uniqueness and rowid; change only the digest affinity.
  const binary = sql.replace(/\bdigest TEXT\b/i, 'digest BLOB');
  assert.notEqual(binary, sql, 'unexpected product digest declaration');
  db.transaction(() => db.exec(`DROP TABLE content_objects; ${binary}`)).immediate();
}

function writeSql(root: string, inputs: readonly Input[], policy: Policy) {
  const { batchMiB, autoPages, cacheMiB, binary, fresh, metadataInTransaction = false, dedup } = policy;
  const opened = performance.now();
  const db = contentCatalog(root);
  let closed = false;
  try {
    db.exec(`PRAGMA synchronous=FULL; PRAGMA busy_timeout=0; PRAGMA wal_autocheckpoint=${autoPages}; PRAGMA cache_size=-${cacheMiB * 1_024}`);
    let switchToDeleteMs = 0, switchBackToWalMs = 0, rollbackJournalBytesBeforeCommit = 0;
    if (fresh) {
      // Only a private, initialized catalog is eligible; no other connection is open.
      requireVirgin(db);
      assert.equal(db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode, 'wal');
      assert.equal(contentWalBytes(root), 0);
      if (fresh === 'delete') {
        const tick = performance.now();
        setJournal(db, 'delete');
        db.exec('PRAGMA synchronous=EXTRA');
        switchToDeleteMs = elapsed(tick);
      }
    }
    const settings = sqliteSettings(db, fresh);
    assert.equal(settings.synchronous, fresh === 'delete' ? 3 : 2);
    assert.equal(settings.autoPages, autoPages);
    assert.equal(settings.cacheSetting, -cacheMiB * 1_024);
    const probe = db.query<Meta, [Key]>(metadataSql);
    const insert = db.query<never, [Key, number, number, Buffer]>(insertSql);
    const budget = fresh ? Infinity : batchMiB * mib;
    const started = performance.now();
    let batches = 0, maxWalBytes = 0, walBytesBeforeDrain = 0;
    let metadataMissMs = 0, beginMs = 0, maxBeginMs = 0, insertMs = 0, commitIncludingAutoMs = 0;
    let writeTransactionMs = 0, maxWriteLockHeldMs = 0;
    let dedupLookups = 0, insertAttempts = 0, insertConflicts = 0, inserted = 0;
    const lookup = (item: Input) => {
      dedupLookups++;
      const row = probe.get(key(item, binary));
      if (row && (row.size !== item.size || row.kind !== 1)) throw new Error(`SQL comparison found an invalid winner for ${item.object}`);
      return row;
    };
    const probeMisses = (first: number, last: number) => {
      const tick = performance.now();
      for (let i = first; i < last; i++) {
        if (probe.get(key(inputs[i], binary)) !== null) throw new Error(`unexpected catalog hit at input ${i}`);
      }
      metadataMissMs += elapsed(tick);
    };
    for (let first = 0; first < inputs.length;) {
      let last = first, weight = 0;
      do { weight += inputs[last++].size + rowWeight; }
      while (last < inputs.length && weight + inputs[last].size + rowWeight <= budget);
      if (!metadataInTransaction && !dedup) probeMisses(first, last);
      const begin = performance.now();
      db.exec('BEGIN IMMEDIATE');
      const acquired = performance.now();
      const beginElapsed = acquired - begin;
      beginMs += beginElapsed;
      maxBeginMs = Math.max(maxBeginMs, beginElapsed);
      if (metadataInTransaction) {
        requireVirgin(db);
        probeMisses(first, last);
      }
      let tick = performance.now();
      for (let i = first; i < last; i++) {
        const item = inputs[i];
        if (dedup === 'precheck' && lookup(item)) continue;
        const won = insert.run(key(item, binary), item.size, 1, item.bytes).changes === 1;
        if (!dedup) {
          if (!won) throw new Error(`unexpected conflict at input ${i}`);
          continue;
        }
        insertAttempts++;
        if (won) inserted++;
        else {
          insertConflicts++;
          if (dedup !== 'conflict-only' || !lookup(item)) throw new Error(`unexpected conflict at input ${i}`);
        }
      }
      insertMs += elapsed(tick);
      if (fresh === 'delete') {
        rollbackJournalBytesBeforeCommit = statSync(`${db.filename}-journal`, { throwIfNoEntry: false })?.size ?? 0;
      }
      tick = performance.now();
      db.exec('COMMIT');
      const committed = performance.now();
      commitIncludingAutoMs += committed - tick;
      writeTransactionMs += committed - acquired;
      maxWriteLockHeldMs = Math.max(maxWriteLockHeldMs, committed - acquired);
      walBytesBeforeDrain = contentWalBytes(root);
      maxWalBytes = Math.max(maxWalBytes, walBytesBeforeDrain);
      first = last;
      batches++;
    }
    if (fresh === 'delete') {
      const tick = performance.now();
      db.exec('PRAGMA synchronous=FULL');
      setJournal(db, 'wal');
      switchBackToWalMs = elapsed(tick);
      assert.equal(db.query<{ synchronous: number }, []>('PRAGMA synchronous').get()?.synchronous, 2);
      assert.equal(statSync(`${db.filename}-journal`, { throwIfNoEntry: false }), undefined, 'rollback journal still exists');
      walBytesBeforeDrain = contentWalBytes(root);
      maxWalBytes = Math.max(maxWalBytes, walBytesBeforeDrain);
    }
    const drain = performance.now();
    const checkpoint = catalogCheckpoint(db, 'TRUNCATE');
    const truncateMs = elapsed(drain);
    assert.equal(checkpoint.busy, 0, 'final WAL checkpoint was blocked');
    assert.equal(contentWalBytes(root), 0, 'final WAL was not truncated');
    const close = performance.now();
    db.close();
    closed = true;
    const end = performance.now();
    return { connectionSetupMs: started - opened, settings, batchMiB: fresh ? null : batchMiB, batches, maxWalBytes, walBytesBeforeDrain,
      metadataMissMs, beginMs, maxBeginMs, insertMs, commitIncludingAutoMs, truncateMs, drain: 'explicit-truncate-then-close',
      writeTransactionMs, maxWriteLockHeldMs,
      closeMs: end - close, readyTotalMs: end - opened,
      ...(dedup && { dedup, dedupLookups, insertAttempts, insertConflicts, inserted }), ...(fresh && {
        initialLoadOnly: true, metadataInTransaction, switchToDeleteMs, switchBackToWalMs,
        rollbackJournalBytesBeforeCommit,
      }) };
  } finally { if (!closed) db.close(); }
}

function freshDeleteRollback(preset: 'freshdelete' | 'freshdeletetx') {
  using fixture = contentFixture();
  const { root } = fixture;
  initializeContentObjects(root);
  const file = contentCatalogPath(root);
  const bytes = contentBytes(50_176, 1);
  const digests = Array.from({ length: 128 }, (_, i) => {
    bytes.writeUInt32LE(i, 0);
    return contentDigest(bytes);
  });
  const injected = new Error('injected failure after spill');
  let rowsAttempted = 0, databaseBytesAtSpill = 0, journalBytesAtSpill = 0;
  {
    using db = contentCatalog(root);
    requireVirgin(db);
    setJournal(db, 'delete');
    db.exec('PRAGMA synchronous=EXTRA; PRAGMA cache_size=-2048');
    assert.equal(sqliteSettings(db, 'delete').synchronous, 3);
    const initialBytes = statSync(file).size;
    const insert = db.query<never, [string, number, number, Buffer]>(insertSql);
    try {
      db.transaction(() => {
        if (preset === 'freshdeletetx') {
          requireVirgin(db);
          const probe = db.query<Meta, [string]>(metadataSql);
          for (const digest of digests) assert.equal(probe.get(digest), null);
        }
        for (let i = 0; i < digests.length; i++) {
          bytes.writeUInt32LE(i, 0);
          assert.equal(insert.run(digests[i], bytes.length, 1, bytes).changes, 1);
          rowsAttempted++;
          databaseBytesAtSpill = statSync(file).size;
          if (databaseBytesAtSpill > initialBytes) {
            journalBytesAtSpill = statSync(`${file}-journal`).size;
            assert(journalBytesAtSpill > 0, 'dirty pages spilled without a rollback journal');
            throw injected;
          }
        }
        throw new Error('negative control did not observe a database spill');
      }).immediate();
    } catch (error) {
      if (error !== injected) throw error;
    }
    assert(!db.inTransaction);
    assert.equal(statSync(file).size, initialBytes, 'rollback did not restore the file size');
  }
  using db = new Database(file, { readonly: true, strict: true });
  requireVirgin(db);
  assert.deepEqual(db.query('PRAGMA integrity_check').all(), [{ integrity_check: 'ok' }]);
  return { type: 'negative-control', preset, rowsAttempted, databaseBytesAtSpill, journalBytesAtSpill,
    reopenedRows: 0, integrity: 'ok' };
}

async function writeProduct(root: string, inputs: readonly Input[], expectedBytes: number) {
  let batches = 0, writtenBytes = 0, reusedBytes = 0, maxWalBytes = 0;
  let observedBatchWriteMs = 0, observedQueueMs = 0, maxObservedQueueMs = 0, busyRetries = 0;
  const started = performance.now();
  const batch = createContentBatch(root, undefined, {
    written(bytes) { writtenBytes += bytes; },
    reused(bytes) { reusedBytes += bytes; },
    batch(stats) {
      batches++;
      observedBatchWriteMs += stats.writeMs;
      observedQueueMs += stats.queueMs;
      maxObservedQueueMs = Math.max(maxObservedQueueMs, stats.queueMs);
      busyRetries += stats.busyRetries;
      maxWalBytes = Math.max(maxWalBytes, contentWalBytes(root));
    },
  });
  let walBytesBeforeDrain = 0, closeMs = 0;
  try {
    for (const input of inputs) await batch.stage(input);
    await batch.flush();
    walBytesBeforeDrain = contentWalBytes(root);
  } finally {
    const close = performance.now();
    batch.close();
    closeMs = elapsed(close);
  }
  const productReadyTotalMs = elapsed(started);
  assert.equal(writtenBytes, expectedBytes);
  assert.equal(reusedBytes, 0);
  return { batches, writtenBytes, reusedBytes, observedBatchWriteMs, observedQueueMs, maxObservedQueueMs, busyRetries,
    maxWriteLockHeldMs: null, truncateMs: null,
    productReadyTotalMs, closeMs, maxWalBytes, walBytesBeforeDrain, drain: 'product-last-connection-close' };
}

function verify(root: string, inputs: readonly Input[], policy: Policy | null) {
  using db = new Database(contentCatalogPath(root), { readonly: true, strict: true });
  if (policy) db.exec(`PRAGMA cache_size=-${policy.cacheMiB * 1_024}`);
  const { version: sqliteVersion, pageSize, journal } = sqliteSettings(db);
  const binary = policy?.binary ?? false;
  const hotCount = Math.min(inputs.length, 32);
  const hotKeys = Array.from({ length: hotCount }, (_, i) => key(inputs[Math.floor(i * inputs.length / hotCount)], binary));
  const probe = db.query<Meta, [Key]>(metadataSql);
  let expectedSum = 0;
  for (const digest of hotKeys) {
    const row = probe.get(digest);
    assert(row, 'missing dedup key after reopening');
    expectedSum += row.id;
  }
  let sum = 0;
  const lookupPasses = 128;
  const hot = performance.now();
  for (let n = 0; n < lookupPasses; n++) for (const digest of hotKeys) sum += probe.get(digest)?.id ?? 0;
  const hotDedupMetadataMs = elapsed(hot);
  assert.equal(sum, expectedSum * lookupPasses);
  const started = performance.now();
  let verifiedRows = 0, verifiedBytes = 0;
  for (const row of db.query<Row, []>(`SELECT rowid AS rid,${columns},body FROM content_objects ORDER BY rowid`).iterate()) {
    const input = inputs[verifiedRows++];
    if (!input || row.rid !== verifiedRows || row.id !== row.rid || row.kind !== 1 || row.size !== input.size ||
        !(binary ? row.digest instanceof Uint8Array && input.binary.equals(row.digest) : row.digest === input.object) ||
        !(row.body instanceof Uint8Array && input.bytes.equals(row.body))) throw new Error(`catalog mismatch at rowid ${row.rid}`);
    verifiedBytes += row.body.byteLength;
  }
  assert.equal(verifiedRows, inputs.length);
  assert.deepEqual(db.query('PRAGMA integrity_check').all(), [{ integrity_check: 'ok' }]);
  assert.deepEqual(readdirSync(join(dirname(contentCatalogPath(root)), 'objects')), [], 'unexpected loose objects');
  return { sqliteVersion, pageSize, journal, hotDedupMetadataMs, hotDedupLookups: hotKeys.length * lookupPasses,
    verifiedRows, verifiedBytes, integrity: 'ok', reopenedValidationMs: elapsed(started) };
}

const [countArg = '20000', presetsArg = 'baseline', roundsArg = '1', ...extra] = Bun.argv.slice(2);
const names = Object.keys(presets).join(',');
const usage = `usage: bun tests/sqlite-catalog-benchmark.ts [objects: 5..20000, multiple of 5] [presets: ${names}] [rounds: positive integer]`;
if (countArg === '--help') {
  console.log(usage);
} else {
  const count = Number(countArg), rounds = Number(roundsArg);
  const selected = presetsArg.split(',');
  assert(!extra.length && Number.isSafeInteger(count) && count >= sizes.length && count <= 20_000 && count % sizes.length === 0 &&
    Number.isSafeInteger(rounds) && rounds > 0 && new Set(selected).size === selected.length &&
    selected.every(name => Object.hasOwn(presets, name)), usage);
  const fs = statfsSync(tmpdir());
  assert(process.platform !== 'linux' || ![0x01021994, 0x858458f6].includes(fs.type >>> 0),
    'SQLite needs real disk; set TMPDIR to an existing disk-backed directory');
  const started = performance.now();
  const patterns = sizes.map((size, i) => contentBytes(size, i + 1));
  assert(Math.max(...sizes) <= blobLimit);
  const inputs = Array.from({ length: count }, (_, i): Input => {
    const pattern = patterns[i % sizes.length];
    const bytes = Buffer.allocUnsafeSlow(pattern.length);
    bytes.set(pattern);
    bytes.writeUInt32LE(i, 0);
    const object = contentDigest(bytes);
    return { object, binary: Buffer.from(object, 'hex'), bytes, size: bytes.length };
  });
  assert.equal(new Set(inputs.map(input => input.object)).size, count, 'fixture digests are not unique');
  const inputBytes = inputs.reduce((total, input) => total + input.size, 0);
  emit({ type: 'environment', bun: Bun.version, platform: process.platform, arch: process.arch, osRelease: release(),
    cpu: cpus()[0]?.model, logicalCpus: cpus().length, memoryBytes: totalmem(), filesystemType: fs.type, blockSize: fs.bsize,
    count, sizes, inputBytes, inputPreparationMs: elapsed(started), rounds, presets: selected, rowWeight,
    scope: 'one fresh on-disk catalog and single writer per sample, no OS cache flush; SQL shape only except standalone product sample',
    physicalIo, freshScope: 'fresh* are private virgin loads, not concurrent or deployment modes; all finish in WAL/FULL. writeTransactionMs is successful BEGIN return through COMMIT return, including synchronous commit/checkpoint; only tx variants time metadata misses inside that span.',
    timing: 'SQL ready includes writer open/setup, metadata misses, writes, mode switches when applicable, final TRUNCATE and close; excludes schema and reopen checks. Switch to DELETE is part of connection setup. WAL size sampled after each commit, not active frame count. Product ready includes writer setup/checks/queue and last connection close; observer write time is not split.',
    dedupScope: 'dedup* are scaled SQL-shape controls with about 7 repeated inputs per new key and identical transaction budgets. insertMs includes conflict/precheck lookup and checks only winner metadata. Same-batch memory dedup, verified winner body reads, native acquisition and production confirmation are not timed here; see native-capture-benchmark.ts.' });
  const uniqueLimit = Math.ceil(count / (8 * sizes.length)) * sizes.length;
  const repeated = selected.includes('dedupprecheck') || selected.includes('dedupconflict')
    ? inputs.map((_, index) => inputs[index % uniqueLimit]!) : undefined;
  const summaries = new Map<string, number[]>();
  for (let round = 0; round < rounds; round++) for (let order = 0; order < selected.length; order++) {
    const preset = selected[(order + round) % selected.length] as Preset;
    const policy = presets[preset];
    using fixture = contentFixture();
    const { root } = fixture;
    const diskBefore = captureSpace(root), memory = sampleMemory();
    const dedup = preset === 'dedupprecheck' || preset === 'dedupconflict';
    const source = dedup ? repeated! : inputs;
    const expected = dedup ? inputs.slice(0, uniqueLimit) : inputs;
    const workload = { inputObjects: source.length, uniqueObjects: expected.length,
      sourceBytes: source.reduce((total, item) => total + item.size, 0), newLogicalBytes: expected.reduce((total, item) => total + item.size, 0) };
    const scope = policy ? 'SQL shape micro (pregenerated buffers)' : 'product catalog batch micro (pregenerated buffers)';
    const cache = 'fresh catalog/connection; process and OS caches not cleared';
    const durability = policy?.fresh === 'delete' ? 'private DELETE/EXTRA then WAL/FULL, TRUNCATE and close' :
      policy ? 'WAL/FULL, TRUNCATE and close' : 'production WAL/FULL with batch flush and close';
    let totalMs: number | null = null;
    try {
      const schema = performance.now();
      initializeContentObjects(root);
      if (policy?.binary) useBinaryDigest(root);
      const schemaSetupMs = elapsed(schema);
      const sample = policy ? writeSql(root, source, policy) : await writeProduct(root, inputs, inputBytes);
      totalMs = 'readyTotalMs' in sample ? sample.readyTotalMs + schemaSetupMs : sample.productReadyTotalMs + schemaSetupMs;
      const measuredMemory = memory();
      const fileBytes = statSync(contentCatalogPath(root)).size;
      const walBytesAfterClose = contentWalBytes(root);
      assert.equal(walBytesAfterClose, 0, 'closed catalog retains WAL frames');
      const validation = verify(root, expected, policy);
      recordSample(summaries, preset, totalMs);
      emit({ type: 'sample', valid: true, phase: preset, preset, round: round + 1, order: order + 1, totalMs,
        workload, scope, cache, durability, digestStorage: policy?.binary ? 'blob32' : 'hex64',
        schemaSetupMs, ...sample, fileBytes, walBytesAfterClose, ...validation,
        counters: { memory: measuredMemory, physicalIo, storage: storageEvidence(diskBefore, captureSpace(root), sample.maxWalBytes),
          sourceReadBytes: null, maxLockWaitMs: null } });
    } catch (error) {
      memory();
      emit({ type: 'sample', valid: false, phase: preset, round: round + 1, totalMs, scope, cache, durability, workload,
        failure: failure(error) });
      throw error;
    }
  }
  summarizeSamples(summaries);
  for (const preset of ['freshdelete', 'freshdeletetx'] as const) {
    if (selected.includes(preset)) emit(freshDeleteRollback(preset));
  }
}
