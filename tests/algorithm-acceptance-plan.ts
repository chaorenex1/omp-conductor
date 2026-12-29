import { strict as assert } from 'node:assert';

export type Section = 'range' | 'capture' | 'recovery' | 'branches';
export type Event = Record<string, unknown>;
export type Stratum = Record<string, unknown>;
type Sample = { row: Event; stratum: Stratum; metrics: Record<string, number> };
export type EvidenceJob = {
  id: string; section: Section; args: string[]; native?: true; mount?: true; test?: string;
  verify?: (rows: Event[], samples: Sample[]) => void;
  verifyGrowth?: (samples: Sample[]) => void;
};

const rangePhases = ['silent', 'single', 'hundred', 'post_batch_single', 'insert_delete', 'move', 'history_reopen'];
const pointBatchChanges: Record<string, number> = { silent: 0, single: 1, hundred: 100, post_batch_single: 1, insert_delete: 2 };
const rangeCounters = ['rowsReturned', 'rowsChanged', 'pathRowsReturned', 'pathRowsChanged', 'pageRowsRead', 'pageRowsWritten',
  'pageBytesRead', 'pageBytesWritten', 'hashBytes', 'hashUpdates', 'fullTreeBuilds', 'fullTreeEnumerations'] as const;
const nativePhases = ['process-cold-initial', 'process-warm-dedup', 'process-warm-full-rewrite', 'concurrent-small-writer'];
const discoveryPhases = ['first-index', 'quiet-restart', 'online-same-size-restored-stamp', 'offline-ignored-edit', 'observer-discontinuity'];
const restoreWorkloads = ['first-read', 'first-traversal'];
const restoreControls = ['retired-root', 'native-only-tail', 'catalog-digest-mismatch', 'catalog-content-missing'];
const sourceLayouts = ['loose-retained', 'loose-prematerialized'];
const demand = [0, 1, 100];
const rangeDrivers = ['merkle', 'path-index', 'version-replay'] as const;
type RangeDriver = typeof rangeDrivers[number];
type PointWork = Record<typeof rangeCounters[number], number>;
type RangeGrowth = (driver: RangeDriver, paths: number, samples: Sample[]) => void;

export function object(value: unknown, name: string): Event {
  assert(value && typeof value === 'object' && !Array.isArray(value), `Missing or invalid ${name}`);
  return value as Event;
}

function duration(value: unknown, name: string) {
  assert(typeof value === 'number' && Number.isFinite(value) && value >= 0, `Missing or invalid ${name}`);
  return value;
}

function label(value: unknown, name: string) {
  assert(typeof value === 'string' && value.trim().length > 0, `Missing or invalid ${name}`);
  return value;
}

function oneEnvironment(rows: Event[]) {
  const environments = rows.filter(row => row.type === 'environment');
  assert.equal(environments.length, 1, 'Expected one driver environment record');
  return environments[0]!;
}

function keys(actual: string[], expected: string[], name: string) {
  assert.deepEqual(actual.toSorted(), expected.toSorted(), `Missing, duplicate or unexpected ${name}`);
}

function key(...fields: unknown[]) { return JSON.stringify(fields); }

function perRound<T>(rounds: number, makeKeys: (round: number) => T[]) {
  return Array.from({ length: rounds }, (_, index) => makeKeys(index + 1)).flat();
}

function metricsFrom(row: Event, names: string[], nullable: string[] = []) {
  const metrics: Record<string, number> = {};
  for (const name of names) metrics[name] = duration(row[name], name);
  for (const name of nullable) if (row[name] != null) metrics[name] = duration(row[name], name);
  return metrics;
}

function branchTimings(metrics: Record<string, number>, value: unknown, prefix: string) {
  for (const [name, part] of Object.entries(object(value, prefix))) {
    // Driver oracles and fixture construction are correctness costs, not candidate latency.
    if (part === null || name === 'stats' || /oracle|verification|fixture|setup/i.test(name)) continue;
    const key = `${prefix}.${name}`;
    if (typeof part === 'number') metrics[key] = duration(part, key);
    else if (Array.isArray(part)) {
      if (part.length) metrics[`${key}.sum`] = part.reduce((sum, ms) => sum + duration(ms, key), 0);
    } else if (typeof part === 'object') branchTimings(metrics, part, key);
  }
}

function passed(row: Event) {
  assert.equal(row.valid, true, `Invalid ${String(row.phase ?? row.workload ?? row.type)} sample: ${String(row.failure ?? 'missing successful validation')}`);
}

