import { Database } from 'bun:sqlite';
import { expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adoptLegacyObjects, blobLimit, checkpointContentObjects, contentObjectQueueStats, createContentBatch,
  initializeContentObjects, listContentObjects, readContent, removeContentObjectRow, verifyContent, withContentReader, writeContent,
  type ContentSource } from '../src/storage/content-objects.ts';
import { within } from './discovery-fixture.ts';

const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

async function fixture(run: (root: string, control: string, objects: string) => void | Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-content-'));
  const control = join(root, '.omp', 'conductor');
  try { await run(root, control, join(control, 'objects')); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

function source(bytes: Buffer): ContentSource {
  return { object: digest(bytes), size: bytes.length, bytes };
}

test('writes zero, cross-page, threshold and loose bytes to exactly one authoritative location', () => fixture((root, control, objects) => {
  initializeContentObjects(root);
  const inputs = [0, 4097, blobLimit - 1, blobLimit, blobLimit + 1].map(size => Buffer.alloc(size, size % 239));
  const oids = inputs.map(bytes => writeContent(root, bytes));
  expect(readdirSync(objects)).toEqual([oids.at(-1)!]);
  expect(readFileSync(join(objects, oids.at(-1)!)).equals(inputs.at(-1)!)).toBeTrue();
  using db = new Database(join(control, 'objects.db'), { readonly: true });
  withContentReader(root, catalog => {
    for (const [i, bytes] of inputs.entries()) {
      const oid = oids[i]!;
      const row = db.query<{ kind: number; size: number; body: Uint8Array | null }, [string]>(
        'SELECT kind,size,body FROM content_objects WHERE digest=?',
      ).get(oid)!;
      expect(row.size).toBe(bytes.length);
      expect(catalog.read(oid, bytes.length).equals(bytes)).toBeTrue();
      if (i < inputs.length - 1) {
        expect(row.kind).toBe(1);
        expect(Buffer.from(row.body!).equals(bytes)).toBeTrue();
      } else {
        expect(row.kind).toBe(0);
        expect(row.body).toBeNull();
        expect(() => catalog.readBlob(oid, bytes.length)).toThrow(/BLOB object/);
      }
    }
  });
  expect(() => readContent(root, oids[0]!, 1)).toThrow(/catalog row/);
  expect(() => readContent(root, '../outside')).toThrow(/invalid.*digest/i);
}));

test('normal lookup never guesses alternate loose bytes and refuses corrupted winners', () => fixture((root, control, objects) => {
  initializeContentObjects(root);
  const small = Buffer.from('unchanged legitimate bytes'), large = Buffer.alloc(blobLimit + 1, 0xdd);
  const smallId = writeContent(root, small), largeId = writeContent(root, large);
  writeFileSync(join(objects, smallId), small);
  using db = new Database(join(control, 'objects.db'), { readwrite: true });
  db.run('UPDATE content_objects SET body=? WHERE digest=?', [Buffer.alloc(small.length, 1), smallId]);
  expect(() => readContent(root, smallId)).toThrow(/corrupt.*digest/i);
  expect(() => writeContent(root, small)).toThrow(/corrupt.*digest/i);
  const row = listContentObjects(root).find(row => row.digest === smallId)!;
  expect(() => removeContentObjectRow(root, row)).toThrow(/corrupt.*digest/i);
  db.run('DELETE FROM content_objects WHERE digest=?', [smallId]);
  expect(() => verifyContent(root, smallId)).toThrow(/missing.*catalog entry/i);
  expect(readFileSync(join(objects, smallId))).toEqual(small);

  const loosePath = join(objects, largeId);
  writeFileSync(loosePath, Buffer.alloc(large.length, 2));
  expect(() => verifyContent(root, largeId)).toThrow(/corrupt.*digest/i);
  expect(() => writeContent(root, large)).toThrow(/corrupt.*digest/i);
  expect(readFileSync(loosePath).equals(Buffer.alloc(large.length, 2))).toBeTrue();
  rmSync(loosePath);
  expect(() => readContent(root, largeId)).toThrow(/missing.*loose/i);
  expect(() => writeContent(root, large)).toThrow(/missing.*loose/i);
  expect(existsSync(loosePath)).toBeFalse();
}));

test('only explicit verified adoption makes original loose bytes authoritative', () => fixture((root, control, objects) => {
  mkdirSync(objects, { recursive: true });
  const bytes = Buffer.from('an older release wrote these bytes');
  const oid = digest(bytes), path = join(objects, oid);
  writeFileSync(path, bytes);
  expect(() => readContent(root, oid)).toThrow(/missing.*catalog/i);
  expect(existsSync(join(control, 'objects.db'))).toBeFalse();
  adoptLegacyObjects(root);
  adoptLegacyObjects(root);
  expect(writeContent(root, bytes)).toBe(oid);
  expect(listContentObjects(root)).toMatchObject([{ digest: oid, kind: 'loose', size: bytes.length }]);
  expect(readContent(root, oid)).toEqual(bytes);
  expect(readFileSync(path)).toEqual(bytes);
  const bad = digest('unavailable bytes');
  writeFileSync(join(objects, bad), 'different bytes');
  expect(() => adoptLegacyObjects(root)).toThrow(bad);
  expect(() => readContent(root, bad)).toThrow(/missing.*catalog entry/i);
  expect(readFileSync(path)).toEqual(bytes);
}));

test('cancellation never catalogs a partial stream or a completed but uncommitted loose file', () => fixture(async (root, _control, objects) => {
  initializeContentObjects(root);
  const kept = source(Buffer.from('first committed batch'));
  const bytes = Buffer.alloc(blobLimit + 1, 19);
  const object = digest(bytes);
  const controller = new AbortController();
  const reason = new Error('producer cancelled');
  using first = createContentBatch(root, undefined, undefined, controller.signal);
  await first.stage(kept);
  await first.flush();
  const interrupted = await first.stage({ object, size: bytes.length, copy(fd) {
    writeFileSync(fd, bytes.subarray(0, 4097));
    controller.abort(reason);
  } }).catch(error => error);
  expect(interrupted).toBe(reason);
  expect(existsSync(join(objects, object))).toBeFalse();
  expect(readdirSync(objects)).toEqual([]);

  using stopped = createContentBatch(root);
  await stopped.stage({ object, size: bytes.length, copy(fd) { writeFileSync(fd, bytes); } });
  stopped.close();
  expect(readdirSync(objects)).toEqual([]);
  expect(() => readContent(root, object)).toThrow(/missing.*catalog entry/i);
  using successor = createContentBatch(root);
  await successor.stage({ object, size: bytes.length, copy(fd) { writeFileSync(fd, bytes); } });
  await successor.flush();
  expect(readContent(root, object).equals(bytes)).toBeTrue();
  expect(readContent(root, kept.object).equals(kept.bytes!)).toBeTrue();
}));

test('retry registers only a verified loose file left between installation and catalog commit', () => fixture(async (root, _control, objects) => {
  initializeContentObjects(root);
  const bytes = Buffer.alloc(blobLimit + 19, 27);
  const object = digest(bytes), path = join(objects, object);
  writeFileSync(path, bytes);
  expect(() => readContent(root, object)).toThrow(/missing.*catalog entry/i);
  using retry = createContentBatch(root);
  await retry.stage({ object, size: bytes.length, copy() { throw new Error('Must reuse installed bytes'); } });
  await retry.flush();
  expect(readContent(root, object).equals(bytes)).toBeTrue();
  expect(readdirSync(objects)).toEqual([object]);

  const absent = Buffer.alloc(bytes.length, 28), bad = digest(absent), badPath = join(objects, bad);
  writeFileSync(badPath, bytes);
  const damaged = await retry.stage(source(absent)).catch(error => error);
  expect(damaged).toMatchObject({ message: expect.stringMatching(/corrupt.*digest/i) });
  expect(readFileSync(badPath).equals(bytes)).toBeTrue();
  expect(() => readContent(root, bad)).toThrow(/missing.*catalog entry/i);
}));

test('a busy producer rotates behind another producer and the same-digest loser verifies the winner', () => fixture(async (root, control) => {
  initializeContentObjects(root);
  const committed: string[] = [];
  const reused: number[] = [];
  using first = createContentBatch(root, undefined, { batch: () => committed.push('first'), reused: bytes => reused.push(bytes) });
  using second = createContentBatch(root, undefined, { batch: () => committed.push('second') });
  const shared = source(Buffer.from('shared digest while the lock holder drains'));
  await first.stage(shared);
  await second.stage(shared);
  using holder = new Database(join(control, 'objects.db'), { readwrite: true });
  holder.exec('BEGIN IMMEDIATE');
  const drain = Promise.all([first.flush(), second.flush()]);
  setImmediate(() => holder.exec('ROLLBACK'));
  await drain;
  expect(committed).toEqual(['second', 'first']);
  expect(contentObjectQueueStats(root)).toMatchObject({ queuedBytes: 0, batches: 2, busyRetries: 1 });
  expect(reused).toEqual([shared.size]);
  expect(listContentObjects(root)).toMatchObject([{ digest: shared.object, size: shared.size, kind: 'blob' }]);
  expect(readContent(root, shared.object)).toEqual(shared.bytes!);

  const suspect = source(Buffer.from('both prepared the same suspect object'));
  await first.stage(suspect);
  await second.stage(suspect);
  await second.flush();
  holder.run('UPDATE content_objects SET body=? WHERE digest=?', [Buffer.alloc(suspect.size, 0xff), suspect.object]);
  const error = await first.flush().catch(error => error);
  expect(error).toMatchObject({ message: expect.stringMatching(/corrupt.*digest/i) });
  expect(() => readContent(root, suspect.object)).toThrow(/corrupt.*digest/i);
}));

test('an uncontended byte budget caps transactions at four MiB including metadata', () => fixture(async root => {
  initializeContentObjects(root);
  const commits: number[] = [];
  using producer = createContentBatch(root, undefined, { batch: stats => commits.push(stats.bytes) });
  const entries = Array.from({ length: 17 }, (_, i) => source(Buffer.alloc(blobLimit, i + 1)));
  for (const entry of entries) await producer.stage(entry);
  await producer.flush();
  expect(Math.max(...commits)).toBeGreaterThan(1024 * 1024);
  expect(Math.max(...commits)).toBeLessThanOrEqual(4 * 1024 * 1024);
  expect(commits.reduce((sum, bytes) => sum + bytes, 0)).toBeGreaterThan(4 * 1024 * 1024);
  for (const entry of entries) expect(readContent(root, entry.object).equals(entry.bytes!)).toBeTrue();
}));

test('a writer lock splits an admitted batch at one MiB without losing entries', () => fixture(async (root, control) => {
  initializeContentObjects(root);
  const commits: { bytes: number; busyRetries: number }[] = [];
  using producer = createContentBatch(root, undefined, { batch: stats => commits.push(stats) });
  const entries = Array.from({ length: 5 }, (_, i) => source(Buffer.alloc(blobLimit, i + 1)));
  for (const entry of entries) await producer.stage(entry);
  using holder = new Database(join(control, 'objects.db'), { readwrite: true });
  holder.exec('BEGIN IMMEDIATE');
  const pending = producer.flush();
  setImmediate(() => holder.exec('ROLLBACK'));
  await pending;
  expect(commits[0]!.busyRetries).toBeGreaterThan(0);
  expect(commits[0]!.bytes).toBeLessThanOrEqual(1024 * 1024);
  expect(commits.reduce((sum, { bytes }) => sum + bytes, 0)).toBeGreaterThan(1024 * 1024);
  for (const entry of entries) expect(readContent(root, entry.object).equals(entry.bytes!)).toBeTrue();
}));

test('a sparse batch commits by age and seals caller-owned same-size bytes before mutation', () => fixture(async root => {
  initializeContentObjects(root);
  const committed = Promise.withResolvers<void>();
  using producer = createContentBatch(root, undefined, { batch: () => committed.resolve() });
  const input = Buffer.from('caller-owned bytes');
  const original = Buffer.from(input);
  const object = digest(original);
  await producer.stage({ object, size: input.length, bytes: input });
  input.fill(0x61);
  await within(committed.promise, 'sparse catalog commit without an explicit flush', 1000);
  expect(readContent(root, object)).toEqual(original);
  expect(() => readContent(root, digest(input))).toThrow(/missing.*catalog entry/i);
}));

test('repeated staging commits an aged batch before returning its duplicate receipt', () => fixture(async root => {
  initializeContentObjects(root);
  using producer = createContentBatch(root);
  const bytes = Buffer.from('the same entry does not reset its batch age'), object = digest(bytes);
  const entry = { object, size: bytes.length, bytes };
  await producer.stage(entry);
  const later = performance.now() + 32;
  const clock = spyOn(performance, 'now').mockReturnValue(later);
  let duplicate: Promise<void>;
  try { duplicate = producer.stage(entry); }
  finally { clock.mockRestore(); }
  await duplicate;
  expect(readContent(root, object)).toEqual(bytes);
  expect(listContentObjects(root)).toHaveLength(1);
}));

test('an age timer remembers cancellation observed before its abort event can arrive', () => fixture(async root => {
  initializeContentObjects(root);
  const controller = new AbortController();
  const observed = Promise.withResolvers<void>();
  const reason = new Error('Shared cancellation seen by the batch age timer');
  let cancelled = false;
  Object.defineProperty(controller.signal, 'throwIfAborted', { value() {
    if (!cancelled) return;
    cancelled = false;
    observed.resolve();
    throw reason;
  } });
  using producer = createContentBatch(root, undefined, undefined, controller.signal);
  const bytes = Buffer.from('never committed'), object = digest(bytes);
  await producer.stage({ object, size: bytes.length, bytes });
  cancelled = true;
  await within(observed.promise, 'batch age timer observed shared cancellation', 1000);
  const failure = await Promise.resolve().then(() => producer.flush()).catch(error => error);
  expect(failure).toBe(reason);
  expect(() => readContent(root, object)).toThrow(/missing.*catalog entry/i);
}));

test('a conflicting length for an already staged digest leaves its first bytes intact', () => fixture(async root => {
  initializeContentObjects(root);
  using producer = createContentBatch(root);
  const original = Buffer.from('first bytes'), object = digest(original);
  await producer.stage({ object, size: original.length, bytes: original });
  const wrongLength = await producer.stage({ object, size: original.length + 1, bytes: Buffer.alloc(original.length + 1) }).catch(error => error);
  expect(wrongLength).toMatchObject({ message: expect.stringMatching(/conflicting.*size/i) });
  await producer.flush();
  expect(readContent(root, object)).toEqual(original);
}));

test('short and oversized streams cannot publish a loose object or leave a disposable spool behind', () => fixture(async (root, _control, objects) => {
  initializeContentObjects(root);
  using producer = createContentBatch(root);
  const bytes = Buffer.alloc(blobLimit + 13, 23), object = digest(bytes);
  for (const [size, written] of [[bytes.length, bytes.length - 1], [bytes.length - 1, bytes.length]] as const) {
    const error = await producer.capture({ size, stream: emit => emit(bytes.subarray(0, written)) }).catch(error => error);
    expect(error).toMatchObject({ message: expect.stringMatching(/stream.*(?:exceeded|corrupt)|corrupt.*stream/i) });
    expect(readdirSync(objects)).toEqual([]);
    expect(() => readContent(root, object)).toThrow(/missing.*catalog entry/i);
  }
  expect(await producer.capture({ size: bytes.length, stream: emit => emit(bytes) })).toBe(object);
  await producer.flush();
  expect(readContent(root, object).equals(bytes)).toBeTrue();
}));

test('passive and truncate checkpointer preserve active readers and leave objects readable', () => fixture((root, control) => {
  initializeContentObjects(root);
  using holder = new Database(join(control, 'objects.db'), { readwrite: true });
  const first = writeContent(root, Buffer.from('before held read'));
  holder.exec('BEGIN');
  expect(holder.query('SELECT digest FROM content_objects').get()).toEqual({ digest: first });
  const nextBytes = Buffer.alloc(22 * 1024, 41);
  const next = writeContent(root, nextBytes);
  const passive = checkpointContentObjects(root);
  expect(passive.log).toBeGreaterThan(passive.checkpointed);
  expect(passive.blockedFrames).toBe(passive.log - passive.checkpointed);
  expect(passive.walPeakBytes).toBeGreaterThanOrEqual(passive.walBytes);
  expect(passive.walBytes).toBeGreaterThan(0);
  expect(checkpointContentObjects(root, 'truncate').busy).toBe(1);
  holder.exec('ROLLBACK');
  expect(checkpointContentObjects(root, 'truncate')).toMatchObject({
    busy: 0, log: 0, checkpointed: 0, walBytes: 0, blockedFrames: 0, walPeakBytes: passive.walBytes,
  });
  expect(readContent(root, first).toString()).toBe('before held read');
  expect(readContent(root, next).equals(nextBytes)).toBeTrue();
}));

test('an initializer lost before schema creation cannot strand or publish an incomplete active catalog', () => fixture(async (root, control) => {
  const content = new URL('../src/storage/content-objects.ts', import.meta.url).href;
  const child = Bun.spawn([process.execPath, '-e', `
    import { Database } from 'bun:sqlite';
    import { initializeContentObjects } from ${JSON.stringify(content)};
    const original = Database.prototype.exec;
    Database.prototype.exec = function (sql, ...bindings) {
      if (sql.includes('CREATE TABLE IF NOT EXISTS content_objects')) process.exit(79);
      return original.call(this, sql, ...bindings);
    };
    initializeContentObjects(process.cwd());
  `], { cwd: root, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', windowsHide: true, signal: AbortSignal.timeout(4500) });
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ exit, stderr }).toEqual({ exit: 79, stderr: '' });
  const active = join(control, 'objects.db');
  expect(existsSync(active)).toBeFalse();
  const candidates = readdirSync(control).filter(name => name.startsWith('.objects-init-'));
  expect(candidates).toHaveLength(1);
  const privateDb = join(control, candidates[0]!, 'objects.db');
  const interrupted = lstatSync(privateDb, { bigint: true });
  initializeContentObjects(root);
  const input = Buffer.from('a retry after losing the previous initializer');
  expect(writeContent(root, input)).toBe(digest(input));
  expect(readContent(root, digest(input))).toEqual(input);
  using db = new Database(active, { readonly: true });
  expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
  expect(lstatSync(privateDb, { bigint: true }).ino).toBe(interrupted.ino);
}));

test('initialization refuses a non-directory control ancestor and reads do not recreate a removed catalog', () => fixture((root, control) => {
  const ancestor = join(root, '.omp');
  writeFileSync(ancestor, 'not a directory');
  expect(() => initializeContentObjects(root)).toThrow(/non-directory/);
  expect(readFileSync(ancestor, 'utf8')).toBe('not a directory');
  rmSync(ancestor);
  initializeContentObjects(root);
  const oid = writeContent(root, Buffer.from('do not recreate my catalog'));
  const file = join(control, 'objects.db');
  rmSync(file);
  expect(() => readContent(root, oid)).toThrow(/missing.*catalog/i);
  expect(existsSync(file)).toBeFalse();
}));
