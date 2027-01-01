import { expect, test } from 'bun:test';
import { existsSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { digest } from '../src/baseline/baseline-git.ts';
import { mountWorkspace } from '../src/workspace/workspace.ts';
import { bytes, control, dispatch, file, item, repository, sandbox, stopped, team, text, until, withMain } from './fixtures/git-baseline.ts';
import { artifacts, assertNoSentinel, objectInventory, stateDb } from './fixtures/git-baseline-storage.ts';

const live = test.skipIf(!['win32', 'linux', 'darwin'].includes(process.platform) || process.env.OMP_CONDUCTOR_LIVE !== '1');

function manifests(root: string) {
  const dir = join(control(root), 'checkpoints');
  return readdirSync(dir).filter(name => name.endsWith('.checkpoint')).map(name => bytes(dir, name));
}

function storageCheck(root: string, ordinary: string, hidden: Buffer[]) {
  const positive = digest(ordinary);
  const ids = hidden.map(body => digest(body));
  const sentinels = hidden.map(body => body.subarray(0, 24));
  return (phase: string, beforeSave = false) => {
    const { cas } = objectInventory(root);
    expect(cas.some(row => row.digest === positive), phase).toBe(true);
    expect(cas.filter(row => ids.includes(row.digest)), phase).toEqual([]);
    const dir = control(root);
    for (const id of ids) expect(existsSync(join(dir, 'objects', id)), phase).toBe(false);
    assertNoSentinel(dir, artifacts(dir).filter(({ path }) => /^(?:objects\/|(?:objects|state)\.db(?:-wal)?$)/.test(path)), sentinels);
    // Raw manifests also include non-net records and namespace revisions omitted by changes-only readers.
    const raw = manifests(root);
    expect(raw.some(body => body.includes(positive)), phase).toBe(true);
    expect(raw.some(body => body.includes('omit-') || ids.some(id => body.includes(id))), phase).toBe(false);
    // A tool receipt may legitimately repeat a requested path. Inspect only persisted workspace images.
    using db = stateDb(root);
    if (!beforeSave) expect(db.query('SELECT 1 FROM workspace_proof_checkpoints WHERE instr(payload, ?) > 0').get(positive), phase).not.toBeNull();
    const rows = db.query<{ body: string | Uint8Array }, []>(`SELECT payload AS body FROM workspace_proof_checkpoints
      UNION ALL SELECT path || body FROM workspace_version_entries UNION ALL SELECT path || body FROM workspace_version_snapshot_entries
      UNION ALL SELECT body FROM workspace_merkle_pages`).all();
    for (const { body } of rows) {
      const data = typeof body === 'string' ? body : Buffer.from(body).toString();
      expect(data.includes('omit-') || ids.some(id => data.includes(id)), phase).toBe(false);
    }
  };
}

live('ignored bytes and names never enter auto-flush, save, push or recovery storage', async () => {
  using fixture = sandbox();
  const root = fixture.folder();
  repository(root, { '.gitignore': '*.tmp\n*.generated/\n', 'pkg/.gitignore': '!keep.tmp\n*.trace\n', 'tracked.tmp': 'base' });
  const hidden = new Map([
    ['omit-small.tmp', Buffer.from('private small object 94dd9a')],
    ['omit-tree.generated/inner/omit-large.bin', Buffer.alloc(256 * 1024 + 1, 'private loose object a57b16')],
    ['pkg/omit-nested.trace', Buffer.from('private nested object 2bf640')],
  ]);
  const ordinary = 'ordinary uncommitted recovery control';
  const checkStorage = storageCheck(root, ordinary, [...hidden.values()]);
  const assertLive = (cwd: string) => {
    for (const [path, body] of hidden) expect(bytes(cwd, path).equals(body), path).toBe(true);
  };
  await withMain(root, async main => {
    await dispatch(main, [item('StorageTeam')], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      for (const [path, body] of hidden) file(cwd, path, body);
      file(cwd, 'draft.txt', ordinary);
      await until('ordinary draft did not auto-flush', () => manifests(root).find(body => body.includes(digest(ordinary))));
      assertLive(cwd);
      checkStorage('first flush, before any save', true);
      file(cwd, 'pkg/keep.tmp', 'negated');
      file(cwd, 'tracked.tmp', 'edited');
      expect(await coordinator.execute('project', { action: 'save', paths: [...hidden.keys(), 'pkg/keep.tmp', 'tracked.tmp'], opKey: 'scoped' }))
        .toMatchObject({ state: 'saved', paths: ['pkg/keep.tmp', 'tracked.tmp'] });
      checkStorage('explicit save with preflight');
      await dispatch(coordinator, [item('PushExpert')], async expert => {
        file(expert.ctx.cwd, 'incoming.txt', 'merged');
        expect(await expert.execute('handoff', { outcome: 'submit', kind: 'files', summary: 'Push a source file', opKey: 'push' }))
          .toMatchObject({ state: 'succeeded', disposition: 'merged', push: { paths: ['incoming.txt'] } });
      })[0]!;
      expect(text(cwd, 'incoming.txt')).toBe('merged');
      expect(text(cwd, 'draft.txt')).toBe(ordinary);
      assertLive(cwd);
      checkStorage('mainline switch');
    })[0]!;
    await stopped(root, 'StorageTeam');
    checkStorage('provider closed');
    await dispatch(main, [item('StorageTeam')], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      for (const path of [...hidden.keys(), 'omit-tree.generated']) expect(existsSync(join(cwd, path)), path).toBe(false);
      expect(text(cwd, 'draft.txt')).toBe(ordinary);
      expect(text(cwd, 'tracked.tmp')).toBe('edited');
      expect(text(cwd, 'pkg/keep.tmp')).toBe('negated');
      expect(text(cwd, 'incoming.txt')).toBe('merged');
      checkStorage('cold remount');
    })[0]!;
    await stopped(root, 'StorageTeam');
  });
}, 30_000);

