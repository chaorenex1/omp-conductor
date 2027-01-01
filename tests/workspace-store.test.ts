import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { digest, directoryIdentity, git as repoGit, inspectRepository } from '../src/baseline/baseline-git.ts';
import { prepareBaseline, type Baseline } from '../src/baseline/baseline.ts';
import { checkRegistry } from '../src/collaboration/check-registry.ts';
import { contributionObjects, describeDelta, overlayTree, treeHash, type FileDelta, type Fragment } from '../src/collaboration/contribution-replay.ts';
import { archivedGoals, exportDelivery, legacyGoalHistory } from '../src/delivery/delivery-archive.ts';
import { applyGoalDirection, receiveFeedback } from '../src/planning/control.ts';
import { epochRecoveryStatus, reconcileEpoch } from '../src/storage/epoch-recovery.ts';
import type { Assignment, Board, TeamPlan, Ticket } from '../src/planning/model.ts';
import { bindAttempt, closeAttempt, createPlanGroup, planExecution, startAttempt, type SharedAssignment } from '../src/planning/plan.ts';
import { publicPlans, todoOwner, type TodoWrite } from '../src/planning/team-todo.ts';
import { currentRealTree } from '../src/publication/external-input.ts';
import { diskFingerprint, type DiskReceipt } from '../src/publication/protected-disk.ts';
import { preparePublication, savePublicationPlan, saveRecoveredSource, type PublicationPlan } from '../src/publication/publication-state.ts';
import { ntfsProtection } from '../src/publication/worktree-capabilities.ts';
import { processIdentity } from '../src/storage/process-identity.ts';
import { currentGoalFormat, openControlDb } from '../src/storage/control-db.ts';
import { externalInputs } from '../src/storage/input-history.ts';
import { assertWorkspaceProtocol, listTeams, openNamedTeam, openWorkspaceStore, teamByName, teamNameOf } from '../src/storage/workspace-store.ts';
import type { WorkspaceActor, WorkspaceIntent, WorkspaceLease, WorkspaceReceipt, WorkspaceStore } from '../src/storage/workspace-store.ts';
import { reconcileWorkspace, registerRecoveryCommands } from '../src/tools/recovery.ts';
import { archivedReport } from './archived-report.ts';
import { saveLegacyRevision } from '../src/storage/version-legacy.ts';
import { readVersionRefs } from '../src/storage/version-refs.ts';
import { revisionTree } from '../src/workspace/branch-state.ts';
import { ContributionError, fragmentHistory, ledgerTransaction, readLedger, recordCheckpoint, replaceDrafts, writeState } from '../src/workspace/checkpoints.ts';
import { beginExecution } from './execution-fixture.ts';
import { migrationBaseline, removeFixtureVersionRefs, retainLooseFixtureObjects } from './input-upgrade-fixture.ts';
import { legacyInitializationPlan, writeLegacyInitialization } from './fixtures/legacy-baseline.ts';

const roots: string[] = [];
const handles = new Set<WorkspaceStore>();

afterEach(() => {
  for (const handle of handles) handle.close();
  handles.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryRoot() {
  const parent = mkdtempSync(join(tmpdir(), 'conductor-workspace-store-'));
  roots.push(parent);
  const root = join(parent, 'project');
  mkdirSync(root);
  return root;
}

function connect(root: string, teamId?: string) {
  const store = openWorkspaceStore(root, teamId);
  handles.add(store);
  return store;
}

function workspace() {
  const root = temporaryRoot();
  const store = connect(root);
  store.start('Workspace goal');
  return { root, store };
}

function coordinatorIntent(store: WorkspaceStore, lease: WorkspaceLease, opKey: string): WorkspaceIntent {
  return { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: lease.session, attemptId: 'coordinator',
    opKey, expectedRevision: store.view().workspace!.goalRev, kind: 'initialization' };
}

function ticketFixture(lease: WorkspaceLease, access: Ticket['access'], phase: Assignment['phase'], ordinal = 1) {
  const name = ordinal === 1 ? 'WriteSource' : 'CheckSource';
  const attempt = { id: `T${ordinal}`, member: name, role: 'task', session: lease.session, parentSid: lease.session,
    phase, version: 1, group: ordinal === 1 ? 'source' : 'checks', sid: `expert-${ordinal}`, runEpoch: lease.runEpoch, attemptId: `attempt-${ordinal}`,
    state: 'active', authRev: 2, generation: 3, cwd: `mount-${ordinal}`, rootIdentity: `view-${ordinal}` } satisfies Assignment;
  const ticket: Ticket = { id: attempt.id, title: 'Write', name, brief: 'Write src/a',
    access, criteria: [], resources: ['src/a'], depends: [],
    version: 1, group: attempt.group, status: 'running', active: attempt, history: [] };
  return { attempt, ticket };
}

function expertAttempt(store: WorkspaceStore, lease: WorkspaceLease, ordinal = 1) {
  return store.mutate(board => {
    const name = ordinal === 1 ? 'WriteSource' : 'CheckSource';
    board.workspace!.head ??= 'base';
    createPlanGroup(board, ordinal === 1 ? 'source' : 'checks', { memberNames: [name] });
    const attempt = beginExecution(board, { name, parentSid: lease.session });
    return bindAttempt(board, startAttempt(board, attempt, `mount-${ordinal}`, `root-${ordinal}`), `expert-${ordinal}`);
  }, lease);
}

test('startup preflight creates no control state and rejects unknown and malformed state before writes', () => {
  const root = temporaryRoot();
  const file = join(root, '.omp', 'conductor', 'state.db');
  assertWorkspaceProtocol(root);
  expect(existsSync(join(root, '.omp'))).toBe(false);

  mkdirSync(dirname(file), { recursive: true });
  using db = new Database(file);
  db.exec('CREATE TABLE goals (id INTEGER PRIMARY KEY, format INTEGER NOT NULL, snapshot TEXT NOT NULL)');
  for (const [format, snapshot] of [
    [currentGoalFormat + 1, JSON.stringify({ board: oldWorkspace(root) })], [1, 'not json'], [2, '{"board":{}}'], [3, '{"board":{}}'],
    [4, '{"board":{}}'], [5, '{"board":{}}'], [6, '{"board":{}}'], [7, '{"board":{}}'], [8, '{"board":{}}'],
    [currentGoalFormat, '{"board":{}}'],
  ] as const) {
    db.exec('DELETE FROM goals');
    db.run('INSERT INTO goals (format,snapshot) VALUES (?,?)', [format, snapshot]);
    const before = readFileSync(file);
    const message = format > currentGoalFormat ? `Unsupported conductor state format: ${format}` : undefined;
    expect(() => assertWorkspaceProtocol(root)).toThrow(message);
    expect(() => connect(root)).toThrow(message);
    expect(readFileSync(file)).toEqual(before);
    expect(existsSync(`${file}-wal`)).toBe(false);
  }
});

function insertHistoricalGoal(db: Database, goal: string, closed: boolean,
  workspace?: NonNullable<Board['workspace']> & { phase?: 'P1'; p2?: boolean; mode?: 'local' | 'isolated' }) {
  const snapshot = JSON.stringify({ board: { goal, closed, paused: false, decisions: [], tickets: [], workspace } });
  db.run('INSERT INTO goals (goal_format,snapshot) VALUES (?,?)', [workspace ? 2 : 1, snapshot]);
  return snapshot;
}

test('the shared database rejects an active legacy goal without writing to it', () => {
  const root = temporaryRoot();
  using db = openControlDb(root, () => {}).db;
  const snapshot = insertHistoricalGoal(db, 'Legacy', false);
  const diagnostic = 'Close the existing legacy goal with its original protocol first.';
  expect(() => assertWorkspaceProtocol(root)).toThrow(diagnostic);
  expect(() => connect(root)).toThrow(diagnostic);
  expect(db.query('SELECT goal_format AS format,snapshot FROM goals').all()).toEqual([{ format: 1, snapshot }]);
});

test.each(['preview', 'verification'] as const)('an unfinished %s goal cannot open as a full workflow', protocol => {
  const root = temporaryRoot();
  using db = openControlDb(root, () => {}).db;
  const snapshot = insertHistoricalGoal(db, protocol, false, { protocol: 1, mode: 'isolated',
    phase: protocol === 'verification' ? 'P1' : undefined, goalId: 'retired', runEpoch: 1, goalRev: 1,
    root, rootIdentity: directoryIdentity(root) });
  const diagnostic = 'The existing workspace goal uses a retired preview or verification protocol. Complete it with its original launcher before starting a new goal.';
  expect(() => assertWorkspaceProtocol(root)).toThrow(diagnostic);
  expect(() => connect(root)).toThrow(diagnostic);
  expect(db.query('SELECT goal_format AS format,snapshot FROM goals').all()).toEqual([{ format: 2, snapshot }]);
});

test('settled historical goals remain listed after starting a new workspace', () => {
  const root = temporaryRoot();
  using db = openControlDb(root, () => {}).db;
  const historicalWorkspace = { protocol: 1, mode: 'local', root, rootIdentity: directoryIdentity(root), runEpoch: 1, goalRev: 1 } as const;
  insertHistoricalGoal(db, 'Legacy', true);
  insertHistoricalGoal(db, 'Preview', true, { ...historicalWorkspace, goalId: 'preview' });
  insertHistoricalGoal(db, 'Verification', true, { ...historicalWorkspace, goalId: 'verification', phase: 'P1' });
  const archives = [
    { id: 3, format: 2, goal: 'Verification', commitId: null },
    { id: 2, format: 2, goal: 'Preview', commitId: null },
    { id: 1, format: 1, goal: 'Legacy', commitId: null },
  ];
  expect(archivedGoals(root)).toEqual(archives);
  assertWorkspaceProtocol(root);
  const store = connect(root);
  expect(store.view().workspace).toBeUndefined();
  store.start('Current');
  const lease = store.claimCoordinator('coordinator');
  expect(connect(root).view()).toMatchObject({ goal: 'Current', workspace: { goalId: lease.goalId } });
  expect(archivedGoals(root)).toEqual(archives);
});

test('a completed goal permits a new exact goal only after clean lease release, without a Git delivery', () => {
  const { root, store } = workspace();
  const git = fixtureGit(root);
  git('init', '--initial-branch', 'main');
  const path = join(root, 'source.txt');
  writeFileSync(path, 'Starting content\n');
  git('add', 'source.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial');
  const base = prepareBaseline(root);
  const originalIndex = readFileSync(base.repository.indexPath);
  const lease = store.claimCoordinator('coordinator');
  store.setBaseline(base, lease);
  writeFileSync(path, 'Uncommitted final content\n');
  store.mutate(board => {
    board.goalPlan = { text: board.goal, revision: 1, conditions: [] };
    board.goalCompletions = [{ revision: 1, completedAt: 1 }];
  }, lease);
  expect(store.view().closed).toBe(false);
  expect(connect(root, lease.goalId).view().workspace?.coordinator?.session).toBe(lease.session);
  store.releaseCoordinator(lease);
  expect(archivedGoals(root)).toEqual([{ id: 1, format: currentGoalFormat, goal: 'Workspace goal', commitId: null }]);
  const next = ' \n New goal with original spacing \n ';
  store.start(next);
  expect(store.view()).toMatchObject({ goal: next, closed: false, workspace: { runEpoch: 0 } });
  expect(store.view().workspace!.goalId).not.toBe(lease.goalId);
  expect(store.view().delivery).toBeUndefined();
  expect(base.head).toBe(repoGit(root, ['rev-parse', 'HEAD']).text());
  expect(readFileSync(base.repository.indexPath)).toEqual(originalIndex);
  expect(readFileSync(path, 'utf8')).toBe('Uncommitted final content\n');
});

test.each(['private draft', 'unapplied direction', 'outdated completion'] as const)(
  'clean coordinator release preserves the goal when it still has %s', blocker => {
    const { root, store } = workspace();
    const lease = store.claimCoordinator('coordinator');
    let draft: Fragment | undefined;
    if (blocker === 'private draft') {
      store.setBaseline(migrationBaseline(root), lease);
      const bytes = Buffer.from('private\n');
      const object = contributionObjects(root).write(bytes);
      draft = { id: 'private', revision: 1, callId: 'edit', attemptId: 'first-attempt', ticketId: 'execution',
        member: 'Worker', specRev: 1, seq: 1, prerequisites: [], status: 'eligible',
        files: [{ path: 'source.txt', before: null, after: { path: 'source.txt', mode: 0o100644, size: bytes.length, object } }] };
    }
    store.mutate((board, db) => {
      board.goalPlan = { text: board.goal, revision: blocker === 'outdated completion' ? 2 : 1, conditions: [] };
      board.goalCompletions = [{ revision: 1, completedAt: 1 }];
      if (blocker === 'unapplied direction') receiveFeedback(board, { text: 'Keep the private draft.' });
      if (draft) {
        const group = createPlanGroup(board, 'Source');
        const ledger = ledgerTransaction(board, db, group.groupId);
        replaceDrafts(ledger, [], [draft], [], group.head);
        writeState(ledger);
      }
    }, lease);
    store.releaseCoordinator(lease);
    expect(archivedGoals(root)).toEqual([]);
    const independent = connect(root);
    independent.start('Another team can start without replacing this goal');
    const next = store.claimCoordinator('successor');
    expect(next.goalId).toBe(lease.goalId);
    if (blocker === 'private draft') {
      if (!draft) throw new Error('The private draft fixture was not created.');
      expect(store.read((board, db) => fragmentHistory(readLedger(board, db, 'Source')!))).toEqual([draft]);
    }
  },
);

test('failed coordinator claims leave the selected team unchanged and successful claims rotate only its epoch', async () => {
  const { root, store } = workspace();
  const first = store.claimCoordinator('first');
  const local = openWorkspaceStore(root);
  handles.add(local);
  expect(local.view()).toEqual(store.view());
  expect(() => local.claimCoordinator('contender')).toThrow(/already has a coordinator/);
  await expect(reconcileWorkspace(local)).rejects.toThrow(/still be active/);
  store.releaseCoordinator(first);
  const before = store.view();
  expect(() => local.claimCoordinator('failed', () => { throw new Error('binding failed'); })).toThrow('binding failed');
  expect(store.view()).toEqual(before);
  expect(before.workspace).not.toHaveProperty('mode');
  const second = local.claimCoordinator('second');
  expect(second).toMatchObject({ goalId: first.goalId, runEpoch: first.runEpoch + 1 });
  expect(store.view().workspace).not.toHaveProperty('mode');
  expect(() => store.releaseCoordinator(first)).toThrow(/epoch changed/);
  local.releaseCoordinator(second);
  const isolated = connect(root);
  const third = isolated.claimCoordinator('third');
  expect(third.goalId).toBe(first.goalId);
  expect(local.view().workspace!.runEpoch).toBe(third.runEpoch);
});

test('team selectors never create or silently select another team', () => {
  const root = temporaryRoot();
  expect(() => connect(root, 'missing')).toThrow(/team not found/);
  expect(existsSync(join(root, '.omp'))).toBe(false);
  const first = connect(root);
  first.start('Alpha', 'One project objective');
  const id = first.view().workspace!.goalId;
  const historical = connect(root);
  const second = connect(root);
  second.start('Beta', 'One project objective');
  const next = second.view().workspace!.goalId;
  expect(listTeams(root).map(board => [board.workspace!.goalId, board.goal, board.projectGoal])).toEqual([
    [next, 'Beta', 'One project objective'], [id, 'Alpha', 'One project objective'],
  ]);
  expect(connect(root).view().workspace?.goalId).toBe(next);
  expect(historical.view().workspace?.goalId).toBe(id);
  expect(connect(root, id).view().goal).toBe('Alpha');
  expect(() => connect(root, 'missing')).toThrow(/team not found/);
});

test('a new dispatch advances only the selected team’s goal and preserves its prior brief and revisions', () => {
  const root = temporaryRoot();
  const open = (name: string, assignment: string, context?: string) => {
    const store = openNamedTeam(root, name, assignment, context);
    handles.add(store);
    return store;
  };
  const bind = (board: Board) => { board.hostMainSid = 'same-main'; };
  const research = open('Research', '  Report only  ', '  Research brief\n');
  const first = research.claimCoordinator('research', bind, { preparation: true });
  const coding = open('Coding', '  Implement changes  ', ' \n ');
  const second = coding.claimCoordinator('coding', bind, { preparation: true });
  expect(second.goalId).not.toBe(first.goalId);
  const plan = { text: 'Report risks', revision: 2, conditions: [] };
  const history = [{ goalPlan: plan, source: { kind: 'feedback' as const, feedbackId: 1, text: 'Include risks' } }];
  research.mutate(board => { board.goalPlan = plan; board.goalHistory = history; }, first);
  research.releaseCoordinator(first);
  const later = open('Later', 'Later task', 'New project');
  const third = later.claimCoordinator('later', bind, { preparation: true });
  const resumed = open('Research', 'Resolve risks', '  New brief\n');
  const next = resumed.claimCoordinator('resumed', bind, { preparation: true });
  expect(next).toMatchObject({ goalId: first.goalId, runEpoch: first.runEpoch + 1 });
  expect(resumed.view()).toMatchObject({ goal: 'Resolve risks', projectGoal: '  New brief\n',
    goalPlan: { revision: 3, text: 'Resolve risks' },
    goalHistory: [...history, { goalPlan: { revision: 3 }, source: { kind: 'startup', text: 'Resolve risks' } }],
    dispatchHistory: [{ runEpoch: first.runEpoch, teamTask: '  Report only  ', projectGoal: '  Research brief\n', goalRevision: 2 }] });
  expect(coding.view()).toMatchObject({ goal: '  Implement changes  ', projectGoal: '  Implement changes  ' });
  expect(coding.view().goalHistory).toBeUndefined();
  expect(later.view()).toMatchObject({ goal: 'Later task', projectGoal: 'New project' });
  coding.assertLease(second);
  later.assertLease(third);
  expect(() => open('Coding', 'Duplicate').claimCoordinator('duplicate', bind, { preparation: true })).toThrow(/already has a coordinator/);
});

test('generated coordinator names never resume retained work, even when OMP adds a native suffix', () => {
  const root = temporaryRoot();
  const retained = openNamedTeam(root, 'SwiftFalcon', 'Report only');
  handles.add(retained);
  const before = retained.view();
  for (const generated of ['SwiftFalconTeam', 'SwiftFalconTeam-2', 'SwiftFalconTeam-3', 'FreeNameTeam']) {
    const fresh = openNamedTeam(root, { generated }, 'Write code');
    handles.add(fresh);
    const board = fresh.view();
    const name = teamNameOf(board)!;
    expect(name).toBe(generated);
    expect(() => openNamedTeam(root, { generated }, 'Do not reuse')).toThrow(/retained workspace/);
    expect(board).toMatchObject({ goal: 'Write code', projectGoal: 'Write code' });
    expect(teamByName(listTeams(root), name).workspace?.goalId).toBe(board.workspace!.goalId);
  }
  expect(new Set(listTeams(root).map(teamNameOf)).size).toBe(5);
  expect(retained.view()).toEqual(before);
});

test('a requested coordinator selects the draft while the current native name identifies its owner', () => {
  const root = temporaryRoot();
  const open = (name: string, task: string) => {
    const store = openNamedTeam(root, name, task, 'Overall project goal');
    handles.add(store);
    return store;
  };
  const original = open('Investigate', 'Original exact assignment');
  const lease = original.claimCoordinator('original', board => { board.workspace!.coordinatorMember = 'main.Investigate-2'; });
  const differentCase = open('investigate', 'A separate team');
  const same = open('Investigate', 'New native request text');
  expect(same.view()).toMatchObject({ goal: 'Original exact assignment', projectGoal: 'Overall project goal',
    workspace: { goalId: lease.goalId, teamName: 'Investigate' } });
  expect(() => same.claimCoordinator('duplicate')).toThrow(/already has a coordinator/);
  expect(listTeams(root).map(teamNameOf)).toEqual(['investigate', 'Investigate-2']);
  expect(teamByName(listTeams(root), 'Investigate-2').workspace?.goalId).toBe(lease.goalId);
  expect(() => teamByName(listTeams(root), 'Investigate')).toThrow(/No team named/);
  expect(differentCase.view().workspace!.goalId).not.toBe(lease.goalId);
  original.releaseCoordinator(lease);
  const resumed = same.claimCoordinator('resumed');
  expect(resumed).toMatchObject({ goalId: lease.goalId, runEpoch: lease.runEpoch + 1 });
  same.mutate(board => { board.closed = true; }, resumed);
  same.releaseCoordinator(resumed);
  const fresh = open('Investigate', 'Work after the retired team').view().workspace!.goalId;
  expect(fresh).not.toBe(lease.goalId);
  expect(teamByName(listTeams(root), 'Investigate').workspace?.goalId).toBe(fresh);
});

test('named startup imports a provable legacy coordinator name and rejects ambiguous retained matches', () => {
  const root = temporaryRoot();
  const legacy = oldWorkspace(root);
  legacy.workspace!.coordinatorNames = ['main.OriginalLead'];
  insertHistoricalWorkspace(root, legacy);
  const named = openNamedTeam(root, 'OriginalLead', 'Fresh description');
  handles.add(named);
  expect(named.view()).toMatchObject({ goal: legacy.goal,
    workspace: { goalId: legacy.workspace!.goalId, teamName: 'OriginalLead' } });
  expect(connect(root, legacy.workspace!.goalId).view().workspace?.teamName).toBe('OriginalLead');

  const other = oldWorkspace(root);
  other.workspace!.goalId = 'ambiguous-legacy-id';
  other.workspace!.coordinatorNames = ['main.OriginalLead'];
  insertHistoricalWorkspace(root, other);
  expect(() => openNamedTeam(root, 'OriginalLead', 'Do not guess')).toThrow(/Ambiguous retained team name/);
  expect(() => teamByName(listTeams(root), 'OriginalLead')).toThrow(/Ambiguous retained team name/);
  expect(listTeams(root).map(board => board.workspace!.goalId)).toEqual(['ambiguous-legacy-id', legacy.workspace!.goalId]);
});

test('simultaneous named starts publish only one resumable team', async () => {
  const root = temporaryRoot();
  const runtime = `
    import { openNamedTeam } from ${JSON.stringify(import.meta.resolve('../src/storage/workspace-store.ts'))};
    await Bun.stdin.text();
    const store = openNamedTeam(${JSON.stringify(root)}, 'ConcurrentLead', process.argv.at(-1));
    console.log(store.view().workspace.goalId);
    store.close();
  `;
  const children = ['first task', 'second task'].map(task =>
    Bun.spawn([process.execPath, '-e', runtime, task], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }));
  try {
    for (const child of children) child.stdin.end();
    const outputs = await Promise.all(children.map(async child => ({
      code: await child.exited, id: (await new Response(child.stdout).text()).trim(), error: await new Response(child.stderr).text(),
    })));
    expect(outputs.map(({ code, error }) => ({ code, error }))).toEqual([{ code: 0, error: '' }, { code: 0, error: '' }]);
    expect(outputs[0]!.id).toBe(outputs[1]!.id);
    expect(listTeams(root).map(board => [board.workspace!.goalId, board.workspace!.teamName])).toEqual([
      [outputs[0]!.id, 'ConcurrentLead'],
    ]);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.all(children.map(child => child.exited));
  }
});

test('legacy ready receipts and shared drafts remain readable without becoming new branch commits', () => {
  const { root, store } = workspace();
  const baseline = migrationBaseline(root);
  const lease = store.claimCoordinator('former');
  store.setBaseline(baseline, lease);
  const draft = Buffer.from('legacy shared draft\n');
  const object = contributionObjects(root).write(draft);
  const fragment: Fragment = { id: 'legacy-draft', revision: 1, callId: 'previous-write', attemptId: 'old-attempt',
    ticketId: 'old-ticket', member: 'FormerExpert', specRev: 1, seq: 1, prerequisites: [], status: 'eligible',
    files: [{ path: 'draft.txt', before: null, after: { path: 'draft.txt', mode: 0o100644, size: draft.length, object } }] };
  store.mutate((board, db) => {
    const group = createPlanGroup(board, 'OriginalSharedGroup');
    const ledger = ledgerTransaction(board, db, group.groupId);
    replaceDrafts(ledger, [], [fragment], [], group.head);
    writeState(ledger);
  }, lease);
  store.releaseCoordinator(lease);
  using db = controlDb(root);
  db.exec(`UPDATE goals SET snapshot=json_set(json_remove(snapshot,'$.board.workspace.nativeScope'),'$.board.workspace.mode','local')`);
  const receipt = { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: 'former-expert', attemptId: 'old-attempt',
    opKey: 'old-ready', expectedRevision: store.view().workspace!.goalRev - 1, kind: 'contribution', payload: { outcome: 'ready' },
    payloadDigest: 'a'.repeat(64), state: 'succeeded', result: { outcome: 'ready', disposition: 'published' } } satisfies WorkspaceReceipt;
  const rawReceipt = JSON.stringify(receipt);
  db.run('INSERT INTO workspace_receipts VALUES (?,?,?,?)', [receipt.goalId, receipt.attemptId, receipt.opKey, rawReceipt]);
  const originalVersions = db.query('SELECT revision FROM workspace_versions').all();
  const reopened = connect(root, lease.goalId);
  expect(reopened.view().groups?.[0]).toMatchObject({ groupId: 'OriginalSharedGroup', legacyDraft: true });
  const active = reopened.claimCoordinator('new');
  expect(reopened.view().workspace).not.toHaveProperty('mode');
  expect(reopened.receipt({ ...active, actorSid: active.session }, receipt.attemptId, receipt.opKey)).toEqual({ ...receipt, legacy: true });
  expect(db.query('SELECT payload FROM workspace_receipts').get()).toEqual({ payload: rawReceipt });
  expect(db.query('SELECT revision FROM workspace_versions').all()).toEqual(originalVersions);
  expect(reopened.read((board, source) => fragmentHistory(readLedger(board, source, 'OriginalSharedGroup')!))).toEqual([fragment]);
});

test('only the selected team’s Main can stop and resume a released coordinator epoch', () => {
  const { root, store } = workspace();
  const lease = store.claimCoordinator('coordinator', board => { board.hostMainSid = 'main-alpha'; });
  const stale = connect(root, lease.goalId);
  store.releaseCoordinator(lease);
  const other = connect(root);
  other.start('Unrelated team');
  const otherLease = other.claimCoordinator('another-coordinator', board => { board.hostMainSid = 'main-beta'; });

  expect(() => store.updateControl('main-beta', { intent: 'stop', text: 'Not authorized' })).toThrow(/current Main session/);
  expect(() => store.mutate(board => { board.paused = true; })).toThrow(/lease has been released/);
  const stop = store.updateControl('main-alpha', { intent: 'stop', text: 'Stop this team' });
  expect(stop.appliedRevision).toBeDefined();
  expect(store.view()).toMatchObject({ paused: true, control: { mode: 'stopped' } });
  expect(other.view().paused).toBe(false);
  other.assertLease(otherLease);

  store.updateControl('main-alpha', { intent: 'resume', text: 'Resume this team' });
  expect(store.view()).toMatchObject({ paused: false, control: { mode: 'running' } });
  const next = store.claimCoordinator('successor');
  expect(next.runEpoch).toBe(lease.runEpoch + 1);
  expect(() => stale.updateControl('main-alpha', { intent: 'stop', text: 'Stale request' })).toThrow(/run epoch changed/);
});

test('a fresh Main can resume only an explicitly selected stopped named team', () => {
  const root = temporaryRoot();
  const original = openNamedTeam(root, 'ResumableLead', 'Retain this team');
  handles.add(original);
  const lease = original.claimCoordinator('old-owner', board => { board.hostMainSid = 'original-main'; });
  original.releaseCoordinator(lease);
  const feedback = { intent: 'resume' as const, text: 'Continue after Main restarts' };
  const selected = connect(root, lease.goalId);
  expect(() => selected.updateControl('new-main', feedback)).toThrow(/current Main session/);
  original.updateControl('original-main', { intent: 'stop', text: 'Pause work until a later session' });
  expect(() => connect(root).updateControl('new-main', feedback)).toThrow(/current Main session/);
  expect(() => selected.updateControl('new-main', { intent: 'pause', text: 'Do not take over via pause' })).toThrow(/current Main session/);
  selected.updateControl('new-main', feedback);
  expect(original.view()).toMatchObject({ hostMainSid: 'new-main', paused: false, workspace: { runEpoch: lease.runEpoch } });
  expect(() => original.updateControl('original-main', { intent: 'stop', text: 'Old Main' })).toThrow(/current Main session/);
});

test('a preparation lease transfers once without changing its epoch or mounted directory', () => {
  const { root, store } = workspace();
  const prep = store.claimCoordinator('prepare', undefined, { preparation: true });
  const mountRoot = join(dirname(root), 'omp-workspace-test');
  mkdirSync(mountRoot);
  const provider = { state: 'mounted' as const, instance: 'native-provider', pid: process.pid,
    identity: processIdentity(process.pid), mountRoot, rootIdentity: 'native-provider:root' };
  for (const badRoot of ['relative-mount', parse(root).root, join(root, 'missing-directory')]) {
    expect(() => store.mutate(board => {
      board.workspace!.provider = { ...provider, mountRoot: badRoot };
    }, prep)).toThrow(/provider/);
  }
  store.mutate(board => { board.workspace!.provider = provider; }, prep);
  const actual = store.bindCoordinator(prep, 'coordinator');
  expect(actual).toEqual({ ...prep, session: 'coordinator' });
  expect(store.view().workspace?.provider).toEqual(provider);
  expect(() => store.assertLease(prep)).toThrow(/lease is not current/);
  expect(() => store.bindCoordinator(actual, 'other')).toThrow(/not a pending preparation/);
  store.assertLease(actual);
});

function launchFixture(board: Board, id: string) {
  board.hostMainSid = 'launch-main';
  const workspace = board.workspace!;
  workspace.coordinatorLaunch = { id, runEpoch: workspace.runEpoch, parent: 'main', member: 'main.Explore',
    callId: `call-${id}`, itemIndex: 0, phase: 'admitted' };
}

test('the coordinator terminal records cleaning until ownership drains and then safely settles stop', () => {
  const { root, store } = workspace();
  const lease = store.claimCoordinator('coordinator', board => launchFixture(board, 'stopped-launch'));
  store.mutate(board => { board.workspace!.provider = { state: 'starting', instance: 'provider' }; }, lease);
  store.updateControl('launch-main', { intent: 'stop', text: 'Stop after writers have drained' });
  const revision = store.view().workspace!.goalRev;
  store.settleCoordinatorLaunch('other-main', 'stopped-launch', lease.runEpoch, 'Wrong caller');
  expect(store.view().workspace?.coordinatorLaunch?.phase).toBe('admitted');
  store.settleCoordinatorLaunch('launch-main', 'stopped-launch', lease.runEpoch, 'Native coordinator exited');
  expect(store.view()).toMatchObject({ control: { mode: 'stopping' }, workspace: { goalRev: revision,
    coordinatorLaunch: { phase: 'cleaning', failure: 'Native coordinator exited' } } });
  store.clearProvider(lease, 'provider');
  store.releaseCoordinator(lease);
  const stale = connect(root, lease.goalId);
  store.settleCoordinatorLaunch('launch-main', 'stopped-launch', lease.runEpoch);
  expect(store.view()).toMatchObject({ paused: true, control: { mode: 'stopped' }, workspace: {
    coordinatorLaunch: { phase: 'settled', settledAt: expect.any(Number), failure: 'Native coordinator exited' },
  } });
  store.updateControl('launch-main', { intent: 'resume', text: 'Prepare a new run' });
  const next = store.claimCoordinator('next', board => launchFixture(board, 'next-launch'));
  const unchanged = store.view();
  stale.settleCoordinatorLaunch('launch-main', 'stopped-launch', lease.runEpoch, 'Stale terminal');
  store.settleCoordinatorLaunch('launch-main', 'stopped-launch', lease.runEpoch, 'Stale terminal');
  expect(store.view()).toEqual(unchanged);
  store.assertLease(next);
});

test('coordinator terminal settlement can close its launch record after the team is archived', () => {
  const { root, store } = workspace();
  const lease = store.claimCoordinator('coordinator', board => launchFixture(board, 'archived-launch'));
  store.mutate(board => { board.closed = true; }, lease);
  store.releaseCoordinator(lease);
  const reopened = connect(root, lease.goalId);
  reopened.settleCoordinatorLaunch('launch-main', 'archived-launch', lease.runEpoch);
  const final = reopened.view();
  expect(final).toMatchObject({ closed: true, workspace: {
    coordinatorLaunch: { phase: 'settled', settledAt: expect.any(Number) },
  } });
  reopened.settleCoordinatorLaunch('launch-main', 'archived-launch', lease.runEpoch, 'Duplicate callback');
  expect(reopened.view()).toEqual(final);
});

test('a shared goal rejects a replaced project root', () => {
  const { root } = workspace();

  for (const handle of handles) handle.close();
  handles.clear();
  const original = join(dirname(root), 'original');
  renameSync(root, original);
  mkdirSync(root);
  cpSync(join(original, '.omp'), join(root, '.omp'), { recursive: true });
  expect(() => assertWorkspaceProtocol(root)).toThrow(/root identity mismatch/);
  expect(() => connect(root)).toThrow(/root identity mismatch/);
});

function fixtureGit(root: string) {
  const config = join(dirname(root), 'empty.gitconfig');
  writeFileSync(config, '');
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config };
  return (...args: string[]) => {
    const output = Bun.spawnSync(['git', ...args], { cwd: root, env });
    if (output.exitCode !== 0) throw new Error(output.stderr.toString());
  };
}

