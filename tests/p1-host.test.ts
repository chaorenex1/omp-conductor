import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zod from '@oh-my-pi/omptype/zod';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { getBundledAgent } from '@oh-my-pi/pi-coding-agent/task/agents';
import type { ExecutorOptions } from '@oh-my-pi/pi-coding-agent/task/executor';
import type { SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';
import registerSharedHost from '../src/host/extension.ts';
import { identifyNativeTask, nativeDispatchName, prepareNativeTaskJob, routeSubprocess, stageNativeTaskItems } from '../src/host/route.ts';
import { listTeams, openNamedTeam, openWorkspaceStore, teamNameOf } from '../src/storage/workspace-store.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { directoryIdentity, git } from '../src/baseline/baseline-git.ts';
import { bindAttempt, startAttempt } from '../src/planning/plan.ts';
import { registerHandoff, SharedExpert } from '../src/tools/expert.ts';
import type { Workspace } from '../src/workspace/workspace.ts';
import { beginExecution } from './execution-fixture.ts';
import { rejectedOperation } from './p2-recovery-fixture.ts';

function host(root: string, sid: string, agent: ExtensionContext['agent'], tools: string[], manager?: ExtensionContext['sessionManager']) {
  type Handler = (event: never, ctx: ExtensionContext) => unknown;
  const events = new Map<string, Handler[]>();
  const commands = new Map<string, { handler(args: string, ctx: ExtensionContext): Promise<void> }>();
  const registered = new Map<string, { name: string; execute(...args: unknown[]): Promise<{ details?: unknown }> }>();
  const pi = { zod, sendMessage() {}, getActiveTools: () => tools, setActiveTools: (active: string[]) => { tools = active; },
    registerTool: (tool: { name: string; execute(...args: unknown[]): Promise<{ details?: unknown }> }) => registered.set(tool.name, tool),
    registerCommand: (name: string, command: { handler(args: string, ctx: ExtensionContext): Promise<void> }) => commands.set(name, command),
    on(name: string, fn: Handler) {
      const handlers = events.get(name);
      if (handlers) handlers.push(fn);
      else events.set(name, [fn]);
    },
  } as unknown as ExtensionAPI;
  const ctx = { cwd: root, agent, sessionManager: manager ?? { getSessionId: () => sid },
    ui: { setStatus() {}, notify() {} }, getAsyncJobSnapshot: () => null,
  } as unknown as ExtensionContext;
  registerSharedHost(pi);
  return { ctx, pi, active: () => tools, setSessionId: (next: string) => { sid = next; },
    async event(name: string, event: object = {}, context = ctx) {
      const handlers = events.get(name);
      if (!handlers) return;
      if (name === 'session_shutdown') {
        await Promise.all(handlers.map(async handler => handler(event as never, context)));
        return;
      }
      let result: unknown;
      for (const handler of handlers) {
        const value = await handler(event as never, context);
        if (value !== undefined) result = value;
      }
      return result;
    },
    execute: async (name: string, args: unknown, call = 'test-call') => registered.get(name)!.execute(call, args, undefined, undefined, ctx),
    command: (name: string, args: string) => commands.get(name)!.handler(args, ctx) };
}

async function project(run: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'conductor-host-'));
  const original = process.env.OMP_CONDUCTOR_ROOT;
  process.env.OMP_CONDUCTOR_ROOT = root;
  try { await run(root); }
  finally {
    if (original === undefined) delete process.env.OMP_CONDUCTOR_ROOT;
    else process.env.OMP_CONDUCTOR_ROOT = original;
    await rm(root, { recursive: true, force: true });
  }
}

function commitInput(root: string, file: string, content: string) {
  git(root, ['init', '-qb', 'main', '--template=']).check();
  writeFileSync(join(root, file), content);
  git(root, ['add', '--force', '--', file]).check();
  git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=.git/empty-hooks', 'commit', '-qm', 'Initial']).check();
}

interface ChildTools {
  execute(name: string, args: unknown, call?: string): Promise<{ details?: unknown }>;
}

function dispatch(root: string, main: ExtensionContext, items: { task: string; name?: string }[],
  enter: (ctx: ExtensionContext, index: number, child: ChildTools) => Promise<void>,
  { context, nativeSuffix = '', terminalBarrier }: { context?: string; nativeSuffix?: string; terminalBarrier?: Promise<void> } = {}) {
  const agent = getBundledAgent('task')!;
  const callId = crypto.randomUUID();
  const sid = main.sessionManager.getSessionId();
  stageNativeTaskItems(sid, callId, items, items.map(() => ({ agent })), item => item.task!, undefined, undefined, context);
  return items.map((item, index) => {
    const member = `${main.agent.id}.${nativeDispatchName(sid, item.name ?? 'Generated')}${index === 0 ? nativeSuffix : ''}`;
    const options = { id: member, cwd: root, parentAgentId: main.agent.id, parentToolCallId: callId, index, agent,
      taskDepth: main.agent.depth, task: item.task } as ExecutorOptions;
    identifyNativeTask(options, { session: { sessionManager: main.sessionManager }, invocationKind: 'task',
      assignment: item.task }, { agent }, item);
    return routeSubprocess(async ({ cwd, onCleanupDeferred }) => {
      const child = host(cwd, crypto.randomUUID(), { id: member, kind: 'sub', depth: main.agent.depth + 1, parentId: main.agent.id, name: agent.name },
        ['task', 'read', 'write', 'bash', 'eval', 'lsp', 'ast_edit']);
      await child.event('session_start');
      if (terminalBarrier) onCleanupDeferred?.(terminalBarrier);
      try { await enter(child.ctx, index, child); }
      finally { await child.event('session_shutdown'); }
      return { id: member, exitCode: 0 } as SingleResult;
    }, options);
  });
}

