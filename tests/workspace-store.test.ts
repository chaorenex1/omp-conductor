import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { directoryIdentity } from '../src/baseline/baseline-git.ts';
import { analyzeProject, prepareBaseline } from '../src/baseline/baseline.ts';
import { archivedGoals } from '../src/delivery/delivery-archive.ts';
import { reconcileEpoch } from '../src/storage/epoch-recovery.ts';
import type { Assignment, Board, Ticket } from '../src/planning/model.ts';
import { processIdentity } from '../src/storage/process-identity.ts';
import { openControlDb } from '../src/storage/control-db.ts';
import { assertWorkspaceProtocol, openWorkspaceStore } from '../src/storage/workspace-store.ts';
import type { WorkspaceIntent, WorkspaceLease, WorkspaceStore } from '../src/storage/workspace-store.ts';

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

function connect(root: string) {
  const store = openWorkspaceStore(root, 'isolated');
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
  const attempt: Assignment = { id: `T${ordinal}`, member: `Developer-Write-${ordinal}`, role: 'developer', session: lease.session,
    phase, version: 1, group: `group-${ordinal}`, sid: `expert-${ordinal}`, runEpoch: lease.runEpoch, attemptId: `attempt-${ordinal}`,
    state: 'active', authRev: 2, generation: 3, rootIdentity: `view-${ordinal}` };
  const ticket: Ticket = { id: attempt.id, title: 'Write', taskSummary: 'Write', reviewSummary: 'Check', brief: 'Write src/a',
    role: attempt.role, reviewer: 'reviewer', access, criteria: [], resources: ['src/a'], depends: [],
    version: 1, failures: 0, group: attempt.group, status: 'running', active: attempt, history: [] };
  return { attempt, ticket };
}

function expertTicket(store: WorkspaceStore, lease: WorkspaceLease, access: Ticket['access'], phase: Assignment['phase'], ordinal = 1) {
  const { attempt, ticket } = ticketFixture(lease, access, phase, ordinal);
  store.mutate(board => {
    board.tickets.push(ticket);
    (board.groups ??= []).push({ groupId: attempt.group!, name: `Group ${ordinal}`, head: 'base', workRev: 0, mountGeneration: 3,
      charterRev: 1, planRev: 1, source: { branch: 'main', head: 'base' }, syncedRev: 'base',
      state: 'active', members: [], lastScheduled: 0 });
  }, lease);
  return attempt;
}

test('startup preflight creates no control state and rejects unknown and malformed state before writes', () => {
  const root = temporaryRoot();
  const file = join(root, '.omp', 'conductor', 'state.db');
  assertWorkspaceProtocol(root, 'isolated');
  expect(existsSync(join(root, '.omp'))).toBe(false);

  mkdirSync(dirname(file), { recursive: true });
  using db = new Database(file);
  db.exec('CREATE TABLE goals (id INTEGER PRIMARY KEY, format INTEGER NOT NULL, snapshot TEXT NOT NULL)');
  for (const [format, snapshot] of [[99, '{}'], [1, 'not json'], [2, '{"board":{}}']] as const) {
    db.exec('DELETE FROM goals');
    db.run('INSERT INTO goals (format,snapshot) VALUES (?,?)', [format, snapshot]);
    const before = readFileSync(file);
    expect(() => assertWorkspaceProtocol(root, 'isolated')).toThrow();
    expect(() => connect(root)).toThrow();
    expect(readFileSync(file)).toEqual(before);
    expect(existsSync(`${file}-wal`)).toBe(false);
  }
});

function insertHistoricalGoal(db: Database, goal: string, closed: boolean, workspace?: Board['workspace']) {
  const snapshot = JSON.stringify({ board: { goal, closed, paused: false, decisions: [], tickets: [], workspace } });
  db.run('INSERT INTO goals (format,snapshot) VALUES (?,?)', [workspace ? 2 : 1, snapshot]);
  return snapshot;
}

