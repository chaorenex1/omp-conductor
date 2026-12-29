import { expect, test } from 'bun:test';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, git } from '../src/baseline/baseline-git.ts';
import { reserveNativeBranch } from '../src/planning/plan.ts';
import { reconcilePublication } from '../src/publication/publication-recovery.ts';
import { preparePublication } from '../src/publication/publication-state.ts';
import { deliverTeam, readTeamDelivery, reconcileTeamDelivery } from '../src/publication/team-delivery.ts';
import { reconcileEpoch } from '../src/storage/epoch-recovery.ts';
import { openWorkspaceStore, type WorkspaceReceipt } from '../src/storage/workspace-store.ts';
import { processIdentity } from '../src/storage/process-identity.ts';
import { readVersionRefs } from '../src/storage/version-refs.ts';
import { saveBranch } from '../src/workspace/branch-state.ts';
import { ledgerTransaction, recoverGroup, writeState } from '../src/workspace/checkpoints.ts';
import { mountWorkspace, type Workspace } from '../src/workspace/workspace.ts';
import { deliveryRepository, deliveryTeam, saveMainline, type DeliveryTeam } from './fixtures/team-delivery.ts';

const base = 'alpha=0; beta=0; user=0\n';
const files = { 'a.txt': base, 'b.txt': 'original b\n', 'draft.txt': 'original draft\n' };
const bytes = (root: string, path: string) => readFileSync(join(root, path), 'utf8');
const supported = ['win32', 'linux', 'darwin'].includes(process.platform);
const child = process.env.CONDUCTOR_TEAM_DELIVERY_CRASH;
const live = test.skipIf(!supported || process.env.OMP_CONDUCTOR_LIVE !== '1' || !!child);
const recovery = test.skipIf(!supported || !!child);
const crashCode = 71;

