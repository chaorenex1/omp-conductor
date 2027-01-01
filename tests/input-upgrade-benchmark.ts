// bun tests/input-upgrade-benchmark.ts <installed-format-7-or-10-launcher> [rounds] [input-paths=20789]
import { Database, type Statement } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { readFileSync, realpathSync, statfsSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest } from '../src/baseline/baseline-git.ts';
import { publicPlans, todoOwner } from '../src/planning/team-todo.ts';
import { currentGoalFormat } from '../src/storage/control-db.ts';
import { inputHistoryTables, externalInputs, realIdentities, realInputs } from '../src/storage/input-history.ts';
import { realIndexTables } from '../src/storage/real-index.ts';
import { readVersionRefs } from '../src/storage/version-refs.ts';
import { versionTables } from '../src/storage/version-store.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { boardResponse } from '../src/tools/board-response.ts';
import { revisionTree } from '../src/workspace/branch-state.ts';
import { comparableVersionTree, controlFile, formatTenGraphRows, inputGoal, largeInputCount, seedFormatTen, seedInputUpgrade,
  temporaryInputProject } from './input-upgrade-fixture.ts';

const [, , oldLauncher, requestedRounds = '5', requestedPaths = String(largeInputCount)] = process.argv;
const rounds = Number(requestedRounds), paths = Number(requestedPaths);
assert(oldLauncher && Number.isSafeInteger(rounds) && rounds >= 2 && rounds <= 15, 'Pass an installed format-7 or format-10 launcher and optionally 2–15 rounds.');
assert(Number.isSafeInteger(paths) && paths >= 2 && paths <= 100_000, 'Pass 2–100000 input paths.');
const oldPackage = dirname(dirname(realpathSync(oldLauncher)));
const oldStoreModule = join(oldPackage, 'src', 'storage', 'workspace-store.ts');
const manifest = JSON.parse(readFileSync(join(oldPackage, 'package.json'), 'utf8'));
// The launcher argument selects the installed predecessor and its corresponding measurement.
const oldControl: { currentGoalFormat: number } = await import(pathToFileURL(join(oldPackage, 'src', 'storage', 'control-db.ts')).href);
if (oldControl.currentGoalFormat === 10) {
  await measureFormatTenCutover(oldLauncher);
  process.exit(0);
}
assert.equal(oldControl.currentGoalFormat, 7);
assert.equal(manifest.version, '0.5.1');
// The control is the real store shipped in the previous package, not a hand-written SQL projection.
const old: { openWorkspaceStore(root: string, mode: 'local'): WorkspaceStore } = await import(pathToFileURL(oldStoreModule).href);
using previousProject = temporaryInputProject();
using candidateProject = temporaryInputProject();
const prior = seedInputUpgrade(previousProject.root, paths, 'isolated', root => old.openWorkspaceStore(root, 'local').close());
const fixture = seedInputUpgrade(candidateProject.root, paths);
assert.equal(JSON.stringify(prior.realInputs), JSON.stringify(fixture.realInputs).replaceAll(fixture.baseline.tree, prior.baseline.tree));
const dbBefore = new Database(controlFile(candidateProject.root), { readonly: true, strict: true });
const snapshotBefore = inputGoal(dbBefore).snapshot;
const sqlite = dbBefore.query('SELECT sqlite_version() AS version FROM pragma_database_list LIMIT 1').get();
const page = dbBefore.query('PRAGMA page_size').get();
const journal = dbBefore.query('PRAGMA journal_mode').get();
const synchronous = dbBefore.query('PRAGMA synchronous').get();
dbBefore.close();

function stat(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  return { samples, p50: sorted[Math.ceil(sorted.length * 0.50) - 1], p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1)! };
}
const versions = [
  { format: 7, root: previousProject.root, open: () => old.openWorkspaceStore(previousProject.root, 'local') },
  { format: currentGoalFormat, root: candidateProject.root, open: () => openWorkspaceStore(candidateProject.root, fixture.board.workspace.goalId) },
] as const;
const samples = versions.map(version => {
  const setup = version.open();
  const beforeClaim = performance.now();
  const lease = setup.claimCoordinator('benchmark-owner', board => { board.workspace!.coordinatorMember = 'BenchmarkOwner'; });
  const claimMs = performance.now() - beforeClaim;
  setup.close();
  const started = performance.now();
  const store = version.open();
  try {
    const opened = performance.now();
    const board = store.view();
    const firstViewMs = performance.now() - opened;
    assert.equal(Object.hasOwn(board, 'realInputs'), version.format === 7);
    return { ...version, lease, firstViewMs, openMs: opened - started, claimMs,
      view: [] as number[], read: [] as number[], responses: [] as number[], readAndResponse: [] as number[], controls: [] as number[] };
  } finally { store.close(); }
});