live('moving a delivered addition into an ignored name cannot delete its saved source or persist further edits', async () => {
  using fixture = sandbox();
  const root = fixture.folder();
  repository(root, { '.gitignore': '*.tmp\n' });
  const source = 'created.txt';
  const target = 'omit-target.tmp';
  const original = 'published addition, not part of HEAD';
  const edit = Buffer.from('private renamed file content c313e0');
  const checkStorage = storageCheck(root, original, [edit]);
  await withMain(root, async main => {
    await dispatch(main, [item('RenameTeam')], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      const run = (action: 'save' | 'deliver', opKey: string) => coordinator.execute('project', { action, opKey });
      file(cwd, source, original);
      expect(await run('save', 'add')).toMatchObject({ state: 'saved', paths: [source] });
      expect(await run('deliver', 'publish')).toMatchObject({ state: 'delivered', written: [source], accepted: [source] });
      expect(text(root, source)).toBe(original);
      file(cwd, 'z.txt', 'later draft');
      renameSync(join(cwd, source), join(cwd, target));
      file(cwd, target, edit);
      checkStorage('renamed and edited');
      expect(await coordinator.execute('project', { action: 'save', paths: [source], opKey: 'move' }))
        .toMatchObject({ state: 'no_change', paths: [] });
      expect(await run('deliver', 'move-delivery')).toMatchObject({ state: 'no_change', written: [], accepted: [] });
      expect(bytes(cwd, target)).toEqual(edit);
      expect(existsSync(join(cwd, source))).toBe(false);
      expect(text(root, source)).toBe(original);
      expect(existsSync(join(root, target))).toBe(false);
      checkStorage('save and delivery after rename');
      expect(await coordinator.execute('project', { action: 'save', paths: [], opKey: 'checkpoint' }))
        .toMatchObject({ state: 'no_change', paths: [] });
    })[0]!;
    await stopped(root, 'RenameTeam');
    await dispatch(main, [item('RenameTeam')], async coordinator => {
      expect(text(coordinator.ctx.cwd, source)).toBe(original);
      expect(existsSync(join(coordinator.ctx.cwd, target))).toBe(false);
      expect(text(root, source)).toBe(original);
      checkStorage('saved source restored');
      // No intervening edits: the recovered manifest must be reusable under the same ID.
      expect(text(coordinator.ctx.cwd, 'z.txt')).toBe('later draft');
      expect(await coordinator.execute('project', { action: 'save', paths: ['z.txt'], opKey: 'finish-draft' }))
        .toMatchObject({ state: 'saved', paths: ['z.txt'] });
    })[0]!;
    await stopped(root, 'RenameTeam');
  });
}, 30_000);

