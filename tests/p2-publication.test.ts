import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directoryIdentity, git, identity } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { fragmentHistory, readLedger, recoverGroup } from '../src/workspace/checkpoints.ts';
import { beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { reconcileEpoch } from '../src/storage/epoch-recovery.ts';
import { externalInputs, realInputs } from '../src/storage/input-history.ts';
import { readVersionRefs } from '../src/storage/version-refs.ts';
import { revokeChangedGoalInputs } from '../src/planning/control.ts';
import { bindAttempt, closeAttempt, createPlanGroup, planExecution, startAttempt, type SharedAssignment } from '../src/planning/plan.ts';
import { reconcilePublication } from '../src/publication/publication-recovery.ts';
import { reconcileRealInputs } from '../src/publication/external-input.ts';
import { publicationPlan } from '../src/publication/publication-state.ts';
import { assertWorktreePublicationClear, publishContribution, type PublicationPayload } from '../src/publication/publication.ts';
import { mountWorkspace, type Workspace } from '../src/workspace/workspace.ts';
import { openWorkspaceStore, type WorkspaceIntent, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { fileURLToPath } from 'node:url';
import { beginExecution } from './execution-fixture.ts';
import { cycleWorkspaceRefs, posixP2, waitForReleasedWriters, waitForStoppedProvider } from './p2-recovery-fixture.ts';

const fixture = { 'dead.txt': 'retire this\n', 'independent.txt': 'still independent\n', 'move.txt': 'retain identity\n', 'x.txt': 'x=0\n',
  'y.txt': 'y=0\nunchanged section\nrepair=0\n', 'z.txt': 'z=0\n' };
const userY = (value: string) => fixture['y.txt'].replace('y=0', `y=${value}`);
const userCreated = 'a-user.txt';
const userCreatedDraft = 'team edited the user-created file\n';
const payload: PublicationPayload = { outcome: 'ready', summary: 'Publication recovery fixture', evidence: ['fixture inputs reviewed'] };
const { CONDUCTOR_PUBLICATION_CRASH: crashArgs } = process.env;
const mode = process.env.OMP_CONDUCTOR_TEST_MODE === 'local' ? 'local' : 'isolated';
const enabled = process.env.OMP_CONDUCTOR_LIVE === '1' && !crashArgs;
const windows = process.platform === 'win32';
const live = test.skipIf(!enabled || (!windows && !posixP2));
const windowsLive = test.skipIf(!enabled || !windows);
const CRASHED = 71;

function intentFor(store: WorkspaceStore, attempt: SharedAssignment, opKey = 'original') {
  const ws = store.view().workspace!;
  return { goalId: ws.goalId, runEpoch: ws.runEpoch, actorSid: attempt.sid!, kind: 'contribution',
    expectedRevision: ws.goalRev, attemptId: attempt.attemptId, opKey, authRev: attempt.authRev,
    mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity } satisfies WorkspaceIntent;
}

async function save(store: WorkspaceStore, workspace: Workspace, attempt: SharedAssignment, paths: string[], write: () => void) {
  const call = crypto.randomUUID();
  await beginOperation(store, workspace, attempt, call, paths);
  write();
  await waitForReleasedWriters(workspace, attempt.group);
  const result = await endOperation(store, workspace, attempt, call, true);
  if (result.status !== 'succeeded') throw new Error(`Fixture save did not settle: ${JSON.stringify(result)}`);
}

async function crashExecutor(root: string, point: string, simple: boolean) {
  const store = openWorkspaceStore(root, mode);
  store.start('Recover protected writes');
  const lease = store.claimCoordinator('previous');
  const baseline = prepareBaseline(root);
  store.setBaseline(baseline, lease);
  if (point === 'user-created-witness') {
    writeFileSync(join(root, userCreated), 'externally created after baseline\n');
    await reconcileRealInputs(store, { lease, paths: [userCreated] });
  }
  const attempts = store.mutate(board => {
    const names = ['PrimaryWriter', 'TeammateWriter'];
    if (point === 'superseded-verified') {
      board.goalPlan = { text: 'Recover the primary result.', revision: 1, conditions: [
        { id: 'primary', text: 'Original requirement.', memberNames: ['PrimaryWriter'], revision: 1 },
      ] };
    }
    createPlanGroup(board, 'source', { memberNames: names });
    createPlanGroup(board, 'consumer');
    return names.map(name => beginExecution(board, { name, parentSid: lease.session }));
  }, lease);
  const instance = crypto.randomUUID();
  store.mutate(board => { board.workspace!.provider = { state: 'starting', instance }; }, lease);
  const workspace = await mountWorkspace(baseline, lease.runEpoch, { instance, onSpawn: process => {
    store.mutate(board => { board.workspace!.provider = { state: 'starting', instance, ...process }; }, lease);
  } });
  try {
    const { mountRoot, rootIdentity } = await workspace.status();
    store.mutate(board => {
      const provider = board.workspace!.provider!;
      board.workspace!.provider = { state: 'mounted', instance, pid: provider.pid!, identity: provider.identity, mountRoot, rootIdentity };
    }, lease);
    const mounted = await recoverGroup(store, workspace, 'source');
    const [a, b] = store.mutate(board => attempts.map(attempt =>
      bindAttempt(board, startAttempt(board, attempt, mounted.cwd, mounted.rootIdentity), `fixture-${attempt.id}`)), lease);
    if (!a || !b) throw new Error('Fixture attempts were not bound.');
    await save(store, workspace, b, ['z.txt'], () => writeFileSync(join(mounted.cwd, 'z.txt'), 'teammate draft\n'));
    const firstPath = point === 'user-created-witness' ? userCreated : 'x.txt';
    const firstText = point === 'user-created-witness' ? userCreatedDraft : 'x=1\n';
    await save(store, workspace, a, [firstPath], () => writeFileSync(join(mounted.cwd, firstPath), firstText));
    await save(store, workspace, a, ['y.txt'], () => writeFileSync(join(mounted.cwd, 'y.txt'), userY('1')));
    if (!simple) {
      await save(store, workspace, a, ['dead.txt'], () => rmSync(join(mounted.cwd, 'dead.txt')));
      await save(store, workspace, a, ['move.txt', 'renamed.txt'], () => {
        renameSync(join(mounted.cwd, 'move.txt'), join(mounted.cwd, 'renamed.txt'));
      });
      await save(store, workspace, a, ['added.txt'], () => writeFileSync(join(mounted.cwd, 'added.txt'), 'new file\n'));
    }
    const intent = intentFor(store, a);
    writeFileSync(join(root, '.omp', 'conductor', 'fixture-intent.json'), JSON.stringify(intent));
    const update = store.updateContribution.bind(store);
    const readPlan = () => store.read((board, db) => board.publicationPending && publicationPlan(db, lease.goalId, board.publicationPending.batchId));
    if (point === 'unissued-aborted') {
      const status = workspace.status.bind(workspace);
      workspace.status = async () => {
        if (readPlan()?.state === 'prepared') throw new Error('Fixture provider failed before the first disk operation.');
        return status();
      };
    }
    store.updateContribution = (...args) => {
      const prior = readPlan();
      // This hook sits between the native write and the durable effect witness.
      if (point === 'effect-gap' && prior?.inFlight === 0 && !prior.recovery?.witness && !args[2] &&
        readFileSync(join(root, 'x.txt'), 'utf8') === 'x=1\n') process.exit(CRASHED);
      const receipt = update(...args);
      const plan = readPlan();
      if (point === 'aba-prefix' && plan?.receipts.length === 1 && plan.inFlight === undefined) {
        store.mutate((board, db) => cycleWorkspaceRefs(db, board, baseline), lease);
        process.exit(CRASHED);
      }
      if (point === 'superseded-verified' && plan?.receipts.length && plan.receipts.length === plan.items.length) {
        store.mutate(board => {
          const original = board.goalPlan!;
          board.goalPlan = { ...original, revision: 2,
            conditions: [{ ...original.conditions[0]!, revision: 2, text: 'Superseding requirement.' }] };
          revokeChangedGoalInputs(board, 2);
        }, lease);
        process.exit(CRASHED);
      }
      if (point === 'cancelled-prefix' && plan?.receipts.length === 1 && plan.inFlight === undefined) {
        const now = Date.now();
        store.editPreparations(lease, rows => rows.push({
          id: 'cancelled-publication-job', goalId: lease.goalId, runEpoch: lease.runEpoch, parentSid: a.parentSid!,
          ownerId: lease.session, member: a.member, callId: 'publication-fixture', itemIndex: 0, name: a.member,
          role: 'expert', group: a.group, phase: 'cleaning', stage: 'draining', requestedAt: now, progressAt: now,
          executionId: a.id, attemptId: a.attemptId, admittedAt: now, cancelRequestedAt: now, outstanding: ['child'],
        }));
        process.exit(CRASHED);
      }
      if (plan && ((point === 'retired-verified' && plan.receipts.length === plan.items.length) ||
        (point === 'retired-prefix' && plan.receipts.length === 1))) {
        store.mutate(board => {
          // Recreate an archived producer from before closeAttempt checked the
          // issued journal. Actual publication, disk proofs and recovery are used.
          const pending = board.publicationPending!;
          const issued = pending.issuedAttemptIds;
          delete pending.issuedAttemptIds;
          closeAttempt(board, a, 'blocked', 'Prior expert reported a blocked handoff.', ['fixture report']);
          pending.issuedAttemptIds = issued;
        }, lease);
        process.exit(CRASHED);
      }
      if (plan && ((point === 'prepared' && plan.state === 'prepared') ||
        (point === 'issued' && plan.inFlight === 0 && !plan.recovery?.witness) ||
        ((point === 'witness' || point === 'user-created-witness') && plan.inFlight === 0 && !!plan.recovery?.witness) ||
        (point === 'prefix' && plan.receipts.length === 1) ||
        (point === 'verified' && plan.receipts.length === plan.items.length))) process.exit(CRASHED);
      if ((point === 'committed' && receipt.state === 'succeeded') ||
        (point === 'unissued-aborted' && prior?.state === 'prepared' && !plan && receipt.state === 'aborted')) process.exit(CRASHED);
      return receipt;
    };
    const receipt = await publishContribution(store, workspace, a, intent,
      point === 'retired-verified' || point === 'superseded-verified' ? { ...payload, outcome: 'submit' } : payload);
    throw new Error(`Did not reach fault point ${point}: ${JSON.stringify(receipt.result)}`);
  } finally { await workspace.close(); store.close(); }
}

async function crashDuringSeal(root: string, phase: 'before-seal' | 'after-seal', approval: string) {
  const store = openWorkspaceStore(root, mode);
  try {
    const lease = store.beginEpochRecovery(() => {})!;
    const mutate = store.mutate.bind(store);
    let writes = 0;
    store.mutate = (change, owner, options) => {
      if (options?.publicationRecovery && ++writes === 2 && phase === 'before-seal') process.exit(CRASHED);
      const result = mutate(change, owner, options);
      if (options?.publicationRecovery && phase === 'after-seal' && !store.view().publicationPending) process.exit(CRASHED);
      return result;
    };
    throw new Error(`Did not reach ${phase}: ${JSON.stringify(await reconcilePublication(store, lease, approval))}`);
  } finally { store.close(); }
}

if (crashArgs) test('child executes protected publication until the designated crash', async () => {
  const [root, point, argument] = JSON.parse(crashArgs) as [string, string, boolean | string];
  if ((point === 'before-seal' || point === 'after-seal') && typeof argument === 'string') {
    await crashDuringSeal(root, point, argument);
  } else await crashExecutor(root, point, argument === true);
}, 15_000);

async function crash(root: string, point: string, argument: boolean | string) {
  const child = Bun.spawn([process.execPath, 'test', fileURLToPath(import.meta.url), '-t', '^child executes'],
    { stdout: 'ignore', stderr: 'pipe', env: { ...process.env, CONDUCTOR_PUBLICATION_CRASH: JSON.stringify([root, point, argument]) } });
  const stderr = await new Response(child.stderr).text();
  if (await child.exited !== CRASHED) throw new Error(stderr);
}

async function withCrash(point: string, simple: boolean,
  run: (root: string, store: WorkspaceStore, intent: WorkspaceIntent,
    before: { replaced: string; moved: string } | false) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'conductor-p2-publication-')));
  let store: WorkspaceStore | undefined;
  try {
    git(root, ['init', '-b', 'fixture']).check();
    for (const [path, bytes] of Object.entries(fixture)) writeFileSync(join(root, path), bytes);
    git(root, ['add', ...Object.keys(fixture)]).check();
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'baseline']).check();
    const before = posixP2 && !simple && {
      replaced: identity(statSync(join(root, 'x.txt'), { bigint: true })),
      moved: identity(statSync(join(root, 'move.txt'), { bigint: true })),
    };
    await crash(root, point, simple);
    const intent = JSON.parse(readFileSync(join(root, '.omp', 'conductor', 'fixture-intent.json'), 'utf8')) as WorkspaceIntent;
    store = openWorkspaceStore(root, mode);
    await waitForStoppedProvider(store);
    await run(root, store, intent, before);
  } finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
}