function tools(store: WorkspaceStore, sample: typeof samples[number], round: number) {
  const { lease } = sample;
  const actor = { ...lease, actorSid: lease.session };
  const started = performance.now();
  const current = store.view();
  const observed = performance.now();
  const { plans, tickets } = store.read(board => ({ plans: publicPlans(board), tickets: board.tickets }));
  const finishRead = performance.now();
  const result = boardResponse({ goal: current.goal, plans, tickets, workspace: {
    goalId: current.workspace?.goalId, goalRev: current.workspace?.goalRev, head: current.workspace?.head,
  } }, {});
  const finishResponse = performance.now();
  assert.equal(current.workspace?.realRev, 'real-last');
  const { planRev, ticketRev } = { planRev: plans[0]?.revision, ticketRev: tickets[0]!.recordRev ?? 0 };
  const beforeControl = performance.now();
  const plan = store.applyTodo(actor, `p-${round}`, planRev === undefined ? { op: 'init', list: [{ phase: 'Bench', items: ['Check old inputs'] }] } :
    { op: 'append', phase: 'Bench', revision: planRev, items: [`Check pass ${round}`] }, board => todoOwner(board, actor));
  const status = ticketRev % 2 ? 'in_progress' : 'blocked';
  store.applyTicketRecord(actor, `t-${round}`, { id: 'record', expectedRecordRev: ticketRev, status }, board => {
    const ticket = board.tickets[0]!;
    assert.equal(ticket.recordRev ?? 0, ticketRev);
    return Object.assign(ticket, { recordRev: ticketRev + 1, recordStatus: status });
  });
  const writeMs = performance.now() - beforeControl;
  assert.equal(plan.revision, (planRev ?? 0) + 1);
  return { viewMs: observed - started, readMs: finishRead - observed, responseMs: finishResponse - finishRead,
    readAndResponseMs: finishResponse - observed, writeMs, responseBytes: Buffer.byteLength(result.content[0]!.text) };
}

function profile(open: () => WorkspaceStore, callback: (store: WorkspaceStore) => void) {
  const undo: Array<() => void> = [];
  const wrappedStatements = new WeakSet<Statement>();
  const sql: string[] = [];
  let rowsRead = 0, snapshotWriteBytes = 0, parseMs = 0, serializeMs = 0, parsedBytes = 0, serializedBytes = 0;
  function hook(target: object, key: string, invoke: (fn: Function, receiver: unknown, args: unknown[]) => unknown) {
    const previous = Reflect.get(target, key) as Function;
    Reflect.set(target, key, function (this: unknown, ...args: unknown[]) { return invoke(previous, this, args); });
    undo.push(() => { Reflect.set(target, key, previous); });
  }
  for (const method of ['query', 'prepare']) hook(Database.prototype, method, (fn, db, args) => {
    const statement = Reflect.apply(fn, db, args) as Statement;
    if (wrappedStatements.has(statement)) return statement;
    const text = String(args[0]);
    // Bun binds optimized get/all/run as statement instance methods; a prototype hook misses them.
    // Use a separate target so the wrapper can forward even non-configurable native properties.
    const wrapper = new Proxy(Object.create(Object.getPrototypeOf(statement)) as Statement, {
      get(_target, key) {
        const operation: unknown = Reflect.get(statement, key);
        if (typeof operation !== 'function') return operation;
        if (key === 'iterate' || key === Symbol.iterator) return function* (...bindings: unknown[]) {
          sql.push(text);
          for (const row of Reflect.apply(operation, statement, bindings) as Iterable<unknown>) {
            rowsRead++;
            yield row;
          }
        };
        if (key !== 'get' && key !== 'all' && key !== 'values' && key !== 'run' && key !== 'raw') return operation.bind(statement);
        return (...bindings: unknown[]) => {
          sql.push(text);
          const result: unknown = Reflect.apply(operation, statement, bindings);
          if (key === 'get' && result != null) rowsRead++;
          if ((key === 'all' || key === 'values' || key === 'raw') && Array.isArray(result)) rowsRead += result.length;
          if (key === 'run' && /^UPDATE goals\b/i.test(text.trim())) for (const binding of bindings) {
            if (typeof binding === 'string') snapshotWriteBytes += Buffer.byteLength(binding);
          }
          return result;
        };
      },
    });
    wrappedStatements.add(wrapper);
    return wrapper;
  });
  for (const method of ['run', 'exec']) hook(Database.prototype, method, (fn, db, args) => {
    sql.push(String(args[0]));
    return Reflect.apply(fn, db, args);
  });
  for (const method of ['parse', 'stringify']) hook(JSON, method, (fn, receiver, args) => {
    const started = performance.now();
    const result: unknown = Reflect.apply(fn, receiver, args);
    const elapsed = performance.now() - started;
    if (method === 'parse') {
      parseMs += elapsed;
      if (typeof args[0] === 'string') parsedBytes += Buffer.byteLength(args[0]);
    } else {
      serializeMs += elapsed;
      if (typeof result === 'string') serializedBytes += Buffer.byteLength(result);
    }
    return result;
  });
  try {
    // Wrap statements prepared at open, but only audit actual board reads, rendering and writes.
    const store = open();
    try {
      sql.length = rowsRead = snapshotWriteBytes = parseMs = serializeMs = parsedBytes = serializedBytes = 0;
      callback(store);
    } finally { store.close(); }
  } finally { for (const restore of undo.reverse()) restore(); }
  return { sql: [...new Set(sql)].filter(query => !/^CREATE\b/i.test(query.trim())), rowsRead, snapshotWriteBytes,
    parseMs, serializeMs, parsedBytes, serializedBytes };
}