live('restored draft renames becoming ignored preserve the last saved versions of new and tracked sources', async () => {
  using fixture = sandbox();
  const root = fixture.folder();
  repository(root, { '.gitignore': '# initially allowed\n', 'tracked.txt': 'baseline' });
  const name = 'RestoredMoveTeam';
  const moves = [
    { source: 'mine.txt', target: 'cache.tmp', saved: 'delivered addition' },
    { source: 'tracked.txt', target: 'second.tmp', saved: 'delivered edit' },
  ];
  const sources = moves.map(move => move.source);
  const privateEdit = 'temporary bytes after the rule changed';
  await withMain(root, async main => {
    await dispatch(main, [item(name)], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      for (const { source, saved } of moves) file(cwd, source, saved);
      expect(await coordinator.execute('project', { action: 'save', opKey: 'add' })).toMatchObject({ state: 'saved', paths: sources });
      expect(await coordinator.execute('project', { action: 'deliver', opKey: 'publish' }))
        .toMatchObject({ state: 'delivered', accepted: sources, written: sources });
      for (const { source, target } of moves) renameSync(join(cwd, source), join(cwd, target));
    })[0]!;
    await stopped(root, name);
    await dispatch(main, [item(name)], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      for (const { source, target, saved } of moves) {
        expect(text(cwd, target)).toBe(saved);
        expect(existsSync(join(cwd, source))).toBe(false);
      }
      file(cwd, '.gitignore', '*.tmp\n');
      const paths = moves.flatMap(({ source, target }) => [source, target]);
      expect(await coordinator.execute('project', { action: 'save', paths, opKey: 'moves' })).toMatchObject({ state: 'no_change', paths: [] });
      for (const { target, saved } of moves) expect(text(cwd, target)).toBe(saved);
      file(cwd, 'cache.tmp', privateEdit);
      expect(await coordinator.execute('project', { action: 'save', opKey: 'rules' })).toMatchObject({ state: 'saved', paths: ['.gitignore'] });
      expect(await coordinator.execute('project', { action: 'deliver', opKey: 'publish-rules' }))
        .toMatchObject({ state: 'delivered', written: ['.gitignore'], accepted: ['.gitignore'] });
      expect(text(cwd, 'cache.tmp')).toBe(privateEdit);
      for (const { source, target, saved } of moves) {
        expect(text(root, source)).toBe(saved);
        expect(existsSync(join(root, target))).toBe(false);
      }
    })[0]!;
    await stopped(root, name);
    await dispatch(main, [item(name)], async coordinator => {
      for (const { source, target, saved } of moves) {
        expect(text(coordinator.ctx.cwd, source)).toBe(saved);
        expect(existsSync(join(coordinator.ctx.cwd, target))).toBe(false);
      }
      expect(objectInventory(root).cas.map(row => row.digest)).not.toContain(digest(privateEdit));
    })[0]!;
    await stopped(root, name);
  });
}, 30_000);