for (const point of ['prepared', 'issued', 'witness', 'prefix', 'verified', 'committed']) {
  live(`T-A115: recover real add/replace/move/delete after ${point}`, async () => {
    await withCrash(point, false, async (root, store, intent, before) => {
      const baseline = store.baseline();
      const index = readFileSync(baseline.repository.indexPath);
      const head = git(root, ['rev-parse', 'HEAD']).text();
      expect(store.view().workspace!.head === baseline.tree).toBe(point !== 'committed');
      const lease = store.beginEpochRecovery(() => {})!;
      const published = await reconcilePublication(store, lease);
      expect(published).toMatchObject({ state: 'published', receipt: { state: 'succeeded' } });
      const again = await reconcilePublication(store, lease);
      expect(again.receipt).toEqual(published.receipt);
      expect(store.beginIntent(intent, payload)).toEqual({ created: false, receipt: published.receipt! });
      expect(store.view().publications).toHaveLength(1);
      expect(store.view().sealedBatches).toHaveLength(1);
      expect(store.view().worktreeWritebacks).toBeUndefined();
      expect(readFileSync(join(root, 'x.txt'), 'utf8')).toBe('x=1\n');
      expect(readFileSync(join(root, 'y.txt'), 'utf8')).toBe(userY('1'));
      expect(readFileSync(join(root, 'added.txt'), 'utf8')).toBe('new file\n');
      expect(readFileSync(join(root, 'renamed.txt'), 'utf8')).toBe(fixture['move.txt']);
      expect(existsSync(join(root, 'dead.txt'))).toBe(false);
      expect(existsSync(join(root, 'move.txt'))).toBe(false);
      if (before) {
        expect(baseline.rootIdentity).toBe(directoryIdentity(root));
        const replaced = identity(statSync(join(root, 'x.txt'), { bigint: true }));
        const moved = identity(statSync(join(root, 'renamed.txt'), { bigint: true }));
        expect(replaced).not.toBe(before.replaced);
        expect(moved).toBe(before.moved);
        const { diskReceipts } = store.view().publications![0]!;
        expect(diskReceipts).toContainEqual(expect.objectContaining({ path: 'x.txt', operation: 'replace',
          beforeIdentity: before.replaced, afterIdentity: replaced, parentIdentity: baseline.rootIdentity }));
        expect(diskReceipts).toContainEqual(expect.objectContaining({ path: 'renamed.txt',
          afterIdentity: moved, movePeer: 'move.txt', parentIdentity: baseline.rootIdentity }));
      }
      expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(head);
      expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
      expect(store.view().publications![0]!.attemptIds).toEqual([intent.attemptId]);
      expect(readFileSync(join(root, 'z.txt'), 'utf8')).toBe(fixture['z.txt']);
      assertWorktreePublicationClear(baseline);
    });
  }, 25_000);
}

