import { expect, test } from 'bun:test';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { ReadTool } from '@oh-my-pi/pi-coding-agent/tools/read';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { git } from '../src/baseline/baseline-git.ts';
import { advanceBranch, revisionTree, saveRevision } from '../src/workspace/branch-state.ts';
import { fragmentHistory, ledger, readLedger, recoverGroup } from '../src/workspace/checkpoints.ts';
import { collaborationBoard, saveCollaboration } from '../src/collaboration/collaboration.ts';
import { contributionObjects, describeDelta, overlayTree, type Fragment } from '../src/collaboration/contribution-replay.ts';
import { acquireBranchFence, beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { mainlineSteps, reconcileRealInputs } from '../src/publication/external-input.ts';
import { assertWriteObservation, beginReadObservation, recordReadObservation } from '../src/workspace/observations.ts';
import { branchWakeVersion } from '../src/workspace/operation-queue.ts';
import { bindAttempt, closeAttempt, createPlanGroup, executions, startAttempt, type SharedAssignment } from '../src/planning/plan.ts';
import { publishContribution, type Publication } from '../src/publication/publication.ts';
import { consumerWake } from '../src/host/wakes.ts';
import { currentSyncConflicts, syncConsumers, syncGroup, syncStatus } from '../src/collaboration/sync.ts';
import { mountWorkspace, type Workspace } from '../src/workspace/workspace.ts';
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
    async function save(attempt: SharedAssignment, path: string, bytes: string) {
      const call = `save-${++sequence}`;
      await beginOperation(control, provider, attempt, call, [path]);
      writeFileSync(join(attempt.cwd!, path), bytes);
      return (await endOperation(control, provider, attempt, call, true)).changes[0]!;
    }
    // Seed just the shared virtual boundary from a verified source checkpoint.
    async function publish(...fragments: Fragment[]) {
      const fence = await acquireBranchFence(control, provider, 'source', { lease });
      try {
        const old = control.view().workspace!.head!;
        const next = `published-${++sequence}`;
        ledger(control, 'source', tx => {
          const point = fence.checkpoint!;
          saveRevision(tx.db, baseline, next, overlayTree(baseline.entries, point.changes));
          const batch: Publication = { batchId: next, publishedRev: next, previousRev: old, sourceGroup: 'source',
            paths: fragments.flatMap(fragment => fragment.files.map(file => file.path)), attemptIds: [source!.attemptId],
            treeRef: next, fragments, files: fragments.flatMap(fragment => fragment.files), diskReceipts: [] };
          (tx.board.publications ??= []).push(batch);
          tx.board.workspace!.head = next;
          advanceBranch(tx, next, point, [], []);
        }, lease);
        return next;
      } finally { fence.release(); }
    }
    async function land(attempt: SharedAssignment, fragments: Fragment[]) {
      const now = control.view().workspace!;
      return publishContribution(control, provider, attempt, {
        kind: 'contribution', goalId: now.goalId, runEpoch: now.runEpoch, actorSid: attempt.sid!, attemptId: attempt.attemptId,
        authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity!,
        opKey: `real-source-publication-${++sequence}`, expectedRevision: now.goalRev,
      }, { outcome: 'ready', summary: 'Publish the selected result.', evidence: ['verified fixture'],
        changeIds: fragments.map(fragment => fragment.id) });
    }
    return { root, baseline, store: control, lease, workspace: provider, source: source!, a: a!, b: b!, other: other!,
      save, publish, land, close,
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
    reconcileRealInputs(store, { lease, paths: [x] });
    const board = store.view();
    const [team, external] = mainlineSteps(board, baseline.tree, board.workspace!.head!);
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
    reconcileRealInputs(store, { lease, paths: [x] });
    const head = store.view().workspace!.head;
    expect(consumerWake(store, lease)?.key).toContain(`"${other.group}"`);
    await syncConsumers(store, workspace, { lease });
    expect(syncStatus(store, 'offline')).toMatchObject({ status: 'current', head });
    expect(syncStatus(store, other.group)).toMatchObject({ status: 'current', head });
    const offline = await recoverGroup(store, workspace, 'offline');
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
    await syncConsumers(store, workspace, { lease });
    expect(syncStatus(store, 'consumer')).toMatchObject({ status: 'conflict', targetRev: published });
    expect(content(a.cwd!, 'batch.txt')).toBe('published together\n');
    expect(content(a.cwd!, x)).toBe(update(2));
    const latest = await publish(await save(source, 'batch.txt', 'newer source batch\n'));
    await syncConsumers(store, workspace, { lease });
    expect(syncStatus(store, 'other')).toMatchObject({ status: 'current', head: latest });
    expect(content(root, 'batch.txt')).toBe(original);
    expect(content(a.cwd!, 'batch.txt')).toBe('newer source batch\n');

    writeFileSync(join(root, 'user.txt'), 'independent real input\n');
    reconcileRealInputs(store, { lease, paths: ['user.txt'] });
    await syncConsumers(store, workspace, { lease });
    expect(content(a.cwd!, 'user.txt')).toBe('independent real input\n');
    expect(content(a.cwd!, x)).toBe(update(2));
    expect(syncStatus(store, 'consumer')).toMatchObject({ status: 'conflict', targetRev: store.view().workspace!.head });
  } finally { await f.close(); }
}, 10_000);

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
      const previousRev = board.workspace!.head!;
      const target = revisionTree(db, baseline, previousRev);
      target.set(x, after);
      saveRevision(db, baseline, revision, target);
      (board.externalInputs ??= []).push({ previousRev, revision, cutover: true, identities: {},
        files: [describeDelta({ path: x, before, after }, objects)] });
      board.workspace!.head = revision;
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
    const { root, store, workspace, lease, a, save, drafts } = f;
    const own = await save(a, x, update(4).replace('other: a', 'other: private'));
    writeFileSync(join(root, x), update(8));
    reconcileRealInputs(store, { lease, paths: [x] });
    writeFileSync(join(root, x), initial);
    reconcileRealInputs(store, { lease, paths: [x] });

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
    expect(first).toMatchObject({ status: 'conflict', conflicts: [{ paths: [x], kind: 'overlap',
      baseRev: first.appliedRev, targetRev: first.targetRev, workRev: first.workRev,
      coordinates: [{ ours: { start: 10, end: 11 }, theirs: { start: 10, end: 11 } }] }] });
    expect(content(root, x)).toBe(update(1).replace('other: a', 'other: source'));
    expect(content(a.cwd!, x)).toBe(update(2).replace('other: a', 'other: source'));
    expect(drafts().map(fragment => fragment.id)).toEqual([local.id]);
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

