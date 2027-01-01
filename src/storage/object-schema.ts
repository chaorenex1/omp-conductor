import type { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { controlPath, stat } from '../baseline/baseline-git.ts';

export const projectCatalogId = 0x4f4d5044; // OMPD: not a standalone object catalog.

const full = `CREATE TABLE content_objects(id INTEGER PRIMARY KEY, digest TEXT NOT NULL UNIQUE, size INTEGER NOT NULL,
  full_kind INTEGER NOT NULL, body BLOB, CHECK(size>=0 AND ((full_kind=0 AND body IS NULL) OR
  (full_kind=1 AND typeof(body)='blob' AND length(body)=size))))`;
const retained = {
  retained_content_sources: `CREATE TABLE retained_content_sources (
    id TEXT PRIMARY KEY CHECK(length(id)=64 AND id NOT GLOB '*[^0-9a-f]*'),
    byte_length INTEGER NOT NULL CHECK(typeof(byte_length)='integer' AND byte_length BETWEEN 1 AND 262144),
    kind TEXT NOT NULL CHECK(kind='git-loose'),
    snapshot_id TEXT NOT NULL CHECK(length(snapshot_id)=64 AND snapshot_id NOT GLOB '*[^0-9a-f]*'),
    object_format TEXT NOT NULL CHECK(object_format IN ('sha1','sha256')),
    object_id TEXT NOT NULL CHECK(length(object_id)=CASE object_format WHEN 'sha1' THEN 40 ELSE 64 END AND object_id NOT GLOB '*[^0-9a-f]*'),
    byte_semantics TEXT NOT NULL CHECK(byte_semantics='git-blob-raw'),
    compressed_bytes BLOB NOT NULL CHECK(typeof(compressed_bytes)='blob' AND length(compressed_bytes)>0 AND length(compressed_bytes)<byte_length)
  ) WITHOUT ROWID`,
  retained_content_sources_retire: `CREATE TRIGGER retained_content_sources_retire AFTER INSERT ON content_objects BEGIN
    DELETE FROM retained_content_sources WHERE id=NEW.digest;
  END`,
  retained_content_sources_retire_update: `CREATE TRIGGER retained_content_sources_retire_update AFTER UPDATE OF digest ON content_objects
  WHEN OLD.digest != NEW.digest BEGIN
    DELETE FROM retained_content_sources WHERE id=NEW.digest;
  END`,
};
const git = {
  git_blob_sources: `CREATE TABLE git_blob_sources (
    digest TEXT PRIMARY KEY, size INTEGER NOT NULL, oid TEXT NOT NULL, object_format TEXT NOT NULL,
    common_dir TEXT NOT NULL, common_identity TEXT NOT NULL, verification TEXT NOT NULL
  ) WITHOUT ROWID`,
  git_blob_sources_oid: `CREATE UNIQUE INDEX git_blob_sources_oid ON git_blob_sources(common_dir,common_identity,object_format,oid)`,
};
const delta = {
  content_deltas: `CREATE TABLE content_deltas(
    digest TEXT PRIMARY KEY CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
    size INTEGER NOT NULL CHECK(typeof(size)='integer' AND size BETWEEN 262145 AND 9007199254740991),
    version INTEGER NOT NULL CHECK(version=1),
    base_kind INTEGER NOT NULL CHECK(base_kind IN(0,1)),
    base_digest TEXT NOT NULL CHECK(length(base_digest)=64 AND base_digest NOT GLOB '*[^0-9a-f]*' AND base_digest<>digest),
    base_size INTEGER NOT NULL CHECK(typeof(base_size)='integer' AND base_size BETWEEN 262145 AND 9007199254740991),
    visible INTEGER NOT NULL CHECK(typeof(visible)='integer' AND visible BETWEEN 1 AND min(size,base_size)),
    git_pin TEXT NOT NULL, git_commit TEXT NOT NULL, git_oid TEXT NOT NULL,
    ranges BLOB NOT NULL CHECK(typeof(ranges)='blob' AND length(ranges)<=200704 AND length(ranges)%49=0),
    seal TEXT NOT NULL CHECK(length(seal)=64 AND seal NOT GLOB '*[^0-9a-f]*'),
    CHECK((base_kind=0 AND git_pin='' AND git_commit='' AND git_oid='') OR
      (base_kind=1 AND length(git_pin)=36 AND length(git_commit) IN(40,64) AND length(git_oid)=length(git_commit)))
  ) WITHOUT ROWID`,
  content_delta_pins: 'CREATE INDEX content_delta_pins ON content_deltas(git_pin)',
  full_not_delta: `CREATE TRIGGER full_not_delta BEFORE INSERT ON content_objects WHEN EXISTS(SELECT 1 FROM content_deltas WHERE digest=NEW.digest)
    BEGIN SELECT RAISE(ABORT,'Conflicting content delta'); END`,
  delta_not_full: `CREATE TRIGGER delta_not_full BEFORE INSERT ON content_deltas WHEN EXISTS(SELECT 1 FROM content_objects WHERE digest=NEW.digest)
    BEGIN SELECT RAISE(ABORT,'Conflicting full object'); END`,
  full_digest_immutable: `CREATE TRIGGER full_digest_immutable BEFORE UPDATE OF digest ON content_objects WHEN NEW.digest<>OLD.digest
    BEGIN SELECT RAISE(ABORT,'Immutable content digest'); END`,
  delta_digest_immutable: `CREATE TRIGGER delta_digest_immutable BEFORE UPDATE OF digest ON content_deltas WHEN NEW.digest<>OLD.digest
    BEGIN SELECT RAISE(ABORT,'Immutable content digest'); END`,
};

const ddl = (group: Record<string, string>) => Object.values(group).join(';\n') + ';';
const activate = ddl(delta) + 'PRAGMA user_version=1;';
const fresh = full + ';' + ddl(retained) + ddl(git) + activate;

/** Only the unpublished, exclusively created file may take this path. */
export function createObjectSchema(db: Database): void {
  db.transaction(() => db.exec(fresh)).immediate();
}

const normalize = (sql: string) => sql.replace(/('[^']*')|\s+|"(full_kind|kind)"/g, '$1$2');
const expected = new Map(Object.entries({ content_objects: full, ...retained, ...git, ...delta })
  .map(([name, sql]) => [name, normalize(sql)]));
const oldFull = normalize(full.replaceAll('full_kind', 'kind'));
const deltaNames = new Set(Object.keys(delta));
const required = `SELECT name,sql FROM sqlite_schema WHERE name IN (${[...expected.keys()].map(key => `'${key}'`).join(',')})`;

function invalid(name: string): never {
  throw new Error(`Missing or incompatible Conductor object catalog schema: ${name}. Restore the matching catalog; do not reinitialize it.`);
}

/** Pre-D1 private collectors created only the full table. Each later extension was installed atomically. */
function inspect(db: Database, legacy: boolean) {
  const present = new Set<string>();
  for (const { name, sql } of db.query<{ name: string; sql: string }, []>(required).iterate()) {
    const target = legacy && name === 'content_objects' ? oldFull : expected.get(name);
    if (!sql || normalize(sql) !== target || (legacy && deltaNames.has(name))) invalid(name);
    present.add(name);
  }
  if (!present.has('content_objects')) invalid('content_objects');
  if (!legacy && present.size !== expected.size) {
    for (const name of expected.keys()) if (!present.has(name)) invalid(name);
  }
  if (legacy) for (const group of [retained, git]) {
    const names = Object.keys(group);
    if (names.some(name => present.has(name)) && !names.every(name => present.has(name))) invalid(names[0]!);
  }
  return present;
}

export function assertObjectSchema(db: Database, root?: string): void {
  if (db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version !== 1) invalid('user_version');
  const app = db.query<{ application_id: number }, []>('PRAGMA application_id').get()?.application_id;
  if (app !== 0 && app !== projectCatalogId) invalid('application_id');
  if (root !== undefined && !!stat(join(controlPath(root), 'state.db')) !== (app === projectCatalogId)) {
    invalid('state.db and objects.db ownership mismatch');
  }
  inspect(db, false);
}

export function inspectLegacyObjectSchema(db: Database, needsGit: boolean): string {
  if (db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version !== 0) invalid('user_version');
  const present = inspect(db, true);
  if (needsGit && !present.has('git_blob_sources')) invalid('git_blob_sources');
  return 'ALTER TABLE content_objects RENAME COLUMN kind TO full_kind;' +
    (present.has('retained_content_sources') ? '' : ddl(retained)) + (present.has('git_blob_sources') ? '' : ddl(git)) + activate;
}