live('reusing a retired saved name across remount does not commit a move into a temporary file', async () => {
  using fixture = sandbox();
  const root = fixture.folder();
  repository(root, { '.gitignore': '*.tmp\n', 'source.txt': 'original', 'before.txt': 'saved move' });
  const name = 'ReusedNameTeam';
  await withMain(root, async main => {
    await dispatch(main, [item(name)], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      const save = (opKey: string) => coordinator.execute('project', { action: 'save', opKey });
      file(cwd, 'staging.txt', 'old staging content');
      expect(await save('add')).toMatchObject({ state: 'saved', paths: ['staging.txt'] });
      rmSync(join(cwd, 'staging.txt'));
      expect(await save('retire')).toMatchObject({ state: 'saved', paths: ['staging.txt'] });
      renameSync(join(cwd, 'before.txt'), join(cwd, 'kept.txt'));
      expect(await save('confirmed')).toMatchObject({ state: 'saved', paths: ['before.txt', 'kept.txt'] });
      expect(await coordinator.execute('project', { action: 'deliver', opKey: 'confirm-move' }))
        .toMatchObject({ state: 'delivered', written: ['before.txt', 'kept.txt'] });
      renameSync(join(cwd, 'source.txt'), join(cwd, 'staging.txt'));
      expect(await coordinator.execute('project', { action: 'save', paths: [], opKey: 'observe' }))
        .toMatchObject({ state: 'no_change', paths: [] });
    })[0]!;
    await stopped(root, name);
    await dispatch(main, [item(name)], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      expect(text(cwd, 'staging.txt')).toBe('original');
      expect(existsSync(join(cwd, 'source.txt'))).toBe(false);
      renameSync(join(cwd, 'staging.txt'), join(cwd, 'cache.tmp'));
      renameSync(join(cwd, 'kept.txt'), join(cwd, 'other.tmp'));
      const paths = ['source.txt', 'staging.txt', 'cache.tmp', 'before.txt', 'kept.txt', 'other.tmp'];
      expect(await coordinator.execute('project', { action: 'save', paths, opKey: 'ignored' })).toMatchObject({ state: 'no_change', paths: [] });
      expect(text(cwd, 'cache.tmp')).toBe('original');
      expect(text(cwd, 'other.tmp')).toBe('saved move');
      rmSync(join(cwd, 'cache.tmp'));
      expect(await coordinator.execute('project', { action: 'save', opKey: 'removed' })).toMatchObject({ state: 'no_change', paths: [] });
      expect(await coordinator.execute('project', { action: 'deliver', opKey: 'publish' })).toMatchObject({ state: 'no_change', written: [] });
      expect(text(root, 'source.txt')).toBe('original');
    })[0]!;
    await stopped(root, name);
    await dispatch(main, [item(name)], async coordinator => {
      expect(text(coordinator.ctx.cwd, 'source.txt')).toBe('original');
      expect(text(coordinator.ctx.cwd, 'kept.txt')).toBe('saved move');
      for (const path of ['staging.txt', 'before.txt', 'cache.tmp', 'other.tmp']) expect(existsSync(join(coordinator.ctx.cwd, path))).toBe(false);
    })[0]!;
    await stopped(root, name);
  });
}, 30_000);

live('an ignored move preserves a replacement at the source and never aliases a child moved back out', async () => {
  using fixture = sandbox();
  const root = fixture.folder();
  repository(root, { '.gitignore': '*.tmp\n', 'source.txt': 'old', 'd/a': 'child' });
  const baseline = prepareBaseline(root);
  const workspace = await mountWorkspace(baseline, 1);
  let id: string;
  try {
    const { cwd } = await workspace.openView('main', 1);
    renameSync(join(cwd, 'source.txt'), join(cwd, 'source.tmp'));
    file(cwd, 'source.txt', 'replacement');
    renameSync(join(cwd, 'd'), join(cwd, 'hidden.tmp'));
    renameSync(join(cwd, 'hidden.tmp/a'), join(cwd, 'out.txt'));
    const point = await workspace.checkpoint('main');
    expect(point.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'source.txt', object: digest('replacement') }),
      expect.objectContaining({ path: 'd/a', mode: 0 }),
      expect.objectContaining({ path: 'out.txt', object: digest('child') }),
    ]));
    const switched = await workspace.switchView!('main', 1, point.seq, point.changes);
    id = switched.id;
    expect(text(cwd, 'source.tmp')).toBe('old');
    expect(text(cwd, 'source.txt')).toBe('replacement');
    expect(text(cwd, 'out.txt')).toBe('child');
    expect(existsSync(join(cwd, 'd/a'))).toBe(false);
  } finally { await workspace.close(); }
  const restored = await mountWorkspace(baseline, 2);
  try {
    const { cwd } = await restored.openView('main', 2, id);
    expect(text(cwd, 'source.txt')).toBe('replacement');
    expect(text(cwd, 'out.txt')).toBe('child');
    expect(readdirSync(join(cwd, 'd'))).toEqual([]);
    for (const path of ['source.tmp', 'hidden.tmp']) expect(existsSync(join(cwd, path))).toBe(false);
  } finally { await restored.close(); }
}, 15_000);

