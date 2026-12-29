import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../src/baseline/baseline-git.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { archivedGoals, exportDelivery, legacyGoalHistory } from '../src/delivery/delivery-archive.ts';
import { controlLocation, latestControlGoal } from '../src/storage/control-db.ts';
import { epochRecoveryStatus } from '../src/storage/epoch-recovery.ts';
import { issueReport } from '../src/supervision/reports.ts';
import { recoverApprovedStartup } from '../src/tools/project.ts';
import { reconcileWorkspace, registerRecoveryCommands } from '../src/tools/recovery.ts';
import { openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { initial } from './p2-interrupt.ts';
import { posixP2 } from './p2-recovery-fixture.ts';

const live = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1' || (process.platform !== 'win32' && !posixP2));
type Mode = 'local' | 'isolated';

function fixtureRepo(root: string) {
  git(root, ['init', '-b', 'fixture', '--template=']).check();
  git(root, ['config', 'core.autocrlf', 'false']).check();
  git(root, ['add', '--', 'source.txt']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Initial']).check();
}

async function teamHistory(root: string, store: WorkspaceStore) {
  type Command = Parameters<ExtensionAPI['registerCommand']>[1];
  let handler: Command['handler'] | undefined;
  const messages: string[] = [];
  registerRecoveryCommands({ registerCommand(name: string, command: Command) {
    if (name === 'team-history') handler = command.handler;
  } } as unknown as ExtensionAPI, () => store);
  await handler!('', { cwd: root, ui: { notify(text: string) { messages.push(text); } } } as unknown as Parameters<Command['handler']>[1]);
  return messages;
}

async function fixture(exercise: (root: string, scratch: string) => Promise<void>) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'conductor-delivery-test-')));
  const root = join(scratch, 'project');
  try {
    mkdirSync(root);
    writeFileSync(join(root, 'source.txt'), initial);
    await exercise(root, scratch);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

async function interrupted(mode: Mode, stage: string,
  inspect: (store: WorkspaceStore, root: string, scratch: string) => Promise<void>) {
  await fixture(async (root, scratch) => {
    const crash = stage === 'init-before-ref' || stage === 'init-after-ref';
    const args = [join(import.meta.dir, 'p2-interrupt.ts'), root, mode, stage];
    if (stage === 'legacy-pending') fixtureRepo(root);
    writeFileSync(join(scratch, '.gitconfig'), '[user]\n\tname=Fixture\n\temail=fixture@example.invalid\n[core]\n\tautocrlf=false\n');
    if (crash) {
      const harness = join(scratch, 'initialization.test.ts');
      // Stop only the child. The real Git ref/index updates and on-disk approval are not mocked.
      writeFileSync(harness, `
        import { mock, test } from 'bun:test';
        import * as fs from 'node:fs';
        import { basename } from 'node:path';
        const native = { ...fs };
        mock.module('node:fs', () => ({ ...native,
          linkSync(from, to) {
            if (${stage === 'init-before-ref'} && basename(from) === 'initial-index' && basename(to) === 'index.lock') process.exit(73);
            return native.linkSync(from, to);
          },
          renameSync(from, to) {
            if (basename(from) === 'index.lock' && basename(to) === 'index') process.exit(73);
            return native.renameSync(from, to);
          },
        }));
        // Import after registration so the real initializer captures the stopped filesystem calls.
        const { interrupt } = await import(${JSON.stringify(new URL('./p2-interrupt.ts', import.meta.url).href)});
        test('stop the initializer', () => interrupt(${JSON.stringify(root)}, '${mode}', '${stage}'), 20000);
      `);
      args.splice(0, args.length, 'test', harness);
    }
    const result = spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true,
      env: { ...process.env, HOME: scratch }, timeout: 20_000 });
    if (result.status !== 73) throw new Error(`Fixture failed at ${stage}: ${result.error ?? result.stderr} ${result.stdout}`);
    const store = openWorkspaceStore(root, mode);
    try { await inspect(store, root, scratch); }
    finally { store.close(); }
  });
}