test('a fixed baseline survives reopen and cannot be replaced by a different worktree or capture', () => {
  const { root, store } = workspace();
  const git = fixtureGit(root);
  git('init', '--initial-branch', 'main');
  const file = join(root, 'source.txt');
  writeFileSync(file, 'version one\n');
  git('add', 'source.txt');
  git('-c', 'user.name=Workspace Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial fixture');
  const base = prepareBaseline(root);
  const lease = store.claimCoordinator('coordinator');
  store.setBaseline(base, lease);
  const reopened = connect(root);
  expect(reopened.baseline()).toEqual(base);
  expect(reopened.view().workspace?.baselineId).toBe(base.tree);
  expect(reopened.view().workspace).not.toHaveProperty('entries');
  expect(reopened.read((board, db) => readVersionRefs(db, board))).toMatchObject({
    real: { revision: base.tree, seq: 0 }, shared: { revision: base.tree, seq: 0 },
  });
  const revision = reopened.view().workspace!.goalRev;
  reopened.setBaseline(base, lease);
  expect(reopened.view().workspace!.goalRev).toBe(revision);
  writeFileSync(join(root, '.gitignore'), 'version two\n');
  expect(() => reopened.setBaseline(prepareBaseline(root), lease)).toThrow(/already fixed/);

  const gitDir = join(root, '.git');
  renameSync(gitDir, join(dirname(root), 'original-git'));
  mkdirSync(gitDir);
  expect(() => assertWorkspaceProtocol(root)).toThrow(/repository identity mismatch/);
  expect(() => reopened.baseline()).toThrow(/repository identity mismatch/);
});

test('dispatch rejects redirected Git metadata without blocking startup inspection', () => {
  const { root, store } = workspace();
  const git = fixtureGit(root);
  const metadata = join(dirname(root), 'original-git');
  git('init', '--initial-branch', 'main', '--separate-git-dir', metadata);
  writeFileSync(join(root, 'source.txt'), 'original project\n');
  git('add', 'source.txt');
  git('-c', 'user.name=Workspace Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial fixture');
  const base = prepareBaseline(root);
  const lease = store.claimCoordinator('coordinator');
  store.setBaseline(base, lease);
  assertWorkspaceProtocol(root);
  store.assertTarget(lease);

  const redirected = join(dirname(root), 'redirected-git');
  cpSync(metadata, redirected, { recursive: true });
  writeFileSync(join(root, '.git'), 'gitdir: ../redirected-git\n');
  const actual = inspectRepository(root);
  expect(actual.repository?.gitDir).not.toBe(base.repository.gitDir);
  expect(actual.targetRef).toBe(base.targetRef);
  expect(existsSync(metadata)).toBe(true);
  assertWorkspaceProtocol(root);
  expect(connect(root).baseline()).toEqual(base);
  expect(() => store.assertTarget(lease)).toThrow(/repository mapping changed/);
});

test('dispatch rejects a changed symbolic branch even at the same commit', () => {
  const { root, store } = workspace();
  const git = fixtureGit(root);
  git('init', '--initial-branch', 'main');
  writeFileSync(join(root, 'source.txt'), 'original project\n');
  git('add', 'source.txt');
  git('-c', 'user.name=Workspace Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial fixture');
  const base = prepareBaseline(root);
  const lease = store.claimCoordinator('coordinator');
  store.setBaseline(base, lease);

  git('branch', 'other');
  git('symbolic-ref', 'HEAD', 'refs/heads/other');
  assertWorkspaceProtocol(root);
  expect(() => store.assertTarget(lease)).toThrow(/target branch changed/);
  expect(store.view().workspace?.targetRef).toBe(base.targetRef);
  git('symbolic-ref', 'HEAD', base.targetRef);
  assertWorkspaceProtocol(root);
  store.assertTarget(lease);
});

test('an approved initial Git commit is recovered into the baseline and receipt in one transaction', () => {
  const { root, store } = workspace();
  const git = fixtureGit(root);
  git('init', '--initial-branch', 'main');
  git('config', 'user.name', 'Workspace Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', join(dirname(root), 'empty-hooks'));
  writeFileSync(join(root, 'source.txt'), 'initial content\n');
  const historical = legacyInitializationPlan(root);
  const { digest } = historical;
  const lease = store.claimCoordinator('first');
  const intent = coordinatorIntent(store, lease, 'prepare');
  expect(store.beginIntent(intent, { digest }).receipt.state).toBe('pending');
  expect(() => store.beginIntent({ ...intent, opKey: 'second-init' }, { digest })).toThrow(/pending initialization/);
  git('add', 'source.txt');
  git('commit', '-m', 'Historical initialization');
  const journal = writeLegacyInitialization(historical, { sealed: true });
  const prepared = prepareBaseline(root, { legacyCapture: true });
  const base = { ...prepared, initialization: journal.receipt! };
  expect(base.initialization).toMatchObject({ plan: digest, head: base.head });
  expect(() => store.setBaseline(base, lease)).toThrow(/receipt must be published/);
  expect(() => store.baseline()).toThrow(/not fixed/);
  expect(() => store.releaseCoordinator(lease)).toThrow();
  expect(store.view().workspace?.coordinator?.session).toBe(lease.session);

  const pending = store.pendingInitialization(intent)!;
  expect(pending).toMatchObject({ opKey: intent.opKey, state: 'pending', runEpoch: lease.runEpoch });
  expect(() => store.pendingInitialization({ ...intent, actorSid: 'stranger' })).toThrow(/current coordinator/);
  expect(() => store.setBaseline(base, { ...lease, session: 'stranger' }, pending)).toThrow(/lease is not current/);
  expect(() => store.setBaseline({ ...base, initialization: undefined }, lease, pending)).toThrow(/proof does not match/);
  expect(() => store.baseline()).toThrow(/not fixed/);
  expect(store.pendingInitialization(intent)?.state).toBe('pending');

  store.setBaseline(base, lease, pending);
  const reopened = connect(root);
  expect(reopened.pendingInitialization(intent)).toBeNull();
  expect(reopened.baseline()).toEqual(base);
  expect(reopened.receipt(intent, intent.attemptId, intent.opKey)).toMatchObject({
    state: 'succeeded', result: base.initialization, runEpoch: lease.runEpoch,
    publishedRevision: reopened.view().workspace!.goalRev,
  });
  const revision = reopened.view().workspace!.goalRev;
  reopened.setBaseline(base, lease, pending);
  expect(reopened.view().workspace!.goalRev).toBe(revision);
});