const mainActor = { id: 'Main', kind: 'main', depth: 0, name: 'Main' } as const;

test('report handoff replays after release without consulting the retired native mount', () => project(async root => {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
  git('init', '-q');
  writeFileSync(join(root, 'source.txt'), 'real input');
  git('add', 'source.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Initial');
  const store = openWorkspaceStore(root);
  try {
    store.start('Explain the source');
    const lease = store.claimCoordinator('lead');
    store.setBaseline(prepareBaseline(root), lease);
    const rootIdentity = directoryIdentity(root);
    const attempt = store.mutate(board =>
      bindAttempt(board, startAttempt(board, beginExecution(board, { name: 'Reader', parentSid: lease.session }), root, rootIdentity), 'reader'), lease);
    const actor = { id: attempt.member, kind: 'sub', depth: 2, parentId: 'main.Coordinator', name: attempt.role } as const;
    const fixture = host(root, 'reader', actor, []);
    const unavailable = async () => { throw new Error('No provider is needed for a report or its replay.'); };
    const workspace: Workspace = { openView: unavailable, status: unavailable, inspect: unavailable, checkpoint: unavailable,
      capture: unavailable, snapshot: unavailable, close: unavailable };
    const expert = new SharedExpert(store, workspace, attempt, fixture.ctx, rootIdentity);
    registerHandoff(fixture.pi, () => expert);
    const request = { outcome: 'submit', kind: 'report', summary: 'Source investigation only', opKey: 'report' };
    const result = await fixture.execute('handoff', request);
    expect(result.details).toMatchObject({ state: 'succeeded', disposition: 'report', paths: [] });
    store.releaseCoordinator(lease);
    expect(await fixture.execute('handoff', request)).toEqual(result);
    await expect(fixture.execute('handoff', { ...request, summary: 'Different input' })).rejects.toThrow('KEY_REUSED');
    await expect(fixture.execute('handoff', { ...request, opKey: 'new' })).rejects.toThrow(/closed/i);
    await expect(fixture.execute('handoff', { ...request, kind: undefined })).rejects.toThrow();
    expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('real input');
  } finally { store.close(); }
}));

test('Main retains host tools and explicit feedback only affects the selected team', () => project(async root => {
  const main = host(root, 'active-main', mainActor, ['task', 'read', 'write', 'bash', 'eval', 'lsp', 'ast_edit']);
  await main.event('session_start');
  const left = openNamedTeam(root, 'Build', 'First team', 'Original project');
  const right = openNamedTeam(root, 'build', 'Second team', 'Original project');
  try {
    const systemPrompt = Object.freeze(['Native base', 'User instructions with {{delivery}}']);
    for (const base of [systemPrompt, ['Reloaded base', 'Project instructions']]) {
      expect(await main.event('before_agent_start', { systemPrompt: base })).toEqual({
        systemPrompt: [...base, expect.stringContaining('# Conductor · Main')],
      });
    }
    const a = left.claimCoordinator('left', board => { board.hostMainSid = 'active-main'; });
    const b = right.claimCoordinator('right', board => { board.hostMainSid = 'different-main'; });
    expect(main.active()).toEqual(expect.arrayContaining(['task', 'read', 'write', 'bash', 'eval', 'lsp', 'ast_edit', 'board', 'reconcile']));
    expect(main.active()).not.toContain('supervise');
    expect(main.active()).not.toContain('team_broadcast');
    await expect(main.execute('reconcile', {})).rejects.toThrow();
    for (const [teamName, teamId] of [['Build', a.goalId], ['build', b.goalId]] as const) {
      expect((await main.execute('board', { teamName })).details).toMatchObject({ teamId, teamName });
      expect((await main.execute('board', { action: 'directory', teamName })).details).toMatchObject({ teams: [{ teamName, teamId }] });
      expect((await main.execute('board_query', { action: 'recovery', teamName })).details).toMatchObject({ goalId: teamId, teamName });
      expect((await main.execute('reconcile', { teamName })).details).toMatchObject({
        teamName, teamId, state: 'blocked', code: 'RECOVERY_REQUIRED', recovery: { state: 'owner_active' },
      });
    }
    await expect(main.execute('reconcile', { teamId: a.goalId })).rejects.toThrow();
    await expect(main.execute('board', { teamName: 'BUILD' })).rejects.toThrow(/No team named/);
    await expect(main.command('feedback', `${a.goalId} stop`)).rejects.toThrow(/No team named/);
    expect(left.view().workspace?.coordinator?.session).toBe('left');
    expect(right.view().workspace?.coordinator?.session).toBe('right');
    await main.command('feedback', 'Build stop Stop this team');
    await expect(main.command('feedback', 'build pause Do not change this team')).rejects.toThrow(/current Main/);
    expect(left.view().control?.mode).toBe('stopping');
    expect(left.view().control?.feedback.map(row => row.text)).toEqual(['Stop this team']);
    expect(right.view().paused).toBe(false);
    expect(main.ctx.cwd).toBe(root);
  } finally { left.close(); right.close(); await main.event('session_shutdown'); }
}));

