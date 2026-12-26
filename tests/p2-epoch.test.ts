import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { epochRecoveryStatus, reconcileEpoch } from '../src/epoch-recovery.ts';
import { processIdentity } from '../src/process-identity.ts';
import { assertWorkspaceProtocol, openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/workspace-store.ts';

const windows = test.skipIf(process.platform !== 'win32' || process.arch !== 'x64');
const handles = new Set<WorkspaceStore>();
const roots = new Set<string>();
const original = process.env.OMP_CONDUCTOR_P2;

afterEach(() => {
  if (original === undefined) delete process.env.OMP_CONDUCTOR_P2;
  else process.env.OMP_CONDUCTOR_P2 = original;
  for (const store of handles) store.close();
  handles.clear();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.clear();
});

function open(root: string) {
  const store = openWorkspaceStore(root, 'local');
  handles.add(store);
  return store;
}

function fixture() {
  process.env.OMP_CONDUCTOR_P2 = '1';
  const root = mkdtempSync(join(tmpdir(), 'omp-p2-epoch-'));
  roots.add(root);
  const store = open(root);
  store.start('Recover verified work');
  return { root, store };
}

function departed(root: string, setup: string): WorkspaceLease {
  const command = Bun.spawnSync([process.execPath, '-e', `
    import { openWorkspaceStore } from ${JSON.stringify(import.meta.resolve('../src/workspace-store.ts'))};
    const store = openWorkspaceStore(${JSON.stringify(root)}, 'local');
    const lease = store.claimCoordinator('previous-coordinator');
    const actor = { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: lease.session };
    store.mutate(board => { board.hostMainSid = 'authorized-main'; }, lease);
    ${setup}
    store.close();
    console.log(JSON.stringify(lease));
  `], { env: { ...process.env, OMP_CONDUCTOR_P2: '1' } });
  if (command.exitCode !== 0) throw new Error(command.stderr.toString());
  return JSON.parse(command.stdout.toString());
}

windows('P2 is opt-in, keeps phase P1, and still uses normal released-owner resume', () => {
  const { root, store } = fixture();
  expect(store.view().workspace).toMatchObject({ p2: true, phase: 'P1' });
  delete process.env.OMP_CONDUCTOR_P2;
  expect(() => assertWorkspaceProtocol(root, 'local')).toThrow(/P2 launcher/);
  process.env.OMP_CONDUCTOR_P2 = '1';
  const first = store.claimCoordinator('live');
  store.releaseCoordinator(first);
  const next = store.claimCoordinator('fresh');
  expect(next.runEpoch).toBe(first.runEpoch + 1);
});

windows('a surviving provider or coordinator blocks recovery before any resolver can act', async () => {
  const { root, store } = fixture();
  const live = store.claimCoordinator('live');
  const unexpectedlyInvoked = async () => { throw new Error('Resolver ran without stopped-owner proof.'); };
  await expect(reconcileEpoch(store, unexpectedlyInvoked)).rejects.toThrow(/previous coordinator may still be active/);
  store.releaseCoordinator(live);
  const prior = departed(root, `store.mutate(board => {
    board.workspace.provider = { state: 'starting', instance: 'known-mount', pid: ${process.pid}, identity: ${JSON.stringify(processIdentity(process.pid))} };
  }, lease);`);
  const current = open(root);
  await expect(reconcileEpoch(current, unexpectedlyInvoked)).rejects.toThrow(/previous provider may still be active/);
  expect(current.view().workspace).toMatchObject({ runEpoch: prior.runEpoch, provider: { state: 'starting' } });
});

windows('pending initialization retains the original epoch and only the restricted handle can resolve it', async () => {
  const { root } = fixture();
  const payload = { digest: 'a'.repeat(64) };
  const prior = departed(root, `store.beginIntent({ ...actor, kind: 'initialization', attemptId: 'coordinator', opKey: 'first',
    expectedRevision: store.view().workspace.goalRev }, ${JSON.stringify(payload)});`);
  const store = open(root);
  const stale = open(root);
  const actor = { goalId: prior.goalId, runEpoch: prior.runEpoch, actorSid: prior.session };
  expect(() => store.takeoverCoordinator('new', prior)).toThrow(/Reconcile/);
  const pending = await reconcileEpoch(store, async lease => {
    expect(lease).toEqual(prior);
    expect(() => stale.assertLease(prior)).toThrow(/restricted/);
    expect(() => stale.receipt(actor, 'coordinator', 'first')).toThrow(/denied/);
    expect(() => store.applyPlan(actor, 'new-plan', {}, () => ({ accepted: true }))).toThrow(/before production/);
    expect(() => store.mutate(board => { board.paused = true; }, lease)).toThrow(/before production/);
    return store.pendingInitialization(actor)?.state;
  });
  expect(pending).toMatchObject({ state: 'recovery_required', result: 'pending' });
  expect(store.view().workspace!.runEpoch).toBe(prior.runEpoch);
  expect(() => store.claimCoordinator('new')).toThrow(/before production/);
  const rotated = await reconcileEpoch(store, async () => {
    const intent = store.pendingInitialization(actor)!;
    // This receipt explicitly records no Git effects. A production initialization
    // with applied effects needs the verified baseline path instead.
    return store.settleIntent(intent, 'aborted', { reason: 'Verified not executed' }, undefined);
  });
  expect(rotated).toMatchObject({ state: 'rotated', runEpoch: prior.runEpoch + 1 });
  expect(() => stale.receipt(actor, 'coordinator', 'first')).toThrow(/actor is not current/);
  const next = store.claimCoordinator('new');
  expect(next.runEpoch).toBe(prior.runEpoch + 1);
  expect(store.receipt({ ...next, actorSid: next.session }, 'coordinator', 'first')).toMatchObject({ state: 'aborted', runEpoch: prior.runEpoch });
});

windows('a sealed handoff can only replay its original receipt and a successor can read it without reacquiring authority', async () => {
  const { root } = fixture();
  const prior = departed(root, `const attempt = { id: 'T1', member: 'Developer', role: 'developer', session: lease.session,
    phase: 'work', version: 1, group: 'team', sid: 'originating-expert', runEpoch: lease.runEpoch,
    attemptId: 'attempt-1', state: 'active', authRev: 1, generation: 1, rootIdentity: 'original-view' };
    store.mutate(board => {
      board.tickets = [{ id: 'T1', title: 'Work', taskSummary: 'Work', reviewSummary: 'Review', brief: 'Work',
        role: 'developer', reviewer: 'reviewer', access: 'produce', criteria: [], resources: [], depends: [],
        version: 1, failures: 0, status: 'running', active: attempt, history: [] }];
      board.groups = [{ groupId: 'team', name: 'Team', head: 'base', workRev: 0, mountGeneration: 1,
        charterRev: 1, planRev: 1, source: { branch: 'main', head: 'base' }, syncedRev: 'base',
        state: 'active', members: [], lastScheduled: 0 }];
    }, lease);
    store.applyHandoff({ ...actor, actorSid: attempt.sid, kind: 'handoff', attemptId: attempt.attemptId, opKey: 'handoff',
      authRev: 1, mountGeneration: 1, rootIdentity: 'original-view', expectedRevision: store.view().workspace.goalRev },
      { report: 'submitted' }, board => {
        const ticket = board.tickets[0];
        ticket.history.push({ ...ticket.active, state: 'sealed' });
        delete ticket.active;
        ticket.status = 'submitted';
        return { published: 'first-result' };
      });`);
  const store = open(root);
  const expert = { goalId: prior.goalId, runEpoch: prior.runEpoch, actorSid: 'originating-expert' };
  const written = store.receipt(expert, 'attempt-1', 'handoff')!;
  const mustNotRun = () => { throw new Error('A sealed handoff tried to publish again.'); };
  expect(store.applyHandoff(written, { report: 'submitted' }, mustNotRun)).toEqual(written);
  expect(() => store.applyHandoff(written, { report: 'changed' }, mustNotRun)).toThrow(/KEY_REUSED/);
  expect(() => store.applyHandoff({ ...written, opKey: 'new' }, { report: 'submitted' }, mustNotRun)).toThrow(/coordinator process/);
  expect(() => store.receipt({ ...expert, actorSid: 'other-expert' }, 'attempt-1', 'handoff')).toThrow(/access denied/);
  await reconcileEpoch(store, async () => null);
  expect(() => store.receipt(expert, 'attempt-1', 'handoff')).toThrow(/actor is not current/);
  const next = store.claimCoordinator('successor');
  expect(store.receipt({ goalId: next.goalId, runEpoch: next.runEpoch, actorSid: next.session }, 'attempt-1', 'handoff'))
    .toEqual(written);
  expect(store.view().tickets[0]?.history).toHaveLength(1);
});

windows('recovering an already-closed goal preserves the exact final receipt and leaves admission closed', async () => {
  const { root } = fixture();
  const prior = departed(root, `store.applyPlan(actor, 'finish', { message: 'Verified work' }, board => {
    board.closed = true;
    return { verified: 'exact-result' };
  }, undefined, { delivery: true });`);
  const store = open(root);
  const archived = await reconcileEpoch(store, async lease => {
    expect(lease).toEqual(prior);
    return store.receipt({ ...lease, actorSid: lease.session }, 'coordinator', 'finish')?.result;
  });
  expect(archived).toMatchObject({ state: 'rotated', result: { verified: 'exact-result' } });
  const ws = store.view().workspace!;
  expect(ws.coordinator).toBeUndefined();
  expect(() => store.claimCoordinator('new')).toThrow(/archived/);
  expect(store.receipt({ goalId: ws.goalId, runEpoch: ws.runEpoch, actorSid: 'authorized-main' }, 'coordinator', 'finish'))
    .toMatchObject({ runEpoch: prior.runEpoch, result: { verified: 'exact-result' } });
  expect(() => store.receipt({ goalId: ws.goalId, runEpoch: ws.runEpoch, actorSid: 'irrelevant' }, 'coordinator', 'finish'))
    .toThrow(/access denied/);
});

windows('pending Git delivery blocks generic writes and continues only under recovery authority', async () => {
  const { root } = fixture();
  const prior = departed(root, `store.mutate(board => {
    board.delivery = { state: 'pending', freezeId: 'verification', key: 'finish', input: { action: 'finish', message: 'Verified work' } };
  }, lease);`);
  const store = open(root);
  const actor = { goalId: prior.goalId, runEpoch: prior.runEpoch, actorSid: prior.session };
  expect(epochRecoveryStatus(store)?.delivery?.state).toBe('pending');
  expect(() => store.mutate(board => { board.paused = true; })).toThrow(/before production/);
  await expect(reconcileEpoch(store, async lease => store.applyPlan(actor, 'finish', {}, board => {
    const previous = board.delivery!;
    board.delivery = { ...previous, state: 'no_change', commit: 'parent', parent: 'parent', tree: 'checked-tree',
      startingCommit: 'parent', targetRef: 'refs/heads/main', repository: root, pushed: false };
    board.closed = true;
    return { state: 'no_change', oldRun: lease.runEpoch };
  }, undefined, { delivery: true }))).resolves.toMatchObject({ state: 'rotated', result: { state: 'no_change', oldRun: prior.runEpoch } });
  expect(store.view()).toMatchObject({ closed: true, delivery: { commit: 'parent' }, workspace: { runEpoch: prior.runEpoch + 1 } });
});
