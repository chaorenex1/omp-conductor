import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { digest } from '../src/baseline/baseline-git.ts';
import { directoryMode } from '../src/baseline/baseline-files.ts';
import type { Board, Execution, RecordEntry } from '../src/planning/model.ts';
import { blobLimit, contentObjectMemoryStats, createContentBatch, readContent, withContentAccess } from '../src/storage/content-objects.ts';
import { controlLocation } from '../src/storage/control-db.ts';
import { ensureExecutionReports, persistExecutionReport, readExecutionReportText } from '../src/storage/execution-reports.ts';
import { releaseStorageReadCache, storageRead, storageReadCacheStats } from '../src/storage/storage-read-cache.ts';
import { liveKey, pathStem } from '../src/storage/merkle-page-codec.ts';
import { PageTree } from '../src/storage/merkle-page-tree.ts';
import { merklePageTable } from '../src/storage/merkle-pages.ts';
import { acquireVersionPin, initializeVersionBaseline, insertRevision, prepareRevision,
  releaseVersionPin, revisionChildren, revisionEntry } from '../src/storage/version-store.ts';
import { assertObjectWritersStopped } from '../src/storage/workspace-object-maintenance.ts';
import { versionRoot } from './scan-background-fixture.ts';
import { dir, file, seedReplay, tempReplay } from './version-replay-fixture.ts';

const goalId = 'cache-pressure';
const path = 'folder/item';
const item = { path, mode: 0o100644, object: digest('verified contents'), size: 'verified contents'.length };
const tree = digest('cache-fixture');
const index = { tree, workingTree: { tree }, rootIdentity: 'root', entries: [
  { path: 'folder', mode: directoryMode, size: 0, object: null }, item,
] };

function reports(db: Database) {
  const board: Board = { goal: '', closed: false, paused: false, decisions: [], tickets: [], workspace: {
    goalId, root: 'root', rootIdentity: index.rootIdentity, protocol: 1, runEpoch: 1, goalRev: 0, mode: 'local',
    inputHistory: { batch: 'input', realCount: 0, externalCount: 0, identitySequence: 0 },
  } };
  ensureExecutionReports(db);
  return db.transaction(() => ['A', 'B', 'C'].map(id => {
    const attempt: RecordEntry = { id, attemptId: `attempt-${id}`, role: 'worker', version: 1, member: id, session: id, phase: 'work',
      report: { outcome: 'blocked', summary: id, evidence: [id.repeat(1500 * 1024), 'Keep this original verbatim: 🧪\n'] } };
    const execution: Execution = { id, name: id, version: 1, history: [attempt], status: 'blocked', groupId: 'group' };
    const original = JSON.stringify(attempt.report);
    persistExecutionReport(db, board, execution, attempt);
    return { original, read: () => storageRead(db, () => readExecutionReportText(db, board, id, attempt)) };
  })).immediate();
}

test('shared read budget evicts cold pages and reports without altering returned evidence', () => {
  using db = new Database(':memory:');
  const pressure = reports(db);
  initializeVersionBaseline(db, index, goalId);
  try {
    const dirs = () => revisionChildren(db, index, tree, 'folder', goalId);
    const exact = () => revisionEntry(db, index, tree, path, goalId);
    const missing = () => revisionEntry(db, index, tree, 'folder/missing', goalId);
    const read = dirs();
    const first = exact()!;
    expect(missing()).toBeUndefined();
    read[0]!.object = 'modified';
    first.object = 'different modification';
    const before = storageReadCacheStats();
    expect(dirs()).toEqual([item]);
    expect(exact()).toEqual(item);
    expect(missing()).toBeUndefined();
    const warm = storageReadCacheStats();
    expect(warm.metadata.hits).toBeGreaterThan(before.metadata.hits);
    for (const { read, original } of pressure.slice(0, 2)) expect(read()).toBe(original);
    expect(pressure[0]!.read()).toBe(pressure[0]!.original); // Promote A before C evicts B.
    expect(pressure[2]!.read()).toBe(pressure[2]!.original);
    const evicted = storageReadCacheStats();
    expect(evicted.bytes).toBeLessThanOrEqual(evicted.budgetBytes);
    expect(evicted.peakBytes).toBeLessThanOrEqual(evicted.budgetBytes);
    expect(evicted.metadata.evictions).toBeGreaterThan(warm.metadata.evictions);
    expect(evicted.reports.evictions).toBeGreaterThan(warm.reports.evictions);
    expect(pressure[0]!.read()).toBe(pressure[0]!.original);
    expect(storageReadCacheStats().reports.hits).toBe(evicted.reports.hits + 1);
    expect(pressure[1]!.read()).toBe(pressure[1]!.original);
    expect(storageReadCacheStats().reports.hits).toBe(evicted.reports.hits + 1);
    expect(dirs()).toEqual([item]);
    expect(exact()).toEqual(item);
    expect(missing()).toBeUndefined();
    db.run(`UPDATE workspace_execution_reports SET payload=replace(payload,'Keep this original','Drop this original') WHERE execution_id='A'`);
    expect(pressure[0]!.read).toThrow('Missing or corrupt stored report');
    expect(pressure[1]!.read()).toBe(pressure[1]!.original);
    db.run(`DELETE FROM workspace_execution_reports WHERE execution_id='B'`);
    expect(pressure[1]!.read).toThrow('Missing or corrupt stored report');

    const added = { ...item, path: 'folder/missing', object: digest('new contents'), size: 'new contents'.length };
    const base = new Map(index.entries.map(entry => [entry.path, entry]));
    const after = new Map(base).set(added.path, added);
    insertRevision(db, prepareRevision(index, 'after', after, { goalId, parent: tree, before: base, source: { kind: 'fixture', id: 'after' } }));
    expect(revisionChildren(db, index, 'after', 'folder', goalId)).toEqual([item, added]);
    expect(revisionEntry(db, index, 'after', added.path, goalId)).toEqual(added);
    expect(missing()).toBeUndefined();
  } finally { releaseStorageReadCache(db); }
});

