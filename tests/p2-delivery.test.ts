import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, identity, stat } from '../src/baseline/baseline-git.ts';
import { archivedGoals, exportDelivery } from '../src/delivery/delivery-archive.ts';
import { contributionObjects } from '../src/collaboration/contribution-replay.ts';
import { collectWorkspaceObjects } from '../src/storage/workspace-collection.ts';
import { assertWorktreePublicationClear } from '../src/publication/publication-input.ts';
import { reconcileWorkspace } from '../src/tools/recovery.ts';
import { sharedDelivery } from '../src/ui/panel-data.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { checked, checks, combined, initial, staged, user } from './p2-interrupt.ts';
import { posixP2, waitForStoppedProvider } from './p2-recovery-fixture.ts';

const enabled = process.env.OMP_CONDUCTOR_LIVE === '1';
const live = test.skipIf(!enabled || (process.platform !== 'win32' && !posixP2));
const windowsLive = test.skipIf(process.platform !== 'win32' || !enabled);

async function interrupted(mode: 'local' | 'isolated', stage: string,
  inspect: (store: WorkspaceStore, root: string, scratch: string) => Promise<void>) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'conductor-p2-stop-')));
  const root = join(scratch, 'project');
  const previous = process.env.OMP_CONDUCTOR_P0_CHECKS;
  const home = process.env.HOME;
  let store: WorkspaceStore | undefined;
  try {
    mkdirSync(root);
    const crash = stage === 'init-before-ref' || stage === 'init-after-ref' || stage === 'init-replaced';
    const args = [join(import.meta.dir, 'p2-interrupt.ts'), root, mode, stage];
    if (crash) {
      writeFileSync(join(scratch, '.gitconfig'), '[user]\n\tname=Delivery fixture\n\temail=fixture@example.test\n[core]\n\tautocrlf=false\n');
      process.env.HOME = scratch;
      const harness = join(scratch, 'initialization.test.ts');
      // Interpose only the stop point in a separate process. Both the Git transaction
      // and the installed .git directory are real, with no simulated journal writes.
      writeFileSync(harness, `
        import { mock, test } from 'bun:test';
        import * as fs from 'node:fs';
        import { basename } from 'node:path';
        const native = { ...fs };
        mock.module('node:fs', () => ({ ...native,
          linkSync(from, to) {
            if (${stage !== 'init-after-ref'} && basename(from) === 'initial-index' && basename(to) === 'index.lock') process.exit(73);
            return native.linkSync(from, to);
          },
          renameSync(from, to) {
            if (basename(from) === 'index.lock' && basename(to) === 'index') process.exit(73);
            return native.renameSync(from, to);
          },
        }));
        // Load the real initializer only after installing the filesystem stop points.
        const { interrupt } = await import(${JSON.stringify(new URL('./p2-interrupt.ts', import.meta.url).href)});
        test('stop the initializer', () => interrupt(${JSON.stringify(root)}, '${mode}', '${stage}'), 30000);
      `);
      args.splice(0, args.length, 'test', harness);
    } else {
      git(root, ['init', '-b', 'work/feature']).check();
      git(root, ['config', 'user.name', 'Delivery fixture']).check();
      git(root, ['config', 'user.email', 'delivery@example.test']).check();
      git(root, ['config', 'core.autocrlf', 'false']).check();
    }
    const path = join(root, 'source.txt');
    writeFileSync(path, initial);
    if (!stage.startsWith('init')) {
      git(root, ['add', '--', 'source.txt']).check();
      git(root, ['-c', 'commit.gpgsign=false', 'commit', '-qm', 'Initial']).check();
      if (stage !== 'clean') {
        writeFileSync(path, staged);
        git(root, ['add', '--', 'source.txt']).check();
        writeFileSync(path, user);
        writeFileSync(join(root, 'local.txt'), 'Untracked user text');
      }
    }
    process.env.OMP_CONDUCTOR_P0_CHECKS = checks;
    const result = spawnSync(process.execPath, args,
      { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    if (result.status !== 73) throw new Error(`Fixture failed at ${stage}: ${result.error ?? result.stderr} ${result.stdout}`);
    store = openWorkspaceStore(root, mode);
    await waitForStoppedProvider(store);
    await inspect(store, root, scratch);
  } finally {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    if (previous === undefined) delete process.env.OMP_CONDUCTOR_P0_CHECKS;
    else process.env.OMP_CONDUCTOR_P0_CHECKS = previous;
    store?.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}

for (const mode of ['local', 'isolated'] as const) {
  live(`${mode}: a stopped intent before preparation cannot masquerade as a commit`, async () => {
    await interrupted(mode, 'intent', async (store, root) => {
      const baseline = store.baseline();
      for (let i = 0; i < 2; ++i) {
        await reconcileWorkspace(store);
        expect(store.view().closed).toBeFalse();
        expect(store.view().delivery).toBeUndefined();
        expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(baseline.head);
        expect(git(root, ['show', ':source.txt']).check().toString()).toBe(staged);
        expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe(combined);
        assertWorktreePublicationClear(baseline);
      }
    });
  }, 60_000);

  for (const stage of ['prepared', 'advanced', 'installed', 'verified', 'closed', 'overlap', 'clean']) {
    const clean = stage === 'clean';
    const scenario = clean ? 'clean delivery closes on one verified local commit'
      : `exit at ${stage} recovers one verified commit, no worktree replay and export from the Git tree`;
    live(`${mode}: ${scenario}`, async () => {
      await interrupted(mode, stage, async (store, root, scratch) => {
        const before = store.view();
        const source = join(root, 'source.txt');
        const stamp = stat(source)!;
        const delivery = before.delivery!;
        const commit = delivery.state === 'pending' ? delivery.journal!.commit : delivery.commit;
        const baseline = store.baseline();
        expect(before.closed).toBe(clean || stage === 'closed' || stage === 'overlap');
        if (stage === 'advanced') expect(() => collectWorkspaceObjects(store)).toThrow('settled');
        expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(stage === 'prepared' ? baseline.head : commit!);
        if (stage === 'advanced') expect(git(root, ['show', ':source.txt']).check().toString()).toBe(staged);
        if (clean) expect(git(root, ['status', '--porcelain', '--untracked-files=no']).text()).toBe('');
        const outcome = await reconcileWorkspace(store);
        if (!store.view().closed) throw new Error(`Recovery did not close: ${JSON.stringify(outcome)}`);
        await reconcileWorkspace(store);
        const after = store.view();
        expect(after.delivery).toMatchObject({ state: 'committed', parent: baseline.head, commit, targetRef: 'refs/heads/work/feature',
          tree: git(root, ['rev-parse', 'HEAD^{tree}']).text(), pushed: false });
        expect(sharedDelivery(after).state).toContain('Local Git commit verified');
        expect(git(root, ['rev-list', '--parents', '-1', 'HEAD']).text()).toBe(`${commit} ${baseline.head}`);
        expect(git(root, ['show', 'HEAD:source.txt']).check().toString()).toBe(checked);
        expect(git(root, ['show', ':source.txt']).check().toString()).toBe(clean ? checked : staged.replace('south=0', 'south=2'));
        expect(readFileSync(source, 'utf8')).toBe(clean ? checked : combined);
        if (!clean) expect(readFileSync(join(root, 'local.txt'), 'utf8')).toBe('Untracked user text');
        expect(identity(stat(source)!)).toBe(identity(stamp));
        expect(stat(source)!.mtimeNs).toBe(stamp.mtimeNs);
        assertWorktreePublicationClear(baseline);
        if (stage === 'closed') {
          const objects = contributionObjects(root);
          const id = objects.write(Buffer.from('orphan from interrupted capture'));
          const preview = collectWorkspaceObjects(store);
          expect(preview.candidates).toBeGreaterThanOrEqual(1);
          expect(() => collectWorkspaceObjects(store, 'obsolete')).toThrow('changed');
          expect(collectWorkspaceObjects(store, preview.approval).collected).toBe(preview.candidates);
          expect(existsSync(join(root, '.omp', 'conductor', 'objects', id))).toBeFalse();
          const original = baseline.entries.find(entry => entry.path === 'source.txt')!;
          expect(objects.read(original).toString()).toBe(user);
        }
        const archive = archivedGoals(root)[0]!;
        expect(archive.commitId).toBe(commit!);
        const destination = join(scratch, 'export');
        mkdirSync(destination);
        writeFileSync(source, 'User edited the real checkout again');
        expect(await exportDelivery(root, destination, archive.id)).toEqual({ file_count: 1 });
        expect(readFileSync(join(destination, 'source.txt'), 'utf8')).toBe(checked);
        expect(existsSync(join(destination, 'local.txt'))).toBeFalse();
        await expect(exportDelivery(root, destination)).rejects.toThrow('empty');
        const nested = join(root, 'empty');
        mkdirSync(nested);
        await expect(exportDelivery(root, nested)).rejects.toThrow('independent');
      });
    }, 75_000);
  }

  for (const drift of ['index', 'descendant', 'work', 'published-file']) {
    windowsLive(`${mode}: ${drift} after reference advance is not overwritten or reported as delivered`, async () => {
      await interrupted(mode, 'advanced', async (store, root) => {
        const real = store.baseline().repository;
        const commit = git(root, ['rev-parse', 'HEAD']).text();
        const file = join(root, drift === 'published-file' ? 'source.txt' : 'local.txt');
        writeFileSync(file, 'New user content');
        if (drift === 'index' || drift === 'descendant') {
          // Simulate the user deliberately replacing the interrupted index, without editing the prepared hardlink.
          renameSync(`${real.indexPath}.lock`, `${real.indexPath}.interrupted`);
          git(root, ['add', '--', 'local.txt']).check();
          if (drift === 'descendant') git(root, ['commit', '-qm', 'Later user commit', '--', 'local.txt']).check();
        }
        const head = git(root, ['rev-parse', 'HEAD']).text();
        const index = readFileSync(real.indexPath);
        for (let n = 0; n < 2; n++) {
          await reconcileWorkspace(store);
          expect(store.view()).toMatchObject({ closed: false, delivery: { state: 'pending', journal: { commit } } });
          expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(head);
          expect(readFileSync(real.indexPath)).toEqual(index);
          expect(readFileSync(file, 'utf8')).toBe('New user content');
        }
        if (drift === 'descendant') expect(store.view().delivery).toMatchObject({ reason: expect.stringContaining('reachable') });
      });
    }, 45_000);
  }

  windowsLive(`${mode}: a replaced repository cannot inherit an initial approval`, async () => {
    await interrupted(mode, 'init-replaced', async (store, root) => {
      const repo = join(root, '.git');
      renameSync(repo, join(root, '..', 'original.git'));
      git(root, ['init', '-b', 'replacement']).check();
      const stamp = identity(stat(repo)!);
      await expect(reconcileWorkspace(store)).rejects.toThrow(/target branch changed|repository identity/);
      expect(identity(stat(repo)!)).toBe(stamp);
      expect(git(root, ['symbolic-ref', 'HEAD']).text()).toBe('refs/heads/replacement');
      expect(git(root, ['rev-parse', '--verify', 'HEAD']).code).not.toBe(0);
    });
  }, 30_000);

  for (const stage of ['initialize', 'initialized', 'init-before-ref', 'init-after-ref']) {
    live(`${mode}: recover ${stage} once under the persisted initial approval`, async () => {
      await interrupted(mode, stage, async (store, root) => {
        const head = git(root, ['rev-parse', '--verify', 'HEAD']);
        expect(head.code === 0).toBe(stage === 'initialized' || stage === 'init-after-ref');
        if (stage === 'init-after-ref') expect(existsSync(join(root, '.git', 'index.lock'))).toBeTrue();
        const result = await reconcileWorkspace(store);
        if (!store.view().workspace?.baselineId) throw new Error(`Missing baseline: ${JSON.stringify(result)}`);
        if (!head.code) expect(store.baseline().head).toBe(head.text());
        const first = store.baseline();
        await reconcileWorkspace(store);
        expect(first.initialization?.head).toBe(git(root, ['rev-list', '--parents', 'HEAD']).text());
        expect(store.baseline().head).toBe(first.head);
        expect(git(root, ['diff', '--cached', '--name-only']).text()).toBe('');
        expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe(initial);
      });
    }, 30_000);
  }
}
