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
import { controlGoal, controlLocation, type ControlGoal } from '../src/storage/control-db.ts';
import { epochRecoveryStatus } from '../src/storage/epoch-recovery.ts';
import { previewWorkspaceCleanup, removeWorkspaces } from '../src/storage/workspace-management.ts';
import { openNamedTeam, openWorkspaceStore, type WorkspaceStore } from '../src/storage/workspace-store.ts';
import { archivedReport } from './archived-report.ts';
import { reconcileWorkspace, registerRecoveryCommands } from '../src/tools/recovery.ts';
import { initial } from './p2-interrupt.ts';

function fixtureRepo(root: string, message = 'Initial') {
  git(root, ['init', '-b', 'fixture', '--template=']).check();
  git(root, ['config', 'core.autocrlf', 'false']).check();
  git(root, ['add', '--', 'source.txt']).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', message]).check();
}

async function runCommand(root: string, open: (teamId?: string) => WorkspaceStore, name: string, args = '') {
  type Command = Parameters<ExtensionAPI['registerCommand']>[1];
  let handler: Command['handler'] | undefined;
  const messages: { text: string; kind: string }[] = [];
  registerRecoveryCommands({ registerCommand(commandName: string, command: Command) {
    if (commandName === name) handler = command.handler;
  } } as unknown as ExtensionAPI, (_ctx, teamId) => open(teamId));
  await handler!(args, { cwd: root, hasUI: false, ui: {
    notify(text: string, kind: string) { messages.push({ text, kind }); },
  } } as unknown as Parameters<Command['handler']>[1]);
  return messages;
}

