import { Database, type Statement } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { Hash } from 'node:crypto';
import { statSync } from 'node:fs';
import { cpus, release } from 'node:os';
import type { FileDelta, TreeEntry } from '../src/collaboration/contribution-replay.ts';
import { decodePage } from '../src/storage/merkle-page-codec.ts';
import { MerklePages, merklePageBudget, merklePageTable, merklePathRules } from '../src/storage/merkle-pages.ts';
import { dir, entry, file, sha256, type Image, type ImageEntry } from './version-replay-fixture.ts';

export const rangePhases = ['silent', 'single', 'hundred', 'post_batch_single', 'insert_delete', 'move', 'history_reopen'] as const;
export type RangePhase = typeof rangePhases[number];
type Request = { put: readonly ImageEntry[]; observed: readonly TreeEntry[]; remove: readonly string[] } |
  { move: { from: string; to: string } };
const changedPhases = rangePhases.slice(0, -1) as readonly Exclude<RangePhase, 'history_reopen'>[];
const long = `deep/Dépendance-${'x'.repeat(96)}`;
export const moveFrom = 'MoveFrom';
export const moveTo = 'zz-MoveTo';
const moveFiles = (count: number) => Math.min(128, Math.max(12, Math.floor(count / 100)));
export const pointPath = (i: number) => `${i % 2 ? long : 'wide'}/Item-${String(i).padStart(7, '0')}-${i % 3 ? '東京' : 'Cafe\u0301'}.bin`;
const bodies = Array.from({ length: 8 }, (_, i) => Buffer.alloc(i * 16, i + 1));
export const pointBodySize = 128;
function pointBody(generation: number) {
  const bytes = Buffer.alloc(pointBodySize, 0x6a);
  bytes[pointBodySize / 2] = 0x30 + generation;
  return bytes;
}

export function rangeImage(count: number): Image {
  const moved = moveFiles(count);
  const rows = new Map<string, ImageEntry>();
  for (const value of [dir('deep'), dir(long), dir('wide'), dir(moveFrom, 'moved-root'), dir(`${moveFrom}/nested`, 'moved-nested')]) {
    rows.set(value.path, value);
  }
  for (let i = 0; i < count - 5 - moved; i++) {
    const value = file(pointPath(i), i === 0 ? pointBody(0) : bodies[i % bodies.length]!, undefined, i % 17 ? 0o100644 : 0o100755);
    rows.set(value.path, value);
  }
  for (let i = 0; i < moved; i++) {
    const value = file(`${moveFrom}/nested/Leaf-${i}.bin`, bodies[i % bodies.length]!, `moved-${i}`);
    rows.set(value.path, value);
  }
  return rows;
}

export function rangeRequests(count: number): ReadonlyArray<[Exclude<RangePhase, 'history_reopen'>, Request]> {
  const population = count - 5 - moveFiles(count);
  function write(i: number, generation: number, flipMode = false) {
    const executable = (i % 17 === 0) !== flipMode;
    const bytes = i === 0 ? pointBody(generation) : Buffer.alloc(pointBodySize).fill(`edit ${generation}/${i}\n`);
    return file(pointPath(i), bytes, undefined, executable ? 0o100755 : 0o100644);
  }
  function prepared(put: readonly ImageEntry[], remove: readonly string[] = []): Request {
    return { put, remove, observed: put.map(value => Object.freeze(entry(value))) };
  }
  const plans: Request[] = [
    prepared([]),
    prepared([write(0, 1)]),
    prepared(Array.from({ length: 100 }, (_, i) => write(Math.floor(i * population / 100), 2, i === 1))),
    prepared([write(0, 3)]),
    prepared([file('wide/Inserted-🐈.bin', 'Inserted bytes\n')], [pointPath(2)]),
    { move: { from: moveFrom, to: moveTo } },
  ];
  return changedPhases.map((phase, i) => [phase, plans[i]!]);
}

export function observations(request: Request, range: (prefix: string) => Iterable<TreeEntry>): Map<string, TreeEntry | null> {
  const rows = new Map<string, TreeEntry | null>();
  if ('move' in request) {
    const { from, to } = request.move;
    for (const old of range(from)) {
      rows.set(old.path, null);
      const path = `${to}${old.path.slice(from.length)}`;
      rows.set(path, { ...old, path });
    }
  } else {
    for (const path of request.remove) rows.set(path, null);
    for (const value of request.observed) rows.set(value.path, value);
  }
  return rows;
}