const stores = samples.map(sample => sample.open());
try {
  for (const [i, store] of stores.entries()) tools(store, samples[i]!, 0);
  for (let round = 1; round <= rounds; ++round) for (const i of round % 2 ? [0, 1] : [1, 0]) {
    const sample = samples[i]!;
    const result = tools(stores[i]!, sample, round);
    sample.view.push(result.viewMs);
    sample.read.push(result.readMs);
    sample.responses.push(result.responseMs);
    sample.readAndResponse.push(result.readAndResponseMs);
    sample.controls.push(result.writeMs);
  }
  const audit = samples.map(sample => profile(sample.open, store => tools(store, sample, rounds + 1)));
  const result = samples.map((sample, i) => {
    const response = tools(stores[i]!, sample, rounds + 2);
    using db = new Database(controlFile(sample.root), { readonly: true, strict: true });
    const row = inputGoal(db);
    assert.equal(row.format, sample.format);
    return { format: row.format, snapshotBytes: Buffer.byteLength(row.snapshot), responseBytes: response.responseBytes,
      firstViewMs: sample.firstViewMs, openMs: sample.openMs, claimMs: sample.claimMs,
      warmViewMs: stat(sample.view), warmReadMs: stat(sample.read), warmResponseMs: stat(sample.responses),
      warmReadAndResponseMs: stat(sample.readAndResponse), pairedPlanAndTicketMs: stat(sample.controls), controlProfile: audit[i] };
  });
  stores[1]!.read((board, db) => {
    const exact = JSON.parse(snapshotBefore).board;
    assert.equal(JSON.stringify(realInputs(db, board)), JSON.stringify(exact.realInputs));
    assert.equal(JSON.stringify(externalInputs(db, board)), JSON.stringify(exact.externalInputs));
    assert.deepEqual({ ...realIdentities(db, board) }, exact.workspace.realIdentities);
    assert.equal(publicPlans(board)[0]?.revision, rounds + 3);
    assert.equal(board.tickets[0]?.recordRev, rounds + 3);
    const refs = readVersionRefs(db, board);
    assert.equal(refs.real.revision, 'real-last');
    assert.equal(refs.shared.revision, 'shared-last');
  });
  const filesystem = statfsSync(candidateProject.root);
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, release: release(), bun: Bun.version, processor: cpus()[0]?.model,
    memory: totalmem(), filesystemType: filesystem.type, mountedProvider: false, sqlite, page, journal, synchronous,
    previousStoreSha256: digest(readFileSync(oldStoreModule)), fixtureEntries: paths, firstInputBytes: fixture.files[0]!.after!.size,
    sourceSnapshotBytes: Buffer.byteLength(snapshotBefore), snapshotWriteBytesDefinition: 'UTF-8 bytes bound to goal updates, not WAL bytes',
    controlProfileDefinition: 'separate instrumented run; SQL and JSON probes are excluded from the timed samples',
    rounds, result }, null, 2));
  const [legacy, candidate] = result;
  if (paths >= largeInputCount) assert(legacy!.snapshotBytes > 256 * 1024, 'Legacy fixture does not exercise a large hot snapshot');
  assert(candidate!.snapshotBytes < 256 * 1024, 'Hot snapshot exceeds the 256 KiB budget');
  assert(Math.max(candidate!.firstViewMs, candidate!.warmViewMs.max, candidate!.warmReadAndResponseMs.max) < 20,
    'Board read/response exceeded 20 ms');
  const historyTables = [...inputHistoryTables, ...realIndexTables, ...versionTables, 'workspace_main_revisions', 'workspace_execution_reports'];
  assert(!candidate!.controlProfile!.sql.some(sql => historyTables.some(table => sql.includes(table))),
    'A control read or write touched a history body table');
  assert(candidate!.controlProfile!.rowsRead > 0);
  assert(candidate!.controlProfile!.snapshotWriteBytes > 0);
} finally {
  for (const [i, store] of stores.entries()) {
    try { store.releaseCoordinator(samples[i]!.lease); } finally { store.close(); }
  }
}