function boundPoint(driver: RangeDriver, paths: number, row: Event, env: Event, work: PointWork) {
  const phase = String(row.phase);
  function limit(counter: keyof PointWork, ceiling: number) {
    assert(work[counter] <= ceiling, `${driver} ${phase} at ${paths} paths: ${counter}=${work[counter]} exceeds ${ceiling}`);
  }
  limit('fullTreeBuilds', 0);
  limit('fullTreeEnumerations', 0);
  assert(work.pathRowsReturned + work.pageRowsRead <= work.rowsReturned && work.pathRowsChanged + work.pageRowsWritten <= work.rowsChanged,
    'Logical path and page counters must be disjoint parts of total SQL work');
  if (driver !== 'merkle') assert(work.pathRowsReturned > 0 && work.pathRowsChanged > 0, `${driver} point-path counters were not observed`);
  if (driver === 'path-index') {
    // One path row and its previous observation, a fixed number of scope/marker/receipt accesses, and one serialized path.
    for (const counter of ['rowsReturned', 'rowsChanged'] as const) limit(counter, Math.min(128, paths - 1));
    limit('pathRowsReturned', 16);
    limit('pathRowsChanged', 16);
    for (const counter of ['pageRowsRead', 'pageRowsWritten', 'pageBytesRead', 'pageBytesWritten'] as const) limit(counter, 0);
    limit('hashUpdates', 64);
    limit('hashBytes', 16 * 1024);
    return;
  }
  const height = duration(row.merkleHeight, 'persisted point tree height');
  const budget = duration(env.merklePageBudgetBytes, 'production page byte budget');
  // This fixture contributes at most four index keys per path, with branches splitting at two or more children.
  assert(Number.isSafeInteger(height) && height >= 1 && height <= 1 + Math.ceil(Math.log2(4 * (paths + 1))),
    `Implausible persisted Merkle height ${height} for ${paths} paths`);
  assert.equal(budget, 16 * 1024, 'Point comparison requires the production 16 KiB page layout');
  const dual = driver === 'version-replay';
  // Allow a seek, touched spine and neighboring pages, and old/new comparisons. Dual-chain confirmation
  // additionally permits both roots, fixed ancestry/receipt bookkeeping, and hashing a body before reuse.
  const writes = (dual ? 8 : 4) * height;
  limit('pageRowsRead', (dual ? 32 : 12) * height + (dual ? 16 : 8));
  limit('pageRowsWritten', writes);
  // Dual-chain guards revisit a fixed set of metadata. The post-batch point also verifies the prior
  // paired revision/receipt; allow its extra metadata separately from the logical path rows.
  limit('rowsReturned', work.pageRowsRead + work.pathRowsReturned + (dual ? (phase === 'single' ? 192 : 256) : 8));
  limit('rowsChanged', work.pageRowsWritten + work.pathRowsChanged + (dual ? 96 : 8));
  limit('pathRowsReturned', dual ? 32 : 0);
  limit('pathRowsChanged', dual ? 16 : 0);
  limit('pageBytesRead', work.pageRowsRead * budget);
  limit('pageBytesWritten', work.pageRowsWritten * budget);
  limit('hashUpdates', work.pageRowsRead + writes + (dual ? 160 : 8));
  limit('hashBytes', work.pageBytesRead + writes * budget + (dual ? 64 * 1024 : 4 * 1024));
}

function rangeGrowthGate(): RangeGrowth {
  const baselines = new Map<string, { paths: number; maxima: PointWork; metadataRead: number; metadataChanged: number }>();
  return (driver: RangeDriver, paths: number, samples: Sample[]) => {
    for (const phase of ['single', 'post_batch_single']) {
      const maxima = Object.fromEntries(rangeCounters.map(counter => [counter, 0])) as PointWork;
      let metadataRead = 0, metadataChanged = 0;
      for (const { row } of samples) {
        if (row.phase !== phase) continue;
        const work = row.metrics as PointWork;
        for (const counter of rangeCounters) maxima[counter] = Math.max(maxima[counter], work[counter]);
        metadataRead = Math.max(metadataRead, work.rowsReturned - work.pageRowsRead - work.pathRowsReturned);
        metadataChanged = Math.max(metadataChanged, work.rowsChanged - work.pageRowsWritten - work.pathRowsChanged);
      }
      const id = key(driver, phase);
      const baseline = baselines.get(id);
      if (!baseline) { baselines.set(id, { paths, maxima, metadataRead, metadataChanged }); continue; }
      assert(metadataRead <= baseline.metadataRead + 16 && metadataChanged <= baseline.metadataChanged + 16,
        `${driver} ${phase} SQL metadata work grew from ${baseline.metadataRead}/${baseline.metadataChanged} to ${metadataRead}/${metadataChanged} rows`);
      // Compare the same phase on independently verified fixtures. This fixed growth envelope allows
      // extra levels and reevaluated bookkeeping; the absolute bounds apply even at a single scale.
      for (const counter of rangeCounters) {
        const overhead = counter.endsWith('Bytes') ? 16 * 1024 : 8;
        const ceiling: number = 4 * baseline.maxima[counter] + overhead;
        assert(maxima[counter] <= ceiling,
          `${driver} ${phase} ${counter}: ${maxima[counter]} at ${paths} paths exceeds ${ceiling} (reference ${baseline.maxima[counter]} at ${baseline.paths})`);
      }
    }
  };
}

