import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, git } from '../src/baseline/baseline-git.ts';
import { reserveNativeBranch } from '../src/planning/plan.ts';
import { reconcilePublication } from '../src/publication/publication-recovery.ts';
import { preparePublication } from '../src/publication/publication-state.ts';
import { deliverTeam, readTeamDelivery, reconcileTeamDelivery } from '../src/publication/team-delivery.ts';
import { reconcileEpoch } from '../src/storage/epoch-recovery.ts';
import { openWorkspaceStore, type WorkspaceReceipt, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { processIdentity } from '../src/storage/process-identity.ts';
import { readVersionRefs } from '../src/storage/version-refs.ts';
import { pushBranch, saveBranch } from '../src/workspace/branch-state.ts';
import { ledgerTransaction, recoverGroup, writeState } from '../src/workspace/checkpoints.ts';
import { mountWorkspace, type Workspace } from '../src/workspace/workspace.ts';
import { deliveryRepository, deliveryTeam, gitDeliveryTeam, saveMainline, type DeliveryTeam } from './fixtures/team-delivery.ts';
import { sandbox, withEnvironment } from './fixtures/git-baseline.ts';

const base = 'alpha=0; beta=0; user=0\n';
const files = { 'a.txt': base, 'b.txt': 'original b\n', 'draft.txt': 'original draft\n' };
const bytes = (root: string, path: string) => readFileSync(join(root, path), 'utf8');
const supported = ['win32', 'linux', 'darwin'].includes(process.platform);
const child = process.env.CONDUCTOR_TEAM_DELIVERY_CRASH;
const live = test.skipIf(!supported || process.env.OMP_CONDUCTOR_LIVE !== '1' || !!child);
const recovery = test.skipIf(!supported || !!child);
const crashCode = 71;
type CrashPoint = 'prefix' | 'witness_gap' | 'legacy' | 'contested' | 'move_prefix';
const moveFiles = { 'a-source.txt': 'A\n', 'b-source.txt': 'X\n' };
const contestedFiles = {
  'a.txt': 'prefix=0\n', 'already.txt': 'already=0\n', 'b.txt': 'resume=0\n',
  'conflicted.txt': 'overlap=0\n', 'race.txt': 'race=0\n',
};

function readGitState(root: string) {
  return {
    head: git(root, ['rev-parse', 'HEAD']).text(),
    branch: git(root, ['symbolic-ref', 'HEAD']).text(),
    staged: git(root, ['ls-files', '--stage', '-z']).check(),
    index: readFileSync(join(root, '.git', 'index')),
  };
}

// WinFsp pins TEMP while mounted. Keep it outside the protected repository's ancestry.
function withMountTemp<T>(temp: string, start: () => Promise<T>) {
  return withEnvironment({ TMP: temp, TEMP: temp, TMPDIR: temp }, start);
}

async function mountDelivery({ baseline, lease, store }: DeliveryTeam, temp: string) {
  const provider = await withMountTemp(temp, () => mountWorkspace(baseline, lease.runEpoch, {
    instance: crypto.randomUUID(), teamId: lease.goalId, onSpawn() {},
  }));
  try {
    return { provider, cwd: (await recoverGroup(store, provider, 'main')).cwd };
  } catch (error) {
    await provider.close();
    throw error;
  }
}

live('two mounted teams stage and deliver disjoint batches without touching drafts, staged data, or Git HEAD', async () => {
  using mountArea = sandbox();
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
    const [one, two] = await withMountTemp(mountArea.dir, () => Promise.all([start(a), start(b)]));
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
    expect(a.baseline.head).toBe(git(root, ['rev-parse', 'HEAD']).text());
  } finally {
    try { await Promise.all(mounts.map(mount => mount.close())); }
    finally {
      for (const team of teams) team.store.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 30_000);

live('teams on an unborn branch reuse real and previously delivered directories without adopting replacements', async () => {
  using area = sandbox();
  const root = area.folder();
  const temp = area.folder('mounts');
  const teams: DeliveryTeam[] = [];
  const mounts: Workspace[] = [];
  const parent = '.omp/skills/x-search';
  const shared = `${parent}/shared`;
  const first = `${shared}/a.txt`, second = `${shared}/b.txt`;
  const inode = (path: string) => statSync(join(root, path), { bigint: true }).ino;
  try {
    git(root, ['init', '-b', 'main', '--template=']).check();
    const start = async (name: string, path: string) => {
      const team = await gitDeliveryTeam(root, name);
      teams.push(team);
      const { provider, cwd } = await mountDelivery(team, temp);
      mounts.push(provider);
      mkdirSync(join(cwd, shared), { recursive: true });
      writeFileSync(join(cwd, path), name);
      await saveBranch(team.store, provider, team.lease, 'main', name, undefined, 'save');
      return { ...team, provider, cwd };
    };
    const a = await start('Alpha', first), b = await start('Beta', second);
    mkdirSync(join(root, parent), { recursive: true });
    writeFileSync(join(root, parent, 'runtime.mjs'), 'local');
    const parents = ['.omp', '.omp/skills', parent];
    const before = parents.map(inode);
    const delivered = await deliverTeam(a.store, a.lease, [first], 'first');
    expect(delivered).toMatchObject({ state: 'delivered', written: [shared, first], accepted: [...parents, shared, first], remaining: [] });
    const directory = inode(shared);
    expect(await deliverTeam(b.store, b.lease, [second], 'second')).toMatchObject({
      state: 'delivered', written: [second], accepted: [...parents, shared, second], remaining: [],
    });
    expect(await deliverTeam(a.store, a.lease, [first], 'first')).toEqual(delivered);
    expect(await deliverTeam(b.store, b.lease, undefined, 'again')).toMatchObject({ state: 'no_change', written: [] });
    expect(parents.map(inode)).toEqual(before);
    expect(inode(shared)).toBe(directory);
    expect(bytes(root, first)).toBe('Alpha');
    expect(bytes(root, second)).toBe('Beta');
    expect(bytes(root, `${parent}/runtime.mjs`)).toBe('local');

    const added = `${shared}/new/child.txt`;
    mkdirSync(join(a.cwd, shared, 'new'));
    writeFileSync(join(a.cwd, added), 'new');
    await saveBranch(a.store, a.provider, a.lease, 'main', 'Alpha', undefined, 'add-child');
    renameSync(join(root, shared), join(root, 'original'));
    mkdirSync(join(root, shared, 'new'), { recursive: true });
    expect(await deliverTeam(a.store, a.lease, [added], 'replaced')).toMatchObject({ state: 'conflict', written: [] });
    expect(existsSync(join(root, added))).toBe(false);
    expect(bytes(root, 'original/a.txt')).toBe('Alpha');
    expect(bytes(root, 'original/b.txt')).toBe('Beta');
    expect(existsSync(a.baseline.repository.indexPath)).toBe(false);
    expect(git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).code).toBe(1);
  } finally {
    try { await Promise.all(mounts.map(mount => mount.close())); }
    finally { for (const team of teams) team.store.close(); }
  }
}, 30_000);

live('a shared directory does not authorize overwriting an untracked file or following a directory link', async () => {
  using area = sandbox();
  const root = deliveryRepository({ 'tracked.txt': 'base' });
  let team: DeliveryTeam | undefined;
  let mount: Workspace | undefined;
  try {
    const { store, lease } = team = await gitDeliveryTeam(root, 'Collision');
    const { provider, cwd } = await mountDelivery(team, area.dir);
    mount = provider;
    for (const dir of ['existing', 'linked']) {
      mkdirSync(join(cwd, dir));
      writeFileSync(join(cwd, dir, 'file.txt'), 'team');
    }
    await saveBranch(store, provider, lease, 'main', 'Collision', undefined, 'save');
    mkdirSync(join(root, 'existing'));
    writeFileSync(join(root, 'existing/file.txt'), 'user');
    mkdirSync(join(root, 'elsewhere'));
    symlinkSync(join(root, 'elsewhere'), join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const result = await deliverTeam(store, lease, undefined, 'collisions');
    expect(result).toMatchObject({ state: 'conflict', written: [], accepted: [] });
    expect(result.conflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'occupied', path: 'existing/file.txt' }),
      expect.objectContaining({ kind: 'structure', paths: expect.arrayContaining(['linked/file.txt']) }),
    ]));
    expect(bytes(root, 'existing/file.txt')).toBe('user');
    expect(existsSync(join(root, 'elsewhere/file.txt'))).toBe(false);
  } finally {
    try { await mount?.close(); }
    finally { team?.store.close(); rmSync(root, { recursive: true, force: true }); }
  }
}, 30_000);

