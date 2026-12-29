import { expect, test } from 'bun:test';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AsyncJobManager } from '@oh-my-pi/pi-coding-agent/async/job-manager';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { ReadTool } from '@oh-my-pi/pi-coding-agent/tools/read';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { git } from '../src/baseline/baseline-git.ts';
import { advanceBranch, insertRevision, prepareRevision, revisionChanges, revisionTree } from '../src/workspace/branch-state.ts';
import { fragmentHistory, ledger, readLedger, recoverGroup, type OperationJob, type OperationResult } from '../src/workspace/checkpoints.ts';
import { collaborationBoard, saveCollaboration } from '../src/collaboration/collaboration.ts';
import { contributionObjects, describeDelta, overlayTree, type Fragment } from '../src/collaboration/contribution-replay.ts';
import { acquireBranchFence, beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { mainlineSteps, reconcileRealInputs } from '../src/publication/external-input.ts';
import { assertWriteObservation, beginReadObservation, recordReadObservation } from '../src/workspace/observations.ts';
import { branchWakeVersion } from '../src/workspace/operation-queue.ts';
import { bindAttempt, closeAttempt, createPlanGroup, executions, startAttempt, type SharedAssignment } from '../src/planning/plan.ts';
import { publishContribution, type Publication } from '../src/publication/publication.ts';
import { NativeJobAudit } from '../src/host/jobs.ts';
import { consumerWake } from '../src/host/wakes.ts';
import { currentSyncConflicts, syncConsumers, syncGroup, syncStatus } from '../src/collaboration/sync.ts';
import { mountWorkspace, WorkspaceTransportError, type Workspace, type WorkspaceCheckpoint } from '../src/workspace/workspace.ts';
import { appendExternalInput, externalRealInputPathPage, realInputCount } from '../src/storage/input-history.ts';
import { advanceVersionRefs, readVersionRefs, realVersionId } from '../src/storage/version-refs.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { beginExecution } from './execution-fixture.ts';

const live = test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1');
function content(cwd: string, path: string) {
  const fd = openSync(join(cwd, path), 'r');
  try { return readFileSync(fd, 'utf8'); }
  finally { closeSync(fd); }
}
const x = 'src/x.txt', moved = 'vendor/x.txt';
const initial = 'decision: 0\nkeep this distinct middle line\nother: a\n';
const update = (n: number) => initial.replace('0', String(n));
const original = 'initial\n';

function versionPins(store: WorkspaceStore, purpose: string) {
  return store.read((board, db) => db.query<{ revision: string }, [string, string]>(
    'SELECT revision FROM workspace_version_pins WHERE goal_id=? AND purpose=? ORDER BY revision')
    .all(board.workspace!.goalId, purpose).map(row => row.revision));
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-sync-'));
  let store: WorkspaceStore | undefined;
  let workspace: Workspace | undefined;
  async function close(resumed?: Workspace) {
    try {
      await resumed?.close();
      await workspace?.close();
    } finally { store?.close(); }
    rmSync(root, { recursive: true, force: true });
  }
  try {
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'vendor'));
    writeFileSync(join(root, x), initial);
    writeFileSync(join(root, 'vendor/.keep'), '');
    writeFileSync(join(root, 'batch.txt'), original);
    writeFileSync(join(root, 'rest.txt'), original);
    git(root, ['init', '-b', 'fixture']).check();
    git(root, ['add', '--', '.']).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture']).check();
    const baseline = prepareBaseline(root);
    const control = store = openWorkspaceStore(root, process.env.OMP_CONDUCTOR_TEST_MODE === 'local' ? 'local' : 'isolated');
    control.start('Consumer sync fixture');
    const lease = control.claimCoordinator('sync-fixture');
    control.setBaseline(baseline, lease);
    const provider = workspace = await mountWorkspace(baseline, lease.runEpoch);
    control.mutate(board => {
      board.workspace!.coordinatorMember = 'SyncLead';
      createPlanGroup(board, 'source', { memberNames: ['PublishSource'] });
      createPlanGroup(board, 'consumer', { memberNames: ['ConsumeSource', 'EditRemainder'] });
      createPlanGroup(board, 'other', { memberNames: ['PublishOther'] });
      createPlanGroup(board, 'offline');
    }, lease);
    const views = new Map<string, { cwd: string; rootIdentity: string }>();
    for (const groupId of ['source', 'consumer', 'other']) views.set(groupId, await recoverGroup(control, provider, groupId));
    const [source, a, b, other] = control.mutate(board => ['PublishSource', 'ConsumeSource', 'EditRemainder', 'PublishOther'].map(name => {
      const claim = beginExecution(board, { name, parentSid: lease.session });
      const { cwd, rootIdentity } = views.get(claim.group)!;
      return bindAttempt(board, startAttempt(board, claim, cwd, rootIdentity), `sync-expert-${name}`);
    }), lease);
    let sequence = 0;
    async function save(attempt: SharedAssignment, path: string, bytes: string | Buffer) {
      const call = `save-${++sequence}`;
      await beginOperation(control, provider, attempt, call, [path]);
      writeFileSync(join(attempt.cwd!, path), bytes);
      return (await endOperation(control, provider, attempt, call, true)).changes[0]!;
    }
    // Seed just the shared virtual boundary from a verified source checkpoint.
    async function publish(...fragments: Fragment[]) {
      const fence = await acquireBranchFence(control, provider, 'source', { lease });
      try {
        const next = `published-${++sequence}`;
        ledger(control, 'source', tx => {
          const point = fence.checkpoint!;
          const refs = readVersionRefs(tx.db, tx.board);
          const parent = refs.shared.revision;
          const before = revisionTree(tx.db, baseline, parent, tx.key.goalId);
          insertRevision(tx.db, prepareRevision(baseline, next, overlayTree(baseline.entries, point.changes, before),
            { goalId: tx.key.goalId, parent, before, source: { kind: 'publication', id: next } }));
          const batch: Publication = { batchId: next, publishedRev: next, previousRev: parent, sourceGroup: 'source',
            paths: fragments.flatMap(fragment => fragment.files.map(file => file.path)), attemptIds: [source!.attemptId],
            treeRef: next, fragments, files: fragments.flatMap(fragment => fragment.files), diskReceipts: [] };
          (tx.board.publications ??= []).push(batch);
          advanceVersionRefs(tx.db, tx.board, refs, { shared: next });
          advanceBranch(tx, next, point, [], []);
        }, lease);
        return next;
      } finally { fence.release(); }
    }
    function handoff(attempt: SharedAssignment, fragments: Fragment[]) {
      const now = control.view().workspace!;
      const intent = {
        kind: 'contribution' as const, goalId: now.goalId, runEpoch: now.runEpoch, actorSid: attempt.sid!, attemptId: attempt.attemptId,
        authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity!,
        opKey: `real-source-publication-${++sequence}`, expectedRevision: now.goalRev,
      };
      return (summary = 'Publish the selected result.') => publishContribution(control, provider, attempt, intent,
        { outcome: 'ready', summary, evidence: ['verified fixture'], changeIds: fragments.map(fragment => fragment.id) });
    }
    return { root, baseline, store: control, lease, workspace: provider, source: source!, a: a!, b: b!, other: other!,
      save, publish, handoff, land: (attempt: SharedAssignment, fragments: Fragment[]) => handoff(attempt, fragments)(), close,
      drafts: (group = 'consumer') => ledger(control, group, tx => fragmentHistory(tx), lease) };
  } catch (error) {
    try { await close(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'Mount fixture setup and cleanup both failed.'); }
    throw error;
  }
}