function rangeJob(driver: RangeDriver, paths: number, rounds: number, verifyGrowth?: RangeGrowth): EvidenceJob {
  const script = driver === 'merkle' ? 'merkle-update-benchmark' : `${driver}-benchmark`;
  return { id: `${driver}-${paths}`, section: 'range', args: [`tests/${script}.ts`, '--acceptance', String(paths), String(rounds)],
    verifyGrowth: verifyGrowth && (samples => verifyGrowth(driver, paths, samples)),
    verify(rows, samples) {
      const env = oneEnvironment(rows);
      assert.equal(env.driver, driver);
      assert.deepEqual(env.paths, [paths]);
      assert.equal(env.rounds, rounds);
      assert.deepEqual(env.pointInput, { bytesBefore: 128, bytesAfter: 128, mode: 0o100755 }, 'Point phases must use equivalent inputs');
      for (const row of rows.filter(row => row.type === 'sample')) {
        assert.equal(row.driver, driver);
        const phase = label(row.phase, 'range phase');
        if (phase === 'move') assert(duration(row.changedPaths, 'moved paths') > 2, 'Directory move did not exercise a subtree');
        else if (phase !== 'history_reopen') assert.equal(row.changedPaths, pointBatchChanges[phase], `Wrong number of changed paths for ${phase}`);
        const meters = object(row.metrics, 'range counters');
        for (const counter of rangeCounters) assert(Number.isSafeInteger(duration(meters[counter], counter)), `Invalid integer counter ${counter}`);
        if (phase === 'single' || phase === 'post_batch_single') {
          boundPoint(driver, paths, row, env, meters as PointWork);
          if (driver === 'version-replay') assert.equal(row.spanProofBytes, 256, 'Version point phases must verify both 128-byte objects');
        }
        const storage = object(row.storage, 'storage');
        for (const moment of ['before', 'after']) {
          const sizes = object(storage[moment], moment);
          for (const field of ['mainBytes', 'walBytes']) duration(sizes[field], field);
          for (const field of ['objectDbBytes', 'objectWalBytes']) if (sizes[field] !== null) duration(sizes[field], field);
        }
        samples.push({ row, stratum: { scope: 'logical-algorithm', driver, paths, phase, changedPaths: row.changedPaths,
          engine: env.engine, cache: env.cache, durability: env.durability }, metrics: metricsFrom(row, ['elapsedMs'], ['drainMs']) });
      }
      for (const field of ['engine', 'cache', 'durability']) assert(env[field], `Missing range environment ${field}`);
      keys(samples.map(({ row }) => key(row.paths, row.round, row.phase)),
        perRound(rounds, round => rangePhases.map(phase => key(paths, round, phase))), 'range samples');
      const controls = rows.filter(row => row.type === 'correctness');
      keys(controls.map(row => key(row.paths, row.round)), perRound(rounds, round => [key(paths, round)]), 'range controls');
      for (const row of controls) {
        assert.equal(row.driver, driver);
        assert.equal(row.status, 'pass');
        const checks = object(row.checks, 'range correctness checks');
        for (const name of ['integrity', 'fullEnumeration', 'sequentialReplay', 'historicalRead']) assert.equal(checks[name], true, `Range control ${name} lost`);
        if (driver === 'merkle') {
          assert(Array.isArray(checks.historicalRoots) && checks.historicalRoots.length > 1, 'Merkle historical root proofs lost');
        } else if (driver === 'path-index') {
          assert(Array.isArray(checks.confirmedReceipts) && checks.confirmedReceipts.length > 1, 'Path index receipt proof lost');
        } else {
          for (const name of ['realChain', 'sharedChain', 'receipts']) {
            assert(Array.isArray(checks[name]) && checks[name].length === 5, `Version control ${name} lost`);
          }
          assert.equal(checks.snapshotsBuilt, 0, 'Version work unexpectedly built a legacy snapshot');
        }
      }
    } };
}