windowsLive('T-A116: desired bytes without an effect witness do not establish authorship or unlock later writes', async () => {
  await withCrash('effect-gap', true, async (root, store) => {
    const baseline = store.baseline();
    writeFileSync(join(root, 'y.txt'), userY('user'));
    const lease = store.beginEpochRecovery(() => {})!;
    const result = await reconcilePublication(store, lease);
    expect(result).toMatchObject({ state: 'recovery_required', items: [{ path: 'x.txt', state: 'unknown' }, { path: 'y.txt', state: 'external' }] });
    expect((await reconcilePublication(store, lease, 'cannot-approve-an-unknown')).state).toBe('recovery_required');
    expect(store.view().workspace!.head).toBe(baseline.tree);
    expect(store.view().publications).toBeUndefined();
    expect(readFileSync(join(root, 'y.txt'), 'utf8')).toBe(userY('user'));
  });
}, 25_000);

live('T-A116: a same-name replacement is not a trusted before-image, even with equal bytes', async () => {
  await withCrash('witness', true, async (root, store) => {
    // Change the stopped worktree before starting recovery, with no concurrent writer.
    const path = join(root, 'y.txt');
    const replacement = join(root, 'replacement.txt');
    const priorIdentity = statSync(path, { bigint: true }).ino;
    writeFileSync(replacement, fixture['y.txt']);
    rmSync(path);
    renameSync(replacement, path);
    expect(statSync(path, { bigint: true }).ino).not.toBe(priorIdentity);
    const lease = store.beginEpochRecovery(() => {})!;
    const status = await reconcilePublication(store, lease);
    expect(status).toMatchObject({ state: 'recovery_required', items: [
      { path: 'x.txt', state: 'applied' }, { path: 'y.txt', state: 'unknown' },
    ] });
    expect(readFileSync(path, 'utf8')).toBe(fixture['y.txt']);
    expect(store.view().workspace!.head).toBe(store.baseline().tree);
    expect(store.view().publications).toBeUndefined();
  });
}, 25_000);