live('a push colliding with a temporary mainline file retains both views and retries after moving it aside', async () => {
  using fixture = sandbox();
  const root = fixture.folder();
  repository(root, { '.gitignore': '# no exclusions\n' });
  const name = 'CollisionTeam';
  await withMain(root, async main => {
    await dispatch(main, [item(name)], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      const head = team(root, name).workspace!.head;
      file(cwd, '.gitignore', '*.bin\n');
      file(cwd, 'temp.bin', 'private mainline');
      file(cwd, 'unrelated.bin', 'other temporary data');
      file(cwd, 'notes.txt', 'ordinary draft');
      await dispatch(coordinator, [item('CollisionExpert')], async expert => {
        file(expert.ctx.cwd, 'temp.bin', 'expert content');
        const submit = { outcome: 'submit', kind: 'files', opKey: 'collision', summary: 'Push a tracked result' };
        const pending = await expert.execute('handoff', submit);
        const board = team(root, name);
        expect(board.workspace!.head).toBe(head);
        const branch = board.groups!.find(group => group.kind === 'branch')!;
        expect(branch.head).not.toBe(head);
        expect(pending).toMatchObject({ state: 'pending', disposition: 'pending', code: 'EPHEMERAL_CONFLICT', paths: ['temp.bin'],
          save: { state: 'saved', head: branch.head, paths: ['temp.bin'] } });
        expect(pending).not.toHaveProperty('push');
        using db = stateDb(root);
        expect(db.query(`SELECT 1 FROM workspace_proof_state WHERE json_extract(payload,'$.branchInstall') IS NOT NULL`).get()).toBeNull();
        expect(text(cwd, 'temp.bin')).toBe('private mainline');
        expect(text(expert.ctx.cwd, 'temp.bin')).toBe('expert content');
        expect(text(cwd, 'unrelated.bin')).toBe('other temporary data');
        expect(text(cwd, 'notes.txt')).toBe('ordinary draft');
        renameSync(join(cwd, 'temp.bin'), join(cwd, 'aside.bin'));
        expect(await expert.execute('handoff', submit)).toMatchObject({ state: 'succeeded', disposition: 'merged',
          save: { head: branch.head }, push: { state: 'merged', paths: ['temp.bin'] } });
      })[0]!;
      expect(text(cwd, 'temp.bin')).toBe('expert content');
      expect(text(cwd, 'aside.bin')).toBe('private mainline');
      expect(text(cwd, 'unrelated.bin')).toBe('other temporary data');
      expect(text(cwd, 'notes.txt')).toBe('ordinary draft');
    })[0]!;
    await stopped(root, name);
    await dispatch(main, [item(name)], async coordinator => {
      const cwd = coordinator.ctx.cwd;
      expect(text(cwd, 'temp.bin')).toBe('expert content');
      expect(text(cwd, 'notes.txt')).toBe('ordinary draft');
      expect(existsSync(join(cwd, 'aside.bin'))).toBe(false);
      expect(existsSync(join(cwd, 'unrelated.bin'))).toBe(false);
    })[0]!;
    await stopped(root, name);
  });
}, 30_000);