live('git baseline independent delivery preserves index, local line endings, and same-path receipts', async () => {
  using mountArea = sandbox();
  const original = 'stage=0\n--- staged boundary ---\ndisk=0\n=== disk boundary ===\nteam=0\n*** team boundary ***\nlater=0\n';
  const staged = original.replace('stage=0', 'stage=S');
  const initialRule = '# local configuration\r\ncache/\r\n# boundary\r\n*.tmp\r\n';
  const crlf = (text: string) => text.replaceAll('\n', '\r\n');
  const local = crlf(staged.replace('disk=0', 'disk=D'));
  const root = deliveryRepository({ 'nested/file.txt': original, '.gitignore': '# committed configuration\n' }, path => {
    const file = join(path, 'nested/file.txt');
    writeFileSync(file, staged);
    git(path, ['add', '--', 'nested/file.txt']).check();
    writeFileSync(file, local);
    writeFileSync(join(path, '.gitignore'), initialRule);
  });
  let team: DeliveryTeam | undefined;
  let mount: Workspace | undefined;
  try {
    const initialGit = readGitState(root);
    const { store, lease, baseline } = team = await gitDeliveryTeam(root, 'Independent');
    expect(baseline.gitBaseline?.version).toBe(1);
    const { provider, cwd } = await mountDelivery(team, mountArea.dir);
    mount = provider;
    expect(bytes(cwd, 'nested/file.txt')).toBe(original);
    expect(bytes(cwd, '.gitignore')).toBe(initialRule);
    const query = (key: string) => store.read((_board, db) => readTeamDelivery(db, lease.goalId, key), lease);
    const initialStamp = statSync(join(root, 'nested/file.txt'), { bigint: true }).mtimeNs;
    const empty = await deliverTeam(store, lease, undefined, 'empty');
    expect(empty).toMatchObject({ state: 'no_change', written: [], accepted: [], remaining: [] });
    expect(query('empty')).toEqual(empty);
    expect(bytes(root, 'nested/file.txt')).toBe(local);
    expect(statSync(join(root, 'nested/file.txt'), { bigint: true }).mtimeNs).toBe(initialStamp);
    expect(bytes(root, '.gitignore')).toBe(initialRule);
    expect(readGitState(root)).toEqual(initialGit);

    writeFileSync(join(cwd, 'nested/file.txt'), original.replace('team=0', 'team=A'));
    expect(await saveBranch(store, provider, lease, 'main', 'Independent', undefined, 'prepare-1')).toMatchObject({ state: 'saved' });
    const first = await deliverTeam(store, lease, undefined, 'first');
    expect(first).toMatchObject({ state: 'delivered', written: ['nested/file.txt'], accepted: ['nested/file.txt'], remaining: [] });
    expect(query('first')).toEqual(first);
    expect(bytes(root, 'nested/file.txt')).toBe(local.replace('team=0', 'team=A'));
    expect(bytes(root, '.gitignore')).toBe(initialRule);
    expect(readGitState(root)).toEqual(initialGit);

    const userRule = initialRule.replace('cache/', 'local-cache/');
    const currentDisk = local.replace('team=0', 'team=A').replace('later=0', 'later=U');
    writeFileSync(join(root, '.gitignore'), userRule);
    writeFileSync(join(root, 'nested/file.txt'), currentDisk);
    writeFileSync(join(cwd, '.gitignore'), initialRule.replace('*.tmp', '*.teamtmp'));
    writeFileSync(join(cwd, 'nested/file.txt'), original.replace('team=0', 'team=B'));
    expect(await saveBranch(store, provider, lease, 'main', 'Independent', undefined, 'prepare-2')).toMatchObject({ state: 'saved' });
    const second = await deliverTeam(store, lease, undefined, 'second');
    expect(second).toMatchObject({ state: 'delivered', written: ['.gitignore', 'nested/file.txt'],
      accepted: ['.gitignore', 'nested/file.txt'], remaining: [] });
    expect(await deliverTeam(store, lease, undefined, 'second')).toEqual(second);
    expect(query('first')).toEqual(first);
    expect(query('second')).toEqual(second);
    const secondDisk = currentDisk.replace('team=A', 'team=B');
    expect(bytes(root, 'nested/file.txt')).toBe(secondDisk);
    expect(bytes(root, '.gitignore')).toBe(userRule.replace('*.tmp', '*.teamtmp'));
    expect(readGitState(root)).toEqual(initialGit);

    const mixed = secondDisk.replace('\r\n', '\n');
    writeFileSync(join(root, 'nested/file.txt'), mixed);
    writeFileSync(join(cwd, 'nested/file.txt'), original.replace('team=0', 'team=C'));
    expect(await saveBranch(store, provider, lease, 'main', 'Independent', undefined, 'prepare-3')).toMatchObject({ state: 'saved' });
    expect(await deliverTeam(store, lease, undefined, 'mixed')).toMatchObject({
      state: 'conflict', written: [], accepted: [], conflicts: [{ path: 'nested/file.txt', kind: 'ambiguous' }],
    });
    expect(bytes(root, 'nested/file.txt')).toBe(mixed);
    expect(readGitState(root)).toEqual(initialGit);
  } finally {
    try { await mount?.close(); }
    finally { team?.store.close(); rmSync(root, { recursive: true, force: true }); }
  }
}, 30_000);