live('the first unissued failure closes its receipt before a crash can strand the journal', async () => {
  await withCrash('unissued-aborted', true, async (root, store, intent) => {
    const x = join(root, 'x.txt'), y = join(root, 'y.txt');
    expect(readFileSync(x, 'utf8')).toBe(fixture['x.txt']);
    expect(readFileSync(y, 'utf8')).toBe(fixture['y.txt']);
    const receipt = store.receipt(intent, intent.attemptId, intent.opKey);
    expect(receipt).toMatchObject({ state: 'aborted', result: { disposition: 'blocked', reason: expect.stringContaining('before the first') } });
    expect(store.view().publicationPending).toBeUndefined();
    const recovery = await reconcileEpoch(store, owner => reconcilePublication(store, owner));
    expect(recovery).toMatchObject({ state: 'rotated', result: { state: 'aborted', receipt } });
    expect(store.view().publications).toBeUndefined();
    assertWorktreePublicationClear(store.baseline());
    expect(readFileSync(x, 'utf8')).toBe(fixture['x.txt']);
    expect(readFileSync(y, 'utf8')).toBe(fixture['y.txt']);
  });
}, 25_000);

live('already-verified writes settle for an archived expert without reopening or replacing its blocked report', async () => {
  await withCrash('retired-verified', true, async (root, store, intent) => {
    const lease = store.beginEpochRecovery(() => {})!;
    const x = join(root, 'x.txt'), y = join(root, 'y.txt');
    const stamp = statSync(x, { bigint: true }).mtimeNs;
    const recovered = await reconcilePublication(store, lease);
    expect(recovered).toMatchObject({ state: 'published', receipt: { state: 'succeeded', result: {
      disposition: 'published', worktreeApplied: true, sealed: false, issuerRetired: true, paths: ['x.txt', 'y.txt'],
    } } });
    const batch = store.view().sealedBatches![0]!;
    expect(batch.producerAttemptId).toBe(intent.attemptId);
    const execution = planExecution(store.view(), batch.ticketId);
    expect(execution.active).toBeUndefined();
    expect(execution.history).toMatchObject([{ attemptId: intent.attemptId, report: { outcome: 'blocked',
      summary: 'Prior expert reported a blocked handoff.' } }]);
    expect(readFileSync(x, 'utf8')).toBe('x=1\n');
    expect(readFileSync(y, 'utf8')).toBe(userY('1'));
    expect((await reconcilePublication(store, lease)).receipt).toEqual(recovered.receipt);
    expect(statSync(x, { bigint: true }).mtimeNs).toBe(stamp);
  });
}, 25_000);

