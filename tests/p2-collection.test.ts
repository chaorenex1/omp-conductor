import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync,
  statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest, git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { contributionObjects, overlayTree } from '../src/collaboration/contribution-replay.ts';
import { PosixWorktree } from '../src/publication/posix-worktree.ts';
import { blobLimit, listContentObjects, readContent, requireContentObjects } from '../src/storage/content-objects.ts';
import { currentGoalFormat, firstVersionGraphFormat, latestControlGoal } from '../src/storage/control-db.ts';
import { merklePageSlots, merklePageTable, visitMerklePages } from '../src/storage/merkle-pages.ts';
import { retainGitLooseSourcesForCapture } from '../src/storage/retained-sources.ts';
import { protectContentWriter, reserveObjectMaintenance } from '../src/storage/workspace-object-maintenance.ts';
import { acquireVersionPin, confirmStagedRevision, discardStagedRevision, initializeVersionBaseline, insertRevision, prepareRevision, prepareVersionStart, releaseVersionPin,
  revisionEntry, stageRevision } from '../src/storage/version-store.ts';
import { collectWorkspaceObjects, reclaimWorkspaceCheckpoints } from '../src/storage/workspace-collection.ts';
import { previewWorkspaceCleanup, removeWorkspaces } from '../src/storage/workspace-management.ts';
import { merkleUpgradeTable } from '../src/storage/workspace-merkle-upgrade.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { registerRecoveryCommands } from '../src/tools/recovery.ts';
import { controlFile, formatTenGraphRows, migrationBaseline, removeFixtureVersionRefs, retainLooseFixtureObjects,
  temporaryInputProject } from './input-upgrade-fixture.ts';

const canCollect = ['linux', 'darwin'].includes(process.platform) || (process.platform === 'win32' && process.arch === 'x64');