function captureJob(driver: 'native-capture' | 'discovery', files: number, rounds: number,
  mix?: 'mixed' | 'small', largeMiB?: number, allowForcedOverlap = false): EvidenceJob {
  const discovery = driver === 'discovery';
  const args = discovery ? [String(files), String(rounds)] : ['evidence', String(files), String(rounds), mix!, String(largeMiB)];
  return { id: `${driver}-${files}${mix ? `-${mix}` : ''}`, section: 'capture', args: [`tests/${driver}-benchmark.ts`, ...args], native: true,
    verify(rows, samples) {
      const env = oneEnvironment(rows);
      assert.equal(env[discovery ? 'count' : 'files'], files, 'Wrong physical fixture size');
      assert.equal(env.rounds, rounds);
      if (!discovery) {
        assert.equal(env.profile, mix);
        assert.equal(env.largeMiB, mix === 'mixed' ? largeMiB : 0);
      }
      for (const row of rows.filter(row => row.type === 'sample')) {
        passed(row);
        const workload = object(row.workload, 'capture workload');
        assert(row.cache && row.durability, 'Missing cache/durability stratum');
        assert(Object.keys(object(row.counters, 'capture counters')).length > 0, 'Missing capture counter values');
        const metrics = metricsFrom(row, ['totalMs'], discovery ? ['readyMs'] : []);
        const phase = label(row.phase, 'capture phase');
        let foregroundSynchronization: unknown, acquisitionEvidence: unknown, synchronizationWitnessFiles: number | undefined;
        if (discovery) {
          const phaseMs = object(row.phaseMs, 'discovery timings');
          branchTimings(metrics, phaseMs, 'phaseMs');
          duration(phaseMs.close, 'observer close');
          const coverage = label(row.coverage, 'discovery coverage');
          assert(['silent-continuous', 'replay', 'backfill', 'live-candidates'].includes(coverage), `Unrecognized discovery coverage ${coverage}`);
          assert(Array.isArray(row.indexConfirmations), 'No observed real-index confirmation scope');
          let whole = false;
          for (const item of row.indexConfirmations) {
            const confirmation = object(item, 'real-index confirmation');
            const sequence = duration(confirmation.sequence, 'index sequence');
            const floor = duration(confirmation.floor, 'index floor');
            assert(Number.isSafeInteger(sequence) && Number.isSafeInteger(floor) && floor <= sequence, 'Invalid index confirmation watermark');
            assert.equal(confirmation.scope, floor === sequence ? 'whole' : 'scoped', 'Scope disagrees with persisted confirmation');
            whole ||= confirmation.scope === 'whole';
          }
          assert.equal(coverage === 'backfill', whole, 'Classify the actual whole scan before replay or live candidate hints');
          const validation = object(row.validation, 'independent discovery validation');
          for (const field of ['dualChain', 'storedBytes', 'controlIntegrity']) assert.equal(validation[field], true);
          if (phase === 'observer-discontinuity') {
            assert.equal(row.lossInjection, 'owned-stdin-eof', 'Discontinuity must terminate the benchmark-owned subscription');
            assert.equal(coverage, 'backfill', 'Injected discontinuity did not backfill');
            assert(Array.isArray(row.losses) && row.losses.length > 0, 'Observer loss was not reported');
            duration(phaseMs.disconnectToLoss, 'disconnect-to-loss time');
          }
        } else {
          const timings = object(row.timings, 'capture timings');
          branchTimings(metrics, timings, 'timings');
          const validation = object(row.validation, 'independent native capture validation');
          assert.equal(validation.independentCatalogIntegrity, true);
          duration(timings.closeMs, 'capture close');
          if (phase === 'concurrent-small-writer') {
            assert.equal(validation.pinnedReaderStayedOld, true);
            for (const field of ['lockHeldMs', 'smallWriterCommitMs', 'requestToDurableAckMs', 'finalDrainMs']) duration(timings[field], field);
          } else {
            assert.equal(validation.dualChain, true);
            assert.equal(validation.gitSourceImages, true);
            assert.equal(workload.generatedFiles, files);
            synchronizationWitnessFiles = duration(workload.synchronizationWitnessFiles, 'synchronization witness file count');
            assert(Number.isSafeInteger(synchronizationWitnessFiles), 'Witness file count must be integral');
            if (!allowForcedOverlap) assert.equal(synchronizationWitnessFiles, 0, 'Full-size fixtures cannot include overlap witnesses');
            if (phase === 'process-warm-full-rewrite') {
              assert(duration(workload.foregroundLogicalBytes, 'foreground logical bytes') > 0);
              const foreground = object(timings.foreground, 'production foreground write');
              duration(foreground.readyMs, 'foreground durable receipt');
              duration(foreground.requestedAt, 'foreground request offset');
              const batch = object(foreground.stats, 'foreground batch counters');
              const overlap = object(validation.foregroundOverlap, 'observed foreground/rewrite overlap');
              assert(duration(overlap.acquisitionBytesBeforeRequest, 'acquired source bytes before foreground request') > 0);
              assert.equal(overlap.nativeWriterActiveAtSubmission, true);
              foregroundSynchronization = overlap.synchronization;
              acquisitionEvidence = overlap.acquisitionEvidence;
              if (foregroundSynchronization === 'held-catalog-write-lock') {
                assert(allowForcedOverlap, 'Only the bounded smoke may force overlap with the catalog lock');
                assert(acquisitionEvidence === 'worker-progress' || acquisitionEvidence === 'native-stream-spool');
                assert(duration(timings.forcedHoldMs, 'forced catalog hold') > 0);
              } else {
                assert.equal(foregroundSynchronization, 'natural-progress');
                assert.equal(acquisitionEvidence, 'worker-progress');
              }
              assert(duration(batch.bytes, 'foreground batch bytes') > 0);
              metrics['timings.foreground.queueMs'] = duration(batch.queueMs, 'foreground queue wait');
              metrics['timings.foreground.writeMs'] = duration(batch.writeMs, 'foreground batch write');
            }
          }
        }
        const micro = phase === 'concurrent-small-writer';
        samples.push({ row, stratum: { scope: micro ? 'real-sqlite-contention-micro' : 'physical-files',
          driver, jobFixtureFiles: files, mix, largeMiB: mix === 'mixed' ? largeMiB : undefined, phase, cache: row.cache, durability: row.durability,
          coverage: row.coverage, foregroundSynchronization, acquisitionEvidence, synchronizationWitnessFiles,
          backend: env.backend, filesystem: row.filesystemType ?? env.filesystemMagic }, metrics });
      }
      keys(samples.map(({ row }) => key(row.round, row.phase)), perRound(rounds, round =>
        (discovery ? discoveryPhases : nativePhases).map(phase => key(round, phase))), 'capture phases');
    } };
}