function modelEntry({ path, mode, bytes, fileId, baseFileId }: ImageEntry): TreeEntry {
  let object = null;
  if (bytes !== null) {
    object = modelHashes.get(bytes) ?? sha256(bytes);
    modelHashes.set(bytes, object);
  }
  return { path, mode, size: bytes?.length ?? 0, object, ...(fileId !== undefined && { fileId }), ...(baseFileId !== undefined && { baseFileId }) };
}
const modelHashes = new WeakMap<Buffer, string>();

export function replayRequest(image: Image, request: Request): Map<string, FileDelta> {
  const target = new Map<string, ImageEntry | null>();
  if ('move' in request) {
    const { from, to } = request.move;
    for (const [path, value] of image) if (path === from || path.startsWith(`${from}/`)) {
      target.set(path, null);
      const destination = to + path.substring(from.length);
      assert(!image.has(destination), destination);
      target.set(destination, { ...value, path: destination });
    }
  } else {
    for (const path of request.remove) target.set(path, null);
    for (const value of request.put) target.set(value.path, value);
  }
  const changes = new Map<string, FileDelta>();
  for (const [path, after] of target) {
    const before = image.get(path);
    assert(before || after, path);
    changes.set(path, { path, before: before ? modelEntry(before) : null, after: after ? modelEntry(after) : null });
    if (after) image.set(path, after);
    else image.delete(path);
  }
  return changes;
}

export function assertDelta(files: Iterable<FileDelta>, expected: ReadonlyMap<string, FileDelta>) {
  const seen = new Set<string>();
  for (const { path, before, after } of files) {
    assert(!seen.has(path), path);
    assert.deepEqual({ path, before, after }, expected.get(path), path);
    seen.add(path);
  }
  assert.equal(seen.size, expected.size);
}

export function assertImage(actual: Iterable<TreeEntry>, image: Image, identify?: (row: TreeEntry) => void) {
  const seen = new Set<string>();
  for (const value of actual) {
    const expected = image.get(value.path);
    assert(expected && !seen.has(value.path), `Unexpected or duplicate raw path ${value.path}`);
    assert.deepEqual(value, modelEntry(expected), value.path);
    identify?.(value);
    seen.add(value.path);
  }
  assert.equal(seen.size, image.size);
}

export function readMerkleHeight(db: Database, root: string): number {
  const stored = db.query<{ body: Uint8Array }, [string]>(`SELECT body FROM ${merklePageTable} WHERE digest=?`).get(root);
  assert(stored, `Missing persisted root page ${root}`);
  const { buffer, byteOffset, byteLength } = stored.body;
  return decodePage(Buffer.from(buffer, byteOffset, byteLength), merklePathRules).level + 1;
}

export function sqliteIntegrity(db: Database) {
  assert.deepEqual(db.query('PRAGMA integrity_check').all(), [{ integrity_check: 'ok' }]);
}

