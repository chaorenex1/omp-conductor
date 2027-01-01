import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { deliverTeam, readTeamDelivery } from '../src/publication/team-delivery.ts';
import { dispatch, file, git, gitText, indexImage, item, repository, sandbox, stopped, team, text, withMain } from './fixtures/git-baseline.ts';
import { gitDeliveryTeam, saveMainline } from './fixtures/team-delivery.ts';

const supported = ['win32', 'linux', 'darwin'].includes(process.platform);
const live = test.skipIf(!supported || process.env.OMP_CONDUCTOR_LIVE !== '1');
const noDelivery = { state: 'no_change', accepted: [], written: [], remaining: [], conflicts: [] };
const gitState = (root: string) => ({ head: gitText(root, 'rev-parse', 'HEAD'), index: indexImage(root) });

test.skipIf(!supported)('delivery independently filters saved additions by revision and real rules in a scoped repository', async () => {
  using fixture = sandbox();
  const repo = fixture.folder();
  const root = join(repo, 'project');
  repository(repo, { 'project/.gitignore': '# initial\n', 'project/pkg/.gitignore': '!keep.tmp\n',
    'project/edited.tmp': 'original', 'project/deleted.tmp': 'original', 'operator.txt': 'original' });
  file(repo, 'operator.txt', 'staged');
  git(repo, 'add', 'operator.txt');
  file(repo, 'operator.txt', 'unstaged');
  const before = gitState(repo);
  const current = await gitDeliveryTeam(root, 'DeliveryTeam');
  const { store, lease } = current;
  try {
    saveMainline(current, { 'accepted.txt': 'first' });
    expect(await deliverTeam(store, lease, undefined, 'first')).toMatchObject({ state: 'delivered', accepted: ['accepted.txt'] });
    const rules = '*.tmp\naccepted.txt\nvirtual.bin\n';
    const revision = saveMainline(current, { '.gitignore': rules, 'accepted.txt': 'second', 'edited.tmp': 'edited', 'deleted.tmp': null,
      'virtual.bin': 'virtual ignore', 'disk.bin': 'real ignore', 'pkg/keep.tmp': 'negated', 'pkg/hide.tmp': 'ignored',
      'pkg/user.txt': 'must not replace or conflict' });
    file(repo, '.gitignore', '/project/disk.bin\n');
    file(root, 'pkg/.gitignore', '!keep.tmp\nuser.txt\n');
    file(root, 'pkg/user.txt', 'user');
    const explicit = ['virtual.bin', 'disk.bin', 'pkg/user.txt', 'pkg/hide.tmp'];
    const filtered = await deliverTeam(store, lease, explicit, 'filtered');
    expect(filtered).toMatchObject({ ...noDelivery, revision });
    expect(store.read((_board, db) => readTeamDelivery(db, lease.goalId, 'filtered'), lease)).toEqual(filtered);
    expect(await deliverTeam(store, lease, ['pkg'], 'nested')).toMatchObject({ state: 'delivered', written: ['pkg/keep.tmp'],
      accepted: ['pkg/keep.tmp'], conflicts: [], remaining: [] });
    expect(text(root, 'pkg/keep.tmp')).toBe('negated');
    expect(text(root, '.gitignore')).toBe('# initial\n');
    const changed = ['.gitignore', 'accepted.txt', 'deleted.tmp', 'edited.tmp'];
    const delivered = await deliverTeam(store, lease, undefined, 'all');
    expect(delivered).toMatchObject({ state: 'delivered', revision, written: changed, accepted: changed, conflicts: [], remaining: [] });
    expect(text(root, '.gitignore')).toBe(rules);
    expect(text(root, 'accepted.txt')).toBe('second');
    expect(text(root, 'edited.tmp')).toBe('edited');
    expect(text(root, 'pkg/user.txt')).toBe('user');
    for (const path of ['deleted.tmp', 'virtual.bin', 'disk.bin', 'pkg/hide.tmp']) expect(existsSync(join(root, path))).toBe(false);

    rmSync(join(repo, '.gitignore'));
    expect(await deliverTeam(store, lease, explicit, 'filtered')).toEqual(filtered);
    expect(await deliverTeam(store, lease, undefined, 'all')).toEqual(delivered);
    expect(existsSync(join(root, 'disk.bin'))).toBe(false);
    expect(await deliverTeam(store, lease, undefined, 'new-key')).toMatchObject({ state: 'delivered', written: ['disk.bin'], accepted: ['disk.bin'] });
    expect(text(root, 'disk.bin')).toBe('real ignore');
    expect(text(repo, 'operator.txt')).toBe('unstaged');
    expect(gitState(repo)).toEqual(before);
  } finally { store.close(); }
}, 30_000);

