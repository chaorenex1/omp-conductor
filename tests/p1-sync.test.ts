import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { ReadTool } from '@oh-my-pi/pi-coding-agent/tools/read';
import { prepareBaseline } from '../src/baseline.ts';
import { git } from '../src/baseline-git.ts';
import { advanceBranch, saveRevision } from '../src/branch-state.ts';
import { fragmentHistory, ledger, recoverGroup } from '../src/checkpoints.ts';
import { collaborationBoard, saveCollaboration } from '../src/collaboration.ts';
import { overlayTree, type Fragment } from '../src/contribution-replay.ts';
import { acquireBranchFence, beginOperation, endOperation } from '../src/contributions.ts';
import { assertWriteObservation, beginReadObservation, recordReadObservation } from '../src/observations.ts';
import { branchWakeVersion } from '../src/operation-queue.ts';
import { bindAttempt, closeAttempt, createPlanGroup, createPlanTicket, planTicket, reservePlan, startAttempt, type SharedAssignment } from '../src/plan.ts';
import { publishContribution, type Publication } from '../src/publication.ts';
import { designateSyncResolver, resolveSync, syncConsumers, syncGroup, syncStatus, type SyncDecision } from '../src/sync.ts';
import { mountWorkspace, type Workspace } from '../src/workspace.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/workspace-store.ts';

const live = test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_P1 !== '1');
const content = (cwd: string, path: string) => readFileSync(join(cwd, path), 'utf8');
const scope = ['src', 'vendor', 'batch.txt', 'rest.txt'];
const x = 'src/x.txt', moved = 'vendor/x.txt';
const initial = 'decision: 0\nkeep this distinct middle line\nother: a\n';
const update = (n: number) => initial.replace('0', String(n));
const original = 'initial\n';
const roles = { builder: 'P1 synchronization expert' };