live('handoff lands only the selected bytes and advances an actual consumer mount', async () => {
  const f = await fixture();
  try {
    const { root, store, workspace, source, a, save, drafts, land } = f;
    const released = await save(source, x, update(1));
    await save(source, 'batch.txt', 'source private draft\n');
    const own = await save(a, 'rest.txt', 'consumer private draft\n');
    const receipt = await land(source, [released]);
    expect(receipt).toMatchObject({ state: 'succeeded' });
    await syncConsumers(store, workspace, { lease: f.lease });
    expect(content(root, x)).toBe(update(1));
    expect(content(root, 'batch.txt')).toBe(original);
    expect(content(a.cwd!, x)).toBe(update(1));
    expect(content(a.cwd!, 'batch.txt')).toBe(original);
    expect(content(a.cwd!, 'rest.txt')).toBe('consumer private draft\n');
    expect(drafts().map(fragment => fragment.id)).toEqual([own.id]);
  } finally { await f.close(); }
}, 10_000);

live('a lost reply after the native switch settles the original handoff and installed checkpoint', async () => {
  const f = await fixture();
  try {
    const { root, store, workspace, lease, source, a, other, save, handoff, drafts } = f;
    const own = await save(a, 'rest.txt', 'private during a lost reply\n');
    const before = (await workspace.status()).views[a.group]!;
    const submit = handoff(source, [await save(source, x, update(1))]);
    const switchView = workspace.switchView!.bind(workspace);
    let installed: WorkspaceCheckpoint | undefined;
    workspace.switchView = async (...args) => {
      const point = await switchView(...args);
      if (args[0] === a.group && !installed) {
        installed = point;
        throw new WorkspaceTransportError('Fixture lost the response after the native switch.');
      }
      return point;
    };
    try {
      const receipt = await submit();
      expect(receipt).toMatchObject({ state: 'succeeded', result: { disposition: 'published' } });
      const head = store.view().workspace!.head;
      if (!installed) throw new Error('The fixture did not lose a native switch response.');
      const { id, seq } = installed;
      expect(seq).toBeGreaterThan(before.seq);
      expect(syncStatus(store, a.group)).toMatchObject({ status: 'current', head, appliedRev: head });
      expect(syncStatus(store, other.group)).toMatchObject({ status: 'current', head });
      const different = await submit('A different payload at the same key.').catch((error: unknown) => error);
      expect(different).toMatchObject({ message: expect.stringContaining('KEY_REUSED') });
      await syncConsumers(store, workspace, { lease });
      expect((await workspace.status()).views[a.group]).toMatchObject({ seq, generation: before.generation });
      store.read((board, db) => {
        const { group, state } = readLedger(board, db, a.group)!;
        expect(group).toMatchObject({ head, syncedRev: head, mountGeneration: before.generation });
        expect(state.checkpoint).toMatchObject({ id, seq, head });
      });
      for (const cwd of [root, a.cwd!, other.cwd!]) expect(content(cwd, x)).toBe(update(1));
      expect(content(a.cwd!, 'rest.txt')).toBe('private during a lost reply\n');
      expect(content(root, 'rest.txt')).toBe(original);
      expect(drafts().map(fragment => fragment.id)).toEqual([own.id]);

      const noticePaths = () => store.read((board, db) =>
        externalRealInputPathPage(db, board, { ordinal: 0, position: -1 }, realInputCount(board), 128).map(row => row.path));
      expect(noticePaths()).toEqual([]);
      writeFileSync(join(root, x), update(3));
      expect(await submit()).toEqual(receipt);
      expect(content(root, x)).toBe(update(3));
      await reconcileRealInputs(store, { lease, paths: [x] });
      await syncConsumers(store, workspace, { lease });
      expect(noticePaths()).toEqual([x]);
      expect(content(a.cwd!, x)).toBe(update(3));
      expect(content(other.cwd!, x)).toBe(update(3));
    } finally { workspace.switchView = switchView; }
  } finally { await f.close(); }
}, 10_000);

live('unavailable confirmation leaves the old durable root and cannot be adopted on reopen', async () => {
  const f = await fixture();
  let reopened: Workspace | undefined;
  try {
    const { root, baseline, store, workspace, lease, a, other } = f;
    const before = syncStatus(store, a.group);
    writeFileSync(join(root, x), update(7));
    await reconcileRealInputs(store, { lease, paths: [x] });
    const target = store.view().workspace!.head;
    const switchView = workspace.switchView!.bind(workspace);
    const capture = workspace.capture.bind(workspace);
    let effect: WorkspaceCheckpoint | undefined;
    workspace.switchView = async (...args) => {
      const point = await switchView(...args);
      if (args[0] === a.group) effect = point;
      return point;
    };
    workspace.capture = async group => {
      if (group === a.group && effect) throw new WorkspaceTransportError('Fixture interrupted the installed-image confirmation.');
      return capture(group);
    };
    try {
      await syncConsumers(store, workspace, { lease });
      expect(effect).toBeDefined();
      expect(content(a.cwd!, x)).toBe(update(7));
      expect(syncStatus(store, a.group)).toMatchObject({ status: 'pending', appliedRev: before.appliedRev, head: before.head, targetRev: target });
      expect(syncStatus(store, other.group)).toMatchObject({ status: 'current', appliedRev: target });
      expect(content(other.cwd!, x)).toBe(update(7));
    } finally {
      workspace.capture = capture;
      workspace.switchView = switchView;
    }
    const unconfirmed = await recoverGroup(store, workspace, a.group).catch((error: unknown) => error);
    expect(unconfirmed).toMatchObject({ code: 'WORKSPACE_BUSY' });
    expect((await workspace.status()).views[a.group]!.seq).toBe(effect!.seq);
    store.mutate(board => {
      for (const execution of executions(board)) if (execution.active) closeAttempt(board, execution.active, 'interrupt', 'Fixture stopped.');
    }, lease);
    await workspace.close();
    store.releaseCoordinator(lease);
    const next = store.claimCoordinator('after-interrupted-confirmation');
    reopened = await mountWorkspace(baseline, next.runEpoch);
    const stopped = await recoverGroup(store, reopened, a.group).catch((error: unknown) => error);
    expect(stopped).toMatchObject({ code: 'UNCONFIRMED_TAIL' });
    expect(syncStatus(store, a.group, next)).toMatchObject({ status: 'pending', appliedRev: before.appliedRev, head: before.head });
    const unaffected = await recoverGroup(store, reopened, other.group);
    expect(content(unaffected.cwd, x)).toBe(update(7));
  } finally { await f.close(reopened); }
}, 15_000);