live('expert ready and submit keep ignored files live but restore only ordinary drafts and saved changes', async () => {
  using fixture = sandbox();
  const root = fixture.folder();
  const cache = process.platform === 'win32' ? 'CACHE/' : 'cache/';
  repository(root, { '.gitignore': `*.tmp\n${cache}\n`, 'pkg/.gitignore': '!keep.tmp\n', 'tracked.tmp': 'original', 'dead.tmp': 'original' });
  const before = gitState(root);
  await withMain(root, async main => {
    await dispatch(main, [item('ExpertTeam')], async coordinator => {
      const shared = coordinator.ctx.cwd;
      await dispatch(coordinator, [item('WriterExpert')], async expert => {
        const cwd = expert.ctx.cwd;
        file(cwd, 'tracked.tmp', 'edited');
        rmSync(join(cwd, 'dead.tmp'));
        file(cwd, 'cache/output.txt', 'cache');
        file(cwd, 'scratch/deep/log.tmp', 'private');
        file(cwd, 'useful/log.tmp', 'private');
        file(cwd, 'useful/readme', 'public');
        mkdirSync(join(cwd, 'empty'));
        file(cwd, 'pkg/keep.tmp', 'saved');
        const ready = { outcome: 'ready', opKey: 'ready', summary: 'Save non-generated files' };
        const saved = await expert.execute('handoff', ready);
        const paths = ['dead.tmp', 'empty', 'pkg/keep.tmp', 'tracked.tmp', 'useful', 'useful/readme'];
        expect(saved).toMatchObject({ state: 'succeeded', disposition: 'saved', save: { state: 'saved', paths } });
        expect(text(shared, 'tracked.tmp')).toBe('original');
        file(cwd, 'pkg/.gitignore', '!next.tmp\n*.trace\n');
        file(cwd, 'pkg/keep.tmp', 'already saved');
        file(cwd, 'pkg/next.tmp', 'now allowed');
        file(cwd, 'pkg/debug.trace', 'trace');
        file(cwd, 'notes.txt', 'not submitted');
        expect(await expert.execute('handoff', ready)).toEqual(saved);
        const submit = { outcome: 'submit', kind: 'files', summary: 'Merge selected sources', opKey: 'submit',
          paths: ['pkg/keep.tmp', 'pkg/next.tmp', 'pkg/debug.trace', 'scratch/deep/log.tmp'] };
        const result = await expert.execute('handoff', submit);
        expect(result).toMatchObject({ state: 'succeeded', disposition: 'merged',
          save: { state: 'saved', paths: ['pkg/keep.tmp', 'pkg/next.tmp'] },
          push: { state: 'merged', paths: [...paths, 'pkg/next.tmp'].sort() } });
        expect(await expert.execute('handoff', submit)).toEqual(result);
        expect(text(cwd, 'cache/output.txt')).toBe('cache');
        expect(text(cwd, 'scratch/deep/log.tmp')).toBe('private');
        expect(text(cwd, 'useful/log.tmp')).toBe('private');
        expect(text(cwd, 'pkg/debug.trace')).toBe('trace');
      })[0]!;
      expect(text(shared, 'pkg/.gitignore')).toBe('!keep.tmp\n');
      expect(text(shared, 'pkg/keep.tmp')).toBe('already saved');
      expect(text(shared, 'pkg/next.tmp')).toBe('now allowed');
      expect(text(shared, 'tracked.tmp')).toBe('edited');
      expect(text(shared, 'useful/readme')).toBe('public');
      expect(statSync(join(shared, 'empty')).isDirectory()).toBe(true);
      for (const path of ['cache', 'dead.tmp', 'scratch', 'useful/log.tmp', 'pkg/debug.trace', 'notes.txt']) expect(existsSync(join(shared, path))).toBe(false);
    })[0]!;
    await stopped(root, 'ExpertTeam');
    await dispatch(main, [item('ExpertTeam')], async coordinator => {
      await dispatch(coordinator, [item('ReaderExpert')], async expert => {
        const cwd = expert.ctx.cwd;
        for (const path of ['cache', 'scratch', 'useful/log.tmp', 'pkg/debug.trace']) expect(existsSync(join(cwd, path))).toBe(false);
        expect(text(cwd, 'notes.txt')).toBe('not submitted');
        expect(text(cwd, 'pkg/.gitignore')).toBe('!next.tmp\n*.trace\n');
        expect(text(cwd, 'pkg/keep.tmp')).toBe('already saved');
        expect(text(cwd, 'tracked.tmp')).toBe('edited');
        file(cwd, 'pkg/debug.trace', 'regenerated');
        expect(await expert.execute('handoff', { outcome: 'submit', kind: 'files', summary: 'No publishable files',
          paths: ['cache', 'scratch/deep/log.tmp', 'pkg/debug.trace'], opKey: 'filtered' })).toMatchObject({
          state: 'succeeded', disposition: 'no_change', save: { state: 'no_change', paths: [] }, push: { state: 'no_change', paths: [] } });
      })[0]!;
    })[0]!;
    await stopped(root, 'ExpertTeam');
  });
  expect(text(root, 'tracked.tmp')).toBe('original');
  expect(text(root, 'dead.tmp')).toBe('original');
  expect(gitState(root)).toEqual(before);
}, 30_000);

