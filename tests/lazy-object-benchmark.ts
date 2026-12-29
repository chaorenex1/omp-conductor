// bun tests/lazy-object-benchmark.ts [quick|20000|production] [rounds=1]
import { Database } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statfsSync,
  statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { cpus, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { runProductionLazyObjectBenchmark } from './lazy-object-production-benchmark.ts';

const batchSize = 1024;
const sizes = [256, 1024, 4096];
const pin = 'refs/heads/retained';
const missingOid = '0'.repeat(40);
const emit = (row: object) => console.log(JSON.stringify({ scenario: 'git-sqlite-prototype', ...row }));
const elapsed = (start: number) => performance.now() - start;
const sha256 = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');
const gitOid = (body: Uint8Array) => createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex');
const pathOf = (id: number) => `d${String(Math.floor(id / 256)).padStart(3, '0')}/f${String(id).padStart(5, '0')}.bin`;

type Git = (args: string[], input?: Buffer | number) => Buffer;
type Source = { directory: string; identity: string; format: 'sha1'; commitId: string };
type Entry = { id: number; path: string; oid: string; size: number; digest: string };
type Strategy = 'eager' | 'deferred';

function bodyOf(id: number, scratch: Buffer) {
  const body = scratch.subarray(0, sizes[id % sizes.length]!);
  body.writeUInt32LE(id, 0);
  let state = id + 1;
  for (let offset = 4; offset < body.length; offset += 4) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    body.writeInt32LE(state, offset);
  }
  return body;
}