live('real input supersedes only overlapping private text and composes with virtual sharing', async () => {
  const f = await fixture();
  try {
    const { root, baseline, store, lease, workspace, source, a, b, other, save, publish, drafts } = f;
    const reader = new ReadTool({ cwd: b.cwd!, settings: Settings.isolated(), hasUI: false,
      getSessionFile: () => null, getSessionSpawns: () => '*' });
    const read = await beginReadObservation(store, workspace, b, 'pre-external-read', 'read', { path: x }, [x]);
    await recordReadObservation(store, workspace, b, read, await reader.execute('pre-external-read', { path: x }));
    const user = initial.replace('other: a', 'other: user');
    const combined = user.replace('decision: 0', 'decision: 1');
    const own = await save(a, x, initial.replace('other: a', 'other: consumer'));
    const unrelated = await save(other, 'rest.txt', 'independent private draft\n');
    const shared = await save(source, x, update(1));
    await publish(shared);
    writeFileSync(join(root, x), user);
    await reconcileRealInputs(store, { lease, paths: [x] });
    const [team, external] = store.read((board, db) => mainlineSteps(db, board, baseline.tree, board.workspace!.head!));
    if (!team || !('batchId' in team) || !external || 'batchId' in external) throw new Error('Expected virtual and real lineage.');
    expect(team.fragments.map(fragment => fragment.attemptId)).toEqual([source.attemptId]);
    expect(content(root, x)).toBe(user);
    await syncConsumers(store, workspace, { lease });
    expect(content(a.cwd!, x)).toBe(combined);
    expect(content(other.cwd!, x)).toBe(combined);
    expect(drafts('other').map(fragment => fragment.id)).toEqual([unrelated.id]);
    expect(drafts(a.group).some(fragment => fragment.id === own.id)).toBe(false);
    expect(syncStatus(store, a.group)).toMatchObject({ status: 'current', head: external.revision });
    const stale = await assertWriteObservation(store, workspace, b, 'edit',
      { path: x, old_string: 'other: a', new_string: 'other: stale' }, [x], 'replace').catch((error: unknown) => error);
    expect(stale).toMatchObject({ code: 'STALE_WRITE' });
  } finally { await f.close(); }
}, 10_000);

live('an external change reaches paused and unmounted branches without consumption relationships', async () => {
  const f = await fixture();
  try {
    const { root, store, workspace, lease, source, other } = f;
    store.mutate(board => { board.groups!.find(group => group.groupId === other.group)!.state = 'paused'; }, lease);
    writeFileSync(join(root, x), update(5));
    await reconcileRealInputs(store, { lease, paths: [x] });
    const head = store.view().workspace!.head!;
    expect(consumerWake(store, lease)?.key).toContain(`"${other.group}"`);
    await syncConsumers(store, workspace, { lease });
    expect(syncStatus(store, 'offline')).toMatchObject({ status: 'current', head });
    expect(syncStatus(store, other.group)).toMatchObject({ status: 'current', head });
    const offline = await recoverGroup(store, workspace, 'offline', { progress(stage) {
      if (stage === 'reserved') expect(versionPins(store, 'mount-restore')).toEqual([head]);
    } });
    expect(versionPins(store, 'mount-restore')).toEqual([]);
    for (const cwd of [source.cwd!, other.cwd!, offline.cwd]) expect(content(cwd, x)).toBe(update(5));
  } finally { await f.close(); }
}, 10_000);

live('a rejected team edit leaves range evidence without blocking a disjoint sync', async () => {
  const f = await fixture();
  try {
    const { store, workspace, source, a, b, save, publish } = f;
    const reader = new ReadTool({ cwd: b.cwd!, settings: Settings.isolated(), hasUI: false,
      getSessionFile: () => null, getSessionSpawns: () => '*' });
    async function read(call: string) {
      const observation = await beginReadObservation(store, workspace, b, call, 'read', { path: x }, [x]);
      await recordReadObservation(store, workspace, b, observation, await reader.execute(call, { path: x }));
    }
    await read('before-local-save');
    await save(a, x, update(2));
    const error = await assertWriteObservation(store, workspace, b, 'edit',
      { path: x, old_string: 'decision: 0', new_string: 'decision: 3' }, [x], 'replace').catch((error: unknown) => error);
    expect(error).toMatchObject({ code: 'STALE_WRITE' });
    const [rejected] = saveCollaboration(store, b, 'overlapping-stale-save', error);
    expect(rejected).toMatchObject({ kind: 'stale-write', contributors: [{ attemptId: a.attemptId }] });

    const prefix = 'Published heading.\n';
    const target = await publish(await save(source, x, prefix + initial));
    expect(await syncGroup(store, workspace, 'consumer')).toMatchObject({ status: 'synced', head: target });
    expect(content(b.cwd!, x)).toBe(prefix + update(2));
    await read('rebased-read');
    expect(collaborationBoard(store, { attempt: b, view: 'conflicts' }).items.map(item => item.kind)).toEqual(['stale-write']);
  } finally { await f.close(); }
}, 10_000);

