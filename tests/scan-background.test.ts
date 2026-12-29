import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { analyzeProject, captureWorkerBaseline } from '../src/baseline/baseline.ts';
import { nativeCaptureBatchSize, withNativeCollector } from '../src/baseline/native-collector.ts';
import { watchRealInputs } from '../src/host/real-watch.ts';
import { currentRealTree, reconcileRealInputs, settleRealInputs } from '../src/publication/external-input.ts';
import { captureRealImages, knownRealImages } from '../src/publication/real-files.ts';
import { initializeContentObjects, readContent, writeContent } from '../src/storage/content-objects.ts';
import { reconcileEpoch } from '../src/storage/epoch-recovery.ts';
import { orphanedInputScans } from '../src/storage/input-history.ts';
import { beginObjectBootstrap } from '../src/storage/object-bootstrap.ts';
import { protectGitObjectSpool } from '../src/storage/workspace-object-maintenance.ts';
import { openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { submitUserFeedback } from '../src/tools/feedback.ts';
import { prepareStartupBaseline } from '../src/tools/project.ts';
import { revisionTree } from '../src/workspace/branch-state.ts';
import { rejectedOperation } from './p2-recovery-fixture.ts';
import { assertImages, confirmed, confirmedInput, databasePath, generated, gitState, hashFile, largePath, MiB, modes,
  scanFixture, writeImage, type Files, type Mode } from './scan-background-fixture.ts';

const start = (root: string, mode: Mode) => {
  const store = openWorkspaceStore(root, mode);
  store.start('Verify background worktree sampling');
  return store;
};

function verifyTrees(store: WorkspaceStore, expected: Files) {
  const baseline = store.baseline();
  store.read((board, db) => {
    assertImages(currentRealTree(db, board, baseline), expected);
    assertImages(revisionTree(db, baseline, board.workspace!.head!), expected);
  });
}

test('startup independently persists HEAD, index and disk evidence, including ignored and streamed bytes', async () => {
  using fixture = scanFixture(4, 2 * MiB + 11);
  const { root } = fixture;
  const path = 'three-images.bin';
  const payloads = [Buffer.alloc(2 * MiB + 29, 1), Buffer.from('staged\0source\r\n'), Buffer.from('dirty\0source\r\n')];
  writeFileSync(join(root, path), payloads[0]!);
  git(root, ['add', '--', path]).check();
  git(root, ['-c', 'user.name=Scan Fixture', '-c', 'user.email=scan@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'three images']).check();
  writeFileSync(join(root, path), payloads[1]!);
  git(root, ['add', '--', path]).check();
  writeFileSync(join(root, path), payloads[2]!);
  const before = gitState(root);
  const store = start(root, 'local');
  try {
    const lease = store.claimCoordinator('git-evidence');
    await prepareStartupBaseline({ store, root, lease });
    const baseline = store.baseline();
    for (const [i, entries] of [baseline.headTree.entries, baseline.index.entries, baseline.entries].entries()) {
      const expected = payloads[i]!;
      const object = createHash('sha256').update(expected).digest('hex');
      expect(entries.find(entry => entry.path === path)).toMatchObject({ object, size: expected.length });
      expect(readContent(root, object, expected.length).equals(expected)).toBeTrue();
    }
    verifyTrees(store, fixture.initial);
    const large = fixture.initial.get(largePath)!;
    expect(await hashFile(join(root, '.omp', 'conductor', 'objects', large.object))).toBe(await hashFile(join(root, largePath)));
    expect(gitState(root)).toEqual(before);
  } finally { store.close(); }
}, 12_000);

test.each(process.platform === 'linux' ? ['direct write', 'shared mmap'] : ['direct write'])(
  'the baseline final native fence rejects a %s after stable acquisition', async change => {
  using fixture = scanFixture(2, 4097);
  const { root } = fixture, target = join(root, largePath);
  const mapped = change === 'shared mmap' ? Bun.mmap(target, { shared: true }) : undefined;
  if (mapped) mapped[0] = mapped[0]!; // Dirty the page before the native observation window opens.
  const store = start(root, 'local');
  try {
    const lease = store.claimCoordinator('late-baseline');
    const before = confirmedInput(root), authority = store.reserveBaselineCapture(lease);
    let changed: Files | undefined;
    try {
      const error = await rejectedOperation(captureWorkerBaseline(root, { kind: 'existing', state: analyzeProject(root) },
        { assertAuthority: () => store.assertBaselineCapture(authority) }, authority.id, async (captured, fence) => {
          const sampled = captured.entries.find(entry => entry.path === largePath)!;
          const prior = fixture.initial.get(largePath)!;
          expect(sampled).toMatchObject(prior);
          expect(readContent(root, sampled.object!).length).toBe(prior.size);
          if (mapped) {
            const stamp = lstatSync(target, { bigint: true });
            mapped[0] = mapped[0]! ^ 0xff;
            const after = lstatSync(target, { bigint: true });
            expect([after.size, after.mtimeNs, after.ctimeNs]).toEqual([stamp.size, stamp.mtimeNs, stamp.ctimeNs]);
            const object = createHash('sha256').update(readFileSync(target)).digest('hex');
            expect(object).not.toBe(prior.object);
            changed = new Map(fixture.initial).set(largePath, { ...prior, object });
          } else changed = fixture.rewrite(5, fixture.initial, [largePath]);
          await fence();
        }));
      expect(error.message).toMatch(mapped
        ? /working inputs changed during baseline capture and could not be confirmed/i
        : /working inputs changed (?:or lost observation coverage|during baseline capture)/i);
    } finally { store.discardBaselineCapture(authority); }
    expect(confirmedInput(root)).toEqual(before);
    expect(changed).toBeDefined();
    await prepareStartupBaseline({ store, root, lease });
    verifyTrees(store, changed!);
    const latest = changed!.get(largePath)!;
    expect(createHash('sha256').update(readContent(root, latest.object)).digest('hex')).toBe(await hashFile(join(root, largePath)));
    fixture.checkGit();
  } finally { store.close(); }
}, 12_000);

test('a competing first catalog retains its identity while replaying private BLOB and loose receipts', async () => {
  using fixture = scanFixture(1, 2 * MiB + 13);
  const { root } = fixture;
  const control = join(root, '.omp', 'conductor'), active = join(control, 'objects.db');
  const store = start(root, 'local');
  try {
    const lease = store.claimCoordinator('catalog-race');
    const authority = store.reserveBaselineCapture(lease);
    const assertAuthority = () => store.assertBaselineCapture(authority);
    expect(existsSync(active)).toBeFalse();
    const candidate = beginObjectBootstrap(root, authority.id, assertAuthority);
    if (!candidate) throw new Error('First capture failed to reserve a fresh private catalog.');
    const firstImages = new Map(Array.from(fixture.initial.values(), entry => [entry.object, entry.size] as const));
    const sentinel = Buffer.from('a different writer won the first catalog path');
    let winner: string, fileIdentity: bigint, source: Files;
    try {
      await withNativeCollector(root, { operation: authority.id, assertAuthority, database: candidate.database,
        databaseIdentity: candidate.databaseIdentity, onSpawn: candidate.enroll }, async collector => {
        const results = await collector.read(Array.from(fixture.initial.keys(), path => ({ path })));
        for (const result of results) expect(result).toMatchObject({ ok: true, value: fixture.initial.get(result.path)! });
      });
      initializeContentObjects(root);
      winner = writeContent(root, sentinel);
      fileIdentity = lstatSync(active, { bigint: true }).ino;
      const receipt = { entries: firstImages };
      expect(candidate.publish(receipt)).toBeFalse();
      for (const object of firstImages.keys()) expect(() => readContent(root, object)).toThrow(/missing.*catalog entry/i);
      source = fixture.rewrite(1);
      await candidate.replay(receipt);
      for (const [object, size] of firstImages) {
        expect(createHash('sha256').update(readContent(root, object, size)).digest('hex')).toBe(object);
      }
    } finally {
      candidate.close();
      store.discardBaselineCapture(authority);
    }
    await prepareStartupBaseline({ store, root, lease });
    expect(lstatSync(active, { bigint: true }).ino).toBe(fileIdentity);
    expect(readContent(root, winner)).toEqual(sentinel);
    expect(existsSync(candidate.directory)).toBeFalse();
    verifyTrees(store, source);
  } finally { store.close(); }
}, 12_000);

test('failed Git spool reservation leaves a foreign directory intact and does not block a same-scope retry', () => {
  using fixture = scanFixture(1, 12);
  const { root } = fixture;
  const store = start(root, 'local');
  try {
    const lease = store.claimCoordinator('failed-spool');
    const operation = crypto.randomUUID(), objects = join(root, '.omp', 'conductor', 'objects');
    const reserved = join(objects, `.git-stage-${operation}`), foreign = join(reserved, 'input');
    mkdirSync(reserved);
    writeFileSync(foreign, 'foreign bytes');
    expect(() => protectGitObjectSpool(root, operation)).toThrow(/EEXIST|cannot acquire a private object directory/i);
    expect(readFileSync(foreign, 'utf8')).toBe('foreign bytes');
    renameSync(reserved, join(objects, 'unrelated'));
    {
      using spool = protectGitObjectSpool(root, operation);
      expect(spool.directory).toBe(reserved);
    }
    expect(existsSync(reserved)).toBeFalse();
    expect(readFileSync(join(objects, 'unrelated', 'input'), 'utf8')).toBe('foreign bytes');
    store.releaseCoordinator(lease);
  } finally { store.close(); }
});

test('native cleanup preserves an unowned or replaced stream and allows a different capture to proceed', async () => {
  using fixture = scanFixture(1, 5 * MiB + 13);
  const { root } = fixture;
  const store = start(root, 'local');
  try {
    const lease = store.claimCoordinator('replaced-spool');
    initializeContentObjects(root);
    const operation = crypto.randomUUID(), control = join(root, '.omp', 'conductor'), objects = join(control, 'objects');
    const spool = join(objects, `.tmp-${operation}`), stream = join(spool, 'stream');
    const foreign = Buffer.from('independent file at a reserved stream path');
    const prior = fixture.initial.get(largePath)!;
    if (process.platform === 'win32') {
      // Windows denies moving an open stream. An independent file can still occupy the reserved name before CREATE_NEW.
      await withNativeCollector(root, { operation, onSpawn() { writeFileSync(stream, foreign, { flag: 'wx' }); } }, async collector => {
        expect((await collector.read([{ path: largePath }]))[0]).toMatchObject({ ok: false, code: 'WORKSPACE_OBJECT_STORE' });
      });
    } else {
      const abort = new AbortController(), reason = new Error('Stop after replacing the native stream path');
      const displaced = join(control, 'displaced-stream');
      using holder = new Database(join(control, 'objects.db'), { readwrite: true });
      const cancelled = await rejectedOperation(withNativeCollector(root, { operation, signal: abort.signal, onReadBytes() {
        renameSync(stream, displaced);
        writeFileSync(stream, foreign, { flag: 'wx' });
        abort.abort(reason);
      } }, async collector => {
        holder.exec('BEGIN IMMEDIATE');
        await collector.read([{ path: largePath }]);
      }));
      holder.exec('ROLLBACK');
      expect(cancelled).toBe(reason);
      expect(lstatSync(displaced).size).toBeGreaterThan(0);
    }
    expect(readFileSync(stream)).toEqual(foreign);
    expect(store.read((_board, db) => db.query('SELECT quarantine FROM workspace_content_spools WHERE operation=? AND kind=?')
      .get(operation, 'native'))).toMatchObject({ quarantine: expect.stringMatching(/ownership proof/i) });
    expect(() => readContent(root, prior.object)).toThrow(/missing.*catalog entry/i);
    await prepareStartupBaseline({ store, root, lease });
    verifyTrees(store, fixture.initial);
    expect(readFileSync(stream)).toEqual(foreign);
    store.releaseCoordinator(lease);
  } finally { store.close(); }
}, 12_000);

test('recovery adopts the same first catalog installed before its control receipt was lost', async () => {
  using fixture = scanFixture(4, MiB + 11);
  const { root } = fixture;
  const state = databasePath(root), control = join(root, '.omp', 'conductor'), active = join(control, 'objects.db');
  const store = start(root, 'local');
  store.close();
  const before = confirmedInput(root);
  {
    using db = new Database(state, { readwrite: true });
    db.exec(`CREATE TRIGGER stop_after_catalog_install BEFORE UPDATE OF installed_catalog ON workspace_object_bootstrap
      WHEN NEW.installed_catalog IS NOT NULL BEGIN SELECT RAISE(ABORT, 'lost catalog install receipt'); END`);
  }
  const storeModule = new URL('../src/storage/workspace-store.ts', import.meta.url).href;
  const projectModule = new URL('../src/tools/project.ts', import.meta.url).href;
  const child = Bun.spawn([process.execPath, '-e', `
    import { openWorkspaceStore } from ${JSON.stringify(storeModule)};
    import { prepareStartupBaseline } from ${JSON.stringify(projectModule)};
    const root = process.cwd(), store = openWorkspaceStore(root, 'local');
    try {
      const lease = store.claimCoordinator('lost-catalog-receipt');
      await prepareStartupBaseline({ store, root, lease });
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    } finally { store.close(); }
  `], { cwd: root, stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', windowsHide: true, signal: AbortSignal.timeout(8500) });
  const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(exit).toBe(1);
  expect(stderr).toContain('lost catalog install receipt');
  expect(confirmedInput(root)).toEqual(before);
  expect(confirmed(root).stagingBaselines).toBe(1);
  const installed = lstatSync(active, { bigint: true });
  {
    using db = new Database(state, { readwrite: true });
    const pending = db.query<{ operation: string; installed_catalog: string | null; manifest: string | null }, []>(
      'SELECT operation,installed_catalog,manifest FROM workspace_object_bootstrap',
    ).get()!;
    expect(pending.installed_catalog).toBeNull();
    expect(pending.manifest).not.toBeNull();
    expect(existsSync(join(control, `.objects-bootstrap-${pending.operation}`, 'install.manifest'))).toBeTrue();
    db.exec('DROP TRIGGER stop_after_catalog_install');
  }
  const successor = openWorkspaceStore(root, 'local');
  try {
    expect(await reconcileEpoch(successor, async () => null)).toMatchObject({ state: 'rotated' });
    expect(confirmedInput(root)).toEqual(before);
    const lease = successor.claimCoordinator('catalog-successor');
    await prepareStartupBaseline({ store: successor, root, lease });
    expect(successor.view().startupBaselineUnavailable).toBe('not-captured');
    expect(confirmedInput(root)).toEqual(before);
    expect(confirmed(root)).toMatchObject({ baselines: 0, stagingBaselines: 0 });
    expect(successor.read((_board, db) => db.query('SELECT operation,installed_catalog FROM workspace_object_bootstrap').get()))
      .toMatchObject({ operation: null, installed_catalog: expect.any(String) });
    expect(lstatSync(active, { bigint: true }).ino).toBe(installed.ino);
    expect(readdirSync(control).some(name => name.startsWith('.objects-bootstrap-'))).toBeFalse();
    const expected = fixture.initial.get(largePath)!;
    expect(readContent(root, expected.object, expected.size).length).toBe(expected.size);
    expect(await hashFile(join(control, 'objects', expected.object))).toBe(await hashFile(join(root, largePath)));

    successor.mutate(board => { board.closed = true; }, lease);
    successor.releaseCoordinator(lease);
    successor.start('Capture an authorized baseline for the next goal');
    const next = successor.claimCoordinator('new-goal');
    expect(next.goalId).not.toBe(lease.goalId);
    expect(next.runEpoch).toBe(1);
    await prepareStartupBaseline({ store: successor, root, lease: next });
    expect(lstatSync(active, { bigint: true }).ino).toBe(installed.ino);
    verifyTrees(successor, fixture.initial);
    fixture.checkGit();
  } finally { successor.close(); }
}, 15_000);

test.each(modes)('%s startup never confirms a cancelled or superseded baseline', async mode => {
  using fixture = scanFixture(32, 5 * MiB + 13);
  const { root } = fixture;
  const store = start(root, mode);
  try {
    const lease = store.claimCoordinator('first', board => { board.hostMainSid = 'Main'; });
    const before = confirmedInput(root);
    const early = new AbortController();
    const interrupted = new DOMException('Stop an active baseline stream', 'AbortError');
    const earlyError = await rejectedOperation(prepareStartupBaseline({ store, root, lease }, {
      signal: early.signal,
      onProgress(progress) {
        if (progress.stage === 'capturing-working-tree' && progress.bytes >= 4 * MiB) early.abort(interrupted);
      },
    }));
    expect(earlyError).toBe(interrupted);
    expect(confirmedInput(root)).toEqual(before);
    expect(confirmed(root)).toMatchObject({ stagingBaselines: 0, stagedBaselineBodies: 0 });

    const abort = new AbortController();
    const reason = new DOMException('Stop the initial baseline before confirmation', 'AbortError');
    let readBytes = 0;
    const error = await rejectedOperation(prepareStartupBaseline({ store, root, lease }, {
      signal: abort.signal,
      onProgress(progress) {
        if (progress.stage === 'capturing-working-tree') readBytes = progress.bytes;
        if (progress.stage !== 'baseline-staged') return;
        expect(readBytes).toBeGreaterThanOrEqual(fixture.initial.get(largePath)!.size);
        expect(confirmed(root)).toMatchObject({ stagingBaselines: 1, stagedBaselineBodies: 1 });
        expect(confirmedInput(root)).toEqual(before);
        abort.abort(reason);
      },
    }));
    expect(error).toBe(reason);
    expect(confirmedInput(root)).toEqual(before);
    expect(confirmed(root)).toMatchObject({ stagingBaselines: 0, stagedBaselineBodies: 0 });
    const revision = store.view().workspace!.goalRev;
    const superseded = await rejectedOperation(prepareStartupBaseline({ store, root, lease }, { onProgress(progress) {
      if (progress.stage === 'baseline-staged') submitUserFeedback(store, 'Main', 'Update the goal before binding its baseline.', 'direction');
    } }));
    expect(superseded.message).toMatch(/baseline capture authorization or reservation changed/i);
    expect(store.view().workspace!.goalRev).toBeGreaterThan(revision);
    expect(confirmedInput(root)).toEqual(before);
    expect(confirmed(root)).toMatchObject({ owner: 'first', stagingBaselines: 0, stagedBaselineBodies: 0 });
    await prepareStartupBaseline({ store, root, lease });
    verifyTrees(store, fixture.initial);
    expect(confirmed(root)).toMatchObject({ baselines: 1, stagingBaselines: 0, realSteps: 0, externalSteps: 0 });
    fixture.checkGit();
  } finally { store.close(); }
}, 15_000);

test.each(modes)('%s real reconciliation abandons staged chunks on cancellation and on late lease rotation', async mode => {
  using fixture = scanFixture(264, 5 * MiB + 13);
  const { root } = fixture;
  const store = start(root, mode);
  let successor: WorkspaceStore | undefined;
  try {
    const lease = store.claimCoordinator('first');
    await prepareStartupBaseline({ store, root, lease });
    const before = confirmedInput(root);
    const expected = fixture.rewrite(1);
    const abort = new AbortController();
    const reason = new DOMException('Stop after the first real input chunk', 'AbortError');
    const seeStaging = () => {
      const staged = confirmed(root);
      expect(staged.scans).toBe(1);
      expect(staged.chunks).toBeGreaterThan(0);
      expect(confirmedInput(root)).toEqual(before);
    };
    const interrupted = await rejectedOperation(reconcileRealInputs(store, { lease, signal: abort.signal, onProgress(progress) {
      if (progress.stage !== 'stage') return;
      seeStaging();
      abort.abort(reason);
    } }));
    expect(interrupted).toBe(reason);
    expect(confirmed(root)).toMatchObject({ scans: 0, chunks: 0 });
    verifyTrees(store, fixture.initial);

    let next: WorkspaceLease | undefined;
    const stale = await rejectedOperation(reconcileRealInputs(store, { lease, onProgress(progress) {
      if (progress.stage !== 'stage' || next) return;
      seeStaging();
      store.releaseCoordinator(lease);
      // Each store connection binds the run epoch at open, so use the released run as the successor's source.
      successor = openWorkspaceStore(root, mode);
      next = successor.claimCoordinator('successor');
    } }));
    if (!successor || !next) throw new Error('The staged scan did not reach a successful lease rotation.', { cause: stale });
    expect(next).toMatchObject({ goalId: lease.goalId, runEpoch: lease.runEpoch + 1, session: 'successor' });
    expect(stale.message).toMatch(/stale|lease|epoch|reconciliation/i);
    expect(confirmedInput(root)).toEqual(before);
    expect(confirmed(root)).toMatchObject({ epoch: lease.runEpoch + 1, owner: 'successor', scans: 0, chunks: 0 });
    await reconcileRealInputs(successor, { lease: next });
    verifyTrees(successor, expected);
    expect(confirmed(root)).toMatchObject({ realSteps: 1, externalSteps: 1, revisions: 2, scans: 0 });
    fixture.checkGit();
  } finally { successor?.close(); store.close(); }
}, 20_000);

test('a hard-link write between native batches invalidates both the recorded alias and its stale listed peer', async () => {
  using fixture = scanFixture(1, 12);
  const { root } = fixture;
  const first = 'alias-first', second = 'far/alias-second', original = 'initial bytes\n';
  const intermediate = 'sampled bytes\n', newest = 'current bytes\n';
  mkdirSync(join(root, 'far'));
  writeFileSync(join(root, first), original);
  linkSync(join(root, first), join(root, second));
  const fillers = Array.from({ length: nativeCaptureBatchSize - 2 }, (_, i) => `filler-${i}`);
  for (const path of fillers) writeFileSync(join(root, path), 'unchanged');
  const store = start(root, 'local');
  try {
    const lease = store.claimCoordinator('alias-fence');
    await prepareStartupBaseline({ store, root, lease });
    const baseline = store.baseline(), before = confirmedInput(root);
    const real = store.read((board, db) => currentRealTree(db, board, baseline));
    writeFileSync(join(root, first), intermediate);
    let changed = false;
    const sample = await captureRealImages(baseline, knownRealImages(real, undefined, baseline.diskIdentities), new Set(), {
      paths: [first, 'far', ...fillers],
      scan: { id: crypto.randomUUID(), assertAuthority: () => store.assertLease(lease), observed(_bytes, complete) {
        if (!complete || changed) return;
        changed = true;
        // The first alias is recorded, but the other directory's inventory was read earlier in that same batch.
        writeFileSync(join(root, second), newest);
      } },
    });
    expect(changed).toBeTrue();
    expect(sample.issues.map(issue => issue.path).sort()).toEqual([first, second].sort());
    expect(sample.issues.every(issue => issue.retry)).toBeTrue();
    expect(sample.images.has(first)).toBeFalse();
    expect(sample.images.has(second)).toBeFalse();
    expect(confirmedInput(root)).toEqual(before);
    await reconcileRealInputs(store, { lease, paths: [first, second] });
    store.read((board, db) => {
      for (const tree of [currentRealTree(db, board, baseline), revisionTree(db, baseline, board.workspace!.head!)]) {
        for (const path of [first, second]) expect(readContent(root, tree.get(path)!.object!).toString()).toBe(newest);
      }
    });
    expect(confirmed(root)).toMatchObject({ realSteps: 1, externalSteps: 1 });
  } finally { store.close(); }
}, 12_000);

test('durable native scan bytes cannot advance the real and shared refs across a post-scan event fence', async () => {
  using fixture = scanFixture(1, 2 * MiB + 17);
  const { root } = fixture;
  const store = start(root, 'local');
  try {
    const lease = store.claimCoordinator('native-fence');
    await prepareStartupBaseline({ store, root, lease });
    const before = confirmedInput(root);
    const sampled = fixture.rewrite(1, fixture.initial, [largePath]), intermediate = sampled.get(largePath)!;
    let watermark = 12, newest: Files | undefined;
    const obsolete = new Error('A newer event superseded the native sample.');
    const fenced = await rejectedOperation(settleRealInputs(store, { lease, paths: [largePath], watermark,
      onProgress(progress) {
        if (progress.stage !== 'stage' || newest) return;
        const bytes = readContent(root, intermediate.object, intermediate.size);
        expect(createHash('sha256').update(bytes).digest('hex')).toBe(intermediate.object);
        newest = fixture.rewrite(2, sampled, [largePath]);
        watermark++;
      },
      validateWatermark(sample) { if (sample !== watermark) throw obsolete; },
    }));
    expect(fenced).toBe(obsolete);
    expect(confirmedInput(root)).toEqual(before);
    expect(confirmed(root)).toMatchObject({ scans: 0, chunks: 0 });
    verifyTrees(store, fixture.initial);
    await reconcileRealInputs(store, { lease, paths: [largePath], watermark });
    verifyTrees(store, newest!);
    const expected = newest!.get(largePath)!;
    expect(createHash('sha256').update(readContent(root, expected.object)).digest('hex')).toBe(await hashFile(join(root, largePath)));
    expect(confirmed(root)).toMatchObject({ realSteps: 1, externalSteps: 1 });
    fixture.checkGit();
  } finally { store.close(); }
}, 12_000);

test('a stopped scan leaves no partial revision and legacy temp recovery checks ownership and links', async () => {
  using fixture = scanFixture(264, 5 * MiB + 13);
  const { root } = fixture;
  const store = start(root, 'local');
  try {
    const lease = store.claimCoordinator('first');
    await prepareStartupBaseline({ store, root, lease });
    store.releaseCoordinator(lease);
  } finally { store.close(); }
  const before = confirmedInput(root);
  const expected = fixture.rewrite(1);
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'scan-background-crash.ts'), root], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true, signal: AbortSignal.timeout(12_000),
  });
  const diagnostics = new Response(child.stderr).text();
  const output = child.stdout.getReader();
  try {
    const decoder = new TextDecoder();
    let marker = '';
    while (!marker.includes('\n')) {
      const { value, done } = await output.read();
      if (done) break;
      marker += decoder.decode(value, { stream: true });
    }
    expect(marker).toBe('scan chunk staged\n');
    expect(confirmed(root)).toMatchObject({ scans: 1 });
    expect(confirmed(root).chunks).toBeGreaterThan(0);
    expect(confirmedInput(root)).toEqual(before);
  } finally {
    child.kill('SIGKILL');
    await output.cancel();
    const [exit, stderr] = await Promise.all([child.exited, diagnostics]);
    if (stderr || exit === 0) throw new Error(`Unexpected scan fixture exit ${exit}: ${stderr}`);
  }
  expect(confirmedInput(root)).toEqual(before);
  expect(confirmed(root)).toMatchObject({ scans: 1 });
  const objects = join(root, '.omp', 'conductor', 'objects');
  const native = crypto.randomUUID();
  const preserved = join(objects, `.tmp-${native}`);
  const unrelated = join(objects, `.tmp-${crypto.randomUUID()}`);
  let legacy: string, legacyScan: string;
  {
    using db = new Database(databasePath(root), { readwrite: true });
    const [stopped] = orphanedInputScans(db);
    legacyScan = stopped!.scan;
    db.run(`INSERT INTO workspace_input_scans (scan,batch,authority,owner_pid,owner_identity,state)
      SELECT ?,batch,authority,owner_pid,owner_identity,0 FROM workspace_input_scans WHERE scan=?`, [native, legacyScan]);
    expect(db.run("UPDATE workspace_input_scans SET authority=substr(authority,8) WHERE scan=? AND authority LIKE 'native:%'", [legacyScan]).changes).toBe(1);
    legacy = join(objects, `.tmp-${legacyScan}`);
  }
  writeFileSync(legacy, 'partial legacy stream');
  writeFileSync(preserved, 'foreign replacement at a native operation name');
  writeFileSync(unrelated, 'unrelated file');
  const peer = join(root, '.omp', 'conductor', 'legacy-peer');
  linkSync(legacy, peer);
  const successor = openWorkspaceStore(root, 'local');
  try {
    const previous = confirmed(root);
    expect(await reconcileEpoch(successor, async () => null)).toMatchObject({ state: 'rotated' });
    const next = successor.claimCoordinator('successor');
    expect(next.runEpoch).toBe(previous.epoch + 1);
    const unsafe = await rejectedOperation(reconcileRealInputs(successor, { lease: next }));
    expect(unsafe.message).toMatch(/single.link/i);
    expect(readFileSync(peer, 'utf8')).toBe('partial legacy stream');
    expect(existsSync(legacy)).toBeTrue();
    expect(successor.read((_board, db) => orphanedInputScans(db, legacyScan))).toMatchObject([{ scan: legacyScan, legacy_spool: 1 }]);
    expect(confirmedInput(root)).toEqual(before);
    rmSync(peer);
    await reconcileRealInputs(successor, { lease: next });
    verifyTrees(successor, expected);
    expect(confirmed(root)).toMatchObject({ realSteps: 1, externalSteps: 1, revisions: 2, scans: 0 });
    expect(existsSync(legacy)).toBeFalse();
    expect(readFileSync(preserved, 'utf8')).toBe('foreign replacement at a native operation name');
    expect(readFileSync(unrelated, 'utf8')).toBe('unrelated file');
    fixture.checkGit();
  } finally { successor.close(); }
}, 20_000);

test('watcher does not discard nested working inputs added during its in-flight initial scan', async () => {
  using fixture = scanFixture(64, 5 * MiB + 13);
  const { root } = fixture;
  const store = start(root, 'local');
  try {
    const lease = store.claimCoordinator('watcher');
    await prepareStartupBaseline({ store, root, lease });
    const before = confirmedInput(root);
    const expected = new Map(fixture.initial);
    let injectedAt: number | undefined;
    const retry = Promise.withResolvers<void>();
    const affected = `${generated}/late/child`;
    const watcher = watchRealInputs(store, lease, { wake() {}, progress(tick) {
      if (injectedAt !== undefined && tick.watermark > injectedAt) retry.resolve();
      if (tick.stage !== 'sample' || injectedAt !== undefined) return;
      injectedAt = tick.watermark;
      expect(confirmedInput(root)).toEqual(before);
      mkdirSync(join(root, affected), { recursive: true });
      for (let i = 0; i < 48; i++) {
        const path = `${affected}/${i}.dat`;
        expected.set(path, writeImage(root, path, 512, i));
      }
    } });
    try {
      const timeout = AbortSignal.timeout(8000);
      await watcher.flush(timeout);
      expect(injectedAt).toBeDefined();
      timeout.throwIfAborted();
      using stopped = addAbortListener(timeout, () => retry.reject(timeout.reason));
      await retry.promise;
      await watcher.flush(timeout);
      verifyTrees(store, expected);
      const result = confirmed(root);
      expect(result.realSteps).toBeGreaterThan(0);
      expect(result.externalSteps).toBe(result.realSteps);
      expect(result.scans).toBe(0);
      fixture.checkGit();
    } finally { await watcher.close(); }
  } finally { store.close(); }
}, 15_000);
