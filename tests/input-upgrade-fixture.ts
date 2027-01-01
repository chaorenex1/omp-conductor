import { Database } from 'bun:sqlite';
import { strict as assert } from 'node:assert';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { digest } from '../src/baseline/baseline-git.ts';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { baselineIdentities, contributionObjects, overlayTree, type FileDelta, type Fragment, type Tree, type TreeEntry } from '../src/collaboration/contribution-replay.ts';
import type * as PriorReplay from '../src/collaboration/contribution-replay.ts';
import type { ExternalInput, RealInput } from '../src/publication/external-input.ts';
import type { LegacyInputBoard } from '../src/publication/legacy-input.ts';
import { posixProtection } from '../src/publication/posix-worktree.ts';
import { diskFingerprint, type DiskItem, type DiskReceipt } from '../src/publication/protected-disk.ts';
import type { PublicationPlan } from '../src/publication/publication-state.ts';
import { listContentObjects, withContentReader } from '../src/storage/content-objects.ts';
import { goalFormatColumn } from '../src/storage/control-db.ts';
import { openWorkspaceStore, type WorkspaceIntent, type WorkspaceReceipt } from '../src/storage/workspace-store.ts';
import { saveLegacyRevision } from '../src/storage/version-legacy.ts';
import type * as PriorBaseline from '../src/baseline/baseline.ts';
import type * as PriorInputs from '../src/publication/external-input.ts';
import type * as PriorControl from '../src/storage/control-db.ts';
import type * as PriorStore from '../src/storage/workspace-store.ts';
import type * as PriorVersions from '../src/storage/version-store.ts';

export const largeInputCount = 20_789;
export interface InputUpgradeFixture {
  board: LegacyInputBoard & { workspace: NonNullable<LegacyInputBoard['workspace']> & { mode: 'isolated' | 'local' } };
  baseline: Baseline;
  files: FileDelta[];
  identities: Record<string, string | null>;
  realInputs: RealInput[];
  externalInputs: ExternalInput[];
  tree: Tree;
}