test('Main rebinds commands and native launches only on its own session transitions', () => project(async root => {
  const main = host(root, 'original', mainActor, ['task']);
  await main.event('session_start');
  const store = openNamedTeam(root, 'Previous', 'Previous team', 'Previous goal');
  try {
    store.claimCoordinator('lead', board => { board.hostMainSid = 'original'; });
    const feedback = 'Previous pause Please pause';
    await main.event('input', { source: 'interactive', text: 'Previous goal' });
    const stale = { name: 'Previous', task: 'Old assignment' };
    stageNativeTaskItems('original', 'old-call', [stale], [{ agent: getBundledAgent('task')! }], item => item.task!);

    main.setSessionId('next');
    await expect(main.execute('board', {})).rejects.toThrow(/not authorized/);
    for (const context of [
      { ...main.ctx, cwd: join(root, 'elsewhere') },
      { ...main.ctx, agent: { ...mainActor, id: 'Other' } },
      { ...main.ctx, sessionManager: { ...main.ctx.sessionManager } },
    ]) {
      await expect(main.event('session_switch', { reason: 'new' }, context)).rejects.toThrow(/not authorized/);
    }
    await main.event('session_switch', { reason: 'new' });
    expect(() => prepareNativeTaskJob(stale, 'Main.Previous')).toThrow(/current unused task/);
    await expect(main.command('feedback', feedback)).rejects.toThrow(/current Main/);
    await main.event('input', { source: 'interactive', text: 'Next goal' });
    await main.event('session_switch', { reason: 'resume' });
    const [launch] = dispatch(root, main.ctx, [{ name: 'NewTeam', task: 'New assignment' }], async () => {
      throw new Error('A project without Git must not admit a coordinator.');
    });
    expect((await rejectedOperation(launch!)).message).toMatch(/Git|baseline/i);
    expect(listTeams(root).find(board => board.workspace?.teamName === 'NewTeam')).toMatchObject({
      hostMainSid: 'next', goal: 'New assignment',
    });
    expect((await main.execute('board', { teamName: 'NewTeam' })).details).toMatchObject({
      projectGoal: 'New assignment', teamTask: 'New assignment',
    });

    main.setSessionId('original');
    await main.event('session_switch', { reason: 'resume' });
    await main.command('feedback', feedback);
    expect(store.view().paused).toBe(true);
    main.setSessionId('branch');
    await main.event('session_branch', { reason: 'fork' });
    await expect(main.command('feedback', feedback)).rejects.toThrow(/current Main/);
    expect((await main.execute('board', {})).details).toMatchObject({ state: 'project' });
  } finally { store.close(); await main.event('session_shutdown'); }
}));

test('an unmanaged native child retains its host tools without gaining project authority', () => project(async root => {
  const child = host(root, 'unmanaged', { id: 'Main.Native', kind: 'sub', depth: 1, parentId: 'Main', name: 'task' },
    ['read', 'write', 'bash', 'eval', 'lsp', 'ast_edit']);
  await child.event('session_start');
  expect(await child.event('before_agent_start', { systemPrompt: ['Native child'] })).toBeUndefined();
  expect(child.active()).toEqual(['read', 'write', 'bash', 'eval', 'lsp', 'ast_edit']);
  expect(existsSync(join(root, '.omp', 'conductor', 'state.db'))).toBe(false);
  await child.event('session_shutdown');
}));

test('Main records each failed batch item independently with the shared native context, not session input', () => project(async root => {
  const main = host(root, 'main-without-git', mainActor, ['task']);
  await main.event('session_start');
  expect(existsSync(join(root, '.omp', 'conductor'))).toBeFalse();
  try {
    await main.event('input', { source: 'interactive', text: 'Report only.' });
    await main.event('input', { source: 'interactive', text: 'Unrelated last message.' });
    const never = async () => { throw new Error('Missing Git must prevent entry.'); };
    const items = [{ name: 'InvestigateTeam', task: '  Investigate A  ' }, { name: 'ImplementTeam', task: 'Implement B' }];
    const context = '  Coordinate the two changes.  ';
    const failures = await Promise.all(dispatch(root, main.ctx, items, never, { context }).map(rejectedOperation));
    for (const failure of failures) expect(failure.message).toMatch(/Git|baseline/i);
    const teams = listTeams(root);
    expect(teams).toHaveLength(2);
    for (const [itemIndex, item] of items.entries()) {
      const team = teams.find(row => row.workspace?.teamName === item.name);
      expect(team).toMatchObject({ goal: item.task, projectGoal: context, workspace: { coordinatorLaunch: {
        itemIndex, phase: 'settled', settledAt: expect.any(Number), failure: expect.stringMatching(/Git|baseline/i),
      } } });
      expect(team!.workspace?.coordinator).toBeUndefined();
      expect(team!.workspace?.provider).toBeUndefined();
    }
    expect(existsSync(join(root, '.git'))).toBe(false);
  } finally { await main.event('session_shutdown'); }
}));