live('recovery preserves already-issued effects without sealing a superseded condition', async () => {
  await withCrash('superseded-verified', true, async (root, store, intent) => {
    const lease = store.beginEpochRecovery(() => {})!;
    const x = join(root, 'x.txt'), y = join(root, 'y.txt');
    const stamp = statSync(x, { bigint: true }).mtimeNs;
    const recovered = await reconcilePublication(store, lease);
    expect(recovered).toMatchObject({ state: 'published', receipt: { state: 'succeeded', result: {
      worktreeApplied: true, sealed: false, issuerSuperseded: true, paths: ['x.txt', 'y.txt'],
      goalRevision: 1, conditionRevisions: { primary: 1 },
    } } });
    const batch = store.view().sealedBatches![0]!;
    expect(batch).toMatchObject({ producerAttemptId: intent.attemptId, goalRevision: 1,
      conditionRevisions: { primary: 1 }, issuerSuperseded: true });
    const execution = planExecution(store.view(), batch.ticketId);
    expect(execution.history.some(attempt => attempt.attemptId === intent.attemptId && attempt.state === 'sealed')).toBe(false);
    expect(readFileSync(x, 'utf8')).toBe('x=1\n');
    expect(readFileSync(y, 'utf8')).toBe(userY('1'));
    expect((await reconcilePublication(store, lease)).receipt).toEqual(recovered.receipt);
    expect(statSync(x, { bigint: true }).mtimeNs).toBe(stamp);
  });
}, 25_000);