live('git baseline delivery detects an overlap hidden by prior accepted disk bytes', async () => {
  using mountArea = sandbox();
  const root = deliveryRepository({ 'shared.txt': 'x=0\ny=0\n' }, path => {
    writeFileSync(join(path, 'shared.txt'), 'x=1\ny=0\n');
  });
  let team: DeliveryTeam | undefined;
  let mount: Workspace | undefined;
  try {
    const { store, lease } = team = await gitDeliveryTeam(root, 'AcceptedDisk');
    const { provider, cwd } = await mountDelivery(team, mountArea.dir);
    mount = provider;
    writeFileSync(join(cwd, 'shared.txt'), 'x=0\ny=1\n');
    expect(await saveBranch(store, provider, lease, 'main', 'AcceptedDisk', undefined, 'first')).toMatchObject({ state: 'saved' });
    expect(await deliverTeam(store, lease, undefined, 'first')).toMatchObject({ state: 'delivered', written: ['shared.txt'] });
    expect(bytes(root, 'shared.txt')).toBe('x=1\ny=1\n');

    writeFileSync(join(root, 'shared.txt'), 'x=2\ny=1\n');
    writeFileSync(join(cwd, 'shared.txt'), 'x=1\ny=1\n');
    expect(await saveBranch(store, provider, lease, 'main', 'AcceptedDisk', undefined, 'second')).toMatchObject({ state: 'saved' });
    expect(await deliverTeam(store, lease, undefined, 'second')).toMatchObject({
      state: 'conflict', written: [], accepted: [], remaining: ['shared.txt'], conflicts: [{ kind: 'overlap', path: 'shared.txt' }],
    });
    expect(bytes(root, 'shared.txt')).toBe('x=2\ny=1\n');

    writeFileSync(join(root, 'shared.txt'), 'x=0\ny=1\n');
    expect(await deliverTeam(store, lease, undefined, 'after-user-revert')).toMatchObject({
      state: 'delivered', written: ['shared.txt'], accepted: ['shared.txt'], remaining: [],
    });
    expect(bytes(root, 'shared.txt')).toBe('x=1\ny=1\n');
  } finally {
    try { await mount?.close(); }
    finally { team?.store.close(); rmSync(root, { recursive: true, force: true }); }
  }
}, 30_000);

