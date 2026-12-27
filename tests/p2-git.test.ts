import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { issueReport, latestGitReport } from '../src/supervision/reports.ts';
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

test('a scoped native commit uses worktree values and leaves unrelated index entries; reconciliation does not repeat it', () => fixture(async (root, scope) => {
  const source = join(scope, 'source.txt');
  writeFileSync(source, 'Staged middle value\n');
  writeFileSync(join(root, 'outside.txt'), 'Unrelated staged value\n');
  git(root, ['add', '--', 'project/source.txt', 'outside.txt']).check();
  writeFileSync(source, 'Final user and team value\n');
  writeFileSync(join(scope, 'new.txt'), 'Eligible new file\n');
  writeFileSync(join(scope, 'ignored.txt'), 'Local ignored file\n');
  const store = openWorkspaceStore(scope, 'isolated');
  try {
    store.start('Keep the scoped final files');
    const lease = store.claimCoordinator('owner');
    store.mutate(board => { board.workspace!.coordinatorMember = 'Lead'; }, lease);
    await prepareStartupBaseline({ root: scope, store, lease });
    const baseline = store.baseline();
    const oldIndex = readFileSync(baseline.repository.indexPath);
    const outside = git(root, ['ls-files', '--stage', '--', 'outside.txt']).check();
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(baseline.head);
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
    store.updateSupervision(lease, board => issueReport(board, 'manual', { summary: 'Checked scoped commit',
      evidence: [head], next: 'Keep the goal open for follow-up', git: { state: 'committed', commit: head } }));
    expect(store.view().closed).toBeFalse();
    expect(store.view().goalCompletions).toBeUndefined();
    store.releaseCoordinator(lease);
    const reopened = openWorkspaceStore(scope, 'isolated');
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

test.each(['blocked', 'no_change'] as const)('reporting %s does not try a Git commit on exit or recovery', state => fixture(async (root, scope) => {
  const source = join(scope, 'source.txt');
  const store = openWorkspaceStore(scope, 'local');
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
      expect(git(scope, ['commit', '-qm', 'Fails on missing path', '--only', '--', 'does-not-exist']).code).not.toBe(0);
    }
    const base = store.baseline();
    const before = readFileSync(base.repository.indexPath);
    const bytes = readFileSync(source);
    store.updateSupervision(lease, board => issueReport(board, 'manual', { summary: state === 'blocked' ? 'Git rejected the commit' : 'No net change',
      evidence: ['Compared worktree and parent'], next: 'Report the outcome', git: { state } }));
    store.releaseCoordinator(lease);
    await reconcileWorkspace(store);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(base.head);
    expect(readFileSync(base.repository.indexPath)).toEqual(before);
    expect(readFileSync(source)).toEqual(bytes);
    expect(latestGitReport(store.view())).toMatchObject({ git: { state } });
  } finally { store.close(); }
}));