test('lower-level reads cannot mutate verified data shared with point and directory readers', () => {
  using db = new Database(':memory:', { strict: true });
  initializeVersionBaseline(db, index, goalId);
  const { mapping } = versionRoot(db, goalId, tree);
  const pages = new PageTree(db, {});
  try {
    storageRead(db, () => {
      const hit = pages.point(mapping, liveKey(pathStem(path, pages.rules)));
      if (!hit || !Array.isArray(hit.value)) throw new Error('Missing fixture leaf record');
      Reflect.set(hit.value[1], 1, digest('modified verified evidence'));
      Reflect.set(pages.read(mapping).ref, 'max', '');
      expect(revisionEntry(db, index, tree, path, goalId)).toEqual(item);
      expect(revisionChildren(db, index, tree, 'folder', goalId)).toEqual([item]);
    });
  } finally { releaseStorageReadCache(db); }
});

test('warm Merkle reads stay on their in-flight SQLite snapshot but do not mask page corruption or rollback', () => {
  using temp = tempReplay();
  const file = join(temp.root, 'versions.db');
  using db = new Database(file, { create: true });
  db.exec('PRAGMA journal_mode=WAL');
  using peer = new Database(file, { readwrite: true });
  initializeVersionBaseline(db, index, goalId);
  const base = new Map(index.entries.map(entry => [entry.path, entry]));
  const next = new Map(base).set('unrelated', { ...item, path: 'unrelated' });
  const revision = 'candidate';
  insertRevision(db, prepareRevision(index, revision, next,
    { goalId, parent: tree, before: base, source: { kind: 'fixture', id: revision } }));
  const { mapping } = versionRoot(db, goalId, revision);
  const damage = (db: Database) => db.run(`UPDATE ${merklePageTable} SET body=? WHERE digest=?`, [Buffer.from('damaged page'), mapping]);
  try {
    const dirs = () => revisionChildren(db, index, revision, 'folder', goalId);
    const exact = () => revisionEntry(db, index, revision, path, goalId);
    expect(dirs()).toEqual([item]);
    expect(exact()).toEqual(item);
    expect(() => storageRead(db, () => {
      damage(db);
      expect(dirs).toThrow('Merkle page digest differs');
      expect(exact).toThrow('Merkle page digest differs');
      throw new Error('roll back snapshot');
    })).toThrow('roll back snapshot');
    expect(dirs()).toEqual([item]);
    expect(exact()).toEqual(item);
    storageRead(db, () => {
      expect(dirs()).toEqual([item]);
      damage(peer);
      expect(dirs()).toEqual([item]);
      expect(exact()).toEqual(item);
    });
    expect(dirs).toThrow('Merkle page digest differs');
    expect(exact).toThrow('Merkle page digest differs');
  } finally { releaseStorageReadCache(db); }
});

test('object producer exclusion covers staging, and only a current persisted pin can authorize nested writes', async () => {
  using temp = tempReplay();
  const { store, baseline, lease } = seedReplay(temp.root, new Map([
    ['folder', dir('folder')], ['folder/old', file('folder/old', 'original bytes')],
  ]));
  try {
    using db = new Database(controlLocation(temp.root).file, { strict: true });
    using batch = createContentBatch(temp.root);
    const old = Buffer.alloc(blobLimit * 2, 'x');
    const window = old.subarray(7, 7 + blobLimit);
    const object = digest(window);
    const before = contentObjectMemoryStats();
    await batch.stage({ object, size: window.length, bytes: window });
    expect(contentObjectMemoryStats().stagedBytes - before.stagedBytes).toBe(window.length);
    expect(() => assertObjectWritersStopped(db)).toThrow('content object writer has not stopped');
    old.fill(0); // An unrelated backing buffer cannot change a window held by the batch.
    await batch.flush();
    expect(readContent(temp.root, object, window.length)).toEqual(Buffer.alloc(blobLimit, 'x'));
    expect(contentObjectMemoryStats().stagedBytes).toBe(before.stagedBytes);
    batch.close();
    assertObjectWritersStopped(db);

    const pin = acquireVersionPin(db, baseline, lease.goalId, baseline.tree, { purpose: 'selection' });
    const nested = (bytes: Buffer, runEpoch = lease.runEpoch) => store.mutate((_board, db) =>
      withContentAccess(temp.root, (_reader, write) => write(bytes), { db, goalId: lease.goalId, runEpoch, coordinator: lease.session,
        protection: { pin, revision: baseline.tree } }), lease);
    const nestedBody = Buffer.from('durable replay bytes');
    try {
      const id = nested(nestedBody);
      expect(readContent(temp.root, id)).toEqual(nestedBody);
      expect(() => nested(nestedBody, lease.runEpoch + 1)).toThrow('lost its protected workspace operation');
    } finally { releaseVersionPin(db, pin); }
    const denied = Buffer.from('never cataloged without a pin');
    expect(() => nested(denied)).toThrow('lost its protected workspace operation');
    expect(() => readContent(temp.root, digest(denied))).toThrow('Missing Conductor object catalog entry');
  } finally { store.close(); }
});