live('an in-flight operation delays only its own consumer, and a later conflict preserves the old batch', async () => {
  const f = await fixture();
  try {
    const { root, store, workspace, lease, source, a, other, save, publish, drafts } = f;
    const own = await save(other, 'rest.txt', 'unrelated draft\n');
    const first = await save(source, x, update(1));
    const second = await save(source, 'batch.txt', 'published together\n');
    await beginOperation(store, workspace, a, 'in-flight', [x]);
    writeFileSync(join(a.cwd!, x), update(2));
    const published = await publish(first, second);
    await syncConsumers(store, workspace, { lease, waitForSafePoint: false });
    expect(syncStatus(store, 'consumer')).toMatchObject({ status: 'pending', targetRev: published, reason: 'BUSY', wakeOn: { type: 'branch-available' } });
    expect(syncStatus(store, 'other')).toMatchObject({ status: 'current', head: published });
    expect(syncStatus(store, 'offline')).toMatchObject({ status: 'current', head: published });
    expect(content(other.cwd!, x)).toBe(update(1));
    expect(content(other.cwd!, 'rest.txt')).toBe('unrelated draft\n');
    expect(drafts('other').map(fragment => fragment.id)).toEqual([own.id]);
    expect(content(a.cwd!, 'batch.txt')).toBe(original);
    await endOperation(store, workspace, a, 'in-flight', true);
    const previous = store.read((board, db) => readLedger(board, db, 'consumer')!.group);
    await syncConsumers(store, workspace, { lease });
    const partial = syncStatus(store, 'consumer');
    expect(partial).toMatchObject({ status: 'conflict', targetRev: published, head: previous.syncedRev });
    expect(partial.appliedRev).not.toBe(published);
    store.read((board, db) => {
      const tx = readLedger(board, db, 'consumer')!;
      expect(tx.group).toMatchObject({ head: partial.appliedRev, syncedRev: previous.syncedRev, view: previous.view });
      expect(tx.group.workRev).toBeGreaterThan(previous.workRev);
      expect(tx.state.realThrough).toBe(published);
      expect(tx.state.checkpoint).toMatchObject({ head: partial.appliedRev, generation: previous.mountGeneration, workRev: tx.group.workRev });
      expect(revisionChanges(db, f.baseline, previous.head, partial.appliedRev, tx.key.goalId).map(change => change.path))
        .toEqual(['batch.txt']);
      expect(revisionChanges(db, f.baseline, partial.appliedRev, published, tx.key.goalId).map(change => change.path))
        .toEqual([x]);
    });
    expect(content(a.cwd!, 'batch.txt')).toBe('published together\n');
    expect(content(a.cwd!, x)).toBe(update(2));
    const latest = await publish(await save(source, 'batch.txt', 'newer source batch\n'));
    await syncConsumers(store, workspace, { lease });
    expect(syncStatus(store, 'other')).toMatchObject({ status: 'current', head: latest });
    expect(content(root, 'batch.txt')).toBe(original);
    expect(content(a.cwd!, 'batch.txt')).toBe('newer source batch\n');

    writeFileSync(join(root, 'user.txt'), 'independent real input\n');
    await reconcileRealInputs(store, { lease, paths: ['user.txt'] });
    await syncConsumers(store, workspace, { lease });
    expect(content(a.cwd!, 'user.txt')).toBe('independent real input\n');
    expect(content(a.cwd!, x)).toBe(update(2));
    expect(syncStatus(store, 'consumer')).toMatchObject({ status: 'conflict', targetRev: store.view().workspace!.head });
  } finally { await f.close(); }
}, 10_000);

live('a pending binary conflict preserves installed path provenance and a later draft', async () => {
  const f = await fixture();
  try {
    const { root, store, workspace, lease, a, b, other, save, drafts } = f;
    const path = 'batch.txt';
    const installed = 'initial: 1\n', edited = 'initial: 2\n';
    const privateBytes = Buffer.from([0, 1, 0xfe]);
    const realBytes = Buffer.from([0, 2, 0xfd]);
    const own = await save(a, x, privateBytes);
    async function read(attempt: SharedAssignment, call: string) {
      const reader = new ReadTool({ cwd: attempt.cwd!, settings: Settings.isolated(), hasUI: false,
        getSessionFile: () => null, getSessionSpawns: () => '*' });
      const observation = await beginReadObservation(store, workspace, attempt, call, 'read', { path }, [path]);
      await recordReadObservation(store, workspace, attempt, observation, await reader.execute(call, { path }));
    }
    await read(b, 'read-before-partial-sync');
    const start = syncStatus(store, a.group);
    writeFileSync(join(root, x), realBytes);
    writeFileSync(join(root, path), installed);
    await reconcileRealInputs(store, { lease, paths: [x, path] });
    const first = store.view().workspace!.head!;
    await syncConsumers(store, workspace, { lease });
    expect(syncStatus(store, other.group)).toMatchObject({ status: 'current', head: first });
    expect(readFileSync(join(other.cwd!, x))).toEqual(realBytes);
    expect(syncStatus(store, a.group)).toMatchObject({ status: 'conflict', targetRev: first });
    expect(content(a.cwd!, path)).toBe(installed);

    const stale = await assertWriteObservation(store, workspace, b, 'write', { path, content: original }, [path])
      .catch((error: unknown) => error);
    expect(stale).toMatchObject({ code: 'STALE_WRITE' });
    expect(saveCollaboration(store, b, 'overwrite-before-partial-sync', stale)).toMatchObject([{
      kind: 'stale-write', paths: [path], conflict: { external: true, externalRevisions: [first], contributors: [] },
    }]);
    await read(a, 'read-after-partial-sync');
    await assertWriteObservation(store, workspace, a, 'write', { path, content: edited }, [path]);
    const fresh = await save(a, path, edited);

    writeFileSync(join(root, 'rest.txt'), 'later independent real input\n');
    await reconcileRealInputs(store, { lease, paths: ['rest.txt'] });
    const latest = store.view().workspace!.head!;
    await syncConsumers(store, workspace, { lease });
    const pending = syncStatus(store, a.group);
    expect(pending).toMatchObject({ status: 'conflict', head: start.head, targetRev: latest,
      conflicts: [{ kind: 'binary', paths: [x], external: true, externalRevisions: [first],
        contributors: [{ side: 'ours', groupId: a.group, attemptId: a.attemptId, changeId: own.id, paths: [x] }] }] });
    expect(pending.appliedRev).not.toBe(latest);
    expect(readFileSync(join(a.cwd!, x))).toEqual(privateBytes);
    expect(content(a.cwd!, path)).toBe(edited);
    expect(content(a.cwd!, 'rest.txt')).toBe('later independent real input\n');
    expect(readFileSync(join(root, x))).toEqual(realBytes);
    expect(content(root, path)).toBe(installed);
    expect(content(other.cwd!, path)).toBe(installed);
    expect(drafts().map(fragment => [fragment.id, fragment.attemptId]))
      .toEqual([[own.id, a.attemptId], [fresh.id, a.attemptId]]);
    store.read((board, db) => {
      const { group, state } = readLedger(board, db, a.group)!;
      expect(group).toMatchObject({ head: pending.appliedRev, syncedRev: start.head });
      expect(state.checkpoint).toMatchObject({ head: pending.appliedRev });
      expect(state.realThrough).toBeUndefined();
    });
    const confirmed = (await workspace.status()).views[a.group]!;
    await syncConsumers(store, workspace, { lease });
    expect(syncStatus(store, a.group)).toMatchObject({ status: 'conflict', appliedRev: pending.appliedRev });
    expect((await workspace.status()).views[a.group]!.seq).toBe(confirmed.seq);
    expect(content(a.cwd!, path)).toBe(edited);
    expect(syncStatus(store, other.group)).toMatchObject({ status: 'current', head: latest });
  } finally { await f.close(); }
}, 10_000);