live('git baseline delivery normalizes checkout retirements but protects local and accepted byte preimages', async () => {
  using mountArea = sandbox();
  const root = deliveryRepository({
    'witnessed.txt': 'original\n', 'checkout.txt': 'committed\n',
    'unchanged-crlf.txt': 'original\n', 'converted-to-lf.txt': 'original\n',
  }, path => {
    writeFileSync(join(path, '.gitignore'), 'cache/\n');
    writeFileSync(join(path, 'checkout.txt'), 'committed\r\n');
    for (const file of ['unchanged-crlf.txt', 'converted-to-lf.txt']) writeFileSync(join(path, file), 'original\r\n');
  });
  let team: DeliveryTeam | undefined;
  let mount: Workspace | undefined;
  try {
    const initialGit = readGitState(root);
    const { store, lease } = team = await gitDeliveryTeam(root, 'Retirement');
    const { provider, cwd } = await mountDelivery(team, mountArea.dir);
    mount = provider;
    for (const path of ['witnessed.txt', 'unchanged-crlf.txt', 'converted-to-lf.txt']) writeFileSync(join(cwd, path), 'accepted\n');
    expect(await saveBranch(store, provider, lease, 'main', 'Retirement', undefined, 'prepare')).toMatchObject({ state: 'saved' });
    expect(await deliverTeam(store, lease, undefined, 'prepare')).toMatchObject({
      state: 'delivered', written: ['converted-to-lf.txt', 'unchanged-crlf.txt', 'witnessed.txt'],
    });
    expect(bytes(root, 'converted-to-lf.txt')).toBe('accepted\r\n');
    expect(bytes(root, 'unchanged-crlf.txt')).toBe('accepted\r\n');

    writeFileSync(join(root, '.gitignore'), 'cache/\r\n');
    writeFileSync(join(root, 'witnessed.txt'), 'accepted\r\n');
    writeFileSync(join(root, 'converted-to-lf.txt'), 'accepted\n');
    for (const path of ['.gitignore', 'witnessed.txt', 'checkout.txt', 'unchanged-crlf.txt', 'converted-to-lf.txt']) rmSync(join(cwd, path));
    expect(await saveBranch(store, provider, lease, 'main', 'Retirement', undefined, 'delete')).toMatchObject({ state: 'saved' });
    const result = await deliverTeam(store, lease, undefined, 'delete');
    expect(result).toMatchObject({ state: 'partial', written: ['checkout.txt', 'unchanged-crlf.txt'],
      accepted: ['checkout.txt', 'unchanged-crlf.txt'], remaining: ['.gitignore', 'converted-to-lf.txt', 'witnessed.txt'] });
    expect(result.conflicts.map(({ path, kind }) => [path, kind]).sort()).toEqual([
      ['.gitignore', 'delete-modify'], ['converted-to-lf.txt', 'delete-modify'], ['witnessed.txt', 'delete-modify'],
    ]);
    expect(bytes(root, '.gitignore')).toBe('cache/\r\n');
    expect(bytes(root, 'witnessed.txt')).toBe('accepted\r\n');
    expect(bytes(root, 'converted-to-lf.txt')).toBe('accepted\n');
    expect(() => bytes(root, 'checkout.txt')).toThrow();
    expect(() => bytes(root, 'unchanged-crlf.txt')).toThrow();
    expect(readGitState(root)).toEqual(initialGit);
  } finally {
    try { await mount?.close(); }
    finally { team?.store.close(); rmSync(root, { recursive: true, force: true }); }
  }
}, 30_000);

