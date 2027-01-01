import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from '@oh-my-pi/pi-coding-agent';
import * as zod from '@oh-my-pi/omptype/zod';
import { existsSync, readFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { captureProject } from '../src/baseline/baseline-capture.ts';
import { digest, git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import type * as PriorBaseline from '../src/baseline/baseline.ts';
import { contributionObjects, overlayTree, portableDelta, proveReplay, treeHash, type Fragment } from '../src/collaboration/contribution-replay.ts';
import type { Execution, Report } from '../src/planning/model.ts';
import { createPlanGroup } from '../src/planning/plan.ts';
import { currentRealTree, externalFiles, mainlineSteps, settleRealInputs } from '../src/publication/external-input.ts';
import type * as PriorInputs from '../src/publication/external-input.ts';
import { recoveredSourceSeed, saveRecoveredSource } from '../src/publication/publication-state.ts';
import { controlGoal, currentGoalFormat, firstContentObjectsFormat, goalFormatColumn } from '../src/storage/control-db.ts';
import type * as PriorControl from '../src/storage/control-db.ts';
import { blobLimit, listContentObjects, readContent, writeContent } from '../src/storage/content-objects.ts';
import type * as PriorObjects from '../src/storage/content-objects.ts';
import { readExecutionReport } from '../src/storage/execution-reports.ts';
import { ensureInputHistory, externalInputs, realIdentities, realInputs, realInputsAtRevisions } from '../src/storage/input-history.ts';
import type * as PriorHistory from '../src/storage/input-history.ts';
import { legacyRevisionTree, saveLegacyRevision } from '../src/storage/version-legacy.ts';
import { readVersionRefs, realVersionId } from '../src/storage/version-refs.ts';
import { processIdentity } from '../src/storage/process-identity.ts';
import { readVerifiedRetainedSource, registerRetainedSources } from '../src/storage/retained-source-catalog.ts';
import { acquireVersionPin, assertVersionRoot, clearStoppedVersionPins, confirmStagedRevision, initializeVersionStore,
  releaseVersionPin } from '../src/storage/version-store.ts';
import { merkleUpgradeTable } from '../src/storage/workspace-merkle-upgrade.ts';
import { collectWorkspaceObjects } from '../src/storage/workspace-collection.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import type * as PriorStore from '../src/storage/workspace-store.ts';
import { registerPlanTools } from '../src/tools/plan-tools.ts';
import { revisionTree } from '../src/workspace/branch-state.ts';
import { fragmentHistory, ledgerTransaction, readLedger, replaceDrafts, writeState } from '../src/workspace/checkpoints.ts';
import { comparableVersionTree, controlFile, formatTenGraphRows, inputGoal, installedPriorPackage, loadFormatTen,
  prepareMigrationRepository, removeFixtureVersionRefs, seedFormatTen, seedInputUpgrade, temporaryInputProject,
  type InputUpgradeFixture } from './input-upgrade-fixture.ts';

function versionParents(db: Database, goalId: string) {
  return new Map(db.query<{ revision: string; parent: string | null }, [string]>(
    'SELECT revision,parent FROM workspace_versions WHERE goal_id=?').all(goalId).map(row => [row.revision, row.parent]));
}

const oldGoalColumnRefusal = /no such column: format\b/i;

const upgrades = (db: Database) => db.query<{
  batch: string; state: string; backup: string | null; certification: string | null;
}, []>('SELECT batch,state,backup,certification FROM workspace_input_upgrades ORDER BY rowid').all();

function assertAuthority(db: Database, format: number, runEpoch: number, mode?: string) {
  const row = inputGoal(db);
  const ws = JSON.parse(row.snapshot).board.workspace;
  expect(row.format).toBe(format);
  expect(ws.runEpoch).toBe(runEpoch);
  if (mode === undefined) expect(ws).not.toHaveProperty('mode');
  else expect(ws.mode).toBe(mode);
  for (const field of ['coordinator', 'provider', 'recovery']) expect(ws[field]).toBeUndefined();
}

function checkedReadback(root: string, expected: InputUpgradeFixture) {
  const reader = openWorkspaceStore(root);
  try {
    for (const field of ['realInputs', 'externalInputs']) expect(reader.view()).not.toHaveProperty(field);
    expect(reader.view().workspace).not.toHaveProperty('realIdentities');
    reader.read((board, db) => {
      const { baseline, tree } = expected;
      expect(JSON.stringify(realInputs(db, board))).toBe(JSON.stringify(expected.realInputs));
      expect(realInputsAtRevisions(db, board, new Set(['real-last', 'interrupted-publication'])))
        .toEqual([expected.realInputs[1], expected.realInputs[3]]);
      expect(() => realInputsAtRevisions(db, board, new Set(['shared-first']))).toThrow(/Missing real input revision shared-first/);
      expect(JSON.stringify(externalInputs(db, board))).toBe(JSON.stringify(expected.externalInputs));
      expect(realIdentities(db, board)).toEqual(expected.identities);
      expect(realIdentities(db, board)).not.toHaveProperty('base.txt');
      const steps = mainlineSteps(db, board, baseline.tree, board.workspace!.head!);
      expect(JSON.stringify(steps)).toBe(JSON.stringify(expected.externalInputs));
      expect(externalFiles(expected.externalInputs[1])).toEqual(expected.realInputs[2].files);
      const confirmed = currentRealTree(db, board, baseline);
      expect(treeHash(confirmed)).toBe(treeHash(tree));
      expect(contributionObjects(root).read(confirmed.get(expected.files.at(-1)!.path)!).toString()).toBe('first shared input\n');
      expect(confirmed.has(expected.files.at(-2)!.path)).toBe(false);
      const { goalId, real, shared } = readVersionRefs(db, board);
      expect(real).toEqual({ revision: 'real-last', seq: expected.realInputs.length });
      expect(shared).toEqual({ revision: 'shared-last', seq: expected.externalInputs.length });
      const parents = versionParents(db, goalId);
      for (const step of expected.realInputs) {
        expect(parents.get(realVersionId(baseline.tree, step.revision))).toBe(realVersionId(baseline.tree, step.previousRev));
      }
      for (const step of expected.externalInputs) expect(parents.get(step.revision)).toBe(step.previousRev);
      // The same logical ID can occur on both lines without conflating their parents or identities.
      expect(parents.get('shared-recovery')).toBe('shared-first');
      expect(parents.get(realVersionId(baseline.tree, 'shared-recovery'))).toBe(realVersionId(baseline.tree, 'interrupted-publication'));
      const stepsByRevision = db.query<{ chain: string; revision: string; set_id: string }, [string]>(
        'SELECT chain,revision,set_id FROM workspace_input_steps WHERE batch=?',
      ).all(board.workspace!.inputHistory!.batch);
      const refs = new Map(stepsByRevision.map(row => [`${row.chain}:${row.revision}`, row.set_id]));
      expect(refs.size).toBe(7);
      expect(refs.get('real:real-first')).toBe(refs.get('external:shared-first'));
      expect(refs.get('real:real-last')).not.toBe(refs.get('external:shared-last')); // same tree and paths, different order
      expect(refs.get('real:shared-recovery')).not.toBe(refs.get('external:shared-recovery')); // only part of the mixed batch is external
    });
  } finally { reader.close(); }
}

test.each([['staging', 'isolated'], ['cutover', 'local']] as const)(
  'format 7 stays independently usable after a failed %s, then upgrades exactly once from %s', (boundary, mode) => {
  using project = temporaryInputProject();
  const expected = seedInputUpgrade(project.root, 2, mode);
  using db = new Database(controlFile(project.root), { strict: true });
  ensureInputHistory(db);
  const original = inputGoal(db);
  db.exec(`CREATE TRIGGER interrupt_input_upgrade ${boundary === 'staging' ? 'BEFORE INSERT ON workspace_input_delta_items' :
    `BEFORE UPDATE OF goal_format ON goals WHEN OLD.goal_format=7 AND NEW.goal_format=${currentGoalFormat}`}
    BEGIN SELECT RAISE(ABORT, 'test interrupted at ${boundary}'); END;`);
  const store = openWorkspaceStore(project.root);
  try {
    expect(JSON.stringify((store.view() as typeof expected.board).realInputs)).toBe(JSON.stringify(expected.realInputs));
    store.assertCoordinatorAdmission();
    expect(inputGoal(db)).toEqual(original);
    expect(existsSync(join(project.root, '.omp', 'conductor', 'objects.db'))).toBe(false);
    expect(() => store.claimCoordinator('interrupted')).toThrow(`test interrupted at ${boundary}`);
    expect(inputGoal(db)).toEqual(original);
    assertAuthority(db, 7, expected.board.workspace.runEpoch, mode);
    const [abandoned] = upgrades(db);
    expect(abandoned?.state).toBe('abandoned');
    expect(!!abandoned?.certification).toBe(boundary === 'cutover');
    expect(db.query('SELECT batch FROM workspace_input_history WHERE staging=0').all()).toEqual([]);
    db.exec('DROP TRIGGER interrupt_input_upgrade');
    const lease = store.claimCoordinator('replacement');
    expect(lease.runEpoch).toBe(expected.board.workspace.runEpoch + 1);
    store.releaseCoordinator(lease);
    assertAuthority(db, currentGoalFormat, lease.runEpoch);
    checkedReadback(project.root, expected);
    const oldObject = expected.files[0]!.after!.object!;
    expect(listContentObjects(project.root).find(row => row.digest === oldObject)).toMatchObject({ kind: 'loose' });
    expect(readContent(project.root, oldObject)).toEqual(readFileSync(join(project.root, '.omp', 'conductor', 'objects', oldObject)));
    const successful = upgrades(db).filter(row => row.state === 'committed');
    expect(successful).toHaveLength(1);
    const { directory, auditDigest } = JSON.parse(successful[0]!.backup!);
    const backupDir = join(project.root, '.omp', 'conductor', 'input-history-backups', directory);
    const audit = readFileSync(join(backupDir, 'audit.json'), 'utf8');
    expect(digest(audit)).toBe(auditDigest);
    expect(JSON.parse(audit)).toMatchObject({ goalId: expected.board.workspace.goalId, source: 7, target: currentGoalFormat,
      sourceDigest: digest(original.snapshot), database: digest(readFileSync(join(backupDir, 'state.db'))) });
    using backup = new Database(join(backupDir, 'state.db'), { readonly: true, strict: true });
    expect(inputGoal(backup)).toEqual(original);
    store.releaseCoordinator(store.claimCoordinator('reopen'));
    expect(upgrades(db).filter(row => row.state === 'committed')).toEqual(successful);
  } finally { store.close(); }
});

const formatEightLauncher = process.env.OMP_CONDUCTOR_FORMAT8_LAUNCHER;
test.skipIf(!formatEightLauncher)('an installed format-8 goal adopts original loose objects without restaging compact input history', async () => {
  const installed = installedPriorPackage(formatEightLauncher!, 8);
  // These modules must come from the operator's prior installed package.
  const priorControl: typeof PriorControl = await import(installed('src/storage/control-db.ts'));
  expect(priorControl.currentGoalFormat).toBe(8);
  const priorStore: typeof PriorStore = await import(installed('src/storage/workspace-store.ts'));
  const priorBaseline: typeof PriorBaseline = await import(installed('src/baseline/baseline.ts'));
  const priorInputs: typeof PriorInputs = await import(installed('src/publication/external-input.ts'));
  using project = temporaryInputProject();
  const { root } = project;
  writeFileSync(join(root, 'base.txt'), 'installed old baseline\n');
  git(root, ['init', '--initial-branch=main', '--template=']).check();
  git(root, ['add', 'base.txt']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'old catalogue']).check();
  const prior = priorStore.openWorkspaceStore(root, 'isolated');
  const bytes = Buffer.from('installed format eight real input\n');
  const hash = digest(bytes);
  const objectPath = join(root, '.omp', 'conductor', 'objects', hash);
  const cataloguePath = join(root, '.omp', 'conductor', 'objects.db');
  try {
    prior.start('Keep the original published input and ownership');
    const lease = prior.claimCoordinator('original-owner');
    prior.setBaseline(priorBaseline.prepareBaseline(root), lease);
    writeFileSync(join(root, 'later.txt'), bytes);
    await priorInputs.reconcileRealInputs(prior, { lease, paths: ['later.txt'] });
    expect(readFileSync(objectPath)).toEqual(bytes);
    expect(existsSync(cataloguePath)).toBe(false);
    prior.releaseCoordinator(lease);
  } finally { prior.close(); }

  using db = new Database(controlFile(root), { strict: true });
  const source = inputGoal(db);
  expect(source.format).toBe(8);
  const readSource = () => db.query('SELECT * FROM workspace_input_history').all();
  const history = readSource();
  const store = openWorkspaceStore(root);
  try {
    store.view();
    expect(existsSync(cataloguePath)).toBe(false);
    const owner = store.claimCoordinator('new-owner');
    expect(inputGoal(db).format).toBe(currentGoalFormat);
    expect(() => priorStore.assertWorkspaceProtocol(root)).toThrow(oldGoalColumnRefusal);
    expect(readSource()).toEqual(history);
    expect(readFileSync(objectPath)).toEqual(bytes);
    expect(readContent(root, hash, bytes.length)).toEqual(bytes);
    expect(listContentObjects(root).find(row => row.digest === hash)).toMatchObject({ kind: 'loose' });
    const fresh = writeContent(root, Buffer.from('fresh catalogue BLOB'));
    expect(listContentObjects(root).find(row => row.digest === fresh)).toMatchObject({ kind: 'blob' });
    const completed = upgrades(db).find(row => row.state === 'committed')!;
    const reference = JSON.parse(completed.backup!) as { directory: string };
    using archive = new Database(join(root, '.omp', 'conductor', 'input-history-backups', reference.directory, 'state.db'),
      { readonly: true, strict: true });
    expect(inputGoal(archive)).toEqual(source);
    store.releaseCoordinator(owner);
  } finally { store.close(); }
}, 20_000);

const formatNineLauncher = process.env.OMP_CONDUCTOR_FORMAT9_LAUNCHER;
test.skipIf(!formatNineLauncher)('installed format 9 retains both version chains and the BLOB catalogue across an interrupted cutover', async () => {
  // Resolve the operator-selected package, not the current modules used to read the result.
  const installed = installedPriorPackage(formatNineLauncher!, 9);
  const priorControl: typeof PriorControl = await import(installed('src/storage/control-db.ts'));
  expect(priorControl.currentGoalFormat).toBe(9);
  const priorStore: typeof PriorStore = await import(installed('src/storage/workspace-store.ts'));
  const priorBaseline: typeof PriorBaseline = await import(installed('src/baseline/baseline.ts'));
  const priorInputs: typeof PriorInputs = await import(installed('src/publication/external-input.ts'));
  const priorHistory: typeof PriorHistory = await import(installed('src/storage/input-history.ts'));
  const priorObjects: typeof PriorObjects = await import(installed('src/storage/content-objects.ts'));
  using project = temporaryInputProject();
  const { root } = project;
  const path = 'later.txt';
  const first = Buffer.from('authentic format nine external BLOB\n');
  const second = Buffer.from('different format nine external BLOB\n');
  const loose = Buffer.alloc(blobLimit + 1, 0x78);
  writeFileSync(join(root, 'base.txt'), 'captured by the old baseline\n');
  git(root, ['init', '--initial-branch=main', '--template=']).check();
  git(root, ['add', 'base.txt']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Format nine']).check();
  const old = priorStore.openWorkspaceStore(root, 'isolated');
  try {
    old.start('Read the original external files and receipt after upgrade.');
    const owner = old.claimCoordinator('format-nine-owner');
    const baseline = priorBaseline.prepareBaseline(root);
    old.setBaseline(baseline, owner);
    const actor = { ...owner, actorSid: owner.session };
    const opKey = 'original-format-nine-plan';
    const outcome = old.applyPlan(actor, opKey, { decision: 'Keep history' }, board => {
      board.decisions.push('Keep history');
      return 'authentic old result';
    });
    writeFileSync(join(root, 'large.bin'), loose);
    for (const bytes of [first, second, first]) {
      writeFileSync(join(root, path), bytes);
      await priorInputs.settleRealInputs(old, { lease: owner, paths: [path, 'large.bin'] }, baseline);
    }
    const before = old.read((board, db) => {
      const { realRev, head } = board.workspace!;
      if (!realRev || !head) throw new Error('The installed format-9 goal must have confirmed both histories.');
      return { real: priorHistory.realInputs(db, board), shared: priorHistory.externalInputs(db, board),
        identities: priorHistory.realIdentities(db, board), refs: { real: realRev, shared: head } };
    });
    expect(before.real).toHaveLength(3);
    expect(before.shared).toHaveLength(3);
    const receipt = old.receipt(actor, 'coordinator', opKey);
    expect(receipt).toMatchObject({ state: 'succeeded', result: outcome });
    using db = new Database(controlFile(root), { strict: true });
    expect(() => openWorkspaceStore(root)).toThrow(/Cannot upgrade the object catalog while a workspace owner may be active/);
    expect(goalFormatColumn(db)).toBe('format');
    expect(old.view().workspace?.coordinator?.session).toBe(owner.session);
    old.releaseCoordinator(owner);
    expect(old.view().workspace?.head).toBe(before.refs.shared);
    expect(priorObjects.listContentObjects(root)).toEqual(expect.arrayContaining([
      expect.objectContaining({ digest: digest(first), kind: 'blob' }),
      expect.objectContaining({ digest: digest(second), kind: 'blob' }),
      expect.objectContaining({ digest: digest(loose), kind: 'loose' }),
    ]));

    const original = inputGoal(db);
    const originalInputRow = db.query('SELECT * FROM workspace_input_history').get();
    const originalReceipts = db.query('SELECT * FROM workspace_receipts ORDER BY attempt_id,key').all();
    expect(original.format).toBe(9);
    const store = openWorkspaceStore(root);
    try {
      db.exec(`CREATE TRIGGER stop_format_nine_cutover BEFORE UPDATE OF goal_format ON goals
        WHEN OLD.goal_format=9 AND NEW.goal_format=${currentGoalFormat} BEGIN SELECT RAISE(ABORT, 'test stopped format nine cutover'); END`);
      expect(() => store.claimCoordinator('failed-ten-owner')).toThrow('test stopped format nine cutover');
      expect(inputGoal(db)).toEqual(original);
      expect(upgrades(db).map(row => row.state)).toEqual(['abandoned']);
      expect(() => old.view()).toThrow(oldGoalColumnRefusal);
      if (db.query("SELECT 1 FROM sqlite_schema WHERE name='workspace_refs'").get()) {
        expect(db.query('SELECT * FROM workspace_refs').all()).toEqual([]);
      }
      db.exec('DROP TRIGGER stop_format_nine_cutover');

      const lease = store.claimCoordinator('format-ten-owner');
      expect(lease).toMatchObject({ goalId: owner.goalId, runEpoch: owner.runEpoch + 1 });
      expect(inputGoal(db)).toMatchObject({ id: original.id, format: currentGoalFormat });
      expect(() => old.view()).toThrow(oldGoalColumnRefusal);
      expect(() => priorStore.assertWorkspaceProtocol(root)).toThrow(oldGoalColumnRefusal);
      expect(db.query('SELECT * FROM workspace_input_history').get()).toEqual(originalInputRow);
      expect(db.query('SELECT * FROM workspace_receipts ORDER BY attempt_id,key').all()).toEqual(originalReceipts);
      expect(store.receipt({ ...lease, actorSid: lease.session }, 'coordinator', opKey)).toEqual(receipt);
      store.read((board, control) => {
        expect(realInputs(control, board)).toEqual(before.real);
        expect(externalInputs(control, board)).toEqual(before.shared);
        expect(realIdentities(control, board)).toEqual(before.identities);
        const { real, shared } = readVersionRefs(control, board);
        expect(real).toEqual({ revision: before.refs.real, seq: 3 });
        expect(shared).toEqual({ revision: before.refs.shared, seq: 3 });
        const parents = versionParents(control, lease.goalId);
        for (const [index, bytes] of [first, second, first].entries()) {
          const realStep = before.real[index]!;
          const sharedStep = before.shared[index]!;
          const id = realVersionId(baseline.tree, realStep.revision);
          expect(parents.get(id)).toBe(realVersionId(baseline.tree, realStep.previousRev));
          expect(parents.get(sharedStep.revision)).toBe(sharedStep.previousRev);
          for (const revision of [id, sharedStep.revision]) {
            const tree = revisionTree(control, baseline, revision, lease.goalId);
            expect(readContent(root, tree.get(path)!.object!)).toEqual(bytes);
          }
        }
      });
      const completed = upgrades(db).filter(row => row.state === 'committed');
      expect(completed).toHaveLength(1);
      const audit = JSON.parse(completed[0]!.backup!) as { directory: string; auditDigest: string };
      const directory = join(root, '.omp', 'conductor', 'input-history-backups', audit.directory);
      const manifest = readFileSync(join(directory, 'audit.json'));
      const catalogueFile = join(directory, 'objects.db');
      expect(digest(manifest)).toBe(audit.auditDigest);
      expect(JSON.parse(manifest.toString())).toMatchObject({ source: 9, target: currentGoalFormat,
        sourceDigest: digest(original.snapshot), objectDatabase: digest(readFileSync(catalogueFile)) });
      using archive = new Database(join(directory, 'state.db'), { readonly: true, strict: true });
      expect(inputGoal(archive)).toEqual(original);
      using catalogue = new Database(catalogueFile, { readonly: true, strict: true });
      const body = catalogue.query<{ body: Uint8Array }, [string]>('SELECT body FROM content_objects WHERE digest=?').get(digest(second));
      expect(Buffer.from(body!.body)).toEqual(second);
      const resumed = Buffer.from('new input after format ten resumes\n');
      writeFileSync(join(root, path), resumed);
      await settleRealInputs(store, { lease, paths: [path] }, baseline);
      store.read((board, control) => {
        const { real, shared } = readVersionRefs(control, board);
        expect(real.seq).toBe(4);
        expect(shared.seq).toBe(4);
        expect(realInputs(control, board).at(-1)).toMatchObject({ revision: real.revision, previousRev: before.refs.real });
        expect(externalInputs(control, board).at(-1)).toMatchObject({ revision: shared.revision, previousRev: before.refs.shared });
        expect(readContent(root, currentRealTree(control, board, baseline).get(path)!.object!)).toEqual(resumed);
      });
      store.releaseCoordinator(lease);
    } finally { store.close(); }
  } finally { old.close(); }
}, 20_000);

test('an input upgrade verifies and copies retained source bytes from the active WAL', () => {
  using project = temporaryInputProject();
  const { root } = project;
  prepareMigrationRepository(root);
  const bytes = Buffer.from('immutable data in the original catalogue\n'.repeat(256));
  const path = 'source.txt';
  writeFileSync(join(root, path), bytes);
  git(root, ['add', path]).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Retained input']).check();
  const store = openWorkspaceStore(root);
  try {
    store.start('Input history with a retained object');
    const originalOwner = store.claimCoordinator('original-owner');
    const baseline = prepareBaseline(root, { legacyCapture: true });
    store.setBaseline(baseline, originalOwner);
    store.releaseCoordinator(originalOwner);
    using state = new Database(controlFile(root), { strict: true });
    removeFixtureVersionRefs(state);
    state.run('UPDATE goals SET goal_format=?', [firstContentObjectsFormat]);
    const original = inputGoal(state);
    const directory = join(root, '.omp', 'conductor');
    using catalogue = new Database(join(directory, 'objects.db'), { strict: true });
    catalogue.exec('PRAGMA wal_autocheckpoint=0; PRAGMA synchronous=FULL');
    const object = digest(bytes);
    const oid = git(root, ['rev-parse', `HEAD:${path}`]).text();
    const compressed = readFileSync(join(baseline.repository.commonDir, 'objects', oid.slice(0, 2), oid.slice(2)));
    catalogue.transaction(() => {
      catalogue.run('DELETE FROM content_objects WHERE digest=?', [object]);
      registerRetainedSources(catalogue, [{ id: object, byte_length: bytes.length, snapshot_id: digest(compressed),
        object_format: baseline.repository.objectFormat, object_id: oid, compressed_bytes: compressed }]);
    }).immediate();

    const damaged = Buffer.from(compressed);
    damaged[damaged.length - 1] ^= 1;
    catalogue.run('UPDATE retained_content_sources SET compressed_bytes=? WHERE id=?', [damaged, object]);
    expect(() => store.claimCoordinator('corrupt-copy')).toThrow('Corrupt Conductor retained object source');
    expect(inputGoal(state)).toEqual(original);
    catalogue.run('UPDATE retained_content_sources SET compressed_bytes=? WHERE id=?', [compressed, object]);

    const owner = store.claimCoordinator('intact-copy');
    expect(inputGoal(state).format).toBe(currentGoalFormat);
    const committed = upgrades(state).find(row => row.state === 'committed')!;
    const backup = join(directory, 'input-history-backups', JSON.parse(committed.backup!).directory);
    const file = join(backup, 'objects.db');
    const audit = JSON.parse(readFileSync(join(backup, 'audit.json'), 'utf8'));
    expect(audit.objects).toContain(object);
    expect(audit.objectDatabase).toBe(digest(readFileSync(file)));
    using snapshot = new Database(file, { readonly: true, strict: true });
    expect(readVerifiedRetainedSource(snapshot, object, bytes.length)).toEqual(bytes);
    expect(readContent(root, object, bytes.length)).toEqual(bytes);
    expect(readVerifiedRetainedSource(catalogue, object, bytes.length)).toBeUndefined();
    expect(readVerifiedRetainedSource(snapshot, object, bytes.length)).toEqual(bytes);
    store.releaseCoordinator(owner);
  } finally { store.close(); }
});

const formatTenLauncher = process.env.OMP_CONDUCTOR_FORMAT10_LAUNCHER;

test.skipIf(!formatTenLauncher)('installed format 10 resumes a partial root import without rewriting the graph or receipts', async () => {
  using project = temporaryInputProject();
  const { root } = project;
  const fixture = await seedFormatTen(root, formatTenLauncher!);
  const { old, baseline, lease, receipt, receiptKey, staged } = fixture;
  using db = new Database(controlFile(root), { strict: true });
  const original = inputGoal(db);
  expect(original.format).toBe(10);
  const graph = formatTenGraphRows(db);
  const revisions = db.query<{ revision: string }, [string]>('SELECT revision FROM workspace_versions WHERE goal_id=?')
    .all(lease.goalId).map(row => row.revision);
  const originalTrees = revisions.map(revision => comparableVersionTree(
    fixture.versions.revisionTree(db, baseline, revision, lease.goalId), fixture.replay.baselineIdentities));
  const oldReader = old.openWorkspaceStore(root, 'isolated');
  try {
    const livePin = fixture.versions.acquireVersionPin(db, baseline, lease.goalId, fixture.detached,
      { purpose: 'live predecessor reader', range: [fixture.draft] });
    try {
      const pinned = formatTenGraphRows(db);
      expect(() => openWorkspaceStore(root)).toThrow(/Cannot upgrade the object catalog while workspace_version_pins may be active/);
      expect(goalFormatColumn(db)).toBe('format');
      expect(inputGoal(db)).toEqual(original);
      expect(formatTenGraphRows(db)).toEqual(pinned);
      expect(oldReader.view().workspace!.head).toBe(fixture.head);
    } finally { fixture.versions.releaseVersionPin(db, livePin); }
  } finally { oldReader.close(); }
  expect(formatTenGraphRows(db)).toEqual(graph);
  const store = openWorkspaceStore(root);
  try {
    initializeVersionStore(db);
    db.exec(`CREATE TRIGGER stop_ten_root BEFORE INSERT ON workspace_version_roots WHEN NEW.revision='${staged}'
      BEGIN SELECT RAISE(ABORT,'interrupt staged root'); END;`);
    expect(goalFormatColumn(db)).toBe('goal_format');
    expect(() => old.openWorkspaceStore(root, 'isolated')).toThrow(oldGoalColumnRefusal);
    expect(() => store.claimCoordinator('first-format-eleven-attempt')).toThrow('interrupt staged root');
    expect(inputGoal(db)).toEqual(original);
    expect(formatTenGraphRows(db)).toEqual(graph);
    const [abandoned] = upgrades(db);
    expect(abandoned?.state).toBe('abandoned');
    expect(JSON.parse(abandoned!.backup!)).toMatchObject({ auditDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const checkpoint = db.query(`SELECT revision FROM ${merkleUpgradeTable} ORDER BY revision`).all();
    expect(checkpoint).toEqual(revisions.map(revision => ({ revision })).sort((a, b) => a.revision < b.revision ? -1 : 1));
    db.exec(`DROP TRIGGER stop_ten_root;
      CREATE TRIGGER forbid_completed_root_rewrite BEFORE INSERT ON workspace_version_roots
      WHEN NEW.revision='${baseline.tree}' BEGIN SELECT RAISE(ABORT,'reimported completed root'); END;`);
    const next = store.claimCoordinator('format-eleven-owner');
    expect(next.runEpoch).toBe(lease.runEpoch + 1);
    expect(formatTenGraphRows(db)).toEqual(graph);
    expect(store.receipt({ ...next, actorSid: next.session }, 'coordinator', receiptKey)).toEqual(receipt);
    expect(() => old.assertWorkspaceProtocol(root)).toThrow(oldGoalColumnRefusal);
    expect(revisions.map(revision => comparableVersionTree(revisionTree(db, baseline, revision, lease.goalId)))).toEqual(originalTrees);
    expect(() => revisionTree(db, baseline, staged, lease.goalId)).toThrow(/No immutable tree/);
    assertVersionRoot(db, baseline, staged, lease.goalId, true);
    assertVersionRoot(db, baseline, fixture.stagedChild, lease.goalId, true);
    expect(readContent(root, fixture.stagedObject)).toEqual(fixture.stagedBytes);
    expect(db.query(`SELECT * FROM ${merkleUpgradeTable}`).all()).toEqual([]);
    const committed = upgrades(db).find(row => row.state === 'committed')!;
    const { directory } = JSON.parse(committed.backup!) as { directory: string };
    using archive = new Database(join(root, '.omp', 'conductor', 'input-history-backups', directory, 'state.db'), { readonly: true, strict: true });
    expect(inputGoal(archive)).toEqual(original);
    expect(formatTenGraphRows(archive)).toEqual(graph);
    const audit = JSON.parse(readFileSync(join(root, '.omp', 'conductor', 'input-history-backups', directory, 'audit.json'), 'utf8'));
    expect(audit.graphSource).toMatch(/^[a-f0-9]{64}$/);
    expect(audit.objects).toContain(fixture.stagedObject);
    db.transaction(() => {
      confirmStagedRevision(db, fixture.stage);
      confirmStagedRevision(db, fixture.child);
    }).immediate();
    expect(revisionTree(db, baseline, staged, lease.goalId).get(fixture.draft)?.object).toBe(fixture.stagedObject);
    expect(revisionTree(db, baseline, fixture.stagedChild, lease.goalId).has(fixture.draft)).toBe(false);
    expect(db.query('SELECT token FROM workspace_version_pins').all()).toEqual([{ token: fixture.pin }]);
    expect(clearStoppedVersionPins(db)).toBe(1);
    store.mutate(board => { board.closed = true; }, next);
    store.releaseCoordinator(next);
    if (['linux', 'darwin'].includes(process.platform) || process.platform === 'win32' && process.arch === 'x64') {
      const preview = collectWorkspaceObjects(store);
      expect(collectWorkspaceObjects(store, preview.approval).merklePages).toEqual(preview.merklePages);
      expect(readContent(root, fixture.stagedObject)).toEqual(fixture.stagedBytes);
    }
  } finally { store.close(); }
}, 20_000);

test.skipIf(!formatTenLauncher)('a changed format-10 source cannot reuse a verified prefix or hide broken original evidence', async () => {
  using project = temporaryInputProject();
  const { root } = project;
  const { lease, old, baseline, head, inputFile, detached } = await seedFormatTen(root, formatTenLauncher!);
  const { inputs, closeWorkspaceSnapshots } = await loadFormatTen(formatTenLauncher!);
  using db = new Database(controlFile(root), { strict: true });
  const previous = old.openWorkspaceStore(root, 'isolated');
  const originalReal = previous.view().workspace!.realRev;
  const originalBytes = 'the original coordinator advanced both references before cutover\n';
  try {
    const owner = previous.claimCoordinator('old-coordinator-returned');
    expect(() => openWorkspaceStore(root)).toThrow(/Cannot upgrade the object catalog while a workspace owner may be active/);
    expect(goalFormatColumn(db)).toBe('format');
    writeFileSync(join(root, inputFile), originalBytes);
    await inputs.settleRealInputs(previous, { lease: owner, paths: [inputFile] }, baseline);
    await closeWorkspaceSnapshots?.(root, baseline.rootIdentity);
    expect(previous.view().workspace!.head).not.toBe(head);
    expect(previous.view().workspace!.realRev).not.toBe(originalReal);
    previous.applyPlan({ ...owner, actorSid: owner.session }, 'new-original-receipt', { decision: 'new prior decision' }, board => {
      board.decisions.push('new prior decision');
      return 'updated original decision';
    });
    previous.releaseCoordinator(owner);
  } finally { previous.close(); }
  const updated = inputGoal(db);
  const next = openWorkspaceStore(root);
  try {
    expect(() => old.openWorkspaceStore(root, 'isolated')).toThrow(oldGoalColumnRefusal);
    db.exec(`CREATE TRIGGER stop_ten_activation BEFORE UPDATE OF goal_format ON goals WHEN OLD.goal_format=10 AND NEW.goal_format=${currentGoalFormat}
      BEGIN SELECT RAISE(ABORT,'interrupt format switch'); END;`);
    expect(() => next.claimCoordinator('first-attempt')).toThrow('interrupt format switch');
    expect(inputGoal(db)).toEqual(updated);
    const digestAtCursor = () => db.query<{ source_digest: string }, []>(`SELECT DISTINCT source_digest FROM ${merkleUpgradeTable}`).get()!.source_digest;
    const before = digestAtCursor();
    // After the physical cutover only current readers can legitimately alter the format-10 source graph.
    const pin = acquireVersionPin(db, baseline, lease.goalId, detached, { purpose: 'reader after physical cutover' });
    expect(() => next.claimCoordinator('new-source-attempt')).toThrow('interrupt format switch');
    expect(digestAtCursor()).not.toBe(before);
    expect(inputGoal(db)).toEqual(updated);
    const rootSeal = db.query<{ seal: string }, [string, string]>('SELECT seal FROM workspace_version_roots WHERE goal_id=? AND revision=?')
      .get(lease.goalId, detached)!.seal;
    db.run('UPDATE workspace_version_roots SET seal=? WHERE goal_id=? AND revision=?', ['1'.repeat(64), lease.goalId, detached]);
    expect(() => next.claimCoordinator('must-not-trust-altered-root')).toThrow(/saved migration root/);
    expect(inputGoal(db)).toEqual(updated);
    db.run('UPDATE workspace_version_roots SET seal=? WHERE goal_id=? AND revision=?', [rootSeal, lease.goalId, detached]);
    const oldSeal = db.query<{ seal: string }, [string, string]>('SELECT seal FROM workspace_versions WHERE goal_id=? AND revision=?')
      .get(lease.goalId, detached)!.seal;
    db.run('UPDATE workspace_versions SET seal=? WHERE goal_id=? AND revision=?', ['0'.repeat(64), lease.goalId, detached]);
    expect(() => next.claimCoordinator('must-not-trust-old-prefix')).toThrow(/header digest|seal|version/i);
    expect(inputGoal(db)).toEqual(updated);
    expect(upgrades(db).every(row => row.state === 'abandoned')).toBe(true);
    const failed = upgrades(db).at(-1)!;
    const pending = JSON.parse(failed.backup!) as { directory: string; pending: boolean };
    expect(pending.pending).toBe(true);
    const incomplete = join(root, '.omp', 'conductor', 'input-history-backups', pending.directory);
    expect(existsSync(incomplete)).toBe(true);
    db.run('UPDATE workspace_versions SET seal=? WHERE goal_id=? AND revision=?', [oldSeal, lease.goalId, detached]);
    db.exec('DROP TRIGGER stop_ten_activation');
    const preserved = formatTenGraphRows(db);
    const owner = next.claimCoordinator('verified-after-repair');
    expect(inputGoal(db).format).toBe(currentGoalFormat);
    expect(formatTenGraphRows(db)).toEqual(preserved);
    expect(next.receipt({ ...owner, actorSid: owner.session }, 'coordinator', 'new-original-receipt'))
      .toMatchObject({ result: 'updated original decision' });
    next.read((board, control) => {
      const real = currentRealTree(control, board, baseline);
      const shared = revisionTree(control, baseline, board.workspace!.head!, lease.goalId);
      for (const tree of [real, shared]) expect(readContent(root, tree.get(inputFile)!.object!).toString()).toBe(originalBytes);
    });
    releaseVersionPin(db, pin);
    next.releaseCoordinator(owner);
    expect(existsSync(incomplete)).toBe(false);
    expect(upgrades(db).find(row => row.batch === failed.batch)?.backup).toBe(failed.backup);
  } finally { next.close(); }
}, 20_000);

test.skipIf(!formatTenLauncher)('original scan seals reject a different physical input or a synthetic cutover classification', async () => {
  using project = temporaryInputProject();
  const { root } = project;
  const { baseline, shared } = await seedFormatTen(root, formatTenLauncher!);
  using db = new Database(controlFile(root), { strict: true });
  const original = inputGoal(db);
  const external = db.query<{ batch: string; revision: string; real_revision: string; payload: string }, [string]>(`
    SELECT batch,revision,real_revision,payload FROM workspace_input_steps WHERE chain='external' AND revision=?`).get(shared)!;
  const other = db.query<{ revision: string }, [string, string]>(`
    SELECT revision FROM workspace_input_steps WHERE chain='real' AND batch=? AND revision<>? ORDER BY ordinal LIMIT 1`)
    .get(external.batch, external.real_revision)!.revision;
  expect(other).not.toBe(external.real_revision);
  const graph = formatTenGraphRows(db);
  const store = openWorkspaceStore(root);
  try {
    const update = db.query(`UPDATE workspace_input_steps SET real_revision=?,payload=?
      WHERE batch=? AND chain='external' AND revision=?`);
    for (const invalid of [baseline.tree, other]) {
      update.run(invalid, JSON.stringify({ ...JSON.parse(external.payload), realRevision: invalid }), external.batch, external.revision);
      expect(() => store.claimCoordinator('invalid-scan-lineage')).toThrow(/original physical scan/);
      expect(inputGoal(db)).toEqual(original);
      expect(formatTenGraphRows(db)).toEqual(graph);
    }
    update.run(external.real_revision, JSON.stringify({ ...JSON.parse(external.payload), cutover: true }), external.batch, external.revision);
    db.run("UPDATE workspace_input_steps SET cutover=1 WHERE batch=? AND chain='external' AND revision=?", [external.batch, external.revision]);
    expect(() => store.claimCoordinator('forged-cutover')).toThrow(/original physical scan/);
    expect(inputGoal(db)).toEqual(original);
    expect(formatTenGraphRows(db)).toEqual(graph);
    db.run("UPDATE workspace_input_steps SET cutover=0 WHERE batch=? AND chain='external' AND revision=?", [external.batch, external.revision]);
    update.run(external.real_revision, external.payload, external.batch, external.revision);
    store.releaseCoordinator(store.claimCoordinator('scan-lineage-restored'));
    expect(inputGoal(db).format).toBe(currentGoalFormat);
  } finally { store.close(); }
}, 20_000);

test.skipIf(!formatTenLauncher)('format 10 retains an actual predecessor synthetic publication and neutral cutover', async () => {
  using project = temporaryInputProject();
  const { root } = project;
  const { old } = await loadFormatTen(formatTenLauncher!);
  const { board, baseline, files, tree } = seedInputUpgrade(root, 2, 'isolated', root => old.openWorkspaceStore(root, 'isolated').close());
  const path = 'historical-virtual-file.txt';
  const image = { ...files[0]!.after!, path, fileId: 'legacy-virtual-file-id' };
  const virtual = 'legacy-virtual-head', neutral = 'legacy-neutral-cutover';
  board.publications = [{ batchId: 'legacy-synthetic-batch', sourceGroup: 'LegacyGroup', previousRev: board.workspace.head!,
    publishedRev: virtual, treeRef: virtual, paths: [path], files: [{ path, before: null, after: image }],
    diskReceipts: [], fragments: [], attemptIds: [] }];
  board.externalInputs!.push({ previousRev: virtual, revision: neutral, files: [{ path, before: image, after: null }],
    identities: {}, cutover: true });
  board.workspace.head = neutral;
  using db = new Database(controlFile(root), { strict: true });
  saveLegacyRevision(db, baseline, virtual, new Map(tree).set(path, image));
  saveLegacyRevision(db, baseline, neutral, tree);
  db.run('UPDATE goals SET snapshot=?', [JSON.stringify({ board })]);
  const predecessor = old.openWorkspaceStore(root, 'isolated');
  try { predecessor.releaseCoordinator(predecessor.claimCoordinator('original-format-ten-migrator')); }
  finally { predecessor.close(); }
  expect(inputGoal(db).format).toBe(10);
  const source = formatTenGraphRows(db);
  const store = openWorkspaceStore(root);
  try {
    const lease = store.claimCoordinator('retain-legacy-classifications');
    expect(inputGoal(db).format).toBe(currentGoalFormat);
    expect(formatTenGraphRows(db)).toEqual(source);
    expect(store.view().publications?.[0]?.diskReceipts).toEqual([]);
    expect(store.read((board, control) => externalInputs(control, board).at(-1)?.cutover)).toBe(true);
    expect(revisionTree(db, baseline, virtual, lease.goalId).get(path)).toEqual(image);
    expect(revisionTree(db, baseline, neutral, lease.goalId).has(path)).toBe(false);
    store.releaseCoordinator(lease);
  } finally { store.close(); }
}, 20_000);

test.skipIf(!formatTenLauncher)('an empty format-10 goal activates without synthetic roots and can capture its first baseline', async () => {
  using project = temporaryInputProject();
  const { root } = project;
  const { old } = await loadFormatTen(formatTenLauncher!);
  const previous = old.openWorkspaceStore(root, 'isolated');
  try {
    previous.start('Empty original goal');
    previous.releaseCoordinator(previous.claimCoordinator('old-empty-owner'));
  } finally { previous.close(); }
  using db = new Database(controlFile(root), { strict: true });
  expect(inputGoal(db).format).toBe(10);
  const store = openWorkspaceStore(root);
  try {
    const lease = store.claimCoordinator('upgraded-empty-owner');
    expect(inputGoal(db).format).toBe(currentGoalFormat);
    expect(db.query('SELECT * FROM workspace_version_roots').all()).toEqual([]);
    prepareMigrationRepository(root);
    await captureProject(store, lease);
    const baseline = store.baseline();
    expect(baseline.gitBaseline).toBeDefined();
    expect(comparableVersionTree(revisionTree(db, baseline, baseline.tree, lease.goalId)))
      .toEqual(comparableVersionTree(overlayTree(baseline.entries, [])));
    store.releaseCoordinator(lease);
  } finally { store.close(); }
}, 20_000);

test.skipIf(!formatTenLauncher)('recovery retires an interrupted format-10 initial baseline and can retry its cleanup', async () => {
  using project = temporaryInputProject();
  const { root } = project;
  prepareMigrationRepository(root);
  const installed = installedPriorPackage(formatTenLauncher!, 10);
  const runtime = `
    import { Database } from 'bun:sqlite';
    const { openWorkspaceStore } = await import(${JSON.stringify(installed('src/storage/workspace-store.ts'))});
    const { prepareBaseline } = await import(${JSON.stringify(installed('src/baseline/baseline.ts'))});
    const { stageVersionBaseline } = await import(${JSON.stringify(installed('src/storage/version-store.ts'))});
    const store = openWorkspaceStore(${JSON.stringify(root)}, 'isolated');
    store.start('Capture interrupted before the first baseline was accepted');
    const lease = store.claimCoordinator('stopped-format-ten-capture');
    const capture = store.reserveBaselineCapture(lease);
    const baseline = prepareBaseline(${JSON.stringify(root)});
    const db = new Database(${JSON.stringify(controlFile(root))}, { strict: true });
    db.run('UPDATE workspace_baseline_captures SET metadata=? WHERE id=?',
      [JSON.stringify({ kind: 'version-stage', tree: baseline.tree }), capture.id]);
    stageVersionBaseline(db, baseline, lease.goalId, new AbortController().signal, () => store.assertBaselineCapture(capture));
    db.close();
    store.close();
  `;
  const prior = Bun.spawn([process.execPath, '-e', runtime], { stdout: 'ignore', stderr: 'pipe' });
  expect({ code: await prior.exited, error: await new Response(prior.stderr).text() }).toEqual({ code: 0, error: '' });
  using db = new Database(controlFile(root), { strict: true });
  expect(inputGoal(db).format).toBe(10);
  const stage = db.query('SELECT revision FROM workspace_version_stages').get();
  expect(stage).not.toBeNull();
  db.exec(`CREATE TRIGGER interrupt_baseline_cleanup BEFORE DELETE ON workspace_version_entries
    BEGIN SELECT RAISE(ABORT,'interrupt baseline cleanup'); END;`);
  const original = inputGoal(db);
  expect(() => openWorkspaceStore(root)).toThrow(/Cannot upgrade the object catalog while workspace_baseline_captures may be active/);
  expect(goalFormatColumn(db)).toBe('format');
  expect(inputGoal(db)).toEqual(original);
  const old: typeof PriorStore = await import(installed('src/storage/workspace-store.ts'));
  const predecessor = old.openWorkspaceStore(root, 'isolated');
  try {
    expect(() => predecessor.beginEpochRecovery(() => {})).toThrow('interrupt baseline cleanup');
    expect(predecessor.view().workspace!.baselineId).toBeUndefined();
    expect(db.query('SELECT revision FROM workspace_version_stages').get()).toEqual(stage);
    db.exec('DROP TRIGGER interrupt_baseline_cleanup');
    const recovery = predecessor.beginEpochRecovery(() => {});
    expect(recovery).not.toBeNull();
    expect(predecessor.finishEpochRecovery(recovery!, () => {})).toBe(true);
    expect(db.query('SELECT revision FROM workspace_version_stages').all()).toEqual([]);
  } finally { predecessor.close(); }
  const store = openWorkspaceStore(root);
  try {
    expect(() => old.openWorkspaceStore(root, 'isolated')).toThrow(oldGoalColumnRefusal);
    const owner = store.claimCoordinator('format-eleven-after-baseline-cleanup');
    expect(inputGoal(db).format).toBe(currentGoalFormat);
    expect(store.view().workspace!.baselineId).toBeUndefined();
    store.releaseCoordinator(owner);
  } finally { store.close(); }
}, 20_000);

test('a migrated MiB report is exact, leaves a compact board, and reads its archived body only once across pages', async () => {
  using project = temporaryInputProject();
  const { root } = project;
  const { board } = seedInputUpgrade(root);
  const summary = '原文𝄞\n"quoted"\\ path\u0000'.repeat(44_000);
  const large: Report = { outcome: 'blocked', summary, evidence: ['first finding', '中文𝄞', 'literal \\n', 'last finding'] };
  const small: Report = { outcome: 'submit', summary: 'Keep the small result inline.', evidence: ['baseline.txt'] };
  const execution: Execution = { id: 'retired-report', name: 'OriginalAuthor', groupId: 'OriginalSource', status: 'blocked',
    version: 2, reason: summary, history: [
      { id: 'retired-report', attemptId: 'original-small', report: small, role: 'task', roleSource: { kind: 'task', name: 'task' },
        member: 'OriginalAuthor', phase: 'work', state: 'sealed', version: 1, session: 'original', runEpoch: 2 },
      { id: 'retired-report', attemptId: 'original-large', report: large, reason: summary, role: 'task', roleSource: { kind: 'task', name: 'task' },
        member: 'OriginalAuthor', phase: 'work', state: 'interrupted', version: 2, session: 'original', runEpoch: 3 },
    ],
  };
  board.executions = [execution];
  using db = new Database(controlFile(root), { strict: true });
  db.run('UPDATE goals SET snapshot=?', [JSON.stringify({ board })]);
  const before = inputGoal(db);
  expect(Buffer.byteLength(JSON.stringify(large))).toBeGreaterThan(256 * 1024);
  const store = openWorkspaceStore(root);
  try {
    const lease = store.claimCoordinator('report-reader');
    const compact = inputGoal(db);
    expect(Buffer.byteLength(compact.snapshot)).toBeLessThan(256 * 1024);
    expect(compact.snapshot).not.toContain('last finding');
    store.read((current, database) => {
      const retained = current.executions![0]!;
      const [inline, archived] = retained.history;
      expect(inline!.report).toEqual(small);
      expect(archived!.report?.detail?.digest).toBe(digest(JSON.stringify(large)));
      expect(archived!.reason).toBeUndefined();
      expect(retained.reason).toBeUndefined();
      expect(JSON.stringify(readExecutionReport(database, current, retained.id, archived!))).toBe(JSON.stringify(large));
      expect(readExecutionReport(database, current, retained.id, inline!)).toEqual(small);
    });

    // Count the bytes returned by the real SQLite body query on this tool's connection only.
    let archiveBytes = 0;
    const traceConnections = new WeakMap<Database, Database>();
    function trace(database: Database) {
      const existing = traceConnections.get(database);
      if (existing) return existing;
      const proxy = new Proxy(database, {
        get(target, key) {
          if (key === 'query') return (sql: string) => {
            const statement = database.query<{ payload: string }, string[]>(sql);
            if (!sql.includes('FROM workspace_execution_reports')) return statement;
            return { get(...bindings: string[]) {
              const row = statement.get(...bindings);
              archiveBytes += Buffer.byteLength(row?.payload ?? '');
              return row;
            } };
          };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      traceConnections.set(database, proxy);
      return proxy;
    }
    const traced: WorkspaceStore = { ...store, read(query) {
      return store.read((current, database, format) => query(current, trace(database), format));
    } };
    type Tool = ToolDefinition<zod.ZodLikeSchema<unknown>>;
    const tools = new Map<string, Tool>();
    const pi = { zod, registerTool(tool: Tool) { tools.set(tool.name, tool); } } as unknown as ExtensionAPI;
    const actor = { actorSid: lease.session };
    registerPlanTools(pi, { store: () => traced, authorize: () => actor, authorizeTodo: () => actor })();
    const context = { cwd: root, agent: { kind: 'sub', depth: 1 } } as ExtensionContext;
    const tool = tools.get('board_query')!;
    const select = { action: 'report', executionId: execution.id, attemptId: 'original-large' };
    const first = await tool.execute('report-selector', tool.parameters.parse(select), undefined, undefined, context);
    expect(archiveBytes).toBe(0);
    let { reportDetail: next } = zod.object({ reportDetail: zod.unknown() }).parse(first.details);
    const parts: string[] = [];
    const detailPage = zod.object({ chunk: zod.string(), offset: zod.number(), next: zod.unknown() });
    let detailOffset = 0;
    while (next && parts.length < 256) {
      const page = await tool.execute(`report-page-${parts.length}`, tool.parameters.parse(next), undefined, undefined, context);
      const [text] = page.content;
      if (text?.type !== 'text') throw new Error('The report query did not return a text page.');
      expect(Buffer.byteLength(text.text)).toBeLessThanOrEqual(24 * 1024);
      const detail = detailPage.parse(page.details);
      expect(detail.offset).toBe(detailOffset);
      parts.push(detail.chunk);
      detailOffset += detail.chunk.length;
      next = detail.next;
      if (parts.length === 2) store.mutate(board => { board.decisions.push('Unrelated control update'); }, lease);
    }
    expect(next).toBeNull();
    expect(parts.length).toBeGreaterThan(10);
    const exact = JSON.stringify(large);
    expect(parts.join('')).toBe(exact);
    expect(archiveBytes).toBe(Buffer.byteLength(exact));
    store.releaseCoordinator(lease);

    const { directory } = JSON.parse(upgrades(db).find(entry => entry.state === 'committed')!.backup!);
    using source = new Database(join(root, '.omp', 'conductor', 'input-history-backups', directory, 'state.db'), { readonly: true });
    expect(inputGoal(source)).toEqual(before);
  } finally { store.close(); }
});

test('partial sync resumes at its shared cursor and preserves the private draft provenance', () => {
  using project = temporaryInputProject();
  const { board, baseline } = seedInputUpgrade(project.root);
  using db = new Database(controlFile(project.root), { strict: true });
  const group = createPlanGroup(board, 'PartialConsumer');
  const syncedRev = baseline.tree;
  const realThrough = 'shared-first';
  expect(board.realInputs!.some(step => step.revision === realThrough)).toBe(false);
  const partial = legacyRevisionTree(db, baseline, realThrough);
  group.head = 'partially-applied-view';
  group.syncedRev = group.source.head = syncedRev;
  saveLegacyRevision(db, baseline, group.head, partial);
  const from = partial.get('base.txt')!;
  const bytes = Buffer.from('keep unsent private draft\n');
  const object = digest(bytes);
  writeFileSync(join(project.root, '.omp', 'conductor', 'objects', object), bytes, { flag: 'wx' });
  const after = { ...from, object, size: bytes.length };
  const draft: Fragment = { id: 'unpublished-private-fragment', revision: 1, callId: 'private-call', attemptId: 'old-author',
    ticketId: 'old-execution', member: 'DraftAuthor', specRev: 2, seq: 9, prerequisites: [], status: 'eligible',
    files: [{ path: from.path, before: from, after }] };
  board.workspace.coordinator = { session: 'fixture-writer', pid: process.pid, identity: processIdentity(process.pid) };
  const before = ledgerTransaction(board, db, group.groupId);
  before.state.realThrough = realThrough;
  replaceDrafts(before, [], [draft], [], group.head);
  writeState(before);
  delete board.workspace.coordinator;
  db.run('UPDATE goals SET snapshot=?', [JSON.stringify({ board })]);

  const store = openWorkspaceStore(project.root);
  try {
    const source = inputGoal(db);
    expect(() => store.claimCoordinator('partial-sync-no-work-projection')).toThrow(/drafts without a durable work projection/);
    expect(inputGoal(db)).toEqual(source);
    const savedWork = new Map(partial);
    savedWork.set(after.path, after);
    const projection = { head: group.head, workRev: group.workRev, changes: portableDelta(overlayTree(baseline.entries, []), savedWork),
      operationRefs: [`${draft.attemptId}/${draft.callId}`] };
    saveRecoveredSource(board, db, group.groupId, projection);

    db.exec("UPDATE goals SET snapshot=json_set(snapshot,'$.board.groups[0].head','missing-private-version')");
    const damaged = inputGoal(db);
    expect(() => store.claimCoordinator('partial-sync-missing-head')).toThrow(/missing-private-version/);
    expect(inputGoal(db)).toEqual(damaged);
    db.run('UPDATE goals SET snapshot=?', [source.snapshot]);
    const lease = store.claimCoordinator('partial-sync-successor');
    const { now, drafts } = store.read((current, database) => {
      const restored = readLedger(current, database, group.groupId)!;
      const drafts = fragmentHistory(restored);
      expect(restored.group).toMatchObject({ syncedRev, head: group.head });
      expect(restored.state.realThrough).toBe(realThrough);
      expect(JSON.stringify(drafts)).toBe(JSON.stringify([draft]));
      expect(recoveredSourceSeed(current, database, group.groupId)).toEqual(projection);
      expect(versionParents(database, lease.goalId).get(group.head)).toBeNull();
      expect(revisionTree(database, baseline, group.head, lease.goalId)).toEqual(partial);
      const suffix = mainlineSteps(database, current, restored.state.realThrough!, current.workspace!.head!);
      expect(suffix).toEqual(board.externalInputs!.slice(1));
      return { now: revisionTree(database, baseline, current.workspace!.head!, lease.goalId), drafts };
    });
    const work = new Map(now).set(after.path, after);
    const objects = contributionObjects(project.root);
    const replay = proveReplay(now, work, drafts, new Set(), objects);
    expect(replay.workTree).toBe(treeHash(work));
    expect(replay.remainder.map(piece => piece.author)).toEqual([draft.attemptId]);
    expect(objects.read(work.get('base.txt')!)).toEqual(bytes);
    store.releaseCoordinator(lease);
  } finally { store.close(); }
});

test('retry removes the abandoned owner-linked rows after a full staging chunk committed', () => {
  using project = temporaryInputProject();
  const expected = seedInputUpgrade(project.root, 258);
  using db = new Database(controlFile(project.root), { strict: true });
  ensureInputHistory(db);
  db.exec(`CREATE TRIGGER stop_second_input_chunk BEFORE INSERT ON workspace_input_delta_items
    WHEN NEW.position=256 BEGIN SELECT RAISE(ABORT, 'second input chunk stopped'); END;`);
  const source = inputGoal(db);
  const store = openWorkspaceStore(project.root);
  try {
    expect(() => store.claimCoordinator('chunk-interrupted')).toThrow('second input chunk stopped');
    expect(inputGoal(db)).toEqual(source);
    const [oldBatch] = upgrades(db);
    expect(oldBatch).toMatchObject({ state: 'abandoned', certification: null });
    // The 256-write budget includes the set header. The first transaction
    // commits that header and positions 0–254; the failure at 256 rolls back 255.
    const sets = db.query<{ set_id: string; entry_count: number; complete: number }, []>(
      'SELECT set_id,entry_count,complete FROM workspace_input_delta_sets').all();
    expect(sets).toEqual([{ set_id: expect.any(String), entry_count: 258, complete: 0 }]);
    expect(db.query<{ count: number; first: number; last: number }, [string]>(`
      SELECT count(*) AS count,min(position) AS first,max(position) AS last FROM workspace_input_delta_items WHERE set_id=?
    `).get(sets[0]!.set_id)).toEqual({ count: 255, first: 0, last: 254 });
    expect(db.query('SELECT batch FROM workspace_input_history').all()).toEqual([{ batch: oldBatch!.batch }]);
    db.exec('DROP TRIGGER stop_second_input_chunk');
    const lease = store.claimCoordinator('retry-chunk');
    store.releaseCoordinator(lease);
    for (const table of ['workspace_input_history', 'workspace_input_steps', 'workspace_input_paths',
      'workspace_input_sources', 'workspace_input_identities']) {
      expect(db.query(`SELECT batch FROM ${table} WHERE batch=? LIMIT 1`).get(oldBatch!.batch)).toBeNull();
    }
    expect(db.query('SELECT set_id FROM workspace_input_delta_sets WHERE complete=0').all()).toEqual([]);
    checkedReadback(project.root, expected);
  } finally { store.close(); }
});

test.each([
  ['wrong preimage', "$.board.realInputs[0].files[0].before", "json_object('path',json_extract(snapshot,'$.board.realInputs[0].files[0].path'),'mode',33188)",
    /Revision real-first.*conflicting (?:real )?preimage/],
  ['discontinuous real chain', '$.board.realInputs[1].previousRev', "'unknown'", /Real revision interrupted-publication does not follow real-first\./],
  ['wrong shared source', '$.board.externalInputs[1].realRevision', "'missing-real'", /missing real revision missing-real/],
  ['wrong recovered disk fingerprint', '$.board.externalInputs[1].recovery.diskReceipts[0].afterFingerprint',
    `'${'0'.repeat(64)}'`, /recovery|receipt|fingerprint/i],
  ['wrong recovered author', '$.board.externalInputs[1].recovery.fragments[0].member',
    "'NotTheOriginalAuthor'", /attribution of fragment original-fragment/i],
] as const)('rejects %s without upgrading or modifying the original file history', (label, path, value, message) => {
  using project = temporaryInputProject();
  seedInputUpgrade(project.root);
  using db = new Database(controlFile(project.root), { strict: true });
  db.run(`UPDATE goals SET snapshot=json_set(snapshot,?,${value})`, [path]);
  if (label === 'wrong recovered author') {
    // The journals agree on the landed output; only the original selection still names its true author.
    db.exec(`UPDATE goals SET snapshot=json_set(snapshot,'$.board.realInputs[1].fragments[0].member','NotTheOriginalAuthor');
      UPDATE workspace_publication_plans SET payload=json_set(payload,'$.recovery.seal.fragments[0].member','NotTheOriginalAuthor')`);
  }
  const damaged = inputGoal(db);
  const store = openWorkspaceStore(project.root);
  try {
    expect(() => store.claimCoordinator('must-not-repair')).toThrow(message);
    expect(inputGoal(db)).toEqual(damaged);
    expect(upgrades(db).some(row => row.state === 'committed')).toBe(false);
  } finally { store.close(); }
});

test.each([false, true])('a pre-handoff mixed recovery needs its original same-goal archive (matching: %s)', matching => {
  using project = temporaryInputProject();
  const expected = seedInputUpgrade(project.root);
  const { board, baseline } = expected;
  const input = expected.externalInputs[1]!;
  delete input.realRevision;
  input.observed = { head: baseline.head, index: null };
  const predecessor = structuredClone(board);
  delete predecessor.realInputs;
  delete predecessor.workspace.realRev;
  if (!matching) predecessor.workspace.goalId = 'foreign-goal-with-similar-files';
  using db = new Database(controlFile(project.root), { strict: true });
  db.transaction(() => {
    db.run('UPDATE goals SET snapshot=?', [JSON.stringify({ board })]);
    db.exec(`CREATE TABLE workspace_legacy_cutover (goal_row_id INTEGER PRIMARY KEY,format INTEGER NOT NULL,snapshot TEXT NOT NULL);
      UPDATE workspace_publication_plans SET payload=json_remove(payload,'$.kind','$.recovery.seal.previousRev');
      UPDATE workspace_receipts SET payload=json_remove(payload,'$.result.paths','$.result.worktreeApplied')`);
    db.run("UPDATE workspace_publication_plans SET payload=json_set(payload,'$.recovery.seal.git',json(?))", [JSON.stringify(input.observed)]);
    db.run('INSERT INTO workspace_legacy_cutover VALUES (1,5,?)', [JSON.stringify({ board: predecessor })]);
  }).immediate();
  const source = inputGoal(db);
  const archive = db.query('SELECT * FROM workspace_legacy_cutover').get();
  const store = openWorkspaceStore(project.root);
  try {
    if (matching) {
      store.releaseCoordinator(store.claimCoordinator('archive-backed-cutover'));
      checkedReadback(project.root, expected);
    } else {
      expect(() => store.claimCoordinator('wrong-archive')).toThrow(/recovery revision.*terminal source journal/i);
      expect(inputGoal(db)).toEqual(source);
    }
    expect(db.query('SELECT * FROM workspace_legacy_cutover').get()).toEqual(archive);
  } finally { store.close(); }
});

test('format 7 refuses a conflicting persisted issuance receipt even when its recovery observation agrees with both trees', () => {
  using project = temporaryInputProject();
  seedInputUpgrade(project.root);
  using db = new Database(controlFile(project.root), { strict: true });
  const original = inputGoal(db);
  db.exec(`UPDATE workspace_publication_plans
    SET payload=json_set(payload,'$.receipts[0].afterIdentity','conflicting-original-identity')
    WHERE batch_id='interrupted-publication'`);
  const journal = db.query('SELECT payload FROM workspace_publication_plans').get();
  const store = openWorkspaceStore(project.root);
  try {
    expect(() => store.claimCoordinator('do-not-rewrite-original')).toThrow(/original issuance (?:evidence|receipt)/i);
    expect(inputGoal(db)).toEqual(original);
    expect(db.query('SELECT payload FROM workspace_publication_plans').get()).toEqual(journal);
    expect(upgrades(db).some(row => row.state === 'committed')).toBe(false);
  } finally { store.close(); }
});

const claimScript = join(import.meta.dir, 'input-upgrade-claim.ts');

async function waitForClaimMarker(out: ReadableStreamDefaultReader<Uint8Array>, marker: string, stderr: Promise<string>) {
  const decoder = new TextDecoder();
  let stdout = '';
  while (!stdout.includes('\n')) {
    const chunk = await out.read();
    if (chunk.done) break;
    stdout += decoder.decode(chunk.value, { stream: true });
  }
  if (stdout.split(/\r?\n/)[0] !== marker) throw new Error(`Claim boundary ${marker} was not reached: ${stdout}\n${await stderr}`);
}

test('another team can start and write while a stopped legacy team upgrades', async () => {
  using project = temporaryInputProject();
  const { root } = project;
  const expected = seedInputUpgrade(root);
  const goalId = expected.board.workspace.goalId;
  const gate = join(root, '.omp', 'release-concurrent-claim');
  using db = new Database(controlFile(root), { strict: true });
  const original = controlGoal(db, goalId);
  const child = Bun.spawn([process.execPath, claimScript, root, 'staged-legacy-team', gate], { stdout: 'pipe', stderr: 'pipe' });
  const error = new Response(child.stderr).text();
  const out = child.stdout.getReader();
  try {
    await waitForClaimMarker(out, 'staged', error);
    const team = openWorkspaceStore(root);
    try {
      team.start('Unrelated running team');
      const lease = team.claimCoordinator('other-coordinator');
      const actor = { ...lease, actorSid: lease.session };
      const bytes = Buffer.from('independent object written during upgrade');
      const object = writeContent(root, bytes);
      team.applyPlan(actor, 'concurrent', { object }, board => {
        board.decisions.push(object);
        return 'recorded';
      });
      expect(controlGoal(db, goalId)).toEqual(original);
      writeFileSync(gate, 'release');
      expect({ code: await child.exited, error: await error }).toEqual({ code: 0, error: '' });
      expect(controlGoal(db, goalId)?.format).toBe(currentGoalFormat);
      expect(team.receipt(actor, 'coordinator', 'concurrent')).toMatchObject({ result: 'recorded' });
      expect(team.view().decisions).toEqual([object]);
      expect(readContent(root, object)).toEqual(bytes);
      const legacy = openWorkspaceStore(root, goalId);
      try {
        expect(legacy.view().workspace).not.toHaveProperty('mode');
        expect(legacy.read((board, source) => externalInputs(source, board))).toEqual(expected.externalInputs);
      } finally { legacy.close(); }
      team.releaseCoordinator(lease);
    } finally { team.close(); }
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    out.releaseLock();
  }
}, 15_000);

for (const scenario of ['competing claim', 'source mutation', 'referenced data mutation', 'missing source object',
  'late in-place object overwrite', 'interrupted process', 'failed lock in the same process'] as const) {
  test(`two processes preserve the migration boundary on ${scenario}`, async () => {
    using project = temporaryInputProject();
    const { root } = project;
    const expected = seedInputUpgrade(root);
    const gate = join(root, '.omp', 'release-staged-claim');
    const retry = scenario === 'failed lock in the same process' ? `${gate}.retry` : '';
    const late = scenario === 'late in-place object overwrite';
    using db = new Database(controlFile(root), { strict: true });
    const original = inputGoal(db);
    const child = Bun.spawn([process.execPath, claimScript, root, 'staged-writer', gate, retry, late ? 'late' : ''], { stdout: 'pipe', stderr: 'pipe' });
    const stderr = new Response(child.stderr).text();
    const out = child.stdout.getReader();
    try {
      await waitForClaimMarker(out, 'staged', stderr);
      expect(inputGoal(db)).toEqual(original);
      expect(upgrades(db)).toMatchObject([{ state: 'preparing', certification: expect.any(String) }]);
      expect(db.query('SELECT batch FROM workspace_input_history WHERE staging=0').all()).toEqual([]);
      const compete = () => Bun.spawnSync([process.execPath, claimScript, root, 'competing-writer']);
      const object = join(root, '.omp', 'conductor', 'objects', expected.files[0]!.after!.object!);
      if (scenario === 'competing claim') {
        const denied = compete();
        expect(denied.exitCode).toBe(1);
        expect(denied.stderr.toString()).toMatch(/another format upgrade may still own/i);
        expect(inputGoal(db)).toEqual(original);
      } else if (scenario === 'source mutation') {
        db.exec("UPDATE goals SET snapshot=json_set(snapshot,'$.board.decisions',json('[\"independent writer\"]'))");
      } else if (scenario === 'referenced data mutation') {
        db.exec("UPDATE workspace_main_revisions SET payload=payload||' ' WHERE revision='shared-last'");
      } else if (scenario === 'missing source object') {
        renameSync(object, `${object}.missing`);
      } else if (retry || late) {
        db.exec('BEGIN IMMEDIATE');
      }
      const expectedSource = inputGoal(db);
      if (scenario === 'interrupted process') child.kill();
      else writeFileSync(gate, 'release');
      let originalBytes: Buffer | undefined;
      if (retry || late) {
        try {
          await waitForClaimMarker(out, retry ? 'locked' : 'acquiring', stderr);
          expect(inputGoal(db)).toEqual(original);
          expect(upgrades(db)).toMatchObject([{ state: 'preparing', certification: expect.any(String) }]);
          assertAuthority(db, 7, expected.board.workspace.runEpoch, 'isolated');
          if (retry) {
            const [old] = upgrades(db);
            expect(existsSync(join(root, '.omp', 'conductor', 'input-history-abandoned', `${old!.batch}.token`))).toBe(true);
          } else {
            originalBytes = readFileSync(object);
            writeFileSync(object, Buffer.alloc(originalBytes.length, 0x58));
            utimesSync(object, 0, 0);
          }
        } finally { db.exec('ROLLBACK'); }
        if (retry) writeFileSync(retry, 'retry in a fresh Worker in the same process');
      }
      const code = await child.exited;
      const diagnostic = await stderr;
      if (scenario === 'competing claim' || retry) {
        expect({ code, diagnostic }).toEqual({ code: 0, diagnostic: '' });
      } else {
        expect(code).not.toBe(0);
        if (scenario === 'source mutation' || scenario === 'referenced data mutation') expect(diagnostic).toMatch(/migration source changed/i);
        if (scenario === 'missing source object') {
          expect(diagnostic).toMatch(/object|immutable|artifact|backup/i);
          renameSync(`${object}.missing`, object);
        }
        if (late) {
          expect(diagnostic).toMatch(/object|immutable|artifact|backup/i);
          writeFileSync(object, originalBytes!);
        }
        expect(inputGoal(db)).toEqual(expectedSource);
        assertAuthority(db, 7, expected.board.workspace.runEpoch, 'isolated');
        const retried = compete();
        expect({ code: retried.exitCode, diagnostic: retried.stderr.toString() }).toEqual({ code: 0, diagnostic: '' });
      }
      assertAuthority(db, currentGoalFormat, expected.board.workspace.runEpoch + 1);
      expect(upgrades(db).filter(row => row.state === 'preparing')).toEqual([]);
      expect(upgrades(db).filter(row => row.state === 'committed')).toHaveLength(1);
      if (scenario === 'source mutation') expect(JSON.parse(inputGoal(db).snapshot).board.decisions).toEqual(['independent writer']);
      checkedReadback(root, expected);
    } finally {
      if (db.inTransaction) db.exec('ROLLBACK');
      if (child.exitCode === null) child.kill();
      await child.exited;
      out.releaseLock();
    }
  }, 20_000);
}