live.each([true, false])('separate conflicts preserve newer drafts (new independent file: %s)', async withIndependentFile => {
  const f = await fixture();
  try {
    const { root, store, workspace, lease, a, b, other, save, drafts } = f;
    const y = 'batch.txt', restored = 'rest.txt', z = 'independent.txt';
    const inputZ = 'independent input after both conflicts\n';
    const privateRestored = 'initial 2\n', publicRestored = 'initial 3\n';
    const privateX = Buffer.from([0, 1, 0xfe]), privateY = Buffer.from([0, 3, 0xfc]);
    const publicX = Buffer.from([0, 2, 0xfd]), publicY = Buffer.from([0, 4, 0xfb]);
    const left = await save(a, x, privateX);
    const right = await save(b, y, privateY);
    const before = syncStatus(store, a.group);
    writeFileSync(join(root, x), publicX);
    await reconcileRealInputs(store, { lease, paths: [x] });
    const first = store.view().workspace!.head!;
    writeFileSync(join(root, y), publicY);
    await reconcileRealInputs(store, { lease, paths: [y] });
    const second = store.view().workspace!.head!;
    let previous = second;
    for (const bytes of ['initial 1\n', original]) {
      writeFileSync(join(root, restored), bytes);
      await reconcileRealInputs(store, { lease, paths: [restored] });
      const head = store.view().workspace!.head!;
      expect(head).not.toBe(previous);
      previous = head;
    }
    if (withIndependentFile) {
      writeFileSync(join(root, z), inputZ);
      await reconcileRealInputs(store, { lease, paths: [z] });
    }
    const latest = store.view().workspace!.head!;

    await syncConsumers(store, workspace, { lease });
    expect(syncStatus(store, other.group)).toMatchObject({ status: 'current', head: latest });
    if (withIndependentFile) {
      expect(content(a.cwd!, z)).toBe(inputZ);
      expect(content(other.cwd!, z)).toBe(inputZ);
    }
    for (const [path, local, shared] of [[x, privateX, publicX], [y, privateY, publicY]] as const) {
      expect(readFileSync(join(a.cwd!, path))).toEqual(local);
      expect(readFileSync(join(other.cwd!, path))).toEqual(shared);
      expect(readFileSync(join(root, path))).toEqual(shared);
    }
    const pending = syncStatus(store, a.group);
    expect(pending).toMatchObject({ status: 'conflict', head: before.head, targetRev: latest });
    expect(pending.appliedRev).not.toBe(latest);
    expect(pending.conflicts?.flatMap(conflict => conflict.paths).sort()).toEqual([y, x]);
    for (const [path, revision, draft] of [[x, first, left], [y, second, right]] as const) {
      expect(pending.conflicts?.find(conflict => conflict.paths.includes(path))).toMatchObject({
        paths: [path], kind: 'binary', external: true, externalRevisions: [revision],
        contributors: [{ side: 'ours', attemptId: draft.attemptId, changeId: draft.id }],
      });
    }
    expect(drafts().map(fragment => fragment.id)).toEqual([left.id, right.id]);
    expect(content(a.cwd!, restored)).toBe(original);
    const fresh = await save(a, restored, privateRestored);

    await syncConsumers(store, workspace, { lease });
    const retried = syncStatus(store, a.group);
    expect(retried).toMatchObject({ status: 'conflict', targetRev: latest });
    expect(retried.conflicts?.flatMap(conflict => conflict.paths).sort()).toEqual([y, x]);
    expect(content(a.cwd!, restored)).toBe(privateRestored);
    expect(content(root, restored)).toBe(original);
    expect(content(other.cwd!, restored)).toBe(original);
    expect(drafts().map(fragment => fragment.id)).toEqual([left.id, right.id, fresh.id]);

    writeFileSync(join(root, restored), publicRestored);
    await reconcileRealInputs(store, { lease, paths: [restored] });
    const newer = store.view().workspace!.head!;
    expect(newer).not.toBe(latest);
    await syncConsumers(store, workspace, { lease });
    const caught = syncStatus(store, a.group);
    expect(caught).toMatchObject({ status: 'conflict', targetRev: newer });
    expect(caught.conflicts?.flatMap(conflict => conflict.paths).sort()).toEqual([y, x]);
    expect(content(a.cwd!, restored)).toBe(publicRestored);
    expect(content(other.cwd!, restored)).toBe(publicRestored);
    expect(drafts().map(fragment => fragment.id)).toEqual([left.id, right.id]);
  } finally { await f.close(); }
}, 15_000);

live('a migrated comparison base does not masquerade as a user overwrite', async () => {
  const f = await fixture();
  try {
    const { root, baseline, store, workspace, lease, a, save, drafts } = f;
    const own = await save(a, x, update(2));
    writeFileSync(join(root, x), update(1));
    const bytes = readFileSync(join(root, x));
    const objects = contributionObjects(root);
    const before = own.files[0]!.before!;
    const after = { ...before, object: objects.write(bytes), size: bytes.length };
    const revision = 'format-cutover';
    store.mutate((board, db) => {
      const refs = readVersionRefs(db, board);
      const parent = refs.shared.revision;
      const input = revisionTree(db, baseline, parent, refs.goalId);
      const target = overlayTree(baseline.entries, [after], input);
      insertRevision(db, prepareRevision(baseline, revision, target,
        { goalId: refs.goalId, parent, before: input, source: { kind: 'cutover', id: revision } }));
      appendExternalInput(db, board, { previousRev: parent, revision, cutover: true, identities: {},
        files: [describeDelta({ path: x, before, after }, objects)] });
      advanceVersionRefs(db, board, refs, { shared: revision });
    }, lease);

    const result = await syncGroup(store, workspace, a.group, { lease });
    expect(result).toMatchObject({ status: 'conflict', targetRev: revision,
      conflicts: [{ kind: 'overlap', paths: [x], contributors: [{ attemptId: a.attemptId }] }] });
    expect(result.conflicts?.[0]?.external).toBeUndefined();
    expect(content(a.cwd!, x)).toBe(update(2));
    expect(content(root, x)).toBe(update(1));
    expect(drafts().map(fragment => fragment.id)).toEqual([own.id]);
    const liveConflicts = () => store.read((board, db) => currentSyncConflicts(readLedger(board, db, a.group)!));
    expect(liveConflicts()).toMatchObject([{ paths: [x], targetRev: revision, workRev: result.workRev }]);
    await save(a, 'rest.txt', 'new working checkpoint\n');
    expect(liveConflicts()).toEqual([]);
    expect(collaborationBoard(store, { attempt: a, view: 'conflicts' }).items).toMatchObject([
      { conflict: { paths: [x], targetRev: revision, workRev: result.workRev } },
    ]);
  } finally { await f.close(); }
}, 10_000);