function gitAt(cwd: string, env: NodeJS.ProcessEnv, directory?: string): Git {
  return (args, input) => {
    const result = spawnSync('git', [...(directory ? [`--git-dir=${directory}`, `--work-tree=${cwd}`] : []),
      '-c', 'core.autocrlf=false', '-c', 'maintenance.auto=false', ...args], {
      cwd, env, input: typeof input === 'number' ? undefined : input, windowsHide: true,
      stdio: [typeof input === 'number' ? input : 'pipe', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `Git ${args.join(' ')} failed: ${result.stderr.toString('utf8').trim()}`);
    return result.stdout;
  };
}

function directoryIdentity(directory: string) {
  const stat = statSync(directory, { bigint: true, throwIfNoEntry: false });
  if (!stat || !stat.isDirectory()) throw new Error('Missing Git source repository');
  assert(stat.ino !== 0n, 'Cannot establish Git source directory identity');
  return process.platform === 'win32' ? `${stat.dev}:${stat.ino}` : `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function seed(git: Git, fixture: string, count: number) {
  git(['init', '--initial-branch=retained', '--object-format=sha1', '--template=']);
  const stream = join(fixture, 'fast-import');
  const scratch = Buffer.allocUnsafe(sizes.at(-1)!);
  const slab = Buffer.allocUnsafe(1024 * 1024);
  const newline = Buffer.from('\n');
  let used = 0;
  const writer = openSync(stream, 'wx');
  try {
    function flush() {
      for (let offset = 0; offset < used;) offset += writeSync(writer, slab, offset, used - offset);
      used = 0;
    }
    function append(bytes: Buffer) {
      if (used + bytes.length > slab.length) flush();
      used += bytes.copy(slab, used);
    }
    append(Buffer.from(`commit ${pin}\ncommitter Benchmark <bench@example.invalid> 1000000000 +0000\ndata 4\nseed\n`));
    for (let id = 0; id < count; id++) {
      const body = bodyOf(id, scratch);
      append(Buffer.from(`M 100644 inline ${pathOf(id)}\ndata ${body.length}\n`));
      append(body);
      append(newline);
    }
    append(Buffer.from('\ndone\n'));
    flush();
  } finally {
    closeSync(writer);
  }
  const input = openSync(stream, 'r');
  try {
    git(['-c', 'core.fsync=all', 'fast-import', '--quiet', '--done'], input);
  } finally {
    closeSync(input);
    unlinkSync(stream);
  }
  git(['read-tree', '-m', '-u', pin]);
}

function qualify(root: string, git: Git, commitId: string, count: number) {
  const tree = git(['ls-tree', '-rlz', commitId]).toString('ascii').split('\0');
  assert.equal(tree.pop(), '');
  assert.equal(tree.length, count, 'Fixture commit tree size');
  const oids = new Set<string>();
  return tree.map((line, id): Entry => {
    const [, oid, length, path] = /^100644 blob ([0-9a-f]{40}) +([0-9]+)\t(.+)$/.exec(line) ?? [];
    const size = Number(length);
    assert(oid && path === pathOf(id) && size === sizes[id % sizes.length] && !oids.has(oid), 'Unexpected fixture tree entry');
    oids.add(oid);
    // A retained Git blob is eligible only if it matches the independently read working bytes.
    const body = readFileSync(join(root, path));
    assert(body.length === size && gitOid(body) === oid, `Working bytes do not match retained Git blob: ${path}`);
    return { id, path, oid, size, digest: sha256(body) };
  });
}

function open(file: string) {
  const db = new Database(file, { strict: true });
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function saveCatalog(db: Database, source: Source, entries: Entry[]) {
  db.exec(`CREATE TABLE source (directory TEXT NOT NULL, identity TEXT NOT NULL, format TEXT NOT NULL, commitId TEXT NOT NULL);
    CREATE TABLE entries (id INTEGER PRIMARY KEY, path TEXT NOT NULL, oid TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, digest TEXT NOT NULL);
    CREATE TABLE objects (oid TEXT PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID;`);
  const insert = db.query('INSERT INTO entries VALUES (?,?,?,?,?)');
  db.transaction(() => {
    db.query('INSERT INTO source VALUES (?,?,?,?)').run(source.directory, source.identity, source.format, source.commitId);
    for (const entry of entries) insert.run(entry.id, entry.path, entry.oid, entry.size, entry.digest);
  })();
}

function bindSource(db: Database, git: Git, directory: string) {
  const source = db.query<Source, []>('SELECT * FROM source').get();
  assert(source?.format === 'sha1' && source.directory === directory, 'Wrong Git source repository or object format');
  assert.equal(directoryIdentity(directory), source.identity, 'Wrong Git source repository identity');
  assert.equal(git(['rev-parse', '--verify', `${pin}^{commit}`]).toString('ascii').trim(), source.commitId,
    'Wrong Git source retention commit');
  return source;
}

function checkBytes(entry: Entry, body: Uint8Array, label: string) {
  assert(body.length === entry.size && sha256(body) === entry.digest, `${label}: ${entry.path}`);
}

function materializer(db: Database, git: Git, source: Source) {
  const stats = { gitBatches: 0, materializedObjects: 0, materializedBytes: 0, coalescedReads: 0 };
  const insert = db.query('INSERT INTO objects VALUES (?,?)');
  const persist = db.transaction((entries: Entry[], bodies: Buffer[]) => {
    for (const [i, entry] of entries.entries()) insert.run(entry.oid, bodies[i]!);
  });
  function fetch(entries: Entry[]) {
    assert.equal(directoryIdentity(source.directory), source.identity, 'Wrong Git source repository identity');
    stats.gitBatches++;
    const reply = git(['cat-file', '--batch'], Buffer.from(`${entries.map(entry => entry.oid).join('\n')}\n`));
    let offset = 0;
    let bytes = 0;
    const bodies = entries.map(entry => {
      const end = reply.indexOf(10, offset);
      assert(end >= 0, 'Truncated Git batch header');
      const header = reply.toString('ascii', offset, end);
      assert(header !== `${entry.oid} missing`, `Missing Git source blob: ${entry.path}`);
      assert(header === `${entry.oid} blob ${entry.size}` && reply[end + 1 + entry.size] === 10,
        `Wrong Git source blob header or length: ${entry.path}`);
      const body = reply.subarray(end + 1, end + 1 + entry.size);
      checkBytes(entry, body, 'Wrong Git source blob bytes');
      offset = end + 2 + entry.size;
      bytes += body.length;
      return body;
    });
    assert.equal(offset, reply.length, 'Unexpected trailing Git batch bytes');
    persist(entries, bodies);
    stats.materializedObjects += bodies.length;
    stats.materializedBytes += bytes;
    return bodies;
  }
  const find = db.query<Entry & { body: Uint8Array | null }, [number]>(
    'SELECT entries.*, objects.body FROM entries LEFT JOIN objects USING (oid) WHERE entries.id=?');
  type Pending = { entry: Entry; promise: Promise<Uint8Array>; resolve: (body: Uint8Array) => void; reject: (error: unknown) => void };
  // The catalog has one bound source and a unique OID for each id; concurrent reads share one pending fill per id.
  const pending = new Map<number, Pending>();
  function flush() {
    const requests = [...pending.values()];
    pending.clear();
    for (let start = 0; start < requests.length; start += batchSize) {
      const batch = requests.slice(start, start + batchSize);
      try {
        const bodies = fetch(batch.map(request => request.entry));
        for (const [i, request] of batch.entries()) request.resolve(bodies[i]!);
      } catch (error) {
        for (const request of batch) request.reject(error);
      }
    }
  }
  async function read(id: number) {
    const existing = pending.get(id);
    if (existing) {
      stats.coalescedReads++;
      return existing.promise;
    }
    const entry = find.get(id);
    assert(entry, `Unknown retained path id ${id}`);
    if (entry.body) {
      checkBytes(entry, entry.body, 'Wrong cached object bytes');
      return entry.body;
    }
    const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>();
    if (pending.size === 0) queueMicrotask(flush);
    pending.set(id, { entry, promise, resolve, reject });
    return promise;
  }
  return { stats, fetch, read };
}

function counts(db: Database) {
  return db.query<{ objects: number; bytes: number }, []>(
    'SELECT count(*) AS objects, coalesce(sum(length(body)),0) AS bytes FROM objects').get()!;
}

function verifyBytes(id: number, body: Uint8Array, scratch: Buffer) {
  assert(bodyOf(id, scratch).equals(body), `Retained byte mismatch: ${pathOf(id)}`);
}

function verifyCatalog(db: Database, entries: Entry[], expectedObjects: number, expectedBytes: number, scratch: Buffer) {
  let id = 0;
  for (const entry of db.query<Entry, []>('SELECT * FROM entries ORDER BY id').iterate()) {
    assert.deepEqual(entry, entries[id++], 'Prior catalog changed');
  }
  assert.equal(id, entries.length, 'Truncated retained catalog');
  id = 0;
  for (const row of db.query<{ id: number; body: Uint8Array }, []>(
    'SELECT id,body FROM entries JOIN objects USING (oid) ORDER BY id').iterate()) {
    assert.equal(row.id, id++, 'Wrong materialized object population');
    verifyBytes(row.id, row.body, scratch);
  }
  assert.equal(id, expectedObjects);
  assert.deepEqual(counts(db), { objects: expectedObjects, bytes: expectedBytes });
}

async function withMutation<T>(root: string, action: (changedPath: string, changed: Buffer, deletedPath: string) => Promise<T>) {
  const scratch = Buffer.allocUnsafe(sizes.at(-1)!);
  const first = join(root, pathOf(0));
  const second = join(root, pathOf(1));
  const changed = Buffer.from(bodyOf(0, scratch));
  changed[0] ^= 0xff;
  writeFileSync(first, changed);
  try {
    unlinkSync(second);
    return await action(first, changed, second);
  } finally {
    writeFileSync(first, bodyOf(0, scratch));
    writeFileSync(second, bodyOf(1, scratch));
  }
}

async function sample(fixture: string, root: string, git: Git, source: Source, entries: Entry[], qualificationMs: number,
  strategy: Strategy, percent: number, round: number) {
  const file = join(fixture, `${strategy}-${percent}-${round}.db`);
  const demanded = Math.ceil(entries.length * percent / 100);
  const scratch = Buffer.allocUnsafe(sizes.at(-1)!);
  const initialStart = performance.now();
  const initial = (() => {
    using db = open(file);
    saveCatalog(db, source, entries);
    const store = materializer(db, git, bindSource(db, git, source.directory));
    const metadataMs = elapsed(initialStart);
    if (strategy === 'eager') {
      for (let start = 0; start < entries.length; start += batchSize) store.fetch(entries.slice(start, start + batchSize));
    }
    return { metadataMs, readyMs: elapsed(initialStart), stats: store.stats };
  })();
  const closeBeforeMutationMs = elapsed(initialStart) - initial.readyMs;
  const restored = await withMutation(root, async (changedPath, changed, deletedPath) => {
    let closeStart = 0;
    const reopenStart = performance.now();
    const result = await (async () => {
      using db = open(file);
      const retained = bindSource(db, git, source.directory);
      const store = materializer(db, git, retained);
      const reopenMs = elapsed(reopenStart);
      assert.deepEqual(retained, source, 'Prior source changed');
      assert.deepEqual(counts(db), { objects: initial.stats.materializedObjects, bytes: initial.stats.materializedBytes });
      let firstReadMs: number | null = null;
      let remainingDemandMs = 0;
      if (demanded) {
        const start = performance.now();
        const first = await store.read(0);
        firstReadMs = elapsed(start);
        verifyBytes(0, first, scratch);
      }
      for (let id = 1; id < demanded; id += batchSize) {
        const start = performance.now();
        const width = Math.min(batchSize, demanded - id);
        const bodies = await Promise.all(Array.from({ length: width }, (_, i) => store.read(id + i)));
        remainingDemandMs += elapsed(start);
        for (const [i, body] of bodies.entries()) verifyBytes(id + i, body, scratch);
      }
      const result = { reopenMs, firstReadMs, remainingDemandMs, stats: store.stats };
      closeStart = performance.now();
      return result;
    })();
    const closeAfterDemandMs = elapsed(closeStart);
    assert(readFileSync(changedPath).equals(changed), 'Demand altered current working bytes');
    assert.equal(statSync(deletedPath, { throwIfNoEntry: false }), undefined, 'Demand recreated the deleted working file');
    return { ...result, closeAfterDemandMs };
  });
  const expectedObjects = strategy === 'eager' ? entries.length : demanded;
  let expectedBytes = 0;
  for (let id = 0; id < expectedObjects; id++) expectedBytes += entries[id]!.size;
  const { stats: demandStats, ...reopen } = restored;
  const materializedObjects = initial.stats.materializedObjects + demandStats.materializedObjects;
  const materializedBytes = initial.stats.materializedBytes + demandStats.materializedBytes;
  assert.equal(materializedObjects, expectedObjects);
  assert.equal(materializedBytes, expectedBytes);
  {
    using db = open(file);
    verifyCatalog(db, entries, expectedObjects, expectedBytes, scratch);
  }
  rmSync(file);
  const demandMs = (restored.firstReadMs ?? 0) + restored.remainingDemandMs;
  const totalMs = initial.readyMs + closeBeforeMutationMs + restored.reopenMs + demandMs + restored.closeAfterDemandMs;
  emit({ type: 'sample', entries: entries.length, strategy, percent, round, demanded, materializedObjects, materializedBytes,
    metadataMs: initial.metadataMs, readyMs: initial.readyMs, closeBeforeMutationMs, ...reopen,
    materializedDuringReadyBytes: initial.stats.materializedBytes, materializedDuringDemandBytes: demandStats.materializedBytes,
    gitBatchesDuringReady: initial.stats.gitBatches, gitBatchesDuringDemand: demandStats.gitBatches,
    demandMs, totalMs, totalWithQualificationMs: totalMs + qualificationMs });
}

async function controls(fixture: string, root: string, git: Git, source: Source, entries: Entry[]) {
  const file = join(fixture, 'controls.db');
  await withMutation(root, async (changedPath, changed, deletedPath) => {
    assert.throws(() => qualify(root, git, source.commitId, entries.length), /Working bytes do not match retained Git blob/);
    {
      using db = open(file);
      saveCatalog(db, source, entries);
    }
    using db = open(file);
    const displaced = join(fixture, 'displaced-git');
    renameSync(source.directory, displaced);
    try {
      assert.throws(() => bindSource(db, git, source.directory), /Missing Git source repository/);
      mkdirSync(source.directory);
      try {
        assert.throws(() => bindSource(db, git, source.directory), /Wrong Git source repository identity/);
      } finally {
        rmSync(source.directory, { recursive: true });
      }
    } finally {
      renameSync(displaced, source.directory);
    }
    const store = materializer(db, git, bindSource(db, git, source.directory));
    const setOid = db.query('UPDATE entries SET oid=? WHERE id=?');
    async function rejectBatch(error: RegExp) {
      const outcomes = await Promise.allSettled([store.read(1), store.read(0)]);
      for (const outcome of outcomes) {
        assert.equal(outcome.status, 'rejected', 'Faulted Git batch returned bytes');
        if (outcome.status === 'rejected') assert.match(String(outcome.reason), error);
      }
      assert.deepEqual(counts(db), { objects: 0, bytes: 0 }, 'Faulted Git batch partially installed objects');
    }
    setOid.run(missingOid, 0);
    await rejectBatch(/Missing Git source blob/);
    const alternate = entries[sizes.length]!;
    setOid.run(entries[0]!.oid, alternate.id);
    setOid.run(alternate.oid, 0);
    await rejectBatch(/Wrong Git source blob bytes/);
    setOid.run(missingOid, 0);
    setOid.run(alternate.oid, alternate.id);
    setOid.run(entries[0]!.oid, 0);
    const before = store.stats.gitBatches;
    const [first, duplicate] = await Promise.all([store.read(0), store.read(0)]);
    const scratch = Buffer.allocUnsafe(sizes.at(-1)!);
    verifyBytes(0, first!, scratch);
    verifyBytes(0, duplicate!, scratch);
    assert.equal(store.stats.gitBatches - before, 1, 'Concurrent reads did not share one Git fetch');
    assert.equal(store.stats.coalescedReads, 1);
    verifyCatalog(db, entries, 1, entries[0]!.size, scratch);
    assert(readFileSync(changedPath).equals(changed), 'Source failure altered current working bytes');
    assert.equal(statSync(deletedPath, { throwIfNoEntry: false }), undefined);
  });
  emit({ type: 'correctness', entries: entries.length, mismatchedWorktreeRejected: true, missingRepositoryRejected: true,
    wrongRepositoryRejected: true, missingBlobRejected: true, wrongBlobRejected: true, noPartialBatchInstall: true,
    concurrentReaders: 2, concurrentGitBatches: 1, worktreeFallback: false });
}

async function prototype(scale: 'quick' | '20000', rounds: number) {
  const count = scale === 'quick' ? 256 : 20000;
  const fixture = mkdtempSync(join(tmpdir(), 'conductor-lazy-object-'));
  try {
    const root = join(fixture, 'worktree');
    mkdirSync(root);
    const config = join(fixture, 'gitconfig');
    writeFileSync(config, '');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
      GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' });
    const seedStart = performance.now();
    seed(gitAt(root, env), fixture, count);
    const seedMs = elapsed(seedStart);
    const directory = realpathSync(join(root, '.git'));
    const git = gitAt(root, env, directory);
    assert.equal(git(['rev-parse', '--show-object-format']).toString('ascii').trim(), 'sha1');
    const source: Source = { directory, identity: directoryIdentity(directory), format: 'sha1',
      commitId: git(['rev-parse', '--verify', `${pin}^{commit}`]).toString('ascii').trim() };
    const qualificationStart = performance.now();
    const entries = qualify(root, git, source.commitId, count);
    const qualificationMs = elapsed(qualificationStart);
    const index = git(['ls-files', '--stage', '-z']);
    const settings = (() => {
      using db = open(join(fixture, 'settings.db'));
      return { version: db.query('SELECT sqlite_version() AS version').get(), journal: db.query('PRAGMA journal_mode').get(),
        synchronous: db.query('PRAGMA synchronous').get(), automaticCheckpoint: db.query('PRAGMA wal_autocheckpoint').get() };
    })();
    assert.deepEqual(settings.journal, { journal_mode: 'wal' });
    assert.deepEqual(settings.synchronous, { synchronous: 2 });
    const fs = statfsSync(fixture);
    const cores = cpus();
    emit({ type: 'environment', bun: Bun.version, git: git(['--version']).toString('ascii').trim(), sqlite: settings,
      platform: process.platform, architecture: process.arch, osRelease: release(), cpu: cores[0]?.model, logicalCpus: cores.length,
      memoryBytes: totalmem(), fileSystemType: fs.type, blockSize: fs.bsize, scale, entries: count, realFixtureFiles: count, rounds,
      batchSize, fixtureBlobSizes: sizes, retainedCommit: source.commitId, objectFormat: source.format, seedMs, qualificationMs,
      qualifiedBytes: entries.reduce((total, entry) => total + entry.size, 0),
      boundary: 'Temporary checkout, retained Git commit and SQLite payloads only. No product CAS, mount, filters or crash injection.',
      cache: 'New SQLite connection on reopen, OS cache not cleared. Checkout and byte qualification run once before measurement.',
      demand: 'Deterministic prefix rounded up; first file overwritten and second deleted after initial close, before reopening.',
      accounting: 'Materialized bytes are verified BLOB payload bytes committed to SQLite, not WAL or physical I/O. Totals include both closes but exclude mutation, fixture setup and untimed correctness checks; totalWithQualificationMs adds the shared working-byte proof.' });
    for (let round = 1; round <= rounds; round++) {
      const strategies: Strategy[] = round % 2 ? ['eager', 'deferred'] : ['deferred', 'eager'];
      for (const percent of [0, 1, 100]) for (const strategy of strategies) {
        await sample(fixture, root, git, source, entries, qualificationMs, strategy, percent, round);
      }
    }
    await controls(fixture, root, git, source, entries);
    assert.equal(git(['rev-parse', '--verify', 'HEAD']).toString('ascii').trim(), source.commitId, 'Fixture HEAD changed');
    assert(git(['ls-files', '--stage', '-z']).equals(index), 'Fixture Git index entries changed');
    assert.equal(git(['diff', '--no-ext-diff', '--name-only', source.commitId]).length, 0, 'Fixture worktree was not restored');
    emit({ type: 'fixture-restoration', entries: count, headUnchanged: true, indexEntriesUnchanged: true, worktreeRestored: true });
  } finally {
    rmSync(fixture, { recursive: true, force: true, maxRetries: 3 });
  }
}

const [, , scale = 'quick', repetitions = '1'] = process.argv;
assert(process.argv.length <= 4 && (scale === 'quick' || scale === '20000' || scale === 'production') && /^([1-9]|10)$/.test(repetitions),
  'Usage: bun tests/lazy-object-benchmark.ts [quick|20000|production] [rounds=1..10]');
if (scale === 'production') await runProductionLazyObjectBenchmark(Number(repetitions));
else await prototype(scale, Number(repetitions));
