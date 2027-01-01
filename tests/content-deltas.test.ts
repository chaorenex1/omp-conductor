import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blobLimit, contentRetirementBatch, initializeContentObjects, listContentObjects, readContent, readContentAsync,
  registerLooseContent, removeContentObjectRows, verifyContent, withContentReader, withContentReaderAsync, withContentWriter, writeContent } from '../src/storage/content-objects.ts';
import vectors from './fixtures/content-d1-vector.json';

const [patch, truncate] = vectors as [typeof vectors[number], typeof vectors[number]];
const insert = `INSERT INTO content_deltas(digest,size,version,base_kind,base_digest,base_size,visible,git_pin,git_commit,git_oid,ranges,seal)
  VALUES (?,?,1,0,?,?,?,'','','',?,?)`;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function fixture(legacyFragment = false) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'conductor-d1-')));
  initializeContentObjects(root);
  const storage = join(root, '.omp', 'conductor');
  const db = new Database(join(storage, 'objects.db'), { create: false, strict: true });
  const loose = (digest: string) => join(storage, 'objects', digest);
  const base = Buffer.alloc(patch.baseSize, patch.baseByte);
  expect(writeContent(root, base)).toBe(patch.baseDigest);
  for (const { byte, size, digest } of patch.fragments) {
    const bytes = Buffer.alloc(size, byte);
    if (legacyFragment) {
      writeFileSync(loose(digest), bytes);
      registerLooseContent(root, digest, size);
    } else expect(writeContent(root, bytes)).toBe(digest);
  }
  return { root, storage, db, loose, base, [Symbol.dispose]() { db.close(); rmSync(root, { recursive: true, force: true }); } };
}

function install(db: Database, vector: typeof patch, ranges = Buffer.from(vector.ranges, 'hex'), seal = vector.seal) {
  db.run(insert, [vector.digest, vector.size, vector.baseDigest, vector.baseSize, vector.visible, ranges, seal]);
}

function bytesForPatch() {
  const result = Buffer.alloc(patch.size);
  result.fill(patch.baseByte, 0, patch.visible);
  result.fill(0, 4095, 4106);
  result.fill(113, blobLimit - 6, blobLimit + 6);
  result.fill(113, blobLimit + 140, blobLimit + 146);
  return result;
}

function reseal(vector: typeof patch, ranges: Buffer) {
  return createHash('sha256').update(['D1', vector.digest, vector.size, 0, vector.baseDigest, vector.baseSize,
    vector.visible, '', '', '', ''].join('\n')).update(ranges).digest('hex');
}

test('D1 range, stream and async agree with the shared vector, including exact EOF and a legacy loose fragment', async () => {
  using f = fixture(true);
  const { root, db } = f;
  install(db, patch);
  install(db, truncate);
  const expected = bytesForPatch();
  expect(hash(expected)).toBe(patch.digest);
  expect(readContent(root, truncate.digest)).toEqual(f.base.subarray(0, truncate.size));
  withContentReader(root, reader => {
    expect(reader.locate(patch.digest)).toEqual({ kind: 'delta', seal: patch.seal, size: patch.size });
    expect(reader.verifyDelta(patch.baseDigest, patch.baseSize)).toBeFalse();
    expect(reader.verifyDelta(patch.digest, patch.size, patch.seal)).toBeTrue();
    const digest = createHash('sha256');
    let total = 0, max = 0;
    reader.stream(patch.digest, undefined, chunk => { total += chunk.length; max = Math.max(max, chunk.length); digest.update(chunk); });
    expect([total, digest.digest('hex')]).toEqual([patch.size, patch.digest]);
    expect(max).toBeLessThanOrEqual(blobLimit);
    for (const [offset, size] of [[4093, 30], [blobLimit - 9, 23], [patch.visible - 2, 180], [patch.size, 0]] as const) {
      expect(reader.readRange(patch.digest, undefined, offset, size)).toEqual(expected.subarray(offset, offset + size));
    }
    expect(() => reader.readRange(patch.digest, undefined, patch.size - 1, 2)).toThrow(/exceeds bounds/);
    expect(() => reader.readBlob(patch.digest, patch.size, 'materialized')).toThrow(/BLOB/);
    const keys: string[] = [];
    reader.visitDependencies(patch.digest, patch.size, patch.seal, dep => keys.push(`${dep.kind}:${dep.digest}`));
    expect(keys).toEqual([`loose:${patch.baseDigest}`, ...Array<string>(3).fill(`fragment:${patch.fragments[0]!.digest}`)]);
  });
  expect(await readContentAsync(root, patch.digest)).toEqual(expected);
  await withContentReaderAsync(root, async reader => {
    let seen = 0;
    expect(await reader.verifyDeltaAsync(patch.digest, patch.size, patch.seal, { onBytes: length => { seen += length; } })).toBeTrue();
    expect(seen).toBe(patch.size);
    expect(await reader.verifyDeltaAsync(truncate.digest, truncate.size)).toBeTrue();
  });
  expect(existsSync(f.loose(patch.digest))).toBeFalse();
});

