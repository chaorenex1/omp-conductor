import { Database } from 'bun:sqlite';
import { expect, spyOn, test } from 'bun:test';
import { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync,
  realpathSync, renameSync, rmSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { nativeCaptureBatchSize, withNativeCollector, type NativeCaptureStats, type NativeCollector,
  type NativeResult } from '../src/baseline/native-collector.ts';
import { blobLimit, checkpointContentObjects, initializeContentObjects, listContentObjects, readContent, writeContent } from '../src/storage/content-objects.ts';
import { openControlDb } from '../src/storage/control-db.ts';
import { projectCatalogId } from '../src/storage/object-schema.ts';
import { within } from './discovery-fixture.ts';
import { rejectedOperation } from './p2-recovery-fixture.ts';
import { hashFile, MiB, writeImage } from './scan-background-fixture.ts';

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function fixture(run: (root: string, objects: string, catalog: string) => Promise<void>) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omp-native-capture-')));
  const control = join(root, '.omp', 'conductor');
  try {
    initializeContentObjects(root);
    await run(root, join(control, 'objects'), join(control, 'objects.db'));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function value<T>(result: NativeResult<T>): T {
  if (!result.ok) throw new Error(`${result.path}: ${result.code}: ${result.message}`);
  return result.value;
}

function statFields(path: string) {
  const stat = lstatSync(path, { bigint: true });
  return {
    identity: process.platform === 'win32' ? `${stat.dev}:${stat.ino}` : `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
    version: `${stat.mtimeNs}:${stat.ctimeNs}`,
    size: stat.isDirectory() ? 0 : Number(stat.size),
    mode: stat.isDirectory() ? 0o040000 : stat.mode & 0o111n && process.platform !== 'win32' ? 0o100755 : 0o100644,
  };
}

test('native directory pages preserve all names and Bun bigint identities across parallel acquisition', () => fixture(async root => {
  const dir = join(root, 'wide');
  mkdirSync(dir);
  const names = Array.from({ length: nativeCaptureBatchSize + 17 }, (_, i) => `文-${i}.txt`);
  for (const name of names) writeFileSync(join(dir, name), name);
  await withNativeCollector(root, { readers: 8 }, async collector => {
    const listing = value((await collector.list([{ path: 'wide' }]))[0]!);
    expect(listing.stamp).toMatchObject(statFields(dir));
    expect(listing.nested).toBeFalse();
    expect(listing.entries.map(entry => entry.name).sort()).toEqual(names.sort());
    const targets = listing.entries.map(({ name, stamp }) => {
      expect(stamp).toMatchObject(statFields(join(dir, name)));
      return { path: `wide/${name}`, ...stamp };
    });
    const oversized = await rejectedOperation(collector.read(targets));
    expect(oversized).toBeInstanceOf(RangeError);
    const replies = (await Promise.all([
      collector.read(targets.slice(0, nativeCaptureBatchSize - 20)),
      collector.read(targets.slice(nativeCaptureBatchSize - 20)),
    ])).flat();
    expect(replies.map(reply => reply.path)).toEqual(targets.map(target => target.path));
    for (const reply of replies) {
      const acquired = value(reply);
      const disk = join(root, reply.path), bytes = readFileSync(disk);
      expect(acquired).toMatchObject({ ...statFields(disk), object: digest(bytes) });
      expect(readContent(root, acquired.object, acquired.size)).toEqual(bytes);
    }
  });
}), 10_000);

test('native acquisition rejects stale file and ancestor bindings, nested Git, and portable escapes', () => fixture(async root => {
  const file = join(root, 'same.txt');
  const fixed = 1_700_000_000;
  writeFileSync(file, 'first');
  utimesSync(file, fixed, fixed);
  mkdirSync(join(root, 'ancestor'));
  writeFileSync(join(root, 'ancestor', 'payload'), 'retired ancestor');
  mkdirSync(join(root, 'nested'));
  writeFileSync(join(root, 'nested', '.git'), 'gitdir: elsewhere\n');
  writeFileSync(join(root, 'nested', 'private.txt'), 'nested only');
  await withNativeCollector(root, { readers: 1 }, async collector => {
    const listed = (await collector.list([{ path: '' }, { path: 'ancestor' }, { path: 'nested' }])).map(value);
    const old = listed[0]!.entries.find(entry => entry.name === 'same.txt')!.stamp;
    const moved = listed[1]!.entries.find(entry => entry.name === 'payload')!.stamp;
    expect(listed[2]).toMatchObject({ nested: true, entries: [] });
    writeFileSync(file, 'other');
    utimesSync(file, fixed, fixed);
    const fresh = statFields(file);
    expect(fresh.identity).toBe(old.identity);
    expect(fresh.version.split(':')[0]).toBe(old.version.split(':')[0]);
    expect(fresh.version).not.toBe(old.version);
    renameSync(join(root, 'ancestor'), join(root, 'retired'));
    mkdirSync(join(root, 'ancestor'));
    writeFileSync(join(root, 'ancestor', 'payload'), 'replacement');
    const errors = await collector.read([{ path: 'same.txt', ...old }, { path: 'ancestor/payload', ...moved },
      { path: 'nested/private.txt' }, { path: '../same.txt' }, { path: '.omp/conductor/objects.db' }]);
    expect(errors).toMatchObject([
      { ok: false, code: 'UNSTABLE' }, { ok: false, code: 'UNSTABLE' },
      { ok: false, code: 'NOT_DIRECTORY' }, { ok: false, code: 'CAPTURE_PATH' }, { ok: false, code: 'CAPTURE_PATH' },
    ]);
    expect(listContentObjects(root)).toEqual([]);
    const next = value((await collector.read([{ path: 'same.txt', ...fresh }]))[0]!);
    expect(readContent(root, next.object).toString()).toBe('other');
  });
}));

test.skipIf(process.platform !== 'win32')('an open Windows writer cannot provide native write-exclusion proof', () => fixture(async root => {
  const path = join(root, 'held.txt');
  writeFileSync(path, 'stable bytes while the writable handle is idle');
  await withNativeCollector(root, {}, async collector => {
    const held = openSync(path, 'r+');
    try {
      const captured = value((await collector.read([{ path: 'held.txt' }]))[0]!);
      expect(captured).toMatchObject({ ...statFields(path), writeExcluded: false });
      expect(readContent(root, captured.object).equals(readFileSync(path))).toBeTrue();
    } finally { closeSync(held); }
  });
}));

test('native reads bound concurrent payload and stream memory while reporting durable deduplicated bytes', () => fixture(async (root, objects) => {
  const sizes = [0, 4097, blobLimit, blobLimit + 1, 9 * MiB + 17, 10 * MiB + 3];
  const paths = sizes.map((_, i) => `file-${i}`);
  for (const [i, path] of paths.entries()) writeImage(root, path, sizes[i]!, i);
  const duplicates = Array.from({ length: 44 }, (_, i) => `duplicate-${i}`);
  const repeated = readFileSync(join(root, paths[2]!));
  for (const path of duplicates) writeFileSync(join(root, path), repeated);
  const expected = await Promise.all(paths.map(path => hashFile(join(root, path))));
  let sampled = 0, chunks = 0, stats: NativeCaptureStats | undefined;
  await withNativeCollector(root, { readers: 8, onReadBytes(bytes) { sampled += bytes; chunks++; }, onStats(done) { stats = done; } }, async collector => {
    const replies = (await collector.read([...paths, ...duplicates].map(path => ({ path })))).map(value);
    for (const [i, path] of paths.entries()) {
      const object = expected[i]!, size = sizes[i]!;
      expect(replies[i]).toMatchObject({ object, size, reusedPrior: false });
      if (size > blobLimit) expect(await hashFile(join(objects, object))).toBe(object);
      else expect(readContent(root, object).equals(readFileSync(join(root, path)))).toBeTrue();
    }
    expect(replies.slice(paths.length).every(reply => reply.object === expected[2])).toBeTrue();
    expect(listContentObjects(root).map(row => row.digest).sort()).toEqual(expected.slice().sort());
  });
  expect(sampled).toBe(sizes.reduce((total, size) => total + size, duplicates.length * blobLimit));
  expect(chunks).toBeGreaterThan(paths.length + duplicates.length);
  expect(stats).toMatchObject({ peakStreams: 1, objectsWritten: paths.length, objectsReused: duplicates.length });
  expect(stats!.peakPayloadBytes).toBeGreaterThanOrEqual(blobLimit);
  expect(stats!.peakPayloadBytes).toBeLessThanOrEqual(8 * MiB);
  expect(stats!.peakPendingEntries).toBeGreaterThan(1);
  expect(stats!.peakPendingEntries).toBeLessThanOrEqual(nativeCaptureBatchSize);
  expect(readdirSync(objects).sort()).toEqual(expected.slice(3).sort());
}), 12_000);

test('native catalog conflicts reject wrong lengths and corrupt or missing committed winners without repairing them', () => fixture(async (root, objects, catalog) => {
  const small = Buffer.from('catalog size must match'), blob = Buffer.from('catalog bytes must match');
  const files = ['wrong-size', 'corrupt-blob', 'corrupt-loose', 'missing-loose'];
  const contents = [small, blob, Buffer.alloc(blobLimit + 13, 61), Buffer.alloc(blobLimit + 31, 62)];
  const keys = contents.map(bytes => writeContent(root, bytes));
  for (const [i, path] of files.entries()) writeFileSync(join(root, path), contents[i]!);
  using db = new Database(catalog, { readwrite: true });
  db.run('UPDATE content_objects SET size=?,body=? WHERE digest=?', [small.length + 1, Buffer.alloc(small.length + 1), keys[0]!]);
  const falseBody = Buffer.alloc(blob.length, 8);
  db.run('UPDATE content_objects SET body=? WHERE digest=?', [falseBody, keys[1]!]);
  const corrupt = Buffer.alloc(contents[2]!.length, 7);
  writeFileSync(join(objects, keys[2]!), corrupt);
  rmSync(join(objects, keys[3]!));
  const missing = process.platform === 'win32' ? 'native capture loose object' : 'workspace data';
  const causes = [/unexpected.*size/i, /BLOB winner.*incorrect digest/i, /loose winner.*incorrect digest/i,
    new RegExp(`missing ${missing}: ${keys[3]}\\b`, 'i')];
  await withNativeCollector(root, {}, async collector => {
    for (const [i, path] of files.entries()) {
      const [result] = await collector.read([{ path }]);
      expect(result).toMatchObject({ path, ok: false, code: 'WORKSPACE_OBJECT_STORE', message: expect.stringMatching(causes[i]!) });
    }
  });
  expect(db.query('SELECT size FROM content_objects WHERE digest=?').get(keys[0]!)).toEqual({ size: small.length + 1 });
  expect(() => readContent(root, keys[1]!)).toThrow(/corrupt.*digest/i);
  expect(readFileSync(join(objects, keys[2]!)).equals(corrupt)).toBeTrue();
  expect(existsSync(join(objects, keys[3]!))).toBeFalse();
}));

test('a concurrent delta wins native capture and is independently verified on capture and prior replay', () => fixture(async (root, objects, catalog) => {
  const path = 'content', size = 2 * MiB;
  const base = Buffer.alloc(size + 1, 71);
  const baseDigest = writeContent(root, base);
  const sampledBytes = base.subarray(0, size);
  const object = digest(sampledBytes);
  writeFileSync(join(root, path), sampledBytes);

  const seal = digest(Buffer.from(`D1\n${[object, size, 0, baseDigest, base.length, size, '', '', ''].join('\n')}\n`, 'ascii'));
  const sampled = Promise.withResolvers<void>();
  let bytesRead = 0, stats: NativeCaptureStats | undefined;
  using holder = new Database(catalog, { readwrite: true });
  await withNativeCollector(root, { readers: 1, onStats(counters) { stats = counters; }, onReadBytes(bytes) {
    bytesRead += bytes;
    if (bytesRead === size) sampled.resolve();
  } }, async collector => {
    holder.exec('BEGIN IMMEDIATE');
    let locked = true;
    const capture = collector.read([{ path }]);
    void capture.catch(() => {});
    try {
      await within(sampled.promise, 'native capture to sample the target while its catalog write is blocked');
      holder.run(`INSERT INTO content_deltas(digest,size,version,base_kind,base_digest,base_size,visible,git_pin,git_commit,git_oid,ranges,seal)
        VALUES(?,?,1,0,?,?,?,'','','',zeroblob(0),?)`, [object, size, baseDigest, base.length, size, seal]);
      holder.exec('COMMIT');
      locked = false;
    } finally {
      if (locked) holder.exec('ROLLBACK');
    }
    expect(value((await capture)[0]!)).toMatchObject({ object, size, reusedPrior: false });
    const prior = { path, existing: { object, size } };
    expect(value((await collector.read([prior]))[0]!)).toMatchObject({ object, size, reusedPrior: true });
    expect(existsSync(join(objects, object))).toBeFalse();

    // The real image still supplies the exact target. Damaging even the base
    // byte outside the visible prefix must make both acquisition paths fail.
    base[size] = 72;
    writeFileSync(join(objects, baseDigest), base);
    const damaged = await collector.read([{ path }, prior]);
    for (const result of damaged) expect(result).toMatchObject({ path, ok: false, code: 'WORKSPACE_OBJECT_STORE' });
    expect(readFileSync(join(root, path)).equals(sampledBytes)).toBeTrue();
    expect(holder.query('SELECT seal FROM content_deltas WHERE digest=?').get(object)).toEqual({ seal });

    // A lost prior cannot silently become a captured full object or a successful receipt.
    holder.run('DELETE FROM content_deltas WHERE digest=?', [object]);
    expect((await collector.read([prior]))[0]).toMatchObject({
      path, ok: false, code: 'WORKSPACE_OBJECT_STORE', message: expect.stringMatching(/missing.*catalog entry/i),
    });
  });
  expect(stats).toMatchObject({ objectsReused: 2, bytesReused: 2 * size, objectsWritten: 0, bytesVerifiedInCas: 3 * size });
  expect(holder.query('SELECT digest FROM content_objects WHERE digest=?').get(object)).toBeNull();
  expect(holder.query('SELECT seal FROM content_deltas WHERE digest=?').get(object)).toBeNull();
  expect(existsSync(join(objects, object))).toBeFalse();
}), 10_000);

test('a managed capture refuses a standalone catalog, including when custody changes after spawn', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omp-native-capture-ownership-')));
  try {
    const control = openControlDb(root, () => {});
    control.db.close();
    initializeContentObjects(root);
    using holder = new Database(join(root, '.omp', 'conductor', 'objects.db'), { readwrite: true });
    writeFileSync(join(root, 'new-image'), 'must not install in a standalone catalog');
    const capture = (collector: NativeCollector) => collector.read([{ path: 'new-image' }]);

    holder.exec('PRAGMA application_id=0');
    const mismatch = await rejectedOperation(withNativeCollector(root, {}, capture));
    expect(mismatch).toMatchObject({ message: expect.stringMatching(/state\.db and objects\.db ownership mismatch/i) });

    holder.exec(`PRAGMA application_id=${projectCatalogId}`);
    const switched = await rejectedOperation(withNativeCollector(root, {
      onSpawn() { holder.exec('PRAGMA application_id=0'); },
    }, capture));
    expect(switched).toMatchObject({ message: expect.stringMatching(/catalog does not match its project ownership/i) });
    expect(holder.query('SELECT digest FROM content_objects').all()).toEqual([]);
    expect(readdirSync(join(root, '.omp', 'conductor', 'objects'))).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 10_000);

test('native capture verifies an installed loose orphan before registering it', () => fixture(async (root, objects) => {
  const paths = ['valid-orphan', 'invalid-orphan'];
  const bytes = [Buffer.alloc(blobLimit + 17, 45), Buffer.alloc(blobLimit + 17, 46)];
  const keys = bytes.map(digest);
  for (const [index, path] of paths.entries()) writeFileSync(join(root, path), bytes[index]!);
  for (const key of keys) writeFileSync(join(objects, key), bytes[0]!);
  const existing = lstatSync(join(objects, keys[0]!), { bigint: true });
  await withNativeCollector(root, {}, async collector => {
    const recovered = value((await collector.read([{ path: paths[0]! }]))[0]!);
    expect(recovered.object).toBe(keys[0]!);
    expect(readContent(root, recovered.object).equals(bytes[0]!)).toBeTrue();
    const [damaged] = await collector.read([{ path: paths[1]! }]);
    expect(damaged).toMatchObject({ ok: false, code: 'WORKSPACE_OBJECT_STORE',
      message: expect.stringMatching(/loose winner.*incorrect digest/i) });
  });
  expect(lstatSync(join(objects, keys[0]!), { bigint: true }).ino).toBe(existing.ino);
  expect(readFileSync(join(objects, keys[1]!)).equals(bytes[0]!)).toBeTrue();
  expect(() => readContent(root, keys[1]!)).toThrow(/missing.*catalog entry/i);
}));

test('two native writers can concur on the same installed loose orphan without replacing it', () => fixture(async (root, objects, catalog) => {
  const name = 'shared-stream', bytes = Buffer.alloc(2 * MiB, 74);
  const object = digest(bytes), orphan = join(objects, object);
  writeFileSync(join(root, name), bytes);
  writeFileSync(orphan, bytes);
  const installed = lstatSync(orphan, { bigint: true });
  const start = Promise.withResolvers<void>(), sampled = Promise.withResolvers<void>();
  const abort = new AbortController();
  let ready = 0, read = 0, locked = false;
  function contender() {
    let complete = false;
    return withNativeCollector(root, { signal: abort.signal, onReadBytes() {
      if (!complete) {
        complete = true;
        if (++read === 2) sampled.resolve();
      }
    } }, async collector => {
      if (++ready === 2) {
        holder.exec('BEGIN IMMEDIATE');
        locked = true;
        start.resolve();
      }
      await start.promise;
      return (await collector.read([{ path: name }]))[0]!;
    });
  }
  using holder = new Database(catalog, { readwrite: true });
  const writers = [contender(), contender()];
  const pending = Promise.all(writers);
  void pending.catch(() => {});
  try {
    await within(sampled.promise, 'both collectors reached the loose-object stream');
  } catch (error) {
    abort.abort(error);
    start.resolve();
    if (locked) {
      holder.exec('ROLLBACK');
      locked = false;
    }
    await Promise.allSettled(writers);
    throw error;
  } finally { if (locked) holder.exec('ROLLBACK'); }
  for (const receipt of await pending) expect(value(receipt).object).toBe(object);
  expect(listContentObjects(root)).toMatchObject([{ digest: object, kind: 'loose', size: bytes.length }]);
  expect(lstatSync(orphan, { bigint: true }).ino).toBe(installed.ino);
  expect(await hashFile(orphan)).toBe(object);
}), 12_000);

test('native lookup and insert both refuse catalog row IDs outside the exact integer range', () => fixture(async (root, _objects, catalog) => {
  const existing = Buffer.from('same bytes behind an unrepresentable row ID');
  const fresh = Buffer.from('new bytes whose automatically assigned row ID would overflow');
  const object = digest(existing), newObject = digest(fresh);
  writeFileSync(join(root, 'conflict'), existing);
  writeFileSync(join(root, 'insert'), fresh);
  using db = new Database(catalog, { readwrite: true });
  db.run('INSERT INTO content_objects(id,digest,size,full_kind,body) VALUES(9007199254740992,?,?,1,?)',
    [object, existing.length, existing]);
  await withNativeCollector(root, {}, async collector => {
    for (const [path, cause] of [['conflict', /unexpected type or size/i], ['insert', /unsafe object row ID/i]] as const) {
      const [reply] = await collector.read([{ path }]);
      expect(reply).toMatchObject({ path, ok: false, code: 'WORKSPACE_OBJECT_STORE', message: expect.stringMatching(cause) });
    }
  });
  expect(db.query('SELECT digest,CAST(id AS TEXT) AS id FROM content_objects').all()).toEqual([{ digest: object, id: '9007199254740992' }]);
  expect(() => readContent(root, newObject)).toThrow(/missing.*catalog entry/i);
}));

test('cancelling a native stream blocked from commit releases its spool and permits a verified retry', () => fixture(async (root, objects, catalog) => {
  const name = 'continuous-stream', bytes = 9 * MiB + 113;
  const expected = writeImage(root, name, bytes, 6);
  const abort = new AbortController();
  const reason = new DOMException('Stop while native stream cannot publish', 'AbortError');
  using holder = new Database(catalog, { readwrite: true });
  let sampled = 0, pid = 0, forced = false;
  const kill = ChildProcess.prototype.kill;
  const reaper = spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (this: ChildProcess, signal) {
    if (this.pid === pid) forced = true;
    return kill.call(this, signal);
  });
  try {
    const failure = await rejectedOperation(withNativeCollector(root, { signal: abort.signal, onSpawn(owner) { pid = owner.pid; },
      onReadBytes(count) {
        sampled += count;
        abort.abort(reason);
      } }, async collector => {
      holder.exec('BEGIN IMMEDIATE');
      await collector.read([{ path: name }, { path: name }]);
    }));
    holder.exec('ROLLBACK');
    expect(failure).toBe(reason);
  } finally { reaper.mockRestore(); }
  expect(pid).toBeGreaterThan(0);
  expect(forced).toBeFalse();
  expect(sampled).toBeGreaterThan(0);
  expect(sampled).toBeLessThan(bytes);
  expect(readdirSync(objects)).toEqual([]);
  expect(listContentObjects(root)).toEqual([]);
  await withNativeCollector(root, {}, async collector => {
    expect(value((await collector.read([{ path: name }]))[0]!)).toMatchObject(expected);
  });
  expect(await hashFile(join(objects, expected.object))).toBe(expected.object);
  expect(readdirSync(objects)).toEqual([expected.object]);
}), 10_000);

test.skipIf(process.platform !== 'linux')('same-length tampering after native stream sealing cannot publish corrupt CAS bytes',
  () => fixture(async (root, objects, catalog) => {
    const name = 'sealed-stream', size = 2 * MiB;
    const expected = writeImage(root, name, size, 3);
    const operation = crypto.randomUUID(), spool = join(objects, `.tmp-${operation}`), stream = join(spool, 'stream');
    const read = Promise.withResolvers<void>();
    let pid = 0, sampled = 0;
    using holder = new Database(catalog, { readwrite: true });
    await withNativeCollector(root, { readers: 1, operation, onSpawn(owner) { pid = owner.pid; }, onReadBytes(bytes) {
      sampled += bytes;
      if (sampled === size) read.resolve();
    } }, async collector => {
      holder.exec('BEGIN IMMEDIATE');
      const pending = collector.read([{ path: name }]);
      void pending.catch(() => {});
      try {
        await within(read.promise, 'complete bounded native stream read');
        // The native writer seals before attempting BEGIN IMMEDIATE. Its kernel sleep proves it reached SQLite busy backoff.
        const tasks = `/proc/${pid}/task`, limit = AbortSignal.timeout(2500);
        while (!readdirSync(tasks).some(tid => /nanosleep/.test(readFileSync(`${tasks}/${tid}/wchan`, 'utf8')))) {
          if (limit.aborted) throw new Error('Native writer did not enter observable SQLite busy backoff while its write lock was held.');
          await yieldTurn();
        }
        const info = lstatSync(stream, { bigint: true });
        expect(readFileSync(join(spool, 'ownership'), 'utf8')).toBe(`${info.dev}:${info.ino}\n`);
        expect(info.size).toBe(BigInt(size));
        const fd = openSync(stream, 'r+');
        try {
          const byte = Buffer.alloc(1);
          expect(readSync(fd, byte, 0, 1, 0)).toBe(1);
          byte[0] = byte[0]! ^ 0xff;
          expect(writeSync(fd, byte, 0, 1, 0)).toBe(1);
        } finally { closeSync(fd); }
      } finally { holder.exec('ROLLBACK'); }
      expect((await pending)[0]).toMatchObject({ ok: false, code: 'WORKSPACE_OBJECT_STORE',
        message: expect.stringMatching(/spool changed after sealing/i) });
    });
    expect(listContentObjects(root)).toEqual([]);
    expect(readdirSync(objects)).toEqual([]);
    expect(await hashFile(join(root, name))).toBe(expected.object);
  }), 10_000);

test('an active native writer retries SQLite contention and drains passively with an older reader', () => fixture(async (root, _objects, catalog) => {
  const prior = writeContent(root, Buffer.from('old snapshot'));
  const bytes = Buffer.alloc(blobLimit, 19), object = digest(bytes);
  writeFileSync(join(root, 'new'), bytes);
  using reader = new Database(catalog, { readonly: true });
  using holder = new Database(catalog, { readwrite: true });
  reader.exec('BEGIN');
  expect(reader.query('SELECT digest FROM content_objects').all()).toEqual([{ digest: prior }]);
  let stats: NativeCaptureStats | undefined;
  await withNativeCollector(root, { onStats(done) { stats = done; } }, async collector => {
    holder.exec('BEGIN IMMEDIATE');
    const capture = collector.read([{ path: 'new' }]);
    // The independent native process has a real SQLite backoff and exposes retry counts only on close.
    const release = setTimeout(() => holder.exec('ROLLBACK'), 250);
    try { expect(value((await capture)[0]!)).toMatchObject({ object }); }
    finally { clearTimeout(release); }
  });
  expect(stats!.busyRetries).toBeGreaterThan(0);
  expect(stats!.blockedFrames).toBeGreaterThan(0);
  expect(stats!.walPeakBytes).toBeGreaterThan(0);
  expect(reader.query('SELECT digest FROM content_objects').all()).toEqual([{ digest: prior }]);
  reader.exec('ROLLBACK');
  expect(checkpointContentObjects(root, 'truncate')).toMatchObject({ busy: 0, blockedFrames: 0, walBytes: 0 });
  expect(readContent(root, object).equals(bytes)).toBeTrue();
}), 10_000);