live('resuming a draft-bearing group restores its durable view before catch-up', async () => {
  const f = await fixture();
  let resumed: Workspace | undefined;
  try {
    const { store, workspace, source, a, save, publish, lease, baseline } = f;
    const own = await save(a, 'rest.txt', 'recover this saved draft\n');
    const latest = await publish(await save(source, x, update(1)));
    store.mutate(board => {
      for (const execution of executions(board)) if (execution.active) closeAttempt(board, execution.active, 'interrupt', 'Fixture stopped.');
    }, lease);
    await workspace.close();
    store.releaseCoordinator(lease);
    const next = store.claimCoordinator('sync-resumed');
    resumed = await mountWorkspace(baseline, next.runEpoch);
    await syncConsumers(store, resumed, { lease: next });
    expect(syncStatus(store, 'consumer', next)).toMatchObject({ status: 'current', head: latest });
    const view = (await resumed.status()).views.consumer!;
    expect(content(view.cwd, x)).toBe(update(1));
    expect(content(view.cwd, 'rest.txt')).toBe('recover this saved draft\n');
    const restored = ledger(store, 'consumer', tx => fragmentHistory(tx), next);
    expect(restored.map(fragment => [fragment.id, fragment.attemptId])).toEqual([[own.id, a.attemptId]]);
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