function restoreJob(sizes: number[], rounds: number): EvidenceJob {
  return { id: 'restore-real-mounts', section: 'recovery', native: true, mount: true,
    args: ['tests/restore-read-benchmark.ts', sizes.join(','), String(rounds)],
    verify(rows, samples) {
      const env = oneEnvironment(rows);
      assert.deepEqual(env.counts, sizes);
      assert.equal(env.rounds, rounds);
      assert.equal(env.mount, 'directory');
      for (const row of rows.filter(row => row.type === 'sample')) {
        passed(row);
        const firstRead = row.workload === 'first-read';
        assert(firstRead || row.workload === 'first-traversal', 'Unknown restore access workload');
        const access = firstRead ? 'firstReadMs' : 'firstTraversalMs';
        const counters = object(row.atReady, 'readiness counters');
        assert.equal(counters.validatedObjects, 0);
        assert.equal(counters.validatedObjectBytes, 0);
        const validated = object(row.consumerValidation, 'consumer validation counters');
        const image = object(row.fullImage, 'full mounted verification');
        const imageFiles = duration(image.verifiedFiles, 'full image files');
        const imageBytes = duration(image.mountedBytes, 'full image bytes');
        assert.equal(imageFiles, duration(row.changedFiles, 'changed files') + 1,
          'The independent traversal must verify all changed files and the inherited file');
        const files = duration(row.verifiedFiles, 'verified consumer files');
        const bytes = duration(row.mountedBytes, 'verified consumer bytes');
        assert.equal(files, firstRead ? 1 : imageFiles, 'Measured access consumed the wrong number of files');
        if (firstRead) assert(bytes > 0 && bytes < imageBytes, 'First read did not measure a single nonempty file');
        else assert.equal(bytes, imageBytes, 'Measured traversal did not consume the entire image');
        assert(duration(validated.validatedObjects, 'validated consumer objects') >= files);
        assert(duration(validated.validatedObjectBytes, 'validated consumer bytes') >= bytes);
        samples.push({ row, stratum: { scope: 'mounted-recovery', driver: 'restore', backend: env.backend,
          files: row.changedFiles, workload: row.workload, cache: 'fresh provider, OS cache not flushed', durability: 'confirmed production reopen' },
        metrics: metricsFrom(row, ['readyMs', 'nativeOpenMs', 'nativeInstallProofMs', access, 'closeMs']) });
      }
      keys(samples.map(({ row }) => key(row.changedFiles, row.round, row.workload)),
        sizes.flatMap(size => perRound(rounds, round => restoreWorkloads.map(workload => key(size, round, workload)))), 'restore samples');
      const controls = rows.filter(row => row.type === 'negative-control');
      for (const row of controls) {
        let metrics: Record<string, number>;
        if (row.scenario === 'retired-root') {
          assert.equal(row.outcome, 'refused-stale-root');
          metrics = metricsFrom(row, ['retiredRootRejectMs']);
        } else if (row.scenario === 'native-only-tail') {
          assert.equal(row.outcome, 'refused-open');
          assert.equal(row.nativeTailUnchanged, true);
          assert.equal(row.checkpointUnchanged, true);
          metrics = metricsFrom(row, ['unconfirmedTailRejectMs']);
        } else {
          assert.equal(row.outcome, 'refused-read');
          assert.equal(row.checkpointUnchanged, true);
          assert.equal(row.cleanup, 'isolated-provider-exited');
          metrics = metricsFrom(row, ['readyDespiteCorruptionMs', 'firstReadErrorMs']);
        }
        samples.push({ row, stratum: { scope: 'mounted-recovery-fault', driver: 'restore', backend: env.backend,
          files: row.changedFiles, fault: row.scenario }, metrics });
      }
      keys(controls.map(row => key(row.scenario)), restoreControls.map(name => key(name)), 'restore fault controls');
      const audits = rows.filter(row => row.type === 'correctness');
      keys(audits.map(row => key(row.changedFiles)), sizes.map(size => key(size)), 'restore final audits');
      for (const row of audits) {
        assert.equal(row.originalWorktreeUnchanged, true);
        assert.equal(row.controlAndObjectIntegrity, 'ok');
        assert.equal(row.testedNegativeControls, row.changedFiles === Math.min(...sizes));
      }
    } };
}