test('the shared database rejects an active legacy goal without writing to it', () => {
  const root = temporaryRoot();
  using db = openControlDb(root, () => {}).db;
  const snapshot = insertHistoricalGoal(db, 'Legacy', false);
  const diagnostic = 'Close the existing legacy goal with its original protocol first.';
  expect(() => assertWorkspaceProtocol(root, 'isolated')).toThrow(diagnostic);
  expect(() => connect(root)).toThrow(diagnostic);
  expect(db.query('SELECT format,snapshot FROM goals').all()).toEqual([{ format: 1, snapshot }]);
});

test.each(['preview', 'verification'] as const)('an unfinished %s goal cannot open as a full workflow', protocol => {
  const root = temporaryRoot();
  using db = openControlDb(root, () => {}).db;
  const snapshot = insertHistoricalGoal(db, protocol, false, { protocol: 1, mode: 'isolated',
    phase: protocol === 'verification' ? 'P1' : undefined, goalId: 'retired', runEpoch: 1, goalRev: 1,
    root, rootIdentity: directoryIdentity(root) });
  const diagnostic = 'The existing workspace goal uses a retired preview or verification protocol. Complete it with its original launcher before starting a new goal.';
  expect(() => assertWorkspaceProtocol(root, 'isolated')).toThrow(diagnostic);
  expect(() => connect(root)).toThrow(diagnostic);
  expect(db.query('SELECT format,snapshot FROM goals').all()).toEqual([{ format: 2, snapshot }]);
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
  assertWorkspaceProtocol(root, 'isolated');
  const store = connect(root);
  expect(store.view().workspace).toBeUndefined();
  store.start('Current');
  const lease = store.claimCoordinator('coordinator');
  expect(connect(root).view()).toMatchObject({ goal: 'Current', workspace: { goalId: lease.goalId, mode: 'isolated' } });
  expect(archivedGoals(root)).toEqual(archives);
});