test('released coordinator and stale handles cannot write, while a successor can inspect old receipts', () => {
  const { root, store } = workspace();
  const beforeAdmission = store.view();
  store.assertCoordinatorAdmission();
  expect(store.view()).toEqual(beforeAdmission);
  const lease = store.claimCoordinator('first');
  const staleHandle = connect(root);
  expect(() => staleHandle.assertCoordinatorAdmission()).toThrow(/already has a coordinator/);
  expect(() => staleHandle.assertCoordinatorAdmission(lease)).toThrow(/Reconcile the previous coordinator run/);
  expect(() => staleHandle.claimCoordinator('second')).toThrow(/already has a coordinator/);
  expect(() => staleHandle.claimCoordinator('second')).toThrow(/already has a coordinator/);
  const intent = coordinatorIntent(store, lease, 'prior');
  const payload = { digest: 'a'.repeat(64) };
  expect(store.beginIntent(intent, payload).created).toBe(true);
  store.abortInitialization(intent, { reason: 'not executed' });
  store.mutate(board => { board.workspace!.provider = { state: 'starting', instance: 'provider' }; }, lease);
  expect(() => store.releaseCoordinator(lease)).toThrow(/provider shutdown/);
  store.clearProvider(lease, 'provider');
  store.releaseCoordinator(lease);
  expect(() => staleHandle.mutate(board => { board.paused = true; })).toThrow(/released/);

  const successor = store.claimCoordinator('second');
  expect(successor.runEpoch).toBe(lease.runEpoch + 1);
  expect(() => staleHandle.mutate(board => { board.paused = true; })).toThrow(/run epoch changed/);
  expect(() => store.beginIntent(intent, payload)).toThrow(/actor is not current/);
  expect(() => store.receipt(intent, 'coordinator', 'prior')).toThrow(/actor is not current/);
  expect(store.receipt({ ...successor, actorSid: successor.session }, 'coordinator', 'prior')).toMatchObject({
    state: 'aborted', runEpoch: lease.runEpoch, result: { reason: 'not executed' },
  });
  expect(store.view().paused).toBe(false);
});

function exitedCoordinator(root: string, state: { provider?: { pid: number; identity: string }; ticket?: Ticket; initialize?: string;
  safePoint?: boolean; beforePrepare?: boolean; baseline?: Baseline }): WorkspaceLease {
  const child = Bun.spawnSync([process.execPath, '-e', `
    import { openWorkspaceStore } from ${JSON.stringify(import.meta.resolve('../src/storage/workspace-store.ts'))};
    const store = openWorkspaceStore(${JSON.stringify(root)});
    const lease = store.claimCoordinator('first');
    const { provider, ticket, initialize, safePoint, beforePrepare, baseline } = ${JSON.stringify(state)};
    if (baseline) store.setBaseline(baseline, lease);
    store.mutate(board => {
      if (provider) board.workspace.provider = { state: 'starting', ...provider, instance: 'provider' };
      if (ticket) {
        const attempt = ticket.active;
        attempt.runEpoch = lease.runEpoch;
        const head = board.workspace.head ??= 'base';
        board.tickets.push(ticket);
        board.executions = [{ id: attempt.id, name: ticket.name, groupId: attempt.group, active: attempt, version: attempt.version,
          status: 'running', history: [] }];
        board.groups = [{ groupId: attempt.group, name: attempt.group, head, workRev: 0, mountGeneration: attempt.generation,
          charterRev: 1, planRev: 1, source: { branch: 'main', head }, syncedRev: head, state: 'active',
          view: { epoch: lease.runEpoch, generation: attempt.generation, cwd: attempt.cwd, rootIdentity: attempt.rootIdentity },
          members: [{ dutyId: 'T1/work', ticketId: ticket.id, attemptId: attempt.attemptId, member: attempt.member,
            phase: attempt.phase, joinedSeq: 1 }] }];
      }
    }, lease);
    if (initialize) {
      store.beginIntent({ ...lease, actorSid: lease.session, attemptId: 'coordinator', opKey: 'initialize:' + initialize,
        kind: 'initialization', expectedRevision: store.view().workspace.goalRev }, { digest: initialize });
    }
    if (safePoint) store.mutate((_board, db) => {
      db.exec('CREATE TABLE workspace_operation_queue (seq INTEGER PRIMARY KEY, goal_id TEXT NOT NULL, epoch INTEGER NOT NULL, ' +
        'attempt_id TEXT NOT NULL, call_id TEXT NOT NULL, ticket_id TEXT NOT NULL, group_id TEXT NOT NULL, owner TEXT NOT NULL, ' +
        'scope TEXT NOT NULL, state TEXT NOT NULL, claim_until INTEGER, bypassed INTEGER NOT NULL DEFAULT 0)');
      db.run(\`INSERT INTO workspace_operation_queue(goal_id,epoch,attempt_id,call_id,ticket_id,group_id,owner,scope,state)
        VALUES (?,?,'branch-safe-point','legacy-slot','',?,'comparator','null','held')\`,
        [lease.goalId, lease.runEpoch, ticket.active.group]);
    }, lease);
    if (beforePrepare) {
      const attempt = ticket.active;
      store.beginIntent({ goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: attempt.sid, attemptId: attempt.attemptId,
        kind: 'contribution', opKey: 'before-prepare', authRev: attempt.authRev, mountGeneration: attempt.generation,
        rootIdentity: attempt.rootIdentity, expectedRevision: store.view().workspace.goalRev }, {
        outcome: 'submit', paths: ['source.txt'], summary: 'Original contribution', evidence: [],
      });
    }
    store.close();
    console.log(JSON.stringify(lease));
  `]);
  expect({ exit: child.exitCode, stderr: child.stderr.toString() }).toEqual({ exit: 0, stderr: '' });
  return JSON.parse(child.stdout.toString()) as WorkspaceLease;
}

test('reconciliation of an older team leaves another live team and its same-key operations independent', async () => {
  const { root, store: first } = workspace();
  const prior = exitedCoordinator(root, { initialize: 'a'.repeat(64) });
  const second = connect(root);
  second.start('Independent team');
  const live = second.claimCoordinator(prior.session, board => { board.hostMainSid = 'main'; });
  const actor = { ...live, actorSid: live.session };
  const key = `initialize:${'a'.repeat(64)}`;
  const otherIntent = coordinatorIntent(second, live, key);
  second.beginIntent(otherIntent, { digest: 'b'.repeat(64) });
  const readBack = connect(root, prior.goalId);
  await expect(reconcileEpoch(readBack, async oldLease => {
    expect(oldLease).toEqual(prior);
    expect(second.applyPlan(actor, 'concurrent-plan', {}, board => {
      board.decisions.push('Still running while the other epoch is recovering');
      return board.goal;
    })).toBe('Independent team');
    expect(() => second.assertLease(oldLease)).toThrow(/lease is not current/);
    const pending = readBack.pendingInitialization({ ...oldLease, actorSid: oldLease.session })!;
    expect(pending.payload).toEqual({ digest: 'a'.repeat(64) });
    readBack.abortInitialization(pending, { reason: 'Verified not executed' });
  })).resolves.toMatchObject({ state: 'rotated', runEpoch: prior.runEpoch + 1 });
  expect(first.view().workspace?.runEpoch).toBe(prior.runEpoch + 1);
  expect(second.view().workspace?.runEpoch).toBe(live.runEpoch);
  expect(second.pendingInitialization(actor)).toMatchObject({ state: 'pending', payload: { digest: 'b'.repeat(64) } });
  expect(second.view().decisions).toEqual(['Still running while the other epoch is recovering']);
  expect(first.view().decisions).toEqual([]);
  second.abortInitialization(otherIntent, { reason: 'Clean test shutdown' });
  second.releaseCoordinator(live);
});

test('epoch reconciliation refuses a live provider after its coordinator has exited', async () => {
  const { root } = workspace();
  const prior = exitedCoordinator(root, { provider: { pid: process.pid, identity: processIdentity(process.pid) } });
  const store = connect(root);
  expect(() => store.assertCoordinatorAdmission(prior)).toThrow(/Reconcile the previous coordinator run/);
  await expect(reconcileEpoch(store, async () => {
    throw new Error('Resolver ran without provider shutdown proof.');
  })).rejects.toThrow(/provider may still be active/);
  expect(store.view().workspace?.runEpoch).toBe(prior.runEpoch);
});

test('pre-spawn admission preserves interrupted attempts until epoch reconciliation', async () => {
  const { root, store } = workspace();
  const priorState = store.view().workspace!;
  const { ticket } = ticketFixture({ ...priorState, session: 'first' }, 'produce', 'work');
  const prior = exitedCoordinator(root, { ticket });
  const claimant = openWorkspaceStore(root);
  handles.add(claimant);
  const beforeAdmission = claimant.view();
  expect(() => claimant.assertCoordinatorAdmission(prior)).toThrow(/Reconcile the previous coordinator run/);
  expect(() => claimant.claimCoordinator('second')).toThrow(/already has a coordinator/);
  expect(claimant.view()).toEqual(beforeAdmission);
  await expect(reconcileEpoch(claimant, async () => null)).resolves.toMatchObject({ state: 'rotated', runEpoch: prior.runEpoch + 1 });
  expect(planExecution(claimant.view(), ticket.id).active).toBeUndefined();
  expect(planExecution(claimant.view(), ticket.id).history[0]).toMatchObject({ attemptId: ticket.active!.attemptId, state: 'interrupted' });
  expect(claimant.view().workspace).not.toHaveProperty('mode');
  const successor = claimant.claimCoordinator('successor');
  expect(successor.runEpoch).toBe(prior.runEpoch + 1);
  expect(claimant.view().workspace).not.toHaveProperty('mode');
});

function oldWorkspace(root: string, fields: Partial<Board> = {}): Board {
  const legacy = { phase: 'P1', p2: true, mode: 'isolated' };
  return { goal: 'Existing goal', closed: false, paused: false, decisions: ['Original user direction'], tickets: [],
    workspace: { ...legacy, protocol: 1, goalId: 'format-2-goal',
      runEpoch: 2, goalRev: 7, root, rootIdentity: directoryIdentity(root) }, ...fields };
}

function insertHistoricalWorkspace(root: string, board: Board, format = 2) {
  using db = openControlDb(root, () => {}).db;
  db.run('INSERT INTO goals (goal_format, snapshot) VALUES (?,?)', [format, JSON.stringify({ board })]);
}