export function temporaryInputProject() {
  const parent = mkdtempSync(join(tmpdir(), 'omp-input-upgrade-'));
  const root = join(parent, 'project');
  mkdirSync(root);
  return { root, [Symbol.dispose]() {
    const backups = join(root, '.omp', 'conductor', 'input-history-backups');
    // Only this fixture's retained audit files are made writable for Windows cleanup.
    try {
      for (const directory of readdirSync(backups)) {
        for (const file of readdirSync(join(backups, directory))) chmodSync(join(backups, directory, file), 0o600);
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    rmSync(parent, { recursive: true, force: true });
  } };
}

export function installedPriorPackage(input: string, format: 7 | 8 | 9 | 10) {
  const launcher = realpathSync.native(resolve(input));
  const root = dirname(dirname(launcher));
  assert.equal(launcher, join(root, 'bin', 'omp-conductor.mjs'));
  assert.notEqual(root, realpathSync.native(fileURLToPath(new URL('..', import.meta.url))), 'Use an installed old package, not this checkout');
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name: string; version: string };
  assert.equal(manifest.name, '@chaorenex1/omp-conductor');
  if (format === 7) assert.equal(manifest.version, '0.5.1');
  return (path: string) => pathToFileURL(join(root, path)).href;
}

export const controlFile = (root: string) => join(root, '.omp', 'conductor', 'state.db');

export async function loadFormatTen(launcher: string) {
  // Resolve modules from the caller's installed predecessor, not from this checkout.
  const installed = installedPriorPackage(launcher, 10);
  const control: typeof PriorControl = await import(installed('src/storage/control-db.ts'));
  assert.equal(control.currentGoalFormat, 10);
  const old: typeof PriorStore = await import(installed('src/storage/workspace-store.ts'));
  const baselineModule: typeof PriorBaseline = await import(installed('src/baseline/baseline.ts'));
  const inputs: typeof PriorInputs = await import(installed('src/publication/external-input.ts'));
  const versions: typeof PriorVersions = await import(installed('src/storage/version-store.ts'));
  const replay: typeof PriorReplay = await import(installed('src/collaboration/contribution-replay.ts'));
  // Format 10 shipped both before and after snapshots gained an asynchronous queue.
  const queueModule = installed('src/publication/real-snapshot-queue.ts');
  const queue: { closeWorkspaceSnapshots(root: string, rootIdentity: string): Promise<void> } | undefined =
    existsSync(fileURLToPath(queueModule)) ? await import(queueModule) : undefined;
  return { old, baselineModule, inputs, versions, replay, closeWorkspaceSnapshots: queue?.closeWorkspaceSnapshots };
}

export function comparableVersionTree(tree: Tree, readOrigins = baselineIdentities) {
  const rawOrder = ([a]: [string, unknown], [b]: [string, unknown]) => a < b ? -1 : a > b ? 1 : 0;
  return { entries: [...tree].sort(rawOrder), origins: [...(readOrigins(tree) ?? [])].sort(rawOrder) };
}

export async function seedFormatTen(root: string, launcher: string, paths = 2) {
  const { old, baselineModule, inputs, versions, replay, closeWorkspaceSnapshots } = await loadFormatTen(launcher);
  prepareMigrationRepository(root);
  const store = old.openWorkspaceStore(root, 'isolated');
  try {
    store.start('Keep format ten receipts and both confirmed version chains');
    const lease = store.claimCoordinator('format-ten-original');
    const baseline = baselineModule.prepareBaseline(root);
    store.setBaseline(baseline, lease);
    const actor = { ...lease, actorSid: lease.session };
    const receiptKey = 'format-ten-operation';
    store.applyPlan(actor, receiptKey, { decision: 'Keep original attribution' }, board => {
      board.decisions.push('Keep original attribution');
      return 'original format ten outcome';
    });
    const receipt = store.receipt(actor, 'coordinator', receiptKey);
    const names = Array.from({ length: paths }, (_, i) => `scope-history-${i.toString().padStart(6, '0')}-${'path-'.repeat(10)}.txt`);
    for (const path of names) writeFileSync(join(root, path), 'observed original input\n');
    await inputs.settleRealInputs(store, { lease, paths: names }, baseline);
    const shared = store.view().workspace!.head!;
    const inputFile = names[0]!;
    writeFileSync(join(root, inputFile), 'observed replacement input\n');
    await inputs.settleRealInputs(store, { lease, paths: [inputFile] }, baseline);
    const head = store.view().workspace!.head!;
    const detached = 'original-format-ten-source';
    const staged = 'original-format-ten-stage';
    const { goalId } = lease;
    using db = new Database(controlFile(root), { strict: true });
    const source = versions.revisionTree(db, baseline, shared, goalId);
    const bytes = Buffer.from('original detached source content\n');
    const objects = replay.contributionObjects(root);
    const object = objects.write(bytes);
    const draft = 'unreferenced-source.txt';
    const tree = new Map(source);
    const origins = new Map(replay.baselineIdentities(source));
    origins.set('historical-raw-spelling.txt', 'historical-origin');
    replay.setBaselineIdentities(tree, origins);
    tree.set(draft, { path: draft, mode: 0o100644, size: bytes.length, object });
    versions.insertRevision(db, versions.prepareRevision(baseline, detached, tree, {
      goalId, parent: shared, before: source, source: { kind: 'private-source', id: receiptKey },
    }));
    const stagedBytes = Buffer.from('original staged bytes\n');
    const stagedObject = objects.write(stagedBytes);
    const stagedTree = new Map(tree);
    replay.setBaselineIdentities(stagedTree, origins);
    stagedTree.set(draft, { ...tree.get(draft)!, size: stagedBytes.length, object: stagedObject });
    const detachedTree = versions.revisionTree(db, baseline, detached, goalId);
    const stage = versions.prepareRevision(baseline, staged, stagedTree, {
      goalId, parent: detached, before: detachedTree, source: { kind: 'scan-that-did-not-publish', id: staged },
    });
    const stagedChild = '01-staged-child-sorts-before-its-parent';
    const childTree = new Map(stagedTree);
    replay.setBaselineIdentities(childTree, origins);
    childTree.delete(draft);
    const child = versions.prepareRevision(baseline, stagedChild, childTree, {
      goalId, parent: staged, before: stagedTree, source: { kind: 'staged-child', id: stagedChild },
    });
    // Authentic unfinished stages and the historical pin must outlive their owner, not bypass a live-owner check.
    const versionsModule = installedPriorPackage(launcher, 10)('src/storage/version-store.ts');
    const stagedByPredecessor = Bun.spawnSync([process.execPath, '-e', `
      import { Database } from 'bun:sqlite';
      const versions = await import(${JSON.stringify(versionsModule)});
      const { stage, child, baseline, goalId, detached, draft } = JSON.parse(await Bun.stdin.text());
      using db = new Database(${JSON.stringify(controlFile(root))}, { strict: true });
      const signal = new AbortController().signal;
      versions.stageRevision(db, stage, signal, () => {});
      versions.stageRevision(db, child, signal, () => {});
      console.log(JSON.stringify(versions.acquireVersionPin(db, baseline, goalId, detached,
        { purpose: 'format ten historical reader', range: [draft] })));
    `], { stdin: Buffer.from(JSON.stringify({ stage, child, baseline: { tree: baseline.tree, rootIdentity: baseline.rootIdentity },
      goalId, detached, draft })) });
    assert.equal(stagedByPredecessor.exitCode, 0, stagedByPredecessor.stderr.toString());
    const pin: string = JSON.parse(stagedByPredecessor.stdout.toString());
    await closeWorkspaceSnapshots?.(root, baseline.rootIdentity);
    store.releaseCoordinator(lease);
    return { old, baseline, versions, replay, lease, receipt, receiptKey, shared, head, detached, staged, stage: stage.ref,
      stagedChild, child: child.ref, pin, inputFile, draft, stagedBytes, stagedObject };
  } finally { store.close(); }
}

export function formatTenGraphRows(db: Database) {
  return Object.fromEntries(([
    ['workspace_version_baselines', 'goal_id'],
    ['workspace_versions', 'goal_id,revision'],
    ['workspace_version_entries', 'goal_id,revision,position'],
    ['workspace_version_stages', 'goal_id,revision'],
    ['workspace_version_stage_chunks', 'goal_id,revision,position'],
    ['workspace_version_snapshots', 'goal_id,revision'],
    ['workspace_version_snapshot_entries', 'goal_id,revision,position'],
    ['workspace_version_pins', 'token'],
    ['workspace_refs', 'goal_id,kind'],
    ['workspace_receipts', 'goal_id,attempt_id,key'],
    ['workspace_input_history', 'batch'],
  ] as const).map(([table, order]) => [table, db.query(`SELECT * FROM ${table} ORDER BY ${order}`).all()]));
}

/** A fixture relabeled as a predecessor must not carry an already-activated version ref. */
export function removeFixtureVersionRefs(db: Database): void {
  if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_refs'").get()) {
    db.run(`DELETE FROM workspace_refs WHERE goal_id=(
      SELECT json_extract(snapshot,'$.board.workspace.goalId') FROM goals ORDER BY id DESC LIMIT 1
    )`);
  }
}