test('a shared goal rejects the other mode and a replaced project root', () => {
  const { root } = workspace();
  expect(() => openWorkspaceStore(root, 'local')).toThrow(/mode mismatch/);
  expect(connect(root).view().goal).toBe('Workspace goal');

  for (const handle of handles) handle.close();
  handles.clear();
  const original = join(dirname(root), 'original');
  renameSync(root, original);
  mkdirSync(root);
  cpSync(join(original, '.omp'), join(root, '.omp'), { recursive: true });
  expect(() => assertWorkspaceProtocol(root, 'isolated')).toThrow(/root identity mismatch/);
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
  const revision = reopened.view().workspace!.goalRev;
  reopened.setBaseline(base, lease);
  expect(reopened.view().workspace!.goalRev).toBe(revision);
  writeFileSync(file, 'version two\n');
  expect(() => reopened.setBaseline(prepareBaseline(root), lease)).toThrow(/already fixed/);

  const gitDir = join(root, '.git');
  renameSync(gitDir, join(dirname(root), 'original-git'));
  mkdirSync(gitDir);
  expect(() => assertWorkspaceProtocol(root, 'isolated')).toThrow(/repository identity mismatch/);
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
  assertWorkspaceProtocol(root, 'isolated');
  store.assertTarget(lease);

  const redirected = join(dirname(root), 'redirected-git');
  cpSync(metadata, redirected, { recursive: true });
  writeFileSync(join(root, '.git'), 'gitdir: ../redirected-git\n');
  const actual = analyzeProject(root);
  expect(actual.repository?.gitDir).not.toBe(base.repository.gitDir);
  expect(actual.targetRef).toBe(base.targetRef);
  expect(existsSync(metadata)).toBe(true);
  assertWorkspaceProtocol(root, 'isolated');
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
  assertWorkspaceProtocol(root, 'isolated');
  expect(() => store.assertTarget(lease)).toThrow(/target branch changed/);
  expect(store.view().workspace?.targetRef).toBe(base.targetRef);
  git('symbolic-ref', 'HEAD', base.targetRef);
  assertWorkspaceProtocol(root, 'isolated');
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
  const digest = analyzeProject(root).initialization!.digest;
  const lease = store.claimCoordinator('first');
  const intent = coordinatorIntent(store, lease, 'prepare');
  expect(store.beginIntent(intent, { digest }).receipt.state).toBe('pending');
  expect(() => store.beginIntent({ ...intent, opKey: 'second-init' }, { digest })).toThrow(/pending initialization/);
  const base = prepareBaseline(root, digest);
  expect(base.initialization).toMatchObject({ plan: digest, head: base.head });
  expect(() => store.settleIntent(intent, 'succeeded', base.initialization)).toThrow(/verified baseline/);
  expect(() => store.setBaseline(base, lease)).toThrow(/receipt must be published/);
  expect(() => store.baseline()).toThrow(/not fixed/);
  expect(() => store.releaseCoordinator(lease)).toThrow(/pending Git operations/);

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
  store.settleIntent(intent, 'aborted', { reason: 'not executed' });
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

function exitedCoordinator(root: string, state: { provider?: { pid: number; identity: string }; ticket?: Ticket }): WorkspaceLease {
  const child = Bun.spawnSync([process.execPath, '-e', `
    import { openWorkspaceStore } from ${JSON.stringify(import.meta.resolve('../src/storage/workspace-store.ts'))};
    const store = openWorkspaceStore(${JSON.stringify(root)}, 'isolated');
    const lease = store.claimCoordinator('first');
    const { provider, ticket } = ${JSON.stringify(state)};
    store.mutate(board => {
      if (provider) board.workspace.provider = { state: 'starting', ...provider, instance: 'provider' };
      if (ticket) {
        const attempt = ticket.active;
        attempt.runEpoch = lease.runEpoch;
        board.workspace.head = 'base';
        board.tickets.push(ticket);
        board.groups = [{ groupId: attempt.group, name: 'Group', head: 'base', workRev: 0, mountGeneration: attempt.generation,
          charterRev: 1, planRev: 1, source: { branch: 'main', head: 'base' }, syncedRev: 'base', state: 'active', lastScheduled: 1,
          members: [{ dutyId: 'T1/work', ticketId: ticket.id, attemptId: attempt.attemptId, member: attempt.member,
            role: attempt.role, phase: attempt.phase, joinedSeq: 1 }] }];
      }
    }, lease);
    store.close();
    console.log(JSON.stringify(lease));
  `]);
  expect({ exit: child.exitCode, stderr: child.stderr.toString() }).toEqual({ exit: 0, stderr: '' });
  return JSON.parse(child.stdout.toString()) as WorkspaceLease;
}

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
  const claimant = connect(root);
  const beforeAdmission = claimant.view();
  expect(() => claimant.assertCoordinatorAdmission(prior)).toThrow(/Reconcile the previous coordinator run/);
  expect(() => claimant.claimCoordinator('second')).toThrow(/already has a coordinator/);
  expect(claimant.view()).toEqual(beforeAdmission);
  await expect(reconcileEpoch(claimant, async () => null)).resolves.toMatchObject({ state: 'rotated', runEpoch: prior.runEpoch + 1 });
  expect(claimant.view().tickets[0].active).toBeUndefined();
  expect(claimant.view().tickets[0].history[0]).toMatchObject({ attemptId: ticket.active!.attemptId, state: 'interrupted' });
});