live('two mounted teams stage and deliver disjoint batches without touching drafts, staged data, or Git HEAD', async () => {
  const root = deliveryRepository(files, path => {
    writeFileSync(join(path, 'a.txt'), 'existing staged bytes\n');
    git(path, ['add', 'a.txt']).check();
    writeFileSync(join(path, 'a.txt'), base);
    writeFileSync(join(path, 'untracked.txt'), 'existing untracked bytes\n');
  });
  const teams: DeliveryTeam[] = [];
  const mounts: Workspace[] = [];
  try {
    const a = deliveryTeam(root, 'Alpha'); teams.push(a);
    const b = deliveryTeam(root, 'Beta'); teams.push(b);
    const start = async ({ store, lease, baseline }: DeliveryTeam) => {
      const provider = await mountWorkspace(baseline, lease.runEpoch, {
        instance: crypto.randomUUID(), teamId: lease.goalId, onSpawn() {},
      });
      mounts.push(provider);
      return { provider, cwd: (await recoverGroup(store, provider, 'main')).cwd };
    };
    const [one, two] = await Promise.all([start(a), start(b)]);
    expect(one.cwd).not.toBe(two.cwd);
    const index = readFileSync(a.baseline.repository.indexPath);
    expect(bytes(one.cwd, 'a.txt')).toBe(base);
    expect(bytes(two.cwd, 'untracked.txt')).toBe('existing untracked bytes\n');
    writeFileSync(join(one.cwd, 'a.txt'), 'alpha=1; beta=0; user=0\n');
    writeFileSync(join(one.cwd, 'b.txt'), 'Alpha selected later\n');
    writeFileSync(join(one.cwd, 'draft.txt'), 'private coordinator draft\n');
    writeFileSync(join(two.cwd, 'a.txt'), 'alpha=0; beta=2; user=0\n');
    const branch = a.store.mutate(board => {
      board.workspace!.coordinatorMember = 'Coordinator';
      return reserveNativeBranch(board, { name: 'Expert', parentSid: a.lease.session, parentMember: 'Coordinator',
        role: 'developer', callId: 'fixture-task', spawnKey: 'fixture-expert' }).group;
    }, a.lease);
    const expert = (await recoverGroup(a.store, one.provider, branch)).cwd;
    writeFileSync(join(expert, 'draft.txt'), 'expert committed but not pushed\n');
    expect(await saveBranch(a.store, one.provider, a.lease, branch, 'Expert', undefined, 'preparation'))
      .toMatchObject({ state: 'saved', paths: ['draft.txt'] });
    expect(await saveBranch(a.store, one.provider, a.lease, 'main', 'Alpha', ['a.txt', 'b.txt'], 'prepare'))
      .toMatchObject({ state: 'saved', paths: ['a.txt', 'b.txt'] });
    expect(await saveBranch(b.store, two.provider, b.lease, 'main', 'Beta', ['a.txt'], 'prepare'))
      .toMatchObject({ state: 'saved', paths: ['a.txt'] });
    expect(bytes(root, 'a.txt')).toBe(base);
    expect(await deliverTeam(a.store, a.lease, ['a.txt'], 'batch')).toMatchObject({ state: 'delivered', written: ['a.txt'] });
    expect(bytes(two.cwd, 'a.txt')).toBe('alpha=0; beta=2; user=0\n');
    expect(await deliverTeam(b.store, b.lease, ['a.txt'], 'batch')).toMatchObject({ state: 'delivered', written: ['a.txt'] });
    expect(bytes(root, 'b.txt')).toBe(files['b.txt']);
    writeFileSync(join(root, 'a.txt'), 'alpha=1; beta=2; user=3\n');
    writeFileSync(join(one.cwd, 'a.txt'), 'alpha=4; beta=0; user=0\n');
    await saveBranch(a.store, one.provider, a.lease, 'main', 'Alpha', ['a.txt'], 'prepare-2');
    expect(await deliverTeam(a.store, a.lease, undefined, 'batch-2'))
      .toMatchObject({ state: 'delivered', written: ['a.txt', 'b.txt'], remaining: [] });
    expect(bytes(root, 'a.txt')).toBe('alpha=4; beta=2; user=3\n');
    expect(bytes(root, 'b.txt')).toBe('Alpha selected later\n');
    expect(bytes(root, 'draft.txt')).toBe(files['draft.txt']);
    expect(bytes(one.cwd, 'draft.txt')).toBe('private coordinator draft\n');
    expect(bytes(expert, 'draft.txt')).toBe('expert committed but not pushed\n');
    writeFileSync(join(two.cwd, 'a.txt'), 'alpha=9; beta=2; user=0\n');
    await saveBranch(b.store, two.provider, b.lease, 'main', 'Beta', ['a.txt'], 'prepare-2');
    expect(await deliverTeam(b.store, b.lease, ['a.txt'], 'overlap')).toMatchObject({ state: 'conflict', written: [], remaining: ['a.txt'],
      conflicts: [{ kind: 'overlap', path: 'a.txt' }] });
    expect(bytes(root, 'a.txt')).toBe('alpha=4; beta=2; user=3\n');
    expect(bytes(two.cwd, 'a.txt')).toBe('alpha=9; beta=2; user=0\n');

    writeFileSync(join(root, 'b.txt'), 'Alpha selected later; user appended text\n');
    renameSync(join(one.cwd, 'b.txt'), join(one.cwd, 'moved.txt'));
    expect(await saveBranch(a.store, one.provider, a.lease, 'main', 'Alpha', ['b.txt', 'moved.txt'], 'prepare-move'))
      .toMatchObject({ state: 'saved', paths: ['b.txt', 'moved.txt'] });
    expect(await deliverTeam(a.store, a.lease, ['moved.txt'], 'split-move'))
      .toMatchObject({ state: 'conflict', written: [], conflicts: [{ kind: 'move' }] });
    expect(bytes(root, 'b.txt')).toBe('Alpha selected later; user appended text\n');
    expect(await deliverTeam(a.store, a.lease, ['b.txt', 'moved.txt'], 'whole-move'))
      .toMatchObject({ state: 'delivered', written: ['b.txt', 'moved.txt'] });
    expect(bytes(root, 'moved.txt')).toBe('Alpha selected later; user appended text\n');
    expect(() => bytes(root, 'b.txt')).toThrow();
    expect(readFileSync(a.baseline.repository.indexPath)).toEqual(index);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(a.baseline.head);
  } finally {
    try { await Promise.all(mounts.map(mount => mount.close())); }
    finally {
      for (const team of teams) team.store.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 30_000);

if (child) test('child exits at a durable issuance boundary', async () => {
  const { root, point } = JSON.parse(child) as { root: string; point: 'prefix' | 'witness_gap' | 'legacy' };
  const { store, lease, baseline } = deliveryTeam(root, 'Interrupted');
  if (point === 'legacy') {
    const instance = crypto.randomUUID();
    const workspace = await mountWorkspace(baseline, lease.runEpoch, { instance, teamId: lease.goalId, onSpawn() {} });
    try {
      const mounted = await recoverGroup(store, workspace, 'main');
      store.mutate((board, db) => {
        const tx = ledgerTransaction(board, db, 'main');
        const checkpoint = tx.state.checkpoint!;
        const refs = readVersionRefs(db, board);
        const receipt: WorkspaceReceipt = {
          goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: 'historical-expert', attemptId: 'historical-work',
          expectedRevision: board.workspace!.goalRev, rootIdentity: mounted.rootIdentity, mountGeneration: tx.group.mountGeneration,
          kind: 'contribution', opKey: 'legacy-key', state: 'pending', payload: null, payloadDigest: digest('null'),
        };
        db.run('INSERT INTO workspace_receipts VALUES (?,?,?,?)', [receipt.goalId, receipt.attemptId, receipt.opKey, JSON.stringify(receipt)]);
        tx.state.fence = { kind: 'advance', epoch: lease.runEpoch, generation: tx.group.mountGeneration, token: 'original-fence' };
        writeState(tx);
        const { state: _state, payload: _payload, payloadDigest: _digest, ...intent } = receipt;
        preparePublication(board, db, { id: 'legacy-pending', kind: 'handoff', sourceGroup: 'main', intent,
          executor: { pid: process.pid, identity: processIdentity(process.pid), providerInstance: instance },
          expectedMain: refs.shared.revision, realRev: refs.real.revision, versionRefs: refs, treeRef: refs.shared.revision,
          workRev: tx.group.workRev, checkpointId: checkpoint.id, durableSeq: checkpoint.seq, fenceToken: 'original-fence',
          attemptIds: [], selected: [], remaining: [], checks: [], items: [], receipts: [],
          state: 'prepared', recovery: { files: [], authorities: [] } });
      }, lease);
    } finally { await workspace.close(); }
    process.exit(crashCode);
  }
  saveMainline({ store, lease, baseline }, { 'a.txt': 'team a\n', 'b.txt': 'team b\n',
    ...(point === 'witness_gap' && { 'draft.txt': 'unissued third path\n' }) });
  const mutate = store.mutate.bind(store);
  const recorded = () => store.read((_board, db) => {
    if (!db.query("SELECT 1 FROM sqlite_schema WHERE name='workspace_team_delivery_steps'").get()) return;
    return db.query<{ receipt: string | null }, [string]>(
      'SELECT receipt FROM workspace_team_delivery_steps WHERE goal_id=? ORDER BY position DESC').get(lease.goalId);
  });
  store.mutate = (...args) => {
    // The next mutation after the precondition is the post-effect witness.
    if (point === 'witness_gap' && recorded()?.receipt === null) {
      const count = store.read((_board, db) => db.query<{ n: number }, [string]>(
        'SELECT count(*) AS n FROM workspace_team_delivery_steps WHERE goal_id=?').get(lease.goalId)!.n);
      if (count === 2) process.exit(crashCode);
    }
    const result = mutate(...args);
    if (point === 'prefix' && recorded()?.receipt) process.exit(crashCode);
    return result;
  };
  throw new Error(`Delivery did not hit the crash boundary: ${JSON.stringify(await deliverTeam(store, lease, undefined, 'original'))}`);
}, 10_000);

async function crashDelivery(root: string, point: 'prefix' | 'witness_gap' | 'legacy') {
  const run = Bun.spawn([process.execPath, 'test', fileURLToPath(import.meta.url)], {
    env: { ...process.env, CONDUCTOR_TEAM_DELIVERY_CRASH: JSON.stringify({ root, point }) }, stdout: 'pipe', stderr: 'pipe',
  });
  const [code, stderr] = await Promise.all([run.exited, new Response(run.stderr).text()]);
  if (code !== crashCode) throw new Error(`Delivery executor exited ${code}: ${stderr}`);
}

recovery('stopped recovery keeps a confirmed prefix and replays only the unfinished paths at the original revision', async () => {
  const root = deliveryRepository(files);
  let store: ReturnType<typeof openWorkspaceStore> | undefined;
  try {
    await crashDelivery(root, 'prefix');
    store = openWorkspaceStore(root);
    const control = store;
    const teamId = control.view().workspace!.goalId;
    const originalRevision = control.view().workspace!.head;
    const recovered = await reconcileEpoch(control, lease => reconcileTeamDelivery(control, lease));
    expect(recovered).toMatchObject({ state: 'rotated',
      result: { state: 'partial', opKey: 'original', revision: originalRevision, written: ['a.txt'], remaining: ['b.txt'] } });
    expect(bytes(root, 'a.txt')).toBe('team a\n');
    expect(bytes(root, 'b.txt')).toBe(files['b.txt']);
    writeFileSync(join(root, 'a.txt'), 'user after the first effect\n');
    const stamp = statSync(join(root, 'a.txt'), { bigint: true }).mtimeNs;
    const lease = control.claimCoordinator('Retry');
    saveMainline({ store: control, lease, baseline: control.baseline() }, { 'b.txt': 'newer, not requested\n' });
    expect(await deliverTeam(control, lease, undefined, 'original')).toMatchObject({ state: 'delivered', revision: originalRevision,
      written: ['a.txt', 'b.txt'], remaining: [] });
    expect(bytes(root, 'a.txt')).toBe('user after the first effect\n');
    expect(statSync(join(root, 'a.txt'), { bigint: true }).mtimeNs).toBe(stamp);
    expect(bytes(root, 'b.txt')).toBe('team b\n');
    expect(control.read((_board, db) => readTeamDelivery(db, teamId, 'original'))?.revision).toBe(originalRevision);
  } finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
}, 20_000);

recovery('an unwitnessed replacement remains unknown without blocking another team on unrelated paths', async () => {
  const root = deliveryRepository(files);
  let store: ReturnType<typeof openWorkspaceStore> | undefined;
  let other: DeliveryTeam | undefined;
  try {
    await crashDelivery(root, 'witness_gap');
    store = openWorkspaceStore(root);
    const control = store;
    expect(bytes(root, 'a.txt')).toBe('team a\n');
    const result = await reconcileEpoch(control, lease => reconcileTeamDelivery(control, lease));
    expect(result).toMatchObject({ state: 'recovery_required',
      result: { state: 'recovery_required', written: ['a.txt'], accepted: ['a.txt'], remaining: ['b.txt', 'draft.txt'] } });
    expect(control.view().teamDeliveryPending).toMatchObject({ state: 'recovery_required' });
    expect(bytes(root, 'b.txt')).toBe('team b\n');
    expect(bytes(root, 'draft.txt')).toBe(files['draft.txt']);
    other = deliveryTeam(root, 'Still running');
    saveMainline(other, { 'b.txt': 'second team overlap\n', 'draft.txt': 'second team disjoint\n' });
    expect(await deliverTeam(other.store, other.lease, undefined, 'other'))
      .toMatchObject({ state: 'partial', written: ['draft.txt'], remaining: ['b.txt'] });
    expect(bytes(root, 'b.txt')).toBe('team b\n');
    expect(bytes(root, 'draft.txt')).toBe('second team disjoint\n');
  } finally {
    other?.store.close();
    store?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

live('stopped legacy prepared publications settle their original receipt without a fresh team delivery', async () => {
  const root = deliveryRepository(files);
  let store: ReturnType<typeof openWorkspaceStore> | undefined;
  let other: DeliveryTeam | undefined;
  try {
    await crashDelivery(root, 'legacy');
    const control = store = openWorkspaceStore(root);
    const previous = control.view().workspace!;
    other = deliveryTeam(root, 'Second active team');
    const stamp = statSync(join(root, 'a.txt'), { bigint: true }).mtimeNs;
    expect(await reconcileEpoch(control, lease => reconcilePublication(control, lease)))
      .toMatchObject({ state: 'rotated', result: { state: 'aborted', batchId: 'legacy-pending', receipt: {
        state: 'aborted', goalId: previous.goalId, opKey: 'legacy-key',
      } } });
    expect(control.view().teamDelivery).toBeUndefined();
    expect(control.view().publicationPending).toBeUndefined();
    expect(other.store.view().workspace?.coordinator?.session).toBe('Second active team');
    expect(bytes(root, 'a.txt')).toBe(base);
    expect(statSync(join(root, 'a.txt'), { bigint: true }).mtimeNs).toBe(stamp);
  } finally {
    other?.store.close();
    store?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 25_000);