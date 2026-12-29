import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { analyzeProject, prepareBaseline } from '../src/baseline/baseline.ts';
import { epochRecoveryStatus, initializationIntentKey, reconcileEpoch } from '../src/storage/epoch-recovery.ts';
import { receiveFeedback } from '../src/planning/control.ts';
import { recoverApprovedStartup } from '../src/tools/project.ts';
import { reconcileWorkspace } from '../src/tools/recovery.ts';
import { processIdentity } from '../src/storage/process-identity.ts';
import { currentGoalFormat, firstContentObjectsFormat, firstInputHistoryFormat } from '../src/storage/control-db.ts';
import { assertWorkspaceProtocol, openWorkspaceStore, type WorkspaceLease, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { ContributionError } from '../src/workspace/checkpoints.ts';
import { recoveryCommand } from './p2-recovery-fixture.ts';
import { removeFixtureVersionRefs, retainLooseFixtureObjects } from './input-upgrade-fixture.ts';

const windows = test.skipIf(process.platform !== 'win32' || process.arch !== 'x64');
const handles = new Set<WorkspaceStore>();
const roots = new Set<string>();

afterEach(() => {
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
  const root = mkdtempSync(join(tmpdir(), 'omp-p2-epoch-'));
  roots.add(root);
  const store = open(root);
  store.start('Recover verified work');
  return { root, store };
}

function departed(root: string, setup: string): WorkspaceLease {
  const command = Bun.spawnSync([process.execPath, '-e', `
    import { prepareBaseline } from ${JSON.stringify(import.meta.resolve('../src/baseline/baseline.ts'))};
    import { bindAttempt, closeAttempt, startAttempt } from ${JSON.stringify(import.meta.resolve('../src/planning/plan.ts'))};
    import { beginExecution } from ${JSON.stringify(import.meta.resolve('./execution-fixture.ts'))};
    import { openWorkspaceStore } from ${JSON.stringify(import.meta.resolve('../src/storage/workspace-store.ts'))};
    const store = openWorkspaceStore(${JSON.stringify(root)}, 'local');
    const lease = store.claimCoordinator('previous-coordinator');
    const actor = { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: lease.session };
    store.mutate(board => { board.hostMainSid = 'authorized-main'; }, lease);
    ${setup}
    store.close();
    console.log(JSON.stringify(lease));
  `]);
  if (command.exitCode !== 0) throw new Error(command.stderr.toString());
  return JSON.parse(command.stdout.toString());
}

async function statusCommand(root: string, store: WorkspaceStore) {
  const { notices, confirmations } = await recoveryCommand(store, root);
  expect(notices).toHaveLength(1);
  expect(confirmations).toEqual([]);
  return notices[0]!;
}

windows('released-owner resume reopens the same full-workflow goal without recovery', () => {
  const { root, store } = fixture();
  const first = store.claimCoordinator('live');
  store.releaseCoordinator(first);
  assertWorkspaceProtocol(root);
  const next = open(root).claimCoordinator('fresh');
  expect(next).toEqual({ goalId: first.goalId, runEpoch: first.runEpoch + 1, session: 'fresh' });
});

windows('stopping is not stopped: a surviving coordinator or provider blocks recovery before any resolver acts', async () => {
  const { root, store } = fixture();
  const live = store.claimCoordinator('live');
  store.mutate(board => { receiveFeedback(board, { text: 'Stop after current work', intent: 'stop' }); }, live);
  const unexpectedlyInvoked = async () => { throw new Error('Resolver ran without stopped-owner proof.'); };
  const beforeStop = store.view();
  expect(beforeStop.control?.mode).toBe('stopping');
  expect(await statusCommand(root, store)).toMatchObject({
    kind: 'info', text: expect.stringMatching(/coordinator.*active/i),
  });
  await expect(reconcileEpoch(store, unexpectedlyInvoked)).rejects.toThrow(/previous coordinator may still be active/);
  expect(store.view()).toEqual(beforeStop);
  store.releaseCoordinator(live);
  const prior = departed(root, `store.mutate(board => {
    board.workspace.provider = { state: 'starting', instance: 'known-mount', pid: ${process.pid}, identity: ${JSON.stringify(processIdentity(process.pid))} };
  }, lease);`);
  const current = open(root);
  expect(await statusCommand(root, current)).toMatchObject({
    kind: 'info', text: expect.stringMatching(/provider.*active/i),
  });
  await expect(reconcileEpoch(current, unexpectedlyInvoked)).rejects.toThrow(/previous provider may still be active/);
  expect(current.view().workspace).toMatchObject({ runEpoch: prior.runEpoch, provider: { state: 'starting' } });
});

windows('unverifiable process identity retains the original recovery protection', async () => {
  const { root, store } = fixture();
  store.claimCoordinator('unverifiable');
  // Fixture-only corruption: the record is well-formed but cannot be checked with a Windows DWORD PID.
  using db = new Database(join(root, '.omp', 'conductor', 'state.db'), { strict: true });
  db.run("UPDATE goals SET snapshot=json_set(snapshot,'$.board.workspace.coordinator.pid',?)", [2 ** 32]);
  const before = store.view();
  expect(await statusCommand(root, store)).toMatchObject({
    kind: 'info', text: expect.stringMatching(/owner_unknown[\s\S]*coordinator status is unknown[\s\S]*could not be verified as stopped/i),
  });
  await expect(reconcileEpoch(store, async () => { throw new Error('Unverified owner was bypassed.'); }))
    .rejects.toThrow(/previous coordinator may still be active/);
  expect(store.view()).toEqual(before);
});

windows('ownerless recovery distinguishes resuming the existing goal from orphaned pending work', async () => {
  const { root, store } = fixture();
  const clean = store.view();
  expect(await statusCommand(root, store)).toMatchObject({
    kind: 'info', text: expect.stringMatching(/continue the previous goal/i),
  });
  expect(store.view()).toEqual(clean);

  const prior = departed(root, `store.beginIntent({ ...actor, kind: 'initialization', attemptId: 'coordinator', opKey: 'pending',
    expectedRevision: store.view().workspace.goalRev }, { digest: 'a'.repeat(64) });`);
  // Simulate a damaged legacy shutdown: the intent remains, but its owner record is gone.
  using db = new Database(join(root, '.omp', 'conductor', 'state.db'), { strict: true });
  db.exec("UPDATE goals SET snapshot=json_remove(snapshot,'$.board.workspace.coordinator')");
  const current = open(root);
  const before = current.view();
  const pending = db.query('SELECT payload FROM workspace_receipts').all();
  expect(await statusCommand(root, current)).toMatchObject({
    kind: 'info', text: expect.stringMatching(/pending work has no verified previous owner/i),
  });
  await expect(reconcileEpoch(current, async () => { throw new Error('An orphaned intent was resolved.'); }))
    .rejects.toThrow(/no verified previous owner/i);
  expect(current.view()).toEqual(before);
  expect(current.view().workspace?.runEpoch).toBe(prior.runEpoch);
  expect(db.query('SELECT payload FROM workspace_receipts').all()).toEqual(pending);
});

windows('pending initialization retains the original epoch and only the restricted handle can resolve it', async () => {
  const { root } = fixture();
  const payload = { digest: 'a'.repeat(64) };
  const prior = departed(root, `store.beginIntent({ ...actor, kind: 'initialization', attemptId: 'coordinator', opKey: 'first',
    expectedRevision: store.view().workspace.goalRev }, ${JSON.stringify(payload)});`);
  const store = open(root);
  const stale = open(root);
  const actor = { goalId: prior.goalId, runEpoch: prior.runEpoch, actorSid: prior.session };
  expect(() => store.assertCoordinatorAdmission(prior)).toThrow(/Reconcile/);
  const pending = await reconcileEpoch(store, async lease => {
    expect(lease).toEqual(prior);
    expect(() => stale.assertLease(prior)).toThrow(/restricted/);
    expect(() => stale.receipt(actor, 'coordinator', 'first')).toThrow(/denied/);
    const before = store.view();
    expect(() => store.applyPlan(actor, 'new-plan', {}, () => ({ accepted: true }))).toThrow(ContributionError);
    expect(() => store.mutate(board => { board.paused = true; }, lease)).toThrow(ContributionError);
    expect(store.view()).toEqual(before);
    expect(store.receipt(actor, 'coordinator', 'new-plan')).toBeNull();
    return store.pendingInitialization(actor)?.state;
  });
  expect(pending).toMatchObject({ state: 'recovery_required', result: 'pending' });
  expect(store.view().workspace!.runEpoch).toBe(prior.runEpoch);
  expect(() => store.claimCoordinator('new')).toThrow(ContributionError);
  expect(store.view().workspace?.coordinator?.session).toBe(prior.session);
  const rotated = await reconcileEpoch(store, async () => {
    const intent = store.pendingInitialization(actor)!;
    // This receipt explicitly records no Git effects. A production initialization
    // with applied effects needs the verified baseline path instead.
    return store.abortInitialization(intent, { reason: 'Verified not executed' });
  });
  expect(rotated).toMatchObject({ state: 'rotated', runEpoch: prior.runEpoch + 1 });
  expect(() => stale.receipt(actor, 'coordinator', 'first')).toThrow(/actor is not current/);
  const next = store.claimCoordinator('new');
  expect(next.runEpoch).toBe(prior.runEpoch + 1);
  expect(store.receipt({ ...next, actorSid: next.session }, 'coordinator', 'first')).toMatchObject({ state: 'aborted', runEpoch: prior.runEpoch });
});

windows.each([5, 6, 7, 8, firstContentObjectsFormat, currentGoalFormat] as const)('interrupted format-%d initialization follows its exact recovery protocol', async format => {
  const { root } = fixture();
  git(root, ['init', '--initial-branch=main', '--template=']).check();
  git(root, ['config', 'user.name', 'Fixture']).check();
  git(root, ['config', 'user.email', 'fixture@example.invalid']).check();
  git(root, ['config', 'commit.gpgsign', 'false']).check();
  const hooks = join(root, '.git', 'hooks');
  mkdirSync(hooks, { recursive: true });
  git(root, ['config', 'core.hooksPath', hooks]).check();
  const hook = join(hooks, 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho stop-first-initialization >&2\nexit 1\n', { mode: 0o755 });
  writeFileSync(join(root, 'source.txt'), 'Approved source\n');
  const approval = analyzeProject(root).initialization!.digest;
  const key = format === 5 ? `initialize:${approval}` : initializationIntentKey(approval, 1);
  const prior = departed(root, `
    store.beginIntent({ ...actor, kind: 'initialization', attemptId: 'coordinator', opKey: ${JSON.stringify(key)},
      expectedRevision: store.view().workspace.goalRev }, { digest: ${JSON.stringify(approval)} });
    try {
      prepareBaseline(${JSON.stringify(root)}, ${JSON.stringify(approval)});
      throw new Error('Expected the test pre-commit hook to stop this attempt.');
    } catch (error) { if (!error.message.includes('stop-first-initialization')) throw error; }
  `);
  rmSync(hook);
  expect(analyzeProject(root).recovering).toBe(true);
  if (format !== currentGoalFormat) {
    using db = new Database(join(root, '.omp', 'conductor', 'state.db'), { strict: true });
    retainLooseFixtureObjects(root);
    if (format < firstInputHistoryFormat) db.run("UPDATE goals SET format=?,snapshot=json_remove(snapshot,'$.board.workspace.inputHistory')", [format]);
    else db.run('UPDATE goals SET format=?', [format]);
    const stored = () => db.query('SELECT format,snapshot FROM goals').get();
    const before = stored();
    const store = open(root);
    const expected = new RegExp(`Git initialization.*\\/reconcile.*original format ${format}`);
    expect(epochRecoveryStatus(store)?.blockers.join(' ')).toMatch(expected);
    expect(() => store.assertCoordinatorAdmission()).toThrow(expected);
    await expect(reconcileWorkspace(store)).rejects.toThrow(expected);
    await expect(recoverApprovedStartup(store, approval)).rejects.toThrow(expected);
    expect(stored()).toEqual(before);
    expect(git(root, ['rev-parse', '--verify', 'HEAD']).code).not.toBe(0);
    return;
  }
  const store = open(root);
  const before = store.view().workspace!;
  await expect(reconcileWorkspace(store)).rejects.toThrow(/Restart with --approve-init/);
  await expect(recoverApprovedStartup(store, 'a'.repeat(64))).rejects.toThrow(/does not match/);
  expect(git(root, ['rev-parse', '--verify', 'HEAD']).code).not.toBe(0);
  expect(store.view().workspace!.runEpoch).toBe(before.runEpoch);
  await recoverApprovedStartup(store, approval);
  const head = git(root, ['rev-parse', 'HEAD']).text();
  expect(git(root, ['rev-list', '--count', 'HEAD']).text()).toBe('1');
  expect(store.baseline().initialization).toMatchObject({ plan: approval, head });
  const next = store.claimCoordinator('replacement');
  expect(next.runEpoch).toBe(prior.runEpoch + 1);
  expect(store.receipt({ ...next, actorSid: next.session }, 'coordinator', key)).toMatchObject({
    state: 'succeeded', result: { plan: approval, head },
  });
  await recoverApprovedStartup(store, approval);
  expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(head);
});

windows('format-6 recovery retires the original detached execution before new-format admission', async () => {
  const { root, store: initial } = fixture();
  git(root, ['init', '--initial-branch=main', '--template=']).check();
  writeFileSync(join(root, 'source.txt'), 'Detached execution base\n');
  git(root, ['add', 'source.txt']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'base']).check();
  initial.setBaseline(prepareBaseline(root));
  const prior = departed(root, `store.mutate(board => {
    const claim = beginExecution(board, { name: 'UpdateSource', parentSid: lease.session });
    bindAttempt(board, startAttempt(board, claim, 'mount', 'original-view'), 'originating-expert');
    const active = board.executions[0].active;
    delete active.roleSource;
    delete active.goalRevision;
    delete active.conditionRevisions;
  }, lease);`);
  using db = new Database(join(root, '.omp', 'conductor', 'state.db'), { strict: true });
  retainLooseFixtureObjects(root);
  removeFixtureVersionRefs(db);
  db.exec("UPDATE goals SET format=6,snapshot=json_remove(snapshot,'$.board.workspace.inputHistory')");
  const store = open(root);
  const saved = store.view().executions![0].active!;
  expect(epochRecoveryStatus(store)).toMatchObject({ format: 6, attempts: [{ attemptId: saved.attemptId, member: 'UpdateSource' }] });
  expect(() => store.claimCoordinator('too-early')).toThrow(/already has a coordinator/);
  const reconciled = await reconcileWorkspace(store);
  expect(reconciled).toMatchObject({ state: 'rotated', runEpoch: prior.runEpoch + 1 });
  expect(db.query('SELECT format FROM goals').get()).toEqual({ format: 6 });
  expect(store.view().executions![0]).toMatchObject({ history: [{ attemptId: saved.attemptId, state: 'interrupted' }] });
  const next = store.claimCoordinator('replacement');
  expect(next.runEpoch).toBe(prior.runEpoch + 1);
  expect(store.view().executions![0].active).toBeUndefined();
  expect(store.view().executions![0].history).toMatchObject([
    { attemptId: saved.attemptId, runEpoch: prior.runEpoch, roleSource: { kind: 'task', name: 'task' } },
  ]);
});

windows('a sealed handoff can only replay its original receipt and a successor can read it without reacquiring authority', async () => {
  const { root } = fixture();
  const prior = departed(root, `
    const attempt = store.mutate(board => {
      board.workspace.head = 'base';
      const claim = beginExecution(board, { name: 'UpdateSource', parentSid: lease.session });
      return bindAttempt(board, startAttempt(board, claim, 'mount', 'original-view'), 'originating-expert');
    }, lease);
    store.applyHandoff({ ...actor, actorSid: attempt.sid, kind: 'handoff', attemptId: attempt.attemptId, opKey: 'handoff',
      authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity,
      expectedRevision: store.view().workspace.goalRev }, { report: 'submitted' }, board => {
        closeAttempt(board, attempt, 'submit', 'Finished', ['verified evidence']);
        return { published: 'first-result' };
      });`);
  const store = open(root);
  const attemptId = store.view().executions![0].history[0].attemptId!;
  const expert = { goalId: prior.goalId, runEpoch: prior.runEpoch, actorSid: 'originating-expert' };
  const written = store.receipt(expert, attemptId, 'handoff')!;
  const mustNotRun = () => { throw new Error('A sealed handoff tried to publish again.'); };
  expect(store.applyHandoff(written, { report: 'submitted' }, mustNotRun)).toEqual(written);
  expect(() => store.applyHandoff(written, { report: 'changed' }, mustNotRun)).toThrow(/KEY_REUSED/);
  expect(() => store.applyHandoff({ ...written, opKey: 'new' }, { report: 'submitted' }, mustNotRun)).toThrow(/coordinator process/);
  expect(() => store.receipt({ ...expert, actorSid: 'other-expert' }, attemptId, 'handoff')).toThrow(/access denied/);
  await reconcileEpoch(store, async () => null);
  expect(() => store.receipt(expert, attemptId, 'handoff')).toThrow(/actor is not current/);
  const next = store.claimCoordinator('successor');
  expect(store.receipt({ goalId: next.goalId, runEpoch: next.runEpoch, actorSid: next.session }, attemptId, 'handoff'))
    .toEqual(written);
  expect(store.view().executions![0].history).toHaveLength(1);
});

windows('recovering an already-closed goal preserves the exact final receipt and leaves admission closed', async () => {
  const { root } = fixture();
  const prior = departed(root, `store.applyPlan(actor, 'finish', { message: 'Verified work' }, board => {
    board.closed = true;
    return { verified: 'exact-result' };
  });`);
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

windows.each([
  [4, 'Git delivery'], [4, 'worktree publication'], [5, 'Git delivery'], [5, 'worktree publication'], [5, 'draft repair'],
] as const)('format-%d pending %s must use the original recovery protocol', async (format, kind) => {
  const { root } = fixture();
  const effect = kind === 'Git delivery'
    ? `board.delivery = { state: 'pending', freezeId: 'old-candidate', key: 'old-finish', input: { action: 'finish' } };`
    : kind === 'worktree publication'
      ? `board.publicationPending = { batchId: 'old-batch', sourceGroup: 'source', mainRev: 'original', state: 'applying' };`
      : `board.tickets = [{ id: 'old', history: [], pendingCancellation: 'draft' }];`;
  const prior = departed(root, `store.mutate(board => { ${effect} }, lease);`);
  using db = new Database(join(root, '.omp', 'conductor', 'state.db'), { strict: true });
  if (format === 4) {
    db.exec(`UPDATE goals SET format=4, snapshot=json_set(json_remove(snapshot,'$.board.workspace.inputHistory'),
      '$.board.workspace.phase','P1','$.board.workspace.p2',json('true'))`);
  } else db.exec("UPDATE goals SET format=5,snapshot=json_remove(snapshot,'$.board.workspace.inputHistory')");
  const read = () => db.query('SELECT format,snapshot FROM goals').get();
  const before = read();
  const store = open(root);
  const expected = new RegExp(`${kind}.*original format ${format}`);
  expect(epochRecoveryStatus(store)?.blockers.join(' ')).toMatch(expected);
  expect(() => store.assertCoordinatorAdmission()).toThrow(expected);
  await expect(reconcileWorkspace(store)).rejects.toThrow(expected);
  expect(read()).toEqual(before);
  expect(store.view().workspace).toMatchObject({ runEpoch: prior.runEpoch, coordinator: { session: prior.session } });
});

windows('recovery only aborts a stopped writeback that did not prepare a worktree effect', async () => {
  const { root, store } = fixture();
  git(root, ['init', '--initial-branch=main', '--template=']).check();
  writeFileSync(join(root, 'source.txt'), 'base\n');
  git(root, ['add', 'source.txt']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'base']).check();
  const baseline = prepareBaseline(root);
  store.setBaseline(baseline);
  const prior = departed(root, '');
  using db = new Database(join(root, '.omp', 'conductor', 'state.db'), { strict: true });
  retainLooseFixtureObjects(root);
  removeFixtureVersionRefs(db);
  db.exec("UPDATE goals SET format=5,snapshot=json_remove(snapshot,'$.board.workspace.inputHistory')");
  const current = open(root).view().workspace!;
  db.run('INSERT INTO workspace_receipts VALUES (?,?,?,?)', [prior.goalId, 'coordinator', 'writeback',
    JSON.stringify({ ...prior, actorSid: prior.session, kind: 'writeback', attemptId: 'coordinator', opKey: 'writeback',
      rootIdentity: current.rootIdentity, expectedRevision: current.goalRev, state: 'pending',
      payload: { batchIds: ['original'] }, payloadDigest: 'b'.repeat(64) })]);
  const recovery = open(root);
  await expect(reconcileWorkspace(recovery)).resolves.toMatchObject({ state: 'rotated' });
  const next = recovery.claimCoordinator('next');
  const receipt = recovery.receipt({ ...next, actorSid: next.session }, 'coordinator', 'writeback');
  expect(receipt).toMatchObject({ state: 'aborted', runEpoch: prior.runEpoch, payload: { batchIds: ['original'] },
    result: { reason: 'Stopped before durable preparation; no worktree publication was issued.' } });
  expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(baseline.head);
  expect(recovery.view()).not.toHaveProperty('delivery');
});