function lazyJob(rounds: number): EvidenceJob {
  return { id: 'lazy-content-real-mounts', section: 'recovery', native: true, mount: true,
    args: ['tests/lazy-object-benchmark.ts', 'production', String(rounds)],
    verify(rows, samples) {
      const env = oneEnvironment(rows);
      assert.equal(env.rounds, rounds);
      assert.equal(env.mountMode, 'directory');
      assert.equal(env.files, 100, 'Exactly 100 files are required for the 1% workload');
      const expandedBytes = duration(env.expandedBytes, 'full file bytes');
      const sourceBytes = duration(env.sourceBytes, 'full compressed source bytes');
      assert(expandedBytes > 0 && sourceBytes > 0);
      for (const row of rows.filter(row => row.type === 'sample')) {
        passed(row);
        assert.equal(row.files, env.files);
        assert.equal(row.consumer, 'mounted-groups');
        assert.equal(row.gitLayout, 'loose', 'The compared arms must use the same Git layout');
        assert.equal(row.demanded, row.percent, 'Demand must exactly match the requested percentage');
        assert.equal(row.fullImageVerifiedReaders, 2, 'Both readers must independently match the full image');
        const retained = row.layout === 'loose-retained';
        assert(retained || row.layout === 'loose-prematerialized', 'Unknown materialization layout');
        const beforeMount = object(row.beforeMount, 'pre-open catalog');
        assert.equal(beforeMount.materializedObjects, retained ? 0 : env.files);
        assert.equal(beforeMount.materializedBytes, retained ? 0 : expandedBytes);
        assert.equal(beforeMount.retainedObjects, retained ? env.files : 0);
        assert.equal(beforeMount.retainedExpandedBytes, retained ? expandedBytes : 0);
        assert.equal(beforeMount.retainedSourceBytes, retained ? sourceBytes : 0);
        assert.equal(row.setupMaterializedBytes, retained ? 0 : expandedBytes, 'Wrong materialization charged before opening');
        const native = object(row.native, 'native consumer counters');
        assert.equal(native.validatedObjects, row.demanded);
        assert.equal(native.validatedObjectBytes, row.demandedBytes);
        assert.equal(native.retainedObjectLoads, retained ? row.demanded : 0);
        const metrics = metricsFrom(row, ['totalMs', 'storeStartMs', 'captureMs', 'preMaterializeMs', 'groupSetupMs',
          'providerStartMs', 'groupOpenMs', 'readMs', 'closeMs'], ['firstPairMs']);
        metrics.beforeMountDrainMs = duration(object(row.beforeMountDrain, 'pre-open drain').totalMs, 'pre-open drain');
        metrics.finalDrainMs = duration(object(row.finalDrain, 'final object drain').totalMs, 'final object drain');
        samples.push({ row, stratum: { scope: 'mounted-source-cache', driver: 'lazy-content', backend: env.backend,
          files: row.files, layout: row.layout, consumer: row.consumer, accessPercent: row.percent,
          cache: 'fresh fixture and providers; OS cache not flushed', durability: 'production capture and final drain' },
        metrics });
      }
      keys(samples.map(({ row }) => key(row.layout, row.percent, row.round)), perRound(rounds, round =>
        demand.flatMap(percent => sourceLayouts.map(layout => key(layout, percent, round)))), 'lazy-content samples');
      const comparisons = rows.filter(row => row.type === 'comparison');
      keys(comparisons.map(row => key(row.percent, row.round)),
        perRound(rounds, round => demand.map(percent => key(percent, round))), 'paired lazy-content comparisons');
      for (const row of comparisons) {
        passed(row);
        assert.equal(row.files, env.files);
        const retained = samples.find(sample => sample.row.round === row.round && sample.row.percent === row.percent &&
          sample.row.layout === 'loose-retained')!;
        const prepared = samples.find(sample => sample.row.round === row.round && sample.row.percent === row.percent &&
          sample.row.layout === 'loose-prematerialized')!;
        assert.equal(retained.row.head, prepared.row.head);
        assert.equal(retained.row.demandedBytes, prepared.row.demandedBytes);
        const delta = object(row.retainedMinusPrematerialized, 'paired timing deltas');
        for (const name of ['readMs', 'totalMs']) assert.equal(delta[name], retained.metrics[name]! - prepared.metrics[name]!, `${name} delta differs from its samples`);
      }
      for (const control of ['first-use-cancellation', 'mounted-cache']) {
        assert.equal(rows.filter(row => row.type === control).length, 1, `Missing or duplicate lazy-content control ${control}`);
      }
      const cancellation = rows.find(row => row.type === 'first-use-cancellation')!;
      assert.equal(cancellation.outcome, 'cancelled-waiters-isolated');
      assert.equal(cancellation.cancelledReaderRejected, true);
      assert.equal(cancellation.lastReaderPublished, false);
      assert.equal(cancellation.survivingReadsMaterialized, true);
      assert.equal(cancellation.survivors, 2);
      const cancellationTimings = metricsFrom(cancellation, ['cancellationMs', 'lastReaderCancelMs', 'closeMs']);
      cancellationTimings.finalDrainMs = duration(object(cancellation.finalDrain, 'cancellation final drain').totalMs, 'cancellation final drain');
      samples.push({ row: cancellation, stratum: { scope: 'typescript-source-control', driver: 'lazy-content',
        consumer: 'typescript-async', control: 'first-use-cancellation' }, metrics: cancellationTimings });
      const cache = rows.find(row => row.type === 'mounted-cache')!;
      assert.equal(cache.outcome, 'reused-and-evicted');
      const cold = object(cache.cold, 'first cache load');
      const warm = object(cache.warm, 'cross-group cache hit');
      const pressure = object(cache.pressure, 'cache pressure');
      const reloaded = object(cache.reloaded, 'cache reload');
      assert.equal(cold.retainedObjectLoads, 1);
      const coldBytes = duration(cold.validatedObjectBytes, 'cold validated bytes');
      assert(coldBytes > 0);
      assert(duration(warm.cleanHits, 'cross-group cache hits') > 0);
      assert.equal(warm.validatedObjects, 0);
      assert.equal(warm.validatedObjectBytes, 0);
      assert.equal(warm.retainedObjectLoads, 0);
      assert(duration(pressure.cleanEvictions, 'pressure evictions') > 0);
      assert.equal(reloaded.validatedObjects, 1);
      assert.equal(reloaded.validatedObjectBytes, coldBytes);
      assert.equal(reloaded.retainedObjectLoads, 0);
      const metrics = metricsFrom(cache, ['captureMs', 'providerStartMs', 'groupOpenMs', 'firstReadMs', 'crossGroupHitMs', 'pressureMs', 'reloadMs', 'closeMs']);
      metrics.finalDrainMs = duration(object(cache.finalDrain, 'cache final drain').totalMs, 'cache final drain');
      samples.push({ row: cache, stratum: { scope: 'mounted-source-control', driver: 'lazy-content', backend: env.backend,
        files: cache.files, control: 'eviction-and-reload' }, metrics });
    } };
}

