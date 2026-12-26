import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { analyzeProject, prepareBaseline } from '../src/baseline.ts';
import type { Assignment, Board, Ticket } from '../src/model.ts';
import { openStore } from '../src/store.ts';
import { assertWorkspaceProtocol, openWorkspaceStore } from '../src/workspace-store.ts';
import type { WorkspaceIntent, WorkspaceLease, WorkspaceStore } from '../src/workspace-store.ts';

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
    opKey, expectedRevision: store.view().workspace!.goalRev, kind: 'publication' };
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
    expect(() => openStore(root)).toThrow();
    expect(readFileSync(file)).toEqual(before);
    expect(existsSync(`${file}-wal`)).toBe(false);
  }
});

test('the shared database rejects an active legacy goal without writing to it', () => {
  const root = temporaryRoot();
  const legacy = openStore(root);
  try {
    legacy.start('Legacy');
    expect(() => connect(root)).toThrow(/legacy goal/);
    expect(legacy.view().goal).toBe('Legacy');
  } finally {
    legacy.close();
  }
});

test('a shared goal rejects the other protocol, the other mode, and a replaced project root', () => {
  const { root, store } = workspace();
  expect(() => openStore(root)).toThrow(/格式/);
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

test('startup and dispatch resolve the current Git file instead of trusting the old metadata directory', () => {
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
  expect(() => assertWorkspaceProtocol(root, 'isolated')).toThrow(/repository mapping changed/);
  expect(() => store.assertTarget(lease)).toThrow(/repository mapping changed/);
});

test('startup and dispatch reject a changed symbolic branch even at the same commit', () => {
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
  expect(() => assertWorkspaceProtocol(root, 'isolated')).toThrow(/target branch changed/);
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
  const intent: WorkspaceIntent = { ...coordinatorIntent(store, lease, 'prepare'), kind: 'initialization' };
  expect(store.beginIntent(intent, { digest }).receipt.state).toBe('pending');
  expect(() => store.beginIntent({ ...intent, opKey: 'second-init' }, { digest })).toThrow(/pending initialization/);
  const base = prepareBaseline(root, digest);
  expect(base.initialization).toMatchObject({ plan: digest, head: base.head });
  expect(() => store.settleIntent(intent, 'succeeded', base.initialization)).toThrow(/verified baseline/);
  expect(() => store.setBaseline(base, lease)).toThrow(/receipt must be published/);
  expect(() => store.baseline()).toThrow(/not fixed/);
  store.releaseCoordinator(lease);

  const successor = store.claimCoordinator('second');
  const actor = { goalId: successor.goalId, runEpoch: successor.runEpoch, actorSid: successor.session };
  const pending = store.pendingInitialization(actor)!;
  expect(pending).toMatchObject({ opKey: intent.opKey, state: 'pending', runEpoch: lease.runEpoch });
  expect(() => store.pendingInitialization({ ...actor, actorSid: 'stranger' })).toThrow(/current coordinator/);
  expect(() => store.setBaseline(base, lease, pending)).toThrow(/lease is not current/);
  expect(() => store.setBaseline({ ...base, initialization: undefined }, successor, pending)).toThrow(/proof does not match/);
  expect(() => store.baseline()).toThrow(/not fixed/);
  expect(store.pendingInitialization(actor)?.state).toBe('pending');

  store.setBaseline(base, successor, pending);
  const reopened = connect(root);
  expect(reopened.pendingInitialization(actor)).toBeNull();
  expect(reopened.baseline()).toEqual(base);
  expect(reopened.receipt(actor, intent.attemptId, intent.opKey)).toMatchObject({
    state: 'succeeded', result: base.initialization, runEpoch: lease.runEpoch,
    publishedRevision: reopened.view().workspace!.goalRev,
  });
  const revision = reopened.view().workspace!.goalRev;
  reopened.setBaseline(base, successor, pending);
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
  expect(() => staleHandle.assertCoordinatorAdmission(lease)).toThrow(/previous coordinator may still be active/);
  expect(() => staleHandle.claimCoordinator('second')).toThrow(/already has a coordinator/);
  expect(() => staleHandle.takeoverCoordinator('second', lease)).toThrow(/may still be active/);
  const intent = coordinatorIntent(store, lease, 'prior');
  expect(store.beginIntent(intent, { plan: 'first' }).created).toBe(true);
  store.settleIntent(intent, 'aborted', { reason: 'not executed' });
  store.mutate(board => { board.workspace!.provider = { state: 'starting' }; }, lease);
  expect(() => store.releaseCoordinator(lease)).toThrow(/provider shutdown/);
  store.mutate(board => { delete board.workspace!.provider; }, lease);
  store.releaseCoordinator(lease);
  expect(() => staleHandle.mutate(board => { board.paused = true; })).toThrow(/released/);

  const successor = store.claimCoordinator('second');
  expect(successor.runEpoch).toBe(lease.runEpoch + 1);
  expect(() => staleHandle.mutate(board => { board.paused = true; })).toThrow(/run epoch changed/);
  expect(() => store.beginIntent(intent, { plan: 'first' })).toThrow(/actor is not current/);
  expect(() => store.receipt(intent, 'coordinator', 'prior')).toThrow(/actor is not current/);
  expect(store.receipt({ ...successor, actorSid: successor.session }, 'coordinator', 'prior')).toMatchObject({
    state: 'aborted', runEpoch: lease.runEpoch, result: { reason: 'not executed' },
  });
  expect(store.view().paused).toBe(false);
});

function exitedCoordinator(root: string, state: { providerPid?: number; ticket?: Ticket }): WorkspaceLease {
  const child = Bun.spawnSync([process.execPath, '-e', `
    import { openWorkspaceStore } from ${JSON.stringify(import.meta.resolve('../src/workspace-store.ts'))};
    const store = openWorkspaceStore(${JSON.stringify(root)}, 'isolated');
    const lease = store.claimCoordinator('first');
    const { providerPid, ticket } = ${JSON.stringify(state)};
    store.mutate(board => {
      if (providerPid) board.workspace.provider = { state: 'mounted', pid: providerPid, instance: 'provider' };
      if (ticket) {
        ticket.active.runEpoch = lease.runEpoch;
        board.tickets.push(ticket);
      }
    }, lease);
    store.close();
    console.log(JSON.stringify(lease));
  `]);
  expect({ exit: child.exitCode, stderr: child.stderr.toString() }).toEqual({ exit: 0, stderr: '' });
  return JSON.parse(child.stdout.toString()) as WorkspaceLease;
}

test('admission and takeover refuse a live provider after its coordinator has exited', () => {
  const { root } = workspace();
  const prior = exitedCoordinator(root, { providerPid: process.pid });
  const store = connect(root);
  expect(() => store.assertCoordinatorAdmission(prior)).toThrow(/provider may still be active/);
  expect(() => store.takeoverCoordinator('second', prior)).toThrow(/provider may still be active/);
  expect(store.view().workspace?.runEpoch).toBe(prior.runEpoch);
});

test('pre-spawn coordinator admission refuses unresolved active attempts without altering them', () => {
  const { root, store } = workspace();
  const priorState = store.view().workspace!;
  const { ticket } = ticketFixture({ ...priorState, session: 'first' }, 'produce', 'work');
  const prior = exitedCoordinator(root, { ticket });
  const beforeAdmission = store.view();
  expect(() => store.assertCoordinatorAdmission(prior)).toThrow('Resolve active attempts before claiming a new run.');
  expect(store.view()).toEqual(beforeAdmission);
  const claimant = connect(root);
  expect(() => claimant.takeoverCoordinator('second', prior)).toThrow('Resolve active attempts before claiming a new run.');
  expect(claimant.view()).toEqual(beforeAdmission);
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

  const terminal = store.settleIntent(intent, 'succeeded', { handoff: 'done' }, board => {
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

test('a losing publication cannot overwrite another receipt’s successful compare-and-swap', () => {
  const { root, store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const rival = connect(root);
  const first = coordinatorIntent(store, lease, 'first');
  const second = coordinatorIntent(rival, lease, 'second');
  store.beginIntent(first, { action: 'first' });
  rival.beginIntent(second, { action: 'second' });
  store.settleIntent(first, 'succeeded', { done: true }, board => { board.decisions.push('first result'); });
  expect(() => rival.settleIntent(second, 'succeeded', { done: true }, board => {
    board.decisions.push('must not run');
  })).toThrow(/revision changed/);
  expect(rival.receipt(second, 'coordinator', 'second')?.state).toBe('pending');
  expect(rival.view().decisions).toEqual(['first result']);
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
  expect(() => store.settleIntent(intent, 'succeeded', { head: 'next' })).toThrow(/revision changed/);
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
  expect(() => store.settleIntent({ ...intent, actorSid: 'stranger' }, 'aborted', {})).toThrow(/Intent is not current/);
  const before = store.view().workspace!.goalRev;
  expect(store.settleIntent(intent, 'aborted', { reason: 'Write grant changed' })).toMatchObject({
    state: 'aborted', result: { reason: 'Write grant changed' },
  });
  expect(store.view().workspace!.goalRev).toBe(before);
  expect(store.view().groups![0].head).toBe('base');
});

test('concurrent callers of one key register one intent and publish one atomic revision', async () => {
  const { root, store } = workspace();
  const lease = store.claimCoordinator('coordinator');
  const intent = coordinatorIntent(store, lease, 'shared-key');
  const source = `
    import { openWorkspaceStore } from ${JSON.stringify(import.meta.resolve('../src/workspace-store.ts'))};
    const store = openWorkspaceStore(${JSON.stringify(root)}, 'isolated');
    const intent = ${JSON.stringify(intent)};
    console.log('ready');
    await Bun.stdin.text();
    try {
      const { created } = store.beginIntent(intent, { scope: ['src/a'] });
      const receipt = store.settleIntent(intent, 'succeeded', { head: 'one' }, board => {
        board.decisions.push('published once');
      });
      console.log(JSON.stringify({ created, receipt }));
    } finally { store.close(); }
  `;
  const children = [0, 1].map(() => Bun.spawn([process.execPath, '-e', source], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  }));
  const readers = children.map(child => child.stdout.getReader());
  try {
    await Promise.all(readers.map(async reader => {
      const ready = await reader.read();
      expect(new TextDecoder().decode(ready.value)).toBe('ready\n');
    }));
    for (const child of children) child.stdin.end();
    const results = await Promise.all(children.map(async (child, index) => {
      const decoder = new TextDecoder();
      let stdout = '';
      for (;;) {
        const part = await readers[index].read();
        if (part.done) break;
        stdout += decoder.decode(part.value, { stream: true });
      }
      const [stderr, exit] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' });
      return JSON.parse(stdout + decoder.decode());
    }));
    expect(results.map(result => result.created).sort()).toEqual([false, true]);
    expect(results[0].receipt).toEqual(results[1].receipt);
    expect(store.view().decisions).toEqual(['published once']);
    expect(store.view().workspace!.goalRev).toBe(intent.expectedRevision + 1);
  } finally {
    for (const reader of readers) reader.releaseLock();
    for (const child of children) child.kill();
    await Promise.all(children.map(child => child.exited));
  }
});
