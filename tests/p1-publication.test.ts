import { expect, test } from 'bun:test';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { contributionObjects } from '../src/collaboration/contribution-replay.ts';
import { deliverTeam, readTeamDelivery, teamDeliveryOutstanding } from '../src/publication/team-delivery.ts';
import { deliveryRepository, deliveryTeam, saveMainline, type DeliveryTeam } from './fixtures/team-delivery.ts';

const supported = test.skipIf(!['win32', 'linux', 'darwin'].includes(process.platform));
const input = 'alpha=0; beta=0; user=0\n';
const contents = (root: string, file = 'a.txt') => readFileSync(join(root, file), 'utf8');
const change = (text: string, key: string, n: number) => text.replace(`${key}=0`, `${key}=${n}`);

function fixture(files: Record<string, string> = { 'a.txt': input, 'b.txt': 'base\n' }, beforeStart?: (root: string) => void) {
  const root = deliveryRepository(files, beforeStart);
  const teams: DeliveryTeam[] = [];
  return { root, start(name: string) { const team = deliveryTeam(root, name); teams.push(team); return team; }, close() {
    for (const team of teams) team.store.close();
    rmSync(root, { recursive: true, force: true });
  } };
}

supported('each delivered path compares against its own prior team bytes, not the merged real result', async () => {
  const f = fixture(undefined, root => {
    writeFileSync(join(root, 'a.txt'), 'staged\n');
    git(root, ['add', 'a.txt']).check();
    writeFileSync(join(root, 'a.txt'), input);
    writeFileSync(join(root, 'untracked.txt'), 'outside selection');
  });
  try {
    const a = f.start('Alpha'), b = f.start('Beta');
    const { store, lease } = a;
    const index = readFileSync(a.baseline.repository.indexPath);
    const head = a.baseline.head;
    expect(await deliverTeam(store, lease, undefined, 'baseline')).toMatchObject({ state: 'no_change', written: [] });
    saveMainline(a, { 'a.txt': change(input, 'alpha', 1), 'b.txt': 'from alpha\n' });
    saveMainline(b, { 'a.txt': change(input, 'beta', 2) });
    expect(await deliverTeam(store, lease, ['a.txt'], 'batch')).toMatchObject({ state: 'delivered', written: ['a.txt'] });
    expect(contents(f.root, 'b.txt')).toBe('base\n');
    expect(await deliverTeam(b.store, b.lease, ['a.txt'], 'batch')).toMatchObject({ state: 'delivered', written: ['a.txt'] });
    writeFileSync(join(f.root, 'a.txt'), 'alpha=1; beta=2; user=3\n');
    const revision = saveMainline(a, { 'a.txt': change(input, 'alpha', 4) });
    const result = await deliverTeam(store, lease, undefined, 'later');
    expect(result).toMatchObject({ state: 'delivered', revision, written: ['a.txt', 'b.txt'], remaining: [] });
    expect(contents(f.root)).toBe('alpha=4; beta=2; user=3\n');
    expect(contents(f.root, 'b.txt')).toBe('from alpha\n');
    expect(contents(f.root, 'untracked.txt')).toBe('outside selection');
    expect(readFileSync(a.baseline.repository.indexPath)).toEqual(index);
    expect(head).toBe(git(f.root, ['rev-parse', 'HEAD']).text());
    expect(store.read((board, db) => teamDeliveryOutstanding(board, db))).toBe(false);
    const [image] = store.read((_board, db) => db.query<{ payload: string }, [string]>(
      'SELECT payload FROM workspace_team_delivery_paths WHERE goal_id=? AND path_key=\'a.txt\'').all(lease.goalId).map(row => JSON.parse(row.payload)));
    const objects = contributionObjects(f.root);
    expect(objects.read(image.team).toString()).toBe(change(input, 'alpha', 4));
    expect(objects.read(image.disk).toString()).toBe(contents(f.root));
    const stamp = statSync(join(f.root, 'a.txt'), { bigint: true }).mtimeNs;
    expect(await deliverTeam(store, lease, undefined, 'later')).toEqual(result);
    expect(statSync(join(f.root, 'a.txt'), { bigint: true }).mtimeNs).toBe(stamp);
    expect(store.read((_board, db) => readTeamDelivery(db, lease.goalId))).toEqual(result);
    await expect(deliverTeam(store, lease, [], 'later')).rejects.toThrow('different path selection');
  } finally { f.close(); }
});