live('accepting a deleted temporary name elsewhere does not invalidate the expert checkpoint', async () => {
  using fixture = sandbox();
  const root = fixture.folder();
  repository(root, { '.gitignore': '# no exclusions\n' });
  const name = 'NamespaceTeam';
  await withMain(root, async main => {
    await dispatch(main, [item(name)], async coordinator => {
      await dispatch(coordinator, [item('NamespaceExpert')], async expert => {
        const cwd = expert.ctx.cwd;
        file(cwd, '.gitignore', '*.tmp\n');
        file(cwd, 'x.tmp', 'never saved');
        rmSync(join(cwd, 'x.tmp'));
        file(cwd, 'draft.txt', 'pending work');
        const ready = (opKey: string, paths: string[]) => expert.execute('handoff', { outcome: 'ready', opKey, paths, summary: 'Save selection' });
        expect(await ready('observe', [])).toMatchObject({ state: 'succeeded', save: { state: 'no_change', paths: [] } });
        file(coordinator.ctx.cwd, 'x.tmp', 'accepted mainline');
        expect(await coordinator.execute('project', { action: 'save', opKey: 'add' })).toMatchObject({ state: 'saved', paths: ['x.tmp'] });
        expect(await coordinator.execute('project', { action: 'deliver', opKey: 'accept' })).toMatchObject({ state: 'delivered', accepted: ['x.tmp'] });
        // The expert has not written since the checkpoint; protection alone may change its projected namespace.
        expect(await ready('save', ['draft.txt'])).toMatchObject({ state: 'succeeded', save: { state: 'saved', paths: ['draft.txt'] } });
        file(cwd, 'x.tmp', 'protected expert edit');
        expect(await expert.execute('handoff', { outcome: 'submit', kind: 'report', summary: 'No push' })).toMatchObject({ state: 'succeeded' });
      })[0]!;
    })[0]!;
    await stopped(root, name);
    await dispatch(main, [item(name)], async coordinator => {
      await dispatch(coordinator, [item('NamespaceReader')], async expert => {
        expect(text(expert.ctx.cwd, 'draft.txt')).toBe('pending work');
        expect(text(expert.ctx.cwd, 'x.tmp')).toBe('protected expert edit');
        expect(text(root, 'x.tmp')).toBe('accepted mainline');
        expect(await expert.execute('handoff', { outcome: 'submit', kind: 'report', summary: 'Read only' })).toMatchObject({ state: 'succeeded' });
      })[0]!;
    })[0]!;
    await stopped(root, name);
  });
}, 30_000);

live('native capture follows rule edits and moves without persisting a split rename', async () => {
  using fixture = sandbox();
  const root = fixture.folder();
  repository(root, { '.gitignore': '*.tmp\n', 'source.txt': 'original' });
  const baseline = prepareBaseline(root);
  const workspace = await mountWorkspace(baseline, 1);
  let id: string;
  try {
    const { cwd } = await workspace.openView('main', 1);
    file(cwd, 'promote.tmp', 'eligible by rule');
    file(cwd, 'rename.tmp', 'eligible by move');
    file(cwd, 'discard.tmp', 'deleted while ignored');
    rmSync(join(cwd, 'discard.tmp'));
    const initial = await workspace.capture('main', []);
    expect(initial.changes).toEqual([]);
    expect(initial.revisions).toEqual([]);
    expect(objectInventory(root).cas.map(row => row.digest)).not.toContain(digest('eligible by rule'));
    file(cwd, 'later.txt', 'eligible before rule change');
    file(cwd, '.gitignore', '*.tmp\n!promote.tmp\nlater.txt\n');
    file(cwd, 'later.txt', 'private after rule change');
    renameSync(join(cwd, 'rename.tmp'), join(cwd, 'eligible.txt'));
    renameSync(join(cwd, 'source.txt'), join(cwd, 'hidden.tmp'));
    expect(text(cwd, 'hidden.tmp')).toBe('original');
    expect(existsSync(join(cwd, 'source.txt'))).toBe(false);
    expect(text(cwd, 'later.txt')).toBe('private after rule change');
    const point = await workspace.checkpoint('main');
    id = point.id;
    expect(point.changes.map(entry => entry.path).sort()).toEqual(['.gitignore', 'eligible.txt', 'promote.tmp']);
    const manifest = bytes(join(control(root), 'checkpoints'), `${id}.checkpoint`);
    for (const path of ['hidden.tmp', 'later.txt', 'rename.tmp', 'discard.tmp']) {
      expect(point.revisions.some(entry => entry.path === path), path).toBe(false);
      expect(manifest.includes(path), path).toBe(false);
    }
    expect(objectInventory(root).cas.map(row => row.digest)).not.toContain(digest('private after rule change'));
  } finally { await workspace.close(); }
  const restored = await mountWorkspace(baseline, 2);
  try {
    const { cwd } = await restored.openView('main', 2, id);
    expect(text(cwd, 'source.txt')).toBe('original');
    expect(text(cwd, 'eligible.txt')).toBe('eligible by move');
    expect(text(cwd, 'promote.tmp')).toBe('eligible by rule');
    for (const path of ['hidden.tmp', 'later.txt', 'rename.tmp', 'discard.tmp']) expect(existsSync(join(cwd, path)), path).toBe(false);
  } finally { await restored.close(); }
}, 15_000);
