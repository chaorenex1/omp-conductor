// OMP_CONDUCTOR_LIVE=1 bun tests/scan-background-benchmark.ts [both|local|isolated] [small-files=20000] [large-MiB=32] [rounds=3] [installed-launcher] [supplied.tgz]
// Prefix the arguments with --initial-only to measure startup capture on its own, without a provider probe or progress hooks.
import { strict as assert } from 'node:assert';
import { readFileSync, realpathSync, statfsSync } from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type * as ComponentModule from '../bin/workspace-component.mjs';
import type * as ObjectModule from '../src/collaboration/contribution-replay.ts';
import type * as DispatchModule from '../src/host/dispatch.ts';
import type * as PlanModule from '../src/planning/plan.ts';
import type * as InputModule from '../src/publication/external-input.ts';
import type * as StorageModule from '../src/storage/workspace-store.ts';
import type * as VersionRefsModule from '../src/storage/version-refs.ts';
import { firstMerkleFormat } from '../src/storage/control-db.ts';
import type { VersionRefs } from '../src/storage/version-refs.ts';
import type { WorkspaceLease, WorkspaceStore } from '../src/storage/workspace-store.ts';
import type * as ProjectModule from '../src/tools/project.ts';
import type * as RevisionModule from '../src/workspace/branch-state.ts';
import type * as CheckpointModule from '../src/workspace/checkpoints.ts';
import type * as WorkspaceModule from '../src/workspace/workspace.ts';
import type { Workspace } from '../src/workspace/workspace.ts';
import { assertImages, assertPhysicalImages, confirmed, hashFile, MiB, modes, pageStorage, scanFixture,
  versionRoot, type Files, type Mode } from './scan-background-fixture.ts';
import { captureSpace, distribution, emit, failure, physicalIo, sampleMemory, storageEvidence,
  type SampleFailure, type SampleMemory, type StorageEvidence } from './capture-evidence.ts';

const initialOnly = process.argv[2] === '--initial-only';
const [selection = 'both', paths = '20000', large = '32', repetitions = '3', installedLauncher, tarball] = process.argv.slice(initialOnly ? 3 : 2);
const integer = (text: string, name: string, min: number, max: number) => {
  const value = Number(text);
  assert(Number.isSafeInteger(value) && value >= min && value <= max, `${name} must be in ${min}–${max}.`);
  return value;
};
const files = integer(paths, 'small-files', 1, 100_000);
const largeBytes = integer(large, 'large-MiB', 1, 1024) * MiB + 13;
const rounds = integer(repetitions, 'rounds', 1, 15);
assert(selection === 'both' || (modes as readonly string[]).includes(selection), 'Choose both, local, or isolated.');
assert(initialOnly || process.env.OMP_CONDUCTOR_LIVE === '1', 'Set OMP_CONDUCTOR_LIVE=1 to run on the actual native provider.');
assert(!tarball || installedLauncher, 'Pass the installed launcher when supplying an archive digest.');
const launcher = realpathSync.native(installedLauncher ?? resolve(import.meta.dir, '../bin/omp-conductor.mjs'));
const runtime = dirname(dirname(launcher));
assert.equal(launcher, join(runtime, 'bin', 'omp-conductor.mjs'));
const load = <T>(path: string): Promise<T> => import(pathToFileURL(join(runtime, path)).href);
const [storage, project, input, revisions, references, objects, component] = await Promise.all([
  load<typeof StorageModule>('src/storage/workspace-store.ts'),
  load<typeof ProjectModule>('src/tools/project.ts'),
  load<typeof InputModule>('src/publication/external-input.ts'),
  load<typeof RevisionModule>('src/workspace/branch-state.ts'),
  load<typeof VersionRefsModule>('src/storage/version-refs.ts'),
  load<typeof ObjectModule>('src/collaboration/contribution-replay.ts'),
  load<typeof ComponentModule>('bin/workspace-component.mjs'),
]);
const mounted = initialOnly ? undefined : await Promise.all([
  load<typeof DispatchModule>('src/host/dispatch.ts'),
  load<typeof PlanModule>('src/planning/plan.ts'),
  load<typeof CheckpointModule>('src/workspace/checkpoints.ts'),
  load<typeof WorkspaceModule>('src/workspace/workspace.ts'),
]);
const providerPath = component.providerPath();
await mounted?.[3].assertWorkspaceAvailable();
const packageDetails = JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8')) as { name: string; version: string; dependencies: Record<string, string> };
const group = 'PerfGroup';
const heartbeatMs = 5;
const samples = new Map<string, Array<{ totalMs: number; worstGapMs: number }>>();
type ScanSample = { type: 'sample'; mode: Mode; round: number; phase: string; totalMs: number; worstGapMs: number;
  maxGapAboveIntervalMs: number; workload?: { files: number; bytes: number }; heartbeatTicks: number;
  counters: { memory: SampleMemory; physicalIo: typeof physicalIo; storage: StorageEvidence }; failure?: SampleFailure };