test('receipt replay after sealing does not reacquire writes or change the published revision', () => {
  const { root, store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const attempt = expertTicket(store, lease, 'produce', 'work');
  const intent: WorkspaceIntent = { ...coordinatorIntent(store, lease, 'handoff'), actorSid: attempt.sid!,
    attemptId: attempt.attemptId!, authRev: attempt.authRev, mountGeneration: attempt.generation,
    rootIdentity: attempt.rootIdentity, kind: 'contribution' };
  expect(() => store.beginIntent({ ...intent, mountGeneration: 2 }, {})).toThrow(/write access denied/);
  expect(() => store.beginIntent({ ...intent, rootIdentity: 'wrong' }, {})).toThrow(/write access denied/);
  expect(() => store.beginIntent({ ...intent, expectedRevision: intent.expectedRevision - 1 }, {})).toThrow(/revision changed/);
  expect(store.beginIntent(intent, { z: true, a: 1 }).receipt.state).toBe('pending');
  expect(store.receipt(intent, intent.attemptId, intent.opKey)?.state).toBe('pending');

  store.mutate(board => {
    board.publicationPending = { batchId: 'batch', sourceGroup: attempt.group!, mainRev: 'base', state: 'applying' };
  }, lease);
  const terminal = store.settleContribution(intent, { handoff: 'done' }, board => {
    delete board.publicationPending;
    const assigned = board.tickets[0];
    assigned.history.push({ ...assigned.active!, state: 'sealed' });
    delete assigned.active;
    assigned.status = 'submitted';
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

test('an active inspection handoff can settle without granting contribution or publication', () => {
  const { store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const attempt = expertTicket(store, lease, 'inspect', 'review');
  const intent: WorkspaceIntent = { ...coordinatorIntent(store, lease, 'review-report'), actorSid: attempt.sid!,
    attemptId: attempt.attemptId!, authRev: attempt.authRev, mountGeneration: attempt.generation,
    rootIdentity: attempt.rootIdentity, kind: 'handoff' };
  const report = { outcome: 'blocked', reason: 'Missing inspection evidence' };
  expect(() => store.beginIntent({ ...intent, kind: 'contribution' }, report)).toThrow(/write access denied/);
  expect(() => store.beginIntent({ ...intent, kind: 'publication' }, report)).toThrow(/write access denied/);
  expect(() => store.beginIntent(intent, report)).toThrow(/handoffs atomically/);
  const publish = (board: Board) => {
    const ticket = board.tickets[0];
    ticket.history.push({ ...ticket.active!, state: 'sealed' });
    delete ticket.active;
    ticket.status = 'blocked';
    return report;
  };
  expect(() => store.applyHandoff({ ...intent, actorSid: 'other' }, report, publish)).toThrow(/access denied/);
  expect(() => store.applyHandoff({ ...intent, runEpoch: lease.runEpoch - 1 }, report, publish)).toThrow(/actor is not current/);
  expect(() => store.applyHandoff({ ...intent, mountGeneration: 2 }, report, publish)).toThrow(/write access denied/);
  expect(() => store.applyHandoff({ ...intent, rootIdentity: 'other' }, report, publish)).toThrow(/write access denied/);
  store.mutate(board => { board.tickets[0].active!.authRev = attempt.authRev! + 1; }, lease);
  expect(() => store.applyHandoff(intent, report, publish)).toThrow(/write access denied/);
  const current = { ...intent, authRev: attempt.authRev! + 1 };
  expect(() => store.applyHandoff(current, report, board => {
    publish(board);
    throw new Error('Report inputs changed.');
  })).toThrow(/Report inputs changed/);
  expect(store.view().tickets[0].status).toBe('running');
  expect(store.receipt(current, current.attemptId, current.opKey)).toBeNull();
  const receipt = store.applyHandoff(current, report, publish);
  expect(store.view().tickets[0].status).toBe('blocked');
  expect(store.applyHandoff(current, report, () => { throw new Error('replayed the report'); })).toEqual(receipt);
  expect(() => store.applyHandoff(current, { ...report, reason: 'different' }, publish)).toThrow(/KEY_REUSED/);
  expect(() => store.applyHandoff({ ...current, opKey: 'again' }, report, publish)).toThrow(/write access denied/);
});

test('handoffs from unrelated groups can both publish from the same observed revision', () => {
  const { root, store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const first = expertTicket(store, lease, 'produce', 'work');
  const second = expertTicket(store, lease, 'produce', 'work', 2);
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
    const ticket = board.tickets.find(t => t.id === attempt.id)!;
    ticket.history.push({ ...ticket.active!, state: 'interrupted' });
    delete ticket.active;
    ticket.status = 'blocked';
    ticket.reason = report.reason;
    return report;
  }));
  expect(receipts.map(receipt => receipt.publishedRevision)).toEqual([observedRevision + 1, observedRevision + 2]);
  expect(store.view().tickets.map(ticket => [ticket.status, ticket.reason])).toEqual(
    reports.map(({ report }) => ['blocked', report.reason]),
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
  for (const kind of ['publication', 'delivery'] as const) {
    expect(() => store.beginIntent({ ...intent, kind }, {})).toThrow(/write access denied/);
    expect(store.receipt(intent, intent.attemptId, intent.opKey)).toBeNull();
  }
});

test('scoped contribution settlement compares the branch input, not the unrelated Board revision', () => {
  const { store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const attempt = expertTicket(store, lease, 'produce', 'work');
  const intent: WorkspaceIntent = { ...coordinatorIntent(store, lease, 'contribution'), actorSid: attempt.sid!,
    attemptId: attempt.attemptId!, authRev: attempt.authRev, mountGeneration: attempt.generation,
    rootIdentity: attempt.rootIdentity, kind: 'contribution' };
  store.beginIntent(intent, { paths: ['src/a'] });
  store.mutate(board => {
    board.decisions.push('Unrelated decision');
    board.groups![0].workRev++;
  }, lease);
  expect(() => store.settleIntent(intent, 'succeeded', { head: 'next' })).toThrow(/protected publication protocol/);
  expect(() => store.settleContribution(intent, { head: 'next' }, board => {
    board.groups![0].head = 'next';
  })).toThrow(/durable publication plan/);
  store.mutate(board => {
    board.publicationPending = { batchId: 'batch', sourceGroup: attempt.group!, mainRev: 'base', state: 'applying' };
  }, lease);
  expect(() => store.settleContribution(intent, { head: 'next' }, board => {
    if (board.groups![0].workRev !== 0) throw new Error('Selection inputs changed.');
    board.groups![0].head = 'next';
  })).toThrow(/Selection inputs changed/);
  expect(store.receipt(intent, intent.attemptId, intent.opKey)?.state).toBe('pending');
  expect(store.view().groups![0].head).toBe('base');

  const refreshedRevision = store.view().groups![0].workRev;
  const receipt = store.settleContribution(intent, { head: 'next' }, board => {
    const group = board.groups![0];
    if (group.workRev !== refreshedRevision) throw new Error('Selection inputs changed.');
    group.head = 'next';
    delete board.publicationPending;
  });
  expect(receipt).toMatchObject({ state: 'succeeded', expectedRevision: intent.expectedRevision,
    publishedRevision: store.view().workspace!.goalRev });
  expect(store.view().groups![0].head).toBe('next');
  expect(store.view().decisions).toEqual(['Unrelated decision']);
});

test('only the original owner can abort a pending contribution after its write grant changes', () => {
  const { store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const attempt = expertTicket(store, lease, 'produce', 'work');
  const intent: WorkspaceIntent = { ...coordinatorIntent(store, lease, 'contribution'), actorSid: attempt.sid!,
    attemptId: attempt.attemptId!, authRev: attempt.authRev, mountGeneration: attempt.generation,
    rootIdentity: attempt.rootIdentity, kind: 'contribution' };
  store.beginIntent(intent, { paths: ['src/a'] });
  store.mutate(board => { board.tickets[0].active!.authRev = attempt.authRev! + 1; }, lease);

  const publish = (board: Board) => {
    board.groups![0].head = 'must not publish';
  };
  expect(() => store.settleContribution(intent, {}, publish)).toThrow(/write access denied/);
  expect(() => store.settleContribution({ ...intent, authRev: attempt.authRev! + 1 }, {}, publish)).toThrow(/write access denied/);
  expect(() => store.settleIntent(intent, 'aborted', {})).toThrow(/protected publication protocol/);
  const payload = { paths: ['src/a'] };
  const abort = () => ({ state: 'aborted' as const, result: { reason: 'Write grant changed' } });
  expect(() => store.updateContribution({ ...intent, actorSid: 'stranger' }, payload, false, abort)).toThrow(/Intent is not current/);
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
    const store = openWorkspaceStore(${JSON.stringify(root)}, 'isolated');
    const intent = ${JSON.stringify(intent)};
    const payload = ${JSON.stringify(payload)};
    const replay = store.beginIntent(intent, payload);
    const diagnostics = [];
    for (const run of [
      () => store.beginIntent({ ...intent, opKey: 'foreign-key' }, payload),
      () => store.settleIntent(intent, 'aborted', {}),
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
  expect(store.settleIntent(intent, 'aborted', { reason: 'Not executed' }).state).toBe('aborted');
});
