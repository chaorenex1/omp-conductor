// bun tests/discovery-benchmark.ts [dependency-files=128] [rounds=2]
// Set TMPDIR to an ext4 directory on WSL, or an APFS directory on a real Mac.
import { strict as assert } from 'node:assert';
import { statfsSync, utimesSync } from 'node:fs';
import type * as Subprocess from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { cpus, release, totalmem } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import { componentManifest, providerPath } from '../bin/workspace-component.mjs';
import type { DiscoveryLoss, DiscoveryMessage, DiscoveryReady } from '../src/host/discovery-wire.ts';
import type { RealScanStats } from '../src/publication/real-files.ts';
import type { WorkspaceStore } from '../src/storage/workspace-store.ts';

const [countArg = '128', roundsArg = '2', ...extra] = process.argv.slice(2);
const count = Number(countArg), rounds = Number(roundsArg);
assert(!extra.length && Number.isInteger(count) && count > 0 && count <= 100_000, 'dependency-files must be in [1, 100000]');
assert(Number.isInteger(rounds) && rounds > 0 && rounds <= 15, 'rounds must be in [1, 15]');

const config = 'src/config.txt', offlineFile = 'node_modules/shard-0/dep-0.txt';
const stamp = 1_700_000_000;
const sampleBytes = { bytes: true } as const;
const binary = providerPath();
const manifest = componentManifest(binary);
const childProcess = createRequire(import.meta.url)('node:child_process') as typeof Subprocess;
const spawn = childProcess.spawn;
let capturePipe: ((pipe: Writable) => void) | undefined;
childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
  const child = Reflect.apply(spawn, childProcess, args) as Subprocess.ChildProcess;
  const [command, argv] = args;
  if (capturePipe && command === binary && Array.isArray(argv) && argv.length === 1 && argv[0] === '--discover' && child.stdin)
    capturePipe(child.stdin);
  return child;
}) as typeof spawn;
syncBuiltinESMExports();
using restoreSpawn = { [Symbol.dispose]() { childProcess.spawn = spawn; syncBuiltinESMExports(); } };

// Install the observer's pipe capture before loading the production spawn binding.
const [{ captureProject }, { externalInputs, realInputs }, { readRealDiscoveryCursor }, { openWorkspaceStore },
  { captureSpace, elapsed, emit, failure, physicalIo, recordSample, sampleMemory, storageEvidence, summarizeSamples },
  { productionObservation, within }, { assertProjection, contentChanges, enumerate, pathIndexRepository }, { confirmed, inspectSqlite }] =
  await Promise.all([import('../src/baseline/baseline-capture.ts'), import('../src/storage/input-history.ts'),
    import('../src/storage/real-discovery-cursor.ts'), import('../src/storage/workspace-store.ts'),
    import('./capture-evidence.ts'), import('./discovery-fixture.ts'), import('./path-index-fixture.ts'),
    import('./scan-background-fixture.ts')]);
const phaseNames = ['first-index', 'quiet-restart', 'online-same-size-restored-stamp', 'offline-ignored-edit', 'observer-discontinuity'] as const;
type Phase = typeof phaseNames[number];
type ReadyEvidence = Pick<DiscoveryReady, 'from' | 'cursor' | 'gap' | 'source'> & { candidates: number };
type IndexConfirmation = { sequence: number; floor: number; scope: 'whole' | 'scoped' };
type Measurement = { phase: Phase; startedAt: number; ready: ReadyEvidence[]; wireReadyMs: number[]; indexConfirmations: IndexConfirmation[];
  firstNamedHintAt?: number; relevantHints: number; losses: DiscoveryLoss[]; stageAt: Map<string, number>;
  confirmationCallsMs: number[]; scan?: RealScanStats; noticeAt?: number; expectedNotice?: string;
  storeOpenMs?: number; baselineCaptureMs?: number; lossAt?: number; closeMs?: number };
const results = new Map<string, number[]>();