live('a late branch never resurrects a user-superseded draft after the real file is reverted', async () => {
  const f = await fixture();
  try {
    const { root, baseline, store, workspace, lease, a, save, drafts } = f;
    const own = await save(a, x, update(4).replace('other: a', 'other: private'));
    const starting = store.read((board, db) => readVersionRefs(db, board));
    writeFileSync(join(root, x), update(8));
    await reconcileRealInputs(store, { lease, paths: [x] });
    const intermediate = store.read((board, db) => readVersionRefs(db, board));
    writeFileSync(join(root, x), initial);
    await reconcileRealInputs(store, { lease, paths: [x] });
    const reverted = store.read((board, db) => readVersionRefs(db, board));
    expect(reverted.real.seq).toBe(starting.real.seq + 2);
    expect(reverted.shared.seq).toBe(starting.shared.seq + 2);
    expect(reverted.real.revision).not.toBe(starting.real.revision);
    expect(reverted.shared.revision).not.toBe(starting.shared.revision);
    store.read((_, db) => {
      const first = revisionTree(db, baseline, realVersionId(baseline.tree, intermediate.real.revision), starting.goalId);
      expect(contributionObjects(root).read(first.get(x)!).toString()).toBe(update(8));
    });

    await syncConsumers(store, workspace, { lease });
    expect(content(a.cwd!, x)).toBe(initial.replace('other: a', 'other: private'));
    expect(drafts().map(fragment => [fragment.id, fragment.attemptId])).toEqual([[own.id, a.attemptId]]);
    const disposition = ledger(store, a.group, tx => tx.db.query<{ disposition: string }, [string, string, string]>(
      'SELECT disposition FROM workspace_proof_fragment_transitions WHERE goal_id=? AND group_id=? AND change_id=? ORDER BY position DESC LIMIT 1',
    ).get(tx.key.goalId, a.group, own.id)?.disposition, lease);
    expect(disposition).toBe('partially-superseded');
  } finally { await f.close(); }
}, 10_000);

live('the safe point carries an unrelated late save without repeating or dropping it', async () => {
  const f = await fixture();
  try {
    const { store, workspace, source, a, b, save, publish, drafts } = f;
    const target = await publish(await save(source, x, update(1)));
    await beginOperation(store, workspace, b, 'late-unrelated', ['rest.txt']);
    writeFileSync(join(b.cwd!, 'rest.txt'), 'late unrelated save\n');
    const catchingUp = syncGroup(store, workspace, 'consumer');
    const saved = await endOperation(store, workspace, b, 'late-unrelated', true);
    expect(await catchingUp).toMatchObject({ status: 'synced', head: target });
    expect(content(a.cwd!, x)).toBe(update(1));
    expect(content(a.cwd!, 'rest.txt')).toBe('late unrelated save\n');
    expect(drafts().map(fragment => [fragment.id, fragment.attemptId])).toEqual([[saved.changes[0]!.id, b.attemptId]]);
  } finally { await f.close(); }
}, 10_000);

live('a newer unrelated input racing a native switch cannot confirm a stale group reference', async () => {
  const f = await fixture();
  try {
    const { root, store, workspace, lease, source, a, other, save, publish, drafts } = f;
    const own = await save(a, 'rest.txt', 'private across the switch race\n');
    const published = await publish(await save(source, x, update(1)));
    const before = store.read((board, db) => readLedger(board, db, a.group)!.group);
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const switchView = workspace.switchView!.bind(workspace);
    let intercepted = false;
    workspace.switchView = async (...args) => {
      const point = await switchView(...args);
      if (!intercepted && args[0] === a.group) {
        intercepted = true;
        reached.resolve();
        await resume.promise;
      }
      return point;
    };
    const expectedPins = [before.head, published].sort();
    const catchingUp = syncGroup(store, workspace, a.group, { lease });
    try {
      await Promise.race([reached.promise, catchingUp.then(() => { throw new Error('Expected the native switch to be paused.'); })]);
      expect(versionPins(store, 'group-sync')).toEqual(expectedPins);
      expect(store.read((board, db) => readLedger(board, db, a.group)!.group)).toEqual(before);
      writeFileSync(join(root, 'batch.txt'), 'new real input during switch\n');
      await reconcileRealInputs(store, { lease, paths: ['batch.txt'] });
      expect(versionPins(store, 'group-sync')).toEqual(expectedPins);
      await syncConsumers(store, workspace, { lease, groups: new Set([other.group]) });
      expect(content(other.cwd!, x)).toBe(update(1));
      expect(content(other.cwd!, 'batch.txt')).toBe('new real input during switch\n');
      const latest = store.view().workspace!.head;
      expect(syncStatus(store, other.group)).toMatchObject({ status: 'current', head: latest });
      expect(syncStatus(store, a.group)).toMatchObject({ status: 'pending', appliedRev: before.head, targetRev: latest });
      expect(content(a.cwd!, 'batch.txt')).toBe(original);
    } finally {
      resume.resolve();
      await catchingUp;
      workspace.switchView = switchView;
    }
    const latest = store.view().workspace!.head!;
    expect(latest).not.toBe(published);
    expect(await catchingUp).toMatchObject({ status: 'synced', head: latest, appliedRev: latest });
    expect(versionPins(store, 'group-sync')).toEqual([]);
    store.read((board, db) => {
      const tx = readLedger(board, db, a.group)!;
      expect(tx.group.view).toEqual(before.view);
      expect(tx.group.workRev).toBe(before.workRev + 1);
      expect(tx.state.realThrough).toBeUndefined();
      expect(tx.state.checkpoint).toMatchObject({ head: latest, workRev: tx.group.workRev });
    });
    expect(content(a.cwd!, x)).toBe(update(1));
    expect(content(a.cwd!, 'batch.txt')).toBe('new real input during switch\n');
    expect(content(a.cwd!, 'rest.txt')).toBe('private across the switch race\n');
    expect(drafts()).toMatchObject([{ id: own.id, attemptId: a.attemptId }]);
  } finally { await f.close(); }
}, 10_000);