export function retainLooseFixtureObjects(root: string): void {
  const directory = join(root, '.omp', 'conductor');
  if (!existsSync(join(directory, 'objects.db'))) return;
  const rows = listContentObjects(root);
  if (rows.some(row => row.kind !== 'blob' && row.kind !== 'loose' || row.gitSource)) {
    throw new Error('Only materialized legacy CAS objects can be converted to loose fixture storage.');
  }
  withContentReader(root, reader => {
    for (const row of rows) if (row.kind === 'blob') {
      writeFileSync(join(directory, 'objects', row.digest), reader.read(row.digest, row.size), { flag: 'wx' });
    }
  });
  for (const suffix of ['', '-wal', '-shm']) rmSync(join(directory, `objects.db${suffix}`), { force: true });
}
export function inputGoal(db: Database) {
  return db.query<{ id: number; format: number; snapshot: string }, []>(
    `SELECT id,${goalFormatColumn(db)} AS format,snapshot FROM goals`).get()!;
}

export function prepareMigrationRepository(root: string) {
  const gitConfig = join(root, '..', 'fixture.gitconfig');
  writeFileSync(gitConfig, '', { flag: 'a' });
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitConfig,
    GIT_AUTHOR_DATE: '2025-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2025-01-01T00:00:00Z' };
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], { cwd: root, env });
    assert.equal(result.exitCode, 0, result.stderr.toString());
  };
  git('init', '--initial-branch', 'main', '--template=');
  writeFileSync(join(root, 'base.txt'), 'original user content\n');
  git('add', 'base.txt');
  git('-c', 'user.name=Upgrade Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixed upgrade input');
}

export function migrationBaseline(root: string) {
  prepareMigrationRepository(root);
  return prepareBaseline(root, { legacyCapture: true });
}

