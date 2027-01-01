import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest, directoryIdentity } from '../src/baseline/baseline-git.ts';
import { initializeContentObjects, readContent, writeContent } from '../src/storage/content-objects.ts';
import { controlGoal, currentGoalFormat, openControlDb, readControlBoard, upgradeExistingControl } from '../src/storage/control-db.ts';
import { finishObjectUpgrade } from '../src/storage/object-upgrade.ts';
import { deferFirstObjectCatalog } from '../src/storage/object-bootstrap.ts';
import { processIdentity } from '../src/storage/process-identity.ts';
import { protectContentWriter } from '../src/storage/workspace-object-maintenance.ts';

const body = Buffer.from('immutable predecessor bytes');
const object = digest(body);
const oldFull = `CREATE TABLE content_objects(id INTEGER PRIMARY KEY, digest TEXT NOT NULL UNIQUE, size INTEGER NOT NULL,
  kind INTEGER NOT NULL, body BLOB, CHECK(size>=0 AND ((kind=0 AND body IS NULL) OR (kind=1 AND typeof(body)='blob' AND length(body)=size))))`;

function project() {
  const root = mkdtempSync(join(tmpdir(), 'conductor-object-upgrade-'));
  const dir = join(root, '.omp', 'conductor');
  mkdirSync(join(dir, 'objects'), { recursive: true });
  return { root, dir, state: join(dir, 'state.db'), catalog: join(dir, 'objects.db'),
    [Symbol.dispose]() { rmSync(root, { recursive: true, force: true }); } };
}

function previousCatalog(file: string) {
  using db = new Database(file);
  db.exec(`PRAGMA journal_mode=WAL; ${oldFull}`);
  db.run('INSERT INTO content_objects VALUES(11,?,?,1,?)', [object, body.length, body]);
}