test('unnamed launches never reopen a retained team even if the native member name repeats', () => project(async root => {
  const main = host(root, 'unnamed-main', mainActor, ['task']);
  const never = async () => { throw new Error('Missing Git must prevent entry.'); };
  await main.event('session_start');
  try {
    await main.event('input', { source: 'interactive', text: 'Report only.' });
    const retained = openNamedTeam(root, 'GeneratedTeam', 'Original assignment', 'Original context');
    const original = retained.view();
    retained.close();
    const duplicate = dispatch(root, main.ctx, [{ task: 'Unrelated launch' }], never)[0]!;
    expect((await rejectedOperation(duplicate)).message).toMatch(/retained workspace/);
    for (const [index, task] of ['First unnamed assignment', 'Second unnamed assignment'].entries()) {
      const [run] = dispatch(root, main.ctx, [{ task }], never, { context: '  \n ', nativeSuffix: `-${index + 2}` });
      expect((await rejectedOperation(run!)).message).toMatch(/Git|baseline/i);
      const teamName = listTeams(root).find(team => team.goal === task)?.workspace?.teamName;
      expect(teamName).toBe(`GeneratedTeam-${index + 2}`);
      expect((await main.execute('board', { teamName })).details).toMatchObject({ projectGoal: task, teamTask: task });
    }
    const teams = listTeams(root);
    expect(new Set(teams.map(team => team.workspace?.teamName)).size).toBe(3);
    expect(teams.find(team => team.workspace?.teamName === 'GeneratedTeam')).toEqual(original);
  } finally { await main.event('session_shutdown'); }
}));

test('only a successful lease claim can change the visible team name and dispatch', () => project(async root => {
  const main = host(root, 'named-main', mainActor, ['task']);
  const neverEnter = async () => { throw new Error('A team without the initial Git baseline may not enter.'); };
  const task = { name: 'InvestigateTeam', task: 'Original team assignment' };
  await main.event('session_start');
  try {
    const [first] = dispatch(root, main.ctx, [task], neverEnter, { context: 'Original project' });
    expect((await rejectedOperation(first!)).message).toMatch(/Git|baseline/i);
    const original = listTeams(root)[0]!.workspace!;
    const existing = openWorkspaceStore(root, original.goalId);
    try {
      const retained = existing.claimCoordinator('live-elsewhere');
      const duplicate = dispatch(root, main.ctx, [{ ...task, task: 'Busy dispatch' }], neverEnter, { nativeSuffix: '-2' })[0]!;
      expect((await rejectedOperation(duplicate)).message).toMatch(/coordinator|owner|reconcile/i);
      expect(existing.view().workspace?.coordinator?.session).toBe(retained.session);
      expect(existing.view()).toMatchObject({ goal: task.task, projectGoal: 'Original project' });
      expect(listTeams(root)).toHaveLength(1);
      existing.releaseCoordinator(retained);
    } finally { existing.close(); }

    const resumed = dispatch(root, main.ctx, [{ ...task, task: 'Replacement assignment' }],
      neverEnter, { nativeSuffix: '-3', context: 'Replacement context' })[0]!;
    expect((await rejectedOperation(resumed)).message).toMatch(/Git|baseline/i);
    const boards = listTeams(root);
    expect(boards).toHaveLength(1);
    expect(boards[0]).toMatchObject({ goal: 'Replacement assignment', projectGoal: 'Replacement context', workspace: {
      goalId: original.goalId, coordinatorLaunch: { member: 'Main.InvestigateTeam-3' },
    } });
    expect(boards[0]!.workspace!.runEpoch).toBeGreaterThan(original.runEpoch);
    const other = dispatch(root, main.ctx, [{ name: 'InvestigateOtherTeam', task: 'A separate team' }], neverEnter)[0]!;
    expect((await rejectedOperation(other)).message).toMatch(/Git|baseline/i);
    expect(listTeams(root)).toHaveLength(2);
    expect((await main.execute('board', { teamName: 'InvestigateOtherTeam' })).details).toMatchObject({
      teamName: 'InvestigateOtherTeam', goal: 'A separate team', projectGoal: 'A separate team',
    });
    await expect(main.execute('board', { teamName: task.name })).rejects.toThrow(/No team named/);
    expect((await main.execute('board', { teamName: 'InvestigateTeam-3' })).details).toMatchObject({
      teamId: original.goalId, goal: 'Replacement assignment', projectGoal: 'Replacement context',
    });
    const retry = dispatch(root, main.ctx, [{ name: 'InvestigateTeam-3', task: 'Retry with no brief' }],
      neverEnter, { nativeSuffix: '-2', context: ' \n' })[0]!;
    expect((await rejectedOperation(retry)).message).toMatch(/Git|baseline/i);
    expect((await main.execute('board', { teamName: 'InvestigateTeam-3-2' })).details).toMatchObject({
      teamId: original.goalId, goal: 'Retry with no brief', projectGoal: 'Retry with no brief',
    });
  } finally { await main.event('session_shutdown'); }
}));