emit({ type: 'environment', package: packageDetails.name, version: packageDetails.version, launcher, initialOnly,
  suppliedTarballSha256: tarball && await hashFile(tarball), providerSha256: await hashFile(providerPath),
  platform: process.platform, architecture: process.arch, osRelease: release(), bun: Bun.version,
  omp: packageDetails.dependencies['@oh-my-pi/pi-coding-agent'], backend: component.backend, protocol: component.protocol,
  driver: component.driver, cpu: cpus()[0]?.model, cores: cpus().length, memoryBytes: totalmem(), heartbeatMs, physicalIo,
  scope: initialOnly ? 'production startup capture, no mount' : 'production startup + reconciliation + mounted restore, virtual filesystem' });

async function measure<T>(rows: ScanSample[], root: string, mode: Mode, round: number, phase: string, run: () => Promise<T>,
  workload?: { files: number; bytes: number }): Promise<T> {
  const diskBefore = captureSpace(root), memory = sampleMemory();
  let previous = 0, worstGapMs = 0, ticks = 0;
  const beat = () => {
    const now = performance.now();
    worstGapMs = Math.max(worstGapMs, now - previous);
    previous = now;
  };
  const timer = setInterval(() => { ticks++; beat(); }, heartbeatMs);
  const start = performance.now();
  previous = start;
  let invalid: ScanSample['failure'];
  try { return await run(); }
  catch (error) { invalid = failure(error); throw error; }
  finally {
    const finished = performance.now();
    clearInterval(timer);
    // Includes the final interval through the confirm callback, not post-operation audits or output.
    worstGapMs = Math.max(worstGapMs, finished - previous);
    rows.push({ type: 'sample', mode, round, phase, totalMs: finished - start, worstGapMs,
      maxGapAboveIntervalMs: Math.max(0, worstGapMs - heartbeatMs), workload, heartbeatTicks: ticks,
      counters: { memory: memory(), physicalIo, storage: storageEvidence(diskBefore, captureSpace(root)) }, failure: invalid });
  }
}

function checkProjection(root: string, store: WorkspaceStore, files: Files) {
  const baseline = store.baseline();
  const real = store.read((board, db) => {
    const tree = input.currentRealTree(db, board, baseline);
    assertImages(tree, files);
    assertImages(revisions.revisionTree(db, baseline, board.workspace!.head!), files);
    return tree;
  });
  const reader = objects.contributionObjects(root);
  for (const path of files.keys()) assert(reader.read(real.get(path)!).equals(readFileSync(join(root, path))), path);
}

function scanVersionRefs(store: WorkspaceStore): VersionRefs {
  return store.read((board, db) => references.readVersionRefs(db, board));
}