live('a related change at the final safe point does not wake its own BUSY retry', async () => {
  const f = await fixture();
  try {
    const { store, workspace, source, a, b, save, publish } = f;
    const target = await publish(await save(source, x, update(1)));
    await beginOperation(store, workspace, a, 'late-related', [x]);
    writeFileSync(join(a.cwd!, x), update(2));
    const catchingUp = syncGroup(store, workspace, 'consumer');
    await endOperation(store, workspace, a, 'late-related', true);
    const busy = await catchingUp;
    const wakeVersion = () => ledger(store, 'consumer', tx => branchWakeVersion(tx.board, tx.db, 'consumer'));
    const after = wakeVersion();
    expect(busy).toMatchObject({ status: 'pending', targetRev: target, reason: 'BUSY', wakeOn: { after } });
    await save(b, 'rest.txt', 'external wake after pending record\n');
    expect(wakeVersion()).toBeGreaterThan(after);
    expect(await syncGroup(store, workspace, 'consumer')).toMatchObject({ status: 'conflict' });
  } finally { await f.close(); }
}, 10_000);

live('a stale overlap is recomputed from actual re-edits while a teammate publishes independent work', async () => {
  const f = await fixture();
  let failure: unknown;
  try {
    const { root, store, workspace, source, a, b, save, land, drafts } = f;
    const local = await save(a, x, update(2));
    const reader = new ReadTool({ cwd: a.cwd!, settings: Settings.isolated(), hasUI: false,
      getSessionFile: () => null, getSessionSpawns: () => '*' });
    async function read(call: string) {
      const observation = await beginReadObservation(store, workspace, a, call, 'read', { path: x }, [x]);
      await recordReadObservation(store, workspace, a, observation, await reader.execute(call, { path: x }));
    }
    await read('before-concurrent-handoff');
    const published = await save(source, x, update(1).replace('other: a', 'other: source'));
    expect(await land(source, [published])).toMatchObject({ state: 'succeeded', result: { disposition: 'published' } });
    const first = syncStatus(store, a.group);
    const publishedRev = store.view().workspace!.head;
    const rebased = drafts();
    expect(rebased.map(fragment => fragment.id)).toEqual([local.id]);
    expect(first).toMatchObject({ status: 'conflict', conflicts: [{ paths: [x], kind: 'overlap', relation: 'cross-group',
      baseRev: first.appliedRev, targetRev: publishedRev, workRev: first.workRev,
      coordinates: [{ ours: { start: 10, end: 11 }, theirs: { start: 10, end: 11 } }],
      contributors: expect.arrayContaining([
        expect.objectContaining({ groupId: a.group, attemptId: a.attemptId, changeId: local.id, paths: [x],
          side: 'ours', fragmentRevision: rebased[0]!.revision, revision: String(first.workRev) }),
        expect.objectContaining({ groupId: source.group, attemptId: source.attemptId, changeId: published.id, paths: [x],
          side: 'theirs', fragmentRevision: published.revision, revision: publishedRev }),
      ]) }] });
    expect(content(root, x)).toBe(update(1).replace('other: a', 'other: source'));
    expect(content(a.cwd!, x)).toBe(update(2).replace('other: a', 'other: source'));
    const stale = { path: x, old_string: 'other: a', new_string: 'other: outdated' };
    const rejected = await assertWriteObservation(store, workspace, a, 'edit', stale, [x], 'replace').then(
      () => { throw new Error('Expected the stale edit to be rejected.'); },
      (error: unknown) => error);
    expect(rejected).toMatchObject({ code: 'STALE_WRITE' });
    expect(await land(a, [local])).toMatchObject({ state: 'aborted', result: { disposition: 'blocked' } });
    const independent = await save(b, 'rest.txt', 'unrelated result\n');
    expect(await land(b, [independent])).toMatchObject({ state: 'succeeded', result: { disposition: 'published' } });
    expect(content(root, 'rest.txt')).toBe('unrelated result\n');
    expect(drafts().map(fragment => fragment.id)).toEqual([local.id]);
    await read('after-concurrent-handoff');
    const edit = { path: x, old_string: 'decision: 2', new_string: 'decision: 1' };
    await assertWriteObservation(store, workspace, a, 'edit', edit, [x], 'replace');
    await save(a, x, content(root, x));
    expect(await syncGroup(store, workspace, a.group)).toMatchObject({ status: 'synced' });
    expect(drafts()).toEqual([]);
    expect(content(a.cwd!, x)).toBe(content(root, x));
    await read('read-merged-input');
    const followup = { ...edit, old_string: 'decision: 1', new_string: 'decision: 3' };
    await assertWriteObservation(store, workspace, a, 'edit', followup, [x], 'replace');
    const fresh = await save(a, x, content(a.cwd!, x).replace('decision: 1', 'decision: 3'));
    expect(await land(a, [fresh])).toMatchObject({ state: 'succeeded', result: { disposition: 'published' } });
    expect(content(root, x)).toBe(update(3).replace('other: a', 'other: source'));
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { await f.close(); }
    catch (cleanup) {
      if (failure !== undefined && failure !== cleanup) {
        throw new AggregateError([failure, cleanup], 'Sync scenario and workspace shutdown failed.');
      }
      throw cleanup;
    }
  }
});