const native = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1');

native('only the original Main can retry a busy terminal mount and resume the same saved team', () => project(async root => {
  commitInput(root, 'source.txt', 'unchanged');
  const main = host(root, 'original-main', mainActor, ['task']);
  const other = host(root, 'other-main', mainActor, ['task']);
  const task = { name: 'busy-lead', task: 'Preserve the draft across cleanup' };
  const handles: number[] = [];
  const busy = Promise.withResolvers<string>();
  const terminal = Promise.withResolvers<void>();
  main.ctx.ui.notify = (message, kind) => { if (kind === 'warning') busy.resolve(message); };
  await main.event('session_start');
  await other.event('session_start');
  try {
    const [run] = dispatch(root, main.ctx, [task], async ctx => {
      writeFileSync(join(ctx.cwd, 'draft.txt'), 'pending');
      for (let i = 0; i < 21; i++) handles.push(openSync(join(ctx.cwd, 'source.txt'), 'r'));
    }, { terminalBarrier: terminal.promise });
    expect((await rejectedOperation(run!)).message).toMatch(/open handles|active mappings/i);
    const teamId = listTeams(root)[0]!.workspace!.goalId;
    const teamName = 'BusyLeadTeam';
    expect((await main.execute('reconcile', { teamName })).details).toMatchObject({ state: 'blocked', code: 'RECOVERY_REQUIRED' });
    terminal.resolve();
    const warning = await busy.promise;
    expect(warning).toContain(`Team ${teamName}`);
    expect(warning).not.toContain(teamId);
    expect(warning).toContain('VIEWS_BUSY');
    expect(warning).toContain('source.txt');
    expect(warning).toContain(`/reconcile recover ${teamName}`);
    const original = listTeams(root)[0]!.workspace!;
    expect(original.coordinatorLaunch?.phase).toBe('cleaning');
    expect((await main.execute('reconcile', { teamName })).details).toMatchObject({
      state: 'blocked', code: 'VIEWS_BUSY', recovery: { state: 'owner_active' },
    });
    expect((await other.execute('reconcile', { teamName })).details).toMatchObject({ state: 'blocked' });
    expect(listTeams(root)[0]!.workspace?.provider).toEqual(original.provider);
    for (const fd of handles.splice(0)) closeSync(fd);
    const releases = await Promise.all([main.execute('reconcile', { teamName }), main.execute('reconcile', { teamName })]);
    for (const result of releases) expect(result.details).toMatchObject({ state: 'released', recovery: { state: 'ready_to_resume' } });
    const after = listTeams(root)[0]!.workspace!;
    expect(after.provider).toBeUndefined();
    expect(after.coordinator).toBeUndefined();
    expect(after.coordinatorLaunch?.phase).toBe('settled');
    expect((await main.execute('reconcile', { teamName })).details).toMatchObject({ state: 'not_needed' });
    await dispatch(root, main.ctx, [task], async ctx => {
      expect(readFileSync(join(ctx.cwd, 'draft.txt'), 'utf8')).toBe('pending');
    }, { nativeSuffix: '-2' })[0]!;
    expect(listTeams(root)).toMatchObject([{ workspace: { goalId: teamId } }]);
    expect(listTeams(root).map(teamNameOf)).toEqual(['BusyLeadTeam-2']);
    expect(existsSync(join(root, 'draft.txt'))).toBeFalse();
  } finally {
    terminal.resolve();
    for (const fd of handles) closeSync(fd);
    await other.event('session_shutdown');
    await main.event('session_shutdown');
  }
}), 15_000);