function checkScanHistory(store: WorkspaceStore, origin: VersionRefs, transitions: readonly { next: VersionRefs; entries: number }[]) {
  const graph: Array<{ revision: string; parent: string; kind: string; baseline_tree: string; root_identity: string;
    source: string; entries: number }> = [];
  const steps: Array<{ chain: string; ordinal: number; revision: string; previous_rev: string; real_revision: string | null;
    entries: number; complete: number }> = [];
  let previous = origin, realParent = origin.baselineTree;
  for (const [index, { next, entries }] of transitions.entries()) {
    const scan = next.shared.revision;
    assert.match(scan, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    const real = `${scan}:real`, realVersion = `real:${real}`;
    assert.deepEqual(next, { ...origin, real: { revision: real, seq: previous.real.seq + 1 },
      shared: { revision: scan, seq: previous.shared.seq + 1 } });
    const binding = { kind: 'delta', baseline_tree: origin.baselineTree, root_identity: origin.rootIdentity, entries };
    graph.push({ ...binding, revision: scan, parent: previous.shared.revision, source: JSON.stringify({ kind: 'external', id: scan }) },
      { ...binding, revision: realVersion, parent: realParent, source: JSON.stringify({ kind: 'real-scan', id: scan }) });
    const input = { ordinal: index + 1, entries, complete: 1 };
    steps.push({ ...input, chain: 'external', revision: scan, previous_rev: previous.shared.revision, real_revision: real },
      { ...input, chain: 'real', revision: real, previous_rev: previous.real.revision, real_revision: null });
    previous = next;
    realParent = realVersion;
  }
  return store.read((board, db, format) => {
    assert.deepEqual(references.readVersionRefs(db, board), previous);
    const actualGraph = db.query<(typeof graph)[number], [string]>(`SELECT revision,parent,kind,baseline_tree,root_identity,source,entries
      FROM workspace_versions WHERE goal_id=? AND kind<>'baseline' ORDER BY revision`).all(origin.goalId);
    assert.deepEqual(actualGraph, graph.sort((a, b) => a.revision.localeCompare(b.revision)), 'Exact immutable real/shared graph');
    const actualSteps = db.query<(typeof steps)[number], [string]>(`SELECT s.chain,s.ordinal,s.revision,s.previous_rev,s.real_revision,
      d.entry_count AS entries,d.complete FROM workspace_input_steps s LEFT JOIN workspace_input_delta_sets d ON d.set_id=s.set_id
      WHERE s.batch=? ORDER BY s.chain,s.ordinal`).all(board.workspace!.inputHistory!.batch);
    assert.deepEqual(actualSteps, steps.sort((a, b) => a.chain.localeCompare(b.chain) || a.ordinal - b.ordinal), 'Exact logical input chains');
    const roots = format >= firstMerkleFormat ? actualGraph.map(({ revision, parent }) => {
      const root = versionRoot(db, origin.goalId, revision);
      assert.equal(root.parentRootSeal, versionRoot(db, origin.goalId, parent).rootSeal);
      return { revision, ...root };
    }) : undefined;
    return { versions: actualGraph, inputSteps: actualSteps, roots };
  });
}

async function checkMount(checkpoints: typeof CheckpointModule, store: WorkspaceStore, provider: Workspace,
  view: { cwd: string; rootIdentity: string }, expected: Files) {
  const recorded = store.read((board, db) => checkpoints.readLedger(board, db, group));
  assert(recorded);
  const { checkpoint: point, restoreReceipt: receipt, restoreProgress: progress } = recorded.state;
  const bound = recorded.group.view;
  assert(point && receipt && bound && progress);
  const [current, status] = await Promise.all([provider.capture(group), provider.status()]);
  assert.equal(bound.cwd, view.cwd);
  assert.equal(bound.rootIdentity, view.rootIdentity);
  assert.equal(progress.phase, 'confirmed');
  assert.deepEqual(receipt.checkpoint, { id: current.id, seq: current.seq });
  assert.equal(status.views[group]?.seq, point.seq);
  assert.equal(status.views[group]?.generation, point.generation);
  assert.equal(status.views[group]?.rootIdentity, view.rootIdentity);
  assert.equal(status.views[group]?.writableHandles, 0);
  assert.equal(status.epoch, point.epoch);
  assert.equal(current.id, point.id);
  assert.deepEqual(current.changes, point.changes);
  assert.deepEqual(current.revisions, point.revisions);
  await assertPhysicalImages(view.cwd, expected);
  const { verifiedObjects, verifiedObjectBytes, verifiedPaths, verifiedPathBytes, timingsMs } = progress;
  return { id: point.id, seq: point.seq, epoch: point.epoch, generation: point.generation,
    verification: { verifiedObjects, verifiedObjectBytes, verifiedPaths, verifiedPathBytes, timingsMs } };
}

async function stopProvider(store: WorkspaceStore, lease: WorkspaceLease, provider: Workspace) {
  const { instance } = await provider.status();
  await provider.close();
  store.clearProvider(lease, instance);
  store.releaseCoordinator(lease);
}

async function runRound(mode: Mode, round: number, rows: ScanSample[]) {
  using fixture = scanFixture(files, largeBytes);
  const { root, initial } = fixture;
  const store = storage.openWorkspaceStore(root, mode);
  const run = <T>(phase: string, action: () => Promise<T>, work?: { files: number; bytes: number }) =>
    measure(rows, root, mode, round, phase, action, work);
  let provider: Workspace | undefined, closed = false;
  try {
    store.start('Measure real background input and mounted restoration');
    let lease = store.claimCoordinator('initial-owner');
    assert.equal(store.view().workspace!.mode, mode);
    const sqlite = store.read((_board, db, format) => ({ format, version: db.query('SELECT sqlite_version() AS sqlite').get(),
      journal: db.query('PRAGMA journal_mode').get(), synchronous: db.query('PRAGMA synchronous').get(),
      pageSize: db.query('PRAGMA page_size').get() }));
    const sizes = new Map<number, number>(), distinct = new Map<string, number>();
    let bytes = 0;
    for (const image of initial.values()) {
      sizes.set(image.size, (sizes.get(image.size) ?? 0) + 1);
      distinct.set(image.object, image.size);
      bytes += image.size;
    }
    const uniqueBytes = [...distinct.values()].reduce((n, size) => n + size, 0);
    emit({ type: 'fixture', mode, round, files: initial.size, sizes: [...sizes], bytes, uniqueBytes,
      deduplicatedBytes: bytes - uniqueBytes, filesystemType: statfsSync(root).type, sqlite,
      cache: 'fresh repository per round; OS cache not dropped; fixture writes precede each cold logical operation' });
    const authority = { root, store, lease };
    const workload = { files: initial.size, bytes };
    await run('initial_scan', () => project.prepareStartupBaseline(authority), workload);
    checkProjection(root, store, initial);

    const before = confirmed(root, sqlite.format);
    const initialPages = sqlite.format >= firstMerkleFormat ? store.read((_board, db) => pageStorage(db)) : undefined;
    const origin = scanVersionRefs(store);
    assert.deepEqual(origin.real, { revision: origin.baselineTree, seq: 0 });
    assert.deepEqual(origin.shared, origin.real);
    assert.equal(before.realSteps, 0);
    assert.equal(before.externalSteps, 0);
    assert.equal(before.revisions, 0);
    assert.equal(before.scans, 0);
    if (!mounted) {
      await run('startup_close', async () => {
        store.releaseCoordinator(lease);
        store.close();
        closed = true;
      });
      assert.equal(confirmed(root, sqlite.format).owner, undefined);
      await assertPhysicalImages(root, initial);
      fixture.checkGit();
      emit({ type: 'correctness', mode, round, initialOnly: true, real: origin.real, shared: origin.shared,
        verifiedFiles: initial.size, mounted: false, pages: initialPages });
      return;
    }
    const [routing, plan, checkpoints] = mounted;
    const unchanged = await run('reconcile_unchanged', () => input.reconcileRealInputs(store, { lease, measure: true }), workload);
    assert.deepEqual(confirmed(root, sqlite.format), before);
    assert.deepEqual(scanVersionRefs(store), origin);
    const changed = fixture.rewrite(1);
    const bulk = await run('reconcile_bulk', () => input.reconcileRealInputs(store, { lease, measure: true }), workload);
    checkProjection(root, store, changed);
    const bulkRefs = scanVersionRefs(store);
    const path = initial.keys().next().value!;
    const final = fixture.rewrite(2, changed, [path]);
    const onePath = await run('reconcile_one_path', () => input.reconcileRealInputs(store, { lease, paths: [path], measure: true }),
      { files: 1, bytes: final.get(path)!.size });
    for (const result of [unchanged, bulk, onePath]) {
      assert.deepEqual(result.issues, []);
      assert.deepEqual(result.deferred, []);
    }
    checkProjection(root, store, final);
    const confirmedFinal = confirmed(root, sqlite.format);
    const finalRefs = scanVersionRefs(store);
    assert.equal(confirmedFinal.realSteps, 2);
    assert.equal(confirmedFinal.externalSteps, 2);
    assert.equal(confirmedFinal.scans, 0);
    const history = checkScanHistory(store, origin, [{ next: bulkRefs, entries: initial.size }, { next: finalRefs, entries: 1 }]);

    store.mutate(board => { plan.createPlanGroup(board, group).state = 'active'; }, lease);
    let owner = new routing.WorkspaceOwner(store, root, lease, 'PerfCoordinator', 'Main');
    provider = await run('provider_bootstrap', () => owner.ensureProvider());
    const first = provider;
    const opened = await run('mounted_open', () => checkpoints.recoverGroup(store, first, group), workload);
    const checkpoint = await checkMount(checkpoints, store, first, opened, final);
    await run('provider_close', () => stopProvider(store, lease, first));
    provider = undefined;

    lease = store.claimCoordinator('successor');
    owner = new routing.WorkspaceOwner(store, root, lease, 'PerfCoordinator', 'Main');
    provider = await run('provider_restart_bootstrap', () => owner.ensureProvider());
    const restarted = provider;
    const restored = await run('mounted_recovery', () => checkpoints.recoverGroup(store, restarted, group), workload);
    const recovered = await checkMount(checkpoints, store, restarted, restored, final);
    assert.equal(recovered.epoch, checkpoint.epoch + 1);
    assert.equal(recovered.generation, checkpoint.generation + 1);
    assert.equal(recovered.seq, checkpoint.seq);
    await run('provider_restart_close', () => stopProvider(store, lease, restarted));
    provider = undefined;
    const after = confirmed(root, sqlite.format);
    assert.deepEqual(after.history, confirmedFinal.history);
    assert.equal(after.head, confirmedFinal.head);
    assert.equal(after.real, confirmedFinal.real);
    assert.deepEqual(scanVersionRefs(store), finalRefs);
    assert.equal(after.owner, undefined);
    const released = store.view().workspace!;
    assert.equal(released.mode, mode);
    assert.equal(released.provider, undefined);
    await assertPhysicalImages(root, final);
    fixture.checkGit();
    const pages = initialPages && store.read((_board, db) => {
      const final = pageStorage(db);
      return { initial: initialPages, final,
        growth: { pages: final.pages - initialPages.pages, encodedBytes: final.encodedBytes - initialPages.encodedBytes } };
    });
    emit({ type: 'correctness', mode, round, checkpoint, recovered, real: after.real, shared: after.head, history, pages,
      scan: { unchanged: unchanged.scanStats, bulk: bulk.scanStats, onePath: onePath.scanStats },
      scanTimingsMs: { unchanged: unchanged.timing, bulk: bulk.timing, onePath: onePath.timing },
      density: { bulk: 1, onePath: 1 / initial.size }, verifiedFiles: final.size, providerReleased: true });
  } finally {
    try { await provider?.close(); } finally { if (!closed) store.close(); }
  }
}

const selected = selection === 'both' ? modes : [selection as Mode];
for (let round = 1; round <= rounds; round++) {
  const order = round % 2 === 0 ? [...selected].reverse() : selected;
  for (const mode of order) {
    const rows: ScanSample[] = [];
    try { await runRound(mode, round, rows); }
    catch (error) {
      if (!rows.length) emit({ type: 'sample', mode, round, phase: 'setup', valid: false, failure: failure(error) });
      for (const row of rows) emit({ ...row, valid: false, failure: row.failure ?? failure(error) });
      throw error;
    }
    for (const row of rows) {
      const key = `${mode}/${row.phase}`;
      const measurements = samples.get(key) ?? [];
      measurements.push({ totalMs: row.totalMs, worstGapMs: row.worstGapMs });
      samples.set(key, measurements);
      emit({ ...row, valid: true, cache: 'fresh repository per round, OS cache not cleared',
        durability: 'production control/object commits and provider lifecycle; close phases reported separately',
        mibPerSecond: row.workload && row.workload.bytes * 1000 / (MiB * row.totalMs) });
    }
  }
}
for (const [phase, rows] of samples) {
  const worstGapMs = distribution(rows.map(row => row.worstGapMs));
  emit({ type: 'summary', phase, samples: rows.length, totalMs: distribution(rows.map(row => row.totalMs)), worstGapMs,
    initialScanGapBudget: phase.endsWith('/initial_scan') ? { limitMs: 50, observedWithinBudget: worstGapMs.max! < 50 } : undefined });
}