live('a retired expert cannot write an unissued path but verified partial effects can be approved', async () => {
  await withCrash('retired-prefix', true, async (root, store) => {
    const lease = store.beginEpochRecovery(() => {})!;
    const x = join(root, 'x.txt'), y = join(root, 'y.txt');
    const stamp = statSync(x, { bigint: true }).mtimeNs;
    const inspected = await reconcilePublication(store, lease);
    expect(inspected).toMatchObject({ state: 'approval_required',
      items: [{ path: 'x.txt', state: 'applied' }, { path: 'y.txt', state: 'not_started' }] });
    expect(readFileSync(y, 'utf8')).toBe(fixture['y.txt']);
    expect(await reconcilePublication(store, lease, inspected.approval)).toMatchObject({ state: 'aborted_partial',
      receipt: { state: 'aborted', result: { worktreeApplied: true, paths: ['x.txt'] } } });
    expect(readFileSync(x, 'utf8')).toBe('x=1\n');
    expect(statSync(x, { bigint: true }).mtimeNs).toBe(stamp);
    expect(readFileSync(y, 'utf8')).toBe(fixture['y.txt']);
  });
}, 25_000);

live('an issued prefix with stale reference sequences cannot authorize more writes after restart', async () => {
  await withCrash('aba-prefix', true, async (root, store) => {
    const old = store.read((board, db) => readVersionRefs(db, board));
    const lease = store.beginEpochRecovery(() => {})!;
    const a = join(root, 'x.txt');
    const stamp = statSync(a, { bigint: true }).mtimeNs;
    const recovered = await reconcilePublication(store, lease);
    expect(recovered).toMatchObject({ state: 'recovery_required', reason: expect.stringContaining('unproven workspace movement'),
      items: [{ path: 'x.txt', state: 'applied' }, { path: 'y.txt', state: 'not_started' }] });
    expect((await reconcilePublication(store, lease)).state).toBe('recovery_required');
    store.read((board, db) => {
      expect(readVersionRefs(db, board)).toEqual(old);
      expect(board.publications).toBeUndefined();
      expect(realInputs(db, board)).toEqual([]);
    });
    expect(readFileSync(a, 'utf8')).toBe('x=1\n');
    expect(statSync(a, { bigint: true }).mtimeNs).toBe(stamp);
    expect(readFileSync(join(root, 'y.txt'), 'utf8')).toBe(fixture['y.txt']);
  });
}, 25_000);