function stoppedCheckpoint(baseline: Baseline, groupId: string, generation: number) {
  const number = (value: number) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(BigInt(value));
    return bytes;
  };
  const text = (value: string) => Buffer.concat([number(Buffer.byteLength(value)), Buffer.from(value)]);
  const seq = 0; // an unchanged native view has no records or namespace revisions
  const manifest = Buffer.concat([Buffer.from('OMPC02'), text(baseline.tree), text(groupId),
    number(generation), number(seq), number(baseline.entries.length + 2), number(0), number(0)]);
  const id = digest(manifest);
  const tail = Buffer.concat([Buffer.from('OMPT01'), number(generation), number(seq), text(id), Buffer.of(0)]);
  const directory = join(baseline.root, '.omp', 'conductor', 'checkpoints');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${id}.checkpoint`), manifest);
  writeFileSync(join(directory, `${id}.receipt`), id);
  writeFileSync(join(directory, `${digest(`${baseline.tree}\0${groupId}`)}.tail`), Buffer.concat([tail, Buffer.from(digest(tail))]));
  return { id, seq, changes: [], revisions: [] };
}

function storedGoal(db: Database) {
  return db.query<{ format: number; snapshot: string }, []>('SELECT goal_format AS format,snapshot FROM goals ORDER BY id DESC LIMIT 1').get()!;
}

function controlDb(root: string) {
  return new Database(join(root, '.omp', 'conductor', 'state.db'), { strict: true });
}

function useLegacyFormat(db: Database, format: number) {
  retainLooseFixtureObjects(dirname(dirname(dirname(db.filename))));
  removeFixtureVersionRefs(db);
  db.run(`UPDATE goals SET goal_format=?, snapshot=json_set(json_remove(
    CASE WHEN json_extract(snapshot,'$.board.workspace.baselineId') IS NULL THEN json_remove(snapshot,'$.board.workspace.head')
      ELSE snapshot END, '$.board.workspace.realRev','$.board.workspace.inputHistory','$.board.executions'),
    '$.board.workspace.phase','P1','$.board.workspace.p2',json('true'))`, [format]);
}

const initTodo = { op: 'init', list: [{ phase: 'Work', items: ['Read briefing'] }] } satisfies TodoWrite;

test('format 6 atomically fills goal condition and host role provenance without recreating old authority', () => {
  const { root, store, lease, expert, attempt } = recordFixture(true);
  const receipt = store.applyHandoff({ ...expert, attemptId: attempt.attemptId, kind: 'handoff', opKey: 'prior-report',
    authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity,
    expectedRevision: store.view().workspace!.goalRev }, {}, board => {
    closeAttempt(board, attempt, 'submit', 'Original report', ['original finding']);
    return { summary: 'Original report' };
  });
  store.mutate(board => {
    const first = { text: board.goal, revision: 1, conditions: [{ id: 'tests', text: 'Run the tests', revision: 1 }] };
    const { feedbackId } = receiveFeedback(board, { text: 'Run the checks as well.' });
    const feedback = applyGoalDirection(board, feedbackId);
    board.goalPlan = { ...first, revision: 2, text: feedback.text,
      conditions: [...first.conditions, { id: 'checks', text: 'Run the checks', revision: 2, memberNames: ['CheckSource'] }] };
    board.goalHistory = [
      { goalPlan: first, source: { kind: 'startup', text: board.goal } },
      { goalPlan: board.goalPlan, source: { kind: 'feedback', text: feedback.text, feedbackId: feedback.feedbackId } },
    ];
    archivedReport(board, 'manual', { summary: 'Saved Git status', next: 'Finish later', evidence: ['original finding'],
      git: { state: 'not_committed' } }, 42);
    board.executions![0].history[0].role = 'WorkspaceReviewer';
    const report = board.executions![0].history[0];
    delete report.roleSource;
    delete report.goalRevision;
    delete report.conditionRevisions;
  }, lease);
  store.releaseCoordinator(lease);
  using db = controlDb(root);
  retainLooseFixtureObjects(root);
  removeFixtureVersionRefs(db);
  db.exec(`UPDATE goals SET goal_format=6,snapshot=json_remove(snapshot,'$.board.workspace.inputHistory','$.board.goalPlan.conditions[0].revision',
    '$.board.goalPlan.conditions[1].revision','$.board.goalHistory[0].goalPlan.conditions[0].revision',
    '$.board.goalHistory[1].goalPlan.conditions[0].revision','$.board.goalHistory[1].goalPlan.conditions[1].revision');
    CREATE TRIGGER workspace_operation_queue_pause AFTER UPDATE OF snapshot ON goals
      WHEN NEW.goal_format=6 BEGIN SELECT 1; END;
    CREATE TRIGGER stop_format_seven BEFORE UPDATE OF goal_format ON goals
      WHEN NEW.goal_format=7 BEGIN SELECT RAISE(ABORT, 'format seven stopped before commit'); END;`);
  const before = storedGoal(db);
  const savedReceipt = () => db.query("SELECT payload FROM workspace_receipts WHERE key='prior-report'").get();
  const priorReceipt = savedReceipt();
  const reopened = connect(root);
  assertWorkspaceProtocol(root);
  expect(reopened.receipt(expert, attempt.attemptId, 'prior-report')).toEqual(receipt);
  expect(() => reopened.claimCoordinator('interrupted')).toThrow('format seven stopped before commit');
  expect(storedGoal(db)).toEqual(before);
  expect(savedReceipt()).toEqual(priorReceipt);
  expect(db.query("SELECT 1 FROM sqlite_schema WHERE name='workspace_operation_queue_pause'").get()).not.toBeNull();

  db.exec('DROP TRIGGER stop_format_seven');
  const next = reopened.claimCoordinator('replacement');
  expect(next.runEpoch).toBe(lease.runEpoch + 1);
  expect(storedGoal(db).format).toBe(currentGoalFormat);
  const migrated = reopened.view();
  expect(migrated.goalHistory?.map(item => item.goalPlan.conditions.map(condition => condition.revision))).toEqual([[1], [1, 2]]);
  expect(migrated.goalPlan?.conditions).toEqual([
    { id: 'tests', text: 'Run the tests', revision: 1 },
    { id: 'checks', text: 'Run the checks', revision: 2, memberNames: ['CheckSource'] },
  ]);
  expect(migrated.executions?.[0].history[0]).toMatchObject({
    roleSource: { kind: 'agent', name: 'WorkspaceReviewer' }, report: { summary: 'Original report' },
  });
  expect(migrated.executions?.[0].history[0]).not.toHaveProperty('goalRevision');
  expect(migrated.executions?.[0].history[0]).not.toHaveProperty('conditionRevisions');
  expect(migrated.executions?.[0].active).toBeUndefined();
  expect(migrated.supervision).toEqual(JSON.parse(before.snapshot).board.supervision);
  expect(savedReceipt()).toEqual(priorReceipt);
  expect(reopened.receipt({ ...next, actorSid: next.session }, attempt.attemptId, 'prior-report')).toEqual(receipt);
  expect(() => reopened.receipt(expert, attempt.attemptId, 'prior-report')).toThrow(/actor is not current/);
  expect(db.query("SELECT 1 FROM sqlite_schema WHERE name='workspace_operation_queue_pause'").get()).toBeNull();
});

test.each([
  ['missing goal source', (db: Database) => db.exec("UPDATE goals SET snapshot=json_remove(snapshot,'$.board.goalHistory[0].source')"),
    /revision 1.*no verified instruction source/],
  ['truncated instruction history', (db: Database) => db.exec("UPDATE goals SET snapshot=json_remove(snapshot,'$.board.goalHistory[0]')"),
    /revision 2.*no verified instruction source/],
  ['malformed constraints', (db: Database) => db.exec(`UPDATE goals SET snapshot=json_set(snapshot,'$.board.goalPlan.constraints',json('[null]'))`),
    /saved goal plan.*malformed/],
  ['malformed condition revision', (db: Database) => db.exec("UPDATE goals SET snapshot=json_set(snapshot,'$.board.goalHistory[0].goalPlan.conditions[0].revision',2)"),
    /Condition tests.*inconsistent condition revision/],
  ['unsettled publication', (db: Database) => {
    db.exec(`CREATE TABLE workspace_publication_plans (goal_id TEXT, batch_id TEXT, payload TEXT);
      INSERT INTO workspace_publication_plans SELECT json_extract(snapshot,'$.board.workspace.goalId'), 'pending-write',
        '{"state":"applying"}' FROM goals`);
  }, /worktree publication journal.*\/reconcile under its original format 6/],
  ['unsettled Git delivery', (db: Database) => db.exec(`UPDATE goals SET snapshot=json_set(snapshot,'$.board.delivery',
    json('{"state":"pending","key":"stopped-git"}'))`), /Git delivery stopped-git.*\/reconcile under its original format 6/],
] as const)('format-6 migration refuses %s without modifying its stored goal', async (_case, inject, message) => {
  const { root, store } = workspace();
  const lease = store.claimCoordinator('prior');
  store.mutate(board => {
    const plan = { text: board.goal, revision: 1, conditions: [{ id: 'tests', text: 'Run the tests', revision: 1 }] };
    const { feedbackId } = receiveFeedback(board, { text: 'Retain the test requirement.' });
    const direction = applyGoalDirection(board, feedbackId);
    board.goalPlan = { ...plan, text: direction.text, revision: 2 };
    board.goalHistory = [
      { goalPlan: plan, source: { kind: 'startup', text: board.goal } },
      { goalPlan: board.goalPlan, source: { kind: 'feedback', feedbackId, text: direction.text } },
    ];
  }, lease);
  store.releaseCoordinator(lease);
  using db = controlDb(root);
  db.exec("UPDATE goals SET goal_format=6,snapshot=json_remove(snapshot,'$.board.workspace.inputHistory')");
  inject(db);
  const before = storedGoal(db);
  const reopened = connect(root);
  expect(() => reopened.claimCoordinator('replacement')).toThrow(message);
  if (_case.startsWith('unsettled')) await expect(reconcileWorkspace(reopened)).rejects.toThrow(message);
  expect(storedGoal(db)).toEqual(before);
});

test.each([6, 7] as const)('a closed format-%d Git report is historical, not a verified export', async format => {
  const { root, store } = workspace();
  const lease = store.claimCoordinator('prior');
  store.mutate(board => {
    board.workspace!.coordinatorMember = 'PriorLead';
    archivedReport(board, 'manual', { summary: 'Reported Git result', next: 'Done', evidence: [],
      git: { state: 'committed', commit: 'a'.repeat(40) } });
    board.closed = true;
  }, lease);
  store.releaseCoordinator(lease);
  using db = controlDb(root);
  db.run("UPDATE goals SET goal_format=?,snapshot=json_remove(snapshot,'$.board.workspace.inputHistory')", [format]);
  const before = storedGoal(db);
  expect(archivedGoals(root)).toEqual([{ id: 1, format, goal: 'Workspace goal', commitId: null,
    reportedGit: { state: 'committed', commit: 'a'.repeat(40) } }]);
  await expect(exportDelivery(root, join(dirname(root), 'unused'))).rejects.toThrow(/No verified delivery/);
  store.start('Next goal');
  expect(db.query('SELECT goal_format AS format,snapshot FROM goals WHERE id=1').get()).toEqual(before);
});

test.each([
  ['catalog', 'explorer', 'agent'],
  ['catalog', 'task', 'agent'],
  ['temporary', 'task', 'task'],
  ['temporary', 'explorer', null],
  ['unknown', 'task', null],
] as const)('format 2 migrates only known historical role pairs: %s / %s', async (source, role, kind) => {
  const root = temporaryRoot();
  const original = oldWorkspace(root);
  const ws = original.workspace!;
  const { ticket, attempt } = ticketFixture({ ...ws, session: 'former' }, 'inspect', 'work');
  const { name, active, ...legacy } = ticket;
  const saved = { ...attempt, role, roleSource: source, state: 'sealed' as const,
    report: { outcome: 'submit' as const, summary: 'Original report', evidence: ['source.txt'] } };
  const record = { ...legacy, taskSummary: name, status: 'submitted', history: [saved] };
  original.groups = [{ groupId: attempt.group, name: attempt.group, head: 'base', workRev: 0, mountGeneration: 3,
    charterRev: 1, planRev: 1, source: { branch: 'main', head: 'base' }, syncedRev: 'base', state: 'active',
    members: [{ dutyId: 'T1/work', ticketId: ticket.id, attemptId: attempt.attemptId, member: attempt.member,
      phase: attempt.phase, joinedSeq: 1, leftSeq: 2 }] }];
  insertHistoricalWorkspace(root, { ...original, tickets: [record as unknown as Ticket] });
  const store = openWorkspaceStore(root);
  handles.add(store);
  using db = controlDb(root);
  const before = storedGoal(db);
  await expect(reconcileWorkspace(store)).resolves.toMatchObject({ state: 'not_needed' });
  expect(storedGoal(db)).toEqual(before);
  if (!kind) {
    expect(() => store.claimCoordinator('replacement')).toThrow(/invalid host role provenance/);
    expect(storedGoal(db)).toEqual(before);
    return;
  }
  store.claimCoordinator('replacement');
  const board = store.view();
  expect(board.workspace).toMatchObject({ goalId: ws.goalId, runEpoch: ws.runEpoch + 1 });
  expect(board.workspace).not.toHaveProperty('mode');
  expect(board.tickets[0].name).toBe(name);
  expect(board.executions![0].name).toBe(name);
  expect(board.executions![0].active).toBeUndefined();
  expect(board.executions![0].history).toEqual([{ ...saved, roleSource: { kind, name: role } }]);
  expect(db.query('SELECT format,snapshot FROM workspace_goal_migrations').get()).toEqual(before);
});

test('reconciliation cannot retire an active attempt with no coordinator identity', async () => {
  const root = temporaryRoot();
  const board = oldWorkspace(root);
  const { ticket } = ticketFixture({ ...board.workspace!, session: 'former' }, 'inspect', 'work');
  insertHistoricalWorkspace(root, { ...board, tickets: [ticket] });
  const store = connect(root);
  await expect(reconcileWorkspace(store)).rejects.toThrow(/active attempt has no verified coordinator/);
  expect(store.view().tickets[0]).toEqual(ticket);
});

test('an unowned pending operation is not a clean release', async () => {
  const { root, store } = workspace();
  const first = store.claimCoordinator('first');
  store.beginIntent(coordinatorIntent(store, first, 'pending'), { digest: 'a'.repeat(64) });
  using db = controlDb(root);
  db.exec(`UPDATE goals SET snapshot=json_remove(snapshot,'$.board.workspace.coordinator')`);
  const before = storedGoal(db);
  expect(epochRecoveryStatus(store)?.blockers).toContain('Pending work has no verified previous owner.');
  await expect(reconcileWorkspace(store)).rejects.toThrow(/no verified previous owner/);
  expect(storedGoal(db)).toEqual(before);
});

test('reconcile explains a released run and does not rotate or upgrade it', async () => {
  const root = temporaryRoot();
  insertHistoricalWorkspace(root, oldWorkspace(root));
  const store = connect(root);
  using db = controlDb(root);
  const before = storedGoal(db);
  type Handler = Parameters<ExtensionAPI['registerCommand']>[1]['handler'];
  let reconcile!: Handler;
  registerRecoveryCommands({ registerCommand(name, command) {
    if (name === 'reconcile') reconcile = command.handler;
  } } as Pick<ExtensionAPI, 'registerCommand'> as ExtensionAPI, () => store);
  const messages: string[] = [];
  const ctx = { cwd: root, ui: { notify: (text: string) => messages.push(text) } } as unknown as Parameters<Handler>[1];
  for (const command of ['status', '', '']) {
    await reconcile(command, ctx);
    const notice = messages.pop();
    expect(notice).toContain('format-2-goal');
    expect(notice).toContain('ready_to_resume');
    expect(notice).toContain('no coordinator short name is verified');
    expect(notice).toContain('next coordinator will upgrade the old data');
  }
  expect(storedGoal(db)).toEqual(before);
});

test('format 2 is read as-is, certifies ownerless format 7, and claims on final cutover', () => {
  const root = temporaryRoot();
  const original = oldWorkspace(root);
  const ws = original.workspace!;
  const oldLease = { goalId: ws.goalId, runEpoch: ws.runEpoch, session: 'old-coordinator' };
  const { ticket, attempt } = ticketFixture(oldLease, 'inspect', 'work');
  ticket.history.push({ ...attempt, state: 'sealed', report: { outcome: 'submit', summary: 'Original report', evidence: ['source.txt'] } });
  delete ticket.active;
  ticket.status = 'submitted';
  original.tickets = [ticket];
  const groupId = attempt.group;
  original.groups = [{ groupId, name: groupId, head: 'base', workRev: 0, mountGeneration: 3, charterRev: 1, planRev: 1,
    source: { branch: 'main', head: 'base' }, syncedRev: 'base', state: 'active',
    members: [{ dutyId: 'T1/work', ticketId: ticket.id, attemptId: attempt.attemptId, member: attempt.member,
      phase: attempt.phase, joinedSeq: 1, leftSeq: 2 }] }];
  original.todos = [{ member: 'NewCoordinator', phase: 'coordinator', updatedAt: 4,
    list: [{ phase: 'Legacy work', items: [{ task: 'Old step', status: 'blocked', reason: 'Need input' }] }] }];
  writeFileSync(join(root, 'source.txt'), 'Unchanged workspace\n');
  insertHistoricalWorkspace(root, original);

  const store = connect(root);
  using db = controlDb(root);
  const receipt = { goalId: ws.goalId, runEpoch: ws.runEpoch, actorSid: attempt.sid!, attemptId: attempt.attemptId!, opKey: 'sealed-work',
    expectedRevision: 6, kind: 'handoff', payload: {}, payloadDigest: 'b'.repeat(64), state: 'succeeded',
    result: ticket.history[0].report, publishedRevision: ws.goalRev } satisfies WorkspaceReceipt;
  const receiptBytes = JSON.stringify(receipt);
  db.run('INSERT INTO workspace_receipts VALUES (?,?,?,?)', [ws.goalId, receipt.attemptId, receipt.opKey, receiptBytes]);
  const before = storedGoal(db);
  assertWorkspaceProtocol(root);
  expect(store.view()).toMatchObject({ goal: original.goal, decisions: original.decisions, tickets: original.tickets });
  expect(store.view().workspace).not.toHaveProperty('mode');
  store.assertCoordinatorAdmission();
  expect(storedGoal(db)).toEqual(before);

  db.exec(`CREATE TRIGGER reject_upgrade BEFORE UPDATE OF goal_format ON goals WHEN NEW.goal_format=7
    BEGIN SELECT RAISE(ABORT, 'interrupted upgrade'); END;`);
  expect(() => store.claimCoordinator('first-try')).toThrow('interrupted upgrade');
  expect(storedGoal(db)).toEqual(before);
  expect(db.query("SELECT 1 FROM sqlite_schema WHERE name='workspace_record_receipts'").get()).toBeNull();
  db.exec('DROP TRIGGER reject_upgrade');

  const direction = ' \n Preserve the original source. \n ';
  expect(() => store.claimCoordinator('failed-binding', board => {
    board.hostMainSid = 'discarded-parent';
    receiveFeedback(board, { text: 'Must not be persisted.' });
    throw new Error('Identity binding failed.');
  })).toThrow('Identity binding failed.');
  const stable = storedGoal(db);
  expect(stable.format).toBe(7);
  const staged = JSON.parse(stable.snapshot).board;
  expect(staged.workspace).toMatchObject({ goalId: ws.goalId, runEpoch: ws.runEpoch, goalRev: ws.goalRev });
  expect(staged.workspace).not.toHaveProperty('mode');
  expect(staged.workspace.coordinator).toBeUndefined();
  expect(staged.workspace.inputHistory).toBeUndefined();
  expect(staged.hostMainSid).toBeUndefined();
  expect(staged.control?.feedback ?? []).toEqual([]);
  expect(store.view()).toEqual(staged);
  expect(storedGoal(db)).toEqual(stable);
  const lease = store.claimCoordinator('successor', board => {
    expect(planExecution(board, ticket.id).history[0].attemptId).toBe(attempt.attemptId);
    expect(board.workspace?.coordinator?.session).toBe('successor');
    board.hostMainSid = 'main-parent';
    receiveFeedback(board, { text: direction });
  });
  expect(lease).toMatchObject({ goalId: ws.goalId, runEpoch: ws.runEpoch + 1 });
  expect(storedGoal(db).format).toBe(currentGoalFormat);
  expect(store.view().hostMainSid).toBe('main-parent');
  expect(store.view().control?.feedback).toMatchObject([{ feedbackId: 1, text: direction }]);
  expect(store.view().workspace).toMatchObject({ protocol: 1, goalRev: ws.goalRev + 1 });
  expect(store.view().workspace).not.toHaveProperty('p2');
  expect(store.view().workspace).not.toHaveProperty('phase');
  expect(store.view().tickets).toEqual([{ id: ticket.id, name: ticket.name, title: ticket.title, brief: ticket.brief, depends: [],
    groupId, recordStatus: 'in_progress', executionIds: [ticket.id], attemptIds: [attempt.attemptId] }]);
  expect(planExecution(store.view(), ticket.id).history).toEqual(ticket.history.map(history =>
    ({ ...history, roleSource: { kind: 'task', name: 'task' } })));
  expect(JSON.parse(db.query<{ snapshot: string }, []>('SELECT snapshot FROM workspace_goal_migrations').get()!.snapshot).board.decisions)
    .toEqual(original.decisions);
  expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('Unchanged workspace\n');
  expect(db.query('SELECT payload FROM workspace_receipts').get()).toEqual({ payload: receiptBytes });
  const actor = { ...lease, actorSid: lease.session };
  expect(store.receipt(actor, receipt.attemptId, receipt.opKey)).toEqual({ ...receipt, legacy: true });
  store.mutate(board => { board.workspace!.coordinatorMember = 'NewCoordinator'; }, lease);
  const newPlan = store.applyTodo(actor, 'new-plan', initTodo, board => todoOwner(board, actor));
  expect(publicPlans(connect(root).view())).toEqual(expect.arrayContaining([
    expect.objectContaining({ member: 'NewCoordinator', historical: true, legacy: true, list: [
      { phase: 'Legacy work', items: [expect.objectContaining({ task: 'Old step', status: 'blocked', reason: 'Need input' })] }] }),
    expect.objectContaining({ ownerKey: newPlan.ownerKey, historical: false, list: newPlan.list }),
  ]));
});

test.each([undefined, 'Do not commit to Git'] as const)(
  'format 5 preserves authors, drafts, and true restrictions without inheriting an old delivery choice (%s)', restriction => {
    const { root, store } = workspace();
    const git = fixtureGit(root);
    git('init', '--initial-branch', 'main');
    const source = join(root, 'source.txt');
    writeFileSync(source, 'physical input\n');
    git('add', 'source.txt');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial');
    const baseline = prepareBaseline(root, { legacyCapture: true });
    store.setBaseline(baseline);
    const prior = store.claimCoordinator('old-lead');
    const { ticket, attempt } = ticketFixture(prior, 'produce', 'work');
    delete ticket.active;
    ticket.status = 'submitted';
    ticket.recordStatus = 'blocked';
    ticket.recordRev = 3;
    ticket.recordBy = 'FormerLead';
    const batchId = 'only-virtual';
    ticket.history.push({ ...attempt, state: 'sealed', nativeJob: { id: 'native-job', generation: 4 }, batchId,
      report: { outcome: 'submit', summary: 'Former virtual handoff', evidence: ['source.txt'] } });
    const second = ticketFixture(prior, 'produce', 'work', 2).ticket;
    delete second.active;
    second.status = 'ready';
    const entry = baseline.entries.find(file => file.path === 'source.txt')!;
    const content = Buffer.from('only in the former virtual workspace\n');
    const objects = contributionObjects(root);
    const virtual = { ...entry, object: objects.write(content), size: content.length };
    const privateBytes = Buffer.from('a different unsubmitted version\n');
    const draft: Fragment = { id: 'retained-private', revision: 1, callId: 'old-edit', attemptId: attempt.attemptId,
      ticketId: ticket.id, member: attempt.member, specRev: attempt.version, seq: 2, prerequisites: [], status: 'eligible',
      files: [{ path: entry.path, before: virtual, after: { ...entry, object: objects.write(privateBytes), size: privateBytes.length } }] };
    const indexBefore = readFileSync(baseline.repository.indexPath);
    const originalGoal = ' \n Preserve my source \n ';
    const originalCheck = digest('old approved command');
    const receipt: WorkspaceReceipt = { goalId: prior.goalId, runEpoch: prior.runEpoch, actorSid: attempt.sid,
      attemptId: attempt.attemptId, opKey: 'old-receipt', kind: 'contribution', expectedRevision: 1, publishedRevision: 2,
      authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity, state: 'succeeded',
      payload: { share: 'virtual' }, payloadDigest: digest('old request'), result: { batchId, disposition: 'published' } };
    store.mutate((board, db) => {
      const group = createPlanGroup(board, attempt.group);
      Object.assign(group, { head: batchId, syncedRev: batchId, mountGeneration: attempt.generation,
        view: { epoch: prior.runEpoch, generation: attempt.generation, cwd: attempt.cwd, rootIdentity: attempt.rootIdentity } });
      group.members.push({ dutyId: `${ticket.id}/work`, ticketId: ticket.id, attemptId: attempt.attemptId, member: attempt.member,
        phase: attempt.phase, joinedSeq: 1, leftSeq: 2 });
      board.tickets = [ticket, second];
      board.requiredChecks = [
        { name: 'history-check', scope: 'development', ticketId: ticket.id, ticketVersion: ticket.version, awaitingDefinition: true },
        { name: 'bound-check', scope: 'development', ticketId: second.id, ticketVersion: second.version, definitionDigest: originalCheck },
      ];
      board.goal = originalGoal;
      board.goalPlan = { text: originalGoal, revision: 1, conditions: [], constraints: restriction ? [restriction] : [] };
      if (restriction) receiveFeedback(board, { text: restriction });
      board.decisions = ['A former delivery selection'];
      board.freeze = { id: 'old-candidate', state: 'verified' };
      Object.assign(board.freeze, { commit: false });
      board.workspace!.head = batchId;
      const files = [describeDelta({ path: entry.path, before: entry, after: virtual }, objects)];
      board.publications = [{ batchId, treeRef: batchId, previousRev: baseline.tree, publishedRev: batchId, sourceGroup: group.groupId,
        paths: [entry.path], files, fragments: [], diskReceipts: [], attemptIds: [attempt.attemptId] }];
      board.sealedBatches = [{ batchId, sourceGroup: group.groupId, baseRev: baseline.tree, previousRev: baseline.tree, treeRef: batchId,
        sharedRev: batchId, outcome: 'submit', producerAttemptId: attempt.attemptId, receiptKey: receipt.opKey, ticketId: ticket.id,
        ticketVersion: ticket.version, paths: [entry.path], files, attemptIds: [attempt.attemptId], fragments: [], checks: [] }];
      saveLegacyRevision(db, baseline, batchId, overlayTree(baseline.entries, [virtual]));
      const ledger = ledgerTransaction(board, db, group.groupId);
      replaceDrafts(ledger, [], [draft], [], batchId);
      writeState(ledger);
      saveRecoveredSource(board, db, group.groupId, { head: group.head, workRev: group.workRev, changes: [draft.files[0].after!],
        operationRefs: [`${draft.attemptId}/${draft.callId}`] });
      db.exec('CREATE TABLE workspace_collab_disputes (goal_id TEXT, id TEXT, state TEXT)');
      db.run('INSERT INTO workspace_collab_disputes VALUES (?,?,?)', [prior.goalId, 'retired-approval', 'awaiting-decision']);
      db.run('INSERT INTO workspace_receipts VALUES (?,?,?,?)', [prior.goalId, attempt.attemptId, receipt.opKey, JSON.stringify(receipt)]);
    }, prior);
    store.releaseCoordinator(prior);
    using db = controlDb(root);
    retainLooseFixtureObjects(root);
    removeFixtureVersionRefs(db);
    db.exec("UPDATE goals SET goal_format=5,snapshot=json_remove(snapshot,'$.board.workspace.inputHistory')");
    const before = storedGoal(db);
    const reopened = connect(root);
    expect(reopened.view().workspace?.head).toBe(batchId);
    reopened.assertCoordinatorAdmission();
    expect(storedGoal(db)).toEqual(before);
    db.exec(`CREATE TRIGGER reject_cutover BEFORE UPDATE OF goal_format ON goals WHEN NEW.goal_format=7
      BEGIN SELECT RAISE(ABORT, 'interrupted cutover'); END;`);
    expect(() => reopened.claimCoordinator('interrupted')).toThrow('interrupted cutover');
    expect(storedGoal(db)).toEqual(before);
    expect(db.query("SELECT 1 FROM sqlite_schema WHERE name='workspace_legacy_cutover'").get()).toBeNull();
    expect(db.query('SELECT revision FROM workspace_main_revisions').all()).toEqual([{ revision: batchId }]);
    db.exec('DROP TRIGGER reject_cutover');
    const next = reopened.claimCoordinator('new-lead');

    const active = reopened.view();
    expect(storedGoal(db).format).toBe(currentGoalFormat);
    expect(db.query('SELECT format,snapshot FROM workspace_legacy_cutover').get()).toEqual(before);
    expect(db.query('SELECT id,state FROM workspace_legacy_collab_disputes').get()).toEqual({ id: 'retired-approval', state: 'awaiting-decision' });
    expect(legacyGoalHistory(root, 1).join('\n')).toMatch(/format 5.*read-only migration archive/);
    expect(active.goal).toBe(originalGoal);
    expect(active.goalPlan?.constraints).toEqual(restriction ? [restriction] : []);
    expect(active.control?.feedback.map(row => row.text) ?? []).toEqual(restriction ? [restriction] : []);
    expect(active.freeze).toBeUndefined();
    expect(active.tickets[0]).toMatchObject({ recordStatus: 'blocked', recordRev: 3,
      executionIds: [ticket.id], attemptIds: [attempt.attemptId], handoffIds: [batchId] });
    expect(active.tickets[1]).not.toHaveProperty('executionIds');
    expect(active.executions).toHaveLength(1);
    expect(active.executions![0]).toMatchObject({ id: ticket.id, history: ticket.history.map(history =>
      ({ ...history, roleSource: { kind: 'task', name: 'task' } })) });
    expect(active.requiredChecks).toEqual([
      { name: 'history-check', scope: 'development', awaitingDefinition: true },
      { name: 'bound-check', scope: 'development', definitionDigest: originalCheck },
    ]);
    expect(active.groups?.[0]).toMatchObject({ head: batchId, syncedRev: batchId, view: { rootIdentity: attempt.rootIdentity } });
    expect(reopened.read((board, database) => externalInputs(database, board).at(-1)))
      .toMatchObject({ previousRev: batchId, revision: active.workspace?.head, cutover: true });
    expect(objects.read(revisionTree(db, baseline, batchId, next.goalId).get(entry.path)!)).toEqual(content);
    expect(objects.read(revisionTree(db, baseline, active.workspace!.head!, next.goalId).get(entry.path)!).toString()).toBe('physical input\n');
    expect(reopened.read((board, database) => fragmentHistory(readLedger(board, database, attempt.group)!))).toEqual([draft]);
    expect(objects.read(draft.files[0].after!)).toEqual(privateBytes);
    expect(reopened.receipt({ ...next, actorSid: next.session }, attempt.attemptId, receipt.opKey)).toEqual(receipt);
    expect(() => reopened.beginIntent(receipt, receipt.payload)).toThrow(/actor is not current/);
    const previousRegistry = checkRegistry.current;
    const trusted = [process.execPath, '--version'];
    reopened.releaseCoordinator(next);
    try {
      checkRegistry.current = { 'history-check': trusted, 'bound-check': trusted };
      const beforeAdmission = storedGoal(db);
      reopened.assertCoordinatorAdmission();
      expect(storedGoal(db)).toEqual(beforeAdmission);
      reopened.claimCoordinator('lead-with-trusted-checks');
      expect(reopened.view().requiredChecks).toEqual([
        { name: 'history-check', scope: 'development', definitionDigest: digest(JSON.stringify(trusted)) },
        { name: 'bound-check', scope: 'development', definitionDigest: originalCheck },
      ]);
      expect(db.query('SELECT format,snapshot FROM workspace_legacy_cutover').get()).toEqual(before);
    } finally {
      checkRegistry.current = previousRegistry;
    }
    expect(baseline.head).toBe(repoGit(root, ['rev-parse', 'HEAD']).text());
    expect(readFileSync(baseline.repository.indexPath)).toEqual(indexBefore);
    expect(readFileSync(source, 'utf8')).toBe('physical input\n');
  },
);

test.each([2, 3] as const)('format %d archives old supervision, quality and scheduling without granting authority', async format => {
  const root = temporaryRoot();
  const baseline = migrationBaseline(root);
  const store = connect(root);
  const original = oldWorkspace(root);
  const ws = original.workspace!;
  Object.assign(ws, { baselineId: baseline.tree, head: baseline.tree, repository: baseline.repository, targetRef: baseline.targetRef });
  const prior = { goalId: ws.goalId, runEpoch: ws.runEpoch, session: 'old-coordinator' };
  const { ticket, attempt } = ticketFixture(prior, 'produce', 'work');
  const { ticket: successor, attempt: succeeded } = ticketFixture(prior, 'inspect', 'work', 2);
  const generatedReason = 'Quality check failed: required build';
  delete ticket.active;
  delete successor.active;
  ticket.history.push({ ...attempt, state: 'interrupted', reason: generatedReason,
    report: { outcome: 'blocked', summary: generatedReason, evidence: ['private verifier output'] } });
  successor.history.push({ ...succeeded, state: 'sealed', report: { outcome: 'submit', summary: 'Independent work', evidence: ['document'] } });
  const oldTicket = { ...ticket, status: 'escalated', reason: generatedReason, failures: 3, readySeq: 6 };
  Object.assign(successor, { status: 'submitted', successorOf: ticket.id });
  Object.assign(original, { tickets: [oldTicket, successor], planSeq: 27 });
  const group = { groupId: 'source', name: 'Source', head: baseline.tree, syncedRev: baseline.tree, workRev: 2, mountGeneration: 3,
    charterRev: 1, planRev: 1, source: { branch: 'main', head: baseline.tree }, state: 'active' as const, members: [],
    lastScheduled: 18 };
  original.groups = [group];
  const candidate = { id: 'passed-candidate', groupId: group.groupId, ticketId: successor.id, ticketVersion: successor.version,
    charterRev: group.charterRev, mainRev: group.head, tree: 'previous-tree', criteria: ['Build'], commands: {},
    conditions: {}, providers: { [ticket.id]: attempt.attemptId }, criterionOwners: { Build: [ticket.id] }, inputs: [] };
  const passing = { outcome: 'pass' as const, evaluator: succeeded.member, attemptId: succeeded.attemptId, proofRefs: ['passing-check'] };
  Object.assign(original, { groupChecks: { submitted: [], candidates: [
    { ...candidate, result: { ...passing, summary: 'Verified', results: [{ criterion: 'Build' }] } },
    { ...candidate, id: 'rejected-candidate', result: { outcome: 'reject', proofRefs: ['retired-check'] } },
  ] } });
  const feedback = receiveFeedback({ ...oldWorkspace(root) }, { text: 'Keep my data files', intent: 'direction' });
  const control = { mode: 'paused' as const, revision: 9, feedback: [feedback], decisions: [], alternatives: [], supersededAttempts: [],
    failures: [{ ticketId: ticket.id, attemptId: attempt.attemptId, criterion: 'required build', pendingDrafts: ['original-draft'] }],
    diagnoses: [{ diagnosticTicketId: successor.id }], escalations: [{ successorIds: [successor.id] }] };
  original.control = control;
  original.paused = true;
  const report = { id: 7, epoch: ws.runEpoch, coordinator: 'FormerLead', at: 42, reason: 'resolution', status: 'adjust',
    summary: '\x1b]private report body\x07', evidence: ['private evidence'], next: 'Next', revision: 5, replyTo: 6,
    feedback: { at: 43, summary: 'Private old advice', evidence: [], decision: 'adjust' as const, inspectedRevision: 5 } };
  Object.assign(original, { supervision: { current: report, history: [] } });
  Object.assign(original, { stagedApproval: { digest: 'a'.repeat(64), epoch: ws.runEpoch, mainRev: group.head, goalRev: 0, userSession: 'prior-main' } });
  const commands = [{ criterion: 'required build', check: 'build', digest: 'b'.repeat(64) }];
  Object.assign(original, { freeze: { id: 'prior-freeze', epoch: ws.runEpoch, state: 'blocked', message: 'Verify again',
    review: { ticketId: successor.id, snapshotId: 'freeze-prior', commands, checks: [{ exitCode: 1 }], result: { outcome: 'reject' } },
    failure: { code: 'CANDIDATE_CHECK_FAILED', reason: 'private failed check' } } });
  using db = openControlDb(root, () => {}).db;
  ws.coordinator = { session: prior.session, pid: process.pid, identity: processIdentity(process.pid) };
  const point = stoppedCheckpoint(baseline, group.groupId, group.mountGeneration);
  const checkpointId = point.id;
  recordCheckpoint(ledgerTransaction(original, db, group.groupId), point, false, []);
  delete ws.coordinator;
  retainLooseFixtureObjects(root);
  db.run('INSERT INTO workspace_baselines VALUES (?,?)', [ws.goalId, JSON.stringify(baseline)]);
  db.run('INSERT INTO goals (goal_format,snapshot) VALUES (?,?)', [format, JSON.stringify({ board: original })]);
  const previous = storedGoal(db);
  const oldReceipt = { goalId: ws.goalId, runEpoch: ws.runEpoch, actorSid: attempt.sid, attemptId: attempt.attemptId,
    opKey: 'prior-check', kind: 'contribution', state: 'aborted', expectedRevision: 6, payload: { summary: 'Legacy attempt' },
    payloadDigest: 'c'.repeat(64), result: { failedCheck: { evidence: ['private check output'] }, qualityFailures: control.failures } };
  const receiptPayload = JSON.stringify(oldReceipt);
  db.run('INSERT INTO workspace_receipts VALUES (?,?,?,?)', [ws.goalId, attempt.attemptId!, oldReceipt.opKey, receiptPayload]);
  const oldPlan = { ...oldReceipt, actorSid: prior.session, attemptId: 'coordinator', opKey: 'old-plan', state: 'succeeded',
    kind: 'plan', result: { diagnoses: control.diagnoses }, publishedRevision: 7 };
  db.run('INSERT INTO workspace_receipts VALUES (?,?,?,?)', [ws.goalId, oldPlan.attemptId, oldPlan.opKey, JSON.stringify(oldPlan)]);
  db.exec(`CREATE TABLE workspace_group_runs (goal_id TEXT, attempt_id TEXT, evidence_ref TEXT, payload TEXT);
    CREATE TRIGGER reject_upgrade BEFORE UPDATE OF goal_format ON goals WHEN NEW.goal_format=7
    BEGIN SELECT RAISE(ABORT, 'interrupted quality migration'); END;`);
  db.run('INSERT INTO workspace_group_runs VALUES (?,?,?,?)', [ws.goalId, attempt.attemptId!, 'old-proof', 'private output']);

  expect(() => store.mutate(board => { board.paused = false; })).toThrow(/original stopped run/);
  expect(() => store.claimCoordinator('first-try')).toThrow('interrupted quality migration');
  expect(storedGoal(db)).toEqual(previous);
  expect(db.query("SELECT payload FROM workspace_receipts WHERE key='prior-check'").get()).toEqual({ payload: receiptPayload });
  expect(db.query("SELECT name FROM sqlite_schema WHERE name='workspace_goal_migrations'").get()).toBeNull();
  expect(db.query('SELECT payload FROM workspace_group_runs').get()).toEqual({ payload: 'private output' });
  db.exec('DROP TRIGGER reject_upgrade');

  const lease = store.claimCoordinator('successor');
  const active = connect(root).view();
  expect(storedGoal(db).format).toBe(currentGoalFormat);
  expect(db.query('SELECT format,snapshot FROM workspace_goal_migrations').get()).toEqual(previous);
  expect(db.query("SELECT payload FROM workspace_legacy_receipts WHERE key='prior-check'").get()).toEqual({ payload: receiptPayload });
  expect(db.query('SELECT payload FROM workspace_legacy_group_runs').get()).toEqual({ payload: 'private output' });
  expect(db.query('SELECT payload FROM workspace_group_runs').get()).toBeNull();
  expect(active.tickets).toMatchObject([{ id: ticket.id, recordStatus: 'pending' }, { id: successor.id, recordStatus: 'in_progress' }]);
  expect(active.executions).toBeUndefined();
  expect(active.groups?.[0].checkpointId).toBe(checkpointId);
  expect(active).not.toHaveProperty('groupChecks');
  expect(active.planSeq).toBe(27);
  expect(active.control?.mode).toBe('paused');
  expect(active.control?.feedback).toEqual([JSON.parse(JSON.stringify(feedback))]);
  expect(active.supervision?.current).toBeUndefined();
  expect(active.supervision?.history).toEqual([{ id: 7, epoch: ws.runEpoch, coordinator: 'FormerLead', at: 42,
    reason: 'manual', summary: report.summary, evidence: report.evidence, next: report.next, revision: 5,
    feedback: [{ ...report.feedback, source: 'main' }] }]);
  expect(active).not.toHaveProperty('stagedApproval');
  expect(active.freeze).toBeUndefined();
  expect(active.requiredChecks).toMatchObject([{ name: 'build', definitionDigest: 'b'.repeat(64), scope: 'candidate' }]);
  const activeJson = storedGoal(db).snapshot;
  for (const key of ['failures', 'diagnoses', 'escalations', 'lastScheduled', 'readySeq', 'replyTo', 'private verifier output']) {
    expect(activeJson).not.toContain(JSON.stringify(key));
  }
  const actor = { ...lease, actorSid: lease.session };
  const tombstone = { state: 'aborted', legacy: true, payload: null, result: null };
  expect(store.receipt(actor, attempt.attemptId!, oldReceipt.opKey)).toMatchObject(tombstone);
  expect(store.receipt(actor, oldPlan.attemptId, oldPlan.opKey)).toMatchObject(tombstone);
  expect(() => store.applyPlan(actor, oldPlan.opKey, oldPlan.payload, () => { throw new Error('replayed old plan'); }))
    .toThrow(/another actor or epoch/);

  if (format !== 3) return;
  type CommandHandler = Parameters<ExtensionAPI['registerCommand']>[1]['handler'];
  const commandsByName = new Map<string, CommandHandler>();
  let main = false;
  const messages: string[] = [];
  registerRecoveryCommands({ registerCommand(name, command) {
    commandsByName.set(name, command.handler);
  } } as Pick<ExtensionAPI, 'registerCommand'> as ExtensionAPI, () => {
    if (!main) throw new Error('Main authorization required');
    return store;
  });
  const history = commandsByName.get('team-history')!;
  const ctx = { cwd: root, ui: { notify: (text: string) => messages.push(text) } } as unknown as Parameters<CommandHandler>[1];
  await history('legacy 1', ctx);
  expect(messages.pop()).toBe('Error: Main authorization required');
  main = true;
  await history('legacy', ctx);
  expect(messages.pop()).toMatch(/#1 · format 3 · read-only migration archive/);
  await history('legacy 1', ctx);
  const detail = messages.pop()!;
  expect(detail).toContain('Report #7 · former correction report · advice from Main');
  expect(detail).toContain('quality failures: 1 · diagnoses: 1 · escalations: 1 · receipts: 2');
  expect(detail).not.toMatch(/private|old-coordinator/i);
  expect(db.query('SELECT format,snapshot FROM workspace_goal_migrations').get()).toEqual(previous);
  expect(storedGoal(db).snapshot).toBe(activeJson);
});

test('a format-4 upgrade archives commitments without reporting pure review success or erasing manual duties', () => {
  const root = temporaryRoot();
  const original = oldWorkspace(root);
  const earlier = JSON.stringify({ board: original });
  const review = (id: string, extra: object = {}) => ({
    id, name: id, title: id, brief: 'Check outputs', access: 'inspect', required: false, phase: 'verify',
    status: 'verifying', version: 1, criteria: ['Build'], depends: [], resources: [], history: [], ...extra,
  });
  const ordered = { ...review('Manual', { covers: ['user-demand'], required: true, depends: ['missing-input'] }), groupId: 'source' };
  const synthetic = { ...review('Synthetic', { review: { snapshotId: 'old-candidate' } }), groupId: 'source' };
  const commitment = { promiseId: 'KeepHistoricalPromise', output: 'schema', consumerGroupIds: ['recipient'],
    contactDuty: 'Former contact', neededAt: 'Before integration', acceptance: 'Check old payload' };
  const group = { groupId: 'source', name: 'Source', head: 'base', syncedRev: 'base', workRev: 0,
    mountGeneration: 0, charterRev: 1, planRev: 1, source: { branch: 'main', head: 'base' }, state: 'planning' as const, members: [],
    promises: [commitment] };
  const reviewBinding = { ticketId: 'Synthetic', ticketVersion: 1, groupId: 'source', charterRev: 1, mainRev: 'base',
    criteria: ['Build'], criterionOwners: { Build: ['Manual'] }, providers: {}, conditions: {}, inputs: [], tree: digest('old view') };
  Object.assign(original, { groups: [group], tickets: [ordered, synthetic],
    goalPlan: { text: 'Do not commit; run Build', revision: 1, conditions: [{ id: 'user-demand', text: 'Run Build', revision: 1 }] },
    groupAgreements: { stages: [], production: [], consumption: [{ output: 'schema', groupId: 'recipient' }] },
    groupChecks: { submitted: [], candidates: [
      { ...reviewBinding, id: 'build-review', supersededCriteria: ['Build'], commands: { Build: { name: 'compile', digest: digest('compile') } } },
      { ...reviewBinding, id: 'format-review', commands: { Build: { name: 'format', digest: digest('format') } } },
      { ...reviewBinding, id: 'build-review-replacement', commands: { Build: { name: 'compile', digest: digest('compile') } } },
    ] },
    freeze: { id: 'old-candidate', state: 'blocked', epoch: original.workspace!.runEpoch, message: 'Old freeze',
      requiredReview: { ticketId: 'Manual', checks: [
        { criterion: 'Build', check: 'build', digest: digest('old build') },
        { criterion: 'Replay', check: 'legacy-fallback' }, { criterion: 'Deploy gate', check: 'unavailable' },
      ] },
      review: { ticketId: 'Manual', commands: [
        { criterion: 'Replay', check: 'legacy-fallback', digest: digest('old fallback') },
        { criterion: 'Different duty', check: 'unavailable', digest: digest('unrelated') },
      ] } },
    stagedApproval: { digest: digest('prior approval') },
  });
  insertHistoricalWorkspace(root, original, 4);
  const store = connect(root);
  using db = controlDb(root);
  db.exec(`CREATE TABLE workspace_goal_migrations (goal_row_id INTEGER PRIMARY KEY, format INTEGER NOT NULL, snapshot TEXT NOT NULL);
    CREATE TABLE workspace_collab_cursors (goal_id TEXT, attempt_id TEXT, read_seq INTEGER, delivered_seq INTEGER);
    CREATE TABLE workspace_collab_reads (goal_id TEXT, path_key TEXT, file_id TEXT, ticket_id TEXT, attempt_id TEXT);
    CREATE TABLE workspace_collab_draft_notices (goal_id TEXT, save_id TEXT, event_id TEXT);
    CREATE TABLE workspace_collab_save_cursor (goal_id TEXT, seq INTEGER);
    CREATE TABLE workspace_collab_disputes (goal_id TEXT, dispute_id TEXT, group_id TEXT, operation TEXT, status TEXT);
    CREATE TABLE workspace_collab_save_rechecks (goal_id TEXT, dispute_id TEXT, proof TEXT);`);
  const goalId = original.workspace!.goalId;
  db.run('INSERT INTO workspace_goal_migrations VALUES (1,3,?)', [earlier]);
  db.run('INSERT INTO workspace_collab_cursors VALUES (?,?,3,5)', [goalId, 'old-attempt']);
  db.run('INSERT INTO workspace_collab_reads VALUES (?,?,?,?,?)', [goalId, 'source.txt', 'old-file', 'old-ticket', 'old-attempt']);
  db.run('INSERT INTO workspace_collab_draft_notices VALUES (?,?,?)', [goalId, 'old-save', 'old-event']);
  db.run('INSERT INTO workspace_collab_save_cursor VALUES (?,?)', [goalId, 8]);
  const insertDispute = db.query('INSERT INTO workspace_collab_disputes VALUES (?,?,?,?,?)');
  insertDispute.run(goalId, 'rejected-save', 'source', 'save', 'open');
  insertDispute.run(goalId, 'resolved-save', 'source', 'save', 'resolved');
  insertDispute.run(goalId, 'publication-conflict', 'source', 'publication', 'open');
  insertDispute.run(goalId, 'sync-conflict', 'source', 'sync', 'open');
  insertDispute.run('closed-goal', 'historical-save', 'source', 'save', 'open');
  db.run('INSERT INTO workspace_collab_save_rechecks VALUES (?,?,?)', [goalId, 'rejected-save', 'original stale-save evidence']);
  const before = storedGoal(db);

  store.claimCoordinator('successor');
  const board = store.view();
  expect(board.tickets).toMatchObject([
    { id: 'Manual', recordStatus: 'pending', depends: ['missing-input'],
      migrationWarning: expect.stringContaining('Clarify missing historical dependencies for Manual: missing-input.') },
    { id: 'Synthetic', recordStatus: 'cancelled' },
  ]);
  expect(board.tickets[0]).not.toHaveProperty('phase');
  expect(board.tickets[0]).not.toHaveProperty('reason');
  expect(board.tickets[1]).not.toHaveProperty('review');
  expect(board.goalPlan?.text).toBe('Do not commit; run Build');
  expect(board.requiredChecks).toEqual([
    { name: 'build', scope: 'candidate', definitionDigest: digest('old build') },
    { name: 'legacy-fallback', scope: 'candidate', definitionDigest: digest('old fallback') },
    { name: 'unavailable', scope: 'candidate', awaitingDefinition: true },
    { name: 'compile', definitionDigest: digest('compile'), scope: 'development' },
    { name: 'format', definitionDigest: digest('format'), scope: 'development' },
  ]);
  expect(board.freeze).toBeUndefined();
  expect(board.delivery).toBeUndefined();
  expect(board.todos).toBeUndefined();
  for (const key of ['groupAgreements', 'groupChecks', 'promises', 'stagedApproval', 'KeepHistoricalPromise']) {
    expect(storedGoal(db).snapshot).not.toContain(`"${key}"`);
  }
  expect(db.query('SELECT format,snapshot FROM workspace_goal_migrations').get()).toEqual({ format: 3, snapshot: earlier });
  expect(db.query('SELECT format,snapshot FROM workspace_legacy_workflow').get()).toEqual(before);
  expect(legacyGoalHistory(root, 1).join('\n')).toMatch(/historical commitments: 1.*\n.*KeepHistoricalPromise/);
  expect(db.query(`SELECT name FROM sqlite_schema WHERE name IN
    ('workspace_collab_cursors','workspace_collab_reads','workspace_collab_draft_notices','workspace_collab_save_rechecks')`).all()).toEqual([]);
  expect(db.query('SELECT dispute_id,status FROM workspace_legacy_collab_disputes ORDER BY dispute_id').all()).toEqual([
    { dispute_id: 'historical-save', status: 'open' },
    { dispute_id: 'publication-conflict', status: 'open' },
    { dispute_id: 'rejected-save', status: 'open' },
    { dispute_id: 'resolved-save', status: 'resolved' },
    { dispute_id: 'sync-conflict', status: 'open' },
  ]);
  expect(db.query('SELECT proof FROM workspace_legacy_collab_save_rechecks').get()).toEqual({ proof: 'original stale-save evidence' });
  expect(db.query('SELECT attempt_id,read_seq,delivered_seq FROM workspace_legacy_collab_cursors').get())
    .toEqual({ attempt_id: 'old-attempt', read_seq: 3, delivered_seq: 5 });
  expect(db.query('SELECT path_key,attempt_id FROM workspace_legacy_collab_reads').get())
    .toEqual({ path_key: 'source.txt', attempt_id: 'old-attempt' });
  expect(db.query('SELECT save_id,event_id FROM workspace_legacy_collab_draft_notices').get())
    .toEqual({ save_id: 'old-save', event_id: 'old-event' });
  expect(db.query('SELECT seq FROM workspace_collab_save_cursor').get()).toEqual({ seq: 8 });
  db.exec("UPDATE workspace_legacy_workflow SET snapshot=json_remove(snapshot,'$.board.workspace.goalId')");
  expect(() => legacyGoalHistory(root, 1)).toThrow('Invalid legacy workflow archive identity.');
});

test.each([true, false])('format-4 publication preserves real input without inventing current output evidence (bound receipt: %s)', verified => {
  const { root, store } = workspace();
  const git = fixtureGit(root);
  git('init', '--initial-branch', 'main');
  const path = 'source.txt';
  const source = join(root, path);
  writeFileSync(source, 'original\ninitial note\n');
  git('add', path);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Original');
  const baseline = prepareBaseline(root, { legacyCapture: true });
  const first = store.claimCoordinator('first');
  store.setBaseline(baseline, first);
  const { ticket, attempt } = ticketFixture(first, 'produce', 'work');
  const { ticket: revisedCoauthor, attempt: coauthor } = ticketFixture(first, 'produce', 'work', 2);
  const checkArgs = [process.execPath, '--version'];
  const definitionDigest = digest(JSON.stringify(checkArgs));
  if (verified) Object.assign(ticket, { submissionCheck: 'typecheck', submissionCheckDigest: definitionDigest });
  const groupId = attempt.group!;
  coauthor.group = revisedCoauthor.groupId = groupId;
  delete revisedCoauthor.active;
  revisedCoauthor.version++;
  revisedCoauthor.required = false;
  revisedCoauthor.status = 'pending';
  revisedCoauthor.history = [{ ...coauthor, state: 'interrupted' }];
  const publishedRev = 'old-published-revision';
  const batchId = 'old-publication';
  const output = 'schema';
  const generation = 7;
  const outcome = { outcome: 'submit' as const, summary: 'Actual old work', evidence: [path] };
  delete ticket.active;
  ticket.groupId = groupId;
  ticket.status = 'submitted';
  ticket.outputs = [{ name: output, paths: [path] }];
  ticket.history = [{ ...attempt, state: 'sealed', report: outcome }];
  Object.assign(ticket, { planArtifacts: { [output]: { generation, sourceHead: publishedRev, availableTo: ['recipient'],
    state: verified ? 'available' : 'withdrawn' } } });
  const objects = contributionObjects(root);
  const content = Buffer.from('old published work\ncoauthor note\n');
  const intermediate = Buffer.from('old published work\ninitial note\n');
  const before = baseline.entries.find(entry => entry.path === path)!;
  const middle = { ...before, object: objects.write(intermediate), size: intermediate.length };
  const after = { ...before, object: objects.write(content), size: content.length };
  const delta = describeDelta({ path, before, after }, objects);
  const candidate = overlayTree(baseline.entries, [after]);
  const fragments = [attempt, coauthor].map((writer, index): Fragment => ({
    id: `old-fragment-${index}`, revision: 1, callId: `old-call-${index}`, attemptId: writer.attemptId!, ticketId: writer.id,
    member: writer.member, specRev: writer.version, seq: index + 1, prerequisites: [], status: 'eligible',
    files: [describeDelta(index ? { path, before: middle, after } : { path, before, after: middle }, objects)],
  }));
  const attemptIds = fragments.map(fragment => fragment.attemptId!);
  const diskReceipt: DiskReceipt = { index: 0, operation: 'replace', path, parentPath: '', temporary: null, movePeer: null,
    beforeIdentity: 'old-binding', afterIdentity: 'confirmed-binding', parentIdentity: baseline.rootIdentity,
    beforeFingerprint: diskFingerprint(before), afterFingerprint: diskFingerprint(after), mechanism: ntfsProtection.replace, volumeSerial: 'fixture' };
  const intent: WorkspaceIntent = { ...coordinatorIntent(store, first, 'old-key'), actorSid: attempt.sid!, kind: 'contribution',
    attemptId: attempt.attemptId!, authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity };
  // R2 persisted the successful names and checked tree without the definition digests.
  const proofs = ['typecheck', 'unbound-development'].map(name => ({ name, candidateTree: treeHash(candidate), outcome: 'passed' }));
  writeFileSync(source, content);
  store.mutate((board, db) => {
    const sourceGroup = createPlanGroup(board, groupId);
    const recipient = createPlanGroup(board, 'recipient');
    for (const group of [sourceGroup, recipient]) group.head = group.syncedRev = publishedRev;
    board.tickets.push(ticket, revisedCoauthor);
    board.workspace!.head = publishedRev;
    saveLegacyRevision(db, baseline, publishedRev, candidate);
    board.publications = [{ batchId, sourceGroup: groupId, previousRev: baseline.tree, publishedRev, treeRef: publishedRev,
      attemptIds, paths: [path], files: [delta], fragments, diskReceipts: [diskReceipt] }];
    const checkedGitTree = baseline.headTree.tree;
    Object.assign(board, { groupAgreements: {
      production: [{ ticketId: ticket.id, attemptId: intent.attemptId, mainRev: publishedRev, tree: treeHash(candidate),
        batchId, paths: [path], checks: proofs.map(row => row.name) }],
      stages: [{ ticketId: ticket.id, attemptId: intent.attemptId, groupId, output, generation, mainRev: publishedRev,
        batchId, tree: treeHash(candidate), paths: [path], conditions: {}, inputs: [], criteria: [], evidence: [path],
        ...(verified ? {} : { superseded: { reason: 'withdrawn', mainRev: publishedRev } }) }],
    }, ...(verified && { freeze: {
      id: 'old-freeze', epoch: first.runEpoch, message: 'Old Git verification', state: 'verified',
      binding: { tree: checkedGitTree, mainRev: publishedRev,
        inputRevs: [{ groupId, planRev: sourceGroup.planRev }, { groupId: recipient.groupId, planRev: recipient.planRev }] },
      checks: ['typecheck', 'unbound-candidate'].map(name => ({ name, candidateTree: checkedGitTree, outcome: 'passed' })),
    } }) });
    db.exec('CREATE TABLE workspace_publication_plans (goal_id TEXT, batch_id TEXT, payload TEXT)');
    db.run('INSERT INTO workspace_publication_plans VALUES (?,?,?)', [first.goalId, batchId, JSON.stringify({
      id: batchId, intent, sourceGroup: groupId, expectedMain: baseline.tree, treeRef: publishedRev, attemptIds,
      checks: proofs, state: 'published', verified: true, items: [diskReceipt], receipts: [diskReceipt],
      selected: fragments, recovery: { files: [delta], authorities: [attempt, coauthor].map(writer =>
        ({ attemptId: writer.attemptId, authRev: writer.authRev })) },
    })]);
    if (verified) db.run('INSERT INTO workspace_receipts VALUES (?,?,?,?)', [first.goalId, intent.attemptId, intent.opKey, JSON.stringify({
      ...intent, payload: outcome, payloadDigest: digest(JSON.stringify(outcome)), state: 'succeeded',
      result: { sealed: true, outcome: 'submit', disposition: 'published', batchId, treeRef: publishedRev, checks: proofs },
    })]);
  }, first);
  store.releaseCoordinator(first);
  using db = controlDb(root);
  useLegacyFormat(db, 4);
  const beforeChecks = checkRegistry.current;
  try {
    checkRegistry.current = { typecheck: checkArgs, 'unbound-development': checkArgs };
    store.claimCoordinator('successor');
    const reader = connect(root);
    const reopened = reader.view();
    expect(reopened.workspace).toMatchObject({ head: publishedRev, realRev: publishedRev });
    expect(reader.read((board, database) => objects.read(currentRealTree(database, board, baseline).get(path)!))).toEqual(content);
    expect(reopened.worktreeWritebacks).toBeUndefined();
    expect(baseline.head).toBe(repoGit(root, ['rev-parse', 'HEAD']).text());
    if (verified) {
      expect(reopened.sealedBatches?.[0]).toMatchObject({ batchId, historical: true,
        checks: [{ ...proofs[0], definitionDigest }] });
      expect(reopened.sealedBatches?.[0]?.checks).toHaveLength(1);
      expect(reopened.requiredChecks).toEqual([
        { name: 'unbound-development', scope: 'development', definitionDigest },
        { name: 'typecheck', scope: 'candidate', definitionDigest },
        { name: 'unbound-candidate', scope: 'candidate', awaitingDefinition: true },
        { name: 'typecheck', scope: 'development', definitionDigest },
      ]);
      expect(reopened.freeze).toBeUndefined();
      return;
    }
    expect(reopened.sealedBatches).toBeUndefined();
  } finally {
    checkRegistry.current = beforeChecks;
  }
});

test('a released format-2 goal without any plan can resume without generating plans', () => {
  const root = temporaryRoot();
  insertHistoricalWorkspace(root, oldWorkspace(root));
  const store = connect(root);
  const lease = store.claimCoordinator('successor');
  expect(publicPlans(store.view())).toEqual([]);
  store.mutate(board => { board.decisions.push('Work can proceed without a plan'); }, lease);
  expect(connect(root).view().decisions).toEqual(['Work can proceed without a plan']);
});

test.each([2, 3, 4, 5] as const)('closed format-%d delivery exports its original Git tree and is never upgraded', async format => {
  const root = temporaryRoot();
  const git = fixtureGit(root);
  git('init', '--initial-branch', 'main');
  writeFileSync(join(root, 'source.txt'), 'original project\n');
  git('add', 'source.txt');
  git('-c', 'user.name=Workspace Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial fixture');
  const base = prepareBaseline(root, { legacyCapture: true });
  if (!base.head || !base.headTree.tree) throw new Error('Historical delivery requires a committed fixture.');
  const original = oldWorkspace(root, { closed: true });
  const workspace = original.workspace!;
  Object.assign(workspace, { repository: base.repository, baselineId: base.tree, head: base.tree, targetRef: base.targetRef });
  Object.assign(original, { freeze: { id: 'existing-freeze', state: 'verified', epoch: workspace.runEpoch, message: 'Original delivery',
    binding: { tree: base.headTree.tree, parent: base.head } } });
  original.delivery = { state: 'no_change', key: 'old-finish', freezeId: 'existing-freeze', commit: base.head, parent: base.head,
    tree: base.headTree.tree, startingCommit: base.head, targetRef: base.targetRef, repository: root, pushed: false,
    input: { action: 'finish', message: 'Original delivery' } };
  retainLooseFixtureObjects(root);
  insertHistoricalWorkspace(root, original, format);
  using db = controlDb(root);
  const before = storedGoal(db);
  assertWorkspaceProtocol(root);
  const store = connect(root);
  expect(store.view().delivery).toEqual(original.delivery);
  expect(() => store.claimCoordinator('not-open')).toThrow(/archived/);

  const destination = join(dirname(root), 'export');
  mkdirSync(destination);
  writeFileSync(join(root, 'source.txt'), 'Later uncommitted change');
  expect(await exportDelivery(root, destination)).toEqual({ file_count: 1 });
  expect(readFileSync(join(destination, 'source.txt'), 'utf8')).toBe('original project\n');
  expect(archivedGoals(root)).toEqual([{ id: 1, format, goal: original.goal, commitId: base.head }]);
  expect(storedGoal(db)).toEqual(before);
  store.start('New goal');
  expect(storedGoal(db).format).toBe(currentGoalFormat);
  expect(db.query('SELECT goal_format AS format,snapshot FROM goals WHERE id=1').get()).toEqual(before);
});

test.each([2, 5] as const)('format-%d pre-journal initialization without a startup proposal retains its original owner', async format => {
  const { root } = workspace();
  const git = fixtureGit(root);
  git('init', '--initial-branch', 'main', '--template=');
  git('config', 'user.name', 'Workspace Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  writeFileSync(join(root, 'source.txt'), 'Approved starting content\n');
  const approval = legacyInitializationPlan(root).digest;
  const old = exitedCoordinator(root, { initialize: approval });
  using db = controlDb(root);
  if (format === 2) useLegacyFormat(db, format);
  else db.exec("UPDATE goals SET goal_format=5,snapshot=json_remove(snapshot,'$.board.workspace.inputHistory')");
  const store = connect(root);
  const before = storedGoal(db);
  const receipt = db.query<{ payload: string }, [string, string]>('SELECT payload FROM workspace_receipts WHERE goal_id=? AND key=?');
  const key = `initialize:${approval}`;
  const pending = receipt.get(old.goalId, key);
  expect(JSON.parse(pending!.payload)).toMatchObject({ state: 'pending', payload: { digest: approval } });
  expect(store.view().startupInitialization).toBeUndefined();
  expect(existsSync(join(root, '.omp', 'conductor', 'initialization.json'))).toBe(false);
  assertWorkspaceProtocol(root);
  const expected = new RegExp(`pre-journal intent.*\\/reconcile.*original format ${format}`);
  expect(() => store.claimCoordinator('not-yet')).toThrow(expected);
  await expect(reconcileWorkspace(store)).rejects.toThrow(expected);
  expect(storedGoal(db)).toEqual(before);
  expect(receipt.get(old.goalId, key)).toEqual(pending);
  expect(store.view().workspace).toMatchObject({ runEpoch: old.runEpoch, coordinator: { session: old.session } });
  expect(repoGit(root, ['rev-parse', '--verify', 'HEAD']).code).not.toBe(0);
});

test.each([2, 3, 4, 5] as const)('a still-live format-%d coordinator cannot be taken over by the new runtime', async format => {
  const root = temporaryRoot();
  const original = oldWorkspace(root);
  original.workspace!.coordinator = { session: 'old-coordinator', pid: process.pid, identity: processIdentity(process.pid) };
  original.workspace!.coordinatorMember = 'OldCoordinator';
  insertHistoricalWorkspace(root, original, format);
  const store = connect(root);
  using db = controlDb(root);
  const before = storedGoal(db);
  assertWorkspaceProtocol(root);
  expect(() => store.claimCoordinator('successor')).toThrow(/already has a coordinator/);
  const actor = { goalId: original.workspace!.goalId, runEpoch: original.workspace!.runEpoch, actorSid: 'old-coordinator' };
  expect(() => store.applyTodo(actor, 'no-upgrade', initTodo, board => todoOwner(board, actor))).toThrow(/open coordinator run/);
  await expect(reconcileEpoch(store, async () => {
    throw new Error('The live owner must not be displaced.');
  })).rejects.toThrow(/previous coordinator may still be active/);
  expect(storedGoal(db)).toEqual(before);
});

test('an unresolved format-2 worktree journal blocks migration without changing the snapshot', () => {
  const root = temporaryRoot();
  const original = oldWorkspace(root);
  insertHistoricalWorkspace(root, original);
  const store = connect(root);
  using db = controlDb(root);
  db.exec('CREATE TABLE workspace_draft_cancellations (goal_id TEXT, op_key TEXT, payload TEXT)');
  db.run('INSERT INTO workspace_draft_cancellations VALUES (?,?,?)', [
    original.workspace!.goalId, 'repair', JSON.stringify({ outcome: { state: 'switching' } }),
  ]);
  const before = storedGoal(db);
  expect(() => store.assertCoordinatorAdmission()).toThrow(/draft repair.*\/reconcile.*original format 2/);
  expect(() => store.claimCoordinator('blocked')).toThrow(/draft repair.*original format 2/);
  expect(storedGoal(db)).toEqual(before);
});

test('an old unsettled draft repair keeps its stopped owner and original journal', async () => {
  const { root } = workspace();
  const old = exitedCoordinator(root, {});
  using db = controlDb(root);
  useLegacyFormat(db, 3);
  db.exec('CREATE TABLE workspace_draft_cancellations (goal_id TEXT, op_key TEXT, payload TEXT)');
  const payload = JSON.stringify({ outcome: { state: 'switching' } });
  db.run('INSERT INTO workspace_draft_cancellations VALUES (?,?,?)', [old.goalId, 'draft-switch', payload]);
  const previous = storedGoal(db);
  const store = connect(root);
  await expect(reconcileWorkspace(store)).rejects.toThrow(/draft repair.*original format 3/);
  expect(storedGoal(db)).toEqual(previous);
  expect(store.view().workspace).toMatchObject({ runEpoch: old.runEpoch, coordinator: { session: old.session } });
  expect(db.query('SELECT payload FROM workspace_draft_cancellations').get()).toEqual({ payload });
});

function retireLegacyFixture(board: Board) {
  const ticket = board.tickets[0] as Ticket;
  const attempt = ticket.active!;
  ticket.history.push({ ...attempt, state: 'interrupted' });
  delete ticket.active;
  const duty = board.groups![0].members[0];
  duty.leftSeq = (board.planSeq ?? duty.joinedSeq) + 1;
  board.planSeq = duty.leftSeq;
}

test.each(['during recovery', 'from an old recovery record'] as const)('format-2 stopped safe points are retired %s without a discard', async when => {
  const { root, store } = workspace();
  const ws = store.view().workspace!;
  const { ticket } = ticketFixture({ ...ws, session: 'first' }, 'produce', 'work');
  const old = exitedCoordinator(root, { ticket, safePoint: true });
  using db = controlDb(root);
  useLegacyFormat(db, 2);
  const recovered = connect(root);
  const slots = () => db.query<{ state: string }, []>('SELECT state FROM workspace_operation_queue ORDER BY seq').all();
  expect(slots()).toEqual([{ state: 'held' }]);
  expect(epochRecoveryStatus(recovered)?.discardApproval).toBeUndefined();

  if (when === 'during recovery') {
    await expect(reconcileWorkspace(recovered)).resolves.toMatchObject({ state: 'rotated', runEpoch: old.runEpoch + 1 });
    expect(slots()).toEqual([{ state: 'released' }]);
  } else {
    // Format 2 recorded the stopped epoch but did not retire the safe point.
    expect(recovered.beginEpochRecovery(() => {})).toEqual(old);
    expect(recovered.finishEpochRecovery(old, retireLegacyFixture)).toBe(true);
    expect(slots()).toEqual([{ state: 'held' }]);
  }
  expect(storedGoal(db).format).toBe(2);
  expect(recovered.view().workspace!.epochDiscards).toBeUndefined();
  const next = recovered.claimCoordinator('successor');
  expect(next.runEpoch).toBe(old.runEpoch + 1);
  expect(storedGoal(db).format).toBe(currentGoalFormat);
  expect(slots()).toEqual([{ state: 'released' }]);
  expect(recovered.view().workspace!.coordinator?.session).toBe(next.session);
});

function stoppedPreparation() {
  const { root, store } = workspace();
  const git = fixtureGit(root);
  git('init', '--initial-branch', 'main');
  const source = join(root, 'source.txt');
  writeFileSync(source, 'Existing Git worktree\n');
  git('add', 'source.txt');
  git('-c', 'user.name=Workspace Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Initial fixture');
  const baseline = prepareBaseline(root, { legacyCapture: true });
  const { ticket, attempt } = ticketFixture({ ...store.view().workspace!, session: 'first' }, 'produce', 'work');
  const old = exitedCoordinator(root, { ticket, baseline, beforePrepare: true });
  const actor = { goalId: old.goalId, runEpoch: old.runEpoch, actorSid: attempt.sid! };
  return { root, source, old, actor, baseline, attemptId: attempt.attemptId!, key: 'before-prepare' };
}

test.each(['before', 'after'] as const)('format-2 aborts an unprepared contribution %s old-owner retirement', async when => {
  const { root, source, old, actor, attemptId, key, baseline } = stoppedPreparation();
  using db = controlDb(root);
  useLegacyFormat(db, 2);
  const store = connect(root);
  const before = store.receipt(actor, attemptId, key);
  if (!before) throw new Error('Missing original contribution receipt.');
  expect(before).toMatchObject({ state: 'pending', runEpoch: old.runEpoch });
  expect(before.result).toBeUndefined();
  if (when === 'before') {
    await expect(reconcileWorkspace(store)).resolves.toMatchObject({ state: 'rotated', runEpoch: old.runEpoch + 1 });
  } else {
    expect(store.beginEpochRecovery(() => {})).toEqual(old);
    expect(store.finishEpochRecovery(old, retireLegacyFixture)).toBe(true);
    await expect(reconcileWorkspace(store)).resolves.toMatchObject({ state: 'not_needed' });
    const snapshot = storedGoal(db);
    const rawReceipt = () => db.query('SELECT payload FROM workspace_receipts').get();
    const unsettled = rawReceipt();
    store.assertCoordinatorAdmission();
    expect(rawReceipt()).toEqual(unsettled);
    expect(storedGoal(db)).toEqual(snapshot);
    db.exec(`CREATE TRIGGER reject_recovered_upgrade BEFORE UPDATE OF goal_format ON goals WHEN NEW.goal_format=7
      BEGIN SELECT RAISE(ABORT, 'interrupted recovered upgrade'); END;`);
    expect(() => store.claimCoordinator('interrupted')).toThrow('interrupted recovered upgrade');
    expect(rawReceipt()).toEqual(unsettled);
    expect(storedGoal(db)).toEqual(snapshot);
    db.exec('DROP TRIGGER reject_recovered_upgrade');
  }
  expect(storedGoal(db).format).toBe(2);
  const next = store.claimCoordinator('successor');
  expect(next.runEpoch).toBe(old.runEpoch + 1);
  expect(storedGoal(db).format).toBe(currentGoalFormat);
  expect(store.receipt({ ...next, actorSid: next.session }, attemptId, key)).toEqual({
    ...before, legacy: true, state: 'aborted', result: { disposition: 'aborted',
      reason: 'Stopped before durable preparation; no worktree publication was issued.' },
  });
  expect(store.view().publications).toBeUndefined();
  expect(store.view().workspace!.head).toBe(baseline.tree);
  expect(readFileSync(source, 'utf8')).toBe('Existing Git worktree\n');
});

test.each(['receipt progress', 'publication journal', 'worktree guard'] as const)(
  'format-2 recovery does not assume no effects when it finds %s', async evidence => {
    const { root, source, old, actor, attemptId, key, baseline } = stoppedPreparation();
    using db = controlDb(root);
    useLegacyFormat(db, 2);
    if (evidence === 'receipt progress') {
      db.run(`UPDATE workspace_receipts SET payload=json_set(payload,'$.result',json('{"batchId":"unexplained"}'))
        WHERE goal_id=? AND attempt_id=? AND key=?`, [old.goalId, attemptId, key]);
    } else if (evidence === 'publication journal') {
      db.exec('CREATE TABLE workspace_publication_plans (goal_id TEXT, batch_id TEXT, payload TEXT)');
      db.run('INSERT INTO workspace_publication_plans VALUES (?,?,?)', [old.goalId, 'unlinked-journal',
        JSON.stringify({ state: 'published', intent: { attemptId, opKey: key } })]);
    } else writeFileSync(join(baseline.repository.gitDir, 'omp-conductor-pending-publication'), 'unexplained guard');
    const store = connect(root);
    const receipt = store.receipt(actor, attemptId, key);
    expect(receipt).toMatchObject({ state: 'pending' });
    const before = storedGoal(db);
    await expect(reconcileWorkspace(store)).rejects.toThrow(/(?:Cannot prove.*stopped before publication|durable publication guard).*original format 2/);
    expect(storedGoal(db)).toEqual(before);
    expect(store.view().workspace).toMatchObject({ runEpoch: old.runEpoch, coordinator: { session: old.session } });
    expect(store.beginEpochRecovery(() => {})).toEqual(old);
    expect(store.finishEpochRecovery(old, retireLegacyFixture)).toBe(true);
    const snapshot = storedGoal(db);
    expect(() => store.assertCoordinatorAdmission()).toThrow(/Cannot prove.*stopped before publication|durable publication guard/);
    expect(() => store.claimCoordinator('blocked')).toThrow(/Cannot prove.*stopped before publication|durable publication guard/);
    expect(storedGoal(db)).toEqual(snapshot);
    expect(db.query<{ payload: string }, []>('SELECT payload FROM workspace_receipts').all().map(row => JSON.parse(row.payload))).toEqual([receipt]);
    expect(readFileSync(source, 'utf8')).toBe('Existing Git worktree\n');
  },
);

test.each(['binding', 'restore manifest'] as const)('format-2 admission verifies the durable checkpoint %s before upgrading', damaged => {
  const { root, store } = workspace();
  const baseline = migrationBaseline(root);
  store.setBaseline(baseline);
  const old = store.claimCoordinator('first');
  store.mutate((board, db) => {
    const group = createPlanGroup(board, 'source');
    const tx = ledgerTransaction(board, db, group.groupId);
    const point = stoppedCheckpoint(baseline, `${board.workspace!.nativeScope}:${group.groupId}`, group.mountGeneration);
    recordCheckpoint(tx, point, false, []);
    if (damaged === 'restore manifest') {
      delete tx.group.checkpointId;
      delete tx.state.checkpoint;
      delete tx.state.checkpointRef;
      tx.state.restoreCheckpointId = point.id;
      writeState(tx);
    }
  }, old);
  store.releaseCoordinator(old);
  using db = controlDb(root);
  const table = damaged === 'binding' ? 'workspace_proof_bindings' : 'workspace_proof_checkpoints';
  const key = damaged === 'binding' ? 'ref' : 'checkpoint_id';
  const saved = db.query<{ id: string; payload: string }, []>(`SELECT ${key} AS id,payload FROM ${table}`).get()!;
  useLegacyFormat(db, 2);
  db.exec(`DELETE FROM ${table}`);
  const before = storedGoal(db);
  expect(() => store.assertCoordinatorAdmission()).toThrow(/durable checkpoint.*source.*\/reconcile/);
  expect(() => store.claimCoordinator('successor')).toThrow(/durable checkpoint.*source/);
  expect(storedGoal(db)).toEqual(before);
  db.run(`INSERT INTO ${table} VALUES (?,?,?,?)`, [old.goalId, 'source', saved.id, saved.payload]);
  expect(store.claimCoordinator('successor').runEpoch).toBe(old.runEpoch + 1);
  expect(storedGoal(db).format).toBe(currentGoalFormat);
});

function recordFixture(withBaseline = false) {
  const { root, store } = workspace();
  if (withBaseline) store.setBaseline(migrationBaseline(root));
  const lease = store.claimCoordinator('coordinator');
  const actor = { ...lease, actorSid: lease.session };
  store.mutate(board => {
    board.hostMainSid = 'main';
    board.workspace!.coordinatorMember = 'Coordinator';
  }, lease);
  const attempt = expertAttempt(store, lease);
  const expert = { ...lease, actorSid: attempt.sid! };
  store.mutate(board => {
    board.tickets.push({ id: 'record', name: 'Write', title: 'Write source', brief: 'Independent work record', depends: [],
      executionIds: [attempt.id] });
  }, lease);
  return { root, store, lease, actor, expert, attempt };
}

test('record transactions preserve production and other records, replay original results, and clean receipts on archive', () => {
  const { root, store, lease, actor, expert, attempt } = recordFixture();
  const peer = connect(root);
  const coordinator = (board: Board) => todoOwner(board, actor);
  const specialist = (board: Board) => todoOwner(board, { actorSid: expert.actorSid, attempt });
  const completeRecord = (board: Board) => {
    const ticket = board.tickets[0];
    if (ticket.recordRev !== undefined) throw new Error(`Current recordRev ${ticket.recordRev}`);
    return Object.assign(ticket, { recordStatus: 'completed' as const, recordRev: 1, recordBy: 'Coordinator' });
  };
  const observe = (board: Board) => observed.push(publicPlans(board).map(plan => plan.revision));
  const observed: number[][] = [];
  const refresh = store.watchExternalChanges(observe);
  refresh();
  const production = coordinatorIntent(store, lease, 'shared-call');
  const before = store.view();
  const overall = store.applyTodo(actor, 'shared-call', initTodo, coordinator);
  refresh();
  const status = { id: 'record', expectedRecordRev: 0, status: 'completed' } as const;
  peer.applyTicketRecord(actor, 'shared-call', status, completeRecord);
  const personal = peer.applyTodo(expert, 'shared-call', initTodo, specialist);
  refresh();
  expect(observed).toEqual([[], [1], [1, 1]]);
  expect(store.view().workspace).toEqual(before.workspace);
  expect(store.view().groups).toEqual(before.groups);
  expect(store.view().executions).toEqual(before.executions);
  expect(store.view().tickets[0]).toEqual({ ...before.tickets[0], recordStatus: 'completed', recordRev: 1, recordBy: 'Coordinator' });

  const append = { op: 'append', revision: overall.revision, phase: 'Work', items: ['Check result'] } satisfies TodoWrite;
  const appended = peer.applyTodo(actor, 'append', append, coordinator);
  expect(() => store.applyTodo(actor, 'stale', append, coordinator)).toThrow(/revision/i);
  expect(() => store.applyTodo(actor, 'append', { ...append, items: ['Different request'] }, coordinator)).toThrow(/KEY_REUSED/);
  expect(() => peer.applyTicketRecord(actor, 'stale', status, completeRecord)).toThrow(/recordRev 1/);
  expect(() => peer.applyTodo(expert, 'append', append, coordinator)).toThrow(/owner.*calling session/);
  expect(() => store.applyTodo({ ...actor, actorSid: 'main' }, 'shared-call', initTodo, coordinator)).toThrow(/Main cannot/);
  expect(() => store.applyTicketRecord(expert, 'shared-call', status, completeRecord)).toThrow(/current coordinator/);
  expect(connect(root).applyTodo(actor, 'shared-call', initTodo, coordinator)).toEqual(overall);
  expect(store.applyTodo(actor, 'append', { items: append.items, phase: append.phase, revision: append.revision, op: append.op }, coordinator)).toEqual(appended);
  expect(peer.applyTicketRecord(actor, 'shared-call', status, completeRecord).recordRev).toBe(1);
  expect(publicPlans(store.view())).toEqual(expect.arrayContaining([
    expect.objectContaining({ ownerKey: overall.ownerKey, revision: 2 }),
    expect.objectContaining({ ownerKey: personal.ownerKey, revision: 1 }),
  ]));

  expect(store.beginIntent(production, { digest: 'a'.repeat(64) }).receipt.expectedRevision).toBe(before.workspace!.goalRev);
  store.abortInitialization(production, {});
  const intent = { ...production, kind: 'handoff', actorSid: expert.actorSid, attemptId: attempt.attemptId, opKey: 'actual-result',
    authRev: attempt.authRev, mountGeneration: attempt.generation, rootIdentity: attempt.rootIdentity } as const;
  const handoff = peer.applyHandoff(intent, { summary: 'No filesystem changes' }, board => {
    closeAttempt(board, attempt, 'submit', 'Reporting completed work', ['no filesystem changes']);
    return { accepted: true };
  });
  expect(handoff.result).toEqual({ accepted: true });
  expect(planExecution(peer.view(), attempt.id).status).toBe('done');
  expect(peer.view().tickets[0]).toMatchObject({ recordStatus: 'completed', recordRev: 1 });
  expect(() => peer.applyTodo(expert, 'shared-call', initTodo, specialist)).toThrow(/stale|closed/i);
  store.mutate(board => { board.paused = true; }, lease);
  expect(() => store.applyTodo(actor, 'append', append, coordinator)).toThrow(/paused/i);
  using db = controlDb(root);
  db.exec(`CREATE TRIGGER fail_record_receipt BEFORE INSERT ON workspace_record_receipts WHEN NEW.call_id='rollback'
    BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END;`);
  store.mutate(board => { board.paused = false; }, lease);
  const rollback = { ...append, revision: appended.revision };
  expect(() => store.applyTodo(actor, 'rollback', rollback, coordinator)).toThrow('receipt unavailable');
  expect(store.applyTodo(actor, 'append', append, coordinator)).toEqual(appended);
  expect(publicPlans(store.view())).toEqual(expect.arrayContaining([expect.objectContaining({ ownerKey: overall.ownerKey, revision: 2 })]));
  db.exec('DROP TRIGGER fail_record_receipt');
  expect(store.applyTodo(actor, 'rollback', rollback, coordinator).revision).toBe(3);
  store.releaseCoordinator(lease);
  const next = store.claimCoordinator('new-coordinator');
  const successor = { ...next, actorSid: next.session };
  const authorizeSuccessor = (board: Board) => todoOwner(board, successor);
  store.mutate(board => { board.workspace!.coordinatorMember = 'Coordinator'; }, next);
  expect(() => store.applyTodo(actor, 'shared-call', initTodo, coordinator)).toThrow(/actor is not current/);
  expect(() => peer.applyTodo(successor, 'shared-call', initTodo, authorizeSuccessor)).toThrow(/run epoch changed/);
  const successorPlan = store.applyTodo(successor, 'shared-call', initTodo, authorizeSuccessor);
  expect(successorPlan.ownerKey).not.toBe(overall.ownerKey);
  expect(successorPlan.revision).toBe(1);
  store.mutate(board => { board.closed = true; }, next);
  expect(db.query('SELECT call_id FROM workspace_record_receipts').all()).toEqual([]);
  expect(publicPlans(store.view())).toEqual(expect.arrayContaining([
    expect.objectContaining({ ownerKey: overall.ownerKey, revision: 3, historical: true }),
    expect.objectContaining({ ownerKey: personal.ownerKey, historical: true }),
    expect.objectContaining({ ownerKey: successorPlan.ownerKey, historical: true }),
  ]));
  expect(store.receipt(successor, intent.attemptId, intent.opKey)).toEqual(handoff);
  expect(() => store.applyTodo(successor, 'shared-call', initTodo, authorizeSuccessor)).toThrow(/open coordinator run/);
});

test('an expert cannot replay a plan receipt once their exact group duty ends', () => {
  const { root, store, lease, expert, attempt } = recordFixture();
  const peer = connect(root);
  const authorize = (board: Board) => todoOwner(board, { actorSid: expert.actorSid, attempt });
  const previousOwner = authorize(store.view());
  const plan = peer.applyTodo(expert, 'owned-plan', initTodo, authorize);
  expect(store.applyTodo(expert, 'owned-plan', initTodo, authorize)).toEqual(plan);

  store.mutate(board => { closeAttempt(board, attempt, 'interrupt', 'The process stopped.'); }, lease);

  expect(() => peer.applyTodo(expert, 'owned-plan', initTodo, authorize)).toThrow(/stale|closed/i);
  expect(() => peer.applyTodo(expert, 'owned-plan', initTodo, () => previousOwner)).toThrow(ContributionError);
  const update = { op: 'append', revision: plan.revision, phase: 'Work', items: ['No longer authorized'] } satisfies TodoWrite;
  expect(() => peer.applyTodo(expert, 'new-write', update, () => previousOwner)).toThrow(ContributionError);
  expect(publicPlans(peer.view())).toMatchObject([{ ownerKey: plan.ownerKey, revision: 1, historical: true }]);
});

test('competing SQLite connections keep separate owner plans and only one same-version write', async () => {
  const { root, store, actor, expert, attempt } = recordFixture();
  const productionRevision = store.view().workspace!.goalRev;
  const script = join(dirname(root), 'contender.ts');
  writeFileSync(script, `
    import { openWorkspaceStore } from ${JSON.stringify(import.meta.resolve('../src/storage/workspace-store.ts'))};
    import { todoOwner } from ${JSON.stringify(import.meta.resolve('../src/planning/team-todo.ts'))};
    self.onmessage = ({ data: { actor, attempt, id, input } }) => {
      let outcome;
      try {
        const handle = openWorkspaceStore(${JSON.stringify(root)});
        try { outcome = { plan: handle.applyTodo(actor, id, input, board => todoOwner(board, { actorSid: actor.actorSid, attempt })) }; }
        finally { handle.close(); }
      } catch (error) { outcome = { error: error.message }; }
      postMessage(outcome);
    };
    postMessage('ready');
  `);
  type Outcome = { plan: TeamPlan } | { error: string };
  const peers = [new Worker(script), new Worker(script)];
  try {
    await Promise.all(peers.map(worker => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      worker.onerror = event => reject(new Error(event.message));
      worker.onmessage = event => event.data === 'ready' ? resolve() : reject(new Error('Worker did not reach its start barrier.'));
      return promise;
    }));
    const request = (worker: Worker, actor: WorkspaceActor, id: string, input: TodoWrite, attempt?: SharedAssignment) => {
      const { promise, resolve, reject } = Promise.withResolvers<Outcome>();
      worker.onerror = event => reject(new Error(event.message));
      worker.onmessage = event => resolve(event.data);
      worker.postMessage({ actor, attempt, id, input });
      return promise;
    };
    const initialized = await Promise.all([
      request(peers[0], actor, 'init', initTodo),
      request(peers[1], expert, 'init', initTodo, attempt),
    ]);
    expect(initialized).toEqual([expect.objectContaining({ plan: expect.objectContaining({ revision: 1, member: 'Coordinator' }) }),
      expect.objectContaining({ plan: expect.objectContaining({ revision: 1, member: attempt.member }) })]);
    const raced = await Promise.all(peers.map((worker, i) => request(worker, actor, `append-${i}`, {
      op: 'append', revision: 1, phase: 'Work', items: [`Candidate ${i}`],
    })));
    const winningIndex = raced.findIndex(outcome => 'plan' in outcome);
    expect(winningIndex).not.toBe(-1);
    expect(raced[1 - winningIndex]).toEqual({ error: expect.stringMatching(/revision/i) });
    expect(publicPlans(connect(root).view())).toEqual(expect.arrayContaining([
      expect.objectContaining({ member: 'Coordinator', revision: 2, list: [
        { phase: 'Work', items: [expect.objectContaining({ task: 'Read briefing' }), expect.objectContaining({ task: `Candidate ${winningIndex}` })] },
      ] }),
      expect.objectContaining({ executionId: attempt.id, attemptId: attempt.attemptId, revision: 1, historical: false }),
    ]));
    expect(store.view().workspace!.goalRev).toBe(productionRevision);
  } finally {
    for (const worker of peers) worker.terminate();
  }
});

function persistTestSeal(board: Board, db: Database, intent: WorkspaceIntent, attempt: Assignment, batchId: string,
  effect?: { file: FileDelta; receipt: DiskReceipt }) {
  const sourceGroup = attempt.group!;
  const files = effect ? [effect.file] : [];
  const paths = effect ? [effect.file.path] : [];
  const plan: PublicationPlan = { id: batchId, kind: 'handoff', intent, sourceGroup, expectedMain: 'base', workRev: 0,
    executor: { pid: process.pid, providerInstance: 'fixture' }, checkpointId: 'point', durableSeq: 0, fenceToken: 'fence',
    attemptIds: [intent.attemptId], selected: [], nextTree: [], treeRef: batchId, remaining: [], checks: [], git: null,
    items: effect ? [effect.receipt] : [], receipts: [], state: 'prepared', recovery: { files, authorities: [] } };
  preparePublication(board, db, plan);
  if (effect) {
    plan.receipts.push(effect.receipt);
    (board.publications ??= []).push({ batchId, sourceGroup, previousRev: 'base', publishedRev: plan.treeRef, treeRef: plan.treeRef,
      paths, files, fragments: [], attemptIds: plan.attemptIds, diskReceipts: plan.receipts });
  }
  (board.sealedBatches ??= []).push({ batchId, sourceGroup, previousRev: 'base', baseRev: 'base', treeRef: plan.treeRef,
    paths, files, fragments: [], attemptIds: plan.attemptIds, checks: [], outcome: 'submit',
    producerAttemptId: intent.attemptId, ticketId: attempt.id, ticketVersion: attempt.version, receiptKey: intent.opKey });
  plan.state = 'published';
  plan.verified = true;
  savePublicationPlan(board, db, plan);
}

test('receipt replay after sealing does not reacquire writes or change the published revision', () => {
  const { root, store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const attempt = expertAttempt(store, lease);
  const intent: WorkspaceIntent = { ...coordinatorIntent(store, lease, 'handoff'), actorSid: attempt.sid!,
    attemptId: attempt.attemptId!, authRev: attempt.authRev, mountGeneration: attempt.generation,
    rootIdentity: attempt.rootIdentity, kind: 'contribution' };
  expect(() => store.beginIntent({ ...intent, mountGeneration: 2 }, {})).toThrow(/write access denied/);
  expect(() => store.beginIntent({ ...intent, rootIdentity: 'wrong' }, {})).toThrow(/write access denied/);
  expect(store.beginIntent(intent, { z: true, a: 1 }).receipt.state).toBe('pending');
  expect(store.receipt(intent, intent.attemptId, intent.opKey)?.state).toBe('pending');

  const terminal = store.updateContribution(intent, { a: 1, z: true }, true, (board, db) => {
    persistTestSeal(board, db, intent, attempt, 'batch');
    closeAttempt(board, attempt, 'submit', 'Reported work', ['source']);
    return { state: 'succeeded', result: { batchId: 'batch', handoff: 'done' } };
  });
  expect(terminal.publishedRevision).toBe(store.view().workspace!.goalRev);
  store.mutate(board => board.decisions.push('Later decision'), lease);
  const reopened = connect(root);
  expect(reopened.beginIntent(intent, { a: 1, z: true })).toEqual({ created: false, receipt: terminal });
  expect(reopened.receipt(intent, intent.attemptId, intent.opKey)).toEqual(terminal);
  expect(() => reopened.receipt({ ...intent, actorSid: 'another' }, intent.attemptId, intent.opKey)).toThrow(/access denied/);
  expect(() => reopened.receipt({ ...intent, actorSid: 'another' }, intent.attemptId, 'missing')).toThrow(/access denied/);
  expect(() => reopened.beginIntent(intent, { a: 2, z: true })).toThrow(/KEY_REUSED/);
  expect(() => reopened.beginIntent({ ...intent, opKey: 'new' }, { a: 1, z: true })).toThrow(/write access denied/);
  expect(reopened.view().workspace!.goalRev).toBeGreaterThan(terminal.publishedRevision!);
});

test('publication synchronization preserves the verified receipt and cannot be downgraded or updated by a foreign actor', () => {
  const { root, store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const attempt = expertAttempt(store, lease);
  const intent: WorkspaceIntent = { ...coordinatorIntent(store, lease, 'handoff-sync'), actorSid: attempt.sid!,
    attemptId: attempt.attemptId, authRev: attempt.authRev, mountGeneration: attempt.generation,
    rootIdentity: attempt.rootIdentity, kind: 'contribution' };
  const path = 'src/a';
  const file: FileDelta = { path, before: null, after: { path, mode: 0o100644, size: 2, object: digest('A\n') } };
  const disk: DiskReceipt = { index: 0, operation: 'create', path, parentPath: 'src', temporary: null, movePeer: null,
    beforeIdentity: null, afterIdentity: 'proof', parentIdentity: 'parent', beforeFingerprint: null,
    afterFingerprint: diskFingerprint(file.after), mechanism: ntfsProtection.create, volumeSerial: 'fixture' };
  const payload = { paths: [path] };
  store.beginIntent(intent, payload);
  const original = store.updateContribution(intent, payload, true, (board, db) => {
    persistTestSeal(board, db, intent, attempt, 'effect', { file, receipt: disk });
    closeAttempt(board, attempt, 'submit', 'Reported work', [path]);
    board.workspace!.head = 'effect';
    // A stale fully-synced label alone does not prove installation.
    ledgerTransaction(board, db, attempt.group!).group.syncedRev = 'effect';
    return { state: 'succeeded', result: { batchId: 'effect', paths: [path], synchronization: { status: 'pending' } } };
  });
  const peer = connect(root);
  expect(() => peer.recordPublicationSync({ ...original, actorSid: 'another' }, { status: 'synchronized' })).toThrow(/access denied/);
  expect(() => peer.recordPublicationSync({ ...original, rootIdentity: 'different' }, { status: 'synchronized' }))
    .toThrow(/original successful handoff/);
  expect(store.recordPublicationSync(original, { status: 'synchronized' }).result)
    .toMatchObject({ synchronization: { status: 'pending', groups: [attempt.group] } });
  store.mutate((board, db) => {
    const tx = ledgerTransaction(board, db, attempt.group!);
    tx.group.head = 'effect';
    recordCheckpoint(tx, { id: 'c'.repeat(64), seq: 1, changes: [{ ...file.after!, fileId: '2', revision: '1' }],
      revisions: [{ path, revision: '1' }] }, true, []);
  }, lease);
  const revision = store.view().workspace!.goalRev;
  const completed = store.recordPublicationSync(original, { status: 'synchronized' });
  expect(completed.result).toMatchObject({ batchId: 'effect', paths: [path], synchronization: { status: 'synchronized' } });
  expect(peer.recordPublicationSync(original, { status: 'failed', code: 'SYNC_FAILED', reason: 'Stale observer' })).toEqual(completed);
  expect(peer.receipt(intent, intent.attemptId, intent.opKey)).toEqual(completed);
  expect(peer.view().workspace!.goalRev).toBe(revision);
});

test('a staged branch handoff preserves progress and finalizes an identical request once', () => {
  const { root, store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const attempt = expertAttempt(store, lease);
  const intent: WorkspaceIntent = { ...coordinatorIntent(store, lease, 'branch-handoff'), actorSid: attempt.sid!,
    attemptId: attempt.attemptId!, authRev: attempt.authRev, mountGeneration: attempt.generation,
    rootIdentity: attempt.rootIdentity, kind: 'handoff' };
  const payload = { kind: 'files', outcome: 'submit', paths: ['source.txt'] };
  expect(store.beginIntent(intent, payload).created).toBe(true);
  const saved = store.updateHandoff(intent, payload, () => ({ result: { save: { commitId: 'commit-1' } } }));
  expect(saved).toMatchObject({ state: 'pending', result: { save: { commitId: 'commit-1' } } });
  const reopened = connect(root, lease.goalId);
  expect(reopened.beginIntent(intent, payload)).toEqual({ created: false, receipt: saved });
  expect(() => reopened.beginIntent(intent, { ...payload, paths: ['different.txt'] })).toThrow(/KEY_REUSED/);
  const final = reopened.updateHandoff(intent, payload, board => {
    closeAttempt(board, planExecution(board, attempt.id).active!, 'submit', 'Pushed source');
    return { state: 'succeeded', result: { save: { commitId: 'commit-1' }, push: { head: 'merge-1' } } };
  });
  expect(final).toMatchObject({ state: 'succeeded', result: { save: { commitId: 'commit-1' }, push: { head: 'merge-1' } } });
  expect(store.updateHandoff(intent, payload, () => { throw new Error('Would duplicate a committed push'); })).toEqual(final);
});

test('an active expert can report a blocker without creating a worktree publication', () => {
  const { store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const attempt = expertAttempt(store, lease);
  const intent: WorkspaceIntent = { ...coordinatorIntent(store, lease, 'inspection-report'), actorSid: attempt.sid!,
    attemptId: attempt.attemptId!, authRev: attempt.authRev, mountGeneration: attempt.generation,
    rootIdentity: attempt.rootIdentity, kind: 'handoff' };
  const report = { outcome: 'blocked', reason: 'Missing inspection evidence' };
  expect(() => store.beginIntent({ ...intent, kind: 'publication' }, report)).toThrow(/write access denied/);
  expect(store.receipt(intent, intent.attemptId, intent.opKey)).toBeNull();
  const publish = (board: Board) => {
    closeAttempt(board, planExecution(board, attempt.id).active!, 'blocked', report.reason);
    return report;
  };
  expect(() => store.applyHandoff({ ...intent, actorSid: 'other' }, report, publish)).toThrow(/access denied/);
  expect(() => store.applyHandoff({ ...intent, runEpoch: lease.runEpoch - 1 }, report, publish)).toThrow(/actor is not current/);
  expect(() => store.applyHandoff({ ...intent, mountGeneration: 2 }, report, publish)).toThrow(/write access denied/);
  expect(() => store.applyHandoff({ ...intent, rootIdentity: 'other' }, report, publish)).toThrow(/write access denied/);
  store.mutate(board => { planExecution(board, attempt.id).active!.authRev = attempt.authRev + 1; }, lease);
  expect(() => store.applyHandoff(intent, report, publish)).toThrow(/write access denied/);
  const current = { ...intent, authRev: attempt.authRev! + 1 };
  expect(() => store.applyHandoff(current, report, board => {
    publish(board);
    throw new Error('Report inputs changed.');
  })).toThrow(/Report inputs changed/);
  expect(planExecution(store.view(), attempt.id).status).toBe('running');
  expect(store.receipt(current, current.attemptId, current.opKey)).toBeNull();
  const receipt = store.applyHandoff(current, report, publish);
  expect(planExecution(store.view(), attempt.id).status).toBe('blocked');
  expect(store.applyHandoff(current, report, () => { throw new Error('replayed the report'); })).toEqual(receipt);
  expect(() => store.applyHandoff(current, { ...report, reason: 'different' }, publish)).toThrow(/KEY_REUSED/);
  expect(() => store.applyHandoff({ ...current, opKey: 'again' }, report, publish)).toThrow(/write access denied/);
});

test('handoffs from unrelated groups can both publish from the same observed revision', () => {
  const { root, store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const first = expertAttempt(store, lease);
  const second = expertAttempt(store, lease, 2);
  const other = connect(root);
  const intents = [[store, first], [other, second]] as const;
  const reports = intents.map(([current, attempt]) => {
    const intent: WorkspaceIntent = { ...coordinatorIntent(current, lease, 'blocked'), actorSid: attempt.sid!,
      attemptId: attempt.attemptId!, authRev: attempt.authRev, mountGeneration: attempt.generation,
      rootIdentity: attempt.rootIdentity, kind: 'handoff' };
    const report = { outcome: 'blocked', reason: `Missing prerequisite for ${attempt.group}` };
    return { current, intent, report, attempt };
  });
  const observedRevision = reports[0].intent.expectedRevision;
  expect(reports[1].intent.expectedRevision).toBe(observedRevision);
  const receipts = reports.map(({ current, intent, report, attempt }) => current.applyHandoff(intent, report, board => {
    closeAttempt(board, attempt, 'blocked', report.reason);
    return report;
  }));
  expect(receipts.map(receipt => receipt.publishedRevision)).toEqual([observedRevision + 1, observedRevision + 2]);
  expect(store.view().executions?.map(execution => [execution.status, execution.active])).toEqual(
    reports.map(() => ['blocked', undefined]),
  );
});

test('planning records the replay result atomically and leaves no receipt for a rolled-back change', () => {
  const { root, store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const actor = { goalId: lease.goalId, runEpoch: lease.runEpoch, actorSid: lease.session };
  const payload = { decision: 'accepted' };
  expect(() => store.applyPlan(actor, 'decision-1', payload, board => {
    board.decisions.push('must roll back');
    throw new Error('planning failed');
  })).toThrow(/planning failed/);
  expect(store.receipt(actor, 'coordinator', 'decision-1')).toBeNull();
  expect(store.view().decisions).toEqual([]);
  const result = store.applyPlan(actor, 'decision-1', payload, board => ({ position: board.decisions.push(payload.decision) }));
  const reopened = connect(root);
  expect(reopened.applyPlan<typeof result>(actor, 'decision-1', payload, () => {
    throw new Error('replayed the mutation');
  })).toEqual(result);
  expect(reopened.receipt(actor, 'coordinator', 'decision-1')).toMatchObject({
    kind: 'plan', state: 'succeeded', result, publishedRevision: reopened.view().workspace!.goalRev,
  });
  expect(() => reopened.applyPlan(actor, 'decision-1', { decision: 'rejected' }, () => null)).toThrow(/KEY_REUSED/);
  expect(reopened.view().decisions).toEqual(['accepted']);
});

test('generic intents cannot start publication or delivery outside their durable protocols', () => {
  const { store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const intent = coordinatorIntent(store, lease, 'unsupported');
  for (const kind of ['publication', 'delivery', 'writeback'] as const) {
    expect(() => store.beginIntent({ ...intent, kind }, {})).toThrow(/write access denied/);
    expect(store.receipt(intent, intent.attemptId, intent.opKey)).toBeNull();
  }
});

test('scoped contribution settlement compares the branch input, not the unrelated Board revision', () => {
  const { store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const attempt = expertAttempt(store, lease);
  const intent: WorkspaceIntent = { ...coordinatorIntent(store, lease, 'contribution'), actorSid: attempt.sid!,
    attemptId: attempt.attemptId!, authRev: attempt.authRev, mountGeneration: attempt.generation,
    rootIdentity: attempt.rootIdentity, kind: 'contribution' };
  const payload = { paths: ['src/a'] };
  store.mutate(board => {
    board.decisions.push('Unrelated decision');
    board.groups![0].workRev++;
  }, lease);
  store.beginIntent(intent, payload);
  expect(() => store.updateContribution(intent, payload, true, board => {
    board.groups![0].head = 'next';
    return { state: 'succeeded', result: { batchId: 'missing', head: 'next' } };
  })).toThrow(/original verified journal/);
  expect(() => store.updateContribution(intent, payload, true, board => {
    if (board.groups![0].workRev !== 0) throw new Error('Selection inputs changed.');
    return { state: 'succeeded', result: { head: 'next' } };
  })).toThrow(/Selection inputs changed/);
  expect(store.receipt(intent, intent.attemptId, intent.opKey)?.state).toBe('pending');
  expect(store.view().groups![0].head).toBe('base');

  const refreshedRevision = store.view().groups![0].workRev;
  const receipt = store.updateContribution(intent, payload, true, (board, db) => {
    const group = board.groups![0];
    if (group.workRev !== refreshedRevision) throw new Error('Selection inputs changed.');
    group.head = 'next';
    persistTestSeal(board, db, intent, attempt, 'batch');
    return { state: 'succeeded', result: { batchId: 'batch', head: 'next' } };
  });
  expect(receipt).toMatchObject({ state: 'succeeded', expectedRevision: intent.expectedRevision,
    publishedRevision: store.view().workspace!.goalRev });
  expect(store.view().groups![0].head).toBe('next');
  expect(store.view().decisions).toEqual(['Unrelated decision']);
});

test('only the original owner can abort a pending contribution after its write grant changes', () => {
  const { store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const attempt = expertAttempt(store, lease);
  const intent: WorkspaceIntent = { ...coordinatorIntent(store, lease, 'contribution'), actorSid: attempt.sid!,
    attemptId: attempt.attemptId!, authRev: attempt.authRev, mountGeneration: attempt.generation,
    rootIdentity: attempt.rootIdentity, kind: 'contribution' };
  store.beginIntent(intent, { paths: ['src/a'] });
  store.mutate(board => { planExecution(board, attempt.id).active!.authRev = attempt.authRev + 1; }, lease);

  const payload = { paths: ['src/a'] };
  const publish = () => { throw new Error('A revoked write grant was used.'); };
  expect(() => store.updateContribution(intent, payload, true, publish)).toThrow(/write access denied/);
  expect(() => store.updateContribution({ ...intent, authRev: attempt.authRev + 1 }, payload, false, publish)).toThrow(/not authorized/);
  const abort = () => ({ state: 'aborted' as const, result: { reason: 'Write grant changed' } });
  expect(() => store.updateContribution({ ...intent, actorSid: 'stranger' }, payload, false, abort)).toThrow(/access denied/);
  const before = store.view().workspace!.goalRev;
  expect(store.updateContribution(intent, payload, false, abort)).toMatchObject({
    state: 'aborted', result: { reason: 'Write grant changed' },
  });
  expect(store.view().workspace!.goalRev).toBe(before);
  expect(store.view().groups![0].head).toBe('base');
});

test('a foreign process can replay a receipt but cannot issue or settle an intent under a live lease', () => {
  const { root, store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const intent = coordinatorIntent(store, lease, 'shared-key');
  const payload = { digest: 'a'.repeat(64) };
  const original = store.beginIntent(intent, payload);
  const child = Bun.spawnSync([process.execPath, '-e', `
    import { openWorkspaceStore } from ${JSON.stringify(import.meta.resolve('../src/storage/workspace-store.ts'))};
    const store = openWorkspaceStore(${JSON.stringify(root)});
    const intent = ${JSON.stringify(intent)};
    const payload = ${JSON.stringify(payload)};
    const replay = store.beginIntent(intent, payload);
    const diagnostics = [];
    for (const run of [
      () => store.beginIntent({ ...intent, opKey: 'foreign-key' }, payload),
      () => store.abortInitialization(intent, {}),
    ]) {
      try { run(); } catch (error) { diagnostics.push(error.message); }
    }
    console.log(JSON.stringify({ replay, diagnostics }));
    store.close();
  `]);
  expect({ exit: child.exitCode, stderr: child.stderr.toString() }).toEqual({ exit: 0, stderr: '' });
  expect(JSON.parse(child.stdout.toString())).toEqual({
    replay: { created: false, receipt: original.receipt },
    diagnostics: Array(2).fill('The lease belongs to a different coordinator process.'),
  });
  expect(store.receipt(intent, intent.attemptId, 'foreign-key')).toBeNull();
  expect(store.receipt(intent, intent.attemptId, intent.opKey)).toEqual(original.receipt);
  expect(store.abortInitialization(intent, { reason: 'Not executed' }).state).toBe('aborted');
});