if (child) test('child exits at a durable issuance boundary', async () => {
  const { root, point } = JSON.parse(child) as { root: string; point: CrashPoint };
  const { store, lease, baseline } = point === 'contested' || point === 'move_prefix' ?
    await gitDeliveryTeam(root, 'Interrupted') : deliveryTeam(root, 'Interrupted');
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
  if (point === 'contested' || point === 'move_prefix') {
    expect(baseline.gitBaseline?.version).toBe(1);
    using area = sandbox();
    const { provider, cwd } = await mountDelivery({ store, lease, baseline }, area.dir);
    try {
      if (point === 'contested') {
        for (const [path, text] of Object.entries(contestedFiles)) writeFileSync(join(cwd, path), text.replace('=0', '=1'));
        writeFileSync(join(cwd, 'untracked.txt'), 'same bytes, separate creation\n');
      } else {
        const group = store.mutate(board => {
          board.workspace!.coordinatorMember = 'Interrupted';
          return reserveNativeBranch(board, { name: 'Mover', parentSid: lease.session, parentMember: 'Interrupted',
            role: 'developer', callId: 'move-fixture', spawnKey: 'move-fixture-expert' }).group;
        }, lease);
        const expert = (await recoverGroup(store, provider, group)).cwd;
        renameSync(join(expert, 'a-source.txt'), join(expert, 'a-target.txt'));
        writeFileSync(join(expert, 'a-target.txt'), 'A\nB\n');
        expect(await saveBranch(store, provider, lease, group, 'Mover', undefined, 'prepare-move'))
          .toMatchObject({ state: 'saved', paths: ['a-source.txt', 'a-target.txt'] });
        expect(bytes(cwd, 'a-source.txt')).toBe('A\n');
        expect(() => bytes(cwd, 'a-target.txt')).toThrow();
        expect(await pushBranch(store, provider, lease, group, 'push-move'))
          .toMatchObject({ state: 'merged', paths: ['a-source.txt', 'a-target.txt'] });
        renameSync(join(cwd, 'b-source.txt'), join(cwd, 'b-target.txt'));
      }
      expect(await saveBranch(store, provider, lease, 'main', 'Interrupted', undefined, 'team-edits')).toMatchObject({ state: 'saved' });
    } finally { await provider.close(); }
  } else {
    saveMainline({ store, lease, baseline }, { 'a.txt': 'team a\n', 'b.txt': 'team b\n',
      ...(point === 'witness_gap' && { 'draft.txt': 'unissued third path\n' }) });
  }
  const mutate = store.mutate.bind(store);
  const recorded = () => store.read((_board, db) => {
    if (!db.query("SELECT 1 FROM sqlite_schema WHERE name='workspace_team_delivery_steps'").get()) return;
    return db.query<{ position: number; receipt: string | null }, [string]>(
      'SELECT position,receipt FROM workspace_team_delivery_steps WHERE goal_id=? ORDER BY position DESC').get(lease.goalId);
  });
  let raced = false;
  store.mutate = (...args) => {
    // The next mutation after the precondition is the post-effect witness.
    if (point === 'witness_gap' && recorded()?.receipt === null) {
      const count = store.read((_board, db) => db.query<{ n: number }, [string]>(
        'SELECT count(*) AS n FROM workspace_team_delivery_steps WHERE goal_id=?').get(lease.goalId)!.n);
      if (count === 2) process.exit(crashCode);
    }
    const result = mutate(...args);
    if (point === 'contested' && !raced && store.view().teamDelivery?.conflicts === 2) {
      // The sampler released its mutex and stored the first comparison, but
      // the protected writer has not acquired its handles or checked bytes.
      writeFileSync(join(root, 'race.txt'), 'race=2\n');
      raced = true;
    }
    if (point === 'prefix' || point === 'contested' && raced || point === 'move_prefix') {
      const last = recorded();
      if (last?.receipt && (point !== 'move_prefix' || last.position === 1)) process.exit(crashCode);
    }
    return result;
  };
  throw new Error(`Delivery did not hit the crash boundary: ${JSON.stringify(await deliverTeam(store, lease, undefined, 'original'))}`);
}, 25_000);

