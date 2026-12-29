import { Database, SQLiteError } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createContentBatch, initializeContentObjects, readContent, writeContent } from '../src/storage/content-objects.ts';
import { contentBoundary, contentBytes, contentCatalog, contentCatalogPath, contentDigest, contentFixture, contentRow,
  looseContentPath } from './content-interoperability-fixture.ts';

// Run in a dedicated Bun process: only its real catalog connection gets the quota.
using fixture = contentFixture();
const { root } = fixture;
initializeContentObjects(root);
const retained = Buffer.from('catalog contents committed before SQLITE_FULL');
const retainedId = writeContent(root, retained);
const large = contentBytes(contentBoundary, 951);
const largeId = contentDigest(large);
let small = contentBytes(96, 952);
for (let seed = 953; contentDigest(small) >= largeId; seed++) small = contentBytes(96, seed);
const smallId = contentDigest(small);
const transaction = Database.prototype.transaction;
let quotaConnections = 0;
Database.prototype.transaction = function<A extends unknown[], T>(this: Database, work: (...args: A) => T) {
  if (resolve(this.filename) === contentCatalogPath(root)) {
    const pages = this.query<{ page_count: number }, []>('PRAGMA page_count').get()!.page_count;
    const full = this.query<{ synchronous: number }, []>('PRAGMA synchronous').get()!.synchronous;
    assert.equal(full, 2, 'FULL synchronous on the production write connection');
    const quota = this.query<{ max_page_count: number }, []>(`PRAGMA max_page_count = ${pages + 2}`).get()!;
    assert.equal(quota.max_page_count, pages + 2);
    quotaConnections++;
  }
  const wrap: (this: Database, callback: (...args: A) => T) => {
    (...args: A): T; deferred(...args: A): T; immediate(...args: A): T; exclusive(...args: A): T;
  } = transaction;
  return wrap.call(this, work);
};
let failure: unknown;
try {
  using batch = createContentBatch(root);
  for (const bytes of [small, large]) await batch.stage({ object: contentDigest(bytes), size: bytes.length, bytes });
  await batch.flush();
} catch (error) { failure = error; }
finally { Database.prototype.transaction = transaction; }
assert(quotaConnections > 0, 'the quota must affect the actual production writer');
let sqliteFailure = failure;
while (sqliteFailure instanceof Error && !(sqliteFailure instanceof SQLiteError)) sqliteFailure = sqliteFailure.cause;
assert(sqliteFailure instanceof SQLiteError, `expected a SQLiteError, received ${String(failure)}`);
assert.equal(sqliteFailure.errno, 13);
assert.equal(sqliteFailure.code, 'SQLITE_FULL');
using db = contentCatalog(root);
assert.deepEqual(db.query('PRAGMA integrity_check').get(), { integrity_check: 'ok' });
assert.equal(contentRow(db, smallId), null, 'the prefix of a failed batch became visible');
assert.equal(contentRow(db, largeId), null);
assert.equal(existsSync(looseContentPath(root, smallId)), false);
assert.equal(existsSync(looseContentPath(root, largeId)), false);
assert(readContent(root, retainedId, retained.length).equals(retained));
using recovered = createContentBatch(root);
await recovered.stage({ object: largeId, size: large.length, bytes: large });
await recovered.flush();
assert(readContent(root, largeId, large.length).equals(large));
console.log(JSON.stringify({ code: sqliteFailure.code, quotaConnections, rollback: true, recovered: true }));
