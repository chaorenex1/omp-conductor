import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directoryIdentity, git, identity } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { revisionTree } from '../src/workspace/branch-state.ts';
import { fragmentHistory, readLedger, recoverGroup } from '../src/workspace/checkpoints.ts';
import { collaborationBoard } from '../src/collaboration/collaboration.ts';
import { contributionObjects } from '../src/collaboration/contribution-replay.ts';
import { beginOperation, endOperation } from '../src/collaboration/contributions.ts';
import { reconcileEpoch } from '../src/storage/epoch-recovery.ts';
import { teamProof } from '../src/delivery/freeze.ts';
import { bindAttempt, createPlanGroup, createPlanTicket, reservePlan, startAttempt, unblockPlanTicket, type SharedAssignment } from '../src/planning/plan.ts';
import { assertPublicationRepairsComplete, reconcilePublication, verifyRecoveryPublication } from '../src/publication/publication-recovery.ts';
import { publicationPlan, recoveredSourceSeed } from '../src/publication/publication-state.ts';
import { assertWorktreePublicationClear, publishContribution, type PublicationPayload } from '../src/publication/publication.ts';
import { mountWorkspace, type Workspace } from '../src/workspace/workspace.ts';
import { openWorkspaceStore, type WorkspaceIntent, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { fileURLToPath } from 'node:url';
import { posixP2, waitForReleasedWriters, waitForStoppedProvider } from './p2-recovery-fixture.ts';

const fixture = { 'dead.txt': 'retire this\n', 'independent.txt': 'still independent\n', 'move.txt': 'retain identity\n', 'x.txt': 'x=0\n',
  'y.txt': 'y=0\nunchanged section\nrepair=0\n', 'z.txt': 'z=0\n' };
const userY = (value: string) => fixture['y.txt'].replace('y=0', `y=${value}`);
const resources = [...Object.keys(fixture), 'added.txt', 'renamed.txt'];
const payload: PublicationPayload = { outcome: 'ready', summary: 'Publication recovery fixture', evidence: ['fixture inputs reviewed'] };
const roles = { writer: 'Fixture writer' };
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
  const ids = store.mutate(board => {
    createPlanGroup(board, 'source');
    createPlanGroup(board, 'consumer');
    return ['primary', 'teammate'].map((name, i) => createPlanTicket(board, { group: 'source', title: name,
      taskSummary: `Write${i}`, reviewSummary: `Review${i}`, brief: 'Edit within the fixture scope.', reviewer: '',
      role: 'writer', access: 'produce', criteria: ['Keep unrelated edits.'], resources: i ? ['z.txt'] : resources.filter(path => path !== 'z.txt'), depends: [],
    }, roles).id);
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
    const [a, b] = store.mutate((board, db) => reservePlan(board, db, ids, lease.session, roles).map(attempt =>
      bindAttempt(board, startAttempt(board, attempt, mounted.cwd, mounted.rootIdentity), `fixture-${attempt.id}`)), lease);
    if (!a || !b) throw new Error('Fixture attempts were not bound.');
    await save(store, workspace, b, ['z.txt'], () => writeFileSync(join(mounted.cwd, 'z.txt'), 'teammate draft\n'));
    await save(store, workspace, a, ['x.txt'], () => writeFileSync(join(mounted.cwd, 'x.txt'), 'x=1\n'));
    await save(store, workspace, a, ['y.txt'], () => writeFileSync(join(mounted.cwd, 'y.txt'), userY('1')));
    if (!simple) {
      await save(store, workspace, a, ['dead.txt'], () => rmSync(join(mounted.cwd, 'dead.txt')));
      await save(store, workspace, a, ['move.txt', 'renamed.txt'], () => {
        renameSync(join(mounted.cwd, 'move.txt'), join(mounted.cwd, 'renamed.txt'));
      });
      await save(store, workspace, a, ['added.txt'], () => writeFileSync(join(mounted.cwd, 'added.txt'), 'new file\n'));
    }
    const original = intentFor(store, a);
    writeFileSync(join(root, '.omp', 'conductor', 'fixture-intent.json'), JSON.stringify(original));
    const update = store.updateContribution.bind(store);
    const readPlan = () => store.read((board, db) => board.publicationPending && publicationPlan(db, lease.goalId, board.publicationPending.batchId));
    store.updateContribution = (...args) => {
      const prior = readPlan();
      // This hook sits between the native write and the durable effect witness.
      if (point === 'effect-gap' && prior?.inFlight === 0 && !prior.recovery?.witness && !args[2] &&
        readFileSync(join(root, 'x.txt'), 'utf8') === 'x=1\n') process.exit(CRASHED);
      const receipt = update(...args);
      const plan = readPlan();
      if (plan && ((point === 'prepared' && plan.state === 'prepared') ||
        (point === 'issued' && plan.inFlight === 0 && !plan.recovery?.witness) ||
        (point === 'witness' && plan.inFlight === 0 && !!plan.recovery?.witness) ||
        (point === 'prefix' && plan.receipts.length === 1) ||
        (point === 'verified' && plan.receipts.length === plan.items.length))) process.exit(CRASHED);
      return receipt;
    };
    const settle = store.settleContribution.bind(store);
    store.settleContribution = (...args) => {
      const receipt = settle(...args);
      if (point === 'committed' && receipt.state === 'succeeded') process.exit(CRASHED);
      return receipt;
    };
    const receipt = await publishContribution(store, workspace, a, original, payload);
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
  run: (root: string, store: WorkspaceStore, original: WorkspaceIntent, before: { replaced: string; moved: string } | false) => Promise<void>) {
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
    const original = JSON.parse(readFileSync(join(root, '.omp', 'conductor', 'fixture-intent.json'), 'utf8')) as WorkspaceIntent;
    store = openWorkspaceStore(root, mode);
    await waitForStoppedProvider(store);
    await run(root, store, original, before);
  } finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
}

for (const point of ['prepared', 'issued', 'witness', 'prefix', 'verified', 'committed']) {
  live(`T-A115: recover real add/replace/move/delete after ${point}`, async () => {
    await withCrash(point, false, async (root, store, original, before) => {
      const baseline = store.baseline();
      const index = readFileSync(baseline.repository.indexPath);
      const head = git(root, ['rev-parse', 'HEAD']).text();
      expect(store.view().workspace!.head === baseline.tree).toBe(point !== 'committed');
      const lease = store.beginEpochRecovery(() => {})!;
      const published = await reconcilePublication(store, lease);
      expect(published).toMatchObject({ state: 'published', receipt: { state: 'succeeded' } });
      const again = await reconcilePublication(store, lease);
      expect(again.receipt).toEqual(published.receipt);
      expect(store.beginIntent(original, payload)).toEqual({ created: false, receipt: published.receipt! });
      expect(store.view().publications).toHaveLength(1);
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
      const delivered = collaborationBoard(store, { groupId: 'source', view: 'changes' });
      expect(JSON.stringify(delivered).match(/"kind":"published"/g)).toHaveLength(1);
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

windowsLive('T-A120: third-value confirmation binds the exact scene and reconstructs the owner and the remaining drafts', async () => {
  await withCrash('witness', true, async (root, store, original) => {
    const baseline = store.baseline();
    const index = readFileSync(baseline.repository.indexPath);
    const appliedStamp = statSync(join(root, 'x.txt'), { bigint: true }).mtimeNs;
    writeFileSync(join(root, 'y.txt'), userY('user'));
    let lease = store.beginEpochRecovery(() => {})!;
    const first = await reconcilePublication(store, lease);
    expect(first).toMatchObject({ state: 'approval_required', items: [{ path: 'x.txt', state: 'applied' }, { path: 'y.txt', state: 'external' }],
      remaining: [expect.any(String)], conflicts: [{ changeId: expect.any(String), ticketId: expect.any(String), paths: ['y.txt'] }] });
    writeFileSync(join(root, 'y.txt'), userY('user again'));
    const second = await reconcilePublication(store, lease, first.approval);
    expect(second.state).toBe('approval_required');
    expect(second.approval).not.toBe(first.approval);
    expect(store.view().workspace!.head).toBe(baseline.tree);
    store.suspendEpochRecovery(lease);
    await crash(root, 'before-seal', second.approval!);
    expect(store.view().workspace!.head).toBe(baseline.tree);
    expect(store.view().publicationPending?.batchId).toBe(second.batchId);
    await crash(root, 'after-seal', second.approval!);
    expect(store.view().publicationPending).toBeUndefined();
    lease = store.beginEpochRecovery(() => {})!;
    const ended = await reconcilePublication(store, lease, second.approval);
    expect(ended).toMatchObject({ state: 'aborted_partial', receipt: { state: 'aborted', result: { disposition: 'aborted_partial' } } });
    expect(store.beginIntent(original, payload)).toEqual({ created: false, receipt: ended.receipt! });
    expect((await reconcilePublication(store, lease, second.approval)).receipt).toEqual(ended.receipt);
    expect(store.view().publications).toBeUndefined();
    expect(() => assertPublicationRepairsComplete(store.view())).toThrow('RECOVERY_REPAIR_REQUIRED');
    const receipts = store.read((board, db) => {
      const step = board.externalInputs![0]!;
      const prior = revisionTree(db, baseline, baseline.tree), next = revisionTree(db, baseline, step.revision);
      expect(contributionObjects(root).read(next.get('y.txt')!).toString()).toBe(userY('user again'));
      const tx = readLedger(board, db, 'source')!;
      const [draft] = fragmentHistory(tx);
      expect(draft).toMatchObject({ id: first.remaining![0], files: [{ path: 'z.txt' }] });
      expect(draft!.attemptId).not.toBe(original.attemptId);
      expect(recoveredSourceSeed(board, db, 'source')?.changes.map(row => row.path)).toEqual(['x.txt', 'y.txt', 'z.txt']);
      return verifyRecoveryPublication(db, board, step, prior, next);
    });
    expect(receipts).toMatchObject({ fragments: [{ attemptId: original.attemptId, files: [{ path: 'x.txt' }] }],
      diskReceipts: [{ path: 'x.txt' }] });
    expect(statSync(join(root, 'x.txt'), { bigint: true }).mtimeNs).toBe(appliedStamp);
    expect(readFileSync(join(root, 'y.txt'), 'utf8')).toBe(userY('user again'));
    expect(readFileSync(join(root, 'z.txt'), 'utf8')).toBe(fixture['z.txt']);
    expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
    const delivered = collaborationBoard(store, { groupId: 'source', view: 'changes' });
    expect(JSON.stringify(delivered).match(/A partial publication was terminated/g)).toHaveLength(1);
    assertWorktreePublicationClear(baseline);
    store.suspendEpochRecovery(lease);
    await expect(reconcileEpoch(store, async old => reconcilePublication(store, old))).resolves.toMatchObject({ state: 'rotated' });
    const next = store.claimCoordinator('new-epoch');
    const provider = await mountWorkspace(baseline, next.runEpoch);
    try {
      const restored = await recoverGroup(store, provider, 'source');
      expect(readFileSync(join(restored.cwd, 'x.txt'), 'utf8')).toBe('x=1\n');
      expect(readFileSync(join(restored.cwd, 'y.txt'), 'utf8')).toBe(userY('user again'));
      expect(readFileSync(join(restored.cwd, 'z.txt'), 'utf8')).toBe('teammate draft\n');
      const fresh = store.mutate((board, db) => {
        const ticket = board.tickets.find(row => row.history.some(attempt => attempt.attemptId === original.attemptId))!;
        unblockPlanTicket(board, ticket.id, ticket.version, 'The previous publication is sealed and the repaired source is available.', roles);
        const [attempt] = reservePlan(board, db, [ticket.id], next.session, roles);
        return bindAttempt(board, startAttempt(board, attempt!, restored.cwd, restored.rootIdentity), 'repair-author');
      }, next);
      await save(store, provider, fresh, ['independent.txt'], () => writeFileSync(join(restored.cwd, 'independent.txt'), 'independent landed\n'));
      const unrelated = await publishContribution(store, provider, fresh, intentFor(store, fresh, 'unrelated'), payload);
      expect(unrelated).toMatchObject({ state: 'succeeded', result: { paths: ['independent.txt'] } });
      const premature = await publishContribution(store, provider, fresh, intentFor(store, fresh, 'premature'),
        { ...payload, outcome: 'submit' });
      expect(premature).toMatchObject({ state: 'aborted', result: { code: 'RECOVERY_REPAIR_REQUIRED' } });
      expect(() => assertPublicationRepairsComplete(store.view())).toThrow('RECOVERY_REPAIR_REQUIRED');
      const fixed = userY('user again').replace('repair=0', 'repair=1');
      await save(store, provider, fresh, ['y.txt'], () => writeFileSync(join(restored.cwd, 'y.txt'), fixed));
      const repair = await publishContribution(store, provider, fresh, intentFor(store, fresh, 'repair'),
        { ...payload, outcome: 'submit' });
      expect(repair).toMatchObject({ state: 'succeeded', result: { sealed: true, paths: ['y.txt'] } });
      expect(store.view().publicationRepairs).toMatchObject([{ verifiedBy: expect.any(String), disputeIds: [expect.any(String)] }]);
      expect(collaborationBoard(store, { groupId: 'source', view: 'disputes' }).items).toContainEqual(expect.objectContaining({
        dispute: expect.objectContaining({ correlation: second.batchId, status: 'resolved' }),
      }));
      assertPublicationRepairsComplete(store.view());
      const proof = store.read((board, db) => teamProof(board, db, baseline));
      expect(proof.files.map(file => file.path)).toEqual(['independent.txt', 'x.txt', 'y.txt']);
      expect(contributionObjects(root).read(proof.files.find(file => file.path === 'y.txt')!.after!).toString())
        .toBe(fixture['y.txt'].replace('repair=0', 'repair=1'));
    } finally { await provider.close(); }
  });
}, 30_000);