function branchJob(driver: 'scaling' | 'propagation', smoke: boolean, rounds: number): EvidenceJob {
  const scaling = driver === 'scaling';
  const workloads = scaling ? smoke ? ['same-byte'] : ['empty-draft', 'same-byte', 'different-file', 'directory'] :
    smoke ? ['contention', 'different-files'] :
      ['empty-branch', 'different-files', 'same-line', 'contention', 'directory-replace', 'dependency-reinstall', 'user-during-landing'];
  const sizes = smoke ? scaling ? [2] : [1] : [1, 10, 100];
  const indexFiles = smoke ? 8 : 20_000;
  const args = scaling ? smoke ? ['--smoke', String(rounds)] : [sizes.join(','), String(indexFiles), String(rounds)] :
    smoke ? ['--smoke', workloads.join(','), String(rounds)] : [sizes.join(','), '8,16,32', '1,2', workloads.join(','), String(rounds)];
  return { id: `branch-${driver}`, section: 'branches', native: true, mount: true, args: [`tests/branch-${driver}-benchmark.ts`, ...args],
    verify(rows, samples) {
      if (scaling) {
        const caseKey = (value: unknown) => {
          const { groups, indexFiles: files, round, workload } = object(value, 'scaling case');
          return key(groups, files, round, workload);
        };
        const audits = rows.filter(row => row.type === 'correctness');
        keys(audits.map(row => caseKey(row.case)), perRound(rounds, round =>
          sizes.flatMap(n => workloads.map(workload => key(n, indexFiles, round, workload)))), 'scaling cases');
        const timings = rows.filter(row => row.type === 'phase');
        for (const audit of audits) {
          const sample = object(audit.case, 'scaling case');
          const { groups, workload } = sample;
          const reuse = object(audit.referenceCreation, 'read-only fork reuse');
          assert.equal(reuse.newContentObjects, 0);
          assert.equal(reuse.copiedFileIndexRows, 0);
          assert.deepEqual(audit.cleanup, { coordinator: true, provider: true });
          assert(Array.isArray(audit.commits) && audit.commits.length === groups);
          assert.equal(new Set(audit.commits).size, workload === 'empty-draft' ? 1 : groups);
          assert(Array.isArray(audit.checkpointReceipts) && audit.checkpointReceipts.length === groups);
          const phases = ['fork', 'provider_bootstrap', 'first_mount', 'first_list', 'first_read_blob', 'warm_read_blob',
            'first_read_loose', 'warm_read_loose', 'virtual_commit', 'provider_close', 'stopped_checkpoint_proof', 'reopen_control_store',
            'reopen_provider', 'reopen_mount', 'reopened_capture', 'reopened_provider_close'];
          if (workload !== 'empty-draft') phases.push('private_write');
          const relevant = timings.filter(row => caseKey(row.case) === caseKey(sample));
          keys(relevant.map(row => label(row.phase, 'scaling phase')), phases, 'scaling timings');
          for (const row of relevant) {
            const operationMs = row.operationMs;
            assert(Array.isArray(operationMs) && operationMs.length === row.operations && operationMs.length > 0);
            const elapsed = operationMs.reduce((sum, ms) => sum + duration(ms, 'scaling operation'), 0);
            assert.equal(row.elapsedMs, elapsed);
            samples.push({ row, stratum: { scope: 'mounted-branch-scaling', groups, indexFiles, workload, phase: row.phase },
              metrics: { elapsedMs: elapsed, longestOperationMs: Math.max(...operationMs) } });
          }
        }
      } else {
        const observed: string[] = [];
        for (const row of rows.filter(row => row.type === 'sample')) {
          passed(row);
          const { branches, active, teams, round, workload } = object(row.sample, 'propagation case');
          observed.push(key(branches, active, teams, round, workload));
          const validation = object(row.validation, 'propagation validation');
          for (const proof of ['readOnlyForksReused', 'independentCommits', 'completeImages', 'gitUnchanged', 'recoveredCommittedAndDraft', 'unmounted'])
            assert.equal(validation[proof], true, proof);
          const metrics: Record<string, number> = {};
          const maxTeam = duration(teams, 'team count');
          assert(Array.isArray(row.timings) && Array.isArray(row.receipts));
          for (const team of Array.from({ length: maxTeam }, (_, i) => i)) {
            const receipts = row.receipts.map(receipt => object(receipt, 'branch receipt')).filter(receipt => receipt.team === team);
            keys(receipts.map(receipt => label(receipt.kind, 'receipt kind')),
              ['push', 'delivery', 'recovery', ...(workload === 'contention' ? ['last_writer_released'] : [])], 'branch receipts');
            const spans = row.timings.map(span => object(span, 'branch timing')).filter(span => span.team === team);
            const phaseRequired = new Set(['capture', 'provider_start', 'main_mount', 'fork', 'fork_mount', 'virtual_commit', 'push',
              'real_delivery', 'recovery', 'provider_release', ...(workload === 'contention' ? ['conflict_resolution'] : [])]);
            for (const span of spans) {
              const phase = label(span.phase, 'branch phase');
              phaseRequired.delete(phase);
              const elapsed = duration(duration(span.returnedAt, 'returnedAt') - duration(span.startedAt, 'startedAt'), 'branch operation time');
              metrics[`${phase}.maxMs`] = Math.max(metrics[`${phase}.maxMs`] ?? 0, elapsed);
            }
            assert.deepEqual([...phaseRequired], [], 'Missing propagation phase');
          }
          samples.push({ row, stratum: { scope: 'mounted-branch-propagation', branches, active, teams, workload }, metrics });
        }
        keys(observed, perRound(rounds, round => workloads.flatMap(workload => smoke ?
          [key(1, workload === 'different-files' ? 4 : 2, workload === 'different-files' ? 2 : 1, round, workload)] :
          sizes.flatMap(n => [8, 16, 32].flatMap(active => [1, 2].map(teams => key(n, active, teams, round, workload)))))), 'propagation cases');
      }
    } };
}