for (const mode of ['r', 'r+']) native(`last ${mode} handle release automatically unmounts without a command or Main exit`, () => project(async root => {
  commitInput(root, 'reader.txt', 'source');
  const main = host(root, 'idle-main', mainActor, ['task']);
  const task = { name: 'AutoReleaseTeam', task: 'Leave a recoverable draft' };
  const handles: number[] = [];
  const blocked = Promise.withResolvers<string>();
  const released = Promise.withResolvers<string>();
  main.ctx.ui.notify = (message, kind) => {
    if (kind === 'warning') blocked.resolve(message);
    if (kind === 'info' && message.includes(task.name)) released.resolve(message);
  };
  await main.event('session_start');
  try {
    const [run] = dispatch(root, main.ctx, [task], async ctx => {
      writeFileSync(join(ctx.cwd, 'draft.txt'), 'saved');
      for (let i = 0; i < 6; ++i) handles.push(openSync(join(ctx.cwd, 'reader.txt'), mode));
    });
    expect((await rejectedOperation(run!)).message).toMatch(/open handles|active mappings|writable handles/i);
    expect(await blocked.promise).toContain('reader.txt');
    const original = listTeams(root)[0]!.workspace!;
    for (const fd of handles.splice(1)) closeSync(fd);
    expect(readFileSync(join(original.coordinatorLaunch!.cwd!, 'reader.txt'), 'utf8')).toBe('source');
    expect(listTeams(root)[0]!.workspace?.provider).toEqual(original.provider);
    if (mode === 'r+') writeSync(handles[0]!, 'latest');
    closeSync(handles.pop()!);
    expect(await released.promise).not.toContain(original.goalId);
    const after = listTeams(root)[0]!.workspace!;
    expect(after.coordinatorLaunch?.phase).toBe('settled');
    expect(after.provider).toBeUndefined();
    expect(after.coordinator).toBeUndefined();
    expect(original.provider?.state).toBe('mounted');
    expect(existsSync(original.coordinatorLaunch!.cwd!)).toBeFalse();
    await dispatch(root, main.ctx, [task], async ctx => {
      expect(readFileSync(join(ctx.cwd, 'draft.txt'), 'utf8')).toBe('saved');
      expect(readFileSync(join(ctx.cwd, 'reader.txt'), 'utf8')).toBe(mode === 'r+' ? 'latest' : 'source');
    })[0]!;
    expect(existsSync(join(root, 'draft.txt'))).toBeFalse();
    expect(readFileSync(join(root, 'reader.txt'), 'utf8')).toBe('source');
  } finally {
    for (const fd of handles) closeSync(fd);
    await main.event('session_shutdown');
  }
}), 15_000);

native('same Main retries after git init, dispatches an expert and delivers without a first commit', () => project(async root => {
  let main = host(root, 'new-project', mainActor, ['task']);
  const task = { name: 'nif-diff', task: 'Start a new project' };
  await main.event('session_start');
  try {
    const first = dispatch(root, main.ctx, [task], async () => { throw new Error('Unexpected entry'); })[0]!;
    expect((await rejectedOperation(first)).message).toMatch(/No Git baseline/);
    const teamId = listTeams(root)[0]!.workspace!.goalId;
    execFileSync('git', ['-C', root, 'init', '-qb', 'main']);
    await dispatch(root, main.ctx, [task], async (ctx, _, lead) => {
      expect(listTeams(root)).toMatchObject([{ workspace: { goalId: teamId, coordinatorLaunch: { phase: 'admitted' } } }]);
      await main.event('session_shutdown', { reason: 'reload' });
      main = host(root, 'new-project', mainActor, ['task'], main.ctx.sessionManager);
      await main.event('session_start');
      expect((await lead.execute('project', { action: 'baseline' })).details)
        .toMatchObject({ state: 'prepared', targetRef: 'refs/heads/main', head: null, headTree: null, index: null });
      await dispatch(ctx.cwd, ctx, [{ name: 'Reader', task: 'Inspect the starting files' }], async (expert, _, tools) => {
        expect(expert.cwd).not.toBe(ctx.cwd);
        const [board] = listTeams(root);
        expect(teamNameOf(board!)).toBe('NifDiffTeam-2');
        expect(board!.groups!.map(group => group.groupId)).toEqual(['NifDiffMain', 'DefaultBranch']);
        const teamName = 'NifDiffTeam-2';
        const member = 'ReaderExpert-2';
        expect((await main.execute('board', { action: 'directory', teamName })).details).toMatchObject({ teams: [{
          teamName, coordinator: { member: teamName, role: 'coordinator' }, experts: [{ member, task: 'Inspect the starting files' }],
        }] });
        expect((await tools.execute('board', {})).details).toMatchObject({ teamName,
          members: { coordinator: { member: teamName }, experts: [{ member, address: `agent://${expert.agent.id}` }] },
          executions: [{ name: member, active: { member } }] });
        expect((await main.execute('board', {})).details).toMatchObject({ teams: [{ teamName, executions: [{ name: member }] }] });
        expect(existsSync(join(expert.cwd, '.git'))).toBeFalse();
        expect((await tools.execute('handoff', { outcome: 'submit', kind: 'report', summary: 'Empty project', opKey: 'report' })).details)
          .toMatchObject({ state: 'succeeded', disposition: 'report' });
      }, { nativeSuffix: '-2' })[0]!;
      writeFileSync(join(ctx.cwd, 'result.txt'), 'first result');
      expect((await lead.execute('project', { action: 'save', opKey: 'save' })).details)
        .toMatchObject({ state: 'saved', paths: ['result.txt'] });
      expect((await lead.execute('project', { action: 'deliver', opKey: 'deliver' })).details)
        .toMatchObject({ state: 'delivered', written: ['result.txt'] });
    }, { nativeSuffix: '-2' })[0]!;
    expect(readFileSync(join(root, 'result.txt'), 'utf8')).toBe('first result');
    expect(execFileSync('git', ['-C', root, 'for-each-ref'], { encoding: 'utf8' })).toBe('');
    expect(existsSync(join(root, '.git', 'index'))).toBeFalse();
  } finally { await main.event('session_shutdown'); }
}), 15_000);

