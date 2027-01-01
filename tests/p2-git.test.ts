import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureProject } from '../src/baseline/baseline-capture.ts';
import { digest, git } from '../src/baseline/baseline-git.ts';
import { readContent } from '../src/storage/content-objects.ts';
import { revisionChanges, revisionTree } from '../src/storage/version-store.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { latestGitReport } from '../src/supervision/reports.ts';
import { archivedReport } from './archived-report.ts';
import { prepareStartupBaseline } from '../src/tools/project.ts';
import { reconcileWorkspace } from '../src/tools/recovery.ts';

async function fixture(exercise: (root: string, scope: string) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'conductor-native-git-')));
  const scope = join(root, 'project');
  try {
    mkdirSync(scope);
    git(root, ['init', '-b', 'team', '--template=']).check();
    for (const [name, value] of [['user.name', 'Fixture'], ['user.email', 'fixture@example.invalid'],
      ['core.autocrlf', 'false'], ['commit.gpgsign', 'false'], ['core.hooksPath', '.git/empty-hooks']] as const) {
      git(root, ['config', name, value]).check();
    }
    writeFileSync(join(root, '.gitignore'), '/project/ignored.txt\n/project/.omp/\n');
    writeFileSync(join(root, 'outside.txt'), 'Outside parent\n');
    writeFileSync(join(scope, 'source.txt'), 'Parent value\n');
    git(root, ['add', '--', '.gitignore', 'project/source.txt', 'outside.txt']).check();
    git(root, ['commit', '-qm', 'Initial']).check();
    await exercise(root, scope);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('startup captures the requested team even when a newer team exists', () => fixture(async (root, scope) => {
  const one = openWorkspaceStore(scope);
  one.start('First team');
  const oneLease = one.claimCoordinator('first');
  const two = openWorkspaceStore(scope);
  try {
    two.start('Second team');
    const twoLease = two.claimCoordinator('second');

    const source = join(scope, 'source.txt');
    writeFileSync(source, 'Staged value\n');
    git(scope, ['add', '--', 'source.txt']).check();
    writeFileSync(source, 'User working copy\n');
    const ignore = join(scope, '.gitignore');
    writeFileSync(ignore, 'first-rule\n');
    writeFileSync(join(scope, 'extra.txt'), 'Untracked input\n');
    writeFileSync(join(scope, 'ignored.txt'), 'Ignored input\n');
    const internal = join(scope, '.omp', 'conductor', 'mounts', 'test');
    mkdirSync(internal, { recursive: true });
    writeFileSync(join(internal, 'other-team.txt'), 'Another branch\n');
    const indexPath = join(root, '.git', 'index');
    const index = readFileSync(indexPath);
    const head = git(root, ['rev-parse', 'HEAD']).text();

    await captureProject(one, oneLease);
    expect(two.view().workspace!.baselineId).toBeUndefined();
    writeFileSync(ignore, 'second-rule\n');
    await captureProject(two, twoLease);

    for (const [store, rules] of [[one, 'first-rule\n'], [two, 'second-rule\n']] as const) {
      const baseline = store.baseline();
      expect(baseline.head).toBe(head);
      expect(baseline.targetRef).toBe('refs/heads/team');
      expect(baseline.index).toEqual({ fingerprint: digest(index), entries: [] });
      store.read((board, db) => {
        const { goalId, head: mainline } = board.workspace!;
        const tree = revisionTree(db, baseline, mainline!, goalId);
        const bytes = (path: string) => {
          const entry = tree.get(path)!;
          return readContent(scope, entry.object!, entry.size).toString();
        };
        expect(bytes('source.txt')).toBe('Parent value\n');
        expect(bytes('.gitignore')).toBe(rules);
        for (const path of ['extra.txt', 'ignored.txt', 'outside.txt', '.omp']) expect(tree.has(path)).toBeFalse();
        expect(revisionChanges(db, baseline, baseline.tree, mainline!, goalId)).toEqual([]);
      });
    }
    expect(readFileSync(indexPath)).toEqual(index);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(head);
    expect(git(scope, ['show', ':project/source.txt']).check().toString()).toBe('Staged value\n');
    expect(readFileSync(source, 'utf8')).toBe('User working copy\n');
    expect(readFileSync(ignore, 'utf8')).toBe('second-rule\n');
  } finally {
    two.close();
    one.close();
  }
}));

test('worker startup reports missing Git history without creating it', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'conductor-no-git-')));
  try {
    writeFileSync(join(root, 'source.txt'), 'Existing input\n');
    const store = openWorkspaceStore(root);
    try {
      store.start('Needs an existing baseline');
      const lease = store.claimCoordinator('owner');
      await expect(captureProject(store, lease)).rejects.toThrow(/No Git baseline/);
      expect(store.view().workspace!.baselineId).toBeUndefined();
      expect(existsSync(join(root, '.git'))).toBeFalse();
      expect(existsSync(join(root, '.gitignore'))).toBeFalse();
      expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('Existing input\n');
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('recording an externally committed scoped result does not repeat it during reconciliation', () => fixture(async (root, scope) => {
  const source = join(scope, 'source.txt');
  writeFileSync(source, 'Staged middle value\n');
  writeFileSync(join(root, 'outside.txt'), 'Unrelated staged value\n');
  git(root, ['add', '--', 'project/source.txt', 'outside.txt']).check();
  writeFileSync(source, 'Final user and team value\n');
  writeFileSync(join(scope, 'new.txt'), 'Eligible new file\n');
  writeFileSync(join(scope, 'ignored.txt'), 'Local ignored file\n');
  const oldIndex = readFileSync(join(root, '.git', 'index'));
  const startingHead = git(root, ['rev-parse', 'HEAD']).text();
  const store = openWorkspaceStore(scope);
  try {
    store.start('Keep the scoped final files');
    const lease = store.claimCoordinator('owner');
    store.mutate(board => { board.workspace!.coordinatorMember = 'Lead'; }, lease);
    await prepareStartupBaseline({ root: scope, store, lease });
    const baseline = store.baseline();
    const outside = git(root, ['ls-files', '--stage', '--', 'outside.txt']).check();
    expect(baseline.head).toBe(startingHead);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(startingHead);
    expect(readFileSync(baseline.repository.indexPath)).toEqual(oldIndex);

    // These are explicit Git calls, not Conductor delivery actions.
    const untracked = git(scope, ['ls-files', '--others', '--exclude-standard', '--', '.']).text();
    expect(untracked).toBe('new.txt');
    git(scope, ['add', '--', 'new.txt']).check();
    git(scope, ['commit', '-qm', 'Record scoped result', '--only', '--', 'source.txt', 'new.txt']).check();
    const head = git(root, ['rev-parse', 'HEAD']).text();
    expect(git(root, ['rev-list', '--parents', '-1', 'HEAD']).text()).toBe(`${head} ${baseline.head}`);
    expect(git(root, ['show', 'HEAD:project/source.txt']).check().toString()).toBe('Final user and team value\n');
    expect(git(root, ['show', 'HEAD:project/new.txt']).check().toString()).toBe('Eligible new file\n');
    expect(git(root, ['show', 'HEAD:project/ignored.txt']).code).not.toBe(0);
    expect(git(root, ['show', 'HEAD:outside.txt']).check().toString()).toBe('Outside parent\n');
    expect(git(root, ['ls-files', '--stage', '--', 'outside.txt']).check()).toEqual(outside);
    const branch = git(root, ['symbolic-ref', 'HEAD']).text();
    const index = readFileSync(baseline.repository.indexPath);

    expect(store.view().delivery).toBeUndefined();
    expect(latestGitReport(store.view())).toBeUndefined();
    store.mutate(board => archivedReport(board, 'manual', { summary: 'Checked scoped commit',
      evidence: [head], next: 'Keep the goal open for follow-up', git: { state: 'committed', commit: head } }), lease);
    expect(store.view().closed).toBeFalse();
    expect(store.view().goalCompletions).toBeUndefined();
    store.releaseCoordinator(lease);
    const reopened = openWorkspaceStore(scope, lease.goalId);
    try {
      await reconcileWorkspace(reopened);
      await reconcileWorkspace(reopened);
      expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(head);
      expect(git(root, ['symbolic-ref', 'HEAD']).text()).toBe(branch);
      expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
      expect(latestGitReport(reopened.view())).toMatchObject({ git: { state: 'committed', commit: head } });
      expect(reopened.view().delivery).toBeUndefined();
    } finally { reopened.close(); }
  } finally { store.close(); }
}));

test.each(['blocked', 'no_change', 'not_committed'] as const)('reporting %s does not try a Git commit on exit or recovery', state => fixture(async (root, scope) => {
  const source = join(scope, 'source.txt');
  const store = openWorkspaceStore(scope);
  try {
    store.start('Review scoped Git changes');
    const lease = store.claimCoordinator('owner');
    store.mutate(board => { board.workspace!.coordinatorMember = 'Lead'; }, lease);
    await prepareStartupBaseline({ root: scope, store, lease });
    writeFileSync(source, 'Staged change\n');
    git(scope, ['add', '--', 'source.txt']).check();
    if (state === 'no_change') {
      writeFileSync(source, 'Parent value\n');
      expect(git(scope, ['-c', 'diff.autoRefreshIndex=false', 'diff', '--exit-code', 'HEAD', '--', 'source.txt']).code).toBe(0);
    } else {
      writeFileSync(source, 'Uncommitted final value\n');
      if (state === 'blocked') {
        expect(git(scope, ['commit', '-qm', 'Fails on missing path', '--only', '--', 'does-not-exist']).code).not.toBe(0);
      }
    }
    const base = store.baseline();
    const before = readFileSync(base.repository.indexPath);
    const bytes = readFileSync(source);
    const summary = { blocked: 'Git rejected the commit', no_change: 'No net change', not_committed: 'No commit authorized' }[state];
    store.mutate(board => archivedReport(board, 'manual', { summary,
      evidence: ['Compared worktree and parent'], next: 'Report the outcome', git: { state } }), lease);
    store.releaseCoordinator(lease);
    await reconcileWorkspace(store);
    expect(base.head).toBe(git(root, ['rev-parse', 'HEAD']).text());
    expect(readFileSync(base.repository.indexPath)).toEqual(before);
    expect(readFileSync(source)).toEqual(bytes);
    expect(latestGitReport(store.view())).toMatchObject({ git: { state } });
  } finally { store.close(); }
}));