live('a reopened group preserves its drafts and rejects a job settlement from the older mount', async () => {
  const f = await fixture();
  let resumed: Workspace | undefined;
  try {
    const { store, workspace, source, a, save, publish, lease, baseline } = f;
    const call = 'job-from-prior-mount';
    const manager = new AsyncJobManager({});
    const audit = new NativeJobAudit(manager, a.member);
    const finish = Promise.withResolvers<void>();
    let terminal: OperationJob;
    let old: OperationResult;
    try {
      await beginOperation(store, workspace, a, call, ['rest.txt']);
      const id = manager.register('bash', 'Draft writer from the first mount', async () => {
        await finish.promise;
        writeFileSync(join(a.cwd!, 'rest.txt'), 'recover this saved draft\n');
        return 'done';
      }, { ownerId: a.member, toolCallId: call, origin: 'command' });
      const job = manager.getJob(id)!;
      audit.refresh();
      const held = audit.operationEvidence(call, { ids: [id], foregroundSuccess: true });
      expect(await endOperation(store, workspace, a, call, true, true, held)).toMatchObject({ status: 'pending' });
      finish.resolve();
      await job.promise;
      audit.refresh();
      terminal = audit.operationEvidence(call, held);
      expect(terminal.terminal).toMatchObject([{ id, owner: a.member, status: 'completed' }]);
      old = await endOperation(store, workspace, a, call, true, false, terminal);
    } finally {
      finish.resolve();
      audit.close();
      await manager.dispose();
    }
    expect(old).toMatchObject({ status: 'succeeded', changes: [{ attemptId: a.attemptId }] });
    const latest = await publish(await save(source, x, update(1)));
    const previousGeneration = (await workspace.status()).views[a.group]!.generation;
    store.mutate(board => {
      for (const execution of executions(board)) if (execution.active) closeAttempt(board, execution.active, 'interrupt', 'Fixture stopped.');
    }, lease);
    await workspace.close();
    store.releaseCoordinator(lease);
    const next = store.claimCoordinator('sync-resumed', board => { board.workspace!.coordinatorMember = 'SyncLead'; });
    resumed = await mountWorkspace(baseline, next.runEpoch);
    await syncConsumers(store, resumed, { lease: next });
    expect(syncStatus(store, 'consumer', next)).toMatchObject({ status: 'current', head: latest });
    const view = (await resumed.status()).views.consumer!;
    expect(content(view.cwd, x)).toBe(update(1));
    expect(content(view.cwd, 'rest.txt')).toBe('recover this saved draft\n');
    expect(view.generation).toBeGreaterThan(previousGeneration);
    const reopened = store.mutate(board => {
      const claim = beginExecution(board, { name: 'ConsumeSource', parentSid: next.session });
      return bindAttempt(board, startAttempt(board, claim, view.cwd, view.rootIdentity), 'reopened-consumer');
    }, next);
    expect(reopened.member).toBe(a.member);
    await beginOperation(store, resumed, reopened, call, ['batch.txt']);
    writeFileSync(join(view.cwd, 'batch.txt'), 'new operation using the same call key\n');
    const stale = await endOperation(store, resumed, a, call, true, false, terminal).catch((error: unknown) => error);
    expect(stale).toMatchObject({ code: 'STALE_WORKSPACE' });
    const fresh = await endOperation(store, resumed, reopened, call, true);
    expect(fresh).toMatchObject({ status: 'succeeded', changes: [{ attemptId: reopened.attemptId, files: [{ path: 'batch.txt' }] }] });
    const restored = ledger(store, 'consumer', tx => fragmentHistory(tx), next);
    expect(restored.map(fragment => [fragment.id, fragment.attemptId])).toEqual([
      [old.changes[0]!.id, a.attemptId], [fresh.changes[0]!.id, reopened.attemptId],
    ]);
  } finally { await f.close(resumed); }
}, 10_000);

live('an author chain is independently equivalent without replaying intermediate values into the published view', async () => {
  const f = await fixture();
  try {
    const { store, workspace, source, a, b, save, publish, drafts } = f;
    const first = await save(a, x, update(1));
    const second = await save(b, x, update(2));
    const other = await save(b, 'rest.txt', 'preserved draft\n');
    const target = await publish(await save(source, x, update(2)));
    expect(await syncGroup(store, workspace, 'consumer')).toMatchObject({ status: 'synced', head: target });
    expect(content(a.cwd!, x)).toBe(update(2));
    expect(drafts().map(fragment => fragment.id)).toEqual([other.id]);
    const archived = ledger(store, 'consumer', tx => tx.db.query<{ change_id: string; disposition: string }, []>(
      'SELECT change_id,disposition FROM workspace_proof_fragment_transitions ORDER BY position').all());
    expect(archived.filter(row => row.disposition === 'equivalent').map(row => row.change_id)).toEqual([first.id, second.id]);
  } finally { await f.close(); }
}, 10_000);

live('an authored edit cannot relocate into a replaced destination parent', async () => {
  const f = await fixture();
  try {
    const { store, workspace, source, a, b, save, publish, drafts } = f;
    const edited = await save(a, x, update(2));
    const unaffected = await save(b, 'rest.txt', 'unaffected local draft\n');
    await beginOperation(store, workspace, source, 'replace-parent-and-move', ['src', 'vendor']);
    rmSync(join(source.cwd!, 'vendor'), { recursive: true });
    mkdirSync(join(source.cwd!, 'vendor'));
    renameSync(join(source.cwd!, x), join(source.cwd!, moved));
    const { changes } = await endOperation(store, workspace, source, 'replace-parent-and-move', true);
    const parent = changes.flatMap(change => change.files).find(file => file.path === 'vendor');
    expect(parent?.before?.fileId).toBeDefined();
    expect(parent?.after?.fileId).toBeDefined();
    expect(parent?.after?.fileId).not.toBe(parent?.before?.fileId);
    const target = await publish(...changes);
    expect(await syncGroup(store, workspace, 'consumer')).toMatchObject({ status: 'conflict', targetRev: target });
    expect(content(a.cwd!, x)).toBe(update(2));
    expect(content(a.cwd!, 'rest.txt')).toBe('unaffected local draft\n');
    expect(drafts().map(fragment => [fragment.id, fragment.files[0]?.path]))
      .toEqual([[edited.id, x], [unaffected.id, 'rest.txt']]);
  } finally { await f.close(); }
}, 10_000);

live('a verified same-identity move rebases the original author without a ticket path grant', async () => {
  const f = await fixture();
  try {
    const { root, store, workspace, source, a, b, save, land, drafts } = f;
    const physical = statSync(join(root, x), { bigint: true });
    const edit = await save(a, x, update(2));
    const other = await save(b, 'rest.txt', 'untouched draft\n');
    await beginOperation(store, workspace, source, 'move', [x, moved]);
    renameSync(join(source.cwd!, x), join(source.cwd!, moved));
    const { changes } = await endOperation(store, workspace, source, 'move', true);
    expect(await land(source, changes)).toMatchObject({ state: 'succeeded',
      result: { disposition: 'published', paths: expect.arrayContaining([x, moved]) } });
    expect(syncStatus(store, a.group)).toMatchObject({ status: 'current', head: store.view().workspace!.head });
    expect(content(a.cwd!, 'rest.txt')).toBe('untouched draft\n');
    expect(drafts().find(fragment => fragment.id === other.id)?.attemptId).toBe(b.attemptId);
    expect(content(a.cwd!, moved)).toBe(update(2));
    expect(drafts().find(fragment => fragment.id === edit.id)).toMatchObject({
      attemptId: a.attemptId, files: [{ path: moved }],
    });
    expect(existsSync(join(root, x))).toBe(false);
    expect(statSync(join(root, moved), { bigint: true })).toMatchObject({ dev: physical.dev, ino: physical.ino });
    expect(content(root, moved)).toBe(initial);
    expect(content(root, 'rest.txt')).toBe(original);
  } finally { await f.close(); }
}, 10_000);