live('recovery of a cancelled handoff verifies its issued write but does not issue the next one', async () => {
  await withCrash('cancelled-prefix', true, async (root, store, intent) => {
    const x = join(root, 'x.txt'), y = join(root, 'y.txt');
    const stamp = statSync(x, { bigint: true }).mtimeNs;
    const lease = store.beginEpochRecovery(() => {})!;
    const inspected = await reconcilePublication(store, lease);
    expect(inspected).toMatchObject({ state: 'approval_required', reason: expect.stringContaining('CANCELLED_WORK'),
      items: [{ path: 'x.txt', state: 'applied' }, { path: 'y.txt', state: 'not_started' }] });
    const result = await reconcilePublication(store, lease, inspected.approval);
    expect(result).toMatchObject({ state: 'aborted_partial', receipt: { state: 'aborted', result: {
      worktreeApplied: true, paths: ['x.txt'],
    } } });
    expect(store.beginIntent(intent, payload)).toEqual({ created: false, receipt: result.receipt! });
    expect((await reconcilePublication(store, lease)).receipt).toEqual(result.receipt);
    expect(store.read((board, db) => realInputs(db, board).flatMap(step => step.writebackId ? step.files.map(file => file.path) : [])))
      .toEqual(['x.txt']);
    expect(readFileSync(x, 'utf8')).toBe('x=1\n');
    expect(statSync(x, { bigint: true }).mtimeNs).toBe(stamp);
    expect(readFileSync(y, 'utf8')).toBe(fixture['y.txt']);
  });
}, 25_000);

live('partial recovery uses the confirmed real preimage of a file created by a user after baseline', async () => {
  await withCrash('user-created-witness', true, async (root, store) => {
    const original = join(root, userCreated);
    const stamp = statSync(original, { bigint: true }).mtimeNs;
    expect(readFileSync(original, 'utf8')).toBe(userCreatedDraft);
    writeFileSync(join(root, 'y.txt'), userY('external drift'));
    const lease = store.beginEpochRecovery(() => {})!;
    const inspected = await reconcilePublication(store, lease);
    expect(inspected).toMatchObject({ state: 'approval_required',
      items: [{ path: userCreated, state: 'applied' }, { path: 'y.txt', state: 'external' }] });
    const recovered = await reconcilePublication(store, lease, inspected.approval);
    expect(recovered).toMatchObject({ state: 'aborted_partial',
      receipt: { state: 'aborted', result: { worktreeApplied: true, paths: [userCreated] } } });
    const steps = store.read((board, db) => realInputs(db, board));
    expect(steps.flatMap(step => step.writebackId ? step.files.map(file => file.path) : [])).toEqual([userCreated]);
    expect(steps.at(-1)).toMatchObject({ previousRev: steps.at(-2)!.revision, files: [{ path: 'y.txt' }] });
    expect(readFileSync(original, 'utf8')).toBe(userCreatedDraft);
    expect(statSync(original, { bigint: true }).mtimeNs).toBe(stamp);
    expect(readFileSync(join(root, 'y.txt'), 'utf8')).toBe(userY('external drift'));
  });
}, 25_000);