// Synthetic but valid format-7 rows. Package acceptance separately seeds its own real history through the old launcher.
export function seedInputUpgrade(root: string, fileCount = 2, mode: InputUpgradeFixture['board']['workspace']['mode'] = 'isolated',
  initializeControl = (root: string) => openWorkspaceStore(root).close()): InputUpgradeFixture {
  const baseline = migrationBaseline(root);
  const objects = contributionObjects(root);
  const originalBytes = Buffer.from('first shared input\n');
  const object = objects.write(originalBytes);
  const pathFor = (n: number) => `input-${String(n).padStart(5, '0')}-workspace-observation-${'history-'.repeat(7)}.txt`;
  const files: FileDelta[] = Array.from({ length: fileCount }, (_, n) => {
    const path = pathFor(fileCount - 1 - n); // intentionally not in SQLite path order
    return { path, before: null, after: { path, object, mode: 0o100644, size: originalBytes.length, fileId: `id-${n}` } };
  });
  const ownPath = pathFor(0), otherPath = pathFor(1);
  const changed = (path: string, before: TreeEntry, text: string): FileDelta => {
    const bytes = Buffer.from(text);
    return { path, before, after: { ...before, object: objects.write(bytes), size: bytes.length },
      spans: [{ start: 0, end: before.size, outputStart: 0, outputEnd: bytes.length }] };
  };
  const observed = changed(otherPath, files.at(-2)!.after!, 'changed by user\n');
  const authored = changed(ownPath, files.at(-1)!.after!, 'changed by team\n');
  const removed: FileDelta = { path: otherPath, before: observed.after, after: null };
  const reverted = changed(ownPath, authored.after!, originalBytes.toString());
  const fragment: Fragment = { id: 'original-fragment', revision: 1, callId: 'original-call', attemptId: 'authored-attempt',
    ticketId: 'authored-execution', member: 'OriginalAuthor', specRev: 2, seq: 7, files: [authored], prerequisites: [], status: 'eligible' };
  const diskReceipt: DiskReceipt = { index: 0, operation: 'replace', path: ownPath, parentPath: '', parentIdentity: 'original-parent',
    beforeIdentity: 'original-object', afterIdentity: 'new-object', beforeFingerprint: diskFingerprint(authored.before),
    afterFingerprint: diskFingerprint(authored.after), temporary: null, movePeer: null,
    mechanism: posixProtection.replace.mechanism, volumeSerial: 'original-volume' };
  const identities: Record<string, string | null> = Object.fromEntries(files.map(({ path }, n) => [path, `root-volume:${n}`]));
  identities[ownPath] = diskReceipt.afterIdentity;
  identities[otherPath] = null; // distinguish confirmed deletion from the inherited baseline identity
  const firstReal = { previousRev: baseline.tree, revision: 'real-first', files } satisfies RealInput;
  const realInputs: RealInput[] = [firstReal,
    { previousRev: firstReal.revision, revision: 'interrupted-publication', files: [authored],
      writebackId: 'interrupted-publication', fragments: [fragment] },
    { previousRev: 'interrupted-publication', revision: 'shared-recovery', files: [observed] },
    { previousRev: 'shared-recovery', revision: 'real-last', files: [reverted, removed], fragments: [] }];
  const externalInputs: ExternalInput[] = [
    { previousRev: baseline.tree, revision: 'shared-first', files, identities: Object.fromEntries(files.map(({ path }, n) => [path, `root-volume:${n}`])),
      realRevision: firstReal.revision, observed: { head: baseline.head, index: null }, observedByGroup: 'OriginalObserver' },
    { previousRev: 'shared-first', revision: 'shared-recovery', files: [observed, authored], identities: { [otherPath]: 'user-observed' },
      realRevision: 'shared-recovery', observedByGroup: 'OriginalSource', recovery: {
        batchId: 'interrupted-publication', files: [authored], fragments: [fragment],
        diskReceipts: [diskReceipt], attemptIds: ['authored-attempt'] } },
    { previousRev: 'shared-recovery', revision: 'shared-last', files: [removed, reverted], identities: {}, realRevision: 'real-last' }];
  const board = {
    goal: 'Retain the ordered input chains', decisions: [], closed: false, paused: false,
    tickets: [{ id: 'record', name: 'Test', title: 'Verify sources', brief: 'Check old and new input', depends: [] }],
    workspace: { protocol: 1, mode, goalId: 'legacy-input-goal', root, rootIdentity: baseline.rootIdentity,
      runEpoch: 4, goalRev: 8, head: 'shared-last', realRev: 'real-last', realIdentities: identities,
      baselineId: baseline.tree, repository: baseline.repository, targetRef: baseline.targetRef }, realInputs, externalInputs,
  } satisfies InputUpgradeFixture['board'];
  const partial = externalInputs[1]!;
  const planId = partial.recovery!.batchId;
  const planned = changed(otherPath, observed.before!, 'unapplied attempted team effect\n');
  const { afterIdentity: _, ...firstItem } = diskReceipt;
  const secondItem: DiskItem = { ...firstItem, index: 1, path: otherPath, beforeIdentity: partial.identities[otherPath]!,
    beforeFingerprint: diskFingerprint(planned.before), afterFingerprint: diskFingerprint(planned.after) };
  const intent: WorkspaceIntent = { goalId: board.workspace.goalId, runEpoch: board.workspace.runEpoch - 1, actorSid: 'original-writer',
    attemptId: fragment.attemptId!, opKey: 'partial-handoff', expectedRevision: 3, kind: 'contribution', authRev: 4, mountGeneration: 1 };
  const unissued: Fragment = { ...fragment, id: 'displaced-fragment', callId: 'selected-but-not-issued', seq: 8, files: [planned] };
  const plan: PublicationPlan = { id: planId, kind: 'handoff', intent, sourceGroup: partial.observedByGroup!, executor: {
    pid: 1, providerInstance: 'original-provider' },
    expectedMain: partial.previousRev, workRev: 2, checkpointId: 'original-safe-point', durableSeq: 7, fenceToken: 'original-fence',
    attemptIds: [intent.attemptId], selected: [fragment, unissued],
    nextTree: [], treeRef: 'unlanded-plan', remaining: [], checks: [], items: [firstItem, secondItem], receipts: [diskReceipt],
    state: 'aborted_partial', verified: false, recovery: {
      files: [authored, planned], authorities: [{ attemptId: intent.attemptId, authRev: intent.authRev! }],
      observed: [
        { index: 0, path: ownPath, state: 'applied', receipt: diskReceipt,
          disk: { parentIdentity: diskReceipt.parentIdentity, parentStamp: 'stamp', temporary: null, external: null,
            live: { identity: diskReceipt.afterIdentity!, fingerprint: diskReceipt.afterFingerprint!, stamp: 'stamp' } } },
        { index: 1, path: otherPath, state: 'external',
          disk: { parentIdentity: secondItem.parentIdentity, parentStamp: 'stamp', temporary: null, external: observed.after,
            live: { identity: partial.identities[otherPath]!, fingerprint: diskFingerprint(observed.after)!, stamp: 'stamp' } } },
      ],
      seal: { approval: digest('old approved recovery'), previousRev: partial.previousRev, revision: partial.revision, files: partial.files,
        fragments: [fragment], remaining: [], disputes: [{ fragment: unissued, paths: [otherPath] }] },
    },
  };
  const payload = { outcome: 'submit', paths: [ownPath, otherPath], summary: 'Original partial result', evidence: [] };
  const receipt: WorkspaceReceipt = { ...intent, state: 'aborted', payload, payloadDigest: digest(JSON.stringify(payload)),
    result: { disposition: 'aborted_partial', batchId: planId, mainRev: partial.revision, previousRev: plan.expectedMain,
      selectedIds: plan.selected.map(item => item.id), remaining: [], paths: [ownPath], worktreeApplied: true } };
  retainLooseFixtureObjects(root);
  initializeControl(root); // Create shared control tables using the intended reader's physical schema.
  using db = new Database(controlFile(root), { strict: true });
  const tree = overlayTree(baseline.entries, []);
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS workspace_record_receipts (
      goal_id TEXT NOT NULL, owner_key TEXT NOT NULL, call_id TEXT NOT NULL, digest TEXT NOT NULL, result TEXT NOT NULL,
      PRIMARY KEY(goal_id, owner_key, call_id))`);
    for (const step of externalInputs) {
      for (const file of step.files) {
        if (file.after) tree.set(file.path, file.after); else tree.delete(file.path);
      }
      saveLegacyRevision(db, baseline, step.revision, tree);
    }
    db.exec('CREATE TABLE workspace_publication_plans (goal_id TEXT NOT NULL,batch_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(goal_id,batch_id))');
    db.run('INSERT INTO workspace_publication_plans VALUES (?,?,?)', [intent.goalId, planId, JSON.stringify(plan)]);
    db.run('INSERT INTO workspace_receipts VALUES (?,?,?,?)', [intent.goalId, intent.attemptId, intent.opKey, JSON.stringify(receipt)]);
    db.run('INSERT INTO workspace_baselines (goal_id,payload) VALUES (?,?)', [board.workspace.goalId, JSON.stringify(baseline)]);
    db.run(`INSERT INTO goals (${goalFormatColumn(db)},snapshot) VALUES (7,?)`, [JSON.stringify({ board })]);
  }).immediate();
  return { board, baseline, files, identities, realInputs, externalInputs, tree };
}