for (const mode of ['local', 'isolated'] as const) {
  test(`${mode}: a legacy delivery journal requires its original reconciler and cannot advance Git`, () => interrupted(mode, 'legacy-pending', async (store, root) => {
    const baseline = store.baseline();
    const index = readFileSync(baseline.repository.indexPath);
    const before = store.read((_board, db) => latestControlGoal(db).get());
    writeFileSync(join(root, 'source.txt'), 'New user file contents\n');
    expect(epochRecoveryStatus(store)).toMatchObject({ blockers: [expect.stringContaining('original format 5')],
      delivery: { state: 'pending', stage: 'prepared' } });
    await expect(reconcileWorkspace(store)).rejects.toThrow(/old-finish.*\/reconcile.*original format 5/);
    expect(() => store.claimCoordinator('new-owner')).toThrow(/original format 5/);
    expect(store.read((_board, db) => latestControlGoal(db).get())).toEqual(before);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(baseline.head);
    expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
    expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('New user file contents\n');
  }));

  live(`${mode}: recovery can discard a stopped initialization intent that had no Git effects`, () => interrupted(mode, 'initialize', async (store, root) => {
    expect(existsSync(join(root, '.git'))).toBeFalse();
    expect(await reconcileWorkspace(store)).toMatchObject({ state: 'rotated', result: { state: 'aborted' } });
    await reconcileWorkspace(store);
    expect(existsSync(join(root, '.git'))).toBeFalse();
    expect(store.view().workspace?.baselineId).toBeUndefined();
  }));

  live(`${mode}: recovery binds a completed authorized initialization without committing again`, () => interrupted(mode, 'initialized', async (store, root) => {
    const head = git(root, ['rev-parse', 'HEAD']).text();
    const index = readFileSync(join(root, '.git/index'));
    await reconcileWorkspace(store);
    await reconcileWorkspace(store);
    expect(store.baseline().initialization?.head).toBe(head);
    expect(git(root, ['rev-list', '--parents', 'HEAD']).text()).toBe(head);
    expect(readFileSync(join(root, '.git/index'))).toEqual(index);
    expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe(initial);
  }));

  for (const stage of ['init-before-ref', 'init-after-ref']) {
    live(`${mode}: ${stage} requires exact startup approval; ordinary reconciliation never resumes Git`, () => interrupted(mode, stage, async (store, root) => {
      const head = () => git(root, ['rev-parse', '--verify', 'HEAD']);
      const oldHead = head();
      const approval = epochRecoveryStatus(store)!.initialization!.digest;
      const beforeRef = stage === 'init-before-ref';
      expect(oldHead.code !== 0).toBe(beforeRef);
      expect(existsSync(join(root, '.git', 'index.lock'))).toBe(!beforeRef);
      for (let n = 0; n < 2; n++) {
        await expect(reconcileWorkspace(store)).rejects.toThrow(`Restart with --approve-init=${approval}`);
        await expect(recoverApprovedStartup(store, '0'.repeat(64))).rejects.toThrow(/does not match/);
        expect(head().code).toBe(oldHead.code);
        expect(head().out).toEqual(oldHead.out);
        expect(existsSync(join(root, '.git', 'index'))).toBeFalse();
      }
      await recoverApprovedStartup(store, approval);
      await reconcileWorkspace(store);
      const recovered = store.baseline().head;
      expect(git(root, ['rev-list', '--parents', 'HEAD']).text()).toBe(recovered);
      if (!beforeRef) expect(recovered).toBe(oldHead.text());
      expect(git(root, ['show', ':source.txt']).check().toString()).toBe(initial);
      expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe(initial);
    }), 30_000);
  }
}

live('a replacement repository cannot inherit approved initialization', () => interrupted('local', 'init-before-ref', async (store, root, scratch) => {
  const approval = epochRecoveryStatus(store)!.initialization!.digest;
  renameSync(join(root, '.git'), join(scratch, 'old.git'));
  git(root, ['init', '-b', 'replacement', '--template=']).check();
  await expect(recoverApprovedStartup(store, approval)).rejects.toThrow(/target branch changed|repository identity/);
  expect(git(root, ['symbolic-ref', 'HEAD']).text()).toBe('refs/heads/replacement');
  expect(git(root, ['rev-parse', '--verify', 'HEAD']).code).not.toBe(0);
}));

test('format 6 reads archived selection and saved restrictions without exposing the current goal as history', () => fixture(async (root, scratch) => {
  const store = openWorkspaceStore(root, 'local');
  const destination = join(scratch, 'export');
  mkdirSync(destination);
  try {
    store.start('Original user objective');
    using db = new Database(controlLocation(root).file);
    const legacy = store.view();
    delete legacy.workspace!.inputHistory;
    legacy.freeze = { id: 'old-candidate', state: 'blocked', commit: false };
    legacy.goalPlan = { revision: 1, text: legacy.goal, conditions: [], constraints: ['Keep the audit log'] };
    db.run('UPDATE goals SET format=5, snapshot=?', [JSON.stringify({ board: legacy })]);

    const lease = store.claimCoordinator('successor');
    expect(store.view().goalPlan?.constraints).toEqual(['Keep the audit log']);
    expect(store.view().freeze).toBeUndefined();
    store.mutate(board => { board.goalPlan!.constraints = ['Current only']; }, lease);
    const before = latestControlGoal(db).get();

    expect(legacyGoalHistory(root)).toEqual(['#1 · format 5 · read-only migration archive']);
    const detail = legacyGoalHistory(root, 1);
    expect(detail).toContain('Historical Git selection (not a user restriction): do not commit');
    expect(detail).toContain('Saved goal constraint: Keep the audit log');
    expect(detail.join('\n')).not.toContain('Current only');
    await expect(exportDelivery(root, destination, 1)).rejects.toThrow(/Only a closed delivery/);
    expect(latestControlGoal(db).get()).toEqual(before);
    expect(existsSync(join(root, '.git'))).toBeFalse();
    store.releaseCoordinator(lease);
  } finally { store.close(); }
}));