export function drain(db: Database) {
  const result = db.query<{ busy: number; log: number; checkpointed: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get();
  assert.deepEqual(result, { busy: 0, log: 0, checkpointed: 0 }, 'Final WAL must drain before successful close');
}

const diskSize = (path: string) => statSync(path, { throwIfNoEntry: false })?.size ?? 0;
interface StorageSizes { mainBytes: number; walBytes: number; objectDbBytes: number | null; objectWalBytes: number | null; }
export function storageSizes(main: string, objects?: string): StorageSizes {
  return { mainBytes: diskSize(main), walBytes: diskSize(`${main}-wal`),
    objectDbBytes: objects === undefined ? null : diskSize(objects), objectWalBytes: objects === undefined ? null : diskSize(`${objects}-wal`) };
}

interface Metrics {
  rowsReturned: number; rowsChanged: number; pathRowsReturned: number; pathRowsChanged: number;
  pageRowsRead: number; pageRowsWritten: number;
  pageBytesRead: number; pageBytesWritten: number; hashBytes: number; hashUpdates: number;
  fullTreeBuilds: number; fullTreeEnumerations: number;
}
const counters = (): Metrics => ({ rowsReturned: 0, rowsChanged: 0, pathRowsReturned: 0, pathRowsChanged: 0,
  pageRowsRead: 0, pageRowsWritten: 0, pageBytesRead: 0, pageBytesWritten: 0,
  hashBytes: 0, hashUpdates: 0, fullTreeBuilds: 0, fullTreeEnumerations: 0 });
const pathTables = /\bworkspace_(?:real_index_(?:paths|dirs)|version_(?:entries|snapshot_entries)|input_(?:delta_items|paths|identities|scan_paths|scan_identities))\b/i;
const mutation = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;

export interface RangeMeter extends Disposable {
  sample<T>(work: () => T): { value: T; elapsedMs: number; metrics: Metrics };
}

/** Count observable Bun SQLite results and changes, not SQLite's internal rows examined or physical writes. */
function rangeMeter(): RangeMeter {
  let active: Metrics | undefined;
  let directWrite = 0;
  const undo: (() => void)[] = [];
  const hooked = new WeakMap<Statement, Statement>();
  function hook(target: object, key: string, call: (fn: Function, self: unknown, args: unknown[]) => unknown) {
    const fn = Reflect.get(target, key) as Function;
    function wrapped(this: unknown, ...args: unknown[]) { return call(fn, this, args); }
    assert(Reflect.set(target, key, wrapped), `Cannot instrument ${key}`);
    undo.push(() => { Reflect.set(target, key, fn); });
  }
  function observeRow(row: unknown, pages: boolean, paths: boolean, sample = active) {
    if (!sample || row == null) return;
    sample.rowsReturned++;
    if (paths) sample.pathRowsReturned++;
    if (pages) {
      if (typeof row !== 'object' || !('body' in row) || !(row.body instanceof Uint8Array)) return;
      const body = row.body;
      sample.pageRowsRead++;
      sample.pageBytesRead += body.byteLength;
    }
  }
  for (const method of ['query', 'prepare']) hook(Database.prototype, method, (fn, self, args) => {
    const statement: Statement = Reflect.apply(fn, self, args);
    const cached = hooked.get(statement);
    if (cached) return cached;
    const sql = String(args[0]);
    const pages = sql.includes(merklePageTable), insertsPage = pages && /^INSERT INTO /i.test(sql.trim());
    const paths = pathTables.test(sql);
    const wrapper = new Proxy(Object.create(Object.getPrototypeOf(statement)) as Statement, {
      get(_target, key) {
        const run: unknown = Reflect.get(statement, key);
        if (typeof run !== 'function') return run;
        if (key === 'iterate' || key === Symbol.iterator) return function* (...bindings: unknown[]) {
          const sample = active;
          for (const row of Reflect.apply(run, statement, bindings) as Iterable<unknown>) {
            observeRow(row, pages, paths, sample);
            yield row;
          }
        };
        if (key !== 'get' && key !== 'all' && key !== 'values' && key !== 'run' && key !== 'raw') return run.bind(statement);
        return (...bindings: unknown[]) => {
          const result: unknown = Reflect.apply(run, statement, bindings);
          if (!active) return result;
          if (key === 'get') observeRow(result, pages, paths);
          else if (key === 'run' && !directWrite) {
            assert(result && typeof result === 'object' && 'changes' in result && typeof result.changes === 'number');
            const { changes } = result;
            active.rowsChanged += changes;
            if (paths) active.pathRowsChanged += changes;
            if (insertsPage && changes) {
              assert(bindings[1] instanceof Uint8Array);
              active.pageRowsWritten += changes;
              active.pageBytesWritten += bindings[1].byteLength;
            }
          } else if (Array.isArray(result)) for (const row of result) observeRow(row, pages, paths);
          return result;
        };
      },
    });
    hooked.set(statement, wrapper);
    hooked.set(wrapper, wrapper);
    return wrapper;
  });
  for (const key of ['run', 'exec']) hook(Database.prototype, key, (fn, self, args) => {
    const outer = directWrite++ === 0;
    try {
      const result = Reflect.apply(fn, self, args) as { changes?: number };
      if (outer && active && result?.changes) {
        const sql = String(args[0]);
        if (mutation.test(sql)) {
          active.rowsChanged += result.changes;
          if (pathTables.test(sql)) active.pathRowsChanged += result.changes;
        }
      }
      return result;
    } finally {
      directWrite--;
    }
  });
  hook(Hash.prototype, 'update', (fn, self, args) => {
    const value = Reflect.apply(fn, self, args);
    if (active) {
      const input = args[0];
      if (typeof input === 'string') active.hashBytes += Buffer.byteLength(input, args[1] as BufferEncoding | undefined);
      else {
        assert(ArrayBuffer.isView(input));
        active.hashBytes += input.byteLength;
      }
      active.hashUpdates++;
    }
    return value;
  });
  for (const key of ['build', 'buildSorted', 'rows']) hook(MerklePages.prototype, key, (fn, self, args) => {
    if (active) {
      if (key !== 'rows') active.fullTreeBuilds++;
      else if (!args[1]) active.fullTreeEnumerations++;
    }
    return Reflect.apply(fn, self, args);
  });
  return {
    sample<T>(work: () => T) {
      assert(!active, 'Benchmark meters must not nest');
      const metrics = active = counters();
      try {
        const start = performance.now();
        const value = work();
        return { value, elapsedMs: performance.now() - start, metrics };
      } finally { active = undefined; }
    },
    [Symbol.dispose]() { for (const restore of undo.reverse()) restore(); },
  };
}

export function distribution(raw: number[]) {
  assert(raw.length);
  const ordered = raw.toSorted((a, b) => a - b);
  return { count: raw.length, raw, max: ordered.at(-1)!, ...(raw.length > 1 && {
    median: (ordered[Math.floor((raw.length - 1) / 2)]! + ordered[Math.floor(raw.length / 2)]!) / 2,
    p95: ordered[Math.ceil(raw.length * 0.95) - 1]!,
  }) };
}

type Driver = 'merkle' | 'path-index' | 'version-replay';
type Check = { integrity: true; fullEnumeration: true; sequentialReplay: true; historicalRead: true };
export type RangeSample = { phase: RangePhase; elapsedMs: number; metrics: Metrics; drainMs?: number; changedPaths?: number;
  merkleHeight?: number; spanProofBytes?: number; storage: { before: StorageSizes; after: StorageSizes } };

export function measureRange<T>(meter: RangeMeter, phase: RangePhase, main: string, work: () => T, objects?: string) {
  const before = storageSizes(main, objects);
  const { value, elapsedMs, metrics } = meter.sample(work);
  const sample: RangeSample = { phase, elapsedMs, metrics, storage: { before, after: storageSizes(main, objects) } };
  return { value, sample };
}
export function runRangeAcceptance(driver: Driver, engine: string, cache: string, durability: string,
  run: (paths: number, meter: RangeMeter) => { samples: RangeSample[]; checks: Check & Record<string, unknown> }) {
  const [, , , scales = '20000,100000,1000000', repeats = '3'] = process.argv;
  const paths = [...new Set(scales.split(',').map(Number))], rounds = Number(repeats);
  assert(paths.every(n => Number.isSafeInteger(n) && n >= 128 && n <= 1_000_000), 'Logical paths must be in 128–1000000');
  assert(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 30, 'Rounds must be in 1–30');
  const emit = (row: object) => console.log(JSON.stringify({ driver, ...row }));
  const sqlite = (() => {
    using db = new Database(':memory:');
    return db.query<{ version: string }, []>('SELECT sqlite_version() AS version').get()!.version;
  })();
  emit({ type: 'environment', paths, rounds, engine, cache, durability, sqlite, bun: Bun.version, platform: process.platform,
    architecture: process.arch, release: release(), cpu: cpus()[0]?.model, workload: 'logical paths, not physical worktree capture',
    ...(driver !== 'path-index' && { merklePageBudgetBytes: merklePageBudget }),
    pointInput: { bytesBefore: pointBodySize, bytesAfter: pointBodySize, mode: 0o100755 },
    metrics: 'Bun SQLite rows returned/changed; pathRows isolates statements touching path, directory, version entry and input-delta/identity tables from board, ancestry and receipt metadata; page bodies actually fetched/inserted; Node Hash.update input bytes; full Merkle build/enumeration calls; in-process instrumentation included',
    unsupported: { physicalWriteBytes: null, sqliteRowsExamined: null, privateMemoryBytes: null, sharedPageBytes: null,
      privateDirtyBytes: null, inflightBufferBytes: null, sqliteCacheBytes: null } });
  using meter = rangeMeter();
  for (const count of paths) {
    const samples: RangeSample[][] = [];
    for (let round = 1; round <= rounds; round++) {
      try {
        const valid = run(count, meter);
        assert.deepEqual(valid.samples.map(({ phase }) => phase), rangePhases);
        samples.push(valid.samples);
        for (const sample of valid.samples) emit({ type: 'sample', paths: count, round, ...sample });
        emit({ type: 'correctness', paths: count, round, status: 'pass', checks: valid.checks });
      } catch (error) {
        emit({ type: 'correctness', paths: count, round, status: 'fail', reason: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    }
    for (const [index, phase] of rangePhases.entries()) emit({ type: 'summary', paths: count, phase,
      elapsedMs: distribution(samples.map(round => round[index]!.elapsedMs)),
      metrics: Object.fromEntries((Object.keys(counters()) as (keyof Metrics)[]).map(key =>
        [key, distribution(samples.map(round => round[index]!.metrics[key]))])) });
  }
}