native('one Main admits concurrent teams and a busy name fails only its own item in a later batch', () => project(async root => {
  execFileSync('git', ['-C', root, 'init', '-qb', 'main']);
  const main = host(root, 'parallel-main', mainActor, ['task']);
  await main.event('session_start');
  const items = [{ name: 'LibraryTeam', task: 'Implement the library' }, { name: 'ClientTeam', task: 'Update the client' }];
  const context = 'Ship the new API';
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const roots: string[] = [];
  const runs = dispatch(root, main.ctx, items, async (ctx, index, child) => {
    const { name, task } = items[index]!;
    expect((await child.execute('project', { action: 'view' })).details).toMatchObject({
      teamName: name, projectGoal: context, teamTask: task, goal: task,
    });
    if (index === 0) {
      await child.execute('project', { action: 'create', source: 'startup', text: 'Initial library goal', constraints: ['Keep API'] }, 'initial');
      expect((await child.execute('project', { action: 'complete', revision: 1 }, 'complete')).details).toMatchObject({ state: 'completed' });
    }
    writeFileSync(join(ctx.cwd, 'draft.txt'), name);
    roots.push(ctx.cwd);
    if (roots.length === items.length) ready.resolve();
    await release.promise;
    expect(readFileSync(join(ctx.cwd, 'draft.txt'), 'utf8')).toBe(name);
    expect((await child.execute('board', {})).details).toMatchObject({ members: { main: { address: 'agent://Main' } } });
  }, { context });
  for (const run of runs) void run.catch(ready.reject);
  try {
    await ready.promise;
    expect(roots[0]).not.toBe(roots[1]);
    const active = listTeams(root);
    expect(active).toHaveLength(2);
    for (const team of active) expect(team).toMatchObject({
      hostMainSid: 'parallel-main', workspace: { coordinatorLaunch: { phase: 'admitted' }, provider: { state: 'mounted' } },
    });
    const [busy, independent] = dispatch(root, main.ctx, [
      { name: 'LibraryTeam', task: 'Do not replace the original' }, { name: 'DocsTeam', task: 'Document the API' },
    ], async (ctx, index, child) => {
      expect(index).toBe(1);
      expect(roots).not.toContain(ctx.cwd);
      expect(existsSync(join(ctx.cwd, 'draft.txt'))).toBeFalse();
      expect((await child.execute('project', { action: 'view' })).details).toMatchObject({
        teamName: 'DocsTeam', teamTask: 'Document the API', projectGoal: 'Publish documentation',
      });
    }, { nativeSuffix: '-2', context: 'Publish documentation' });
    const [failure, success] = await Promise.all([rejectedOperation(busy!), independent!]);
    expect(failure.message).toMatch(/coordinator|owner|reconcile/i);
    expect(success.exitCode).toBe(0);
    await main.command('feedback', 'ClientTeam pause Wait for library review.');
    const overview = (await main.execute('board', {})).details;
    expect(overview).not.toHaveProperty('projectGoal');
    expect(overview).toMatchObject({ teams: expect.arrayContaining([
      expect.objectContaining({ teamName: 'LibraryTeam', goal: 'Initial library goal', controlMode: 'running' }),
      expect.objectContaining({ teamName: 'ClientTeam', goal: items[1]!.task, controlMode: 'paused' }),
      expect.objectContaining({ teamName: 'DocsTeam', goal: 'Document the API' }),
    ]) });
    await main.command('feedback', 'ClientTeam resume Continue review.');
    release.resolve();
    await Promise.all(runs);
    const library = active.find(team => team.workspace?.teamName === 'LibraryTeam')!;
    await dispatch(root, main.ctx, [{ name: 'LibraryTeam', task: 'Inspect the saved draft' }], async (ctx, _, child) => {
      const teamName = 'LibraryTeam-3';
      const expected = { teamId: library.workspace!.goalId, teamName, teamTask: 'Inspect the saved draft', projectGoal: 'Review the draft',
        goal: 'Inspect the saved draft', goalPlan: { revision: 2, text: 'Inspect the saved draft', constraints: ['Keep API'] } };
      for (const view of [await child.execute('project', { action: 'view' }), await main.execute('board', { teamName })]) {
        expect(view.details).toMatchObject(expected);
        expect(view.details).not.toMatchObject({ completion: expect.anything() });
      }
      expect((await child.execute('project', { action: 'history' })).details).toMatchObject({
        dispatchHistory: [{ teamName: 'LibraryTeam', teamTask: items[0]!.task, projectGoal: context }],
        history: [{ goalPlan: { revision: 1 }, completion: { revision: 1 } }, { goalPlan: { revision: 2 } }],
      });
      await dispatch(ctx.cwd, ctx, [{ name: 'ReviewExpert', task: 'Read the draft' }], async (_, _index, tools) => {
        expect((await tools.execute('project', { action: 'view' })).details).toMatchObject({
          ...expected, expertName: 'ReviewExpert-5', expertTask: 'Read the draft', expertContext: 'Check the saved API',
        });
      }, { nativeSuffix: '-5', context: 'Check the saved API' })[0]!;
      expect(readFileSync(join(ctx.cwd, 'draft.txt'), 'utf8')).toBe('LibraryTeam');
    }, { nativeSuffix: '-3', context: 'Review the draft' })[0]!;
    expect(listTeams(root).find(team => teamNameOf(team) === 'LibraryTeam-3')?.supervision).toBeUndefined();
    expect(existsSync(join(root, 'draft.txt'))).toBeFalse();
  } finally {
    release.resolve();
    await Promise.allSettled(runs);
    await main.event('session_shutdown');
  }
}), 15_000);

