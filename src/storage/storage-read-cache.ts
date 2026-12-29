import type { Database } from 'bun:sqlite';

const budgetBytes = 8 * 1024 * 1024;
const entryOverhead = 192;
type Kind = 'metadata' | 'negative' | 'directories' | 'reports' | 'objects';
type Usage = { entries: number; bytes: number; hits: number; evictions: number };
type Entry = { owner: number; kind: Kind; weight: number; value: unknown };
type Stamp = { data: number; schema: number; changes: number };
type Namespace = { owner: number; generation: number | string };
export type StorageReadScope = Namespace & { generation: number; stamp: Stamp };
const entries = new Map<string, Entry>();
const scopes = new WeakMap<Database, StorageReadScope>();
// A native handle identifies a connection while its synchronous read is active.
const snapshots = new Map<number, StorageReadScope>();
const counter = (): Usage => ({ entries: 0, bytes: 0, hits: 0, evictions: 0 });
const usage = { metadata: counter(), negative: counter(), directories: counter(), reports: counter(), objects: counter() };
let lastOwner = 0, bytes = 0, peakBytes = 0, misses = 0, skipped = 0;

function dataVersion(db: Database) {
  return db.query<{ data_version: number }, []>('PRAGMA data_version').get()!.data_version;
}
function localStamp(db: Database) {
  return db.query<Omit<Stamp, 'data'>, []>('SELECT schema_version AS schema, total_changes() AS changes FROM pragma_schema_version').get()!;
}

/** Scope cache reuse to a committed SQLite read snapshot. Caller-owned transactions may have speculative rows. */
export function storageRead<T>(db: Database, read: () => T): T {
  if (db.inTransaction) return read();
  const stamp = { ...localStamp(db), data: dataVersion(db) };
  const previous = scopes.get(db);
  const scope = previous && previous.stamp.data === stamp.data && previous.stamp.schema === stamp.schema &&
    previous.stamp.changes === stamp.changes ? previous :
    { owner: previous?.owner ?? ++lastOwner, generation: (previous?.generation ?? 0) + 1, stamp };
  scopes.set(db, scope);
  return db.transaction(() => {
    // Bind the read snapshot before comparing data_version with the value sampled outside it.
    // If another connection committed in between, do not hit or populate this generation.
    db.query('SELECT 1 FROM sqlite_schema LIMIT 1').get();
    if (dataVersion(db) !== stamp.data) return read();
    const connection = db.handle;
    snapshots.set(connection, scope);
    try { return read(); } finally { snapshots.delete(connection); }
  }).deferred();
}

export function storageReadScope(db: Database): StorageReadScope | undefined {
  const scope = snapshots.get(db.handle);
  if (!scope || !db.inTransaction) return;
  const stamp = localStamp(db);
  // Some control reads acquire pins and therefore write. Never share rows after a local write,
  // even if a nested savepoint rolled it back (total_changes does not roll back).
  if (scope.stamp.changes === stamp.changes && scope.stamp.schema === stamp.schema) return scope;
}

function remove(key: string, entry: Entry, evicted = false): void {
  entries.delete(key);
  bytes -= entry.weight;
  const stats = usage[entry.kind];
  stats.entries--;
  stats.bytes -= entry.weight;
  if (evicted) stats.evictions++;
}

/** Payload weights charge retained memory and per-value overhead, not serialized disk size. */
export function cacheStorageRead<T>(scope: Namespace | undefined, domain: string, parts: readonly string[], load: () => T,
  measure: (value: T) => { kind: Kind; weight: number }, detach?: (value: T) => T, matches?: (value: T) => boolean): T {
  if (!scope) return load();
  const key = `${scope.owner}:${scope.generation}:${domain}:${JSON.stringify(parts)}`;
  const hit = entries.get(key);
  if (hit && (!matches || matches(hit.value as T))) {
    entries.delete(key);
    entries.set(key, hit);
    usage[hit.kind].hits++;
    const value = hit.value as T;
    return detach ? detach(value) : value;
  }
  if (hit) remove(key, hit);
  misses++;
  const value = load();
  const measured = measure(value);
  const weight = entryOverhead + 2 * key.length + measured.weight;
  if (weight > (measured.kind === 'reports' ? budgetBytes : budgetBytes / 4)) {
    skipped++;
    return value;
  }
  for (const [oldKey, old] of entries) {
    if (bytes + weight <= budgetBytes) break;
    remove(oldKey, old, true);
  }
  entries.set(key, { owner: scope.owner, kind: measured.kind, weight, value });
  bytes += weight;
  peakBytes = Math.max(peakBytes, bytes);
  usage[measured.kind].entries++;
  usage[measured.kind].bytes += weight;
  return detach ? detach(value) : value;
}

export function releaseStorageReadCache(db: Database): void {
  const scope = scopes.get(db);
  if (!scope) return;
  scopes.delete(db);
  for (const [key, entry] of entries) if (entry.owner === scope.owner) remove(key, entry);
}

/** Per JS isolate, excluding caller-owned results and SQLite/OS memory. */
export function storageReadCacheStats() {
  return { budgetBytes, bytes, peakBytes, misses, skipped, metadata: { ...usage.metadata }, negative: { ...usage.negative },
    directories: { ...usage.directories }, reports: { ...usage.reports }, objects: { ...usage.objects } };
}