test('team history distinguishes no report from the coordinator reporting no Git commit', () => fixture(async root => {
  const store = openWorkspaceStore(root, 'local');
  try {
    for (const [goal, git] of [['No report', undefined], ['Reported uncommitted', { state: 'not_committed' }]] as const) {
      store.start(goal);
      const lease = store.claimCoordinator('owner');
      store.mutate(board => { board.workspace!.coordinatorMember = 'Coordinator'; }, lease);
      if (git) store.updateSupervision(lease, board => issueReport(board, 'manual', {
        summary: 'No Git commit requested', evidence: ['User asked not to commit'], next: 'Archive', git,
      }));
      store.mutate(board => { board.closed = true; }, lease);
      store.releaseCoordinator(lease);
    }
    expect(await teamHistory(root, store)).toEqual([
      '#2 Coordinator reported Git: not committed (not independently recorded) · Reported uncommitted\n' +
      '#1 Git outcome not independently recorded · No report',
    ]);
    expect(existsSync(join(root, '.git'))).toBeFalse();
  } finally { store.close(); }
}));

test('a closed legacy delivery exports committed blobs; a current report is never an export receipt', () => fixture(async (root, scratch) => {
  fixtureRepo(root);
  const store = openWorkspaceStore(root, 'local');
  const path = join(root, 'source.txt');
  const output = join(scratch, 'export');
  mkdirSync(output);
  try {
    store.start('Historical delivery');
    const lease = store.claimCoordinator('closed');
    store.mutate(board => { board.workspace!.coordinatorMember = 'Coordinator'; }, lease);
    const base = prepareBaseline(root);
    store.setBaseline(base, lease);
    writeFileSync(path, 'Archived team bytes\n');
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-qm', 'Archived team commit', '--', 'source.txt']).check();
    const commit = git(root, ['rev-parse', 'HEAD']).text();
    const tree = git(root, ['rev-parse', 'HEAD^{tree}']).text();
    store.updateSupervision(lease, board => issueReport(board, 'manual', { summary: 'Git result', evidence: [commit], next: 'Archive',
      git: { state: 'committed', commit } }));
    store.updateSupervision(lease, board => issueReport(board, 'interval', { summary: 'Later progress', evidence: ['Goal complete'], next: 'Archive' }));
    store.mutate(board => { board.closed = true; }, lease);
    store.releaseCoordinator(lease);
    await expect(exportDelivery(root, output)).rejects.toThrow(/No verified delivery/);
    expect(archivedGoals(root)[0]).toMatchObject({ commitId: null, reportedGit: { state: 'committed', commit } });
    expect(await teamHistory(root, store)).toEqual([
      `#1 Coordinator reported Git: committed ${commit} (not independently recorded) · Historical delivery`,
    ]);
    using db = new Database(controlLocation(root).file);
    const board = store.view();
    const { targetRef } = base;
    const freezeId = 'old-freeze';
    delete board.workspace!.inputHistory;
    delete board.supervision;
    board.freeze = { id: freezeId, state: 'verified', binding: { parent: base.head, tree } };
    board.delivery = { state: 'committed', key: 'old-finish', freezeId, commit, parent: base.head, tree, targetRef };
    db.run('UPDATE goals SET format=5, snapshot=?', [JSON.stringify({ board })]);
    writeFileSync(path, 'Later user work\n');
    const index = readFileSync(base.repository.indexPath);
    const original = latestControlGoal(db).get();
    expect(archivedGoals(root)).toEqual([{ id: 1, format: 5, goal: board.goal, commitId: commit }]);
    expect(await teamHistory(root, store)).toEqual([`#1 ${commit} · Historical delivery`]);
    expect(legacyGoalHistory(root, 1).join('\n')).toContain('format 5');
    expect(await exportDelivery(root, output)).toEqual({ file_count: 1 });
    expect(readFileSync(join(output, 'source.txt'), 'utf8')).toBe('Archived team bytes\n');
    expect(readFileSync(path, 'utf8')).toBe('Later user work\n');
    expect(readFileSync(base.repository.indexPath)).toEqual(index);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(commit);
    expect(latestControlGoal(db).get()).toEqual(original);
  } finally { store.close(); }
}));
