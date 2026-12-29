// bun tests/merkle-update-benchmark.ts [scales=20000,100000,1000000] [fanout=64] [rounds=3]
// bun tests/merkle-update-benchmark.ts --acceptance [scales=20000,100000,1000000] [rounds=3]
import { Database } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { statfsSync, statSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { join } from 'node:path';
import type { TreeEntry } from '../src/collaboration/contribution-replay.ts';
import { compareMerklePaths, initializeMerklePages, MerklePages, merklePageBudget, merklePageDiagnostics, merklePageSlots,
  type MerkleDifference, type MerkleEdit, type MerklePageDiagnostics, type MerklePageOptions, type MerkleRow } from '../src/storage/merkle-pages.ts';
import { releaseStorageReadCache, storageRead } from '../src/storage/storage-read-cache.ts';
import { decode, encode } from '../src/storage/version-record.ts';
import { assertDelta, assertImage, drain, measureRange, moveFrom, observations, pointPath, rangeImage, rangeRequests, replayRequest,
  readMerkleHeight, runRangeAcceptance, sqliteIntegrity, type RangeMeter, type RangeSample } from './range-benchmark-fixture.ts';
import { pageStorage, type PageStorage } from './scan-background-fixture.ts';
import { entry, tempReplay } from './version-replay-fixture.ts';

const rules = 'ascii-fold-v1' as const;
const long = `long/dependency-${'a'.repeat(110)}/package-${'東京'.repeat(23)}/generated-${'nested-segment-'.repeat(6)}`;
const unicode = ['Café', 'Cafe\u0301', '東京', 'Δelta', 'Straße', '😀'] as const;
const casePath = 'wide/CaseRename.bin';
const caseAlias = 'wide/cASERENAME.bin';
const missing = 'wide/never-present.bin';
const seedPaths = [casePath, 'wide/Café.marker', 'wide/Cafe\u0301.marker'] as const;
const emit = (row: unknown) => console.log(JSON.stringify(row));
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const fold = (path: string) => path.replace(/[A-Z]/g, c => c.toLowerCase());
const counters = Object.keys(merklePageDiagnostics()) as (keyof MerklePageDiagnostics)[];
const phases = ['one', 'mixed', 'one_after_mixed', 'wide_insert', 'wide_delete'] as const;
type Phase = typeof phases[number];
type Layout = { name: string; layout: NonNullable<MerklePageOptions['layout']> };
type Sample = { ms: number } & MerklePageDiagnostics;
type PhysicalSize = { dbBytes: number; walBytes: number };

function pathOf(id: number) {
  const stem = id.toString().padStart(7, '0');
  switch (id % 6) {
    case 0: case 1: case 2: return `wide/Item-${stem}.bin`;
    case 3: case 4: return `${long}/Module-${stem}-${'Ünité-'.repeat(id % 9)}.js`;
    default: return `locale/${unicode[Math.floor(id / 6) % unicode.length]}/${unicode[Math.floor(id / 36) % unicode.length]}-${stem}.txt`;
  }
}

function file(path: string, id: number, generation = 0): MerkleRow {
  return { path, entry: [id % 17 ? 0o100644 : 0o100755, digest(`${id % 29}/${generation}`), 128 + (id % 9) * 128,
    `file-${id}`, `base-${id}`], origin: `source-${generation}` };
}

function fixture(count: number) {
  const rows = new Map<string, MerkleRow>();
  const add = (row: MerkleRow) => rows.set(row.path, row);
  for (let n = 0; n < count; n++) {
    const path = pathOf(n);
    for (let at = path.indexOf('/'); at !== -1; at = path.indexOf('/', at + 1)) {
      const directory = path.slice(0, at);
      if (!rows.has(directory)) add({ path: directory, entry: [0o040000, null, 0, null, null], origin: null });
    }
    add(file(path, n));
  }
  for (const [n, path] of seedPaths.entries()) add(file(path, count + n));
  return rows;
}

function editPlan(count: number, phase: Phase, round: number, oracle: Map<string, MerkleRow>): MerkleEdit[] {
  const stamp = round * phases.length + phases.indexOf(phase) + 1;
  const first = (round * 31) % count;
  const remove = (path: string) => ({ path, entry: null, origin: null });
  const presentPath = (id: number) => {
    const base = pathOf(id), present = oracle.has(base) ? base : `${base}-新增`;
    assert(oracle.has(present), `Missing logical path: ${present}`);
    return present;
  };
  if (phase === 'one' || phase === 'one_after_mixed') {
    const id = (first + (phase === 'one' ? 0 : 1)) % count;
    return [file(presentPath(id), id, stamp)];
  }
  if (phase === 'wide_insert' || phase === 'wide_delete') {
    return Array.from({ length: 3 * merklePageSlots }, (_, n) => {
      const path = `wide/Ω-split-${n.toString().padStart(4, '0')}.bin`;
      return phase === 'wide_insert' ? file(path, count + n + 10, stamp) : remove(path);
    });
  }
  const from = round % 2 ? caseAlias : casePath, to = round % 2 ? casePath : caseAlias;
  const renamed = oracle.get(from);
  assert(renamed, `Missing case rename preimage: ${from}`);
  const edits: MerkleEdit[] = [remove(from), { ...renamed, path: to }];
  const width = Math.min(48, Math.floor(count / 4));
  for (let n = 0; n < width; n++) {
    const id = (first + Math.floor(n * count / width)) % count;
    const base = pathOf(id), alternate = `${base}-新增`;
    const before = presentPath(id);
    edits.push(remove(before), file(before === base ? alternate : base, id, stamp));
  }
  return edits;
}

function span(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  return { total: samples.reduce((sum, n) => sum + n, 0), max: sorted.at(-1), samples,
    ...(samples.length > 1 && { p50: sorted[Math.ceil(sorted.length * 0.5) - 1], p95: sorted[Math.ceil(sorted.length * 0.95) - 1] }) };
}

function summary(samples: Sample[]) {
  return { samples: samples.length, ms: span(samples.map(row => row.ms)),
    io: Object.fromEntries(counters.map(key => [key, span(samples.map(row => row[key]))])) };
}

function rowEvidence(entry: TreeEntry | undefined) {
  return entry ? { path: entry.path, entry: [entry.mode, entry.object, entry.size, entry.fileId ?? null, entry.baseFileId ?? null] } : null;
}

function checkPoint(actual: TreeEntry | undefined, expected: MerkleRow | undefined) {
  assert.deepEqual(rowEvidence(actual), expected ? { path: expected.path, entry: expected.entry } : null);
}

function apply(oracle: Map<string, MerkleRow>, edits: readonly MerkleEdit[], differences?: MerkleDifference[]) {
  for (const { path, entry, origin } of edits) {
    const after = entry ? { path, entry, origin: origin ?? null } : null;
    differences?.push({ before: oracle.get(path) ?? null, after });
    if (after) oracle.set(path, after);
    else oracle.delete(path);
  }
}

const differencePath = (change: MerkleDifference) => (change.before ?? change.after)!.path;
const diffSort = (a: MerkleDifference, b: MerkleDifference) => compare(differencePath(a), differencePath(b));
const fileSize = (path: string) => statSync(path, { throwIfNoEntry: false })?.size ?? 0;
const physical = (file: string): PhysicalSize => ({ dbBytes: fileSize(file), walBytes: fileSize(`${file}-wal`) });

function verifyImage(pages: MerklePages, root: string, oracle: Map<string, MerkleRow>) {
  let count = 0, previous = '';
  const hash = createHash('sha256');
  for (const row of pages.rows(root)) {
    const key = fold(row.path).replaceAll('/', '\0') + '\0';
    assert(key > previous, `Duplicate or out-of-order path: ${row.path}`);
    previous = key;
    assert.deepEqual(row, oracle.get(row.path), row.path);
    hash.update(JSON.stringify(row));
    count++;
  }
  assert.equal(count, oracle.size);
  return hash.digest('hex');
}

function run(folder: string, count: number, layout: Layout, rounds: number) {
  const file = join(folder, `${count}-${layout.name}.db`);
  const diagnostics = merklePageDiagnostics();
  const options = { rules, diagnostics, ...(layout.name !== 'production' && { layout: layout.layout }) };
  const measured = <T>(run: () => T) => {
    Object.assign(diagnostics, merklePageDiagnostics());
    const start = performance.now();
    const value = run();
    return { value, sample: { ms: performance.now() - start, ...diagnostics } };
  };
  const model = fixture(count);
  const initial = [...model.values()].sort((a, b) => compareMerklePaths(a.path, b.path, rules));
  let fixtureBytes = 0, maxPathBytes = 0;
  for (const { path } of initial) {
    const bytes = Buffer.byteLength(path);
    fixtureBytes += bytes;
    maxPathBytes = Math.max(maxPathBytes, bytes);
  }
  emit({ type: 'fixture', layout: layout.name, files: count + seedPaths.length, paths: model.size, fixtureBytes, maxPathBytes });
  const phasesByName = new Map<string, Sample[]>();
  const record = (phase: string, sample: Sample) => {
    const rows = phasesByName.get(phase);
    if (rows) rows.push(sample);
    else phasesByName.set(phase, [sample]);
  };
  const versions: Array<{ root: string; edits: MerkleEdit[] }> = [];
  {
    using db = new Database(file, { strict: true });
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0');
    initializeMerklePages(db);
    db.exec('CREATE TABLE bench_roots (version INTEGER PRIMARY KEY,root TEXT NOT NULL)');
    const pages = new MerklePages(db, options);
    const pin = db.query('INSERT INTO bench_roots(root) VALUES (?)');
    const boot = measured(() => db.transaction(() => {
      const root = pages.buildSorted(initial);
      pin.run(root);
      return root;
    }).immediate());
    initial.length = 0;
    record('bulk_build', boot.sample);
    let root = boot.value;
    versions.push({ root, edits: [] });
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const initialStorage: PageStorage & PhysicalSize = { ...physical(file), ...pageStorage(db) };
    for (let round = 0; round < rounds; round++) for (const phase of phases) {
      const edits = editPlan(count, phase, round, model);
      const ordered = edits.toSorted((a, b) => compareMerklePaths(a.path, b.path, rules));
      const old = root;
      const { walBytes } = physical(file);
      const result = measured(() => db.transaction(() => {
        const next = pages.editSorted(old, ordered);
        pin.run(next);
        return next;
      }).immediate());
      root = result.value;
      assert.notEqual(root, old, phase);
      record(`${phase}/commit`, result.sample);
      const walGrowthBytes = physical(file).walBytes - walBytes;
      const expectedDiff: MerkleDifference[] = [];
      apply(model, edits, expectedDiff);
      const compared = measured(() => [...pages.diff(old, root)]);
      assert.deepEqual(compared.value.sort(diffSort), expectedDiff.sort(diffSort), `${phase}: independent diff`);
      record(`${phase}/compare`, compared.sample);
      const caseExpected = model.get(casePath) ?? model.get(caseAlias);
      const edited = edits.find(value => value.entry) ?? edits.at(-1)!;
      const wantedPoint = model.get(edited.path);
      const probes = [[pathOf(0), model.get(pathOf(0))], [pathOf(3), model.get(pathOf(3))],
        [pathOf(5), model.get(pathOf(5))], [caseAlias, caseExpected], [edited.path, wantedPoint], [missing, undefined]] as const;
      for (const [path, expected] of probes) {
        const cold = measured(() => pages.entry(root, path));
        checkPoint(cold.value, expected);
        record(`${phase}/point_uncached`, cold.sample);
      }
      for (const [path] of probes) storageRead(db, () => pages.entry(root, path));
      for (const [path, expected] of probes) {
        const warm = measured(() => storageRead(db, () => pages.entry(root, path)));
        checkPoint(warm.value, expected);
        record(`${phase}/point_warm`, warm.sample);
      }
      versions.push({ root, edits });
      emit({ type: 'operation', count, layout: layout.name, round: round + 1, phase, changed: edits.length,
        commit: result.sample, compare: compared.sample, walGrowthBytes });
    }
    const finalStorage = { ...physical(file), ...pageStorage(db) };
    assert.equal(finalStorage.pages - initialStorage.pages,
      [...phasesByName].filter(([name]) => name.endsWith('/commit')).reduce((n, [, samples]) => n + samples.reduce((k, s) => k + s.pagesWritten, 0), 0));
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const checkpointed = physical(file);
    emit({ type: 'storage', layout: layout.name, count, initial: initialStorage, final: finalStorage, checkpointed,
      growth: { pages: finalStorage.pages - initialStorage.pages, encodedBytes: finalStorage.encodedBytes - initialStorage.encodedBytes,
        checkpointedDbBytes: checkpointed.dbBytes - initialStorage.dbBytes },
      sqlite: { version: db.query('SELECT sqlite_version() AS version').get(), pageSize: db.query('PRAGMA page_size').get(),
        journal: db.query('PRAGMA journal_mode').get(), synchronous: db.query('PRAGMA synchronous').get(),
        autoCheckpoint: db.query('PRAGMA wal_autocheckpoint').get() } });
    releaseStorageReadCache(db);
  }

  model.clear();
  const reopenedModel = fixture(count);
  const proofs: string[] = [];
  using reopened = new Database(file, { readonly: true, strict: true });
  const pages = new MerklePages(reopened, options);
  const roots = reopened.query<{ root: string }, []>('SELECT root FROM bench_roots ORDER BY version').all();
  assert.deepEqual(roots.map(({ root }) => root), versions.map(({ root }) => root));
  const read = measured(() => pages.entry(roots[0]!.root, pathOf(3)));
  checkPoint(read.value, reopenedModel.get(pathOf(3)));
  record('reopened/old_root_first_point', read.sample);
  for (const [n, { root, edits }] of versions.entries()) {
    apply(reopenedModel, edits);
    for (const { path } of edits) {
      const expected = path === casePath || path === caseAlias
        ? reopenedModel.get(casePath) ?? reopenedModel.get(caseAlias) : reopenedModel.get(path);
      checkPoint(pages.entry(root, path), expected);
    }
    if (n === 0 || n === phases.length - 1 || n === versions.length - 1) {
      proofs.push(verifyImage(pages, root, reopenedModel));
    }
  }
  const lastRoot = roots.at(-1)!.root;
  const wide = [...reopenedModel.keys()].filter(p => p.startsWith('wide/') && !p.slice(5).includes('/'));
  wide.sort((a, b) => compare(fold(a), fold(b)));
  const listed: string[] = [];
  for (;;) {
    const page = measured(() => pages.children(lastRoot, 'wide', listed.at(-1), 37));
    if (!page.value.length) break;
    record('reopened/wide_directory_page', page.sample);
    for (const entry of page.value) {
      checkPoint(entry, reopenedModel.get(entry.path));
      listed.push(entry.path);
    }
    assert(listed.length <= wide.length, 'Directory pagination did not advance');
  }
  assert.deepEqual(listed, wide, 'Wide directory membership and continuation order');
  for (const [phase, samples] of phasesByName) emit({ type: 'summary', layout: layout.name, count, phase, ...summary(samples) });
  emit({ type: 'correctness', layout: layout.name, count, historicalRoots: roots.length, fullImageProofs: proofs, wideChildren: wide.length });
  return proofs;
}

function integer(text: string, label: string, min: number, max: number) {
  const n = Number(text);
  assert(Number.isSafeInteger(n) && n >= min && n <= max, `${label} must be in ${min}–${max}`);
  return n;
}

function acceptance(count: number, meter: RangeMeter) {
  using temp = tempReplay();
  const file = join(temp.root, 'range.db');
  const initial = rangeImage(count);
  const requests = rangeRequests(count);
  const samples: RangeSample[] = [];
  const changes: { root: string; diff: MerkleDifference[] }[] = [];
  const writer = new Database(file, { strict: true });
  const pages = new MerklePages(writer);
  let initialRoot: string;
  let observation: { roots: string[]; oldPoint: TreeEntry | undefined; oldRange: TreeEntry[]; drainMs: number };
  let writerClosed = false;
  try {
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    initializeMerklePages(writer);
    writer.exec('CREATE TABLE acceptance_roots (seq INTEGER PRIMARY KEY, root TEXT NOT NULL)');
    const insert = writer.query('INSERT INTO acceptance_roots (root) VALUES (?)');
    const originOf = (id: string | null | undefined) => id == null ? null : `fixture-source:${id}`;
    const initialRows = function* () {
      for (const item of initial.values()) yield { path: item.path, entry: encode(entry(item)), origin: originOf(item.fileId) };
    };
    let root = writer.transaction(() => {
      const value = pages.build(initialRows());
      insert.run(value);
      return value;
    }).immediate();
    initial.clear();
    drain(writer);
    initialRoot = root;
    const asEntry = function* (root: string, prefix?: string) {
      for (const { path, entry } of pages.rows(root, prefix)) if (entry) yield decode(path, entry);
    };
    for (const [phase, request] of requests) {
      const { value, sample } = measureRange(meter, phase, file, () => {
        const edits = observations(request, prefix => asEntry(root, prefix));
        const old = root;
        root = writer.transaction(() => {
          const next = pages.edit(old, [...edits].map(([path, row]) =>
            ({ path, entry: encode(row ?? undefined), origin: originOf(row?.fileId) })));
          if (next !== old) insert.run(next);
          return next;
        }).immediate();
        return { root, diff: [...pages.diff(old, root)] };
      });
      assert.equal(sample.metrics.fullTreeBuilds + sample.metrics.fullTreeEnumerations, 0, phase);
      assert.equal(value.root === (changes.at(-1)?.root ?? initialRoot), phase === 'silent', phase);
      if (phase !== 'silent') assert(sample.metrics.pageRowsWritten > 0 && sample.metrics.hashBytes >= sample.metrics.pageBytesWritten, phase);
      sample.changedPaths = value.diff.length;
      changes.push(value);
      samples.push(sample);
    }
    const historical = measureRange(meter, 'history_reopen', file, () => {
      const started = performance.now();
      drain(writer);
      const drainMs = performance.now() - started;
      writer.close();
      writerClosed = true;
      using reader = new Database(file, { strict: true, readonly: true });
      const persisted = reader.query<{ root: string }, []>('SELECT root FROM acceptance_roots ORDER BY seq').all();
      const history = new MerklePages(reader);
      const root = persisted[0]!.root;
      return { roots: persisted.map(row => row.root), oldPoint: history.entry(root, pointPath(0)),
        oldRange: history.children(root, `${moveFrom}/nested`, undefined, 7), drainMs };
    });
    observation = historical.value;
    historical.sample.drainMs = observation.drainMs;
    samples.push(historical.sample);
  } finally {
    if (!writerClosed) writer.close();
  }
  using audit = new Database(file, { strict: true, readonly: true });
  sqliteIntegrity(audit);
  const recovered = new MerklePages(audit);
  const model = rangeImage(count);
  assert.deepEqual(observation.roots, [initialRoot, ...changes.slice(1).map(change => change.root)]);
  assert.deepEqual(observation.oldPoint, entry(model.get(pointPath(0))!));
  const oldMembers = [...model.values()].filter(row => row.path.startsWith(`${moveFrom}/nested/`)).sort((a, b) => compare(a.path, b.path));
  assert.deepEqual(observation.oldRange, oldMembers.slice(0, 7).map(entry));
  for (const [i, [phase, request]] of requests.entries()) {
    const expected = replayRequest(model, request);
    const { diff } = changes[i]!;
    const root = observation.roots[i]!;
    if (phase === 'single' || phase === 'post_batch_single') {
      samples[i]!.merkleHeight = Math.max(readMerkleHeight(audit, observation.roots[i - 1]!), readMerkleHeight(audit, root));
    }
    assertDelta(diff.map(({ before, after }) => ({
      path: (before ?? after)!.path,
      before: before?.entry ? decode(before.path, before.entry) : null,
      after: after?.entry ? decode(after.path, after.entry) : null,
    })), expected);
    for (const { before, after } of diff) for (const row of [before, after]) if (row) {
      assert.equal(row.origin, row.entry?.[3] == null ? null : `fixture-source:${row.entry[3]}`, row.path);
    }
    assertImage((function* () {
      for (const row of recovered.rows(root)) {
        assert(row.entry, `Unexpected origin-only row at ${row.path}`);
        assert.equal(row.origin, row.entry[3] === null ? null : `fixture-source:${row.entry[3]}`, row.path);
        yield decode(row.path, row.entry);
      }
    })(), model);
  }
  return { samples, checks: { integrity: true as const, fullEnumeration: true as const, sequentialReplay: true as const,
    historicalRead: true as const, historicalRoots: observation.roots, auditedRoots: observation.roots.length, rawModesAndOrigins: true } };
}

if (process.argv[2] === '--acceptance') runRangeAcceptance('merkle', 'production default immutable Merkle page layout',
  'fresh SQLite database per round; history uses a new connection; OS cache not dropped',
  'SQLite WAL/FULL, committed root rows, measured final truncate checkpoint and close; no CAS payload I/O', acceptance);
else legacyLayouts();

function legacyLayouts() {
const [, , scales = '20000,100000,1000000', width = String(merklePageSlots), repeat = '3'] = process.argv;
const sizes = [...new Set(scales.split(',').map(n => integer(n, 'Logical path count', 100, 1_000_000)))];
const slots = integer(width, 'Fanout', 2, 1024);
const rounds = integer(repeat, 'Rounds', 1, 30);
const defaultLayout = { slots: merklePageSlots, budget: merklePageBudget };
const layouts: Layout[] = [
  { name: 'fixed_fanout', layout: { slots, budget: Infinity } },
  { name: 'budget_8k', layout: { slots: 1024, budget: 8 * 1024 } },
  { name: 'budget_16k', layout: { slots: 1024, budget: 16 * 1024 } },
  { name: 'budget_32k', layout: { slots: 1024, budget: 32 * 1024 } },
  { name: 'production', layout: defaultLayout },
];
using temp = tempReplay();
emit({ type: 'environment', experiment: 'production_immutable_merkle_pages', sizes, rounds, rules,
  layouts: layouts.map(({ name, layout: { slots, budget } }) => ({ name, slots, byteBudget: Number.isFinite(budget) ? budget : 'unbounded' })),
  platform: process.platform, arch: process.arch, release: release(), bun: Bun.version, fsType: statfsSync(temp.root).type,
  cpu: cpus()[0]?.model, cores: cpus().length, memoryBytes: totalmem(),
  scope: 'real page codec, SQLite I/O, edits and root comparison; logical paths, no provider, CAS content I/O or workspace version publication',
  io: 'page reads are loaded page bodies, page writes are newly inserted page bodies; WAL includes the SQLite transaction and benchmark version reference',
  cache: 'fresh database per layout; points separate uncached and prewarmed application cache; reopen uses a new SQLite connection, OS caches not dropped' });
for (const [index, count] of sizes.entries()) {
  let expected: string[] | undefined;
  for (let n = 0; n < layouts.length; n++) {
    using database = tempReplay();
    const proofs = run(database.root, count, layouts[(index + n) % layouts.length]!, rounds);
    if (expected) assert.deepEqual(proofs, expected, 'Layouts produced different images');
    else expected = proofs;
  }
}

// Identical logical images with different physical boundaries must also compare equal
// in the real hash-skipping comparator, not merely in the independent full enumeration.
{
  using db = new Database(':memory:', { strict: true });
  initializeMerklePages(db);
  const count = 240;
  const rows = [...fixture(count).values()].sort((a, b) => compareMerklePaths(a.path, b.path, rules));
  const fixed = new MerklePages(db, { rules, layout: { slots: 64, budget: Infinity } }).buildSorted(rows);
  const budgeted = new MerklePages(db, { rules, layout: { slots: 1024, budget: 16 * 1024 } }).buildSorted(rows);
  assert.notEqual(fixed, budgeted, 'Cross-layout fixture must create different boundaries');
  const diagnostics = merklePageDiagnostics();
  const pages = new MerklePages(db, { rules, diagnostics });
  const start = performance.now();
  const differences = [...pages.diff(fixed, budgeted)];
  const elapsedMs = performance.now() - start;
  assert.deepEqual(differences, []);
  emit({ type: 'cross_layout_comparison', count, elapsedMs, ...diagnostics });
}
}