function teamHistory(root: string, store: WorkspaceStore, args = '') {
  return runCommand(root, () => store, 'team-history', args).then(messages => messages.map(({ text }) => text));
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

function goalId(store: WorkspaceStore) { return store.view().workspace!.goalId; }

function interrupted(stage: 'legacy-pending' | 'init-no-journal' | 'init-unsealed' | 'init-sealed',
  inspect: (store: WorkspaceStore, other: WorkspaceStore, root: string, scratch: string) => Promise<void>) {
  return fixture(async (root, scratch) => {
    if (stage === 'legacy-pending' || stage === 'init-sealed') fixtureRepo(root);
    if (stage === 'init-unsealed') git(root, ['init', '-b', 'fixture', '--template=']).check();
    const old = openNamedTeam(root, 'LegacyLead', 'Preserve the working files');
    const id = goalId(old);
    old.close();
    const other = openNamedTeam(root, 'OtherTeam', 'An unrelated team task');
    try {
      const result = spawnSync(process.execPath, [join(import.meta.dir, 'p2-interrupt.ts'), root, id, stage],
        { encoding: 'utf8', windowsHide: true, timeout: 8_000 });
      if (result.status !== 73) throw new Error(`Fixture failed at ${stage}: ${result.error ?? result.stderr} ${result.stdout}`);
      const store = openWorkspaceStore(root, id);
      try { await inspect(store, other, root, scratch); }
      finally { store.close(); }
    } finally { other.close(); }
  });
}

test('selected legacy delivery journal blocks only its own team and cannot advance Git', () => interrupted('legacy-pending', async (store, other, root) => {
  const id = goalId(store), otherId = goalId(other);
  const baseline = store.baseline();
  const index = readFileSync(baseline.repository.indexPath);
  const before = store.read((_board, db) => controlGoal(db, id));
  const otherBefore = other.view();
  const select = (teamId?: string) => {
    if (teamId === undefined || teamId === otherId) return other;
    if (teamId === id) return store;
    throw new Error(`Unexpected workspace ${teamId}`);
  };
  writeFileSync(join(root, 'source.txt'), 'New user file contents\n');
  expect(epochRecoveryStatus(store)).toMatchObject({ blockers: [expect.stringContaining('original format 5')],
    delivery: { state: 'pending', stage: 'prepared' } });
  expect(await runCommand(root, select, 'reconcile')).toMatchObject([{ kind: 'warning', text: expect.stringContaining('Select a team name') }]);
  expect(await runCommand(root, select, 'reconcile', 'status OtherTeam')).toMatchObject([{ kind: 'info',
    text: expect.not.stringContaining('old-finish') }]);
  expect(await runCommand(root, select, 'reconcile', 'LegacyLead')).toMatchObject([{ kind: 'warning',
    text: expect.stringMatching(/old-finish.*\/reconcile.*original format 5/) }]);
  expect(() => store.claimCoordinator('new-owner')).toThrow(/original format 5/);
  expect(store.read((_board, db) => controlGoal(db, id))).toEqual(before);
  expect(other.view()).toEqual(otherBefore);
  expect(baseline.head).toBe(git(root, ['rev-parse', 'HEAD']).text());
  expect(readFileSync(baseline.repository.indexPath)).toEqual(index);
  expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('New user file contents\n');
}));

test('recovery retires a stopped legacy initialization that issued no Git effects', () => interrupted('init-no-journal', async (store, other, root) => {
  const otherBefore = other.view();
  expect(epochRecoveryStatus(store)).toMatchObject({ initialization: { state: 'pending' } });
  expect(await reconcileWorkspace(store)).toMatchObject({ state: 'rotated', result: { state: 'aborted' } });
  await reconcileWorkspace(store);
  expect(existsSync(join(root, '.git'))).toBe(false);
  expect(store.view().workspace?.baselineId).toBeUndefined();
  expect(other.view()).toEqual(otherBefore);
}));

test('recovery preserves an unsealed legacy initializer and never writes to either Git repository', () => interrupted('init-unsealed', async (store, other, root, scratch) => {
  const journal = join(root, '.omp', 'conductor', 'initialization.json');
  const original = readFileSync(journal);
  const otherBefore = other.view();
  const checkUnborn = () => {
    expect(git(root, ['rev-parse', '--verify', 'HEAD']).code).not.toBe(0);
    expect(git(root, ['show-ref']).out).toHaveLength(0);
    expect(existsSync(join(root, '.git', 'index'))).toBe(false);
    expect(existsSync(join(root, '.git', 'index.lock'))).toBe(false);
    expect(readFileSync(journal)).toEqual(original);
  };
  await expect(reconcileWorkspace(store)).rejects.toThrow(/unsettled on-disk journal.*will not issue Git effects/);
  checkUnborn();
  renameSync(join(root, '.git'), join(scratch, 'old.git'));
  git(root, ['init', '-b', 'replacement', '--template=']).check();
  await expect(reconcileWorkspace(store)).rejects.toThrow(/unsettled on-disk journal.*will not issue Git effects/);
  expect(git(root, ['symbolic-ref', 'HEAD']).text()).toBe('refs/heads/replacement');
  checkUnborn();
  expect(existsSync(join(scratch, 'old.git', 'refs', 'heads', 'fixture'))).toBe(false);
  expect(other.view()).toEqual(otherBefore);
}));

test('recovery binds sealed historical initialization evidence without another commit', () => interrupted('init-sealed', async (store, other, root) => {
  const head = git(root, ['rev-parse', 'HEAD']).text();
  const index = readFileSync(join(root, '.git', 'index'));
  const otherBefore = other.view();
  expect(await reconcileWorkspace(store)).toMatchObject({ state: 'rotated', result: { state: 'prepared' } });
  await reconcileWorkspace(store);
  expect(store.baseline().initialization?.head).toBe(head);
  expect(git(root, ['rev-list', '--parents', 'HEAD']).text()).toBe(head);
  expect(readFileSync(join(root, '.git', 'index'))).toEqual(index);
  expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe(initial);
  expect(other.view()).toEqual(otherBefore);
}), 15_000);

test('selecting a migrated goal reads the original reports, retired receipts and restrictions, not the live teams', () => fixture(async (root, scratch) => {
  const store = openNamedTeam(root, 'OldLead', 'Original user objective');
  const other = openNamedTeam(root, 'NowLead', 'A different current team');
  const destination = join(scratch, 'export');
  mkdirSync(destination);
  try {
    const id = goalId(store);
    using db = new Database(controlLocation(root).file);
    const rowId = controlGoal(db, id)!.id;
    const legacy = store.view();
    delete legacy.workspace!.inputHistory;
    delete legacy.workspace!.nativeScope;
    delete legacy.workspace!.teamName;
    legacy.freeze = { id: 'old-candidate', state: 'blocked', commit: false };
    legacy.goalPlan = { revision: 1, text: legacy.goal, conditions: [], constraints: ['Keep the audit log'] };
    legacy.workspace!.coordinatorMember = 'OldLead';
    archivedReport(legacy, 'manual', { summary: 'Original audit recovered', evidence: ['Old audit log'], next: 'Keep the log' });
    const receipt = { goalId: id, runEpoch: 0, actorSid: 'old-lead', attemptId: 'coordinator', kind: 'plan',
      opKey: 'old-plan', state: 'succeeded', expectedRevision: 0, result: { summary: 'Private legacy plan' }, publishedRevision: 1 };
    db.exec(`CREATE TABLE workspace_legacy_receipts (
      goal_id TEXT NOT NULL, attempt_id TEXT NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(goal_id, attempt_id, key)
    )`);
    const insertReceipt = db.query('INSERT INTO workspace_legacy_receipts VALUES (?,?,?,?)');
    insertReceipt.run(id, receipt.attemptId, receipt.opKey, JSON.stringify(receipt));
    const otherId = goalId(other);
    insertReceipt.run(otherId, receipt.attemptId, receipt.opKey, JSON.stringify({ ...receipt, goalId: otherId }));
    db.run('UPDATE goals SET goal_format=5, snapshot=? WHERE id=?', [JSON.stringify({ board: legacy }), rowId]);

    const lease = store.claimCoordinator('successor');
    expect(store.view().goalPlan?.constraints).toEqual(['Keep the audit log']);
    expect(store.view().freeze).toBeUndefined();
    store.mutate(board => { board.goalPlan!.constraints = ['Current only']; }, lease);
    const before = db.query<ControlGoal, []>('SELECT id, goal_format AS format, snapshot FROM goals ORDER BY id').all();

    expect(legacyGoalHistory(root)).toEqual([`#${rowId} · format 5 · read-only migration archive`]);
    const detail = legacyGoalHistory(root, rowId);
    expect(detail).toContain('Historical Git selection (not a user restriction): do not commit');
    expect(detail).toContain('Saved goal constraint: Keep the audit log');
    expect(detail).toContain('Report #1');
    expect(detail.join('\n')).toMatch(/Retired records .* receipts: 1/);
    expect(detail.join('\n')).not.toMatch(/Current only|Private legacy plan/);
    expect(await teamHistory(root, other, `legacy ${rowId}`)).toEqual([detail.join('\n')]);
    expect(await teamHistory(root, other, `legacy ${controlGoal(db, otherId)!.id}`)).toEqual(['No matching legacy migration archive.']);
    await expect(exportDelivery(root, destination, rowId)).rejects.toThrow(/Only a closed delivery/);
    expect(db.query<ControlGoal, []>('SELECT id, goal_format AS format, snapshot FROM goals ORDER BY id').all()).toEqual(before);
    expect(existsSync(join(root, '.git'))).toBe(false);
    store.releaseCoordinator(lease);
  } finally { other.close(); store.close(); }
}));

test('team history distinguishes no report from a coordinator reporting no Git commit', () => fixture(async root => {
  const store = openWorkspaceStore(root);
  try {
    for (const [goal, gitNote] of [['No report', undefined], ['Reported uncommitted', { state: 'not_committed' }]] as const) {
      store.start(goal);
      const lease = store.claimCoordinator('owner');
      store.mutate(board => { board.workspace!.coordinatorMember = 'Coordinator'; }, lease);
      if (gitNote) store.mutate(board => archivedReport(board, 'manual', {
        summary: 'No Git commit requested', evidence: ['User asked not to commit'], next: 'Archive', git: gitNote,
      }), lease);
      store.mutate(board => { board.closed = true; }, lease);
      store.releaseCoordinator(lease);
    }
    expect(await teamHistory(root, store)).toEqual([
      '#2 Coordinator reported Git: not committed (not independently recorded) · Reported uncommitted\n' +
      '#1 Git outcome not independently recorded · No report',
    ]);
    expect(await teamHistory(root, store, '2')).toEqual(['#1 Git outcome not independently recorded · No report']);
    expect(existsSync(join(root, '.git'))).toBe(false);
  } finally { store.close(); }
}));

test('selecting a removed legacy delivery exports committed blobs; another team’s report is never an export receipt', () => fixture(async (root, scratch) => {
  fixtureRepo(root);
  const store = openNamedTeam(root, 'Historical', 'Historical delivery');
  const current = openNamedTeam(root, 'Current', 'Current report');
  const path = join(root, 'source.txt');
  const output = join(scratch, 'export');
  mkdirSync(output);
  try {
    const id = goalId(store);
    const lease = store.claimCoordinator('closed');
    const base = prepareBaseline(root);
    if (!base.head) throw new Error('Historical delivery requires a committed fixture.');
    store.setBaseline(base, lease);
    writeFileSync(path, 'Archived team bytes\n');
    git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-qm', 'Archived team commit', '--', 'source.txt']).check();
    const commit = git(root, ['rev-parse', 'HEAD']).text();
    const tree = git(root, ['rev-parse', 'HEAD^{tree}']).text();
    const reporting = current.claimCoordinator('reporter');
    current.mutate(board => { board.workspace!.coordinatorMember = 'Current'; }, reporting);
    current.mutate(board => archivedReport(board, 'manual', { summary: 'Git result', evidence: [commit], next: 'Archive',
      git: { state: 'committed', commit } }), reporting);
    current.mutate(board => archivedReport(board, 'interval', { summary: 'Later progress', evidence: ['Goal complete'], next: 'Archive' }), reporting);
    current.mutate(board => { board.closed = true; }, reporting);
    current.releaseCoordinator(reporting);
    await expect(exportDelivery(root, output)).rejects.toThrow(/No verified delivery/);
    expect(archivedGoals(root)[0]).toMatchObject({ commitId: null, reportedGit: { state: 'committed', commit } });

    store.mutate(board => { board.closed = true; }, lease);
    store.releaseCoordinator(lease);
    using db = new Database(controlLocation(root).file);
    const rowId = controlGoal(db, id)!.id;
    const board = store.view();
    const { targetRef } = base;
    const freezeId = 'old-freeze';
    delete board.workspace!.inputHistory;
    delete board.workspace!.nativeScope;
    delete board.workspace!.teamName;
    board.freeze = { id: freezeId, state: 'verified', binding: { parent: base.head, tree } };
    board.delivery = { state: 'committed', key: 'old-finish', freezeId, commit, parent: base.head, tree, targetRef };
    db.run('UPDATE goals SET goal_format=5, snapshot=? WHERE id=?', [JSON.stringify({ board }), rowId]);
    const preview = previewWorkspaceCleanup(root, { id });
    expect(removeWorkspaces(preview, new Set([id]), new Set())).toMatchObject([{ id, state: 'removed' }]);
    expect(() => openWorkspaceStore(root, id)).toThrow(/not found/i);
    writeFileSync(path, 'Later user work\n');
    const index = readFileSync(base.repository.indexPath);
    const originals = db.query<ControlGoal, []>('SELECT id, goal_format AS format, snapshot FROM goals ORDER BY id').all();
    expect(await teamHistory(root, current)).toEqual([
      `#2 Coordinator reported Git: committed ${commit} (not independently recorded) · Current report\n#${rowId} ${commit} · Historical delivery`,
    ]);
    expect(legacyGoalHistory(root, rowId).join('\n')).toContain('format 5');
    expect(await runCommand(root, () => current, 'export-team', `--goal=${rowId} ${output}`)).toEqual([
      { kind: 'info', text: 'Exported 1 files from the verified Git tree.' },
    ]);
    expect(readFileSync(join(output, 'source.txt'), 'utf8')).toBe('Archived team bytes\n');
    expect(readFileSync(path, 'utf8')).toBe('Later user work\n');
    expect(readFileSync(base.repository.indexPath)).toEqual(index);
    expect(git(root, ['rev-parse', 'HEAD']).text()).toBe(commit);
    expect(db.query<ControlGoal, []>('SELECT id, goal_format AS format, snapshot FROM goals ORDER BY id').all()).toEqual(originals);

    db.run("UPDATE goals SET snapshot=json_set(snapshot, '$.board.workspaceRemoved.goalId', ?) WHERE id=?", [goalId(current), rowId]);
    rmSync(join(output, 'source.txt'));
    await expect(exportDelivery(root, output, rowId)).rejects.toThrow(/Invalid legacy goal archive identity/);
    expect(existsSync(join(output, 'source.txt'))).toBe(false);
  } finally { current.close(); store.close(); }
}));