function fault(section: Section, id: string, file: string, test: string, platform: { native?: true; mount?: true } = {}): EvidenceJob {
  const escaped = test.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return { id, section, args: ['test', `tests/${file}.test.ts`, '--test-name-pattern', `^${escaped}$`], test, ...platform };
}

export function algorithmAcceptancePlan(sizes: number[], smoke: boolean, rounds: number) {
  const verifyGrowth = sizes.length > 1 ? rangeGrowthGate() : undefined;
  const plan = sizes.flatMap(paths => rangeDrivers.map(driver => rangeJob(driver, paths, rounds, verifyGrowth)));
  if (smoke || sizes.includes(20_000)) {
    plan.push(captureJob('native-capture', smoke ? 12 : 20_000, rounds, 'mixed', smoke ? 1 : 8, smoke),
      captureJob('discovery', smoke ? 8 : 20_000, rounds));
  }
  if (sizes.includes(100_000)) plan.push(captureJob('native-capture', 100_000, rounds, 'small', 8));
  if (smoke || sizes.includes(20_000) || sizes.includes(100_000)) {
    plan.push(
      fault('capture', 'capture-corrupt-winner', 'native-capture-fault', 'startup rejects an active-catalog winner with the right length but wrong bytes, then retries', { native: true }),
      fault('capture', 'capture-cancelled-stream', 'native-collector', 'cancelling a native stream blocked from commit releases its spool and permits a verified retry', { native: true }),
    );
  }
  if (smoke || sizes.includes(20_000)) {
    plan.push(restoreJob(smoke ? [2] : [256, 2048, 20_000], rounds), lazyJob(rounds),
      ...(['wrong object path', 'missing tombstone', 'wrong directory'] as const).map((scenario, index) => fault('recovery',
        `restore-wrong-mapping-${index + 1}`, 'p2-epoch-mount', `restore refuses an actual native mapping with a ${scenario}`, { native: true, mount: true })),
      fault('recovery', 'restore-damaged-version', 'p2-epoch-mount', 'a healthy native proof cannot authorize a restore against a damaged durable version entry', { native: true, mount: true }),
      fault('recovery', 'restore-stale-generation', 'p2-epoch-mount', 'a proof from the previous mounted generation cannot confirm a current reopen', { native: true, mount: true }),
      fault('recovery', 'history-bad-page', 'version-merkle', 'a damaged child fails affected reads without walking unrelated subtrees on a scoped write'),
      fault('recovery', 'history-missing-page', 'version-merkle', 'a missing child fails affected reads without walking unrelated subtrees on a scoped write'),
      fault('recovery', 'history-old-reader', 'version-merkle', 'wide directories split and collapse without changing historical cursors or the comparison of different page layouts'),
      fault('recovery', 'source-missing-object', 'retained-sources', 'replay and cached BLOB reads materialize exact bytes, isolate mutable returns, and reject an edited or missing CAS winner'),
      fault('recovery', 'source-revocation', 'retained-sources', 'last-subscriber cancellation and source revocation never publish CAS; a corrupt racing winner stays authoritative'),
      fault('recovery', 'authority-stale-coordinator', 'workspace-store', 'released coordinator and stale handles cannot write, while a successor can inspect old receipts'),
      fault('recovery', 'gc-old-root', 'version-store', 'GC traversal retains historical, staged and pinned objects across shared roots'),
    );
    plan.push(fault('recovery', 'restore-lost-reply', 'p2-epoch-mount',
      'restore preserves protection only once opening was issued, even if the reply is lost', { native: true, mount: true }),
    fault('recovery', 'gc-reference-collection', 'p2-collection',
      'confirms current typed roots, not incidental hashes, and fails closed on writers and corrupt references', { native: true }),
    fault('recovery', 'delivery-interrupted-prefix', 'p2-publication',
      'stopped recovery keeps a confirmed prefix and replays only the unfinished paths at the original revision', { native: true }),
    fault('recovery', 'delivery-unwitnessed-effect', 'p2-publication',
      'an unwitnessed replacement remains unknown without blocking another team on unrelated paths', { native: true }),
    branchJob('scaling', smoke, rounds), branchJob('propagation', smoke, rounds));
    if (process.platform === 'linux' || process.platform === 'darwin') plan.push(fault('recovery', 'native-old-reader', 'p3-unix',
      'retained subprocess writer fences proofs, flushes cross-block bytes and preserves old readers through a view switch', { native: true, mount: true }));
  }
  return plan;
}