live('a saved draft and a deleted accepted path stay protected under a new ignore rule after remount', async () => {
  using fixture = sandbox();
  const root = fixture.folder();
  repository(root, { '.gitignore': '# initial\n' });
  const before = gitState(root);
  const path = 'new.tmp';
  await withMain(root, async main => {
    await dispatch(main, [item('RecreateTeam')], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      const save = (opKey: string) => coordinator.execute('project', { action: 'save', opKey });
      file(cwd, path, 'first');
      file(cwd, 'local.tmp', 'saved only');
      expect(await save('add')).toMatchObject({ state: 'saved', paths: ['local.tmp', path] });
      expect(await coordinator.execute('project', { action: 'deliver', paths: [path], opKey: 'initial' }))
        .toMatchObject({ state: 'delivered', accepted: [path], written: [path] });
      expect(text(root, path)).toBe('first');

      file(cwd, '.gitignore', '*.tmp\n');
      expect(await save('ignore')).toMatchObject({ state: 'saved', paths: ['.gitignore'] });
      expect(await coordinator.execute('project', { action: 'deliver', opKey: 'rules' })).toMatchObject({ state: 'delivered', written: ['.gitignore'] });
      expect(gitText(root, 'check-ignore', '--', path)).toBe(path);
      rmSync(join(cwd, path));
      expect(await save('delete')).toMatchObject({ state: 'saved', paths: [path] });
      file(cwd, 'local.tmp', 'unsaved edit');
    })[0]!;
    await stopped(root, 'RecreateTeam');
    await dispatch(main, [item('RecreateTeam')], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      const deliver = (opKey: string) => coordinator.execute('project', { action: 'deliver', opKey });
      expect(text(cwd, 'local.tmp')).toBe('unsaved edit');
      expect(existsSync(join(cwd, path))).toBe(false);
      file(cwd, path, 'recreated');
      expect(await coordinator.execute('project', { action: 'save', paths: [path], opKey: 'recreate' }))
        .toMatchObject({ state: 'saved', paths: [path] });
      expect(text(root, path)).toBe('first');
      expect(await deliver('replace')).toMatchObject({ state: 'delivered', accepted: [path], written: [path], remaining: [], conflicts: [] });
      expect(text(root, path)).toBe('recreated');
      expect(await deliver('settled')).toMatchObject(noDelivery);
      expect(existsSync(join(root, 'local.tmp'))).toBe(false);
    })[0]!;
    await stopped(root, 'RecreateTeam');
  });
  expect(gitState(root)).toEqual(before);
}, 30_000);

