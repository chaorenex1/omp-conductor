import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as zod from '@oh-my-pi/omptype/zod';
import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { getBundledAgent } from '@oh-my-pi/pi-coding-agent/task/agents';
import type { ExecutorOptions } from '@oh-my-pi/pi-coding-agent/task/executor';
import type { SingleResult } from '@oh-my-pi/pi-coding-agent/task/task-details';
import registerSharedHost from '../src/host/extension.ts';
import { identifyNativeTask, prepareNativeTaskJob, routeSubprocess, stageNativeTaskItems } from '../src/host/route.ts';
import { listTeams, openWorkspaceStore } from '../src/storage/workspace-store.ts';
import { prepareBaseline } from '../src/baseline/baseline.ts';
import { directoryIdentity } from '../src/baseline/baseline-git.ts';
import { bindAttempt, startAttempt } from '../src/planning/plan.ts';
import { registerHandoff, SharedExpert } from '../src/tools/expert.ts';
import type { Workspace } from '../src/workspace/workspace.ts';
import { beginExecution } from './execution-fixture.ts';

function host(root: string, sid: string, agent: ExtensionContext['agent'], tools: string[]) {
  const events = new Map<string, (event: never, ctx: ExtensionContext) => unknown>();
  const commands = new Map<string, { handler(args: string, ctx: ExtensionContext): Promise<void> }>();
  const registered = new Map<string, { name: string; execute(...args: unknown[]): Promise<{ details?: unknown }> }>();
  const pi = { zod, sendMessage() {}, getActiveTools: () => tools, setActiveTools: (active: string[]) => { tools = active; },
    registerTool: (tool: { name: string; execute(...args: unknown[]): Promise<{ details?: unknown }> }) => registered.set(tool.name, tool),
    registerCommand: (name: string, command: { handler(args: string, ctx: ExtensionContext): Promise<void> }) => commands.set(name, command),
    on: (name: string, fn: (event: never, ctx: ExtensionContext) => unknown) => events.set(name, fn),
  } as unknown as ExtensionAPI;
  const ctx = { cwd: root, agent, sessionManager: { getSessionId: () => sid },
    ui: { setStatus() {}, notify() {} }, getAsyncJobSnapshot: () => null,
  } as unknown as ExtensionContext;
  registerSharedHost(pi);
  return { ctx, pi, active: () => tools, setSessionId: (next: string) => { sid = next; },
    event: async (name: string, event: object = {}, context = ctx) => events.get(name)?.(event as never, context),
    execute: async (name: string, args: unknown) => registered.get(name)!.execute('test-call', args, undefined, undefined, ctx),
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

function dispatch(root: string, main: ExtensionContext, items: { task: string; name: string }[],
  enter: (ctx: ExtensionContext, index: number) => Promise<void>, nativeSuffix = '', terminalBarrier?: Promise<void>) {
  const agent = getBundledAgent('task')!;
  const callId = crypto.randomUUID();
  const sid = main.sessionManager.getSessionId();
  stageNativeTaskItems(sid, callId, items, items.map(() => ({ agent })), item => item.task!);
  return items.map((item, index) => {
    const member = `${main.agent.id}.${item.name}-${index}${nativeSuffix}`;
    const record = prepareNativeTaskJob(item, member);
    record?.(undefined);
    const options = { id: member, cwd: root, parentAgentId: main.agent.id, parentToolCallId: callId, index, agent,
      taskDepth: 0, task: item.task } as ExecutorOptions;
    identifyNativeTask(options, { session: { sessionManager: main.sessionManager }, invocationKind: 'task',
      assignment: item.task }, { agent }, item);
    return routeSubprocess(async ({ cwd, onCleanupDeferred }) => {
      const child = host(cwd, crypto.randomUUID(), { id: member, kind: 'sub', depth: 1, parentId: main.agent.id, name: agent.name },
        ['task', 'read', 'write', 'bash', 'eval', 'lsp', 'ast_edit']);
      await child.event('session_start');
      try { await enter(child.ctx, index); }
      finally { await child.event('session_shutdown'); }
      if (terminalBarrier) onCleanupDeferred?.(terminalBarrier);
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
  const left = openWorkspaceStore(root);
  const right = openWorkspaceStore(root);
  try {
    const systemPrompt = Object.freeze(['Native base', 'User instructions with {{delivery}}']);
    for (const base of [systemPrompt, ['Reloaded base', 'Project instructions']]) {
      expect(await main.event('before_agent_start', { systemPrompt: base })).toEqual({
        systemPrompt: [...base, expect.stringContaining('# Conductor · Main')],
      });
    }
    left.start('First team', 'Original project');
    right.start('Second team', 'Original project');
    const a = left.claimCoordinator('left', board => { board.hostMainSid = 'active-main'; });
    const b = right.claimCoordinator('right', board => { board.hostMainSid = 'different-main'; });
    expect(main.active()).toEqual(expect.arrayContaining(['task', 'read', 'write', 'bash', 'eval', 'lsp', 'ast_edit', 'board', 'supervise']));
    await main.command('feedback', `${a.goalId} stop Stop this team`);
    await expect(main.command('feedback', `${b.goalId} pause Do not change this team`)).rejects.toThrow(/current Main/);
    expect(left.view().control?.mode).toBe('stopping');
    expect(left.view().control?.feedback.map(row => row.text)).toEqual(['Stop this team']);
    expect(right.view().paused).toBe(false);
    expect(main.ctx.cwd).toBe(root);
  } finally { left.close(); right.close(); await main.event('session_shutdown'); }
}));

test('Main rebinds commands and native launches only on its own session transitions', () => project(async root => {
  const main = host(root, 'original', mainActor, ['task']);
  await main.event('session_start');
  const store = openWorkspaceStore(root);
  try {
    store.start('Previous team', 'Previous goal');
    const lease = store.claimCoordinator('lead', board => { board.hostMainSid = 'original'; });
    const feedback = `${lease.goalId} pause Please pause`;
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
    await expect(launch!).rejects.toThrow(/Git|baseline/i);
    expect(listTeams(root).find(board => board.workspace?.teamName === 'NewTeam')).toMatchObject({
      hostMainSid: 'next', projectGoal: 'Next goal',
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

test('parallel native task items retain individual assignments when missing Git prevents entry', () => project(async root => {
  const main = host(root, 'main-without-git', mainActor, ['task']);
  await main.event('session_start');
  try {
    await main.event('input', { source: 'interactive', text: 'Coordinate the project' });
    const results = await Promise.allSettled(dispatch(root, main.ctx, [
      { name: 'Investigate', task: 'Investigate A' }, { name: 'Implement', task: 'Implement B' },
    ], async () => {
      throw new Error('A coordinator must never enter before the baseline and mount are ready.');
    }));
    for (const result of results) {
      expect(result.status).toBe('rejected');
      expect((result as PromiseRejectedResult).reason.message).toMatch(/Git|baseline/i);
    }
    const teams = listTeams(root);
    expect(teams.map(board => [board.workspace?.teamName, board.goal, board.projectGoal]).sort()).toEqual([
      ['Implement', 'Implement B', 'Coordinate the project'], ['Investigate', 'Investigate A', 'Coordinate the project'],
    ]);
    for (const { workspace } of teams) {
      expect(workspace?.coordinator).toBeUndefined();
      expect(workspace?.provider).toBeUndefined();
      expect(workspace?.coordinatorLaunch).toMatchObject({
        phase: 'settled', settledAt: expect.any(Number), failure: expect.stringMatching(/Git|baseline/i),
      });
    }
    expect(existsSync(join(root, '.git'))).toBe(false);
  } finally { await main.event('session_shutdown'); }
}));

test('restoring a named team keeps its work and goal despite a different native member suffix', () => project(async root => {
  const main = host(root, 'named-main', mainActor, ['task']);
  const neverEnter = async () => { throw new Error('A team without the initial Git baseline may not enter.'); };
  const task = { name: 'Investigate', task: 'Original team assignment' };
  await main.event('session_start');
  try {
    await main.event('input', { source: 'interactive', text: 'Original project' });
    await expect(dispatch(root, main.ctx, [task], neverEnter)[0]!).rejects.toThrow(/Git|baseline/i);
    const original = listTeams(root)[0]!.workspace!;
    const existing = openWorkspaceStore(root, original.goalId);
    try {
      const retained = existing.claimCoordinator('live-elsewhere');
      await expect(dispatch(root, main.ctx, [task], neverEnter, '-duplicate')[0]!).rejects.toThrow(/coordinator|owner|reconcile/i);
      expect(existing.view().workspace?.coordinator?.session).toBe(retained.session);
      expect(listTeams(root)).toHaveLength(1);
      existing.releaseCoordinator(retained);
    } finally { existing.close(); }

    await expect(dispatch(root, main.ctx, [{ ...task, task: 'Replacement text must not replace the original goal' }],
      neverEnter, '-resumed')[0]!).rejects.toThrow(/Git|baseline/i);
    const boards = listTeams(root);
    expect(boards).toHaveLength(1);
    expect(boards[0]).toMatchObject({ goal: task.task, projectGoal: 'Original project', workspace: {
      goalId: original.goalId, teamName: task.name, coordinatorLaunch: { member: 'Main.Investigate-0-resumed' },
    } });
    expect(boards[0]!.workspace!.runEpoch).toBeGreaterThan(original.runEpoch);
    await expect(dispatch(root, main.ctx, [{ name: 'investigate', task: 'A separate team' }], neverEnter)[0]!).rejects.toThrow(/Git|baseline/i);
    expect(listTeams(root).map(board => [board.workspace?.teamName, board.goal]).sort()).toEqual([
      ['Investigate', task.task], ['investigate', 'A separate team'],
    ]);
  } finally { await main.event('session_shutdown'); }
}));

const native = test.skipIf(process.env.OMP_CONDUCTOR_LIVE !== '1');
native('two native coordinators enter independent prepared mounts while Main remains at the real project', () => project(async root => {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(root, 'source.txt'), 'HEAD');
  git('add', 'source.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Initial');
  writeFileSync(join(root, 'source.txt'), 'index');
  git('add', 'source.txt');
  writeFileSync(join(root, 'source.txt'), 'actual input');
  writeFileSync(join(root, 'untracked.txt'), 'untracked input');
  const main = host(root, 'main-native', mainActor, ['task']);
  const entered = Promise.withResolvers<void>();
  const terminal = Promise.withResolvers<void>();
  void entered.promise.catch(() => {});
  const cwds: string[] = [];
  const head = git('rev-parse', 'HEAD');
  await main.event('session_start');
  try {
    await main.event('input', { source: 'interactive', text: 'One project, two teams' });
    const tasks = dispatch(root, main.ctx, [{ name: 'Left', task: 'Left changes' }, { name: 'Right', task: 'Right changes' }], async (ctx, i) => {
      try {
        const board = listTeams(root).find(board => board.workspace?.coordinator?.session === ctx.sessionManager.getSessionId());
        expect(board?.workspace?.coordinatorLaunch?.phase).toBe('admitted');
        expect(board?.workspace?.provider?.state).toBe('mounted');
        expect(ctx.cwd).not.toBe(root);
        expect(readFileSync(join(ctx.cwd, 'source.txt'), 'utf8')).toBe('actual input');
        expect(readFileSync(join(ctx.cwd, 'untracked.txt'), 'utf8')).toBe('untracked input');
        writeFileSync(join(ctx.cwd, 'source.txt'), `team ${i}`);
        cwds.push(ctx.cwd);
        if (cwds.length === 2) entered.resolve();
        await entered.promise;
        expect(readFileSync(join(ctx.cwd, 'source.txt'), 'utf8')).toBe(`team ${i}`);
      } catch (error) { entered.reject(error); throw error; }
    }, '', terminal.promise);
    for (const task of tasks) void task.catch(entered.reject);
    const results = await Promise.allSettled(tasks);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    for (const { workspace } of listTeams(root)) {
      expect(workspace?.coordinator).toBeUndefined();
      expect(workspace?.provider).toBeUndefined();
      expect(workspace?.coordinatorLaunch?.phase).toBe('admitted');
    }
    const turn = Promise.withResolvers<void>();
    terminal.resolve();
    setImmediate(turn.resolve);
    await turn.promise;
    for (const { workspace } of listTeams(root)) {
      expect(workspace?.coordinatorLaunch).toMatchObject({ phase: 'settled', settledAt: expect.any(Number) });
    }
    expect(new Set(cwds).size).toBe(2);
    expect(main.ctx.cwd).toBe(root);
    expect(readFileSync(join(root, 'source.txt'), 'utf8')).toBe('actual input');
    expect(git('show', ':source.txt')).toBe('index');
    expect(git('rev-parse', 'HEAD')).toBe(head);
  } finally {
    terminal.resolve();
    await main.event('session_shutdown');
  }
}), 15_000);
