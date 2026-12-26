import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { ReadTool } from '@oh-my-pi/pi-coding-agent/tools/read';
import { consumeOutput, inputStage } from '../src/planning/agreements.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { git } from '../src/baseline/baseline-git.ts';
import { advanceBranch, saveRevision } from '../src/workspace/branch-state.ts';
import { fragmentHistory, ledger, recoverGroup } from '../src/workspace/checkpoints.ts';
import { collaborationBoard, saveCollaboration } from '../src/collaboration/collaboration.ts';
import { overlayTree, type Fragment } from '../src/collaboration/contribution-replay.ts';
import { acquireBranchFence, beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { mainlineSteps } from '../src/publication/external-input.ts';
import { assertWriteObservation, beginReadObservation, recordReadObservation } from '../src/workspace/observations.ts';
import { branchWakeVersion } from '../src/workspace/operation-queue.ts';
import { bindAttempt, closeAttempt, createPlanGroup, createPlanTicket, planTicket, reservePlan, startAttempt,
  type PlanOutput, type SharedAssignment } from '../src/planning/plan.ts';
import { publishContribution, type Publication } from '../src/publication/publication.ts';
import { consumerWake } from '../src/host/wakes.ts';
import { designateSyncResolver, resolveSync, syncConsumers, syncGroup, syncStatus, type SyncDecision } from '../src/collaboration/sync.ts';
import { mountWorkspace, type Workspace } from '../src/workspace/workspace.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';

const live = test.skipIf(process.platform !== 'win32' || process.env.OMP_CONDUCTOR_LIVE !== '1');
const content = (cwd: string, path: string) => readFileSync(join(cwd, path), 'utf8');
const scope = ['src', 'vendor', 'batch.txt', 'rest.txt'];
const x = 'src/x.txt', moved = 'vendor/x.txt';
const initial = 'decision: 0\nkeep this distinct middle line\nother: a\n';
const update = (n: number) => initial.replace('0', String(n));
const original = 'initial\n';
const roles = { builder: 'P1 synchronization expert' };

async function fixture(resources = scope, stageOutputs?: { source: PlanOutput[]; other: PlanOutput[] }, observeSource = false) {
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
      const experts: [string, string[], PlanOutput[]?][] = [['source', scope, stageOutputs?.source],
        ['consumer', resources], ['consumer', ['rest.txt', x]], ['other', ['rest.txt'], stageOutputs?.other]];
      if (observeSource) experts.push(['source', [x]]);
      return experts.map(([group, grants, outputs], i) => createPlanTicket(board, { group, title: `Expert ${i}`,
        taskSummary: `Expert${i}`, reviewSummary: `Review${i}`, brief: 'Record an authored operation.', role: 'builder', reviewer: '',
        access: 'produce', criteria: ['Preserve authorship.'], resources: grants, depends: [], outputs }, roles).id);
    }, lease);
    const views = new Map<string, { cwd: string; rootIdentity: string }>();
    for (const groupId of ['source', 'consumer', 'other']) views.set(groupId, await recoverGroup(control, provider, groupId));
    const [source, a, b, other, sourceObserver] = control.mutate((board, db) => reservePlan(board, db, ids, lease.session, roles).map((claim, i) => {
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
    async function land(attempt: SharedAssignment, fragments: Fragment[], outputs?: string[]) {
      const now = control.view().workspace!;
      return publishContribution(control, provider, attempt, {
        kind: 'contribution', goalId: now.goalId, runEpoch: now.runEpoch, actorSid: attempt.sid!, attemptId: attempt.attemptId,
        authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity!,
        opKey: `real-source-publication-${++sequence}`, expectedRevision: now.goalRev,
      }, { outcome: 'ready', summary: 'Publish the selected result.', evidence: ['verified fixture'],
        changeIds: fragments.map(fragment => fragment.id), outputs });
    }
    return { root, baseline, store: control, lease, workspace: provider, source: source!, a: a!, b: b!, other: other!,
      sourceObserver, save, publish, land,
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
    const { root, store, workspace, source, a, save, drafts, land } = f;
    const released = await save(source, x, update(1));
    await save(source, 'batch.txt', 'source private draft\n');
    const own = await save(a, 'rest.txt', 'consumer private draft\n');
    const receipt = await land(source, [released]);
    expect(receipt).toMatchObject({ state: 'succeeded' });
    await syncConsumers(store, workspace, { lease: f.lease });
    expect(content(root, x)).toBe(update(1));
    expect(content(a.cwd!, x)).toBe(update(1));
    expect(content(a.cwd!, 'batch.txt')).toBe(original);
    expect(content(a.cwd!, 'rest.txt')).toBe('consumer private draft\n');
    expect(drafts().map(fragment => fragment.id)).toEqual([own.id]);
  } finally { await f.close(); }
}, 10_000);

live('a protected external revision and a team batch catch up independently with correctly attributed consumer conflicts', async () => {
  const f = await fixture();
  try {
    const { root, store, workspace, source, a, b, other, save, land, drafts } = f;
    const user = initial.replace('other: a', 'other: user');
    const local = initial.replace('other: a', 'other: consumer');
    const reader = new ReadTool({ cwd: b.cwd!, settings: Settings.isolated(), hasUI: false,
      getSessionFile: () => null, getSessionSpawns: () => '*' });
    const read = await beginReadObservation(store, workspace, b, 'pre-external-read', 'read', { path: x }, [x]);
    await recordReadObservation(store, workspace, b, read, await reader.execute('pre-external-read', { path: x }));
    const own = await save(a, x, local);
    const unrelated = await save(other, 'rest.txt', 'independent consumer draft\n');
    const selected = await save(source, x, update(1));
    writeFileSync(join(root, x), user);
    const landed = await land(source, [selected]);
    expect(landed).toMatchObject({ state: 'succeeded' });
    const board = store.view();
    const [external, team] = mainlineSteps(board, f.baseline.tree, board.workspace!.head!);
    if (!external || 'batchId' in external || !team || !('batchId' in team)) throw new Error('Expected separate protected user and team revisions.');
    expect(team.previousRev).toBe(external.revision);
    expect(team.fragments.map(fragment => fragment.attemptId)).toEqual([source.attemptId]);
    const combined = user.replace('decision: 0', 'decision: 1');
    expect(content(root, x)).toBe(combined);
    await syncConsumers(store, workspace, { lease: f.lease });
    expect(content(other.cwd!, x)).toBe(combined);
    expect(drafts('other').map(fragment => fragment.id)).toEqual([unrelated.id]);
    expect(syncStatus(store, a.group)).toMatchObject({ status: 'conflict', targetRev: team.publishedRev });
    expect(content(a.cwd!, x)).toBe(local);
    const inbox = collaborationBoard(store, { attempt: a, cursor: 0 }).items;
    const notice = inbox.find(item => item.kind === 'external');
    expect(notice).toMatchObject({ targetRev: external.revision, paths: [x] });
    expect(notice).not.toHaveProperty('sourceGroup');
    expect(notice).not.toHaveProperty('diff');
    expect(collaborationBoard(store, { attempt: other, cursor: 0 }).items.some(item => item.kind === 'external')).toBe(false);
    const dispute = inbox.find(item => item.dispute?.operation === 'sync')?.dispute;
    expect(dispute).toMatchObject({ scope: 'external', externalRevisions: [external.revision], status: 'open' });
    expect(dispute).not.toHaveProperty('theirsRef');
    expect(dispute?.contributors.map(author => author.attemptId)).toEqual([a.attemptId]);
    expect(drafts(a.group).map(fragment => fragment.id)).toEqual([own.id]);
    const decision = await resolveSync(store, workspace, a,
      { action: 'propose', conflictId: dispute!.conflictId, choice: 'mainline' }) as SyncDecision;
    expect(await resolveSync(store, workspace, a, { action: 'apply', decisionId: decision.id }))
      .toMatchObject({ status: 'synced', head: team.publishedRev });
    expect(content(a.cwd!, x)).toBe(combined);
    expect(drafts(a.group)).toHaveLength(0);

    const error = await assertWriteObservation(store, workspace, b, 'edit',
      { path: x, old_string: 'other: a', new_string: 'other: stale' }, [x], 'replace').catch((error: unknown) => error);
    expect(error).toMatchObject({ code: 'STALE_WRITE' });
    const [rejection] = saveCollaboration(store, b, 'stale-across-external', error);
    expect(rejection?.dispute).toMatchObject({ scope: 'external', externalRevisions: [external.revision] });
    expect(rejection?.dispute).not.toHaveProperty('theirsRef');
  } finally { await f.close(); }
}, 10_000);

live('the owner catches up consumers without racing source reselection after external adoption', async () => {
  const f = await fixture();
  try {
    const { root, store, workspace, source, other, save, land, lease } = f;
    const selected = await save(source, x, update(1));
    const user = initial.replace('other: a', 'other: user');
    writeFileSync(join(root, x), user);
    const original = workspace.capture.bind(workspace);
    const entered = Promise.withResolvers<boolean>(), release = Promise.withResolvers<void>();
    workspace.capture = async groupId => {
      if (groupId === source.group && store.view().externalSource?.groupId === groupId) {
        entered.resolve(true);
        await release.promise;
      }
      return original(groupId);
    };
    const publication = land(source, [selected]).finally(() => entered.resolve(false));
    try {
      expect(await entered.promise).toBe(true);
      const reservation = store.view().externalSource!;
      expect(consumerWake(store, lease)?.key).not.toContain(`"${source.group}"`);
      await syncConsumers(store, workspace, { lease });
      expect(syncStatus(store, other.group)).toMatchObject({ status: 'current', head: reservation.revision });
      expect(content(other.cwd!, x)).toBe(user);
      expect(syncStatus(store, source.group)).toMatchObject({ status: 'pending', reason: 'WAITING_FOR_SYNC', targetRev: reservation.revision });
    } finally {
      release.resolve();
      expect(await publication).toMatchObject({ state: 'succeeded' });
    }
    expect(store.view().externalSource).toBeUndefined();
    await syncConsumers(store, workspace, { lease });
    expect(content(other.cwd!, x)).toBe(user.replace('decision: 0', 'decision: 1'));
  } finally { await f.close(); }
}, 10_000);

live('external input invalidates a stage and its dependents but preserves other published agreements across catch-up', async () => {
  const f = await fixture(scope, {
    source: [{ name: 'K', paths: [x], allowedGroups: ['other'] }, { name: 'U', paths: ['batch.txt'], allowedGroups: ['offline'] }],
    other: [{ name: 'D', paths: ['rest.txt'], allowedGroups: ['consumer'] }],
  });
  try {
    const { root, store, workspace, source, a, other, save, land, lease } = f;
    const first = await save(source, x, update(1));
    const independent = await save(source, 'batch.txt', 'verified stage U\n');
    expect(await land(source, [first, independent], ['K', 'U'])).toMatchObject({ state: 'succeeded' });
    expect(await syncGroup(store, workspace, other.group)).toMatchObject({ status: 'synced' });
    store.mutate((board, db) => consumeOutput(board, db, other, {
      groupId: other.group, providerTicketId: source.id, output: 'K', generation: 1,
    }), lease);
    expect(await land(other, [await save(other, 'rest.txt', 'stage D consumed K\n')], ['D'])).toMatchObject({ state: 'succeeded' });
    expect(await syncGroup(store, workspace, a.group)).toMatchObject({ status: 'synced' });
    expect(inputStage(store.view(), a.group, { ticketId: other.id, output: 'D' })).toMatchObject({ generation: 1 });
    expect(inputStage(store.view(), 'offline', { ticketId: source.id, output: 'U' })).toBeUndefined();
    expect(await syncGroup(store, workspace, source.group)).toMatchObject({ status: 'synced' });

    const team = await save(source, x, update(2));
    writeFileSync(join(root, x), update(1).replace('other: a', 'other: user'));
    expect(await land(source, [team])).toMatchObject({ state: 'succeeded' });
    const board = store.view();
    const rev = board.externalInputs!.at(-1)!.revision;
    const stages = board.groupAgreements!.stages;
    expect(stages.find(stage => stage.output === 'K')?.superseded).toMatchObject({ mainRev: rev });
    expect(stages.find(stage => stage.output === 'D')?.superseded).toMatchObject({ mainRev: rev });
    expect(inputStage(board, a.group, { ticketId: other.id, output: 'D' })).toBeUndefined();
    expect(stages.find(stage => stage.output === 'U')?.superseded).toBeUndefined();
    await syncConsumers(store, workspace, { lease });
    expect(inputStage(store.view(), 'offline', { ticketId: source.id, output: 'U' })).toMatchObject({ generation: 1 });
    const notices = collaborationBoard(store, { attempt: a, view: 'inputs' }).items;
    expect(notices).toContainEqual(expect.objectContaining({ kind: 'outdated', targetRev: rev, summary: expect.stringContaining('/D@1') }));
    expect(notices.some(item => item.kind === 'outdated' && item.summary.includes('/U@1'))).toBe(false);
  } finally { await f.close(); }
}, 12_000);

live("a stale source read keeps the original author's timing after a disjoint external rebase", async () => {
  const f = await fixture(scope, undefined, true);
  try {
    const { root, store, workspace, source, save, land } = f;
    const observer = f.sourceObserver!;
    const reader = new ReadTool({ cwd: observer.cwd!, settings: Settings.isolated(), hasUI: false,
      getSessionFile: () => null, getSessionSpawns: () => '*' });
    async function read(attempt: SharedAssignment, call: string) {
      const observation = await beginReadObservation(store, workspace, attempt, call, 'read', { path: x }, [x]);
      await recordReadObservation(store, workspace, attempt, observation, await reader.execute(call, { path: x }));
    }
    await read(observer, 'read-before-team');
    const longDecision = '123456789';
    const selected = await save(source, x, initial.replace('decision: 0', `decision: ${longDecision}`));
    await read(source, 'read-after-team');
    const user = initial.replace('other: a', 'other: user');
    writeFileSync(join(root, x), user);
    expect(await land(source, [selected])).toMatchObject({ state: 'succeeded' });

    const anchored = { path: x, old_string: 'decision: 0', new_string: 'decision: revised' };
    const olderError = await assertWriteObservation(store, workspace, observer, 'edit', anchored, [x], 'replace')
      .catch((error: unknown) => error);
    expect(olderError).toMatchObject({ code: 'STALE_WRITE' });
    const [older] = saveCollaboration(store, observer, 'stale-before-team', olderError);
    expect(older?.dispute).toMatchObject({ scope: 'same-group-mainline',
      contributors: [{ attemptId: source.attemptId, changeId: selected.id, origin: 'published' }] });

    const newerError = await assertWriteObservation(store, workspace, source, 'edit',
      { path: x, old_string: 'other: a', new_string: 'other: revised' }, [x], 'replace').catch((error: unknown) => error);
    expect(newerError).toMatchObject({ code: 'STALE_WRITE' });
    const [newer] = saveCollaboration(store, source, 'stale-after-team', newerError);
    expect(newer?.dispute).toMatchObject({ scope: 'external', contributors: [],
      externalRevisions: [store.view().externalInputs!.at(-1)!.revision] });

    const statusOf = (challenge: string) => collaborationBoard(store, { attempt: observer, view: 'disputes' }).items
      .find(item => item.dispute?.conflictId === challenge)?.dispute?.status;
    expect(statusOf(newer!.dispute!.conflictId)).toBe('open');
    await read(source, 'verified-external-repair-read');
    const published = user.replace('decision: 0', `decision: ${longDecision}`);
    const externalRepair = published.replace('other: user', 'other: revised');
    await assertWriteObservation(store, workspace, source, 'write', { path: x, content: externalRepair }, [x]);
    await save(source, x, externalRepair);
    expect(statusOf(newer!.dispute!.conflictId)).toBe('resolved');
    expect(statusOf(older!.dispute!.conflictId)).toBe('open');
    expect(content(root, x)).toBe(published);
  } finally { await f.close(); }
}, 10_000);

live('the first protected retry closes each V0 worktree rejection only when that file is written', async () => {
  const f = await fixture();
  try {
    const { root, store, source, save, land } = f;
    const otherPath = 'batch.txt';
    const first = await save(source, x, update(2));
    const second = await save(source, otherPath, 'team\n');
    writeFileSync(join(root, x), update(4));
    writeFileSync(join(root, otherPath), 'user\n');
    expect(await land(source, [first, second])).toMatchObject({ state: 'aborted', result: { code: 'EXTERNAL_CONFLICT' } });
    expect(store.view().workspace?.head).toBe(f.baseline.tree);
    expect(content(root, x)).toBe(update(4));
    expect(content(root, otherPath)).toBe('user\n');
    const disputes = () => collaborationBoard(store, { attempt: source, view: 'disputes' }).items
      .filter(item => item.dispute?.operation === 'publication').map(item => item.dispute!);
    expect(disputes().map(dispute => [dispute.paths[0], dispute.status]).sort()).toEqual([[otherPath, 'open'], [x, 'open']]);

    writeFileSync(join(root, x), initial);
    expect(await land(source, [first])).toMatchObject({ state: 'succeeded' });
    expect(disputes().map(dispute => [dispute.paths[0], dispute.status]).sort()).toEqual([[otherPath, 'open'], [x, 'resolved']]);
    expect(content(root, otherPath)).toBe('user\n');

    writeFileSync(join(root, otherPath), original);
    expect(await land(source, [second])).toMatchObject({ state: 'succeeded' });
    expect(disputes().map(dispute => [dispute.paths[0], dispute.status]).sort()).toEqual([[otherPath, 'resolved'], [x, 'resolved']]);
    expect(content(root, x)).toBe(update(2));
    expect(content(root, otherPath)).toBe('team\n');
  } finally { await f.close(); }
}, 12_000);

live('a protected retry revalidates an unselected conflicting teammate draft without publishing it', async () => {
  const f = await fixture(scope, undefined, true);
  try {
    const { root, store, source, save, land, drafts } = f;
    const teammate = f.sourceObserver!;
    const selected = await save(source, x, update(1));
    const live = update(1).replace('other: a', 'other: teammate');
    const remainder = await save(teammate, x, live);
    const unrelated = await save(source, 'batch.txt', 'unrelated publication\n');
    const user = initial.replace('other: a', 'other: user');
    writeFileSync(join(root, x), user);
    expect(await land(source, [selected])).toMatchObject({ state: 'aborted', result: { code: 'EXTERNAL_CONFLICT' } });
    const readDisputes = (claim: SharedAssignment) => collaborationBoard(store, { attempt: claim, view: 'disputes' }).items
      .map(item => item.dispute!).filter(dispute => dispute.operation === 'publication');
    const [old] = readDisputes(source);
    expect(old).toMatchObject({ scope: 'external', status: 'open', paths: [x],
      contributors: [{ attemptId: teammate.attemptId, changeId: remainder.id }] });
    expect(old).not.toHaveProperty('theirsRef');
    expect(content(root, x)).toBe(user);
    expect(content(source.cwd!, x)).toBe(live);
    expect(store.view().externalInputs ?? []).toHaveLength(0);

    expect(await land(source, [unrelated])).toMatchObject({ state: 'succeeded' });
    expect(readDisputes(source)[0]).toMatchObject({ conflictId: old!.conflictId, status: 'open' });
    expect(content(root, x)).toBe(user);

    writeFileSync(join(root, x), initial);
    expect(await land(source, [selected])).toMatchObject({ state: 'succeeded' });
    expect(readDisputes(source)[0]).toMatchObject({ conflictId: old!.conflictId, status: 'resolved' });
    expect(readDisputes(teammate)[0]).toMatchObject({ conflictId: old!.conflictId, status: 'resolved' });
    expect(content(root, x)).toBe(update(1));
    expect(content(teammate.cwd!, x)).toBe(live);
    expect(drafts(source.group).map(fragment => [fragment.id, fragment.attemptId])).toEqual([[remainder.id, teammate.attemptId]]);

    expect(await land(teammate, [remainder])).toMatchObject({ state: 'succeeded' });
    expect(content(root, x)).toBe(live);
    expect(drafts(source.group)).toHaveLength(0);
  } finally { await f.close(); }
}, 12_000);

live('a protected retry resolves an old worktree rejection through a later disjoint external revision', async () => {
  const f = await fixture();
  try {
    const { root, store, source, save, land } = f;
    expect(await land(source, [await save(source, x, update(1))])).toMatchObject({ state: 'succeeded' });
    const selected = await save(source, x, update(2));
    writeFileSync(join(root, x), update(4));
    const rejected = await land(source, [selected]);
    expect(rejected).toMatchObject({ state: 'aborted', result: { code: 'EXTERNAL_CONFLICT' } });
    expect(store.view().externalInputs ?? []).toHaveLength(0);
    const disputes = () => collaborationBoard(store, { attempt: source, view: 'disputes' }).items
      .filter(item => item.dispute?.operation === 'publication').map(item => item.dispute!);
    const [previous] = disputes();
    expect(previous).toMatchObject({ status: 'open', scope: 'external' });
    expect(content(root, x)).toBe(update(4));

    const user = update(1).replace('other: a', 'other: user');
    writeFileSync(join(root, x), user);
    expect(await land(source, [selected])).toMatchObject({ state: 'succeeded' });
    expect(store.view().externalInputs).toHaveLength(1);
    expect(content(root, x)).toBe(user.replace('decision: 1', 'decision: 2'));
    expect(disputes()).toContainEqual(expect.objectContaining({ conflictId: previous!.conflictId, status: 'resolved' }));
  } finally { await f.close(); }
}, 12_000);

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