async function withArchive(run: (fixture: { root: string; store: WorkspaceStore; control: string; goal: string; baseline: string }) => void | Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-collection-'));
  const store = openWorkspaceStore(root);
  try {
    writeFileSync(join(root, 'source.txt'), 'original project input\n');
    git(root, ['init', '-b', 'fixture', '--template=']).check();
    git(root, ['add', 'source.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial']).check();
    store.start('Archived collection fixture');
    const lease = store.claimCoordinator('lead');
    const baseline = prepareBaseline(root);
    store.setBaseline(baseline, lease);
    store.mutate(board => { board.closed = true; }, lease);
    store.releaseCoordinator(lease);
    await run({ root, store, control: join(root, '.omp', 'conductor'), goal: lease.goalId, baseline: baseline.tree });
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function putRecord(db: Database, goal: string, key: string, result: unknown) {
  db.run('INSERT OR REPLACE INTO workspace_record_receipts VALUES (?,?,?,?,?)', [goal, 'fixture', key, digest(key), JSON.stringify(result)]);
}

test('cleanup previews leave a predecessor control file untouched and require an active upgrade', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-collection-legacy-'));
  try {
    const directory = join(root, '.omp', 'conductor');
    mkdirSync(directory, { recursive: true });
    using db = new Database(join(directory, 'state.db'), { create: true, strict: true });
    db.exec('CREATE TABLE goals (id INTEGER PRIMARY KEY, format INTEGER NOT NULL, snapshot TEXT NOT NULL)');
    const before = db.query('PRAGMA data_version').get();
    expect(() => previewWorkspaceCleanup(root)).toThrow('storage upgrade');
    expect(() => collectWorkspaceObjects(root)).toThrow('storage upgrade');
    expect(db.query('PRAGMA data_version').get()).toEqual(before);
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 0 });
    expect(existsSync(join(directory, 'objects.db'))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.skipIf(!canCollect)('confirms current typed roots, not incidental hashes, and fails closed on writers and corrupt references', () => {
  return withArchive(({ root, store, control, goal }) => {
    const content = contributionObjects(root);
    const released = Buffer.alloc(blobLimit + 1, 'disconnected file');
    const loose = content.write(released);
    const loosePath = join(control, 'objects', loose);
    const keptBytes = Buffer.from('content of a new archived reference');
    const kept = content.write(keptBytes);
    const incidental = content.write(Buffer.alloc(24 * 1024, 'incidental hash in free text'));
    using db = new Database(join(control, 'state.db'), { strict: true });
    putRecord(db, goal, 'prose', { summary: `This digest ${incidental} is just text.` });
    const preview = collectWorkspaceObjects(store);
    expect(preview.candidates).toBe(3);
    const release = protectContentWriter(root);
    try {
      expect(() => collectWorkspaceObjects(store, preview.approval)).toThrow('object writer has not stopped');
      expect(readFileSync(loosePath)).toEqual(released);
      expect(readContent(root, kept)).toEqual(keptBytes);
    } finally { release(); }
    expect(() => collectWorkspaceObjects(store, preview.approval)).toThrow('changed');
    const next = collectWorkspaceObjects(store);
    putRecord(db, goal, 'root', { changes: [{ path: 'retained.txt', object: kept, size: keptBytes.length, mode: 0o100644 }] });
    expect(() => collectWorkspaceObjects(store, next.approval)).toThrow('changed');
    const protectedPreview = collectWorkspaceObjects(store);
    db.exec('CREATE TABLE workspace_unrecognized_root_format (object TEXT)');
    expect(() => collectWorkspaceObjects(store, protectedPreview.approval)).toThrow('Unknown control table');
    expect(readFileSync(loosePath)).toEqual(released);
    db.exec('DROP TABLE workspace_unrecognized_root_format');
    putRecord(db, goal, 'bad', { changes: [{ path: 'missing.txt', object: 'a'.repeat(64), size: 1, mode: 0o100644 }] });
    expect(() => collectWorkspaceObjects(store, protectedPreview.approval)).toThrow('Unverified input history object');
    expect(readFileSync(loosePath)).toEqual(released);
    expect(listContentObjects(root).find(row => row.digest === incidental)?.kind).toBe('blob');
    db.run("DELETE FROM workspace_record_receipts WHERE call_id='bad'");
    const fresh = collectWorkspaceObjects(store);
    using catalogue = new Database(join(control, 'objects.db'), { strict: true });
    const dbFile = join(control, 'objects.db'), walFile = `${dbFile}-wal`;
    const freelist = catalogue.query<{ freelist_count: number }, []>('PRAGMA freelist_count');
    const priorPages = freelist.get()!.freelist_count;
    const fileBytes = (file: string) => statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    const before = { database: fileBytes(dbFile), wal: fileBytes(walFile) };
    const result = collectWorkspaceObjects(store, fresh.approval);
    expect(result.collected).toBe(2);
    expect(result.reusablePages).toBeGreaterThan(priorPages);
    expect(result.reusablePages).toBe(freelist.get()!.freelist_count);
    expect(result.releasedFileBytes).toMatchObject({
      database: before.database - fileBytes(dbFile), wal: before.wal - fileBytes(walFile), loose: released.length,
    });
    expect(result.releasedFileBytes.database).toBe(0);
    expect(readContent(root, kept)).toEqual(keptBytes);
    expect(existsSync(loosePath)).toBe(false);
    expect(listContentObjects(root).some(row => row.digest === incidental)).toBe(false);
    expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('original project input\n');
  });
});

test.skipIf(!canCollect)('keeps referenced sources and revalidates a mixed catalogue retirement after materialization', () =>
  withArchive(async ({ root, store, control, goal }) => {
    const fixtures = ['reachable', 'unreachable-source', 'materialized-source'].map(path => ({
      path, bytes: Buffer.from(`${path}\n`.repeat(512)),
    }));
    const [kept, orphan, promoted] = fixtures;
    const candidates = fixtures.map(({ path, bytes }) => ({
      path, mode: 0o100644, oid: git(root, ['hash-object', '-w', '--stdin'], { input: bytes }).text(),
    }));
    const retained = await retainGitLooseSourcesForCapture(root, store.baseline().repository, candidates, {
      prepareCatalog: () => requireContentObjects(root),
    });
    expect(retained.size).toBe(fixtures.length);
    const keptId = digest(kept.bytes), orphanId = digest(orphan.bytes), promotedId = digest(promoted.bytes);
    using state = new Database(join(control, 'state.db'), { strict: true });
    putRecord(state, goal, 'retained-root', { changes: [
      { path: kept.path, object: keptId, size: kept.bytes.length, mode: 0o100644 },
    ] });
    const initial = collectWorkspaceObjects(store);
    expect(initial).toMatchObject({ candidates: 2, byKind: { retained: { candidates: 2, bytes: orphan.bytes.length + promoted.bytes.length } } });
    expect(readContent(root, promotedId)).toEqual(promoted.bytes);
    expect(() => collectWorkspaceObjects(store, initial.approval)).toThrow('changed');
    state.transaction(() => {
      const token = crypto.randomUUID();
      reserveObjectMaintenance(state, 'collection', token, '');
      state.run('DELETE FROM workspace_object_maintenance WHERE token=?', [token]);
    }).immediate();
    state.exec(`CREATE TRIGGER stop_catalogue_position BEFORE UPDATE OF position ON workspace_object_maintenance
      BEGIN SELECT RAISE(ABORT, 'interrupted after mixed catalogue retirement'); END`);
    const mixed = collectWorkspaceObjects(store);
    expect(mixed.byKind).toMatchObject({ retained: { candidates: 1, bytes: orphan.bytes.length }, blob: { candidates: 1, bytes: promoted.bytes.length } });
    expect(() => collectWorkspaceObjects(store, mixed.approval)).toThrow('interrupted after mixed catalogue retirement');
    const remaining = listContentObjects(root);
    expect(remaining.find(row => row.digest === keptId)?.kind).toBe('retained');
    expect(remaining.some(row => row.digest === orphanId || row.digest === promotedId)).toBe(false);
    state.exec('DROP TRIGGER stop_catalogue_position');
    const replay = collectWorkspaceObjects(store);
    expect(replay.recovering).toBe(true);
    expect(collectWorkspaceObjects(store, replay.approval).collected).toBe(0);
    expect(readContent(root, keptId)).toEqual(kept.bytes);
  }));

test.skipIf(!canCollect)('replays a committed BLOB batch without deleting an identically named replacement', () => {
  return withArchive(({ root, store, control, goal, baseline }) => {
    const content = contributionObjects(root);
    const a = content.write(Buffer.from('first BLOB'));
    const b = content.write(Buffer.from('second BLOB'));
    const bytes = Buffer.alloc(blobLimit + 1, 'pending loose retirement');
    const loose = content.write(bytes);
    const path = join(control, 'objects', loose);
    using state = new Database(join(control, 'state.db'), { strict: true });
    using catalog = new Database(join(control, 'objects.db'), { strict: true });
    const saved = catalog.query<{ id: number; size: number; body: Uint8Array }, [string]>(
      'SELECT id,size,body FROM content_objects WHERE digest=?').get(a)!;
    const initial = collectWorkspaceObjects(store);
    catalog.exec(`CREATE TRIGGER interrupt_blob BEFORE DELETE ON content_objects WHEN OLD.digest='${[a, b].sort()[1]}'
      BEGIN SELECT RAISE(ABORT, 'interrupt inside BLOB batch'); END`);
    expect(() => collectWorkspaceObjects(store, initial.approval)).toThrow('interrupt inside BLOB batch');
    expect(readContent(root, a)).toEqual(Buffer.from('first BLOB'));
    expect(readContent(root, b)).toEqual(Buffer.from('second BLOB'));
    expect(readFileSync(path)).toEqual(bytes);
    catalog.exec('DROP TRIGGER interrupt_blob');
    state.exec(`CREATE TRIGGER interrupt_progress BEFORE UPDATE OF position ON workspace_object_maintenance
      BEGIN SELECT RAISE(ABORT, 'interrupt after BLOB commit'); END`);
    const replay = collectWorkspaceObjects(store);
    expect(replay.recovering).toBe(true);
    expect(() => collectWorkspaceObjects(store, replay.approval)).toThrow('interrupt after BLOB commit');
    expect(listContentObjects(root).some(row => row.digest === a || row.digest === b)).toBe(false);
    expect(readFileSync(path)).toEqual(bytes);
    expect(() => content.write(Buffer.from('cannot add new bytes'))).toThrow('object collection');
    expect(() => store.start('blocked by collection')).toThrow('object collection');
    expect(() => acquireVersionPin(state, store.baseline(), goal, baseline, { purpose: 'collection-test' })).toThrow('object collection');
    catalog.run('INSERT INTO content_objects (id,digest,size,full_kind,body) VALUES (?,?,?,1,?)', [saved.id, a, saved.size, saved.body]);
    state.exec('DROP TRIGGER interrupt_progress');
    expect(() => collectWorkspaceObjects(store, replay.approval)).toThrow('changed');
    const resume = collectWorkspaceObjects(store);
    expect(collectWorkspaceObjects(store, resume.approval)).toMatchObject({
      collected: 1, releasedFileBytes: { loose: bytes.length },
    });
    expect(readContent(root, a)).toEqual(Buffer.from('first BLOB'));
    expect(existsSync(path)).toBe(false);
    expect(listContentObjects(root).some(row => row.digest === b)).toBe(false);
    store.start('writer may now start');
  });
});

test.skipIf(!canCollect)('reciprocal D1 Git bases retain the exact Git proof, not the other descriptor, across retirement replay', () => {
  const root = mkdtempSync(join(tmpdir(), 'conductor-git-delta-cycle-'));
  const store = openWorkspaceStore(root);
  try {
    const size = 4 * blobLimit;
    const gitDir = join(root, '.omp', 'conductor');
    const images = [0x61, 0x62].map(value => {
      const path = `${value}.bin`;
      const body = Buffer.alloc(size, 0x31);
      const fragment = body.subarray(0, 4096);
      fragment.fill(value);
      writeFileSync(join(root, path), body);
      return { path, object: digest(body), size, mode: 0o100644, fragment };
    });
    git(root, ['init', '-b', 'fixture', '--template=']).check();
    git(root, ['-c', 'core.autocrlf=false', 'add', '--', ...images.map(image => image.path)]).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'pair']).check();
    store.start('Reciprocal Git sources');
    const lease = store.claimCoordinator('owner');
    const baseline = prepareBaseline(root);
    store.setBaseline(baseline, lease);
    const pin = store.view().workspace!.gitProtection!;
    store.releaseCoordinator(lease);
    using catalog = new Database(join(gitDir, 'objects.db'), { strict: true });
    using db = new Database(join(gitDir, 'state.db'), { strict: true });
    const content = contributionObjects(root);
    for (const [i, image] of images.entries()) {
      const base = images[1 - i]!;
      const oid = baseline.headTree.entries.find(entry => entry.path === base.path)!.oid;
      const ranges = Buffer.alloc(49);
      ranges[0] = 1;
      ranges.writeBigUInt64LE(BigInt(image.fragment.length), 9);
      ranges.write(content.write(image.fragment), 17, 'hex');
      const header = `D1\n${[image.object, size, 1, base.object, size, size, pin, baseline.head, oid].join('\n')}\n`;
      const seal = createHash('sha256').update(header).update(ranges).digest('hex');
      catalog.run(`INSERT INTO content_deltas
        (digest,size,version,base_kind,base_digest,base_size,visible,git_pin,git_commit,git_oid,ranges,seal)
        VALUES (?,?,1,1,?,?,?,?,?,?,?,?)`, [image.object, size, base.object, size, size, pin, baseline.head, oid, ranges, seal]);
    }
    const { fragment: keptFragment, ...kept } = images[0]!;
    const other = images[1]!;
    putRecord(db, lease.goalId, 'retained-target', { changes: [kept] });
    const cleanup = previewWorkspaceCleanup(root, { id: lease.goalId });
    const scope = new Set([lease.goalId]);
    expect(removeWorkspaces(cleanup, scope, scope)[0]?.state).toBe('removed');
    expect(reclaimWorkspaceCheckpoints(root).pending).toEqual([]);
    const plan = collectWorkspaceObjects(root);
    expect(plan.byKind.delta.candidates).toBe(1);
    catalog.exec(`CREATE TRIGGER stop_before_retirement BEFORE DELETE ON content_deltas
      BEGIN SELECT RAISE(ABORT, 'before reciprocal retirement'); END`);
    expect(() => collectWorkspaceObjects(root, plan.approval)).toThrow('before reciprocal retirement');
    catalog.exec('DROP TRIGGER stop_before_retirement');
    db.exec(`CREATE TRIGGER stop_after_retirement BEFORE UPDATE OF position ON workspace_object_maintenance
      BEGIN SELECT RAISE(ABORT, 'after reciprocal retirement'); END`);
    const retry = collectWorkspaceObjects(root);
    expect(() => collectWorkspaceObjects(root, retry.approval)).toThrow('after reciprocal retirement');
    db.exec('DROP TRIGGER stop_after_retirement');
    const replay = collectWorkspaceObjects(root);
    expect(replay.recovering).toBe(true);
    expect(collectWorkspaceObjects(root, replay.approval).byKind.delta.candidates).toBe(0);
    const now = listContentObjects(root);
    expect(now.find(row => row.digest === other.object)?.kind).toBe('git');
    expect(now.find(row => row.digest === kept.object)?.kind).toBe('delta');
    expect(readContent(root, kept.object).subarray(0, keptFragment.length)).toEqual(keptFragment);
    db.run("DELETE FROM workspace_record_receipts WHERE call_id='retained-target'");
    const last = collectWorkspaceObjects(root);
    expect(collectWorkspaceObjects(root, last.approval).byKind.delta.candidates).toBe(1);
    expect(reclaimWorkspaceCheckpoints(root).pending).toEqual([]);
    expect(db.query('SELECT 1 FROM workspace_git_protections WHERE id=?').get(pin)).toBeNull();
    const dependencies = collectWorkspaceObjects(root);
    collectWorkspaceObjects(root, dependencies.approval);
    const remaining = new Set(listContentObjects(root).map(row => row.digest));
    for (const { object, fragment } of images) {
      expect(remaining.has(object)).toBe(false);
      expect(remaining.has(digest(fragment))).toBe(false);
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

// An independent D1 vector: all targets share one source and one fragment.
function deltaFixture(root: string, catalog: Database) {
  const objects = contributionObjects(root);
  const base = Buffer.alloc(blobLimit + 8192, 'unaltered range');
  const fragment = Buffer.alloc(512, 'edited block');
  const baseId = objects.write(base), fragmentId = objects.write(fragment);
  function descriptor(offset: number, prefix = base.length) {
    const bytes = Buffer.alloc(base.length);
    base.copy(bytes, 0, 0, prefix);
    fragment.copy(bytes, offset);
    const object = digest(bytes);
    const ranges = Buffer.alloc(49);
    ranges[0] = 1;
    ranges.writeBigUInt64LE(BigInt(offset), 1);
    ranges.writeBigUInt64LE(BigInt(fragment.length), 9);
    Buffer.from(fragmentId, 'hex').copy(ranges, 17);
    const seal = createHash('sha256').update(`D1\n${object}\n${bytes.length}\n0\n${baseId}\n${base.length}\n${prefix}\n\n\n\n`)
      .update(ranges).digest('hex');
    catalog.run(`INSERT INTO content_deltas
      (digest,size,version,base_kind,base_digest,base_size,visible,git_pin,git_commit,git_oid,ranges,seal)
      VALUES (?,?,1,0,?,?,?,'','','',?,?)`, [object, bytes.length, baseId, base.length, prefix, ranges, seal]);
    return { bytes, object, seal, image: { object, size: bytes.length, path: 'saved.bin', mode: 0o100644 } };
  }
  return { base, fragment, baseId, fragmentId, descriptor };
}

test.skipIf(!canCollect)('protects complete sources across descriptor batches and archived receipts; counts only descriptor bytes', () =>
  withArchive(({ store, root, control, goal }) => {
    using db = new Database(join(control, 'state.db'), { strict: true });
    using catalog = new Database(join(control, 'objects.db'), { strict: true });
    const { base, fragment, baseId, fragmentId, descriptor } = deltaFixture(root, catalog);
    const kept = descriptor(0);
    putRecord(db, goal, 'delta', { changes: [kept.image] });
    for (let i = 1; i <= 129; i++) descriptor(i * 1024);
    const preview = collectWorkspaceObjects(store);
    expect(preview.candidates).toBe(128);
    expect(preview.byKind.delta).toMatchObject({ candidates: 128, targetBytes: 128 * base.length });
    expect(preview.bytes).toBe(preview.byKind.delta.bytes);
    expect(preview.bytes).toBeLessThan(base.length);
    const pin = acquireVersionPin(db, store.baseline(), goal, store.baseline().tree, { purpose: 'historical-reader' });
    try { expect(() => collectWorkspaceObjects(store, preview.approval)).toThrow('all version readers'); }
    finally { releaseVersionPin(db, pin); }
    const current = collectWorkspaceObjects(store);
    expect(collectWorkspaceObjects(store, current.approval)).toMatchObject({ collected: 128, bytes: current.bytes });
    const last = collectWorkspaceObjects(store);
    expect(last.byKind.delta.candidates).toBe(1);
    expect(collectWorkspaceObjects(store, last.approval).collected).toBe(1);
    expect(collectWorkspaceObjects(store).candidates).toBe(0);
    const cleanup = previewWorkspaceCleanup(root, { id: goal });
    expect(cleanup.workspaces[0]).toMatchObject({ deltaTargetBytes: base.length, fragmentBytes: fragment.length });
    expect(cleanup.workspaces[0].descriptorBytes).toBe(last.bytes);
    expect(cleanup.workspaces[0].sharedBytes).toBeGreaterThanOrEqual(base.length + fragment.length + last.bytes);
    expect(removeWorkspaces(cleanup, new Set([goal]), new Set([goal]))[0].state).toBe('removed');
    const archived = collectWorkspaceObjects(root);
    expect(archived.byKind.delta.candidates).toBe(0);
    collectWorkspaceObjects(root, archived.approval);
    expect(collectWorkspaceObjects(root).candidates).toBe(0);
    expect(readContent(root, kept.object)).toEqual(kept.bytes);
    db.run("DELETE FROM workspace_record_receipts WHERE call_id='delta'");
    const orphan = collectWorkspaceObjects(root);
    expect(collectWorkspaceObjects(root, orphan.approval).byKind.delta.candidates).toBe(1);
    expect(readContent(root, baseId)).toEqual(base);
    expect(readContent(root, fragmentId)).toEqual(fragment);
    const dependencies = collectWorkspaceObjects(root);
    expect(collectWorkspaceObjects(root, dependencies.approval).bytes).toBe(base.length + fragment.length);
  }), 30_000);

test.skipIf(!canCollect)('rejects a damaged non-addressed fragment and stale base proof before retiring unrelated storage', () =>
  withArchive(({ store, root, control, goal }) => {
    using db = new Database(join(control, 'state.db'), { strict: true });
    using catalog = new Database(join(control, 'objects.db'), { strict: true });
    const { descriptor, fragmentId, baseId, fragment, base } = deltaFixture(root, catalog);
    const target = descriptor(4096);
    putRecord(db, goal, 'delta', { changes: [target.image] });
    const orphan = contributionObjects(root).write(Buffer.from('unrelated'));
    const preview = collectWorkspaceObjects(store);
    catalog.run('UPDATE content_objects SET body=zeroblob(size) WHERE digest=?', [fragmentId]);
    expect(() => collectWorkspaceObjects(store, preview.approval)).toThrow();
    expect(() => previewWorkspaceCleanup(root, { id: goal })).toThrow();
    catalog.run('UPDATE content_objects SET body=? WHERE digest=?', [fragment, fragmentId]);
    const path = join(control, 'objects', baseId);
    writeFileSync(`${path}.new`, base);
    renameSync(`${path}.new`, path);
    expect(() => collectWorkspaceObjects(store, preview.approval)).toThrow('changed');
    expect(readContent(root, orphan).toString()).toBe('unrelated');
    expect(readContent(root, target.object)).toEqual(target.bytes);
  }));

test.skipIf(!canCollect)('an interrupted uncommitted retirement cannot follow the same digest to a different seal', () =>
  withArchive(({ store, root, control }) => {
    using catalog = new Database(join(control, 'objects.db'), { strict: true });
    const { descriptor, base, fragment } = deltaFixture(root, catalog);
    const offset = base.length - fragment.length;
    const original = descriptor(offset);
    const preview = collectWorkspaceObjects(store);
    catalog.exec(`CREATE TRIGGER interrupt_delta BEFORE DELETE ON content_deltas
      BEGIN SELECT RAISE(ABORT, 'before descriptor retirement'); END`);
    expect(() => collectWorkspaceObjects(store, preview.approval)).toThrow('before descriptor retirement');
    catalog.exec('DROP TRIGGER interrupt_delta');
    const interrupted = collectWorkspaceObjects(store);
    expect(interrupted.byKind.delta.candidates).toBe(1);
    catalog.run('DELETE FROM content_deltas WHERE digest=?', [original.object]);
    const replacement = descriptor(offset, offset);
    expect(replacement.object).toBe(original.object);
    expect(replacement.seal).not.toBe(original.seal);
    expect(() => collectWorkspaceObjects(store, interrupted.approval)).toThrow('changed');
    const resume = collectWorkspaceObjects(store);
    expect(resume).toMatchObject({ candidates: 0, bytes: 0, recovering: true });
    expect(collectWorkspaceObjects(store, resume.approval).collected).toBe(0);
    expect(readContent(root, replacement.object)).toEqual(original.bytes);
  }));

test.skipIf(!canCollect)('replay skips a committed descriptor batch, including same-name regenerated content', () =>
  withArchive(({ store, root, control }) => {
    using db = new Database(join(control, 'state.db'), { strict: true });
    using catalog = new Database(join(control, 'objects.db'), { strict: true });
    const { descriptor, base, fragment } = deltaFixture(root, catalog);
    const offset = base.length - fragment.length;
    const before = descriptor(offset);
    db.transaction(() => {
      const token = crypto.randomUUID();
      reserveObjectMaintenance(db, 'collection', token, '');
      db.run('DELETE FROM workspace_object_maintenance WHERE token=?', [token]);
    }).immediate();
    db.exec(`CREATE TRIGGER interrupt_progress BEFORE UPDATE OF position ON workspace_object_maintenance
      BEGIN SELECT RAISE(ABORT, 'after descriptor retirement'); END`);
    const first = collectWorkspaceObjects(store);
    expect(() => collectWorkspaceObjects(store, first.approval)).toThrow('after descriptor retirement');
    const empty = collectWorkspaceObjects(store);
    expect(empty).toMatchObject({ recovering: true, candidates: 0, bytes: 0 });
    const replacement = descriptor(offset, offset);
    expect(replacement.object).toBe(before.object);
    expect(replacement.seal).not.toBe(before.seal);
    db.exec('DROP TRIGGER interrupt_progress');
    expect(() => collectWorkspaceObjects(store, empty.approval)).toThrow('changed');
    const replay = collectWorkspaceObjects(store);
    expect(replay).toMatchObject({ recovering: true, candidates: 0, bytes: 0 });
    expect(collectWorkspaceObjects(store, replay.approval)).toMatchObject({ collected: 0, bytes: 0 });
    expect(readContent(root, before.object)).toEqual(before.bytes);
    expect(collectWorkspaceObjects(store).byKind.delta.candidates).toBe(1);
  }));

test.skipIf(!canCollect)('checks native leases and manifests rather than retaining path-like digests', () => {
  return withArchive(({ root, store, control, baseline }) => {
    const content = contributionObjects(root);
    const data = Buffer.from('retained by native manifest only');
    const kept = content.write(data);
    const orphan = content.write(Buffer.from('the digest is merely a native path'));
    const number = (n: number) => {
      const bytes = Buffer.alloc(8);
      bytes.writeBigUInt64LE(BigInt(n));
      return bytes;
    };
    const text = (value: string) => {
      const bytes = Buffer.from(value);
      return Buffer.concat([number(bytes.length), bytes]);
    };
    const journalDir = join(control, 'checkpoints');
    mkdirSync(journalDir, { recursive: true });
    const group = 'archive-group';
    const manifest = Buffer.concat([Buffer.from('OMPC02'), text(baseline), text(group),
      number(1), number(1), number(5), number(1), text(orphan), text(kept),
      number(data.length), number(0o100644), number(4), number(1), Buffer.of(1), number(0)]);
    const checkpoint = digest(manifest);
    writeFileSync(join(journalDir, `${checkpoint}.checkpoint`), manifest);
    const nativeKey = digest(`${baseline}\0${group}`);
    const leaseName = `${nativeKey}.lease`;
    writeFileSync(join(journalDir, leaseName), '');
    const tail = join(journalDir, `${nativeKey}.tail`);
    const savedTail = Buffer.concat([Buffer.from('OMPT01'), number(1), number(1), text(checkpoint), Buffer.of(1)]);
    const tailBytes = Buffer.concat([savedTail, Buffer.from(digest(savedTail))]);
    writeFileSync(tail, tailBytes);
    const preview = collectWorkspaceObjects(store);
    expect(preview.candidates).toBe(1);
    if (process.platform !== 'win32') {
      const directory = new PosixWorktree(journalDir);
      try {
        const fd = directory.child(directory.rootFd, leaseName, 'update')!;
        try {
          directory.serialize(fd);
          expect(() => collectWorkspaceObjects(store, preview.approval)).toThrow('native journal owner stopped');
          expect(readContent(root, orphan)).toEqual(Buffer.from('the digest is merely a native path'));
        } finally { closeSync(fd); }
      } finally { directory.close(); }
    }
    writeFileSync(tail, 'damaged unconfirmed tail');
    expect(() => collectWorkspaceObjects(store, preview.approval)).toThrow(/native tail/i);
    expect(readContent(root, orphan)).toEqual(Buffer.from('the digest is merely a native path'));
    writeFileSync(tail, tailBytes);
    const refreshed = collectWorkspaceObjects(store);
    expect(collectWorkspaceObjects(store, refreshed.approval).collected).toBe(1);
    expect(readContent(root, kept)).toEqual(data);
    expect(listContentObjects(root).some(row => row.digest === orphan)).toBe(false);
  });
});

const stageSignal = new AbortController().signal;
const noProgress = () => {};
const pageMapping = (db: Database, goal: string, revision: string) => db.query<{ mapping: string }, [string, string]>(
  'SELECT mapping FROM workspace_version_roots WHERE goal_id=? AND revision=?').get(goal, revision)!.mapping;
const findPage = (db: Database, id: string) => db.query<{ body: Uint8Array }, [string]>(
  `SELECT body FROM ${merklePageTable} WHERE digest=?`).get(id);

test.skipIf(!canCollect)('blocks collection during unsealed publication and retains the sealed delta including its sources', () =>
  withArchive(({ root, store, control, goal }) => {
    using db = new Database(join(control, 'state.db'), { strict: true });
    using catalog = new Database(join(control, 'objects.db'), { strict: true });
    const { descriptor } = deltaFixture(root, catalog);
    const target = descriptor(4096);
    const base = store.baseline(), before = overlayTree(base.entries, []);
    const prepared = prepareRevision(base, 'saving', overlayTree(base.entries, [target.image]), {
      goalId: goal, parent: base.tree, before, source: { kind: 'fixture', id: 'saving' },
    });
    let active = false;
    stageRevision(db, prepared, stageSignal, () => {
      expect(() => collectWorkspaceObjects(store)).toThrow('unsealed version writers');
      active = true;
    });
    expect(active).toBe(true);
    expect(collectWorkspaceObjects(store).candidates).toBe(0);
    expect(readContent(root, target.object)).toEqual(target.bytes);
    discardStagedRevision(db, 'saving', goal);
    expect(collectWorkspaceObjects(store).byKind.delta.candidates).toBe(1);
  }));

test.skipIf(!canCollect)('retains detached history and a stage after publication rollback while collecting a discarded root', () =>
  withArchive(({ root, store, control, goal }) => {
    using db = new Database(join(control, 'state.db'), { strict: true });
    const base = store.baseline();
    const content = contributionObjects(root);
    const prepare = (revision: string) => {
      const bytes = Buffer.from(`new file for ${revision}`);
      const object = content.write(bytes);
      const entries = overlayTree(base.entries, [{ path: `${revision}.txt`, mode: 0o100644, object, size: bytes.length }]);
      return { bytes, object, prepared: prepareVersionStart(base, revision, entries, goal, { kind: 'fixture', id: revision }) };
    };
    const old = prepare('detached'), staged = prepare('publish'), orphan = prepare('discarded');
    insertRevision(db, old.prepared);
    const receipt = stageRevision(db, staged.prepared, stageSignal, noProgress);
    stageRevision(db, orphan.prepared, stageSignal, noProgress);
    const orphanPage = pageMapping(db, goal, 'discarded');
    const orphanSize = findPage(db, orphanPage)!.body.byteLength;
    discardStagedRevision(db, 'discarded', goal);
    const publish = () => confirmStagedRevision(db, receipt);
    expect(() => db.transaction(() => { publish(); throw new Error('publish rolled back'); }).immediate()).toThrow('publish rolled back');
    expect(() => revisionEntry(db, base, 'publish', 'publish.txt', goal)).toThrow('UNKNOWN_REVISION');

    const pin = acquireVersionPin(db, base, goal, 'detached', { purpose: 'historical page reader' });
    try { expect(() => collectWorkspaceObjects(store)).toThrow('all version readers'); }
    finally { releaseVersionPin(db, pin); }
    const preview = collectWorkspaceObjects(store);
    expect(preview).toMatchObject({ candidates: 1, merklePages: { candidates: 1, bytes: orphanSize } });
    const result = collectWorkspaceObjects(store, preview.approval);
    expect(result).toMatchObject({ collected: 1, merklePages: { candidates: 1, bytes: orphanSize } });
    expect(findPage(db, orphanPage)).toBeNull();
    expect(listContentObjects(root).some(row => row.digest === orphan.object)).toBe(false);
    expect(revisionEntry(db, base, 'detached', 'detached.txt', goal)?.object).toBe(old.object);
    expect(readContent(root, old.object)).toEqual(old.bytes);
    db.transaction(publish).immediate();
    expect(revisionEntry(db, base, 'publish', 'publish.txt', goal)?.object).toBe(staged.object);
    expect(readContent(root, staged.object)).toEqual(staged.bytes);
  }));

test.skipIf(!canCollect)('/collect-team previews page-only work and refuses a page referenced during confirmation', () =>
  withArchive(async ({ root, store, control, goal }) => {
    using db = new Database(join(control, 'state.db'), { strict: true });
    const base = store.baseline();
    const entry = { ...base.entries.find(entry => entry.path === 'source.txt')!, path: 'alternate.txt' };
    const entries = overlayTree(base.entries, [entry]);
    const stage = (revision: string) => stageRevision(db, prepareVersionStart(base, revision, entries, goal,
      { kind: 'fixture', id: revision }), stageSignal, noProgress);
    stage('discarded');
    const id = pageMapping(db, goal, 'discarded');
    const page = findPage(db, id)!;
    discardStagedRevision(db, 'discarded', goal);
    type Command = Parameters<ExtensionAPI['registerCommand']>[1];
    let handler: Command['handler'] | undefined;
    registerRecoveryCommands({ registerCommand(name: string, command: Command) {
      if (name === 'collect-team') handler = command.handler;
    } } as unknown as ExtensionAPI, () => store);
    const messages: string[] = [], confirmations: string[] = [];
    let reference = true;
    const run = (hasUI: boolean) => handler!('', { cwd: root, hasUI, ui: {
      notify(text: string) { messages.push(text); },
      async confirm(_title: string, text: string) {
        confirmations.push(text);
        if (reference) stage('new-reference');
        return true;
      },
    } } as unknown as Parameters<Command['handler']>[1]);

    await run(false);
    expect(confirmations).toEqual([]);
    expect(messages.at(-1)).toContain(`Merkle 页 1 个 / ${page.body.byteLength} 字节`);
    expect(findPage(db, id)).not.toBeNull();

    await run(true);
    expect(confirmations.at(-1)).toContain('Merkle 页 1 个');
    expect(messages.at(-1)).toMatch(/Collection refused:.*changed/i);
    expect(findPage(db, id)).not.toBeNull();

    discardStagedRevision(db, 'new-reference', goal);
    reference = false;
    await run(true);
    expect(messages.at(-1)).toContain('另已清理 Merkle 页 1 个');
    expect(findPage(db, id)).toBeNull();
  }));

test.skipIf(!canCollect)('rolls back interrupted page retirement and resumes only the approved page batch', () =>
  withArchive(({ store, control, goal }) => {
    using db = new Database(join(control, 'state.db'), { strict: true });
    const base = store.baseline(), entry = base.entries.find(entry => entry.path === 'source.txt')!;
    const leaves = ['discarded-a', 'discarded-b'].map(revision => {
      const tree = overlayTree(base.entries, [{ ...entry, path: `${revision}.txt` }]);
      const prepared = prepareVersionStart(base, revision, tree, goal, { kind: 'fixture', id: revision });
      stageRevision(db, prepared, stageSignal, noProgress);
      const page = pageMapping(db, goal, revision);
      discardStagedRevision(db, revision, goal);
      return page;
    }).sort();
    db.exec(`CREATE TRIGGER interrupt_page_retirement BEFORE DELETE ON ${merklePageTable} WHEN OLD.digest='${leaves[1]}'
      BEGIN SELECT RAISE(ABORT, 'interrupt page retirement'); END`);
    const first = collectWorkspaceObjects(store);
    expect(first).toMatchObject({ candidates: 0, merklePages: { candidates: 2 } });
    expect(() => collectWorkspaceObjects(store, first.approval)).toThrow('interrupt page retirement');
    expect(leaves.map(id => !!findPage(db, id))).toEqual([true, true]);

    db.exec('DROP TRIGGER interrupt_page_retirement');
    const resume = collectWorkspaceObjects(store);
    expect(resume).toMatchObject({ recovering: true, merklePages: first.merklePages });
    expect(collectWorkspaceObjects(store, resume.approval)).toMatchObject({ collected: 0, merklePages: first.merklePages });
    expect(leaves.map(id => findPage(db, id))).toEqual([null, null]);
    expect(collectWorkspaceObjects(store)).toMatchObject({ recovering: false, merklePages: { candidates: 0, bytes: 0 } });
    expect(revisionEntry(db, base, base.tree, entry.path, goal)?.object).toBe(entry.object);
  }));

test.skipIf(!canCollect)('refuses collection for a migration cursor, a bad leaf and a missing child', () =>
  withArchive(({ root, store, control, goal }) => {
    using db = new Database(join(control, 'state.db'), { strict: true });
    const base = store.baseline(), entry = base.entries.find(entry => entry.path === 'source.txt')!;
    const tree = overlayTree(base.entries, Array.from({ length: merklePageSlots + 1 }, (_, i) => ({ ...entry, path: `page-${i}.txt` })));
    insertRevision(db, prepareVersionStart(base, 'history', tree, goal, { kind: 'fixture', id: 'history' }));
    const mapping = pageMapping(db, goal, 'history');
    const pages: string[] = [];
    visitMerklePages(db, [mapping], { markPage(id) { pages.push(id); }, markObject() {} });
    // Visit order is preorder; the final visited page is a leaf below the root.
    const child = pages.at(-1)!;
    expect(child).not.toBe(mapping);
    const original = findPage(db, child)!.body;
    const content = contributionObjects(root);
    const orphan = content.write(Buffer.from('orphan in damaged archive'));
    const initial = collectWorkspaceObjects(store);
    expect(initial.candidates).toBe(1);
    db.exec(`CREATE TABLE IF NOT EXISTS ${merkleUpgradeTable} (goal_id TEXT NOT NULL, source_digest TEXT NOT NULL,
      revision TEXT NOT NULL, staged INTEGER NOT NULL, root_seal TEXT NOT NULL, upgrade_batch TEXT NOT NULL,
      PRIMARY KEY(goal_id,revision,staged)) WITHOUT ROWID`);
    db.run(`INSERT INTO ${merkleUpgradeTable} SELECT goal_id,?,revision,0,seal,? FROM workspace_version_roots
      WHERE goal_id=? AND revision=?`, [digest('original migration source'), crypto.randomUUID(), goal, 'history']);
    expect(() => collectWorkspaceObjects(store, initial.approval)).toThrow('interrupted Merkle migration');
    db.run(`DELETE FROM ${merkleUpgradeTable} WHERE goal_id=?`, [goal]);
    db.run(`UPDATE ${merklePageTable} SET body=? WHERE digest=?`, [Buffer.from('invalid leaf body'), child]);
    expect(() => collectWorkspaceObjects(store)).toThrow(/Merkle page digest differs|invalid Merkle page/i);
    db.run(`DELETE FROM ${merklePageTable} WHERE digest=?`, [child]);
    expect(() => collectWorkspaceObjects(store)).toThrow(/missing.*page/i);
    expect(readContent(root, orphan).toString()).toBe('orphan in damaged archive');

    db.run(`INSERT INTO ${merklePageTable} VALUES (?,?)`, [child, original]);
    const repaired = collectWorkspaceObjects(store);
    expect(collectWorkspaceObjects(store, repaired.approval).collected).toBe(1);
    expect(readContent(root, entry.object!).length).toBe(entry.size);
  }));

test.skipIf(!canCollect)('settles a failed format-10 cutover after the source closes and a later goal is archived', () => {
  using project = temporaryInputProject();
  const { root } = project;
  const original = migrationBaseline(root);
  const store = openWorkspaceStore(root);
  try {
    store.start('Original format-10 goal');
    const old = store.claimCoordinator('original-owner');
    store.setBaseline(original, old);
    store.releaseCoordinator(old);
    using db = new Database(controlFile(root), { strict: true });
    const { id } = latestControlGoal(db).get()!;
    // Set up a predecessor with its original proof encoder, before any additive import roots exist.
    db.transaction(() => {
      for (const table of ['workspace_version_roots', 'workspace_versions', 'workspace_version_entries',
        'workspace_version_stage_chunks', 'workspace_version_baselines']) db.run(`DELETE FROM ${table} WHERE goal_id=?`, [old.goalId]);
      db.run('UPDATE goals SET goal_format=? WHERE id=?', [firstVersionGraphFormat, id]);
      initializeVersionBaseline(db, original, old.goalId);
    }).immediate();
    db.exec(`CREATE TRIGGER interrupt_format_switch BEFORE UPDATE OF goal_format ON goals
      WHEN OLD.goal_format=${firstVersionGraphFormat} AND NEW.goal_format=${currentGoalFormat}
      BEGIN SELECT RAISE(ABORT, 'interrupted format switch'); END`);
    expect(() => store.claimCoordinator('interrupted-upgrade-owner')).toThrow('interrupted format switch');
    const imported = pageMapping(db, old.goalId, original.tree);
    const backup = db.query<{ backup: string }, [string]>(
      "SELECT backup FROM workspace_input_upgrades WHERE goal_id=? AND state='abandoned'").get(old.goalId)!;
    const saved = JSON.parse(backup.backup) as { directory: string };
    const backups = join(root, '.omp', 'conductor', 'input-history-backups');
    const manifest = join(backups, saved.directory, 'audit.json');
    const originalManifest = readFileSync(manifest);

    // The format-10 launcher can close its own goal without activating the newer cursor.
    db.run(`UPDATE goals SET snapshot=json_set(snapshot,'$.board.closed',json('true')) WHERE id=? AND goal_format=?`,
      [id, firstVersionGraphFormat]);
    writeFileSync(join(root, 'base.txt'), 'later workspace content\n');
    git(root, ['add', 'base.txt']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false',
      'commit', '-m', 'Later workspace input']).check();
    store.start('Later goal');
    const current = store.claimCoordinator('later-owner');
    store.setBaseline(prepareBaseline(root), current);
    store.mutate(board => { board.closed = true; }, current);
    store.releaseCoordinator(current);
    const originalGraph = formatTenGraphRows(db);

    const unknown = join(backups, 'unexpected-backup');
    mkdirSync(unknown);
    expect(() => collectWorkspaceObjects(store)).toThrow('Unregistered input history backup');
    rmdirSync(unknown);
    const { seal } = db.query<{ seal: string }, [string, string]>(
      'SELECT seal FROM workspace_version_roots WHERE goal_id=? AND revision=?').get(old.goalId, original.tree)!;
    db.run('UPDATE workspace_version_roots SET seal=? WHERE goal_id=? AND revision=?', [digest('different sealing attempt'), old.goalId, original.tree]);
    expect(() => collectWorkspaceObjects(store)).toThrow('interrupted Merkle migration');
    expect(findPage(db, imported)).not.toBeNull();
    db.run('UPDATE workspace_version_roots SET seal=? WHERE goal_id=? AND revision=?', [seal, old.goalId, original.tree]);
    const preview = collectWorkspaceObjects(store);
    expect(preview).toMatchObject({ abandonedMerkleCutovers: 1, merklePages: { candidates: 1 } });
    expect(findPage(db, imported)).not.toBeNull();
    expect(collectWorkspaceObjects(store, preview.approval)).toMatchObject({ abandonedMerkleCutovers: 1, merklePages: { candidates: 1 } });
    expect(findPage(db, imported)).toBeNull();
    expect(formatTenGraphRows(db)).toEqual(originalGraph);
    expect(readFileSync(manifest)).toEqual(originalManifest);
    expect(revisionEntry(db, original, original.tree, 'base.txt', old.goalId)?.object).toBe(original.entries[0]!.object);
    expect(readContent(root, original.entries[0]!.object!).toString()).toBe('original user content\n');
    expect(collectWorkspaceObjects(store)).toMatchObject({ abandonedMerkleCutovers: 0 });
  } finally { store.close(); }
});

test.skipIf(process.platform !== 'linux' && process.platform !== 'darwin').each([3, 5, 6] as const)('POSIX collection protects format-%d archives', format => {
  const worktree = mkdtempSync(join(tmpdir(), 'conductor-posix-collection-'));
  let store: WorkspaceStore | undefined;
  try {
    const root = join(worktree, 'project');
    mkdirSync(root);
    writeFileSync(join(root, 'source.txt'), 'archived project data\n');
    git(worktree, ['init', '-b', 'fixture', '--template=']).check();
    git(worktree, ['add', '--', 'project']).check();
    git(worktree, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'initial']).check();
    store = openWorkspaceStore(root);
    store.start('Closed project');
    const baseline = prepareBaseline(root, { legacyCapture: true });
    store.setBaseline(baseline);
    const archive = store;
    const objects = contributionObjects(root);
    const legacyBytes = Buffer.alloc(blobLimit + 1, 'evidence referenced only by the migrated archive');
    const legacyObject = objects.write(legacyBytes);
    using db = new Database(join(root, '.omp', 'conductor', 'state.db'), { strict: true });
    if (format < 6) {
      retainLooseFixtureObjects(root);
      removeFixtureVersionRefs(db);
      db.run(`UPDATE goals SET goal_format=?, snapshot=json_set(json_remove(snapshot,'$.board.workspace.inputHistory'),'$.board.freeze',json(?))`,
        [format, JSON.stringify({ id: 'former-freeze', state: 'blocked', evidence: [legacyObject] })]);
      if (format === 3) db.exec(`UPDATE goals SET snapshot=json_set(json_remove(snapshot,'$.board.workspace.realRev'),
        '$.board.workspace.phase','P1','$.board.workspace.p2',json('true'))`);
    }
    const lease = archive.claimCoordinator('ArchiveLead');
    const objectDir = join(root, '.omp', 'conductor', 'objects');
    const blob = Buffer.from('disconnected BLOB');
    const blobId = objects.write(blob);
    const contents = Buffer.alloc(blobLimit + 1, 'disconnected loose object');
    const orphanId = objects.write(contents);
    const orphan = join(objectDir, orphanId);
    const hardlinkBytes = Buffer.alloc(blobLimit + 1, 'aliased inode');
    const hardlink = join(objectDir, objects.write(hardlinkBytes));
    const historicalBytes = Buffer.from('bytes reachable only from the version index');
    const historical = objects.write(historicalBytes);
    const version = 'historical-candidate';
    const versionTree = overlayTree(baseline.entries, [
      { path: 'historical.txt', mode: 0o100644, object: historical, size: historicalBytes.length },
    ]);
    archive.mutate((board, database) => {
      insertRevision(database, prepareVersionStart(baseline, version, versionTree, lease.goalId, { kind: 'historical', id: version }));
      board.closed = true;
    }, lease);
    archive.releaseCoordinator(lease);
    const pin = acquireVersionPin(db, baseline, lease.goalId, version, { purpose: 'collection-test' });
    try { expect(() => collectWorkspaceObjects(archive)).toThrow('all version readers'); }
    finally { releaseVersionPin(db, pin); }
    if (format === 6) {
      db.run(`INSERT INTO goals
        SELECT 0,6,json_set(json_remove(snapshot,'$.board.workspace.inputHistory'),
          '$.board.workspace.goalId','an-older-archive','$.board.supervision',json(?),
          '$.board.executions',json('[{"id":"still-writing","active":{},"history":[]}]'))
        FROM goals WHERE id=1`, [JSON.stringify({ history: [], current: { evidence: [legacyObject] } })]);
      expect(() => collectWorkspaceObjects(archive)).toThrow('all writers');
      db.exec("UPDATE goals SET snapshot=json_remove(snapshot,'$.board.executions') WHERE id=0");
    }
    linkSync(hardlink, join(worktree, 'retained-link'));
    const target = join(worktree, 'symlink-target');
    const targetBytes = 'externally owned object';
    writeFileSync(target, targetBytes);
    const symlink = join(objectDir, digest(targetBytes));
    symlinkSync(target, symlink);

    const lock = new PosixWorktree(baseline.repository.worktree);
    try {
      lock.serialize();
      expect(() => collectWorkspaceObjects(archive)).toThrow('Cannot acquire the worktree publication lock');
    } finally { lock.close(); }
    db.exec('CREATE TABLE workspace_publication_plans (goal_id TEXT, batch_id TEXT, payload TEXT)');
    db.run('INSERT INTO workspace_publication_plans VALUES (?,?,?)', [lease.goalId, 'outstanding-writeback',
      JSON.stringify({ kind: 'writeback', state: 'applying' })]);
    expect(() => collectWorkspaceObjects(archive)).toThrow('all publication journals');
    db.exec("UPDATE workspace_publication_plans SET payload=json_set(payload,'$.state','aborted')");
    if (format < 6) {
      const backups = join(root, '.omp', 'conductor', 'input-history-backups');
      const backup = join(backups, readdirSync(backups)[0]!, 'state.db');
      renameSync(backup, `${backup}.unavailable`);
      expect(() => collectWorkspaceObjects(archive)).toThrow('Unverified input history backup');
      expect(readFileSync(orphan)).toEqual(contents);
      expect(readContent(root, blobId)).toEqual(blob);
      renameSync(`${backup}.unavailable`, backup);
    }
    const preview = collectWorkspaceObjects(archive);
    expect(preview).toMatchObject({ candidates: 2, bytes: contents.length + blob.length,
      byKind: { blob: { candidates: 1, bytes: blob.length }, loose: { candidates: 1, bytes: contents.length } } });
    writeFileSync(`${orphan}.replacement`, contents);
    renameSync(`${orphan}.replacement`, orphan);
    expect(() => collectWorkspaceObjects(archive, preview.approval)).toThrow('changed');
    expect(readFileSync(orphan)).toEqual(contents);
    const fresh = collectWorkspaceObjects(archive);
    expect(collectWorkspaceObjects(archive, fresh.approval)).toMatchObject({ collected: 2 });
    expect(listContentObjects(root).some(row => row.digest === blobId || row.digest === orphanId)).toBe(false);
    expect(existsSync(orphan)).toBe(false);
    expect(readFileSync(hardlink)).toEqual(hardlinkBytes);
    expect(readFileSync(symlink, 'utf8')).toBe(targetBytes);
    expect(readContent(root, legacyObject)).toEqual(legacyBytes);
    expect(readContent(root, historical)).toEqual(historicalBytes);
    const original = baseline.entries.find(entry => entry.path === 'source.txt')!;
    expect(objects.read(original).toString()).toBe('archived project data\n');
  } finally {
    store?.close();
    rmSync(worktree, { recursive: true, force: true });
  }
});

test.skipIf(!['linux', 'darwin'].includes(process.platform) && !(process.platform === 'win32' && process.arch === 'x64'))
  .each(['missing', 'replacement'] as const)('settles an interrupted loose retirement without touching a %s name', changed => {
    const root = mkdtempSync(join(tmpdir(), 'conductor-catalogue-collection-'));
    const store = openWorkspaceStore(root);
    try {
      writeFileSync(join(root, 'source.txt'), 'retained archive data\n');
      git(root, ['init', '-b', 'fixture', '--template=']).check();
      git(root, ['add', 'source.txt']).check();
      git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial']).check();
      store.start('Closed hybrid archive');
      const lease = store.claimCoordinator('lead');
      const baseline = prepareBaseline(root, { legacyCapture: true });
      store.setBaseline(baseline, lease);
      const bytes = Buffer.alloc(blobLimit + 1, 'unreferenced original');
      const id = contributionObjects(root).write(bytes);
      const control = join(root, '.omp', 'conductor');
      const object = join(control, 'objects', id);
      store.mutate(board => { board.closed = true; }, lease);
      store.releaseCoordinator(lease);

      using db = new Database(join(control, 'objects.db'), { strict: true });
      db.exec(`CREATE TRIGGER interrupt_retirement BEFORE DELETE ON content_objects WHEN OLD.digest='${id}'
        BEGIN SELECT RAISE(ABORT, 'interrupted after physical unlink'); END`);
      const preview = collectWorkspaceObjects(store);
      expect(preview).toMatchObject({ candidates: 1, byKind: { loose: { candidates: 1 } } });
      expect(() => collectWorkspaceObjects(store, preview.approval)).toThrow('interrupted after physical unlink');
      expect(existsSync(object)).toBe(false);
      expect(listContentObjects(root).find(row => row.digest === id)?.kind).toBe('loose');
      expect(() => store.start('Must wait for retirement')).toThrow(/object collection/);

      if (changed === 'replacement') writeFileSync(object, bytes);
      db.exec('DROP TRIGGER interrupt_retirement');
      const recovered = collectWorkspaceObjects(store);
      expect(collectWorkspaceObjects(store, recovered.approval)).toMatchObject({ collected: changed === 'replacement' ? 0 : 1 });
      if (changed === 'replacement') expect(readFileSync(object)).toEqual(bytes);
      else expect(listContentObjects(root).some(row => row.digest === id)).toBe(false);
      expect(readContent(root, baseline.entries[0].object!)).toEqual(Buffer.from('retained archive data\n'));
      store.start('Catalogue can be used after recovery');
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