live('coordinator saves recreated tracked files and delivers without splitting moves or creating ignored staged directories', async () => {
  using fixture = sandbox();
  const root = fixture.folder();
  const rules = '*.cache\n*.tmp\n';
  repository(root, { '.gitignore': rules, 'source.txt': 'retained', 'tracked.tmp': 'original' });
  const before = gitState(root);
  await withMain(root, async main => {
    await dispatch(main, [item('MoveTeam')], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      const head = team(root, 'MoveTeam').workspace!.head;
      renameSync(join(cwd, 'source.txt'), join(cwd, 'target.bin'));
      expect(await coordinator.execute('project', { action: 'save', paths: [], opKey: 'checkpoint-move' }))
        .toMatchObject({ state: 'no_change', paths: [], head });
      file(cwd, 'new/deep/only.bin', 'private');
      file(cwd, 'out/keep.txt', 'deliver');
      file(cwd, 'out/hidden.bin', 'private sibling');
      file(cwd, 'out/log.cache', 'generated');
      file(cwd, '.gitignore', rules + '*.bin\n');
      const scoped = { action: 'save', paths: ['source.txt', 'new/deep/only.bin', 'out/hidden.bin'], opKey: 'ignored' };
      const skipped = await coordinator.execute('project', scoped);
      expect(skipped).toMatchObject({ state: 'no_change', paths: [], head });
      expect(skipped).not.toHaveProperty('commitId');
      expect(text(cwd, 'target.bin')).toBe('retained');
      file(cwd, '.gitignore', rules);
      expect(await coordinator.execute('project', scoped)).toEqual(skipped);
      rmSync(join(cwd, 'tracked.tmp'));
      expect(await coordinator.execute('project', { action: 'save', paths: ['tracked.tmp'], opKey: 'delete' }))
        .toMatchObject({ state: 'saved', paths: ['tracked.tmp'] });
      file(cwd, 'tracked.tmp', 'recreated');
      file(cwd, 'build/output.bin', 'generated');
      expect(await coordinator.execute('project', { action: 'save', opKey: 'all' })).toMatchObject({ state: 'saved',
        paths: ['build', 'build/output.bin', 'new', 'new/deep', 'new/deep/only.bin', 'out', 'out/hidden.bin',
          'out/keep.txt', 'source.txt', 'target.bin', 'tracked.tmp'] });
      expect(gitState(root)).toEqual(before);
      const diskRules = rules + 'target.bin\nonly.bin\nhidden.bin\nbuild/\n';
      file(root, '.gitignore', diskRules);
      file(root, 'build/user.txt', 'unrelated staged file');
      git(root, 'add', '--force', '--', 'build/user.txt');
      rmSync(join(root, 'build'), { recursive: true });
      const staged = gitState(root);
      file(cwd, '.gitignore', 'out/\n');
      for (const path of ['source.txt', 'target.bin', 'new/deep/only.bin', 'out/hidden.bin', 'build/output.bin']) {
        expect(await coordinator.execute('project', { action: 'deliver', paths: [path], opKey: `filtered-${path}` })).toMatchObject(noDelivery);
      }
      expect(existsSync(join(root, 'out'))).toBe(false);
      expect(existsSync(join(root, 'build'))).toBe(false);
      const written = ['out', 'out/keep.txt', 'tracked.tmp'];
      expect(await coordinator.execute('project', { action: 'deliver', opKey: 'publish' })).toMatchObject({ state: 'delivered',
        written, accepted: written, remaining: [], conflicts: [] });
      expect(text(root, 'tracked.tmp')).toBe('recreated');
      expect(text(root, 'source.txt')).toBe('retained');
      expect(text(root, '.gitignore')).toBe(diskRules);
      expect(gitState(root)).toEqual(staged);
      expect(text(root, 'out/keep.txt')).toBe('deliver');
      for (const path of ['build', 'new', 'target.bin', 'out/log.cache', 'out/hidden.bin']) expect(existsSync(join(root, path))).toBe(false);
      expect(text(cwd, 'build/output.bin')).toBe('generated');
      expect(text(cwd, 'out/log.cache')).toBe('generated');
      expect(text(cwd, 'new/deep/only.bin')).toBe('private');
      expect(text(cwd, '.gitignore')).toBe('out/\n');
    })[0]!;
    await stopped(root, 'MoveTeam');
  });
  expect(gitText(root, 'rev-parse', 'HEAD')).toBe(before.head);
  expect(gitText(root, 'show', ':build/user.txt')).toBe('unrelated staged file');
}, 30_000);