async function crashDelivery(root: string, point: CrashPoint) {
  const run = Bun.spawn([process.execPath, 'test', fileURLToPath(import.meta.url)], {
    env: { ...process.env, CONDUCTOR_TEAM_DELIVERY_CRASH: JSON.stringify({ root, point }) }, stdout: 'pipe', stderr: 'pipe',
  });
  const [code, stderr] = await Promise.all([run.exited, new Response(run.stderr).text()]);
  if (code !== crashCode) throw new Error(`Delivery executor exited ${code}: ${stderr}`);
}

live('git baseline delivery preserves CRLF on edited moves and binds their retirements across crash and retry', async () => {
  const root = deliveryRepository(moveFiles, path => {
    writeFileSync(join(path, 'a-source.txt'), 'A\r\n');
    writeFileSync(join(path, 'b-source.txt'), 'X\r\n');
  });
  let store: WorkspaceStore | undefined;
  try {
    const initialGit = readGitState(root);
    await crashDelivery(root, 'move_prefix');
    const control = store = openWorkspaceStore(root);
    const teamId = control.view().workspace!.goalId;
    const query = () => control.read((_board, db) => readTeamDelivery(db, teamId, 'original'));
    const original = query()!;
    const destinations = ['a-target.txt', 'b-target.txt'];
    const sources = ['a-source.txt', 'b-source.txt'];
    expect(bytes(root, 'a-target.txt')).toBe('A\r\nB\r\n');
    expect(bytes(root, 'b-target.txt')).toBe('X\r\n');
    expect(bytes(root, 'a-source.txt')).toBe('A\r\n');
    expect(bytes(root, 'b-source.txt')).toBe('X\r\n');

    expect(await reconcileEpoch(control, lease => reconcileTeamDelivery(control, lease))).toMatchObject({
      state: 'rotated', result: { id: original.id, state: 'partial', written: destinations, accepted: destinations, remaining: sources },
    });
    expect(bytes(root, 'b-source.txt')).toBe('X\r\n');
    // Keep the original file live under another name so the replacement cannot
    // reuse its inode/NTFS file ID, despite supplying the same bytes.
    renameSync(join(root, 'a-source.txt'), join(root, 'user-original.txt'));
    writeFileSync(join(root, 'a-source.txt'), 'A\r\n');
    const lease = control.claimCoordinator('RetryMove');
    const continued = await deliverTeam(control, lease, undefined, 'original');
    expect(continued).toMatchObject({ id: original.id, revision: original.revision, state: 'partial',
      written: ['a-target.txt', 'b-source.txt', 'b-target.txt'], accepted: ['a-target.txt', 'b-source.txt', 'b-target.txt'],
      remaining: ['a-source.txt'], conflicts: [{ kind: 'identity', path: 'a-source.txt' }] });
    expect(query()).toEqual(continued);
    expect(await deliverTeam(control, lease, undefined, 'original')).toEqual(continued);
    expect(await deliverTeam(control, lease, undefined, 'fresh-key')).toMatchObject({
      state: 'conflict', written: [], accepted: [], remaining: ['a-source.txt'], conflicts: [{ kind: 'identity', path: 'a-source.txt' }],
    });
    expect(bytes(root, 'a-source.txt')).toBe('A\r\n');
    expect(bytes(root, 'user-original.txt')).toBe('A\r\n');
    expect(bytes(root, 'a-target.txt')).toBe('A\r\nB\r\n');
    expect(bytes(root, 'b-target.txt')).toBe('X\r\n');
    expect(() => bytes(root, 'b-source.txt')).toThrow();

    using area = sandbox();
    const { provider, cwd } = await mountDelivery({ store: control, lease, baseline: control.baseline() }, area.dir);
    try {
      expect(bytes(cwd, 'a-target.txt')).toBe('A\nB\n');
      writeFileSync(join(cwd, 'a-target.txt'), 'A\nB\nC\n');
      expect(await saveBranch(control, provider, lease, 'main', 'RetryMove', ['a-target.txt'], 'edit-moved'))
        .toMatchObject({ state: 'saved', paths: ['a-target.txt'] });
      expect(await deliverTeam(control, lease, ['a-target.txt'], 'edit-moved')).toMatchObject({
        state: 'delivered', written: ['a-target.txt'], accepted: ['a-target.txt'], remaining: [],
      });
      expect(bytes(root, 'a-target.txt')).toBe('A\r\nB\r\nC\r\n');
      expect(bytes(root, 'a-source.txt')).toBe('A\r\n');
    } finally { await provider.close(); }
    expect(readGitState(root)).toEqual(initialGit);
  } finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
}, 40_000);