async function measureFormatTenCutover(launcher: string) {
  const claim: number[] = [], validation: number[] = [];
  let versionCount = 0, rootCount = 0, databaseBytes = 0, sourceSnapshotBytes = 0, filesystemType = 0;
  let sqlite: unknown, page: unknown, journal: unknown, synchronous: unknown;
  for (let n = 0; n < rounds; n++) {
    using project = temporaryInputProject();
    const { root } = project;
    const { baseline, versions, replay, lease } = await seedFormatTen(root, launcher, paths);
    using db = new Database(controlFile(root), { readonly: true, strict: true });
    const before = inputGoal(db);
    assert.equal(before.format, 10);
    sourceSnapshotBytes = Buffer.byteLength(before.snapshot);
    filesystemType = statfsSync(root).type;
    sqlite = db.query('SELECT sqlite_version() AS version').get();
    page = db.query('PRAGMA page_size').get();
    journal = db.query('PRAGMA journal_mode').get();
    synchronous = db.query('PRAGMA synchronous').get();
    const graph = formatTenGraphRows(db);
    const ids = db.query<{ revision: string }, [string]>('SELECT revision FROM workspace_versions WHERE goal_id=? ORDER BY revision')
      .all(lease.goalId).map(row => row.revision);
    versionCount = ids.length;
    const store = openWorkspaceStore(root, lease.goalId);
    try {
      const start = performance.now();
      const owner = store.claimCoordinator('merkle-cutover-benchmark');
      claim.push(performance.now() - start);
      const verify = performance.now();
      assert.equal(inputGoal(db).format, currentGoalFormat);
      assert.deepEqual(formatTenGraphRows(db), graph);
      for (const id of ids) {
        assert.deepEqual(comparableVersionTree(revisionTree(db, baseline, id, owner.goalId)),
          comparableVersionTree(versions.revisionTree(db, baseline, id, owner.goalId), replay.baselineIdentities));
      }
      validation.push(performance.now() - verify);
      rootCount = db.query<{ count: number }, []>('SELECT count(*) AS count FROM workspace_version_roots').get()!.count;
      const row = db.query<{ page_size: number; page_count: number }, []>('SELECT * FROM pragma_page_size,pragma_page_count').get()!;
      databaseBytes = row.page_count * row.page_size;
      store.releaseCoordinator(owner);
    } finally { store.close(); }
  }
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, release: release(), bun: Bun.version, processor: cpus()[0]?.model,
    memory: totalmem(), filesystemType, sqlite, page, journal, synchronous, mountedProvider: false, previousStoreSha256: digest(readFileSync(oldStoreModule)),
    source: 10, target: currentGoalFormat, inputPaths: paths, versionCount, rootCount, sourceSnapshotBytes, databaseBytes, rounds,
    coordinatorClaimMs: stat(claim), independentFullReadbackMs: stat(validation) }, null, 2));
}