supported('same-name replacement conflicts without preventing a disjoint selected file from landing', async () => {
  const f = fixture();
  try {
    const team = f.start('Alpha');
    saveMainline(team, { 'a.txt': change(input, 'alpha', 1), 'b.txt': 'safe\n' });
    const replacement = join(f.root, '.omp/conductor/replacement');
    writeFileSync(replacement, input);
    renameSync(replacement, join(f.root, 'a.txt'));
    const result = await deliverTeam(team.store, team.lease, undefined, 'replacement');
    expect(result).toMatchObject({ state: 'partial', written: ['b.txt'], remaining: ['a.txt'], conflicts: [
      { kind: 'identity', paths: ['a.txt'] },
    ] });
    expect(contents(f.root)).toBe(input);
    expect(contents(f.root, 'b.txt')).toBe('safe\n');
    expect(team.store.read((board, db) => teamDeliveryOutstanding(board, db))).toBe(true);
  } finally { f.close(); }
});

supported('a directory deletion and binary edit preserve conflicting data while unrelated text lands', async () => {
  const f = fixture({ 'folder/one.txt': 'one', 'folder/two.txt': 'two', 'blob.bin': 'base\0bytes', 'clear.txt': 'base' });
  try {
    const team = f.start('Alpha');
    saveMainline(team, { 'folder': null, 'folder/one.txt': null, 'folder/two.txt': null,
      'blob.bin': 'team\0bytes', 'clear.txt': 'independent' });
    writeFileSync(join(f.root, 'folder/two.txt'), 'current user bytes');
    writeFileSync(join(f.root, 'blob.bin'), 'disk\0bytes');
    const result = await deliverTeam(team.store, team.lease, undefined, 'conflicts');
    expect(result).toMatchObject({ state: 'partial', written: ['clear.txt'],
      remaining: ['blob.bin', 'folder', 'folder/one.txt', 'folder/two.txt'] });
    expect(result.conflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'binary', path: 'blob.bin' }),
      expect.objectContaining({ paths: expect.arrayContaining(['folder', 'folder/one.txt', 'folder/two.txt']) }),
    ]));
    expect(contents(f.root, 'folder/one.txt')).toBe('one');
    expect(contents(f.root, 'folder/two.txt')).toBe('current user bytes');
    expect(contents(f.root, 'blob.bin')).toBe('disk\0bytes');
    expect(contents(f.root, 'clear.txt')).toBe('independent');
  } finally { f.close(); }
});

supported('an already absent path below an absent parent is accepted without a disk write', async () => {
  const f = fixture({ 'parent/child.txt': 'original' });
  try {
    const team = f.start('Alpha');
    saveMainline(team, { 'parent/child.txt': null });
    rmSync(join(f.root, 'parent'), { recursive: true });
    expect(await deliverTeam(team.store, team.lease, ['parent/child.txt'], 'absent'))
      .toMatchObject({ state: 'delivered', written: [], accepted: ['parent/child.txt'], remaining: [] });
    expect(() => contents(f.root, 'parent/child.txt')).toThrow();
  } finally { f.close(); }
});

supported('two deliveries racing on a file observe the winning bytes before comparing their disjoint edit', async () => {
  const f = fixture();
  try {
    const a = f.start('Alpha'), b = f.start('Beta');
    saveMainline(a, { 'a.txt': change(input, 'alpha', 1) });
    saveMainline(b, { 'a.txt': change(input, 'beta', 2) });
    const results = await Promise.all([deliverTeam(a.store, a.lease, undefined, 'same'), deliverTeam(b.store, b.lease, undefined, 'same')]);
    expect(results.map(result => [result.state, result.written])).toEqual([['delivered', ['a.txt']], ['delivered', ['a.txt']]]);
    expect(contents(f.root)).toBe('alpha=1; beta=2; user=0\n');
  } finally { f.close(); }
});

supported('a real edit after capture but before the protection window is merged against fresh bytes', async () => {
  const f = fixture();
  try {
    const team = f.start('Alpha');
    saveMainline(team, { 'a.txt': change(input, 'alpha', 1) });
    const mutate = team.store.mutate.bind(team.store);
    let reservations = 0;
    team.store.mutate = (...args) => {
      const result = mutate(...args);
      if (team.store.view().teamDeliveryPending?.state === 'applying' && ++reservations === 2) {
        writeFileSync(join(f.root, 'a.txt'), change(input, 'user', 3));
      }
      return result;
    };
    expect(await deliverTeam(team.store, team.lease, ['a.txt'], 'sample-race')).toMatchObject({ state: 'delivered', written: ['a.txt'] });
    expect(contents(f.root)).toBe('alpha=1; beta=0; user=3\n');
  } finally { f.close(); }
});