function previousControl(p: { root: string; state: string }) {
  using db = new Database(p.state);
  db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE goals(id INTEGER PRIMARY KEY, format INTEGER NOT NULL, snapshot TEXT NOT NULL);
    CREATE UNIQUE INDEX goals_team ON goals(json_extract(snapshot,'$.board.workspace.goalId')) WHERE json_valid(snapshot);
    CREATE TABLE workspace_receipts(goal_id TEXT,attempt_id TEXT,key TEXT,payload TEXT,PRIMARY KEY(goal_id,attempt_id,key));
    INSERT INTO workspace_receipts VALUES('one','coordinator','original','retained receipt');`);
  const board = { goal: 'Retained project', closed: false, paused: false, decisions: ['original decision'], tickets: [] };
  const workspace = { protocol: 1, root: p.root, rootIdentity: directoryIdentity(p.root), goalId: 'one', runEpoch: 3, goalRev: 2,
    inputHistory: { batch: 'original-input', realCount: 1, externalCount: 1, identitySequence: 1 } };
  const snapshot = JSON.stringify({ board: { ...board, workspace } });
  db.run('INSERT INTO goals VALUES(1,11,?),(2,9,?)', [snapshot, JSON.stringify({ board: { ...board, closed: true,
    workspaceRemoved: { goalId: 'removed', at: 42 } } })]);
  return snapshot;
}

test('standalone v0 requires explicit initialization and retains both original object kinds and row ids', () => {
  using p = project();
  previousCatalog(p.catalog);
  const loose = Buffer.from('original loose file');
  writeFileSync(join(p.dir, 'objects', digest(loose)), loose);
  using db = new Database(p.catalog);
  db.run('INSERT INTO content_objects VALUES(18,?,?,0,NULL)', [digest(loose), loose.length]);
  expect(() => readContent(p.root, object)).toThrow(/schema/);
  initializeContentObjects(p.root);
  expect(readContent(p.root, object)).toEqual(body);
  expect(readContent(p.root, digest(loose))).toEqual(loose);
  expect(db.query('SELECT id,full_kind FROM content_objects ORDER BY id').values()).toEqual([[11, 1], [18, 0]]);
  expect(existsSync(p.state)).toBeFalse();
  const next = Buffer.from('new bytes');
  expect(writeContent(p.root, next)).toBe(digest(next));
  openControlDb(p.root, readControlBoard).db.close();
  expect(readContent(p.root, digest(next))).toEqual(next);
  expect(db.query('PRAGMA application_id').get()).toEqual({ application_id: 0x4f4d5044 });
});

for (const afterObject of [false, true]) test(`restart after ${afterObject ? 'catalog' : 'control intent'} commit preserves all goal formats, input and receipts`, () => {
  using p = project();
  const snapshot = previousControl(p);
  previousCatalog(p.catalog);
  using state = new Database(p.state, { strict: true });
  using catalog = new Database(p.catalog, { strict: true });
  catalog.exec('BEGIN IMMEDIATE');
  try { expect(() => upgradeExistingControl(p.root)).toThrow(/locked|busy/i); }
  finally { catalog.exec('ROLLBACK'); }
  expect(state.query('PRAGMA user_version').get()).toEqual({ user_version: 2 });
  expect(() => state.query('SELECT id,format,snapshot FROM goals').all()).toThrow(/no such column/i);
  expect(catalog.query('SELECT kind FROM content_objects').get()).toEqual({ kind: 1 });
  if (afterObject) {
    // Losing the outer state transaction leaves the separately committed WAL of objects.db intact.
    state.exec('BEGIN IMMEDIATE');
    try { finishObjectUpgrade(state, p.root, currentGoalFormat); }
    finally { state.exec('ROLLBACK'); }
    expect(catalog.query('PRAGMA user_version').get()).toEqual({ user_version: 1 });
    expect(state.query('PRAGMA user_version').get()).toEqual({ user_version: 2 });
  }
  expect(() => protectContentWriter(p.root)).toThrow(/upgrade/);
  for (let launch = 0; launch < 2; launch++) {
    using reopened = openControlDb(p.root, readControlBoard, { teamId: 'one' }).db;
    expect(controlGoal(reopened, 'one')).toEqual({ id: 1, format: 11, snapshot });
    expect(reopened.query('SELECT id,goal_format FROM goals ORDER BY id').values()).toEqual([[1, 11], [2, 9]]);
    expect(reopened.query('SELECT payload FROM workspace_receipts').get()).toEqual({ payload: 'retained receipt' });
    expect(reopened.query('PRAGMA user_version').get()).toEqual({ user_version: 1 });
    expect(reopened.query("SELECT 1 FROM sqlite_schema WHERE name='workspace_object_upgrade'").get()).toBeNull();
    expect(readContent(p.root, object)).toEqual(body);
  }
  expect(() => catalog.query('SELECT id,size,kind FROM content_objects').all()).toThrow(/no such column/i);
  expect(() => catalog.run('INSERT INTO content_objects(digest,size,kind,body) VALUES(?,0,1,zeroblob(0))', [digest('')])).toThrow(/kind/);
  expect(catalog.query('SELECT id,digest FROM content_objects').all()).toEqual([{ id: 11, digest: object }]);
});

for (const unique of [false, true]) test(`an unrelated ${unique ? 'unique' : 'nonunique'} goals_team cannot commit the physical barrier`, () => {
  using p = project();
  const snapshot = previousControl(p);
  previousCatalog(p.catalog);
  using db = new Database(p.state);
  db.exec(`DROP INDEX goals_team; CREATE ${unique ? 'UNIQUE' : ''} INDEX goals_team ON goals(id)`);
  expect(() => upgradeExistingControl(p.root)).toThrow(/goal identity index/);
  expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 0 });
  expect(db.query('SELECT format,snapshot FROM goals WHERE id=1').get()).toEqual({ format: 11, snapshot });
  db.exec('DROP INDEX goals_team');
  upgradeExistingControl(p.root);
  expect(() => db.run('INSERT INTO goals(goal_format,snapshot) VALUES(11,?)', [snapshot])).toThrow(/UNIQUE/);
});

test('an all-removed legacy project keeps its original authority and current goal history', () => {
  using p = project();
  previousControl(p);
  previousCatalog(p.catalog);
  using state = new Database(p.state);
  state.exec('DELETE FROM goals WHERE id=1');
  const anchor = '$.board.workspaceRemoved.anchor';
  state.run(`UPDATE goals SET snapshot=json_set(snapshot,?,json_object('root',?,'rootIdentity','unrelated'))`, [anchor, p.root]);
  expect(() => upgradeExistingControl(p.root)).toThrow(/removed workspace root identity/);
  expect(state.query('SELECT format FROM goals').values()).toEqual([[9]]);
  state.run(`UPDATE goals SET snapshot=json_set(snapshot,?,?)`, [anchor + '.rootIdentity', directoryIdentity(p.root)]);
  const original = state.query('SELECT snapshot FROM goals').get();
  upgradeExistingControl(p.root);
  expect(state.query('SELECT snapshot FROM goals').get()).toEqual(original);
  expect(() => state.query('SELECT format FROM goals WHERE 0').all()).toThrow(/no such column/i);
});

test('migration checks project-wide readers and unfinished collection before fencing old clients', () => {
  using p = project();
  const snapshot = previousControl(p);
  previousCatalog(p.catalog);
  using state = new Database(p.state);
  state.exec('CREATE TABLE workspace_version_pins(owner_pid INTEGER,owner_identity TEXT)');
  state.run('INSERT INTO workspace_version_pins VALUES(?,?)', [process.pid, processIdentity(process.pid)]);
  expect(() => upgradeExistingControl(p.root)).toThrow(/workspace_version_pins/);
  state.exec(`DELETE FROM workspace_version_pins; CREATE TABLE workspace_object_maintenance(kind TEXT);
    INSERT INTO workspace_object_maintenance VALUES('collection')`);
  expect(() => upgradeExistingControl(p.root)).toThrow(/workspace_object_maintenance/);
  expect(state.query('SELECT format,snapshot FROM goals WHERE id=1').get()).toEqual({ format: 11, snapshot });
  using catalog = new Database(p.catalog);
  expect(catalog.query('SELECT kind FROM content_objects').get()).toEqual({ kind: 1 });
});

test('an interrupted cutover cannot resume on another file even if its old schema and bytes match', () => {
  using p = project();
  previousControl(p);
  previousCatalog(p.catalog);
  {
    using catalog = new Database(p.catalog);
    catalog.exec('BEGIN IMMEDIATE');
    try { expect(() => upgradeExistingControl(p.root)).toThrow(/locked|busy/i); }
    finally { catalog.exec('ROLLBACK'); }
  }
  renameSync(p.catalog, p.catalog + '.original');
  previousCatalog(p.catalog);
  expect(() => upgradeExistingControl(p.root)).toThrow(/identity changed/);
  using replacement = new Database(p.catalog);
  expect(replacement.query('SELECT kind FROM content_objects').get()).toEqual({ kind: 1 });
});

test('missing partners, orphan sidecars and unrecognized legacy schemas are not initialized over', () => {
  using p = project();
  previousControl(p);
  expect(() => upgradeExistingControl(p.root)).toThrow(/missing.*catalog/i);
  expect(existsSync(p.catalog)).toBeFalse();
  writeFileSync(`${p.catalog}-wal`, 'retained sidecar');
  expect(() => upgradeExistingControl(p.root)).toThrow(/sidecars/);
  expect(existsSync(p.catalog)).toBeFalse();
  rmSync(`${p.catalog}-wal`);
  using invalid = new Database(p.catalog);
  invalid.exec('PRAGMA journal_mode=WAL; CREATE TABLE content_objects(id INTEGER,digest TEXT,size INTEGER,kind INTEGER,body BLOB)');
  expect(() => upgradeExistingControl(p.root)).toThrow(/schema/);
  using control = new Database(p.state);
  expect(control.query('SELECT format FROM goals ORDER BY id').values()).toEqual([[11], [9]]);
  expect(invalid.query('PRAGMA user_version').get()).toEqual({ user_version: 0 });
});

test('project-bound databases cannot be detached and silently adopted; D1 markers never repair missing guards', () => {
  using p = project();
  previousControl(p);
  previousCatalog(p.catalog);
  upgradeExistingControl(p.root);
  renameSync(p.state, p.state + '.saved');
  expect(() => initializeContentObjects(p.root)).toThrow(/no state.db/);
  expect(() => readContent(p.root, object)).toThrow(/ownership mismatch/);
  expect(() => openControlDb(p.root, readControlBoard)).toThrow(/no state.db/);
  expect(existsSync(p.state)).toBeFalse();
  renameSync(p.state + '.saved', p.state);
  using broken = new Database(p.catalog);
  broken.exec('DROP TRIGGER delta_not_full');
  expect(() => initializeContentObjects(p.root)).toThrow(/delta_not_full/);
  expect(() => upgradeExistingControl(p.root)).toThrow(/delta_not_full/);
  expect(broken.query("SELECT 1 FROM sqlite_schema WHERE name='delta_not_full'").get()).toBeNull();
});

test('only the reserved unprepared team, including its retirement record, can defer a missing first catalog', () => {
  using p = project();
  using state = openControlDb(p.root, readControlBoard).db;
  const team = { goal: 'Deferred', closed: false, paused: false, tickets: [], decisions: [], workspace: { goalId: 'first' } };
  state.run('INSERT INTO goals VALUES(1,11,?)', [JSON.stringify({ board: team })]);
  expect(() => initializeContentObjects(p.root)).toThrow(/missing.*catalog/);
  expect(existsSync(p.catalog)).toBeFalse();
  deferFirstObjectCatalog(state, 'first');
  upgradeExistingControl(p.root);
  expect(existsSync(p.catalog)).toBeFalse();
  state.run('UPDATE goals SET snapshot=? WHERE id=1', [JSON.stringify({ board: { ...team, closed: true, workspace: undefined,
    workspaceRemoved: { goalId: 'first', at: 1 } } })]);
  upgradeExistingControl(p.root);
  initializeContentObjects(p.root);
  expect(writeContent(p.root, body)).toBe(object);
  expect(readContent(p.root, object)).toEqual(body);
});

test('no automatic creation over empty control files or incomplete prior projects with retained journals', () => {
  using p = project();
  writeFileSync(p.state, '');
  expect(() => openControlDb(p.root, readControlBoard)).toThrow(/missing its control schema/);
  rmSync(p.state);
  previousCatalog(p.catalog);
  mkdirSync(join(p.dir, 'checkpoints'));
  expect(() => initializeContentObjects(p.root)).toThrow(/project artifacts/);
  expect(existsSync(p.state)).toBeFalse();
  using catalog = new Database(p.catalog);
  expect(catalog.query('SELECT kind FROM content_objects').get()).toEqual({ kind: 1 });
});

test('the prior format is not inferred from a partial downgrade of a confirmed D1 catalog', () => {
  using p = project();
  previousControl(p);
  previousCatalog(p.catalog);
  upgradeExistingControl(p.root);
  using catalog = new Database(p.catalog);
  catalog.exec('PRAGMA user_version=0');
  expect(() => upgradeExistingControl(p.root)).toThrow(/user_version/);
  expect(() => initializeContentObjects(p.root)).toThrow(/user_version/);
  expect(catalog.query('PRAGMA user_version').get()).toEqual({ user_version: 0 });
  expect(catalog.query('SELECT id,digest FROM content_objects').all()).toEqual([{ id: 11, digest: object }]);
});

test('full and D1 writes cannot race a duplicate digest into either catalog table', () => {
  using p = project();
  previousControl(p);
  previousCatalog(p.catalog);
  upgradeExistingControl(p.root);
  using db = new Database(p.catalog);
  const delta = digest('independent D1 identity');
  const insert = db.query(`INSERT INTO content_deltas(digest,size,version,base_kind,base_digest,base_size,visible,
    git_pin,git_commit,git_oid,ranges,seal) VALUES(?,262145,1,0,?,262146,262145,'','','',zeroblob(0),?)`);
  const base = digest('base'), seal = digest('descriptor');
  expect(() => insert.run(object, base, seal)).toThrow(/Conflicting full object/);
  insert.run(delta, base, seal);
  expect(() => db.run('INSERT OR REPLACE INTO content_objects(digest,size,full_kind) VALUES(?,262145,0)', [delta]))
    .toThrow(/Conflicting content delta/);
  expect(() => db.run('UPDATE content_objects SET digest=? WHERE digest=?', [delta, object])).toThrow(/Immutable content digest/);
  expect(() => db.run('UPDATE content_deltas SET digest=? WHERE digest=?', [object, delta])).toThrow(/Immutable content digest/);
  expect(db.query('SELECT digest FROM content_deltas').get()).toEqual({ digest: delta });
  expect(readContent(p.root, object)).toEqual(body);
});