test('async D1 verification does not let later descriptor changes or cancellation succeed', async () => {
  using f = fixture();
  const { root, db } = f;
  install(db, patch);
  await withContentReaderAsync(root, async reader => {
    let changed = false;
    const outcome = await reader.verifyDeltaAsync(patch.digest, patch.size, patch.seal, { onBytes() {
      if (changed) return;
      changed = true;
      db.run('UPDATE content_deltas SET seal=? WHERE digest=?', ['0'.repeat(64), patch.digest]);
    } }).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/seal/);
    db.run('UPDATE content_deltas SET seal=? WHERE digest=?', [patch.seal, patch.digest]);
    const abort = new AbortController();
    const interrupted = await reader.verifyDeltaAsync(patch.digest, patch.size, patch.seal, { signal: abort.signal,
      onBytes() { abort.abort(new Error('cancelled delta read')); } }).catch((error: unknown) => error);
    expect(interrupted).toBe(abort.signal.reason);
  });
});

test('D1 completion rechecks consumed BLOBs after a late catalog commit without rejecting unrelated writes', async () => {
  using f = fixture();
  const { root, db } = f;
  install(db, patch);
  await withContentReaderAsync(root, async reader => {
    let seen = 0;
    expect(await reader.verifyDeltaAsync(patch.digest, patch.size, patch.seal, { onBytes(count) {
      seen += count;
      if (seen === patch.size) writeContent(root, Buffer.from('unrelated object'));
    } })).toBeTrue();

    seen = 0;
    const outcome = await reader.verifyDeltaAsync(patch.digest, patch.size, patch.seal, { onBytes(count) {
      seen += count;
      if (seen === patch.size) db.run('UPDATE content_objects SET body=zeroblob(size) WHERE digest=?', [patch.fragments[0]!.digest]);
    } }).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/digest/);
  });
});

for (const dependency of ['base', 'legacy loose fragment'] as const) {
  test(`D1 range fails if a consumed ${dependency} changes during the final output callback`, () => {
    using f = fixture(true);
    install(f.db, patch);
    const digest = dependency === 'base' ? patch.baseDigest : patch.fragments[0]!.digest;
    let seen = 0;
    withContentReader(f.root, reader => {
      expect(() => reader.readRange(patch.digest, patch.size, 0, 1, { onBytes(count) {
        seen += count;
        if (seen === patch.size) writeFileSync(f.loose(digest), Buffer.of(1));
      } })).toThrow(/changed|corrupt/i);
    });
  });
}