async function fixture(resources = scope) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-p1-sync-'));
  let store: WorkspaceStore | undefined;
  let workspace: Workspace | undefined;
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
    const control = store = openWorkspaceStore(root, 'isolated');
    control.start('Consumer sync fixture');
    const lease = control.claimCoordinator('sync-fixture');
    control.setBaseline(baseline, lease);
    const provider = workspace = await mountWorkspace(baseline, lease.runEpoch);
    const ids = control.mutate(board => {
      for (const name of ['source', 'consumer', 'other', 'offline']) createPlanGroup(board, name);
      const experts: [string, string[]][] = [['source', scope], ['consumer', resources], ['consumer', ['rest.txt', x]], ['other', scope]];
      return experts.map(([group, grants], i) => createPlanTicket(board, { group, title: `Expert ${i}`,
        taskSummary: `Expert${i}`, reviewSummary: `Review${i}`, brief: 'Record an authored operation.', role: 'builder', reviewer: '',
        access: 'produce', criteria: ['Preserve authorship.'], resources: grants, depends: [] }, roles).id);
    }, lease);
    const views = new Map<string, { cwd: string; rootIdentity: string }>();
    for (const groupId of ['source', 'consumer', 'other']) views.set(groupId, await recoverGroup(control, provider, groupId));
    const [source, a, b, other] = control.mutate((board, db) => reservePlan(board, db, ids, lease.session, roles).map((claim, i) => {
      const { cwd, rootIdentity } = views.get(claim.group)!;
      return bindAttempt(board, startAttempt(board, claim, cwd, rootIdentity), `sync-expert-${i}`);
    }), lease);
    let sequence = 0;
    async function save(attempt: SharedAssignment, path: string, bytes: string) {
      const call = `save-${++sequence}`;
      await beginOperation(control, provider, attempt, call, [path]);
      writeFileSync(join(attempt.cwd!, path), bytes);
      return (await endOperation(control, provider, attempt, call, true)).changes[0]!;
    }
    // Seed the authoritative publication boundary with real source checkpoints. The
    // separate publication cases exercise conditional disk protection; these isolate propagation.
    async function publish(...fragments: Fragment[]) {
      const fence = await acquireBranchFence(control, provider, 'source', { lease });
      try {
        const old = control.view().workspace!.head!;
        const next = `published-${++sequence}`;
        for (const fragment of fragments) for (const file of fragment.files) {
          if (file.after?.object) writeFileSync(join(root, file.path), content(source!.cwd!, file.path));
          if (!file.after) rmSync(join(root, file.path));
        }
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
    return { root, baseline, store: control, lease, workspace: provider, source: source!, a: a!, b: b!, other: other!, save, publish,
      drafts: (group = 'consumer') => ledger(control, group, tx => fragmentHistory(tx), lease),
      close: async () => { await provider.close(); control.close(); rmSync(root, { recursive: true, force: true }); } };
  } catch (error) {
    await workspace?.close();
    store?.close();
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

live('a protected source publication advances only the published bytes in an actual consumer mount', async () => {
  const f = await fixture();
  try {
    const { root, store, workspace, source, a, save, drafts } = f;
    const released = await save(source, x, update(1));
    await save(source, 'batch.txt', 'source private draft\n');
    const own = await save(a, 'rest.txt', 'consumer private draft\n');
    const now = store.view().workspace!;
    const intent = { kind: 'contribution' as const, goalId: now.goalId, runEpoch: now.runEpoch,
      actorSid: source.sid!, attemptId: source.attemptId, authRev: source.authRev, mountGeneration: source.generation,
      rootIdentity: source.rootIdentity!, opKey: 'p1-real-source-publication', expectedRevision: now.goalRev };
    const receipt = await publishContribution(store, workspace, source, intent, {
      outcome: 'ready', summary: 'Publish only the selected source result.', evidence: ['verified fixture'], changeIds: [released.id],
    });
    expect(receipt).toMatchObject({ state: 'succeeded' });
    await syncConsumers(store, workspace, { lease: f.lease });
    expect(content(root, x)).toBe(update(1));
    expect(content(a.cwd!, x)).toBe(update(1));
    expect(content(a.cwd!, 'batch.txt')).toBe(original);
    expect(content(a.cwd!, 'rest.txt')).toBe('consumer private draft\n');
    expect(drafts().map(fragment => fragment.id)).toEqual([own.id]);
  } finally { await f.close(); }
}, 10_000);

live('a stale-save dispute can be repaired after a disjoint sync shifts the consumer draft', async () => {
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
    expect(rejected?.dispute).toMatchObject({ scope: 'same-group-draft', status: 'open' });

    const prefix = 'Published heading.\n';
    const target = await publish(await save(source, x, prefix + initial));
    expect(await syncGroup(store, workspace, 'consumer')).toMatchObject({ status: 'synced', head: target });
    expect(content(b.cwd!, x)).toBe(prefix + update(2));
    const disputes = () => collaborationBoard(store, { attempt: b, view: 'disputes' }).items
      .find(notice => notice.dispute?.conflictId === rejected?.dispute?.conflictId)?.dispute;
    // The sync preserved the draft and did not itself resolve the stale write.
    expect(disputes()).toEqual(rejected!.dispute);
    await save(b, 'rest.txt', 'independent consumer edit\n');
    expect(disputes()?.status).toBe('open');

    await read('rebased-read');
    await assertWriteObservation(store, workspace, b, 'write', { path: x, content: prefix + update(3) }, [x]);
    await save(b, x, prefix + update(3));
    expect(content(b.cwd!, x)).toBe(prefix + update(3));
    expect(disputes()).toMatchObject({ conflictId: rejected!.dispute!.conflictId, status: 'resolved' });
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
    await syncConsumers(store, workspace, { lease });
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
    expect(content(a.cwd!, 'batch.txt')).toBe(original);
    expect(content(a.cwd!, x)).toBe(update(2));
    const latest = await publish(await save(source, 'batch.txt', 'newer source batch\n'));
    await syncConsumers(store, workspace, { lease });
    expect(syncStatus(store, 'other')).toMatchObject({ status: 'current', head: latest });
    expect(content(root, 'batch.txt')).toBe('newer source batch\n');
    expect(content(a.cwd!, 'batch.txt')).toBe(original);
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

for (const choice of ['mainline', 'local', 'custom'] as const) live(`${choice} consumes exactly the disputed slots and preserves a teammate's draft`, async () => {
  const f = await fixture();
  try {
    const { root, store, workspace, source, a, b, save, publish, drafts } = f;
    const originalDraft = await save(a, x, update(2));
    const unrelated = await save(b, x, update(2).replace('other: a', 'other: b'));
    const target = await publish(await save(source, x, update(1)));
    const conflict = await syncGroup(store, workspace, 'consumer');
    expect(conflict).toMatchObject({ status: 'conflict' });
    const decision = await resolveSync(store, workspace, a, { action: 'propose', conflictId: conflict.conflictIds![0]!, choice,
      ...(choice === 'custom' ? { replacement: '3' } : {}) }) as SyncDecision;
    expect(decision.authors).toEqual([a.attemptId]);
    await expect(resolveSync(store, workspace, b, { action: 'confirm', decisionId: decision.id })).rejects.toMatchObject({ code: 'CONFIRMATION_DENIED' });
    const applied = await resolveSync(store, workspace, a, { action: 'apply', decisionId: decision.id });
    expect(applied).toMatchObject({ status: 'synced', head: target });
    expect(await resolveSync(store, workspace, a, { action: 'apply', decisionId: decision.id })).toEqual(applied);
    const n = choice === 'mainline' ? 1 : choice === 'local' ? 2 : 3;
    expect(content(a.cwd!, x)).toBe(update(n).replace('other: a', 'other: b'));
    expect(content(root, x)).toBe(update(1));
    const pending = drafts();
    expect(pending.find(fragment => fragment.id === unrelated.id)?.attemptId).toBe(b.attemptId);
    expect(pending.some(fragment => fragment.id === originalDraft.id)).toBe(choice === 'local');
    if (choice === 'custom') expect(pending.find(fragment => fragment.id !== unrelated.id)?.attemptId).toBe(a.attemptId);
    const lookup = openWorkspaceStore(root, 'isolated');
    try { expect(await resolveSync(lookup, workspace, a, { action: 'apply', decisionId: decision.id })).toEqual(applied); }
    finally { lookup.close(); }
  } finally { await f.close(); }
}, 10_000);

live('another author must confirm and a later published target invalidates the unconsumed decision', async () => {
  const f = await fixture();
  try {
    const { store, workspace, source, a, b, save, publish, drafts } = f;
    const first = await save(a, x, update(2));
    const second = await save(b, x, update(3));
    await publish(await save(source, x, update(1)));
    const conflict = await syncGroup(store, workspace, 'consumer');
    const proposed = await resolveSync(store, workspace, a, { action: 'propose', conflictId: conflict.conflictIds![0]!, choice: 'mainline' }) as SyncDecision;
    await expect(resolveSync(store, workspace, a, { action: 'apply', decisionId: proposed.id })).rejects.toMatchObject({ code: 'NEEDS_CONFIRMATION' });
    await resolveSync(store, workspace, b, { action: 'confirm', decisionId: proposed.id });
    const next = await publish(await save(source, x, update(4)));
    await expect(resolveSync(store, workspace, a, { action: 'apply', decisionId: proposed.id })).rejects.toMatchObject({ code: 'STALE_DECISION' });
    expect(content(a.cwd!, x)).toBe(update(3));
    expect(drafts().map(fragment => fragment.id)).toEqual([first.id, second.id]);
    const updated = await syncGroup(store, workspace, 'consumer');
    expect(updated).toMatchObject({ status: 'conflict', targetRev: next });
    expect(updated.conflictIds).not.toEqual(conflict.conflictIds);
  } finally { await f.close(); }
}, 10_000);

live('resolver reassignment away and back never revives old author confirmations', async () => {
  const f = await fixture();
  try {
    const { root, store, workspace, source, a, b, save, publish, lease, drafts } = f;
    const first = await save(a, x, update(2));
    const second = await save(b, x, update(3));
    await publish(await save(source, x, update(1)));
    const conflict = await syncGroup(store, workspace, 'consumer');
    const conflictId = conflict.conflictIds![0]!;
    const request = { action: 'propose' as const, conflictId, choice: 'local' as const };
    const original = await resolveSync(store, workspace, a, request) as SyncDecision;
    const confirmed = await resolveSync(store, workspace, b, { action: 'confirm', decisionId: original.id }) as SyncDecision;
    expect(confirmed.confirmed).toEqual([a.attemptId, b.attemptId]);

    designateSyncResolver(store, lease, conflictId, b.attemptId);
    designateSyncResolver(store, lease, conflictId, a.attemptId);
    await expect(resolveSync(store, workspace, a, { action: 'apply', decisionId: original.id })).rejects.toMatchObject({ code: 'STALE_DECISION' });
    await expect(resolveSync(store, workspace, b, { action: 'confirm', decisionId: original.id })).rejects.toMatchObject({ code: 'STALE_DECISION' });
    const fresh = await resolveSync(store, workspace, a, request) as SyncDecision;
    expect(fresh.id).not.toBe(original.id);
    expect(fresh.confirmed).toEqual([a.attemptId]);
    await expect(resolveSync(store, workspace, a, { action: 'apply', decisionId: fresh.id })).rejects.toMatchObject({ code: 'NEEDS_CONFIRMATION' });
    expect(drafts().map(fragment => fragment.id)).toEqual([first.id, second.id]);

    await resolveSync(store, workspace, b, { action: 'confirm', decisionId: fresh.id });
    expect(await resolveSync(store, workspace, a, { action: 'apply', decisionId: fresh.id })).toMatchObject({ status: 'synced' });
    expect(content(root, x)).toBe(update(1));
    expect(content(a.cwd!, x)).toBe(update(3));
  } finally { await f.close(); }
}, 10_000);

for (const authorized of [false, true]) live(`custom grant ${authorized ? 'carries' : 'cannot widen through'} a later published move`, async () => {
  const f = await fixture(authorized ? scope : ['src', 'rest.txt']);
  try {
    const { root, store, workspace, source, a, b, save, publish, lease, drafts } = f;
    const unaffected = await save(b, 'rest.txt', 'teammate retains this draft\n');
    await save(a, x, update(2));
    await publish(await save(source, x, update(1)));
    const conflict = await syncGroup(store, workspace, 'consumer');
    const proposed = await resolveSync(store, workspace, a, {
      action: 'propose', conflictId: conflict.conflictIds![0]!, choice: 'custom', replacement: '3',
    }) as SyncDecision;
    await resolveSync(store, workspace, a, { action: 'apply', decisionId: proposed.id });
    const derived = drafts().find(fragment => fragment.attemptId === a.attemptId)!;
    // Even a broader current policy must not inflate the snapshot under which the fragment was authored.
    if (!authorized) store.mutate(board => { planTicket(board, a.id).resources.push('vendor'); }, lease);

    await beginOperation(store, workspace, source, `move-after-resolution-${authorized}`, [x, moved]);
    renameSync(join(source.cwd!, x), join(source.cwd!, moved));
    const { changes } = await endOperation(store, workspace, source, `move-after-resolution-${authorized}`, true);
    const rev = await publish(...changes);
    const synced = await syncGroup(store, workspace, 'consumer');
    expect(synced).toMatchObject({ status: authorized ? 'synced' : 'conflict', targetRev: rev });
    expect(content(root, moved)).toBe(update(1));
    expect(content(a.cwd!, authorized ? moved : x)).toBe(update(3));
    expect(drafts().find(fragment => fragment.id === derived.id)).toMatchObject({
      attemptId: a.attemptId, files: [{ path: authorized ? moved : x }],
    });
    expect(drafts().find(fragment => fragment.id === unaffected.id)?.attemptId).toBe(b.attemptId);
    expect(content(a.cwd!, 'rest.txt')).toBe('teammate retains this draft\n');
  } finally { await f.close(); }
}, 10_000);

live('a save after confirmation expires the decision without consuming or dropping any draft', async () => {
  const f = await fixture();
  try {
    const { store, workspace, source, a, b, save, publish, drafts } = f;
    const own = await save(a, x, update(2));
    const target = await publish(await save(source, x, update(1)));
    const conflict = await syncGroup(store, workspace, 'consumer');
    const proposed = await resolveSync(store, workspace, a, { action: 'propose', conflictId: conflict.conflictIds![0]!, choice: 'local' }) as SyncDecision;
    const unrelated = await save(b, 'rest.txt', 'saved after confirmation\n');
    await expect(resolveSync(store, workspace, a, { action: 'apply', decisionId: proposed.id })).rejects.toMatchObject({ code: 'STALE_DECISION' });
    expect(syncStatus(store, 'consumer')).toMatchObject({ status: 'pending', targetRev: target });
    expect(content(a.cwd!, x)).toBe(update(2));
    expect(content(a.cwd!, 'rest.txt')).toBe('saved after confirmation\n');
    expect(drafts().map(fragment => fragment.id)).toEqual([own.id, unrelated.id]);
  } finally { await f.close(); }
}, 10_000);

live('resuming a draft-bearing group restores its durable view before catch-up', async () => {
  const f = await fixture();
  let resumed: Workspace | undefined;
  try {
    const { store, workspace, source, a, save, publish, lease, baseline } = f;
    const own = await save(a, 'rest.txt', 'recover this saved draft\n');
    const latest = await publish(await save(source, x, update(1)));
    store.mutate(board => {
      for (const ticket of board.tickets) if (ticket.active) closeAttempt(board, ticket.active, 'interrupt', 'Fixture stopped.');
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
  } finally { await resumed?.close(); await f.close(); }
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

live('even a grant covering both paths cannot relocate into a replaced destination parent', async () => {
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

for (const authorized of [false, true]) live(`same-identity move ${authorized ? 'rebases' : 'does not widen'} an author's grant`, async () => {
  const f = await fixture(authorized ? scope : ['src', 'rest.txt']);
  try {
    const { store, workspace, source, a, b, save, publish, drafts } = f;
    const edit = await save(a, x, update(2));
    const other = await save(b, 'rest.txt', 'untouched draft\n');
    await beginOperation(store, workspace, source, 'move', [x, moved]);
    renameSync(join(source.cwd!, x), join(source.cwd!, moved));
    const { changes } = await endOperation(store, workspace, source, 'move', true);
    const target = await publish(...changes);
    const synced = await syncGroup(store, workspace, 'consumer');
    expect(content(a.cwd!, 'rest.txt')).toBe('untouched draft\n');
    expect(drafts().find(fragment => fragment.id === other.id)?.attemptId).toBe(b.attemptId);
    if (authorized) {
      expect(synced).toMatchObject({ status: 'synced', head: target });
      expect(content(a.cwd!, moved)).toBe(update(2));
      expect(drafts().find(fragment => fragment.id === edit.id)?.files[0]?.path).toBe(moved);
    } else {
      expect(synced).toMatchObject({ status: 'conflict', targetRev: target });
      expect(content(a.cwd!, x)).toBe(update(2));
      expect(drafts().find(fragment => fragment.id === edit.id)?.files[0]?.path).toBe(x);
    }
    expect(content(f.root, moved)).toBe(initial);
  } finally { await f.close(); }
}, 10_000);