for (let round = 1; round <= rounds; round++) {
  using repo = pathIndexRepository({ [config]: 'limit=1\n' });
  const { root, write } = repo;
  for (let i = 0; i < count; i++) write(`node_modules/shard-${Math.floor(i / 32)}/dep-${i}.txt`, 'mode=A\n');
  utimesSync(join(root, config), stamp, stamp);
  utimesSync(join(root, offlineFile), stamp, stamp);
  let oracle = enumerate(root, sampleBytes);
  const files = [...oracle.paths.values()].filter(row => row.entry.object !== null);
  const workload = { files: files.length, paths: oracle.paths.size,
    logicalBytes: files.reduce((sum, { entry }) => sum + entry.size, 0),
    uniqueBytes: [...new Map(files.map(({ entry }) => [entry.object, entry.size])).values()].reduce((sum, size) => sum + size, 0) };
  if (round === 1) emit({ type: 'environment', platform: process.platform, arch: process.arch, os: release(), bun: Bun.version,
    filesystemMagic: statfsSync(root).type, cpu: cpus()[0]?.model, cores: cpus().length, memoryBytes: totalmem(),
    providerSha256: manifest.sha256, backend: manifest.backend, count, rounds, workload,
    cache: 'fresh disposable repository per round; restart reopens provider/store, not OS cold', physicalIo,
    scope: 'real provider, production baseline/watcher/worker/confirmation/notification; independent full check outside timings' });

  let current: Measurement | undefined;
  let onLoss: ((message: DiscoveryLoss) => void) | undefined;
  function wire(message: DiscoveryMessage, armedAt: number) {
    const now = performance.now();
    if (message.type === 'ready') {
      const { from, cursor, gap, candidates, source } = message;
      current?.ready.push({ from, cursor, gap, candidates: candidates.length, source });
      current?.wireReadyMs.push(now - armedAt);
    } else if (message.type === 'loss') {
      current?.losses.push(message);
      if (current) current.lossAt ??= now;
      onLoss?.(message);
    } else if (current?.expectedNotice && message.candidates.some(candidate => candidate.path === current?.expectedNotice)) {
      current.firstNamedHintAt ??= now;
      current.relevantHints++;
    }
  }

  async function open(first: boolean) {
    const clock = performance.now();
    const normal = openWorkspaceStore(root, 'local');
    try {
      if (first) normal.start('Measure production discovery with independent on-disk verification');
      const lease = normal.claimCoordinator('discovery-benchmark');
      if (current) current.storeOpenMs = elapsed(clock);
      if (first) {
        const started = performance.now();
        const result = await captureProject(normal, lease, { kind: 'startup', captureExisting: true });
        assert.equal(result.state, 'prepared');
        if (current) current.baselineCaptureMs = elapsed(started);
      }
      const measured: WorkspaceStore = { ...normal, mutate(change, owner, options) {
        const entered = performance.now();
        let confirmedIndex: IndexConfirmation | undefined;
        try {
          const result = normal.mutate((board, db) => {
            const previous = board.workspace?.realIndex?.sequence;
            const value = change(board, db);
            const index = board.workspace?.realIndex;
            if (index && index.sequence !== previous) {
              const { floor, sequence } = index;
              confirmedIndex = { floor, sequence, scope: index.full && floor === sequence ? 'whole' : 'scoped' };
            }
            return value;
          }, owner, options);
          if (confirmedIndex) current?.indexConfirmations.push(confirmedIndex);
          return result;
        } finally { current?.confirmationCallsMs.push(elapsed(entered)); }
      } };
      const observed = productionObservation(measured, lease, { wire,
        progress(progress) {
          if (!current) return;
          if (!current.stageAt.has(progress.stage)) current.stageAt.set(progress.stage, performance.now());
          if (progress.stage === 'confirmed') current.scan = progress.scanStats;
        },
        notice(message) {
          if (current?.expectedNotice && message.startsWith('文件有变化：') && message.includes(current.expectedNotice))
            current.noticeAt ??= performance.now();
        },
      });
      return { ...observed, async close() {
        try { await observed.watcher.close(); normal.releaseCoordinator(lease); }
        finally { normal.close(); }
      } };
    } catch (error) { normal.close(); throw error; }
  }

  for (const phase of phaseNames) {
    const first = phase === 'first-index', online = phase === 'online-same-size-restored-stamp';
    const loss = phase === 'observer-discontinuity', armed = online || loss;
    const expected = online ? [config] : phase === 'offline-ignored-edit' || loss ? [offlineFile] : [];
    const before = first ? undefined : confirmed(root);
    const cache = armed ? 'existing armed native observer and catalog, OS cache not cleared'
      : 'new provider and control connection, OS cache not cleared';
    const durability = 'production startup/observation, real+shared confirmation transaction and observer/store release';
    const samplesBefore = captureSpace(root);
    let totalMs: number | null = null, readyMs: number | null = null;
    let observation: Awaited<ReturnType<typeof open>> | undefined;
    let activePipe: Writable | undefined, activeInstance: string | undefined;
    let memory: ReturnType<typeof sampleMemory> | undefined;
    try {
      if (phase === 'offline-ignored-edit') {
        write(offlineFile, 'mode=B\n');
        utimesSync(join(root, offlineFile), stamp, stamp);
      }
      if (armed) {
        if (loss) capturePipe = pipe => {
          assert(!activePipe, 'multiple discover children spawned while arming the loss fixture');
          activePipe = pipe;
        };
        try {
          observation = await open(false);
          await observation.watcher.flush(AbortSignal.timeout(30_000));
          if (loss) activeInstance = (await observation.ready).source.instance;
        } finally { capturePipe = undefined; }
      }
      current = { phase, startedAt: performance.now(), ready: [], wireReadyMs: [], indexConfirmations: [], losses: [], relevantHints: 0,
        stageAt: new Map(), confirmationCallsMs: [], expectedNotice: expected[0] };
      memory = sampleMemory();
      observation ??= await open(first);
      try {
        if (online) {
          await observation.reports([config], () => { write(config, 'limit=2\n'); utimesSync(join(root, config), stamp, stamp); }, 30_000);
        } else if (loss) {
          assert(activePipe?.writable && activeInstance, 'the live discovery child pipe was not captured');
          const lost = Promise.withResolvers<DiscoveryLoss>();
          onLoss = lost.resolve;
          activePipe.end();
          const event = await within(lost.promise, 'real native discovery pipe EOF');
          assert.equal(event.source.instance, activeInstance);
          write(offlineFile, 'mode=C\n');
          utimesSync(join(root, offlineFile), stamp, stamp);
        }
        if (!online) await observation.watcher.flush(AbortSignal.timeout(30_000));
        readyMs = elapsed(current.startedAt);
      } finally {
        const closing = performance.now();
        await observation.close();
        observation = undefined;
        current.closeMs = elapsed(closing);
        totalMs = elapsed(current.startedAt);
      }
      const measuredMemory = memory();
      memory = undefined;
      const space = storageEvidence(samplesBefore, captureSpace(root));
      const auditStarted = performance.now();
      const independent = enumerate(root, sampleBytes);
      assert.deepEqual(contentChanges(oracle, independent), expected);
      const after = confirmed(root);
      const changed = expected.length ? 1 : 0;
      assert.equal(after.realSteps - (before?.realSteps ?? 0), changed);
      assert.equal(after.externalSteps - (before?.externalSteps ?? 0), changed);
      assert.equal(after.owner, undefined);
      assert.equal(after.scans + after.chunks + after.stagingBaselines, 0);
      let persistedCursor: string | null;
      const audit = openWorkspaceStore(root, 'local');
      try {
        assertProjection(root, audit, independent, { reverseIdentities: true });
        persistedCursor = readRealDiscoveryCursor(audit.view())?.cursor ?? null;
        if (!changed) assert.deepEqual([after.real, after.head], before ? [before.real, before.head] : [after.baseline, after.baseline]);
        else audit.read((board, db) => {
          const real = realInputs(db, board).at(-1)!, shared = externalInputs(db, board).at(-1)!;
          assert.equal(real.previousRev, before!.real);
          assert.equal(shared.previousRev, before!.head);
          assert.equal(shared.realRevision, real.revision);
          assert.deepEqual([after.real, after.head], [real.revision, shared.revision]);
          for (const step of [real, shared]) {
            assert.deepEqual(step.files.map(file => file.path), expected);
            for (const delta of step.files) for (const [entry, image] of [[delta.before, oracle], [delta.after, independent]] as const) {
              assert(entry);
              const { path, object, size, mode } = entry;
              assert.deepEqual({ path, object, size, mode }, image.paths.get(delta.path)?.entry);
            }
          }
        });
      } finally { audit.close(); }
      repo.checkGit();
      assert.deepEqual(inspectSqlite(root, db => db.query('PRAGMA integrity_check').values()), [['ok']]);
      const ready = current.ready.at(-1) ?? null;
      const whole = current.indexConfirmations.some(row => row.scope === 'whole');
      const coverage = whole ? 'backfill' : ready?.candidates ? 'replay' : armed ? 'live-candidates' : 'silent-continuous';
      if (first || !armed && (!ready?.from || !ready.cursor || ready.gap))
        assert(whole, 'unproven initial or restart coverage was not confirmed by a whole scan');
      if (loss) {
        assert(current.losses.length && ready && ready.source.instance !== activeInstance, 'observer was not replaced after real loss');
        assert(whole, 'lost observer did not confirm a whole worktree scan');
      }
      if (coverage === 'silent-continuous') {
        assert.equal(current.scan?.directoryEntries ?? 0, 0);
        assert.equal(current.scan?.bytesHashed ?? 0, 0);
      }
      if (changed) assert(current.noticeAt !== undefined, 'no notification of the durable change');
      oracle = independent;
      const stage = (key: string) => current?.stageAt.get(key);
      const interval = (start?: number, end?: number) => start === undefined || end === undefined ? null : end - start;
      const phaseMs = { openStoreAndClaim: current.storeOpenMs ?? null, baselineCapture: current.baselineCaptureMs ?? null,
        subscriptionAndReplay: current.wireReadyMs.at(-1) ?? null, subscribeAttemptsMs: current.wireReadyMs,
        writeToFirstNamedHint: online ? interval(current.startedAt, current.firstNamedHintAt) : null,
        disconnectToLoss: interval(current.startedAt, current.lossAt), requestToWorkerLoad: interval(stage('starting'), stage('load')),
        workerLoadToSample: interval(stage('load'), stage('sample')), sampleToCompose: interval(stage('sample'), stage('compose')),
        composeToStage: interval(stage('compose'), stage('stage')), stageToConfirmed: interval(stage('stage'), stage('confirmed')),
        confirmTransactions: current.confirmationCallsMs, confirmedToNotice: interval(stage('confirmed'), current.noticeAt),
        independentOracle: elapsed(auditStarted), close: current.closeMs ?? null };
      assert(totalMs !== null);
      recordSample(results, `${phase}/${coverage}`, totalMs);
      emit({ type: 'sample', phase, round, valid: true, totalMs, readyMs, phaseMs, ready, workload,
        coverage, cache, durability, persistedCursor, losses: current.losses, relevantHints: current.relevantHints,
        indexConfirmations: current.indexConfirmations, lossInjection: loss ? 'owned-stdin-eof' : null,
        scan: current.scan ?? null, changedPaths: expected, counters: { physicalIo, memory: measuredMemory,
          storage: space, scan: current.scan ?? null },
        validation: { verifiedPaths: independent.paths.size, dualChain: true, storedBytes: true, controlIntegrity: true } });
    } catch (error) {
      emit({ type: 'sample', phase, round, valid: false, totalMs, readyMs, cache, durability, workload, failure: failure(error) });
      throw error;
    } finally {
      onLoss = undefined;
      current = undefined;
      memory?.();
      await observation?.close();
    }
  }
}

summarizeSamples(results);