test('range and verify cannot bypass corruption elsewhere in a D1 target or underneath it', () => {
  using f = fixture();
  const { root, db } = f;
  install(db, patch);
  const valid = bytesForPatch();
  writeFileSync(f.loose(patch.digest), valid); // A valid-looking decoy is not an authorized full source.
  const fragment = patch.fragments[0]!;
  db.run('UPDATE content_objects SET body=zeroblob(size) WHERE digest=?', [fragment.digest]);
  withContentReader(root, reader => {
    expect(() => reader.readRange(patch.digest, patch.size, 0, 8)).toThrow(/digest/);
    expect(() => reader.readRange(patch.digest, patch.size, 0, 0)).toThrow(/digest/);
  });
  expect(() => writeContent(root, valid)).toThrow(/digest/);
  db.run('UPDATE content_objects SET body=? WHERE digest=?', [Buffer.alloc(fragment.size, fragment.byte), fragment.digest]);
  f.base[patch.visible + 2] = patch.baseByte ^ 1;
  writeFileSync(f.loose(patch.baseDigest), f.base);
  expect(() => verifyContent(root, patch.digest)).toThrow(/digest/);
});

test('valid seals cannot authorize noncanonical or out-of-bounds descriptors', () => {
  using f = fixture();
  const { db, root } = f;
  const malformed = [
    (bytes: Buffer) => { bytes[17] = 1; }, // Explicit zero must not have a payload.
    (bytes: Buffer) => { bytes.writeBigUInt64LE(BigInt(blobLimit - 5), 50); }, // Data crosses the file grid.
    (bytes: Buffer) => { bytes.writeBigUInt64LE(BigInt(patch.visible), 1); }, // A zero past visible is redundant.
    (bytes: Buffer) => { bytes.writeBigUInt64LE(2n ** 63n, 1); },
    (bytes: Buffer) => { Buffer.from(patch.digest, 'hex').copy(bytes, 66); }, // Target points at itself.
  ];
  for (const damage of malformed) {
    const ranges = Buffer.from(patch.ranges, 'hex');
    damage(ranges);
    install(db, patch, ranges, reseal(patch, ranges));
    expect(() => verifyContent(root, patch.digest)).toThrow(/Corrupt Conductor content delta/);
    db.run('DELETE FROM content_deltas WHERE digest=?', [patch.digest]);
  }
});

test('a concurrent D1 winner never gets a permanent loose copy; retirement is seal-exact and replay-safe', () => {
  using f = fixture();
  const { db, root } = f;
  const bytes = bytesForPatch();
  withContentWriter(root, (write, flush) => {
    write({ object: patch.digest, size: patch.size, bytes });
    install(db, patch); // A native-style registration wins after the full writer staged but before it can publish.
    flush();
  });
  expect(readdirSync(join(f.storage, 'objects'))).toEqual([patch.baseDigest]);
  expect(writeContent(root, bytes)).toBe(patch.digest);
  expect(() => db.run('INSERT INTO content_objects(digest,size,full_kind,body) VALUES(?,?,0,NULL)', [patch.digest, patch.size])).toThrow(/Conflicting content delta/);
  const row = listContentObjects(root).find(item => item.digest === patch.digest)!;
  expect(row).toMatchObject({ kind: 'delta', seal: patch.seal });
  expect(contentRetirementBatch(root)).toBeUndefined();
  const equivalent = Buffer.alloc(49);
  equivalent[0] = 1;
  equivalent.writeBigUInt64LE(63n, 1);
  equivalent.writeBigUInt64LE(1n, 9);
  Buffer.from(writeContent(root, Buffer.of(patch.baseByte)), 'hex').copy(equivalent, 17);
  const ranges = Buffer.concat([equivalent, Buffer.from(patch.ranges, 'hex')]);
  db.run('UPDATE content_deltas SET ranges=?,seal=? WHERE digest=?', [ranges, reseal(patch, ranges), patch.digest]);
  expect(readContent(root, patch.digest)).toEqual(bytes);
  expect(() => removeContentObjectRows(root, 'unconfirmed', [row])).toThrow(/binding changed/);
  db.run('UPDATE content_deltas SET ranges=?,seal=? WHERE digest=?', [Buffer.from(patch.ranges, 'hex'), patch.seal, patch.digest]);
  expect(removeContentObjectRows(root, 'retired-1', [row])).toBeTrue();
  expect(contentRetirementBatch(root)).toBe('retired-1');
  install(db, patch);
  expect(removeContentObjectRows(root, 'retired-1', [row])).toBeFalse();
  expect(readContent(root, patch.digest)).toEqual(bytes);
});
