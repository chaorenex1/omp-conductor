import { Database } from 'bun:sqlite';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { controlPath, directoryIdentity, identity, stat } from '../baseline/baseline-git.ts';
import type { Board } from '../planning/model.ts';
import { checkedContentPaths } from './content-object-files.ts';
import { assertObjectSchema, inspectLegacyObjectSchema, projectCatalogId } from './object-schema.ts';
import { processOwnerState } from './process-identity.ts';
import { assertNativeLeaseStopped } from './workspace-leases.ts';

const intent = 'workspace_object_upgrade';
const intentSchema = `CREATE TABLE ${intent} (id INTEGER PRIMARY KEY CHECK(id=1), state_id TEXT NOT NULL, catalog_key TEXT NOT NULL,
  source_version INTEGER NOT NULL CHECK(source_version IN (0,1)))`;
const pending = 2;
const ready = 1;

export const teamKey = "json_extract(snapshot, '$.board.workspace.goalId')";
const teamIndex = `CREATE UNIQUE INDEX goals_team ON goals (${teamKey}) WHERE json_valid(snapshot)`;
const indexDefinition = (sql: string) => sql.replace(/('[^']*')|\s+/g, '$1');
const expectedTeamIndex = indexDefinition(teamIndex);

function checkTeamIndex(db: Database, optional: boolean) {
  const entry = db.query<{ sql: string | null }, []>("SELECT sql FROM sqlite_schema WHERE name='goals_team'").get();
  if (!entry && optional) return false;
  if (!entry?.sql || indexDefinition(entry.sql) !== expectedTeamIndex) incompatible('missing or invalid goal identity index');
  return true;
}

type Intent = { state_id: string; catalog_key: string; source_version: number };
type Owner = { pid: number; identity?: string };

function incompatible(reason: string): never {
  throw new Error(`Incompatible Conductor workspace storage: ${reason}. Preserve both databases and use the matching installation.`);
}

function has(db: Database, table: string) {
  return !!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
}

function version(db: Database) {
  return db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version;
}

function application(db: Database) {
  return db.query<{ application_id: number }, []>('PRAGMA application_id').get()!.application_id;
}

function stateId(db: Database) {
  const info = stat(db.filename);
  if (!info?.isFile() || info.nlink !== 1n || !info.ino) incompatible('missing or unsafe state.db');
  return identity(info);
}

export function goalFormatColumn(db: Database): 'format' | 'goal_format' {
  const v = version(db);
  if (v !== 0 && v !== ready && v !== pending) incompatible(`unknown state.db version ${v}`);
  const column = v === 0 ? 'format' : 'goal_format';
  checkTeamIndex(db, v === 0);
  const fields = db.query<{ name: string; type: string; pk: number; required: number }, []>(
    `SELECT name,type,pk,"notnull" AS required FROM pragma_table_xinfo('goals') ORDER BY cid`).all();
  if (fields.length !== 3 || fields[0].name !== 'id' || fields[0].type !== 'INTEGER' || !fields[0].pk ||
      fields[1].name !== column || fields[1].type !== 'INTEGER' || !fields[1].required ||
      fields[2].name !== 'snapshot' || fields[2].type !== 'TEXT' || !fields[2].required ||
      has(db, intent) !== (v === pending)) incompatible('goal schema and storage marker disagree');
  return column;
}

/** The only legal absence is before catalog adoption, or the first, still unconfirmed bootstrap. */
function assertMayCreate(db: Database, column: 'format' | 'goal_format') {
  const deferred = has(db, 'workspace_object_bootstrap') && db.query<{ goal_id: string }, []>(`SELECT goal_id FROM workspace_object_bootstrap
    WHERE id=1 AND eligible=1 AND installed_catalog IS NULL AND (manifest IS NULL OR operation IS NOT NULL)`).get();
  if (db.query(`SELECT 1 FROM goals WHERE ${column}>=9 AND (
    ?1 IS NULL OR coalesce(json_extract(snapshot,'$.board.workspace.goalId'),json_extract(snapshot,'$.board.workspaceRemoved.goalId')) IS NOT ?1
    OR json_type(snapshot,'$.board.workspace.baselineId') IS NOT NULL OR json_type(snapshot,'$.board.workspaceRemoved.anchor') IS NOT NULL
    OR json_type(snapshot,'$.board.workspaceRemoved.native') IS NOT NULL OR json_type(snapshot,'$.board.workspaceRemoved.gitProtection') IS NOT NULL)
    LIMIT 1`).get(deferred ? deferred.goal_id : null)) {
    incompatible('missing Conductor object catalog for retained goals');
  }
}

function catalogPaths(root: string) {
  const file = join(controlPath(root), 'objects.db');
  if (!stat(file)) {
    if (['-wal', '-shm', '-journal'].some(suffix => stat(file + suffix))) incompatible('objects.db is missing with recovery sidecars');
    return;
  }
  const paths = checkedContentPaths(root);
  paths.check();
  return paths;
}

function readCatalog<T>(file: string, visit: (catalog: Database) => T): T {
  using catalog = new Database(file, { readonly: true, strict: true });
  catalog.exec('PRAGMA busy_timeout=5000');
  if (catalog.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode !== 'wal') {
    incompatible('object catalog is not in WAL mode');
  }
  return catalog.transaction(() => visit(catalog)).deferred();
}

/** Do this before creating state.db, not after SQLite has already opened a new file. */
export function assertNoLostControl(root: string, initialize = false): void {
  const directory = controlPath(root);
  if (['-wal', '-shm', '-journal'].some(suffix => stat(join(directory, 'state.db' + suffix)))) {
    incompatible('state.db is missing with recovery sidecars');
  }
  const paths = catalogPaths(root);
  if (!paths) {
    if (stat(directory) && readdirSync(directory).some(name => name === 'checkpoints' || name === 'input-history-backups' ||
        name.startsWith('.objects-bootstrap-') || /^workspace(?:-.*)?\.lock$/.test(name))) {
      incompatible('workspace history remains but state.db is missing');
    }
    return;
  }
  const legacy = readCatalog(paths.file, db => {
    if (application(db) !== 0) incompatible('project catalog has no state.db');
    if (initialize && version(db) === 0) {
      if (readdirSync(directory).some(name => name !== 'objects' && !/^objects\.db(?:-wal|-shm|-journal)?$/.test(name))) {
        incompatible('legacy project artifacts remain but state.db is missing');
      }
      inspectLegacyObjectSchema(db, false);
      return true;
    }
    assertObjectSchema(db);
    return false;
  });
  paths.check();
  if (!legacy) return;
  using catalog = new Database(paths.file, { readwrite: true, strict: true });
  catalog.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=0');
  catalog.transaction(() => {
    paths.check();
    if (stat(join(directory, 'state.db')) || application(catalog) !== 0) incompatible('standalone object catalog ownership changed');
    if (version(catalog) === 0) catalog.exec(inspectLegacyObjectSchema(catalog, false));
    assertObjectSchema(catalog);
    paths.check();
  }).immediate();
}

export function assertObjectAdmission(db: Database): void {
  if (version(db) !== ready || goalFormatColumn(db) !== 'goal_format') incompatible('object upgrade must finish before registering a writer');
}

export function assertObjectInitialization(root: string): void {
  const file = join(controlPath(root), 'state.db');
  for (const path of [join(root, '.omp'), controlPath(root)]) {
    const current = stat(path);
    if (current && !current.isDirectory()) throw new Error(`Missing, linked or non-directory Conductor object storage: ${path}`);
  }
  const state = stat(file);
  if (!state) { assertNoLostControl(root, true); return; }
  if (!state.isFile() || state.nlink !== 1n) incompatible('state.db is not a single-link file');
  using db = new Database(file, { readonly: true, strict: true });
  db.exec('PRAGMA busy_timeout=5000');
  db.transaction(() => {
    if (version(db) !== ready || goalFormatColumn(db) !== 'goal_format') incompatible('object upgrade must finish first');
    const paths = catalogPaths(root);
    if (!paths) assertMayCreate(db, 'goal_format');
    else readCatalog(paths.file, catalog => {
      if (application(catalog) !== projectCatalogId) incompatible('unbound project catalog');
    });
  }).deferred();
}

export function markObjectProject(root: string, catalog: Database): void {
  if (stat(join(controlPath(root), 'state.db'))) catalog.exec(`PRAGMA application_id=${projectCatalogId}`);
}

function assertOffline(db: Database, root: string, column: 'format' | 'goal_format', maxFormat: number) {
  const stop = (what: string): never => {
    throw new Error(`Cannot upgrade the object catalog while ${what} may be active. Stop the original writers and settle maintenance or /reconcile with the previous installation first.`);
  };
  const rootId = directoryIdentity(root);
  const rows = db.query<{ format: number; snapshot: string }, []>(`SELECT ${column} AS format,snapshot FROM goals`);
  for (const { format, snapshot } of rows.iterate()) {
    if (!Number.isInteger(format) || format < 1 || format > maxFormat) incompatible(`unsupported goal format ${format}`);
    const board = (JSON.parse(snapshot) as { board?: Board } | null)?.board;
    if (!board || typeof board.closed !== 'boolean' || typeof board.goal !== 'string' ||
        typeof board.paused !== 'boolean' || !Array.isArray(board.decisions) || !Array.isArray(board.tickets)) {
      incompatible('invalid goal snapshot');
    }
    const ws = board.workspace;
    if (!ws) {
      if (!board.closed || (format !== 1 && !board.workspaceRemoved?.goalId)) stop('an unrecognized goal');
      const anchor = board.workspaceRemoved?.anchor ?? board.workspaceRemoved?.historical?.workspace;
      if (anchor && (anchor.root !== root || anchor.rootIdentity !== rootId)) incompatible('removed workspace root identity changed');
      continue;
    }
    if (ws.root !== root || ws.rootIdentity !== rootId) incompatible('workspace root identity changed');
    if (format === 1 || ws.protocol !== 1 || !ws.goalId || board.workspaceRemoved) incompatible('invalid workspace record');
    const owners = [ws.coordinator, ws.provider, ws.recovery?.owner,
      ws.coordinatorLaunch?.phase !== 'settled' && ws.coordinatorLaunch?.controller];
    for (const owner of owners) {
      if (owner && (owner.pid === undefined || processOwnerState(owner.pid, owner.identity) !== 'stopped')) stop('a workspace owner');
    }
  }
  for (const [table, condition] of [
    ['workspace_object_maintenance', '1'], ['workspace_object_bootstrap', 'operation IS NOT NULL'],
    ['workspace_baseline_captures', '1'], ['workspace_content_spools', 'quarantine IS NULL'],
  ]) if (has(db, table) && db.query(`SELECT 1 FROM ${table} WHERE ${condition} LIMIT 1`).get()) stop(table);
  for (const [table, condition] of [
    ['workspace_content_writers', '1'], ['workspace_input_upgrades', "state='preparing'"],
    ['workspace_version_pins', '1'], ['workspace_version_stages', '1'], ['workspace_version_snapshots', 'state=0'],
    ['workspace_input_scans', 'state IN (0,1)'], ['workspace_real_index_batches', 'state IN (0,1)'],
  ]) if (has(db, table)) {
    const owners = db.query<Owner, []>(`SELECT DISTINCT owner_pid AS pid,owner_identity AS identity FROM ${table} WHERE ${condition}`);
    for (const owner of owners.iterate()) if (processOwnerState(owner.pid, owner.identity) !== 'stopped') stop(table);
  }
  const directory = dirname(db.filename);
  for (const name of readdirSync(directory)) if (/^workspace(?:-[a-zA-Z0-9-]+)?\.lock$/.test(name)) {
    assertNativeLeaseStopped(root, directory, name, false);
  }
  const journals = join(directory, 'checkpoints');
  const folder = stat(journals);
  if (folder) {
    if (!folder.isDirectory()) incompatible('unsafe journal directory');
    for (const name of readdirSync(journals)) if (name.endsWith('.lease')) assertNativeLeaseStopped(root, directory, name, true);
  }
}

function needsGitSources(db: Database) {
  return has(db, 'workspace_git_manifests') && !!db.query("SELECT 1 FROM workspace_git_manifests WHERE json_array_length(payload,'$.entries')>0 LIMIT 1").get();
}

/** Commit the old-reader barrier and both file identities before mutating the separately journaled catalog. */
export function prepareObjectUpgrade(db: Database, root: string, maxFormat: number, fresh: boolean): boolean {
  const v = version(db);
  const paths = catalogPaths(root);
  if (!fresh && v === ready) {
    if (!paths) assertMayCreate(db, 'goal_format');
    else readCatalog(paths.file, catalog => {
      if (application(catalog) !== projectCatalogId) incompatible('unbound project catalog');
      assertObjectSchema(catalog);
      paths.check();
    });
    return false;
  }
  if (!fresh && v === pending) return true;
  if (v !== 0) incompatible('damaged control database');
  if (!fresh) {
    assertOffline(db, root, 'format', maxFormat);
    if (!paths) assertMayCreate(db, 'format');
  }
  if (paths) readCatalog(paths.file, catalog => {
    if (application(catalog) !== 0) incompatible('object catalog already belongs to a project');
    if (fresh) assertObjectSchema(catalog);
    else inspectLegacyObjectSchema(catalog, needsGitSources(db));
    paths.check();
  });
  if (!fresh) db.exec('ALTER TABLE goals RENAME COLUMN format TO goal_format');
  if (!checkTeamIndex(db, true)) {
    db.exec(teamIndex);
    checkTeamIndex(db, false);
  }
  if (!paths) {
    db.exec(`PRAGMA user_version=${ready}`);
    return false;
  }
  db.exec(intentSchema);
  db.run(`INSERT INTO ${intent} VALUES(1,?,?,?)`, [stateId(db), paths.catalogKey, Number(fresh)]);
  db.exec(`PRAGMA user_version=${pending}`);
  return true;
}

/** A single state writer owns resumption. A crash can leave either catalog version but cannot lose the intent. */
export function finishObjectUpgrade(db: Database, root: string, maxFormat: number): void {
  db.transaction(() => {
    if (version(db) === ready) {
      // A concurrent opener finished first. Still require a complete pair.
      goalFormatColumn(db);
      prepareObjectUpgrade(db, root, maxFormat, false);
      return;
    }
    if (version(db) !== pending || goalFormatColumn(db) !== 'goal_format') incompatible('missing upgrade marker');
    if (!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=? AND sql=?").get(intent, intentSchema)) {
      incompatible('invalid object upgrade intent schema');
    }
    const plan = db.query<Intent, []>(`SELECT state_id,catalog_key,source_version FROM ${intent} WHERE id=1`).get();
    const paths = catalogPaths(root);
    if (!plan || !paths || plan.catalog_key !== paths.catalogKey || plan.state_id !== stateId(db)) incompatible('interrupted upgrade identity changed');
    if (plan.source_version !== 0 && (plan.source_version !== 1 || db.query('SELECT 1 FROM goals LIMIT 1').get())) {
      incompatible('invalid source catalog version for the interrupted upgrade');
    }
    assertOffline(db, root, 'goal_format', maxFormat);
    using catalog = new Database(paths.file, { readwrite: true, strict: true });
    catalog.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=0');
    if (catalog.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode !== 'wal') incompatible('object catalog is not in WAL mode');
    catalog.transaction(() => {
      paths.check();
      if (application(catalog) === 0 && version(catalog) === plan.source_version) {
        if (plan.source_version === 0) catalog.exec(inspectLegacyObjectSchema(catalog, needsGitSources(db)));
        catalog.exec(`PRAGMA application_id=${projectCatalogId}`);
      } else if (application(catalog) !== projectCatalogId) incompatible('unexpected object catalog during upgrade');
      assertObjectSchema(catalog);
      paths.check();
    }).immediate();
    paths.check();
    if (plan.state_id !== stateId(db)) incompatible('control file changed during upgrade');
    db.exec(`DROP TABLE ${intent}; PRAGMA user_version=${ready}`);
  }).immediate();
}