live('git baseline contested delivery blocks overlap, same-name additions, and a pre-write race while recovering a confirmed prefix', async () => {
  const root = deliveryRepository(contestedFiles, path => {
    writeFileSync(join(path, 'staged.txt'), 'user-only staged content\n');
    git(path, ['add', '--', 'staged.txt']).check();
    writeFileSync(join(path, 'staged.txt'), 'user-only unstaged content\n');
    writeFileSync(join(path, 'already.txt'), 'already=1\n');
    writeFileSync(join(path, 'conflicted.txt'), 'overlap=2\n');
    writeFileSync(join(path, 'untracked.txt'), 'same bytes, separate creation\n');
  });
  let store: WorkspaceStore | undefined;
  try {
    const initialGit = readGitState(root);
    await crashDelivery(root, 'contested');
    const control = store = openWorkspaceStore(root);
    const teamId = control.view().workspace!.goalId;
    const query = () => control.read((_board, db) => readTeamDelivery(db, teamId, 'original'));
    const original = query()!;
    expect(original).toMatchObject({ state: 'recovery_required', accepted: ['already.txt'] });
    expect(bytes(root, 'a.txt')).toBe('prefix=1\n');
    expect(bytes(root, 'b.txt')).toBe(contestedFiles['b.txt']);
    expect(bytes(root, 'race.txt')).toBe('race=2\n');
    expect(bytes(root, 'conflicted.txt')).toBe('overlap=2\n');
    expect(bytes(root, 'untracked.txt')).toBe('same bytes, separate creation\n');

    const recovered = await reconcileEpoch(control, lease => reconcileTeamDelivery(control, lease));
    const remaining = ['b.txt', 'conflicted.txt', 'race.txt', 'untracked.txt'];
    const accepted = ['a.txt', 'already.txt'];
    expect(recovered).toMatchObject({ state: 'rotated', result: { id: original.id, opKey: 'original', revision: original.revision,
      state: 'partial', written: ['a.txt'], accepted, remaining } });
    expect(query()).toMatchObject({ id: original.id, state: 'partial', written: ['a.txt'], accepted, remaining });
    expect(bytes(root, 'b.txt')).toBe(contestedFiles['b.txt']);
    expect(readGitState(root)).toEqual(initialGit);

    writeFileSync(join(root, 'a.txt'), 'user after confirmed prefix\n');
    const stamp = statSync(join(root, 'a.txt'), { bigint: true }).mtimeNs;
    const lease = control.claimCoordinator('Retry');
    const continued = await deliverTeam(control, lease, undefined, 'original');
    expect(continued).toMatchObject({ id: original.id, revision: original.revision, state: 'partial',
      written: ['a.txt', 'b.txt'], accepted: ['a.txt', 'already.txt', 'b.txt'], remaining: remaining.slice(1) });
    expect(continued.conflicts.map(({ path, kind }) => [path, kind]).sort()).toEqual([
      ['conflicted.txt', 'overlap'], ['race.txt', 'overlap'], ['untracked.txt', 'occupied'],
    ]);
    expect(await deliverTeam(control, lease, undefined, 'original')).toEqual(continued);
    expect(query()).toEqual(continued);
    expect(bytes(root, 'a.txt')).toBe('user after confirmed prefix\n');
    expect(statSync(join(root, 'a.txt'), { bigint: true }).mtimeNs).toBe(stamp);
    expect(bytes(root, 'already.txt')).toBe('already=1\n');
    expect(bytes(root, 'b.txt')).toBe('resume=1\n');
    expect(bytes(root, 'race.txt')).toBe('race=2\n');
    expect(bytes(root, 'conflicted.txt')).toBe('overlap=2\n');
    expect(bytes(root, 'untracked.txt')).toBe('same bytes, separate creation\n');
    expect(bytes(root, 'staged.txt')).toBe('user-only unstaged content\n');
    expect(readGitState(root)).toEqual(initialGit);
  } finally { store?.close(); rmSync(root, { recursive: true, force: true }); }
}, 40_000);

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