native('two Main sessions independently operate logical teams in the same project', () => project(async root => {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(root, 'source.txt'), 'HEAD');
  git('add', 'source.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Initial');
  writeFileSync(join(root, 'source.txt'), 'index');
  git('add', 'source.txt');
  writeFileSync(join(root, 'source.txt'), 'actual input');
  writeFileSync(join(root, 'untracked.txt'), 'untracked input');
  const mains = ['LeftTeam', 'RightTeam'].map(name => host(root, `main-${name}`, mainActor, ['task']));
  const terminal = Promise.withResolvers<void>();
  const cwds: string[] = [];
  const head = git('rev-parse', 'HEAD');
  for (const main of mains) await main.event('session_start');
  try {
    const enter = Promise.withResolvers<void>();
    const tasks = mains.map((main, index) => {
      const name = index ? 'RightTeam' : 'LeftTeam';
      return dispatch(root, main.ctx, [{ name, task: `${name} changes` }], async (ctx, _, child) => {
        const board = listTeams(root).find(board => board.workspace?.coordinator?.session === ctx.sessionManager.getSessionId());
        expect(board?.workspace?.coordinatorLaunch?.phase).toBe('admitted');
        expect(board?.workspace?.provider?.state).toBe('mounted');
        expect(ctx.cwd).not.toBe(root);
        expect(readFileSync(join(ctx.cwd, 'source.txt'), 'utf8')).toBe('HEAD');
        expect(existsSync(join(ctx.cwd, 'untracked.txt'))).toBeFalse();
        writeFileSync(join(ctx.cwd, 'source.txt'), `team ${index}`);
        cwds.push(ctx.cwd);
        if (cwds.length === 2) enter.resolve();
        await enter.promise;
        const overview = (await main.execute('board', {})).details;
        expect(overview).not.toHaveProperty('projectGoal');
        expect(overview).toMatchObject({ teams: expect.arrayContaining(['LeftTeam', 'RightTeam'].map(teamName =>
          expect.objectContaining({ teamName, owned: teamName === name, goal: `${teamName} changes` }))) });
        expect((await main.execute('board', { teamName: name })).details).toMatchObject({
          projectGoal: `${name} changes`, teamTask: `${name} changes`,
        });
        for (const group of ['Implementation', 'Review']) {
          expect((await child.execute('group', { action: 'create', name: group, memberNames: [`${group}Expert`] }, group)).details)
            .toMatchObject({ state: 'accepted', group: { groupId: `${group}Branch` } });
        }
        const active = listTeams(root).find(row => row.workspace?.goalId === board!.workspace!.goalId)!;
        expect(active.groups!.filter(group => group.kind === 'main')).toHaveLength(1);
        expect(active.groups!.filter(group => group.kind === 'branch').map(group => group.name)).toEqual(['ImplementationBranch', 'ReviewBranch']);
        expect((await child.execute('board', {})).details).toMatchObject({ teamName: name,
          members: { main: { address: `agent://${main.ctx.agent.id}` } } });
        expect(readFileSync(join(ctx.cwd, 'source.txt'), 'utf8')).toBe(`team ${index}`);
      }, { terminalBarrier: terminal.promise })[0]!;
    });
    for (const task of tasks) void task.catch(enter.reject);
    const results = await Promise.allSettled(tasks);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    for (const { workspace } of listTeams(root)) {
      expect(workspace?.coordinator).toBeUndefined();
      expect(workspace?.provider).toBeUndefined();
      expect(workspace?.coordinatorLaunch?.phase).toBe('admitted');
    }
    const independent = host(root, 'main-during-cleanup', mainActor, ['task']);
    await independent.event('session_start');
    try {
      await dispatch(root, independent.ctx, [{ name: 'Third', task: 'Read while both launches await cleanup' }], async ctx => {
        expect(readFileSync(join(ctx.cwd, 'source.txt'), 'utf8')).toBe('HEAD');
      })[0]!;
    } finally { await independent.event('session_shutdown'); }
    const turn = Promise.withResolvers<void>();
    terminal.resolve();
    setImmediate(turn.resolve);
    await turn.promise;
    for (const { workspace } of listTeams(root)) {
      expect(workspace?.coordinatorLaunch).toMatchObject({ phase: 'settled', settledAt: expect.any(Number) });
    }
    expect(new Set(cwds).size).toBe(2);
    expect(listTeams(root)).toHaveLength(3);
    for (const main of mains) expect(main.ctx.cwd).toBe(root);
    expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('actual input');
    expect(readFileSync(join(root, 'untracked.txt'), 'utf8')).toBe('untracked input');
    expect(git('show', ':source.txt')).toBe('index');
    expect(git('rev-parse', 'HEAD')).toBe(head);
  } finally {
    terminal.resolve();
    for (const main of mains) await main.event('session_shutdown');
  }
}), 15_000);