windowsLive('a drift decision binds exact unissued bytes and never upgrades or repeats a partial handoff', async () => {
  await withCrash('witness', true, async (root, store, intent) => {
    const baseline = store.baseline();
    const index = readFileSync(baseline.repository.indexPath);
    const appliedStamp = statSync(join(root, 'x.txt'), { bigint: true }).mtimeNs;
    writeFileSync(join(root, 'y.txt'), userY('user'));
    let lease = store.beginEpochRecovery(() => {})!;
    const first = await reconcilePublication(store, lease);
    expect(first).toMatchObject({ state: 'approval_required',
      items: [{ path: 'x.txt', state: 'applied' }, { path: 'y.txt', state: 'external' }] });
    writeFileSync(join(root, 'y.txt'), userY('user again'));
    const second = await reconcilePublication(store, lease, first.approval);
    expect(second.state).toBe('approval_required');
    expect(second.approval).not.toBe(first.approval);
    expect(store.view().workspace!.head).toBe(baseline.tree);
    store.suspendEpochRecovery(lease);
    await crash(root, 'before-seal', second.approval!);
    expect(store.view().publicationPending?.batchId).toBe(second.batchId);
    await crash(root, 'after-seal', second.approval!);
    expect(store.view().publicationPending).toBeUndefined();
    lease = store.beginEpochRecovery(() => {})!;
    const ended = await reconcilePublication(store, lease, second.approval);
    expect(ended).toMatchObject({ state: 'aborted_partial', receipt: { state: 'aborted', result: {
      disposition: 'aborted_partial', batchId: second.batchId, paths: ['x.txt'],
    } } });
    expect(store.beginIntent(intent, payload)).toEqual({ created: false, receipt: ended.receipt! });
    expect((await reconcilePublication(store, lease, second.approval)).receipt).toEqual(ended.receipt);
    expect(store.read((board, db) => externalInputs(db, board).at(-1)?.recovery)).toMatchObject({
      batchId: second.batchId, diskReceipts: [{ path: 'x.txt' }],
    });
    expect(store.view().sealedBatches).toBeUndefined();
    expect(statSync(join(root, 'x.txt'), { bigint: true }).mtimeNs).toBe(appliedStamp);
    expect(readFileSync(join(root, 'y.txt'), 'utf8')).toBe(userY('user again'));
    expect(readFileSync(join(root, 'z.txt'), 'utf8')).toBe(fixture['z.txt']);
    expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
    assertWorktreePublicationClear(baseline);
    store.suspendEpochRecovery(lease);
    await expect(reconcileEpoch(store, async old => reconcilePublication(store, old))).resolves.toMatchObject({ state: 'rotated' });
    const next = store.claimCoordinator('new-epoch');
    const provider = await mountWorkspace(baseline, next.runEpoch);
    try {
      await reconcileRealInputs(store, { lease: next });
      const restored = await recoverGroup(store, provider, 'source');
      expect(readFileSync(join(restored.cwd, 'x.txt'), 'utf8')).toBe('x=1\n');
      expect(readFileSync(join(restored.cwd, 'y.txt'), 'utf8')).toBe(userY('user again'));
      expect(readFileSync(join(restored.cwd, 'z.txt'), 'utf8')).toBe('teammate draft\n');
      const pending = store.read((board, db) => fragmentHistory(readLedger(board, db, 'source')!));
      expect(pending.flatMap(fragment => fragment.files.map(file => file.path))).toEqual(['z.txt']);
      expect(store.view().publications).toBeUndefined();
      expect(readFileSync(join(root, 'y.txt'), 'utf8')).toBe(userY('user again'));
      expect(statSync(join(root, 'x.txt'), { bigint: true }).mtimeNs).toBe(appliedStamp);
    } finally { await provider.close(); }
  });
}, 30_000);
